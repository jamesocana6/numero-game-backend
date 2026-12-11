const {
  ROUND_DURATION_MS,
  clearTimeTrialTimers,
  initTimeTrialMatch,
  unlockTimeTrialMatch,
  getPlayerTimeTrialState,
  endTimeTrialRound,
  submitTimeTrialSolution,
} = require("../../services/timeTrialEngine");

const DEFAULT_COUNTDOWN_MS = 0;

/**
 * Resolves a room from either an explicit roomId payload or the socket's active mapping.
 */
function resolveRoom(activeRooms, socketToRoom, socket, rawRoomId) {
  const normalized =
    typeof rawRoomId === "string" && rawRoomId.trim()
      ? rawRoomId.trim().toUpperCase()
      : socketToRoom.get(socket.id);
  if (!normalized) return null;
  return activeRooms.get(normalized) || null;
}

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
  durationMs = ROUND_DURATION_MS,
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

  if (
    room.activePlayers.length < 2 ||
    room.connectedActivePlayers.length < 2
  ) {
    return {
      ok: false,
      error: "Time Trial mode requires at least 2 connected players",
    };
  }

  room.clearCountdownTimer();
  clearTimeTrialTimers(room);

  const initResult = initTimeTrialMatch(room, {
    difficulty,
    durationMs,
    countdownMs,
    puzzleGenerator,
    now,
  });
  if (!initResult.ok) {
    return initResult;
  }

  // Internal runtime configuration (never serialized to clients)
  room.timeTrialState._runtimeConfig = {
    durationMs,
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

  // Deal starting puzzle & synced clock (`roundStartedAt` / `endsAt`) to each active participant
  for (const player of room.activePlayers) {
    if (!player.socketId || !player.connected) continue;
    const playerState = getPlayerTimeTrialState(room, player.playerId);
    io.to(player.socketId).emit("timeTrial:matchStarted", playerState);
  }

  // Send read-only spectator state to any connected observers
  for (const player of Object.values(room.players)) {
    if (player.role !== "observer" || !player.socketId || !player.connected) {
      continue;
    }
    const observerState = getPlayerTimeTrialState(room, player.playerId);
    io.to(player.socketId).emit("timeTrial:state", observerState);
  }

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
  const fail = (error) => {
    if (typeof ack === "function") ack({ ok: false, error });
  };

  const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
  if (!room) return fail("Room not found");
  if (room.mode !== "time-trial") {
    return fail("Room is not in Time Trial mode");
  }

  const player = room.getPlayer(socket.data.playerId);
  if (!player) return fail("Player is not in this room");
  if (player.role === "observer") {
    return fail("Observers cannot trigger a rematch");
  }

  if (room.status !== "FINISHED") {
    return fail("Match is not finished");
  }

  player.ready = true;
  room.touchActivity();

  const connectedPlayers = room.connectedActivePlayers;
  const allReady =
    connectedPlayers.length >= 2 && connectedPlayers.every((p) => p.ready);

  if (allReady) {
    const effectiveCountdownMs =
      typeof payload?.countdownMs === "number" && payload.countdownMs >= 0
        ? payload.countdownMs
        : defaultCountdownMs;

    const runtimeConfig = room.timeTrialState?._runtimeConfig || {};
    const started = startTimeTrialMatch({
      io,
      room,
      activeRooms,
      durationMs:
        runtimeConfig.durationMs !== undefined
          ? runtimeConfig.durationMs
          : durationMs,
      countdownMs: effectiveCountdownMs,
      puzzleGenerator: runtimeConfig.puzzleGenerator || puzzleGenerator,
      puzzleBatchFetcher:
        runtimeConfig.puzzleBatchFetcher || puzzleBatchFetcher,
      now: runtimeConfig.now || now,
      emitRoomUpdated: true,
    });
    if (!started.ok) {
      return fail(started.error);
    }

    if (typeof ack === "function") {
      ack({ ok: true, started: true, room: started.room });
    }
    return;
  }

  io.to(room.roomId).emit("roomUpdated", room.toPublicState());
  if (typeof ack === "function") {
    ack({ ok: true, started: false });
  }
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
  durationMs = ROUND_DURATION_MS,
  puzzleGenerator = undefined,
  puzzleBatchFetcher = undefined,
  now = Date.now,
}) {
  socket.on("timeTrial:start", (payload = {}, ack) => {
    const fail = (error) => {
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
    if (!room) return fail("Room not found");
    if (room.mode !== "time-trial") {
      return fail("Room is not configured for Time Trial mode");
    }

    const player = room.getPlayer(socket.data.playerId);
    if (!player) return fail("Player is not in this room");
    if (room.hostPlayerId !== player.playerId) {
      return fail("Only the room host can start the game");
    }
    if (room.status !== "WAITING") {
      return fail("Game has already started");
    }

    const connectedPlayers = room.connectedActivePlayers;
    if (connectedPlayers.length < 2) {
      return fail("At least 2 connected players are required to start");
    }
    if (!connectedPlayers.every((p) => p.ready)) {
      return fail("All connected players must be ready to start.");
    }

    const effectiveCountdownMs =
      typeof payload?.countdownMs === "number" && payload.countdownMs >= 0
        ? payload.countdownMs
        : defaultCountdownMs;

    const result = startTimeTrialMatch({
      io,
      room,
      activeRooms,
      difficulty: payload?.difficulty,
      durationMs,
      countdownMs: effectiveCountdownMs,
      puzzleGenerator,
      puzzleBatchFetcher,
      now,
      emitRoomUpdated: true,
    });
    if (!result.ok) {
      return fail(result.error);
    }

    if (typeof ack === "function") {
      ack({ ok: true, room: result.room });
    }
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

module.exports = registerTimeTrialHandlers;
