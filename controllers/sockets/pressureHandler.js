const Room = require("../../models/Room");
const {
  initPressureMatch,
  unlockPressureMatch,
  getPlayerPressureState,
  submitPressureSolution,
  rerollPressurePuzzle,
} = require("../../services/pressureEngine");
const {
  startBlitzMatch,
  handleBlitzRematch,
} = require("./blitzHandler");
const {
  startTimeTrialMatch,
  handleTimeTrialRematch,
} = require("./timeTrialHandler");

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
 * Starts a strictly 1v1 Pressure match on `room`, deals independent initial puzzle queues
 * to each player privately, optionally enforces a brief pre-match countdown lock, and
 * broadcasts `roomUpdated`.
 */
function startPressureMatch({
  io,
  room,
  activeRooms = null,
  pointsToWin = undefined,
  difficulty = undefined,
  countdownMs = DEFAULT_COUNTDOWN_MS,
  puzzleGenerator = undefined,
  emitMatchFound = false,
  emitRoomUpdated = true,
}) {
  if (room.mode !== "pressure") {
    return { ok: false, error: "Room is not configured for Pressure mode" };
  }

  if (
    room.activePlayers.length !== 2 ||
    room.connectedActivePlayers.length !== 2
  ) {
    return {
      ok: false,
      error: "Pressure mode requires strictly 2 connected players (1v1)",
    };
  }

  room.clearCountdownTimer();

  const initResult = initPressureMatch(room, {
    pointsToWin,
    difficulty,
    countdownMs,
    puzzleGenerator,
  });
  if (!initResult.ok) {
    return initResult;
  }

  const publicState = room.toPublicState();
  if (emitMatchFound) {
    io.to(room.roomId).emit("matchFound", {
      roomId: room.roomId,
      room: publicState,
    });
  }

  // Send each player their own private starting board & reroll count (never expose opponent's queue)
  for (const player of room.activePlayers) {
    if (!player.socketId) continue;
    const privateState = getPlayerPressureState(room, player.playerId);
    io.to(player.socketId).emit("pressure:matchStarted", privateState);
  }

  // Optional brief pre-match countdown lock before unlocking both boards simultaneously
  if (room.status === "COUNTDOWN" && countdownMs > 0) {
    room.countdownTimerId = setTimeout(() => {
      room.countdownTimerId = null;
      if (activeRooms && activeRooms.get(room.roomId) !== room) return;
      if (!unlockPressureMatch(room)) return;

      io.to(room.roomId).emit("pressure:unlocked", {
        roomId: room.roomId,
        status: room.status,
      });
      io.to(room.roomId).emit("roomUpdated", room.toPublicState());
    }, countdownMs);
  }

  if (emitRoomUpdated) {
    io.to(room.roomId).emit("roomUpdated", publicState);
  }

  return { ok: true, room: publicState };
}

/**
 * Registers Socket.IO listeners for Pressure (strictly 1v1 tug-of-war):
 * - `startGame` / `pressure:start`: host starts a private 1v1 Pressure match
 * - `pressure:submit`: validates steps against player's current puzzleId, updates tug-of-war score
 * - `pressure:reroll`: consumes 1 of 3 personal rerolls and deals only that player's next puzzle
 * - `pressure:rematch` / `rematch`: resets scores & rerolls with fresh queues while keeping sessionScores
 * - `playerReady`: toggles waiting-lobby readiness
 */
function registerPressureHandlers({
  io,
  socket,
  activeRooms,
  socketToRoom,
  defaultCountdownMs = DEFAULT_COUNTDOWN_MS,
  silentCutoffMs = undefined,
  stallCutoffMs = undefined,
  failsafeTimeoutMs = undefined,
  timeTrialDurationMs = undefined,
  puzzleGenerator = undefined,
  puzzleBatchFetcher = undefined,
  now = Date.now,
}) {
  const handleStart = (payload = {}, ack) => {
    const fail = (error) => {
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
    if (!room) return fail("Room not found");

    const player = room.getPlayer(socket.data.playerId);
    if (!player) return fail("Player is not in this room");

    if (room.hostPlayerId !== player.playerId) {
      return fail("Only the room host can start the game");
    }

    if (room.status !== "WAITING") {
      return fail("Game has already started");
    }

    const activePlayers = room.activePlayers;
    const connectedPlayers = room.connectedActivePlayers;

    // Enforce mode rules by active player count (1-2: pressure/blitz/time-trial; 3+: blitz/time-trial)
    if (!Room.isModeAllowedForPlayerCount(room.mode, activePlayers.length)) {
      const error =
        room.mode === "pressure"
          ? "Pressure mode is only available for 1-2 players."
          : "Current mode is not allowed for this player count.";
      return fail(error);
    }

    // Enforce connected player count (=== 2 for pressure, >= 2 for blitz and time-trial)
    if (room.mode === "pressure") {
      if (activePlayers.length !== 2 || connectedPlayers.length !== 2) {
        return fail("Pressure mode requires strictly 2 connected players (1v1)");
      }
    } else if (connectedPlayers.length < 2) {
      return fail("At least 2 connected players are required to start");
    }

    // Require all connected active players to be ready before starting
    if (!connectedPlayers.every((p) => p.ready)) {
      return fail("All connected players must be ready to start.");
    }

    if (room.mode === "pressure") {
      const effectiveCountdownMs =
        typeof payload?.countdownMs === "number" && payload.countdownMs >= 0
          ? payload.countdownMs
          : defaultCountdownMs;

      const result = startPressureMatch({
        io,
        room,
        activeRooms,
        pointsToWin: payload?.pointsToWin,
        difficulty: payload?.difficulty,
        countdownMs: effectiveCountdownMs,
        puzzleGenerator,
        emitRoomUpdated: true,
      });

      if (!result.ok) {
        return fail(result.error);
      }

      if (typeof ack === "function") {
        ack({ ok: true, room: result.room });
      }
      return;
    }

    if (room.mode === "blitz") {
      const effectiveCountdownMs =
        typeof payload?.countdownMs === "number" && payload.countdownMs >= 0
          ? payload.countdownMs
          : defaultCountdownMs;

      const result = startBlitzMatch({
        io,
        room,
        activeRooms,
        puzzleCount: payload?.puzzleCount,
        difficulty: payload?.difficulty,
        countdownMs: effectiveCountdownMs,
        silentCutoffMs,
        stallCutoffMs,
        failsafeTimeoutMs,
        puzzleGenerator,
        now,
        emitRoomUpdated: true,
      });

      if (!result.ok) {
        return fail(result.error);
      }

      if (typeof ack === "function") {
        ack({ ok: true, room: result.room });
      }
      return;
    }

    if (room.mode === "time-trial") {
      const effectiveCountdownMs =
        typeof payload?.countdownMs === "number" && payload.countdownMs >= 0
          ? payload.countdownMs
          : defaultCountdownMs;

      const result = startTimeTrialMatch({
        io,
        room,
        activeRooms,
        difficulty: payload?.difficulty,
        durationMs: timeTrialDurationMs,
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
      return;
    }

    return fail("Unsupported game mode");
  };

  socket.on("startGame", handleStart);
  socket.on("pressure:start", handleStart);

  // Authoritatively validates a Pressure puzzle submission for the submitting player only
  socket.on("pressure:submit", (payload = {}, ack) => {
    const fail = (error) => {
      socket.emit("pressure:invalidMove", {
        puzzleId: payload?.puzzleId || null,
        message: error,
      });
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
    if (!room) return fail("Room not found");
    if (room.mode !== "pressure") {
      return fail("Room is not in Pressure mode");
    }

    const player = room.getPlayer(socket.data.playerId);
    if (!player) return fail("Player is not in this room");

    const result = submitPressureSolution(
      room,
      player.playerId,
      { puzzleId: payload?.puzzleId, steps: payload?.steps },
      { puzzleGenerator },
    );
    if (!result.ok) {
      return fail(result.error);
    }

    // Broadcast tug-of-war score update + stolePoint flag to both players
    io.to(room.roomId).emit("pressure:scoreUpdated", {
      roomId: room.roomId,
      scorerPlayerId: result.scorerPlayerId,
      scorerUsername: result.scorerUsername,
      opponentPlayerId: result.opponentPlayerId,
      stolePoint: result.stolePoint,
      pointsToWin: result.pointsToWin,
      scores: result.scores,
      playerOrder: result.playerOrder,
      barSlots: result.barSlots,
    });

    if (result.gameOver) {
      io.to(room.roomId).emit("pressure:gameOver", {
        roomId: room.roomId,
        winnerPlayerId: result.winnerPlayerId,
        winnerUsername: result.winnerUsername,
        loserPlayerId: result.loserPlayerId,
        reason: "score",
        pointsToWin: result.pointsToWin,
        scores: result.scores,
        sessionScores: result.sessionScores,
        matchesPlayed: result.matchesPlayed,
        standings: result.standings,
        playerOrder: result.playerOrder,
        barSlots: result.barSlots,
      });
      io.to(room.roomId).emit("roomUpdated", room.toPublicState());

      if (typeof ack === "function") {
        ack({
          ok: true,
          gameOver: true,
          stolePoint: result.stolePoint,
          winnerPlayerId: result.winnerPlayerId,
          scores: result.scores,
          sessionScores: result.sessionScores,
          barSlots: result.barSlots,
        });
      }
      return;
    }

    // Advance ONLY the submitting player to their next puzzle; opponent's board is untouched
    socket.emit("pressure:puzzle", {
      roomId: room.roomId,
      puzzle: result.nextPuzzle,
      rerollsRemaining: result.rerollsRemaining,
      rerolled: false,
    });
    io.to(room.roomId).emit("roomUpdated", room.toPublicState());

    if (typeof ack === "function") {
      ack({
        ok: true,
        gameOver: false,
        stolePoint: result.stolePoint,
        scores: result.scores,
        barSlots: result.barSlots,
        puzzle: result.nextPuzzle,
        rerollsRemaining: result.rerollsRemaining,
      });
    }
  });

  // Personal reroll (max 3 per match): advances only the requester's puzzle without touching scores/opponent
  socket.on("pressure:reroll", (payload = {}, ack) => {
    const fail = (error) => {
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
    if (!room) return fail("Room not found");
    if (room.mode !== "pressure") {
      return fail("Room is not in Pressure mode");
    }

    const player = room.getPlayer(socket.data.playerId);
    if (!player) return fail("Player is not in this room");

    const result = rerollPressurePuzzle(room, player.playerId, {
      puzzleGenerator,
    });
    if (!result.ok) {
      return fail(result.error);
    }

    socket.emit("pressure:puzzle", {
      roomId: room.roomId,
      puzzle: result.puzzle,
      rerollsRemaining: result.rerollsRemaining,
      rerolled: true,
    });
    io.to(room.roomId).emit("roomUpdated", room.toPublicState());

    if (typeof ack === "function") {
      ack({
        ok: true,
        puzzle: result.puzzle,
        rerollsRemaining: result.rerollsRemaining,
      });
    }
  });

  // Toggles a player's ready indicator while waiting in a lobby
  socket.on("playerReady", (payload = {}, ack) => {
    const fail = (error) => {
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
    if (!room) return fail("Room not found");

    const player = room.getPlayer(socket.data.playerId);
    if (!player) return fail("Player is not in this room");

    if (player.role === "observer") {
      return fail("Observers cannot ready up");
    }

    if (room.status !== "WAITING") {
      return fail("Match is not in waiting state");
    }

    player.ready =
      typeof payload?.ready === "boolean" ? payload.ready : !player.ready;
    room.touchActivity();

    io.to(room.roomId).emit("roomUpdated", room.toPublicState());
    if (typeof ack === "function") {
      ack({ ok: true, ready: player.ready });
    }
  });

  // Play Again CTA: starts a fresh match once connected players opt in
  const handleRematch = (payload = {}, ack, { pressureOnly = false } = {}) => {
    const fail = (error) => {
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
    if (!room) return fail("Room not found");

    if (!pressureOnly && room.mode === "blitz") {
      return handleBlitzRematch({
        io,
        socket,
        activeRooms,
        socketToRoom,
        payload,
        ack,
        defaultCountdownMs,
        silentCutoffMs,
        stallCutoffMs,
        failsafeTimeoutMs,
        puzzleGenerator,
        now,
      });
    }

    if (!pressureOnly && room.mode === "time-trial") {
      return handleTimeTrialRematch({
        io,
        socket,
        activeRooms,
        socketToRoom,
        payload,
        ack,
        defaultCountdownMs,
        durationMs: timeTrialDurationMs,
        puzzleGenerator,
        puzzleBatchFetcher,
        now,
      });
    }

    if (room.mode !== "pressure") {
      return fail("Room is not in Pressure mode");
    }

    const player = room.getPlayer(socket.data.playerId);
    if (!player) return fail("Player is not in this room");

    if (room.status !== "FINISHED") {
      return fail("Match is not finished");
    }

    player.ready = true;
    room.touchActivity();

    const connectedPlayers = room.connectedActivePlayers;
    const bothReady =
      room.activePlayers.length === 2 &&
      connectedPlayers.length === 2 &&
      connectedPlayers.every((p) => p.ready);

    if (bothReady) {
      const effectiveCountdownMs =
        typeof payload?.countdownMs === "number" && payload.countdownMs >= 0
          ? payload.countdownMs
          : defaultCountdownMs;

      const started = startPressureMatch({
        io,
        room,
        activeRooms,
        countdownMs: effectiveCountdownMs,
        puzzleGenerator,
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
  };

  socket.on("pressure:rematch", (payload, ack) =>
    handleRematch(payload, ack, { pressureOnly: true }),
  );
  socket.on("rematch", (payload, ack) =>
    handleRematch(payload, ack, { pressureOnly: false }),
  );
}

registerPressureHandlers.startPressureMatch = startPressureMatch;

module.exports = registerPressureHandlers;
