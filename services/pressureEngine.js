const {
  validateSolution,
  normalizeDifficulty,
} = require("./solutionValidator");
const {
  generatePuzzle,
  generatePuzzleBatch,
  toPublicPuzzle,
} = require("./puzzleService");

const DEFAULT_POINTS_TO_WIN = 5;
const ALLOWED_POINTS_TO_WIN = new Set([3, 5, 7]);
const INITIAL_QUEUE_SIZE = 10;
const REPLENISH_THRESHOLD = 3;
const REPLENISH_BATCH_SIZE = 8;
const INITIAL_REROLLS = 3;

/**
 * Validates `pointsToWin` against allowed values (3, 5, or 7), defaulting to 5.
 */
function sanitizePointsToWin(rawValue) {
  const parsed = Number(rawValue);
  if (Number.isInteger(parsed) && ALLOWED_POINTS_TO_WIN.has(parsed)) {
    return parsed;
  }
  return DEFAULT_POINTS_TO_WIN;
}

/**
 * Pure tug-of-war scoring rule matching frontend `MultiPressure.js`:
 * - Scorer always increments by +1.
 * - Once `scorerScore + opponentScore + 1 > pointsToWin`, steals 1 point from opponent.
 * - Reaching `pointsToWin` wins immediately.
 */
function applyPressureScore({
  scorerScore,
  opponentScore,
  pointsToWin = DEFAULT_POINTS_TO_WIN,
}) {
  const targetPoints = sanitizePointsToWin(pointsToWin);
  const nextScorerScore = scorerScore + 1;
  const stolePoint =
    nextScorerScore + opponentScore > targetPoints && opponentScore > 0;
  const nextOpponentScore = stolePoint
    ? Math.max(0, opponentScore - 1)
    : opponentScore;
  const isWinner = nextScorerScore >= targetPoints;

  return {
    scorerScore: nextScorerScore,
    opponentScore: nextOpponentScore,
    stolePoint,
    isWinner,
  };
}

/**
 * Maps `(score1, score2, pointsToWin)` onto the shared tug-of-war bar slots,
 * matching frontend `PressureDots.js` (`"player1" | "empty" | "player2"`).
 */
function getPressureBarSlots({
  score1,
  score2,
  pointsToWin = DEFAULT_POINTS_TO_WIN,
}) {
  const total = parseInt(pointsToWin, 10);
  const s1 = parseInt(score1, 10);
  const s2 = parseInt(score2, 10);
  const slots = [];
  for (let i = 0; i < total; i++) {
    if (s1 > i) {
      slots.push("player1");
    } else if (i + s2 < total) {
      slots.push("empty");
    } else {
      slots.push("player2");
    }
  }
  return slots;
}

/**
 * Computes current `{ scores, barSlots }` for a room's Pressure state using stable `playerOrder`.
 */
function buildPressureScoreSnapshot(room) {
  const state = room.pressureState;
  const [p1Id, p2Id] = state ? state.playerOrder : [];
  const p1 = p1Id ? room.getPlayer(p1Id) : null;
  const p2 = p2Id ? room.getPlayer(p2Id) : null;
  const score1 = p1 ? p1.score : 0;
  const score2 = p2 ? p2.score : 0;

  const scores = {};
  if (p1Id) scores[p1Id] = score1;
  if (p2Id) scores[p2Id] = score2;

  const pointsToWin = state ? state.pointsToWin : room.pointsToWin;
  const barSlots = getPressureBarSlots({ score1, score2, pointsToWin });

  return { scores, barSlots, playerOrder: state ? [...state.playerOrder] : [] };
}

/**
 * Appends another batch of puzzles to a player's independent queue whenever
 * their remaining unseen puzzles drop to `<= threshold`.
 */
function ensureQueueCapacity(
  board,
  difficulty,
  {
    threshold = REPLENISH_THRESHOLD,
    batchSize = REPLENISH_BATCH_SIZE,
    puzzleGenerator = generatePuzzle,
  } = {},
) {
  const remainingUnseen = board.puzzles.length - 1 - board.currentIndex;
  if (remainingUnseen > threshold) {
    return false;
  }

  const lastPuzzle = board.puzzles[board.puzzles.length - 1];
  const nextBatch = generatePuzzleBatch(batchSize, difficulty, {
    lastTarget: lastPuzzle ? lastPuzzle.target : null,
    puzzleGenerator,
  });
  board.puzzles.push(...nextBatch);
  return true;
}

/**
 * Initializes a strictly 1v1 Pressure match on `room` with independent puzzle queues,
 * reset scores (`0-0`), and `rerollsRemaining = 3` per player.
 */
function initPressureMatch(
  room,
  {
    pointsToWin = undefined,
    difficulty = undefined,
    countdownMs = 0,
    initialQueueSize = INITIAL_QUEUE_SIZE,
    puzzleGenerator = generatePuzzle,
  } = {},
) {
  const players = room.activePlayers;
  if (players.length !== 2) {
    return {
      ok: false,
      error: "Pressure mode requires strictly 2 players (1v1)",
    };
  }

  const effectivePointsToWin = sanitizePointsToWin(
    pointsToWin !== undefined ? pointsToWin : room.pointsToWin,
  );
  const effectiveDifficulty = normalizeDifficulty(
    difficulty !== undefined ? difficulty : room.difficulty,
  );

  room.pointsToWin = effectivePointsToWin;
  room.scoreToWin = effectivePointsToWin;
  room.difficulty = effectiveDifficulty;
  room.winnerPlayerId = null;

  for (const player of players) {
    player.resetForMatch();
  }

  const [player1, player2] = players;
  const boards = {};
  for (const player of players) {
    boards[player.playerId] = {
      puzzles: generatePuzzleBatch(initialQueueSize, effectiveDifficulty, {
        puzzleGenerator,
      }),
      currentIndex: 0,
      rerollsRemaining: INITIAL_REROLLS,
      puzzlesSolved: 0,
    };
  }

  const hasCountdown = typeof countdownMs === "number" && countdownMs > 0;
  const startsAt = hasCountdown ? Date.now() + countdownMs : null;

  room.pressureState = {
    pointsToWin: effectivePointsToWin,
    difficulty: effectiveDifficulty,
    startsAt,
    playerOrder: [player1.playerId, player2.playerId],
    boards,
  };

  room.status = hasCountdown ? "COUNTDOWN" : "ACTIVE";
  room.touchActivity();

  return {
    ok: true,
    status: room.status,
    startsAt,
    pointsToWin: effectivePointsToWin,
    difficulty: effectiveDifficulty,
    playerOrder: [...room.pressureState.playerOrder],
  };
}

/**
 * Unlocks boards after the optional pre-match countdown completes.
 */
function unlockPressureMatch(room) {
  if (!room || room.status !== "COUNTDOWN" || !room.pressureState) {
    return false;
  }
  room.status = "ACTIVE";
  room.pressureState.startsAt = null;
  room.touchActivity();
  return true;
}

/**
 * Returns the private Pressure state (current puzzle + rerolls + score bar) for a specific player.
 * Used at match start, rematch, and mid-match reconnect.
 */
function getPlayerPressureState(room, playerId) {
  const state = room.pressureState;
  if (!state) return null;

  const board = state.boards[playerId];
  if (!board) return null;

  const currentPuzzle = board.puzzles[board.currentIndex] || null;
  const { scores, barSlots, playerOrder } = buildPressureScoreSnapshot(room);

  return {
    roomId: room.roomId,
    status: room.status,
    startsAt: state.startsAt,
    pointsToWin: state.pointsToWin,
    difficulty: state.difficulty,
    playerOrder,
    scores,
    barSlots,
    sessionScores: room.getSessionScoresSnapshot(),
    matchesPlayed: room.matchesPlayed,
    puzzle: toPublicPuzzle(currentPuzzle),
    rerollsRemaining: board.rerollsRemaining,
    puzzlesSolved: board.puzzlesSolved,
  };
}

/**
 * Server-authoritatively validates a player's solution against their current `puzzleId`,
 * updates tug-of-war scores, checks win condition, and advances ONLY the submitting player.
 */
function submitPressureSolution(
  room,
  playerId,
  { puzzleId, steps } = {},
  {
    threshold = REPLENISH_THRESHOLD,
    batchSize = REPLENISH_BATCH_SIZE,
    puzzleGenerator = generatePuzzle,
  } = {},
) {
  // Guard 1: Ignore submissions unless match is ACTIVE (prevents race conditions on wins/countdown)
  if (room.status !== "ACTIVE" || !room.pressureState) {
    return { ok: false, error: "Match is not active" };
  }

  const state = room.pressureState;
  const player = room.getPlayer(playerId);
  const board = state.boards[playerId];
  if (!player || !board) {
    return { ok: false, error: "Player is not active in this match" };
  }

  const opponentId = state.playerOrder.find((id) => id !== playerId);
  const opponent = opponentId ? room.getPlayer(opponentId) : null;
  if (!opponent) {
    return { ok: false, error: "Opponent not found" };
  }

  const currentPuzzle = board.puzzles[board.currentIndex];
  if (!currentPuzzle) {
    return { ok: false, error: "No active puzzle for player" };
  }

  // Guard 2: Strictly validate puzzleId so duplicate or stale submissions cannot double-score
  if (typeof puzzleId !== "string" || puzzleId !== currentPuzzle.puzzleId) {
    return { ok: false, error: "Stale or invalid puzzleId" };
  }

  // Guard 3: Authoritatively validate the submitted step sequence against server puzzle tiles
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

  // Apply tug-of-war scoring
  const scoreResult = applyPressureScore({
    scorerScore: player.score,
    opponentScore: opponent.score,
    pointsToWin: state.pointsToWin,
  });

  player.score = scoreResult.scorerScore;
  opponent.score = scoreResult.opponentScore;
  board.puzzlesSolved += 1;

  const { scores, barSlots, playerOrder } = buildPressureScoreSnapshot(room);

  // Check immediate win condition
  if (scoreResult.isWinner) {
    room.status = "FINISHED";
    room.winnerPlayerId = player.playerId;
    room.recordMatchResult(player.playerId);

    const { sessionScores, standings } = room.buildScoreSummary();

    return {
      ok: true,
      gameOver: true,
      stolePoint: scoreResult.stolePoint,
      scorerPlayerId: player.playerId,
      scorerUsername: player.username,
      opponentPlayerId: opponent.playerId,
      winnerPlayerId: player.playerId,
      winnerUsername: player.username,
      loserPlayerId: opponent.playerId,
      pointsToWin: state.pointsToWin,
      scores,
      sessionScores,
      matchesPlayed: room.matchesPlayed,
      standings,
      playerOrder,
      barSlots,
    };
  }

  // Advance ONLY this player's board; opponent's puzzle is completely untouched
  board.currentIndex += 1;
  const queueReplenished = ensureQueueCapacity(board, state.difficulty, {
    threshold,
    batchSize,
    puzzleGenerator,
  });

  const nextPuzzle = toPublicPuzzle(board.puzzles[board.currentIndex]);

  return {
    ok: true,
    gameOver: false,
    stolePoint: scoreResult.stolePoint,
    scorerPlayerId: player.playerId,
    scorerUsername: player.username,
    opponentPlayerId: opponent.playerId,
    pointsToWin: state.pointsToWin,
    scores,
    playerOrder,
    barSlots,
    nextPuzzle,
    rerollsRemaining: board.rerollsRemaining,
    queueReplenished,
  };
}

/**
 * Handles a player's personal reroll request:
 * - Requires `room.status === "ACTIVE"` and `rerollsRemaining > 0`.
 * - Decrements `rerollsRemaining`, advances ONLY that player's queue, and replenishes if needed.
 * - Does NOT affect scores or the opponent's board.
 */
function rerollPressurePuzzle(
  room,
  playerId,
  {
    threshold = REPLENISH_THRESHOLD,
    batchSize = REPLENISH_BATCH_SIZE,
    puzzleGenerator = generatePuzzle,
  } = {},
) {
  if (room.status !== "ACTIVE" || !room.pressureState) {
    return { ok: false, error: "Match is not active" };
  }

  const state = room.pressureState;
  const board = state.boards[playerId];
  if (!board) {
    return { ok: false, error: "Player is not active in this match" };
  }

  if (board.rerollsRemaining <= 0) {
    return { ok: false, error: "No rerolls remaining" };
  }

  room.touchActivity();
  board.rerollsRemaining -= 1;
  board.currentIndex += 1;

  const queueReplenished = ensureQueueCapacity(board, state.difficulty, {
    threshold,
    batchSize,
    puzzleGenerator,
  });

  const nextPuzzle = toPublicPuzzle(board.puzzles[board.currentIndex]);

  return {
    ok: true,
    puzzle: nextPuzzle,
    rerollsRemaining: board.rerollsRemaining,
    queueReplenished,
  };
}

/**
 * Ends an active/countdown Pressure match by forfeit when a player leaves permanently
 * or fails to reconnect within the grace period, without corrupting sessionScores.
 */
function forfeitPressureMatch(room, departingPlayer) {
  if (
    !room ||
    (room.status !== "ACTIVE" && room.status !== "COUNTDOWN") ||
    !room.pressureState
  ) {
    return null;
  }

  room.clearCountdownTimer();
  const remainingWinner =
    room.connectedActivePlayers[0] || room.activePlayers[0] || null;
  const winnerPlayerId = remainingWinner ? remainingWinner.playerId : null;

  room.status = "FINISHED";
  room.winnerPlayerId = winnerPlayerId;
  room.recordMatchResult(winnerPlayerId);

  const { scores, sessionScores, standings } = room.buildScoreSummary();
  if (departingPlayer && !(departingPlayer.playerId in scores)) {
    const departingWins =
      room.sessionScores[departingPlayer.playerId] ??
      departingPlayer.sessionWins ??
      0;
    scores[departingPlayer.playerId] = departingPlayer.score;
    sessionScores[departingPlayer.playerId] = departingWins;
    standings.push({
      playerId: departingPlayer.playerId,
      username: departingPlayer.username,
      score: departingPlayer.score,
      sessionWins: departingWins,
      connected: false,
    });
    standings.sort((a, b) => b.score - a.score);
  }

  const { barSlots, playerOrder } = buildPressureScoreSnapshot(room);

  return {
    roomId: room.roomId,
    winnerPlayerId,
    winnerUsername: remainingWinner ? remainingWinner.username : null,
    loserPlayerId: departingPlayer ? departingPlayer.playerId : null,
    reason: "forfeit",
    pointsToWin: room.pressureState.pointsToWin,
    scores,
    sessionScores,
    matchesPlayed: room.matchesPlayed,
    standings,
    playerOrder,
    barSlots,
  };
}

module.exports = {
  DEFAULT_POINTS_TO_WIN,
  ALLOWED_POINTS_TO_WIN,
  INITIAL_QUEUE_SIZE,
  REPLENISH_THRESHOLD,
  REPLENISH_BATCH_SIZE,
  INITIAL_REROLLS,
  sanitizePointsToWin,
  applyPressureScore,
  getPressureBarSlots,
  buildPressureScoreSnapshot,
  ensureQueueCapacity,
  initPressureMatch,
  unlockPressureMatch,
  getPlayerPressureState,
  submitPressureSolution,
  rerollPressurePuzzle,
  forfeitPressureMatch,
};
