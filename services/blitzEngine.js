const {
  validateSolution,
  normalizeDifficulty,
} = require("./solutionValidator");
const {
  generatePuzzle,
  generatePuzzleBatch,
  toPublicPuzzle,
} = require("./puzzleService");

const DEFAULT_PUZZLE_COUNT = 10;
const ALLOWED_PUZZLE_COUNTS = new Set([5, 10, 15]);
const SILENT_CUTOFF_PLAYER_THRESHOLD = 8;
const DEFAULT_SILENT_CUTOFF_MS = 30 * 1000; // 30 seconds (silent, > 8 players only)
const DEFAULT_STALL_CUTOFF_MS = 60 * 1000; // 60 seconds per-player stall cutoff (<= 8 players only)

// Generous hard failsafe timeouts by puzzle count so an AFK lobby can never hang indefinitely
const FAILSAFE_TIMEOUT_BY_PUZZLE_COUNT = {
  5: 5 * 60 * 1000, // 5 minutes
  10: 8 * 60 * 1000, // 8 minutes
  15: 12 * 60 * 1000, // 12 minutes
};

/**
 * Validates `puzzleCount` against allowed values (5, 10, or 15), defaulting to 10.
 */
function sanitizePuzzleCount(rawValue) {
  const parsed = Number(rawValue);
  if (Number.isInteger(parsed) && ALLOWED_PUZZLE_COUNTS.has(parsed)) {
    return parsed;
  }
  return DEFAULT_PUZZLE_COUNT;
}

/**
 * Returns the server-side hard failsafe timeout in milliseconds for a given puzzleCount.
 */
function getFailsafeTimeoutMs(puzzleCount) {
  const count = sanitizePuzzleCount(puzzleCount);
  return FAILSAFE_TIMEOUT_BY_PUZZLE_COUNT[count] || 8 * 60 * 1000;
}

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
 * Clears a single player's pending per-player stall timeout (if any).
 */
function clearPlayerStallTimer(room, playerId) {
  const stallTimers = room?.blitzState?.stallTimers;
  if (!stallTimers) return;
  const timerId = stallTimers.get(playerId);
  if (timerId) {
    clearTimeout(timerId);
    stallTimers.delete(playerId);
  }
}

/**
 * Clears all active Blitz timers (30s silent cutoff, per-player stall timers, & hard failsafe) on a room.
 */
function clearBlitzTimers(room) {
  const state = room?.blitzState;
  if (!state) return;

  if (state.cutoffTimerId) {
    clearTimeout(state.cutoffTimerId);
    state.cutoffTimerId = null;
  }
  if (state.failsafeTimerId) {
    clearTimeout(state.failsafeTimerId);
    state.failsafeTimerId = null;
  }
  if (state.stallTimers) {
    for (const timerId of state.stallTimers.values()) {
      clearTimeout(timerId);
    }
    state.stallTimers.clear();
  }
}

/**
 * Returns true if every still-connected, non-DNF participant in the Blitz round
 * has `finished === true` (including when no connected participants remain).
 */
function areAllConnectedPlayersFinished(room) {
  const state = room?.blitzState;
  if (!state) return false;

  const participants = Object.values(state.players);
  if (participants.length === 0) return true;

  for (const entry of participants) {
    const roomPlayer = room.getPlayer(entry.playerId);
    const isConnected = Boolean(roomPlayer && roomPlayer.connected);
    if (isConnected && !entry.dnf && !entry.finished) {
      return false;
    }
  }
  return true;
}

/**
 * Builds the live progress list for all participants in a Blitz round.
 * Never exposes private puzzles or silent cutoff timer metadata.
 */
function buildBlitzProgressList(room) {
  const state = room?.blitzState;
  if (!state) return [];

  return state.playerOrder
    .map((playerId) => {
      const entry = state.players[playerId];
      if (!entry) return null;
      const roomPlayer = room.getPlayer(playerId);
      return {
        playerId: entry.playerId,
        username: entry.username,
        puzzlesSolved: entry.puzzlesSolved,
        puzzleCount: state.puzzleCount,
        finished: entry.finished,
        completionTimeMs: entry.completionTimeMs,
        dnf: entry.dnf,
        connected: Boolean(roomPlayer && roomPlayer.connected),
      };
    })
    .filter(Boolean);
}

/**
 * Sorts Blitz participants into final ranked standings:
 * 1. Finishers first: sorted by `completionTimeMs` ascending (fastest = 1st place).
 * 2. DNF players second: sorted by `puzzlesSolved` descending, tie-broken by `lastSolvedAt` ascending.
 */
function buildBlitzStandings(room) {
  const state = room?.blitzState;
  if (!state) return [];

  const orderIndex = new Map();
  state.playerOrder.forEach((id, idx) => orderIndex.set(id, idx));

  const sessionScores = room.getSessionScoresSnapshot();
  const entries = Object.values(state.players);

  const finishers = entries
    .filter((entry) => entry.finished)
    .sort((a, b) => {
      const timeDiff = (a.completionTimeMs ?? Infinity) - (b.completionTimeMs ?? Infinity);
      if (timeDiff !== 0) return timeDiff;

      const solvedAtDiff = (a.lastSolvedAt ?? Infinity) - (b.lastSolvedAt ?? Infinity);
      if (solvedAtDiff !== 0) return solvedAtDiff;

      return (orderIndex.get(a.playerId) ?? 0) - (orderIndex.get(b.playerId) ?? 0);
    });

  const dnfs = entries
    .filter((entry) => !entry.finished)
    .sort((a, b) => {
      const solvedDiff = b.puzzlesSolved - a.puzzlesSolved;
      if (solvedDiff !== 0) return solvedDiff;

      const aSolvedAt = a.lastSolvedAt ?? Infinity;
      const bSolvedAt = b.lastSolvedAt ?? Infinity;
      if (aSolvedAt !== bSolvedAt) return aSolvedAt - bSolvedAt;

      return (orderIndex.get(a.playerId) ?? 0) - (orderIndex.get(b.playerId) ?? 0);
    });

  const combined = [...finishers, ...dnfs];
  let rank = 1;
  return combined.map((entry, idx) => {
    if (idx > 0) {
      const prev = combined[idx - 1];
      const tiedFinishers =
        prev.finished &&
        entry.finished &&
        prev.completionTimeMs !== null &&
        prev.completionTimeMs === entry.completionTimeMs;
      const tiedDnfs =
        !prev.finished &&
        !entry.finished &&
        prev.puzzlesSolved === entry.puzzlesSolved &&
        prev.lastSolvedAt === entry.lastSolvedAt;
      if (!tiedFinishers && !tiedDnfs) {
        rank = idx + 1;
      }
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
      puzzlesSolved: entry.puzzlesSolved,
      puzzleCount: state.puzzleCount,
      finished: entry.finished,
      completionTimeMs: entry.completionTimeMs,
      dnf: entry.dnf,
      lastSolvedAt: entry.lastSolvedAt,
      sessionWins: wins,
      connected: Boolean(roomPlayer && roomPlayer.connected),
    };
  });
}

/**
 * Initializes a single flat Blitz race on `room` for 2+ active players
 * (or 1+ active players when `room.hostSpectates === true`).
 * Generates one shared ordered array of `puzzleCount` puzzles at fixed `difficulty`.
 */
function initBlitzMatch(
  room,
  {
    puzzleCount = undefined,
    difficulty = undefined,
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
        : "Blitz mode requires at least 2 connected players",
    };
  }

  clearBlitzTimers(room);

  const effectivePuzzleCount = sanitizePuzzleCount(
    puzzleCount !== undefined ? puzzleCount : room.puzzleCount,
  );
  const effectiveDifficulty = normalizeDifficulty(
    difficulty !== undefined ? difficulty : room.difficulty,
  );

  room.puzzleCount = effectivePuzzleCount;
  room.difficulty = effectiveDifficulty;
  room.winnerPlayerId = null;
  room.pressureState = null;
  room.timeTrialState = null;

  for (const player of players) {
    player.resetForMatch();
  }

  // Single shared ordered puzzle queue at fixed difficulty for all players
  const puzzles = generatePuzzleBatch(effectivePuzzleCount, effectiveDifficulty, {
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
      puzzlesSolved: 0,
      finished: false,
      completionTimeMs: null,
      dnf: !player.connected,
      lastSolvedAt: null,
    };
  }

  const startingPlayerCount = players.length;
  const halfwayThreshold =
    startingPlayerCount > SILENT_CUTOFF_PLAYER_THRESHOLD
      ? Math.ceil(startingPlayerCount / 2)
      : null;

  const hasCountdown = typeof countdownMs === "number" && countdownMs > 0;
  const currentTime = now();
  const startsAt = hasCountdown ? currentTime + countdownMs : null;
  const roundStartedAt = hasCountdown ? null : currentTime;

  room.blitzState = {
    puzzleCount: effectivePuzzleCount,
    difficulty: effectiveDifficulty,
    puzzles,
    startingPlayerCount,
    halfwayThreshold,
    startsAt,
    roundStartedAt,
    finishedCount: 0,
    cutoffTriggered: false,
    cutoffTimerId: null,
    failsafeTimerId: null,
    stallTimers: new Map(),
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
    puzzleCount: effectivePuzzleCount,
    difficulty: effectiveDifficulty,
    startingPlayerCount,
    playerOrder: [...playerOrder],
  };
}

/**
 * Transitions a Blitz match from `COUNTDOWN` to `ACTIVE` and records `roundStartedAt`.
 */
function unlockBlitzMatch(room, { now = Date.now } = {}) {
  if (!room || room.status !== "COUNTDOWN" || !room.blitzState) {
    return false;
  }
  room.status = "ACTIVE";
  room.blitzState.startsAt = null;
  room.blitzState.roundStartedAt = now();
  room.touchActivity();
  return true;
}

/**
 * Returns the client-safe Blitz state for a specific player (or observer).
 * Never leaks upcoming puzzles or silent cutoff timer details.
 */
function getPlayerBlitzState(room, playerId) {
  const state = room?.blitzState;
  if (!state) return null;

  const entry = state.players[playerId] || null;
  const isObserver = !entry;
  const currentPuzzle =
    !isObserver && !entry.finished && !entry.dnf
      ? state.puzzles[entry.currentPuzzleIndex] || null
      : null;

  return {
    roomId: room.roomId,
    status: room.status,
    startsAt: state.startsAt,
    roundStartedAt: state.roundStartedAt,
    puzzleCount: state.puzzleCount,
    difficulty: state.difficulty,
    isObserver,
    puzzle: toPublicPuzzle(currentPuzzle),
    currentPuzzleIndex: entry ? entry.currentPuzzleIndex : 0,
    puzzlesSolved: entry ? entry.puzzlesSolved : 0,
    finished: entry ? entry.finished : false,
    completionTimeMs: entry ? entry.completionTimeMs : null,
    dnf: entry ? entry.dnf : false,
    players: buildBlitzProgressList(room),
    sessionScores: room.getSessionScoresSnapshot(),
    matchesPlayed: room.matchesPlayed,
  };
}

/**
 * Ends an active Blitz round cleanly. Guarded so it can only execute once per match:
 * 1. Clears all active timers and sets `room.status = "FINISHED"`.
 * 2. Marks any unfinished participants as `dnf = true` (`completionTimeMs = null`).
 * 3. Ranks finishers by `completionTimeMs` asc, then DNFs by `puzzlesSolved` desc / `lastSolvedAt` asc.
 * 4. Increments `sessionWins` for the 1st-place finisher (if at least one player finished).
 */
function endBlitzRound(
  room,
  { reason = "all_finished", now = Date.now, allowCountdown = false } = {},
) {
  if (
    !room ||
    !room.blitzState ||
    (room.status !== "ACTIVE" && !(allowCountdown && room.status === "COUNTDOWN"))
  ) {
    return null;
  }

  const state = room.blitzState;
  clearBlitzTimers(room);
  room.clearCountdownTimer();
  state.startsAt = null;
  room.status = "FINISHED";

  for (const entry of Object.values(state.players)) {
    if (!entry.finished) {
      entry.dnf = true;
      entry.completionTimeMs = null;
    }
  }

  // Determine 1st-place finisher before recording session win
  const preRankings = buildBlitzStandings(room);
  const firstFinisher = preRankings.find((entry) => entry.finished) || null;
  const winnerPlayerId = firstFinisher ? firstFinisher.playerId : null;

  room.winnerPlayerId = winnerPlayerId;
  room.recordMatchResult(winnerPlayerId);

  // Ensure every Blitz participant has a sessionScores entry (even if they disconnected/left)
  for (const entry of Object.values(state.players)) {
    if (room.isSpectatingHost && room.isSpectatingHost(entry.playerId)) continue;
    if (!(entry.playerId in room.sessionScores)) {
      room.sessionScores[entry.playerId] = 0;
    }
  }

  const standings = buildBlitzStandings(room);
  const sessionScores = room.getSessionScoresSnapshot();
  const eventLeaderboard =
    typeof room.recordEventRoundResults === "function"
      ? room.recordEventRoundResults({
          standings,
          winnerPlayerId,
          isTie: false,
        })
      : [];

  return {
    roomId: room.roomId,
    reason,
    puzzleCount: state.puzzleCount,
    difficulty: state.difficulty,
    roundStartedAt: state.roundStartedAt,
    roundEndedAt: now(),
    winnerPlayerId,
    winnerUsername: firstFinisher ? firstFinisher.username : null,
    podium: standings.slice(0, 3),
    standings,
    sessionScores,
    eventLeaderboard,
    matchesPlayed: room.matchesPlayed,
  };
}

/**
 * Authoritatively validates a Blitz puzzle submission for the submitting player only.
 * Advances only the submitting player, records completion time when all puzzles are solved,
 * and signals whether the round should end or whether the 30s silent cutoff should start.
 */
function submitBlitzSolution(
  room,
  playerId,
  { puzzleId, steps } = {},
  { now = Date.now } = {},
) {
  // Guard 1: Match must be ACTIVE
  if (!room || room.status !== "ACTIVE" || !room.blitzState) {
    return { ok: false, error: "Match is not active" };
  }

  const state = room.blitzState;
  const player = room.getPlayer(playerId);
  const entry = state.players[playerId];
  if (!player || !entry) {
    return { ok: false, error: "Player is not active in this match" };
  }

  // Guard 2: Player must not already be finished or DNF
  if (entry.finished) {
    return { ok: false, error: "Player has already finished" };
  }
  if (entry.dnf) {
    return { ok: false, error: "Player is marked DNF" };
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

  // Guard 4: Server-authoritative step validation against current puzzle tiles and target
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

  // Advance ONLY this player
  const solvedAt = now();
  entry.puzzlesSolved += 1;
  entry.lastSolvedAt = solvedAt;
  entry.currentPuzzleIndex += 1;
  player.score = entry.puzzlesSolved;

  let shouldStartSilentCutoff = false;
  let gameOverPayload = null;

  if (entry.puzzlesSolved === state.puzzleCount) {
    entry.finished = true;
    entry.completionTimeMs = Math.max(
      0,
      solvedAt - (state.roundStartedAt ?? solvedAt),
    );
    state.finishedCount += 1;

    if (areAllConnectedPlayersFinished(room)) {
      gameOverPayload = endBlitzRound(room, { reason: "all_finished", now });
    } else if (
      state.startingPlayerCount > SILENT_CUTOFF_PLAYER_THRESHOLD &&
      !state.cutoffTriggered &&
      state.halfwayThreshold !== null &&
      state.finishedCount >= state.halfwayThreshold
    ) {
      state.cutoffTriggered = true;
      shouldStartSilentCutoff = true;
    }
  }

  const nextPuzzle =
    !entry.finished && !gameOverPayload
      ? toPublicPuzzle(state.puzzles[entry.currentPuzzleIndex] || null)
      : null;

  return {
    ok: true,
    playerId: entry.playerId,
    username: entry.username,
    puzzlesSolved: entry.puzzlesSolved,
    puzzleCount: state.puzzleCount,
    currentPuzzleIndex: entry.currentPuzzleIndex,
    finished: entry.finished,
    completionTimeMs: entry.completionTimeMs,
    dnf: entry.dnf,
    nextPuzzle,
    shouldStartSilentCutoff,
    gameOver: Boolean(gameOverPayload),
    gameOverPayload,
  };
}

/**
 * Marks a mid-round disconnecting/leaving player as `dnf = true` (if they haven't already finished)
 * and re-checks whether all remaining connected players have finished.
 */
function markBlitzPlayerDisconnected(room, playerId, { now = Date.now } = {}) {
  if (!room || !room.blitzState) {
    return { updated: false, gameOverPayload: null, progress: null };
  }
  if (room.status !== "ACTIVE" && room.status !== "COUNTDOWN") {
    return { updated: false, gameOverPayload: null, progress: null };
  }

  const state = room.blitzState;
  clearPlayerStallTimer(room, playerId);
  const entry = state.players[playerId];
  if (!entry) {
    return { updated: false, gameOverPayload: null, progress: null };
  }

  let updated = false;
  if (!entry.finished && !entry.dnf) {
    entry.dnf = true;
    entry.completionTimeMs = null;
    updated = true;
  }

  const progress = updated
    ? {
        roomId: room.roomId,
        playerId: entry.playerId,
        username: entry.username,
        puzzlesSolved: entry.puzzlesSolved,
        puzzleCount: state.puzzleCount,
        finished: entry.finished,
        completionTimeMs: entry.completionTimeMs,
        dnf: entry.dnf,
      }
    : null;

  let gameOverPayload = null;
  if (room.status === "ACTIVE" && areAllConnectedPlayersFinished(room)) {
    gameOverPayload = endBlitzRound(room, { reason: "all_finished", now });
  }

  return { updated, progress, gameOverPayload };
}

/**
 * Marks an unfinished player as `dnf = true` when their 60s per-player stall timer expires,
 * and ends the round if all active players are now `finished || dnf`.
 */
function markBlitzPlayerStalled(room, playerId, { now = Date.now } = {}) {
  if (!room || room.status !== "ACTIVE" || !room.blitzState) {
    return { updated: false, progress: null, gameOverPayload: null };
  }

  const state = room.blitzState;
  clearPlayerStallTimer(room, playerId);
  const entry = state.players[playerId];
  if (!entry || entry.finished || entry.dnf) {
    return { updated: false, progress: null, gameOverPayload: null };
  }

  entry.dnf = true;
  entry.completionTimeMs = null;

  const progress = {
    roomId: room.roomId,
    playerId: entry.playerId,
    username: entry.username,
    puzzlesSolved: entry.puzzlesSolved,
    puzzleCount: state.puzzleCount,
    finished: false,
    completionTimeMs: null,
    dnf: true,
  };

  let gameOverPayload = null;
  if (areAllConnectedPlayersFinished(room)) {
    gameOverPayload = endBlitzRound(room, { reason: "stall_cutoff", now });
  }

  return { updated: true, progress, gameOverPayload };
}

/**
 * Removes a kicked player from an active/countdown Blitz round and checks whether
 * the round should conclude (0 remaining participants or all remaining connected racers finished).
 */
function removeBlitzPlayer(room, playerId, { now = Date.now } = {}) {
  if (!room || !room.blitzState) {
    return { removed: false, gameOverPayload: null };
  }
  if (room.status !== "ACTIVE" && room.status !== "COUNTDOWN") {
    return { removed: false, gameOverPayload: null };
  }

  const state = room.blitzState;
  clearPlayerStallTimer(room, playerId);
  const entry = state.players[playerId];
  if (!entry) {
    return { removed: false, gameOverPayload: null };
  }

  if (entry.finished && state.finishedCount > 0) {
    state.finishedCount -= 1;
  }
  delete state.players[playerId];
  state.playerOrder = state.playerOrder.filter((id) => id !== playerId);

  let gameOverPayload = null;
  if (Object.keys(state.players).length === 0) {
    gameOverPayload = endBlitzRound(room, {
      reason: "all_finished",
      now,
      allowCountdown: true,
    });
  } else if (room.status === "ACTIVE" && areAllConnectedPlayersFinished(room)) {
    gameOverPayload = endBlitzRound(room, { reason: "all_finished", now });
  }

  return { removed: true, gameOverPayload };
}

module.exports = {
  DEFAULT_PUZZLE_COUNT,
  ALLOWED_PUZZLE_COUNTS,
  SILENT_CUTOFF_PLAYER_THRESHOLD,
  DEFAULT_SILENT_CUTOFF_MS,
  DEFAULT_STALL_CUTOFF_MS,
  FAILSAFE_TIMEOUT_BY_PUZZLE_COUNT,
  sanitizePuzzleCount,
  getFailsafeTimeoutMs,
  getPuzzleId,
  clearPlayerStallTimer,
  clearBlitzTimers,
  areAllConnectedPlayersFinished,
  buildBlitzProgressList,
  buildBlitzStandings,
  initBlitzMatch,
  unlockBlitzMatch,
  getPlayerBlitzState,
  endBlitzRound,
  submitBlitzSolution,
  markBlitzPlayerDisconnected,
  markBlitzPlayerStalled,
  removeBlitzPlayer,
};
