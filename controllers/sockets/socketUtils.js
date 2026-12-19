const Room = require("../../models/Room");

const STRICT_MODE_MAP = new Map([
  ["pressure", "pressure"],
  ["blitz", "blitz"],
  ["time-trial", "time-trial"],
  ["timetrial", "time-trial"],
  ["time_trial", "time-trial"],
]);

/**
 * Strictly parses an explicit mode string; returns canonical mode or null if unsupported.
 */
function parseModeStrict(rawMode) {
  if (typeof rawMode !== "string") return null;
  const cleaned = rawMode.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return STRICT_MODE_MAP.get(cleaned) || null;
}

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
 * Resolves a non-negative countdown duration from payload or fallback default.
 */
function resolveCountdownMs(payload, defaultCountdownMs = 0) {
  return typeof payload?.countdownMs === "number" && payload.countdownMs >= 0
    ? payload.countdownMs
    : defaultCountdownMs;
}

/**
 * Sends per-player starting state to active participants & spectating hosts (`startEvent`)
 * and read-only spectator state to other connected observers (`stateEvent`).
 */
function emitMatchStartStates({ io, room, startEvent, stateEvent, getState }) {
  for (const player of Object.values(room.players)) {
    if (!player.socketId || !player.connected) continue;
    const isSpectatingHost = room.isSpectatingHost(player.playerId);
    const event =
      player.role !== "observer" || isSpectatingHost ? startEvent : stateEvent;
    io.to(player.socketId).emit(event, getState(room, player.playerId));
  }
}

/**
 * Validates and commits room-level start preconditions shared by `startGame`,
 * `blitz:start`, and `timeTrial:start` without mutating room state on failure.
 * Returns `{ ok: true, room, player }` or `{ ok: false, error }`.
 */
function prepareMatchStart({
  activeRooms,
  socketToRoom,
  socket,
  payload = {},
  expectedMode = null,
  modeMismatchError = null,
}) {
  const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
  if (!room) return { ok: false, error: "Room not found" };
  if (expectedMode && room.mode !== expectedMode) {
    return {
      ok: false,
      error: modeMismatchError || `Room is not configured for ${expectedMode} mode`,
    };
  }

  const player = room.getPlayer(socket.data.playerId);
  if (!player) return { ok: false, error: "Player is not in this room" };
  if (room.hostPlayerId !== player.playerId) {
    return { ok: false, error: "Only the room host can start the game" };
  }
  if (room.status !== "WAITING" && room.status !== "FINISHED") {
    return { ok: false, error: "Game has already started" };
  }

  if (
    payload?.hostSpectates !== undefined &&
    typeof payload.hostSpectates !== "boolean"
  ) {
    return { ok: false, error: "Invalid hostSpectates value." };
  }
  const nextHostSpectates =
    payload?.hostSpectates !== undefined
      ? payload.hostSpectates
      : room.hostSpectates;

  const nextActivePlayers = room.previewActivePlayers({
    hostSpectates: nextHostSpectates,
    includeConnectedObservers: true,
  });
  const nextConnectedPlayers = nextActivePlayers.filter((p) => p.connected);

  let nextMode = expectedMode || room.mode;
  if (!expectedMode && payload?.mode !== undefined) {
    const parsedMode = parseModeStrict(payload.mode);
    if (!parsedMode) return { ok: false, error: "Unsupported game mode." };
    nextMode = parsedMode;
  }

  if (nextHostSpectates && nextMode === "pressure") {
    nextMode = "blitz";
  } else if (
    !expectedMode &&
    payload?.mode === undefined &&
    !Room.isModeAllowedForPlayerCount(
      nextMode,
      nextActivePlayers.length,
      nextHostSpectates,
    )
  ) {
    nextMode = "blitz";
  }

  if (
    !Room.isModeAllowedForPlayerCount(
      nextMode,
      nextActivePlayers.length,
      nextHostSpectates,
    )
  ) {
    return {
      ok: false,
      error:
        nextMode === "pressure"
          ? "Pressure mode is only available for 1-2 players."
          : "Current mode is not allowed for this player count.",
    };
  }

  if (nextMode === "pressure") {
    if (nextActivePlayers.length !== 2 || nextConnectedPlayers.length !== 2) {
      return {
        ok: false,
        error: "Pressure mode requires strictly 2 connected players (1v1)",
      };
    }
  } else {
    const minPlayers = nextHostSpectates ? 1 : 2;
    if (nextConnectedPlayers.length < minPlayers) {
      return {
        ok: false,
        error: nextHostSpectates
          ? "At least 1 connected player is required to start"
          : "At least 2 connected players are required to start",
      };
    }
  }

  const skipReadyCheck = nextHostSpectates || nextActivePlayers.length > 2;
  if (!skipReadyCheck && !nextConnectedPlayers.every((p) => p.ready)) {
    return {
      ok: false,
      error: "All connected players must be ready to start.",
    };
  }

  // Commit validated state changes & promote connected observers for this round
  room.mode = nextMode;
  room.setHostSpectates(nextHostSpectates);
  if (payload?.durationSeconds !== undefined) {
    room.durationSeconds = Room.sanitizeDurationSeconds(payload.durationSeconds);
  }
  room.promoteConnectedObservers();

  return { ok: true, room, player };
}

/**
 * Shared Play Again / Rematch flow for Blitz and Time Trial rooms:
 * - When `hostSpectates === true || activePlayers.length > 2`: host-only immediate start.
 * - Otherwise (standard 1v1): requires all connected active players (2+) to opt in.
 */
function handleModeRematch({
  io,
  socket,
  activeRooms,
  socketToRoom,
  payload = {},
  ack,
  expectedMode,
  modeMismatchError,
  defaultCountdownMs = 0,
  startRound,
}) {
  const fail = (error) => {
    if (typeof ack === "function") ack({ ok: false, error });
  };

  const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
  if (!room) return fail("Room not found");
  if (room.mode !== expectedMode) return fail(modeMismatchError);

  const player = room.getPlayer(socket.data.playerId);
  if (!player) return fail("Player is not in this room");

  const hostControlled = room.skipsReadyCheck();
  if (hostControlled && room.hostPlayerId !== player.playerId) {
    return fail("Host controls starting the next round.");
  }

  if (player.role === "observer" && !room.isSpectatingHost(player.playerId)) {
    return fail("Observers cannot trigger a rematch");
  }

  if (room.status !== "FINISHED") {
    return fail("Match is not finished");
  }

  let shouldStart = false;
  if (hostControlled) {
    room.promoteConnectedObservers();
    shouldStart = true;
  } else {
    player.ready = true;
    room.touchActivity();
    const connectedPlayers = room.connectedActivePlayers;
    shouldStart =
      connectedPlayers.length >= 2 && connectedPlayers.every((p) => p.ready);
  }

  if (shouldStart) {
    const started = startRound(room, resolveCountdownMs(payload, defaultCountdownMs));
    if (!started.ok) return fail(started.error);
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

module.exports = {
  parseModeStrict,
  resolveRoom,
  resolveCountdownMs,
  emitMatchStartStates,
  prepareMatchStart,
  handleModeRematch,
};
