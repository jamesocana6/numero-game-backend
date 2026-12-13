const {
  SILENT_CUTOFF_PLAYER_THRESHOLD,
  DEFAULT_SILENT_CUTOFF_MS,
  DEFAULT_STALL_CUTOFF_MS,
  getFailsafeTimeoutMs,
  clearPlayerStallTimer,
  clearBlitzTimers,
  areAllConnectedPlayersFinished,
  initBlitzMatch,
  unlockBlitzMatch,
  getPlayerBlitzState,
  endBlitzRound,
  submitBlitzSolution,
  markBlitzPlayerDisconnected,
  markBlitzPlayerStalled,
} = require("../../services/blitzEngine");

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
 * Broadcasts `blitz:gameOver` and `roomUpdated` when a Blitz round concludes.
 */
function emitBlitzGameOver({ io, room, gameOverPayload }) {
  if (!gameOverPayload) return;
  io.to(room.roomId).emit("blitz:gameOver", gameOverPayload);
  io.to(room.roomId).emit("roomUpdated", room.toPublicState());
}

/**
 * Schedules the generous server-side hard failsafe timeout so an AFK lobby
 * can never hang indefinitely. Marks all remaining unfinished players as DNF.
 */
function scheduleFailsafeTimer({
  io,
  room,
  activeRooms = null,
  failsafeTimeoutMs = undefined,
  now = Date.now,
}) {
  const state = room?.blitzState;
  if (!state || room.status !== "ACTIVE") return;

  if (state.failsafeTimerId) {
    clearTimeout(state.failsafeTimerId);
    state.failsafeTimerId = null;
  }

  const effectiveTimeoutMs =
    typeof failsafeTimeoutMs === "number" && failsafeTimeoutMs > 0
      ? failsafeTimeoutMs
      : getFailsafeTimeoutMs(state.puzzleCount);

  state.failsafeTimerId = setTimeout(() => {
    state.failsafeTimerId = null;
    if (activeRooms && activeRooms.get(room.roomId) !== room) return;
    const gameOverPayload = endBlitzRound(room, { reason: "failsafe", now });
    if (gameOverPayload) {
      emitBlitzGameOver({ io, room, gameOverPayload });
    }
  }, effectiveTimeoutMs);
}

/**
 * Schedules the server-side 30-second silent cutoff timer (ONLY for lobbies with > 8 players).
 * Strictly silent: NEVER emits any countdown/timer event to clients.
 */
function scheduleSilentCutoffTimer({
  io,
  room,
  activeRooms = null,
  silentCutoffMs = DEFAULT_SILENT_CUTOFF_MS,
  now = Date.now,
}) {
  const state = room?.blitzState;
  if (!state || room.status !== "ACTIVE") return;
  if (state.cutoffTimerId) return;

  const effectiveCutoffMs =
    typeof silentCutoffMs === "number" && silentCutoffMs >= 0
      ? silentCutoffMs
      : DEFAULT_SILENT_CUTOFF_MS;

  state.cutoffTimerId = setTimeout(() => {
    state.cutoffTimerId = null;
    if (activeRooms && activeRooms.get(room.roomId) !== room) return;
    const gameOverPayload = endBlitzRound(room, { reason: "cutoff", now });
    if (gameOverPayload) {
      emitBlitzGameOver({ io, room, gameOverPayload });
    }
  }, effectiveCutoffMs);
}

/**
 * Schedules a fresh per-player 60-second stall timeout (ONLY when startingPlayerCount <= 8).
 * Resets on every valid solve; marks the player DNF if they stall out and ends the round
 * once all active players are `finished || dnf`.
 */
function schedulePlayerStallTimer({
  io,
  room,
  activeRooms = null,
  playerId,
  stallCutoffMs = DEFAULT_STALL_CUTOFF_MS,
  now = Date.now,
}) {
  const state = room?.blitzState;
  if (!state || room.status !== "ACTIVE") return;
  if (state.startingPlayerCount > SILENT_CUTOFF_PLAYER_THRESHOLD) return;

  clearPlayerStallTimer(room, playerId);

  const entry = state.players[playerId];
  if (!entry || entry.finished || entry.dnf) return;

  const effectiveStallMs =
    typeof stallCutoffMs === "number" && stallCutoffMs > 0
      ? stallCutoffMs
      : DEFAULT_STALL_CUTOFF_MS;

  const timerId = setTimeout(() => {
    state.stallTimers.delete(playerId);
    if (activeRooms && activeRooms.get(room.roomId) !== room) return;
    if (room.blitzState !== state || room.status !== "ACTIVE") return;

    const { updated, progress, gameOverPayload } = markBlitzPlayerStalled(
      room,
      playerId,
      { now },
    );

    if (updated && progress) {
      io.to(room.roomId).emit("blitz:progress", progress);
    }
    if (gameOverPayload) {
      emitBlitzGameOver({ io, room, gameOverPayload });
    } else if (updated) {
      io.to(room.roomId).emit("roomUpdated", room.toPublicState());
    }
  }, effectiveStallMs);

  state.stallTimers.set(playerId, timerId);
}

/**
 * Arms per-player stall timers for all active unfinished players when a <= 8-player round unlocks.
 */
function scheduleAllStallTimers({
  io,
  room,
  activeRooms = null,
  stallCutoffMs = DEFAULT_STALL_CUTOFF_MS,
  now = Date.now,
}) {
  const state = room?.blitzState;
  if (!state || room.status !== "ACTIVE") return;
  if (state.startingPlayerCount > SILENT_CUTOFF_PLAYER_THRESHOLD) return;

  for (const playerId of state.playerOrder) {
    schedulePlayerStallTimer({
      io,
      room,
      activeRooms,
      playerId,
      stallCutoffMs,
      now,
    });
  }
}

/**
 * Starts a single flat Blitz race on `room` for 2+ connected active players.
 * Generates one shared puzzle queue at fixed difficulty, deals puzzle 0 to every
 * participant, optionally enforces a brief countdown lock, and arms the failsafe & stall timers.
 */
function startBlitzMatch({
  io,
  room,
  activeRooms = null,
  puzzleCount = undefined,
  difficulty = undefined,
  countdownMs = DEFAULT_COUNTDOWN_MS,
  silentCutoffMs = DEFAULT_SILENT_CUTOFF_MS,
  stallCutoffMs = DEFAULT_STALL_CUTOFF_MS,
  failsafeTimeoutMs = undefined,
  puzzleGenerator = undefined,
  now = Date.now,
  emitMatchFound = false,
  emitRoomUpdated = true,
}) {
  if (room.mode !== "blitz") {
    return { ok: false, error: "Room is not configured for Blitz mode" };
  }

  if (
    room.activePlayers.length < 2 ||
    room.connectedActivePlayers.length < 2
  ) {
    return {
      ok: false,
      error: "Blitz mode requires at least 2 connected players",
    };
  }

  room.clearCountdownTimer();
  clearBlitzTimers(room);

  const initResult = initBlitzMatch(room, {
    puzzleCount,
    difficulty,
    countdownMs,
    puzzleGenerator,
    now,
  });
  if (!initResult.ok) {
    return initResult;
  }

  // Internal runtime timer options (never serialized to clients)
  room.blitzState._runtimeConfig = {
    silentCutoffMs,
    stallCutoffMs,
    failsafeTimeoutMs,
    now,
  };

  const publicState = room.toPublicState();
  if (emitMatchFound) {
    io.to(room.roomId).emit("matchFound", {
      roomId: room.roomId,
      room: publicState,
    });
  }

  // Send each participant their starting puzzle & live player progress list
  for (const player of room.activePlayers) {
    if (!player.socketId || !player.connected) continue;
    const playerState = getPlayerBlitzState(room, player.playerId);
    io.to(player.socketId).emit("blitz:matchStarted", playerState);
  }

  // Send connected observers read-only spectator progress state
  for (const player of Object.values(room.players)) {
    if (player.role !== "observer" || !player.socketId || !player.connected) {
      continue;
    }
    const observerState = getPlayerBlitzState(room, player.playerId);
    io.to(player.socketId).emit("blitz:state", observerState);
  }

  if (room.status === "ACTIVE") {
    scheduleFailsafeTimer({
      io,
      room,
      activeRooms,
      failsafeTimeoutMs,
      now,
    });
    scheduleAllStallTimers({
      io,
      room,
      activeRooms,
      stallCutoffMs,
      now,
    });
  } else if (room.status === "COUNTDOWN" && countdownMs > 0) {
    room.countdownTimerId = setTimeout(() => {
      room.countdownTimerId = null;
      if (activeRooms && activeRooms.get(room.roomId) !== room) return;
      if (!unlockBlitzMatch(room, { now })) return;

      io.to(room.roomId).emit("blitz:unlocked", {
        roomId: room.roomId,
        status: room.status,
        roundStartedAt: room.blitzState.roundStartedAt,
      });
      io.to(room.roomId).emit("roomUpdated", room.toPublicState());

      if (areAllConnectedPlayersFinished(room)) {
        const gameOverPayload = endBlitzRound(room, {
          reason: "all_finished",
          now,
        });
        if (gameOverPayload) {
          emitBlitzGameOver({ io, room, gameOverPayload });
        }
        return;
      }

      scheduleFailsafeTimer({
        io,
        room,
        activeRooms,
        failsafeTimeoutMs,
        now,
      });
      scheduleAllStallTimers({
        io,
        room,
        activeRooms,
        stallCutoffMs,
        now,
      });
    }, countdownMs);
  }

  if (emitRoomUpdated) {
    io.to(room.roomId).emit("roomUpdated", publicState);
  }

  return { ok: true, room: publicState };
}

/**
 * Handles a player disconnecting or explicitly leaving during an active/countdown Blitz round:
 * marks them `dnf = true` (if not already finished), broadcasts lightweight progress, and
 * immediately ends the round if all remaining connected players have finished.
 */
function handleBlitzPlayerDisconnect({ io, room, playerId, now = undefined }) {
  if (!room || room.mode !== "blitz" || !room.blitzState) return null;

  const runtimeNow = now || room.blitzState._runtimeConfig?.now || Date.now;
  const { updated, progress, gameOverPayload } = markBlitzPlayerDisconnected(
    room,
    playerId,
    { now: runtimeNow },
  );

  if (updated && progress) {
    io.to(room.roomId).emit("blitz:progress", progress);
  }

  if (gameOverPayload) {
    emitBlitzGameOver({ io, room, gameOverPayload });
  }

  return gameOverPayload;
}

/**
 * Play Again handler for FINISHED Blitz rooms: starts a fresh Blitz race once all
 * connected active players (2+) have opted in, preserving persistent session wins.
 */
function handleBlitzRematch({
  io,
  socket,
  activeRooms,
  socketToRoom,
  payload = {},
  ack,
  defaultCountdownMs = DEFAULT_COUNTDOWN_MS,
  silentCutoffMs = DEFAULT_SILENT_CUTOFF_MS,
  stallCutoffMs = DEFAULT_STALL_CUTOFF_MS,
  failsafeTimeoutMs = undefined,
  puzzleGenerator = undefined,
  now = Date.now,
}) {
  const fail = (error) => {
    if (typeof ack === "function") ack({ ok: false, error });
  };

  const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
  if (!room) return fail("Room not found");
  if (room.mode !== "blitz") {
    return fail("Room is not in Blitz mode");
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

    const runtimeConfig = room.blitzState?._runtimeConfig || {};
    const started = startBlitzMatch({
      io,
      room,
      activeRooms,
      countdownMs: effectiveCountdownMs,
      silentCutoffMs:
        runtimeConfig.silentCutoffMs !== undefined
          ? runtimeConfig.silentCutoffMs
          : silentCutoffMs,
      stallCutoffMs:
        runtimeConfig.stallCutoffMs !== undefined
          ? runtimeConfig.stallCutoffMs
          : stallCutoffMs,
      failsafeTimeoutMs:
        runtimeConfig.failsafeTimeoutMs !== undefined
          ? runtimeConfig.failsafeTimeoutMs
          : failsafeTimeoutMs,
      puzzleGenerator,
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
 * Registers Socket.IO listeners for Blitz multiplayer races:
 * - `blitz:start`: host starts a WAITING Blitz room
 * - `blitz:submit`: validates steps against current puzzleId, updates progress, manages cutoff/end
 * - `blitz:rematch`: Play Again CTA for FINISHED Blitz rooms
 */
function registerBlitzHandlers({
  io,
  socket,
  activeRooms,
  socketToRoom,
  defaultCountdownMs = DEFAULT_COUNTDOWN_MS,
  silentCutoffMs = DEFAULT_SILENT_CUTOFF_MS,
  stallCutoffMs = DEFAULT_STALL_CUTOFF_MS,
  failsafeTimeoutMs = undefined,
  puzzleGenerator = undefined,
  now = Date.now,
}) {
  socket.on("blitz:start", (payload = {}, ack) => {
    const fail = (error) => {
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
    if (!room) return fail("Room not found");
    if (room.mode !== "blitz") {
      return fail("Room is not configured for Blitz mode");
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
  });

  // Authoritatively validates a Blitz puzzle submission for the submitting player only
  socket.on("blitz:submit", (payload = {}, ack) => {
    const fail = (error) => {
      socket.emit("blitz:invalidMove", {
        puzzleId: payload?.puzzleId || null,
        message: error,
      });
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
    if (!room) return fail("Room not found");
    if (room.mode !== "blitz") {
      return fail("Room is not in Blitz mode");
    }

    const player = room.getPlayer(socket.data.playerId);
    if (!player) return fail("Player is not in this room");

    const runtimeConfig = room.blitzState?._runtimeConfig || {};
    const runtimeNow = runtimeConfig.now || now;
    const runtimeSilentCutoffMs =
      runtimeConfig.silentCutoffMs !== undefined
        ? runtimeConfig.silentCutoffMs
        : silentCutoffMs;
    const runtimeStallCutoffMs =
      runtimeConfig.stallCutoffMs !== undefined
        ? runtimeConfig.stallCutoffMs
        : stallCutoffMs;

    const result = submitBlitzSolution(
      room,
      player.playerId,
      { puzzleId: payload?.puzzleId, steps: payload?.steps },
      { now: runtimeNow },
    );
    if (!result.ok) {
      return fail(result.error);
    }

    // Clear this player's existing stall timer; reschedule a fresh 60s timer only if still racing
    clearPlayerStallTimer(room, player.playerId);
    if (!result.gameOver && !result.finished) {
      schedulePlayerStallTimer({
        io,
        room,
        activeRooms,
        playerId: player.playerId,
        stallCutoffMs: runtimeStallCutoffMs,
        now: runtimeNow,
      });
    }

    // Broadcast lightweight live progress update to the entire room
    io.to(room.roomId).emit("blitz:progress", {
      roomId: room.roomId,
      playerId: result.playerId,
      username: result.username,
      puzzlesSolved: result.puzzlesSolved,
      puzzleCount: result.puzzleCount,
      finished: result.finished,
      completionTimeMs: result.completionTimeMs,
      dnf: result.dnf,
    });

    if (result.gameOver) {
      emitBlitzGameOver({
        io,
        room,
        gameOverPayload: result.gameOverPayload,
      });
      if (typeof ack === "function") {
        ack({
          ok: true,
          gameOver: true,
          puzzlesSolved: result.puzzlesSolved,
          puzzleCount: result.puzzleCount,
          currentPuzzleIndex: result.currentPuzzleIndex,
          finished: result.finished,
          completionTimeMs: result.completionTimeMs,
          puzzle: null,
          gameOverPayload: result.gameOverPayload,
        });
      }
      return;
    }

    // Start 30-second silent cutoff if > 8 players & halfwayThreshold just reached
    if (result.shouldStartSilentCutoff) {
      scheduleSilentCutoffTimer({
        io,
        room,
        activeRooms,
        silentCutoffMs: runtimeSilentCutoffMs,
        now: runtimeNow,
      });
    }

    // Advance ONLY the submitting player to their next puzzle if not finished yet
    if (!result.finished && result.nextPuzzle) {
      socket.emit("blitz:puzzle", {
        roomId: room.roomId,
        puzzle: result.nextPuzzle,
        currentPuzzleIndex: result.currentPuzzleIndex,
        puzzlesSolved: result.puzzlesSolved,
        puzzleCount: result.puzzleCount,
      });
    }

    io.to(room.roomId).emit("roomUpdated", room.toPublicState());

    if (typeof ack === "function") {
      ack({
        ok: true,
        gameOver: false,
        puzzlesSolved: result.puzzlesSolved,
        puzzleCount: result.puzzleCount,
        currentPuzzleIndex: result.currentPuzzleIndex,
        finished: result.finished,
        completionTimeMs: result.completionTimeMs,
        puzzle: result.nextPuzzle,
      });
    }
  });

  socket.on("blitz:rematch", (payload = {}, ack) => {
    handleBlitzRematch({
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
  });
}

registerBlitzHandlers.startBlitzMatch = startBlitzMatch;
registerBlitzHandlers.handleBlitzRematch = handleBlitzRematch;
registerBlitzHandlers.handleBlitzPlayerDisconnect = handleBlitzPlayerDisconnect;

module.exports = registerBlitzHandlers;
