const {
  validateSolution,
  normalizeDifficulty,
} = require("./solutionValidator");
const {
  generatePuzzle,
  generatePuzzleBatch,
  toPublicPuzzle,
} = require("./puzzleService");

const ROUND_DURATION_MS = 60 * 1000; // Fixed 60-second round
const INITIAL_BATCH_SIZE = 5;
const PREFETCH_BATCH_SIZE = 5;
const PREFETCH_THRESHOLD = 2; // Replenish when remaining puzzles <= 2 (e.g. index 3 of 5, index 8 of 10)

/**
 * Resolves a puzzle's canonical identifier (`puzzleId` or `id`).
 */
function getPuzzleId(puzzle) {
  if (!puzzle) return null;
  if (typeof puzzle.puzzleId === "string" && puzzle.puzzleId) {
    return puzzle.puzzleId;
  }
  if (typeof puzzle.id === "string" && puzzle.id) {
    return puzzle.id;
  }
  return null;
}

/**
 * Clears any active Time Trial round timer on a room so no ghost timers can fire.
 */
function clearTimeTrialTimers(room) {
  const state = room?.timeTrialState;
  if (!state) return;

  if (state.roundTimerId) {
    clearTimeout(state.roundTimerId);
    state.roundTimerId = null;
  }
}

/**
 * Builds the live score map and player list for an active/finished Time Trial round.
 */
function buildTimeTrialScoresSnapshot(room) {
  const state = room?.timeTrialState;
  if (!state) return { scores: {}, players: [] };

  const scores = {};
  const players = [];
  for (const playerId of state.playerOrder) {
    const entry = state.players[playerId];
    if (!entry) continue;
    const roomPlayer = room.getPlayer(playerId);
    scores[playerId] = entry.score;
    players.push({
      playerId: entry.playerId,
      username: entry.username,
      score: entry.score,
      lastSolvedAt: entry.lastSolvedAt,
      connected: Boolean(roomPlayer && roomPlayer.connected),
    });
  }
  return { scores, players };
}

/**
 * Sorts Time Trial participants by `score` descending, tie-breaking display order
 * by `lastSolvedAt` ascending (then original `playerOrder`).
 */
function buildTimeTrialStandings(room) {
  const state = room?.timeTrialState;
  if (!state) return [];

  const orderIndex = new Map();
  state.playerOrder.forEach((id, idx) => orderIndex.set(id, idx));

  const sessionScores = room.getSessionScoresSnapshot();

  const sorted = Object.values(state.players).sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (scoreDiff !== 0) return scoreDiff;

    const aSolvedAt = a.lastSolvedAt ?? Infinity;
    const bSolvedAt = b.lastSolvedAt ?? Infinity;
    if (aSolvedAt !== bSolvedAt) return aSolvedAt - bSolvedAt;

    return (orderIndex.get(a.playerId) ?? 0) - (orderIndex.get(b.playerId) ?? 0);
  });

  let rank = 1;
  return sorted.map((entry, idx) => {
    if (idx > 0 && entry.score !== sorted[idx - 1].score) {
      rank = idx + 1;
    }
    const roomPlayer = room.getPlayer(entry.playerId);
    const wins =
      sessionScores[entry.playerId] ??
      room.sessionScores[entry.playerId] ??
      roomPlayer?.sessionWins ??
      0;
    return {
      rank,
      playerId: entry.playerId,
      username: entry.username,
      score: entry.score,
      lastSolvedAt: entry.lastSolvedAt,
      sessionWins: wins,
      connected: Boolean(roomPlayer && roomPlayer.connected),
    };
  });
}

/**
 * Fetches and appends one batch of `PREFETCH_BATCH_SIZE` (5) puzzles to the shared queue.
 * Uses a room-level `isFetchingPuzzles` lock + shared `pendingFetchPromise` so concurrent
 * threshold crossings only fetch a single batch.
 */
function prefetchTimeTrialPuzzles(
  room,
  { puzzleGenerator = generatePuzzle, puzzleBatchFetcher = null } = {},
) {
  const state = room?.timeTrialState;
  if (!state) return null;

  // Concurrency guard: reuse the already in-flight Promise if a fetch is running
  if (state.isFetchingPuzzles && state.pendingFetchPromise) {
    return state.pendingFetchPromise;
  }

  state.isFetchingPuzzles = true;
  const lastPuzzle = state.puzzles[state.puzzles.length - 1] || null;
  const lastTarget = lastPuzzle ? lastPuzzle.target : null;

  // Synchronous fast path when no async `puzzleBatchFetcher` is supplied
  if (typeof puzzleBatchFetcher !== "function") {
    try {
      const batch = generatePuzzleBatch(PREFETCH_BATCH_SIZE, state.difficulty, {
        lastTarget,
        puzzleGenerator,
      });
      if (room.timeTrialState === state && Array.isArray(batch) && batch.length > 0) {
        state.puzzles.push(...batch);
      }
      return Promise.resolve(batch);
    } finally {
      if (room.timeTrialState === state) {
        state.isFetchingPuzzles = false;
        state.pendingFetchPromise = null;
      }
    }
  }

  // Asynchronous path: hold lock & shared Promise until batch resolves
  const promise = Promise.resolve()
    .then(() =>
      puzzleBatchFetcher(PREFETCH_BATCH_SIZE, state.difficulty, {
        lastTarget,
        puzzleGenerator,
      }),
    )
    .then((batch) => {
      if (
        room.timeTrialState === state &&
        Array.isArray(batch) &&
        batch.length > 0
      ) {
        state.puzzles.push(...batch);
      }
      return batch;
    })
    .finally(() => {
      if (room.timeTrialState === state) {
        state.isFetchingPuzzles = false;
        state.pendingFetchPromise = null;
      }
    });

  state.pendingFetchPromise = promise;
  return promise;
}

/**
 * Initializes a Time Trial match on `room` for 2+ connected active players.
 * Generates an initial shared batch of 5 puzzles at the room's selected difficulty
 * and sets `roundStartedAt` / `endsAt` when immediately `ACTIVE`.
 */
function initTimeTrialMatch(
  room,
  {
    difficulty = undefined,
    durationMs = ROUND_DURATION_MS,
    countdownMs = 0,
    puzzleGenerator = generatePuzzle,
    now = Date.now,
  } = {},
) {
  const players = room.activePlayers;
  const connectedPlayers = room.connectedActivePlayers;
  const minPlayers = room.getMinPlayersToStart();

  if (players.length < minPlayers || connectedPlayers.length < minPlayers) {
    return {
      ok: false,
      error: room.hostSpectates
        ? "At least 1 connected player is required to start"
        : "Time Trial mode requires at least 2 connected players",
    };
  }

  clearTimeTrialTimers(room);

  const effectiveDifficulty = normalizeDifficulty(
    difficulty !== undefined ? difficulty : room.difficulty,
  );
  const effectiveDurationMs =
    typeof durationMs === "number" && durationMs > 0
      ? durationMs
      : ROUND_DURATION_MS;

  room.difficulty = effectiveDifficulty;
  room.winnerPlayerId = null;
  room.pressureState = null;
  room.blitzState = null;

  for (const player of players) {
    player.resetForMatch();
  }

  // Initial shared batch of 5 puzzles at fixed room difficulty
  const puzzles = generatePuzzleBatch(INITIAL_BATCH_SIZE, effectiveDifficulty, {
    puzzleGenerator,
  });

  const playerStates = {};
  const playerOrder = [];
  for (const player of players) {
    playerOrder.push(player.playerId);
    playerStates[player.playerId] = {
      playerId: player.playerId,
      username: player.username,
      currentPuzzleIndex: 0,
      score: 0,
      lastSolvedAt: null,
    };
  }

  const hasCountdown = typeof countdownMs === "number" && countdownMs > 0;
  const currentTime = now();
  const startsAt = hasCountdown ? currentTime + countdownMs : null;
  const roundStartedAt = hasCountdown ? null : currentTime;
  const endsAt = hasCountdown ? null : currentTime + effectiveDurationMs;

  room.timeTrialState = {
    difficulty: effectiveDifficulty,
    durationMs: effectiveDurationMs,
    puzzles,
    startsAt,
    roundStartedAt,
    endsAt,
    roundTimerId: null,
    isFetchingPuzzles: false,
    pendingFetchPromise: null,
    playerOrder,
    players: playerStates,
  };

  room.status = hasCountdown ? "COUNTDOWN" : "ACTIVE";
  room.touchActivity();

  return {
    ok: true,
    status: room.status,
    startsAt,
    roundStartedAt,
    endsAt,
    durationMs: effectiveDurationMs,
    difficulty: effectiveDifficulty,
    playerOrder: [...playerOrder],
  };
}

/**
 * Transitions a Time Trial match from `COUNTDOWN` to `ACTIVE`, setting `roundStartedAt` and `endsAt`.
 */
function unlockTimeTrialMatch(room, { now = Date.now } = {}) {
  if (!room || room.status !== "COUNTDOWN" || !room.timeTrialState) {
    return false;
  }
  const currentTime = now();
  room.status = "ACTIVE";
  room.timeTrialState.startsAt = null;
  room.timeTrialState.roundStartedAt = currentTime;
  room.timeTrialState.endsAt = currentTime + room.timeTrialState.durationMs;
  room.touchActivity();
  return true;
}

/**
 * Returns the client-safe Time Trial state for a specific player (or observer).
 * Never exposes upcoming puzzles in the shared queue.
 */
function getPlayerTimeTrialState(room, playerId) {
  const state = room?.timeTrialState;
  if (!state) return null;

  const entry = state.players[playerId] || null;
  const isObserver = !entry;
  const currentPuzzle =
    !isObserver ? state.puzzles[entry.currentPuzzleIndex] || null : null;
  const { scores, players } = buildTimeTrialScoresSnapshot(room);

  return {
    roomId: room.roomId,
    status: room.status,
    startsAt: state.startsAt,
    roundStartedAt: state.roundStartedAt,
    endsAt: state.endsAt,
    durationMs: state.durationMs,
    difficulty: state.difficulty,
    isObserver,
    puzzle: toPublicPuzzle(currentPuzzle),
    currentPuzzleIndex: entry ? entry.currentPuzzleIndex : 0,
    score: entry ? entry.score : 0,
    scores,
    players,
    sessionScores: room.getSessionScoresSnapshot(),
    matchesPlayed: room.matchesPlayed,
  };
}

/**
 * Ends an active Time Trial round cleanly. Guarded so it can only execute once per match:
 * 1. Sets `room.status = "FINISHED"` and clears the timer.
 * 2. Ranks players by `score` descending (tie-broken by `lastSolvedAt` ascending).
 * 3. Determines winner or Tie (no session win awarded on tie).
 * 4. Updates persistent room session scores and builds the `timeTrial:gameOver` payload.
 */
function endTimeTrialRound(
  room,
  { reason = "timeout", now = Date.now, allowCountdown = false } = {},
) {
  if (
    !room ||
    !room.timeTrialState ||
    (room.status !== "ACTIVE" && !(allowCountdown && room.status === "COUNTDOWN"))
  ) {
    return null;
  }

  const state = room.timeTrialState;
  clearTimeTrialTimers(room);
  room.clearCountdownTimer();
  state.startsAt = null;
  room.status = "FINISHED";

  const preStandings = buildTimeTrialStandings(room);
  const topScore = preStandings.length > 0 ? preStandings[0].score : 0;
  const topPlayers = preStandings.filter((entry) => entry.score === topScore);
  const isTie = preStandings.length === 0 || topPlayers.length > 1;
  const winner = !isTie ? preStandings[0] : null;
  const winnerPlayerId = winner ? winner.playerId : null;
  const tiedPlayerIds = isTie ? topPlayers.map((entry) => entry.playerId) : [];

  room.winnerPlayerId = winnerPlayerId;
  room.recordMatchResult(winnerPlayerId);

  for (const entry of Object.values(state.players)) {
    if (room.isSpectatingHost && room.isSpectatingHost(entry.playerId)) continue;
    if (!(entry.playerId in room.sessionScores)) {
      room.sessionScores[entry.playerId] = 0;
    }
  }

  const standings = buildTimeTrialStandings(room);
  const { scores } = buildTimeTrialScoresSnapshot(room);
  const sessionScores = room.getSessionScoresSnapshot();
  const eventLeaderboard =
    typeof room.recordEventRoundResults === "function"
      ? room.recordEventRoundResults({
          standings,
          winnerPlayerId,
          isTie,
        })
      : [];

  // Head-to-head session score map for 1v1 lobbies (null for 3+ player lobbies)
  let headToHead = null;
  if (state.playerOrder.length === 2) {
    headToHead = {};
    for (const pid of state.playerOrder) {
      headToHead[pid] = sessionScores[pid] || 0;
    }
  }

  return {
    roomId: room.roomId,
    reason,
    difficulty: state.difficulty,
    durationMs: state.durationMs,
    roundStartedAt: state.roundStartedAt,
    endsAt: state.endsAt,
    roundEndedAt: now(),
    isTie,
    winnerPlayerId,
    winnerUsername: winner ? winner.username : null,
    tiedPlayerIds,
    scores,
    podium: standings.slice(0, 3),
    standings,
    headToHead,
    sessionScores,
    sessionWins: sessionScores,
    eventLeaderboard,
    matchesPlayed: room.matchesPlayed,
  };
}

/**
 * Authoritatively validates a Time Trial puzzle submission for the submitting player only:
 * 1. Guards `room.status === "ACTIVE"`, `now() <= endsAt`, and exact `puzzleId` match.
 * 2. Validates submitted steps against the puzzle's starting tiles and target.
 * 3. Increments `player.score += 1`, updates `lastSolvedAt`, and advances `currentPuzzleIndex += 1`.
 * 4. Triggers +5 shared queue prefetch when `puzzles.length - currentPuzzleIndex <= 2` (with concurrency lock).
 * 5. Buffer safety: if a fast player reaches the end of `puzzles` while a fetch is in flight,
 *    awaits the shared Promise before returning the next puzzle.
 */
async function submitTimeTrialSolution(
  room,
  playerId,
  { puzzleId, steps } = {},
  {
    puzzleGenerator = generatePuzzle,
    puzzleBatchFetcher = null,
    now = Date.now,
  } = {},
) {
  // Guard 1: Match must be ACTIVE
  if (!room || room.status !== "ACTIVE" || !room.timeTrialState) {
    return { ok: false, error: "Match is not active" };
  }

  const state = room.timeTrialState;
  const submittedAt = now();

  // Guard 2: Reject late submissions arriving after endsAt
  if (state.endsAt !== null && submittedAt > state.endsAt) {
    return { ok: false, error: "Round time has expired" };
  }

  const player = room.getPlayer(playerId);
  const entry = state.players[playerId];
  if (!player || !entry) {
    return { ok: false, error: "Player is not active in this match" };
  }

  // Guard 3: Submission puzzleId must match the player's current puzzle in the shared queue
  const currentPuzzle = state.puzzles[entry.currentPuzzleIndex];
  const expectedPuzzleId = getPuzzleId(currentPuzzle);
  if (!currentPuzzle || !expectedPuzzleId) {
    return { ok: false, error: "No active puzzle for player" };
  }
  if (typeof puzzleId !== "string" || puzzleId !== expectedPuzzleId) {
    return { ok: false, error: "Stale or invalid puzzleId" };
  }

  // Guard 4: Server-authoritative solution validation
  const validation = validateSolution(
    currentPuzzle.tiles,
    currentPuzzle.target,
    steps,
    { difficulty: state.difficulty },
  );
  if (!validation.valid) {
    return { ok: false, error: validation.error };
  }

  room.touchActivity();

  // Advance ONLY the submitting player
  entry.score += 1;
  entry.lastSolvedAt = submittedAt;
  entry.currentPuzzleIndex += 1;
  player.score = entry.score;

  // Trigger +5 shared queue replenishment when remaining unseen puzzles <= 2
  const remaining = state.puzzles.length - entry.currentPuzzleIndex;
  let prefetchTriggered = false;
  if (remaining <= PREFETCH_THRESHOLD) {
    prefetchTriggered = !state.isFetchingPuzzles;
    // Start prefetch (or attach to existing in-flight fetch via concurrency guard)
    const fetchPromise = prefetchTimeTrialPuzzles(room, {
      puzzleGenerator,
      puzzleBatchFetcher,
    });
    if (fetchPromise) {
      fetchPromise.catch((err) => {
        console.error("Time Trial puzzle prefetch failed:", err?.message || err);
      });
    }
  }

  // Buffer safety: if an unusually fast player reached the end of `puzzles` while a fetch is in flight,
  // await the shared in-flight Promise (falling back to local generation if needed) without dropping state.
  while (
    entry.currentPuzzleIndex >= state.puzzles.length &&
    room.status === "ACTIVE" &&
    room.timeTrialState === state
  ) {
    const inflight =
      state.pendingFetchPromise ||
      prefetchTimeTrialPuzzles(room, { puzzleGenerator, puzzleBatchFetcher });
    try {
      await inflight;
    } catch {
      // Fallback to synchronous local generation so the player is never stalled
      prefetchTimeTrialPuzzles(room, { puzzleGenerator });
      break;
    }
  }

  const { scores } = buildTimeTrialScoresSnapshot(room);
  const nextPuzzle =
    room.status === "ACTIVE" && room.timeTrialState === state
      ? toPublicPuzzle(state.puzzles[entry.currentPuzzleIndex] || null)
      : null;

  return {
    ok: true,
    playerId: entry.playerId,
    username: entry.username,
    score: entry.score,
    scores,
    currentPuzzleIndex: entry.currentPuzzleIndex,
    lastSolvedAt: entry.lastSolvedAt,
    nextPuzzle,
    prefetchTriggered,
  };
}

/**
 * Removes a kicked player from an active/countdown Time Trial round and ends the
 * round cleanly if 0 active participants remain.
 */
function removeTimeTrialPlayer(room, playerId, { now = Date.now } = {}) {
  if (!room || !room.timeTrialState) {
    return { removed: false, gameOverPayload: null };
  }
  if (room.status !== "ACTIVE" && room.status !== "COUNTDOWN") {
    return { removed: false, gameOverPayload: null };
  }

  const state = room.timeTrialState;
  if (!state.players[playerId]) {
    return { removed: false, gameOverPayload: null };
  }

  delete state.players[playerId];
  state.playerOrder = state.playerOrder.filter((id) => id !== playerId);

  let gameOverPayload = null;
  if (Object.keys(state.players).length === 0) {
    gameOverPayload = endTimeTrialRound(room, {
      reason: "all_left",
      now,
      allowCountdown: true,
    });
  }

  return { removed: true, gameOverPayload };
}

module.exports = {
  ROUND_DURATION_MS,
  INITIAL_BATCH_SIZE,
  PREFETCH_BATCH_SIZE,
  PREFETCH_THRESHOLD,
  clearTimeTrialTimers,
  buildTimeTrialScoresSnapshot,
  buildTimeTrialStandings,
  prefetchTimeTrialPuzzles,
  initTimeTrialMatch,
  unlockTimeTrialMatch,
  getPlayerTimeTrialState,
  endTimeTrialRound,
  submitTimeTrialSolution,
  removeTimeTrialPlayer,
};
