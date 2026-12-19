const {
  resolveRoom,
  resolveCountdownMs,
  emitMatchStartStates,
  prepareMatchStart,
  handleModeRematch,
} = require("./socketUtils");
const { clearBlitzTimers } = require("../../services/blitzEngine");
const {
  ROUND_DURATION_MS,
  clearTimeTrialTimers,
  initTimeTrialMatch,
  unlockTimeTrialMatch,
  getPlayerTimeTrialState,
  endTimeTrialRound,
  submitTimeTrialSolution,
  removeTimeTrialPlayer,
} = require("../../services/timeTrialEngine");

const DEFAULT_COUNTDOWN_MS = 0;

/**
 * Broadcasts `timeTrial:gameOver` and `roomUpdated` when a Time Trial round ends.
 */
function emitTimeTrialGameOver({ io, room, gameOverPayload }) {
  if (!gameOverPayload) return;
  io.to(room.roomId).emit("timeTrial:gameOver", gameOverPayload);
  io.to(room.roomId).emit("roomUpdated", room.toPublicState());
}

/**
 * Schedules the authoritative 60-second round-end timer on the server.
 */
function scheduleRoundEndTimer({
  io,
  room,
  activeRooms = null,
  now = Date.now,
}) {
  const state = room?.timeTrialState;
  if (!state || room.status !== "ACTIVE") return;

  if (state.roundTimerId) {
    clearTimeout(state.roundTimerId);
    state.roundTimerId = null;
  }

  state.roundTimerId = setTimeout(() => {
    state.roundTimerId = null;
    if (activeRooms && activeRooms.get(room.roomId) !== room) return;
    const gameOverPayload = endTimeTrialRound(room, {
      reason: "timeout",
      now,
    });
    if (gameOverPayload) {
      emitTimeTrialGameOver({ io, room, gameOverPayload });
    }
  }, state.durationMs);
}

/**
 * Starts a Time Trial match on `room` for 2+ connected active players:
 * generates an initial shared batch of 5 puzzles, deals puzzle 0 to every participant,
 * optionally enforces a countdown lock, and arms the authoritative 60-second clock.
 */
function startTimeTrialMatch({
  io,
  room,
  activeRooms = null,
  difficulty = undefined,
  durationMs = undefined,
  countdownMs = DEFAULT_COUNTDOWN_MS,
  puzzleGenerator = undefined,
  puzzleBatchFetcher = undefined,
  now = Date.now,
  emitMatchFound = false,
  emitRoomUpdated = true,
}) {
  if (room.mode !== "time-trial") {
    return { ok: false, error: "Room is not configured for Time Trial mode" };
  }

  const minPlayers = room.getMinPlayersToStart();
  if (
    room.activePlayers.length < minPlayers ||
    room.connectedActivePlayers.length < minPlayers
  ) {
    return {
      ok: false,
      error: room.hostSpectates
        ? "At least 1 connected player is required to start"
        : "Time Trial mode requires at least 2 connected players",
    };
  }

  const effectiveDurationMs =
    typeof durationMs === "number" && durationMs > 0
      ? durationMs
      : (room.durationSeconds || 60) * 1000;

  room.clearCountdownTimer();
  clearBlitzTimers(room);
  clearTimeTrialTimers(room);

  const initResult = initTimeTrialMatch(room, {
    difficulty,
    durationMs: effectiveDurationMs,
    countdownMs,
    puzzleGenerator,
    now,
  });
  if (!initResult.ok) {
    return initResult;
  }

  // Internal runtime configuration (never serialized to clients)
  room.timeTrialState._runtimeConfig = {
    durationMs: effectiveDurationMs,
    puzzleGenerator,
    puzzleBatchFetcher,
    now,
  };

  const publicState = room.toPublicState();
  if (emitMatchFound) {
    io.to(room.roomId).emit("matchFound", {
      roomId: room.roomId,
      room: publicState,
    });
  }

  emitMatchStartStates({
    io,
    room,
    startEvent: "timeTrial:matchStarted",
    stateEvent: "timeTrial:state",
    getState: getPlayerTimeTrialState,
  });

  if (room.status === "ACTIVE") {
    scheduleRoundEndTimer({ io, room, activeRooms, now });
  } else if (room.status === "COUNTDOWN" && countdownMs > 0) {
    room.countdownTimerId = setTimeout(() => {
      room.countdownTimerId = null;
      if (activeRooms && activeRooms.get(room.roomId) !== room) return;
      if (!unlockTimeTrialMatch(room, { now })) return;

      io.to(room.roomId).emit("timeTrial:unlocked", {
        roomId: room.roomId,
        status: room.status,
        roundStartedAt: room.timeTrialState.roundStartedAt,
        endsAt: room.timeTrialState.endsAt,
      });
      io.to(room.roomId).emit("roomUpdated", room.toPublicState());

      scheduleRoundEndTimer({ io, room, activeRooms, now });
    }, countdownMs);
  }

  if (emitRoomUpdated) {
    io.to(room.roomId).emit("roomUpdated", publicState);
  }

  return { ok: true, room: publicState };
}

/**
 * Handles a player being kicked by the host during an active/countdown Time Trial round:
 * removes them from active participants and ends the round cleanly if 0 participants remain.
 */
function handleTimeTrialPlayerKick({ io, room, playerId, now = undefined }) {
  if (!room || room.mode !== "time-trial" || !room.timeTrialState) return null;

  const runtimeNow = now || room.timeTrialState._runtimeConfig?.now || Date.now;
  const { gameOverPayload } = removeTimeTrialPlayer(room, playerId, {
    now: runtimeNow,
  });

  if (gameOverPayload) {
    emitTimeTrialGameOver({ io, room, gameOverPayload });
  }

  return gameOverPayload;
}

/**
 * Ends an active or countdown Time Trial round early at the host's request,
 * locking current scores and emitting `timeTrial:gameOver` (`reason: "host_ended"`).
 */
function endTimeTrialRoundEarly({ io, room, now = undefined }) {
  if (!room || room.mode !== "time-trial" || !room.timeTrialState) return null;
  const runtimeNow = now || room.timeTrialState._runtimeConfig?.now || Date.now;
  const gameOverPayload = endTimeTrialRound(room, {
    reason: "host_ended",
    now: runtimeNow,
    allowCountdown: true,
  });
  if (gameOverPayload) {
    emitTimeTrialGameOver({ io, room, gameOverPayload });
  }
  return gameOverPayload;
}

/**
 * Play Again CTA for FINISHED Time Trial rooms: resets scores, generates a fresh
 * 5-puzzle shared batch, and restarts the 60s clock once all connected players opt in,
 * preserving persistent session head-to-head / win scores.
 */
function handleTimeTrialRematch({
  io,
  socket,
  activeRooms,
  socketToRoom,
  payload = {},
  ack,
  defaultCountdownMs = DEFAULT_COUNTDOWN_MS,
  durationMs = ROUND_DURATION_MS,
  puzzleGenerator = undefined,
  puzzleBatchFetcher = undefined,
  now = Date.now,
}) {
  return handleModeRematch({
    io,
    socket,
    activeRooms,
    socketToRoom,
    payload,
    ack,
    expectedMode: "time-trial",
    modeMismatchError: "Room is not in Time Trial mode",
    defaultCountdownMs,
    startRound: (room, countdownMs) => {
      const cfg = room.timeTrialState?._runtimeConfig || {};
      return startTimeTrialMatch({
        io,
        room,
        activeRooms,
        durationMs: cfg.durationMs !== undefined ? cfg.durationMs : durationMs,
        countdownMs,
        puzzleGenerator: cfg.puzzleGenerator || puzzleGenerator,
        puzzleBatchFetcher: cfg.puzzleBatchFetcher || puzzleBatchFetcher,
        now: cfg.now || now,
        emitRoomUpdated: true,
      });
    },
  });
}

/**
 * Registers Socket.IO listeners for Time Trial multiplayer matches:
 * - `timeTrial:start`: host starts a WAITING Time Trial room
 * - `timeTrial:submit`: validates steps against current puzzleId & endsAt, prefetches +5, advances player
 * - `timeTrial:rematch`: Play Again CTA for FINISHED Time Trial rooms
 */
function registerTimeTrialHandlers({
  io,
  socket,
  activeRooms,
  socketToRoom,
  defaultCountdownMs = DEFAULT_COUNTDOWN_MS,
  durationMs = undefined,
  puzzleGenerator = undefined,
  puzzleBatchFetcher = undefined,
  now = Date.now,
}) {
  socket.on("timeTrial:start", (payload = {}, ack) => {
    const fail = (error) => {
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const prep = prepareMatchStart({
      activeRooms,
      socketToRoom,
      socket,
      payload,
      expectedMode: "time-trial",
      modeMismatchError: "Room is not configured for Time Trial mode",
    });
    if (!prep.ok) return fail(prep.error);

    const result = startTimeTrialMatch({
      io,
      room: prep.room,
      activeRooms,
      difficulty: payload?.difficulty,
      durationMs:
        typeof durationMs === "number"
          ? durationMs
          : prep.room.durationSeconds * 1000,
      countdownMs: resolveCountdownMs(payload, defaultCountdownMs),
      puzzleGenerator,
      puzzleBatchFetcher,
      now,
      emitRoomUpdated: true,
    });
    if (!result.ok) return fail(result.error);
    if (typeof ack === "function") ack({ ok: true, room: result.room });
  });

  // Authoritatively validates a Time Trial solution for the submitting player only
  socket.on("timeTrial:submit", async (payload = {}, ack) => {
    const fail = (error) => {
      socket.emit("timeTrial:invalidMove", {
        puzzleId: payload?.puzzleId || null,
        message: error,
      });
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
    if (!room) return fail("Room not found");
    if (room.mode !== "time-trial") {
      return fail("Room is not in Time Trial mode");
    }

    const player = room.getPlayer(socket.data.playerId);
    if (!player) return fail("Player is not in this room");

    const runtimeConfig = room.timeTrialState?._runtimeConfig || {};
    const result = await submitTimeTrialSolution(
      room,
      player.playerId,
      { puzzleId: payload?.puzzleId, steps: payload?.steps },
      {
        puzzleGenerator: runtimeConfig.puzzleGenerator || puzzleGenerator,
        puzzleBatchFetcher:
          runtimeConfig.puzzleBatchFetcher || puzzleBatchFetcher,
        now: runtimeConfig.now || now,
      },
    );
    if (!result.ok) {
      return fail(result.error);
    }

    // Broadcast lightweight live score update to the room
    io.to(room.roomId).emit("timeTrial:scoreUpdated", {
      roomId: room.roomId,
      playerId: result.playerId,
      username: result.username,
      score: result.score,
      scores: result.scores,
    });

    // Deliver the next puzzle ONLY to the submitting player (if round is still active)
    if (result.nextPuzzle && room.status === "ACTIVE") {
      socket.emit("timeTrial:puzzle", {
        roomId: room.roomId,
        puzzle: result.nextPuzzle,
        currentPuzzleIndex: result.currentPuzzleIndex,
        score: result.score,
      });
    }

    io.to(room.roomId).emit("roomUpdated", room.toPublicState());

    if (typeof ack === "function") {
      ack({
        ok: true,
        score: result.score,
        scores: result.scores,
        currentPuzzleIndex: result.currentPuzzleIndex,
        puzzle: result.nextPuzzle,
      });
    }
  });

  socket.on("timeTrial:rematch", (payload = {}, ack) => {
    handleTimeTrialRematch({
      io,
      socket,
      activeRooms,
      socketToRoom,
      payload,
      ack,
      defaultCountdownMs,
      durationMs,
      puzzleGenerator,
      puzzleBatchFetcher,
      now,
    });
  });
}

registerTimeTrialHandlers.startTimeTrialMatch = startTimeTrialMatch;
registerTimeTrialHandlers.handleTimeTrialRematch = handleTimeTrialRematch;
registerTimeTrialHandlers.handleTimeTrialPlayerKick = handleTimeTrialPlayerKick;
registerTimeTrialHandlers.endTimeTrialRoundEarly = endTimeTrialRoundEarly;
registerTimeTrialHandlers.emitTimeTrialGameOver = emitTimeTrialGameOver;

module.exports = registerTimeTrialHandlers;
