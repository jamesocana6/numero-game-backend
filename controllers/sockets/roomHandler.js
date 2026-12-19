const crypto = require("node:crypto");
const Filter = require("bad-words");
const Room = require("../../models/Room.js");
const { normalizeDifficulty } = require("../../services/solutionValidator");
const {
  ALLOWED_POINTS_TO_WIN,
  sanitizePointsToWin,
  getPlayerPressureState,
  forfeitPressureMatch,
} = require("../../services/pressureEngine");
const {
  ALLOWED_PUZZLE_COUNTS,
  sanitizePuzzleCount,
  clearBlitzTimers,
  getPlayerBlitzState,
} = require("../../services/blitzEngine");
const {
  clearTimeTrialTimers,
  getPlayerTimeTrialState,
} = require("../../services/timeTrialEngine");
const { parseModeStrict, resolveRoom } = require("./socketUtils");
const {
  handleBlitzPlayerDisconnect,
  handleBlitzPlayerKick,
  endBlitzRoundEarly,
} = require("./blitzHandler");
const {
  handleTimeTrialPlayerKick,
  endTimeTrialRoundEarly,
} = require("./timeTrialHandler");

// Excludes visually ambiguous characters (0/O, 1/I/L) for easier code sharing
const ROOM_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const ROOM_CODE_LENGTH = 6;
const STRICT_DIFFICULTY_MAP = new Map([
  ["e", "e"],
  ["easy", "e"],
  ["m", "m"],
  ["normal", "m"],
  ["medium", "m"],
  ["h", "h"],
  ["hard", "h"],
]);
const ALLOWED_DURATION_SET = new Set(Room.ALLOWED_DURATION_SECONDS);

const DEFAULT_RECONNECT_GRACE_MS = 15 * 1000; // 15 seconds for page refresh / brief drop
const DEFAULT_INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes of no room activity
const MAX_USERNAME_LENGTH = 24;
const profanityFilter = new Filter();

/**
 * Generates a unique, cryptographically random 6-character room code
 * guaranteed not to collide with any currently active room.
 */
function generateRoomCode(activeRooms) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const bytes = crypto.randomBytes(ROOM_CODE_LENGTH);
    let code = "";
    for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
      code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
    }
    if (!activeRooms.has(code)) {
      return code;
    }
  }
  throw new Error("Failed to generate a unique room code");
}

/**
 * Trims and uppercases an incoming room code so lookups are case-insensitive.
 */
function normalizeRoomId(rawRoomId) {
  if (typeof rawRoomId !== "string") return "";
  return rawRoomId.trim().toUpperCase();
}

/**
 * Validates the requested puzzle difficulty (`"e"`, `"m"`, `"h"`, or full names), falling back to `"m"`.
 */
function sanitizeDifficulty(rawDifficulty) {
  return normalizeDifficulty(rawDifficulty);
}

/**
 * Strictly parses an explicit difficulty string; returns `"e" | "m" | "h"` or null if unsupported.
 */
function parseDifficultyStrict(rawDifficulty) {
  if (typeof rawDifficulty !== "string") return null;
  const cleaned = rawDifficulty.trim().toLowerCase();
  return STRICT_DIFFICULTY_MAP.get(cleaned) || null;
}

/**
 * Strictly parses `pointsToWin` (3, 5, or 7); returns integer or null if invalid.
 */
function parsePointsToWinStrict(rawValue) {
  const parsed = Number(rawValue);
  if (Number.isInteger(parsed) && ALLOWED_POINTS_TO_WIN.has(parsed)) {
    return parsed;
  }
  return null;
}

/**
 * Strictly parses `durationSeconds` (60, 90, or 120); returns integer or null if invalid.
 */
function parseDurationSecondsStrict(rawValue) {
  const parsed = Number(rawValue);
  if (Number.isInteger(parsed) && ALLOWED_DURATION_SET.has(parsed)) {
    return parsed;
  }
  return null;
}

/**
 * Strictly parses Blitz `puzzleCount` (5, 10, or 15); returns integer or null if invalid.
 */
function parsePuzzleCountStrict(rawValue) {
  const parsed = Number(rawValue);
  if (Number.isInteger(parsed) && ALLOWED_PUZZLE_COUNTS.has(parsed)) {
    return parsed;
  }
  return null;
}

/**
 * Sanitizes optional `maxPlayers` on room creation, capping at `Room.CLASSROOM_MAX_PLAYERS` (120).
 * Returns `undefined` when omitted so `Room` picks the appropriate default for the mode.
 */
function sanitizeMaxPlayers(rawValue) {
  if (rawValue === undefined || rawValue === null) {
    return undefined;
  }
  const parsed = Number(rawValue);
  if (Number.isInteger(parsed) && parsed >= 2) {
    return Math.min(parsed, Room.CLASSROOM_MAX_PLAYERS);
  }
  return undefined;
}

/**
 * Chooses the player's display name, prioritizing their verified account username
 * over any client-supplied guest name.
 */
function resolveDisplayName(socket, rawUsername) {
  if (socket.data?.username) return socket.data.username;
  if (typeof rawUsername === "string" && rawUsername.trim()) {
    return rawUsername.trim().slice(0, MAX_USERNAME_LENGTH);
  }
  return "Player";
}

/**
 * Validates and sanitizes an explicit guest username update request.
 * Returns `{ ok: true, username }` or `{ ok: false, error }`.
 */
function validateGuestUsername(rawUsername) {
  if (typeof rawUsername !== "string") {
    return { ok: false, error: "Username is required." };
  }
  const trimmed = rawUsername.trim();
  if (!trimmed) {
    return { ok: false, error: "Username cannot be empty." };
  }
  if (trimmed.length > MAX_USERNAME_LENGTH) {
    return {
      ok: false,
      error: `Username must be ${MAX_USERNAME_LENGTH} characters or fewer.`,
    };
  }
  const compact = trimmed.replace(/\s/g, "");
  if (profanityFilter.isProfane(trimmed) || profanityFilter.isProfane(compact)) {
    return { ok: false, error: "Please choose a different username." };
  }
  return { ok: true, username: trimmed };
}

/**
 * Attaches the AFK inactivity timeout monitor to a room so idle rooms notify
 * connected clients, clean up socketToRoom entries, and free memory.
 */
function attachInactivityMonitor({
  io,
  room,
  activeRooms,
  socketToRoom,
  inactivityTimeoutMs = DEFAULT_INACTIVITY_TIMEOUT_MS,
}) {
  room.startInactivityMonitor(activeRooms, {
    timeoutMs: inactivityTimeoutMs,
    onTimeout: (expiredRoom) => {
      for (const player of Object.values(expiredRoom.players)) {
        if (player.socketId) {
          socketToRoom.delete(player.socketId);
        }
      }
      io.to(expiredRoom.roomId).emit("roomClosed", {
        roomId: expiredRoom.roomId,
        reason: "inactivity",
      });
    },
  });
}

/**
 * Returns a human-readable validation error if `mode` is disallowed for `playerCount`
 * and `hostSpectates`, or null if allowed.
 */
function getDisallowedModeError(mode, playerCount, hostSpectates = false) {
  if (Room.isModeAllowedForPlayerCount(mode, playerCount, hostSpectates)) {
    return null;
  }
  if (mode === "pressure") {
    return hostSpectates
      ? "Pressure mode is not available when host spectates."
      : "Pressure mode is only available for 1-2 players.";
  }
  return "Unsupported game mode for current player count.";
}

/**
 * Resets ready flags for all players in the room (e.g. when mode or settings change).
 */
function resetAllReadyStates(room) {
  for (const player of Object.values(room.players)) {
    player.ready = false;
  }
}

/**
 * Finalizes permanent removal of a player from a room (either after an explicit leave
 * or after their disconnect grace timer expires), handles active Pressure forfeits without
 * corrupting sessionScores, reconciles mode in WAITING rooms, and tears down empty rooms.
 */
function finalizePlayerRemoval({ io, room, playerId, activeRooms }) {
  const removedPlayer = room.removePlayer(playerId);
  if (!removedPlayer) return;

  if (
    removedPlayer.role !== "observer" &&
    room.mode === "pressure" &&
    (room.status === "ACTIVE" || room.status === "COUNTDOWN") &&
    room.isHeadToHead()
  ) {
    const forfeitPayload = forfeitPressureMatch(room, removedPlayer);
    if (forfeitPayload) {
      io.to(room.roomId).emit("pressure:gameOver", forfeitPayload);
    }
  }

  if (
    removedPlayer.role !== "observer" &&
    room.mode === "blitz" &&
    (room.status === "ACTIVE" || room.status === "COUNTDOWN") &&
    room.playerCount > 0
  ) {
    handleBlitzPlayerDisconnect({
      io,
      room,
      playerId: removedPlayer.playerId,
    });
  }

  if (room.playerCount === 0) {
    room.destroy();
    activeRooms.delete(room.roomId);
    console.log(`Room ${room.roomId} destroyed (empty).`);
    return;
  }

  if (room.status === "WAITING" && room.reconcileModeForPlayerCount()) {
    resetAllReadyStates(room);
  }

  io.to(room.roomId).emit("playerStatus", {
    playerId: removedPlayer.playerId,
    status: "left",
  });
  io.to(room.roomId).emit("roomUpdated", room.toPublicState());
}

/**
 * Removes or temporarily detaches a socket from its current room (O(1) via socketToRoom).
 * - On explicit leave (`reason === "leave"`): removes immediately and triggers forfeit if mid-match.
 * - On disconnect (`reason === "disconnect"`): keeps the player's seat reserved for
 *   `reconnectGraceMs` so page refreshes restore their exact board and score.
 */
function leaveCurrentRoom({
  io,
  socket,
  activeRooms,
  socketToRoom,
  reason = "leave",
  reconnectGraceMs = DEFAULT_RECONNECT_GRACE_MS,
}) {
  const currentRoomId = socketToRoom.get(socket.id);
  if (!currentRoomId) return;

  socketToRoom.delete(socket.id);
  socket.leave(currentRoomId);

  const room = activeRooms.get(currentRoomId);
  if (!room) return;

  const player =
    room.getPlayer(socket.data?.playerId) || room.getPlayerBySocketId(socket.id);
  if (!player) return;

  // Guard against stale disconnects firing after the player already reconnected on a new socket
  if (player.socketId !== socket.id) return;

  if (reason === "leave") {
    finalizePlayerRemoval({
      io,
      room,
      playerId: player.playerId,
      activeRooms,
    });
    return;
  }

  // Temporary disconnect: hold the seat for reconnectGraceMs before removing/forfeiting
  player.connected = false;

  // In Blitz, disconnecting mid-round before finishing immediately marks the player DNF
  // and re-checks whether all remaining connected players have finished.
  if (
    player.role !== "observer" &&
    room.mode === "blitz" &&
    (room.status === "ACTIVE" || room.status === "COUNTDOWN")
  ) {
    handleBlitzPlayerDisconnect({
      io,
      room,
      playerId: player.playerId,
    });
  }

  player.clearDisconnectTimer();
  player.disconnectTimerId = setTimeout(() => {
    // Only finalize if the room is still active and the player did not reconnect
    if (activeRooms.get(currentRoomId) !== room) return;
    if (player.connected) return;

    finalizePlayerRemoval({
      io,
      room,
      playerId: player.playerId,
      activeRooms,
    });
  }, reconnectGraceMs);

  io.to(currentRoomId).emit("playerStatus", {
    playerId: player.playerId,
    status: "disconnected",
  });
  io.to(currentRoomId).emit("roomUpdated", room.toPublicState());
}

/**
 * Registers private room Socket.IO listeners (`createRoom`, `joinRoom`, `leaveRoom`)
 * for a single connected socket.
 */
function registerRoomHandlers({
  io,
  socket,
  activeRooms,
  socketToRoom,
  unmatchedPlayers = null,
  inactivityTimeoutMs = DEFAULT_INACTIVITY_TIMEOUT_MS,
}) {
  // Helper to ensure a player creating or joining a private room is removed from any Quick Play queue
  const clearQuickMatchEntry = () => {
    if (!unmatchedPlayers) return;
    const playerId = socket.data?.playerId;
    const queues =
      unmatchedPlayers instanceof Map
        ? Array.from(unmatchedPlayers.values())
        : Array.isArray(unmatchedPlayers)
          ? [unmatchedPlayers]
          : [];

    for (const queue of queues) {
      for (let i = queue.length - 1; i >= 0; i--) {
        if (
          queue[i].socket.id === socket.id ||
          (playerId && queue[i].playerId === playerId)
        ) {
          queue.splice(i, 1);
        }
      }
    }
  };

  // Creates a new private room, joins the creator, and broadcasts roomUpdated
  socket.on("createRoom", (payload = {}, ack) => {
    const {
      username,
      mode: rawMode,
      difficulty,
      pointsToWin,
      puzzleCount,
      durationSeconds,
      maxPlayers,
      hostSpectates: rawHostSpectates,
    } = payload || {};

    clearQuickMatchEntry();

    // Ensure the socket isn't left behind as a ghost in a previous room
    leaveCurrentRoom({
      io,
      socket,
      activeRooms,
      socketToRoom,
      reason: "leave",
    });

    const hostSpectates = Boolean(rawHostSpectates);
    let mode = Room.normalizeMode(rawMode);
    if (hostSpectates && mode === "pressure") {
      mode = "blitz";
    }
    const roomId = generateRoomCode(activeRooms);
    const room = new Room(roomId, {
      type: "private",
      mode,
      difficulty: sanitizeDifficulty(difficulty),
      pointsToWin: sanitizePointsToWin(pointsToWin),
      puzzleCount: sanitizePuzzleCount(puzzleCount),
      durationSeconds: Room.sanitizeDurationSeconds(durationSeconds),
      maxPlayers: sanitizeMaxPlayers(maxPlayers),
      hostSpectates,
    });

    activeRooms.set(roomId, room);
    attachInactivityMonitor({
      io,
      room,
      activeRooms,
      socketToRoom,
      inactivityTimeoutMs,
    });

    socket.join(roomId);
    socketToRoom.set(socket.id, roomId);

    const displayName = resolveDisplayName(socket, username);
    room.addPlayer(
      socket.id,
      displayName,
      socket.data.userId,
      socket.data.playerId,
    );
    room.reconcileModeForPlayerCount();

    const publicState = room.toPublicState();
    io.to(roomId).emit("roomUpdated", publicState);
    if (typeof ack === "function") {
      ack({ ok: true, room: publicState });
    }
  });

  // Joins an existing room by code, or reattaches a refreshing player within the grace window
  socket.on("joinRoom", (payload = {}, ack) => {
    const { roomId: rawRoomId, username } = payload || {};
    const roomId = normalizeRoomId(rawRoomId);

    const fail = (message) => {
      socket.emit("joinError", { message });
      if (typeof ack === "function") {
        ack({ ok: false, error: message });
      }
    };

    if (!roomId) {
      return fail("Room code is required");
    }

    const room = activeRooms.get(roomId);
    if (!room) {
      return fail("Room not found");
    }

    // Check for an existing seat belonging to this playerId (handles page refreshes & mid-match reconnects)
    const existingPlayer = room.getPlayer(socket.data.playerId);
    if (existingPlayer) {
      const wasDisconnected = !existingPlayer.connected;
      if (existingPlayer.socketId && existingPlayer.socketId !== socket.id) {
        socketToRoom.delete(existingPlayer.socketId);
      }

      room.reattachPlayer(existingPlayer.playerId, socket.id);
      if (
        room.status === "WAITING" &&
        existingPlayer.role === "observer" &&
        !room.isSpectatingHost(existingPlayer.playerId)
      ) {
        room.promoteConnectedObservers();
        if (room.reconcileModeForPlayerCount()) {
          resetAllReadyStates(room);
        }
      }
      socket.join(roomId);
      socketToRoom.set(socket.id, roomId);

      const publicState = room.toPublicState();
      const pressureState =
        room.mode === "pressure" &&
        room.pressureState &&
        existingPlayer.role !== "observer"
          ? getPlayerPressureState(room, existingPlayer.playerId)
          : null;
      const blitzState =
        room.mode === "blitz" && room.blitzState
          ? getPlayerBlitzState(room, existingPlayer.playerId)
          : null;
      const timeTrialState =
        room.mode === "time-trial" && room.timeTrialState
          ? getPlayerTimeTrialState(room, existingPlayer.playerId)
          : null;

      if (wasDisconnected) {
        io.to(roomId).emit("playerStatus", {
          playerId: existingPlayer.playerId,
          status: "reconnected",
        });
      }
      if (pressureState) {
        socket.emit("pressure:state", pressureState);
      }
      if (blitzState) {
        socket.emit("blitz:state", blitzState);
      }
      if (timeTrialState) {
        socket.emit("timeTrial:state", timeTrialState);
      }
      io.to(roomId).emit("roomUpdated", publicState);
      if (typeof ack === "function") {
        ack({
          ok: true,
          reconnected: wasDisconnected,
          room: publicState,
          pressureState,
          blitzState,
          timeTrialState,
        });
      }
      return;
    }

    if (room.isFull()) {
      return fail("Room is full");
    }

    // Leave any different room or Quick Play queue before entering this room
    clearQuickMatchEntry();
    leaveCurrentRoom({
      io,
      socket,
      activeRooms,
      socketToRoom,
      reason: "leave",
    });

    socket.join(roomId);
    socketToRoom.set(socket.id, roomId);

    const displayName = resolveDisplayName(socket, username);
    const joinRole = room.status === "WAITING" ? "player" : "observer";
    room.addPlayer(
      socket.id,
      displayName,
      socket.data.userId,
      socket.data.playerId,
      joinRole,
    );

    if (room.status === "WAITING" && room.reconcileModeForPlayerCount()) {
      resetAllReadyStates(room);
    }

    const publicState = room.toPublicState();
    const blitzState =
      room.mode === "blitz" && room.blitzState
        ? getPlayerBlitzState(room, socket.data.playerId)
        : null;
    const timeTrialState =
      room.mode === "time-trial" && room.timeTrialState
        ? getPlayerTimeTrialState(room, socket.data.playerId)
        : null;
    if (blitzState) {
      socket.emit("blitz:state", blitzState);
    }
    if (timeTrialState) {
      socket.emit("timeTrial:state", timeTrialState);
    }
    io.to(roomId).emit("roomUpdated", publicState);
    if (typeof ack === "function") {
      ack({
        ok: true,
        reconnected: false,
        room: publicState,
        blitzState,
        timeTrialState,
      });
    }
  });

  // Helper to resolve a room and enforce host ownership for host-only socket events
  const resolveHostContext = (
    payload,
    {
      notFoundError = "Room not found.",
      notMemberError = null,
      notHostError = "Only the host can perform this action.",
    } = {},
  ) => {
    const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
    if (!room) return { ok: false, error: notFoundError };
    const player = room.getPlayer(socket.data.playerId);
    if (!player) return { ok: false, error: notMemberError || notHostError };
    if (room.hostPlayerId !== player.playerId) {
      return { ok: false, error: notHostError };
    }
    return { ok: true, room, player };
  };

  // Allows the host to change mode, difficulty, pointsToWin, puzzleCount, durationSeconds, or hostSpectates
  socket.on("updateRoomSettings", (payload = {}, ack) => {
    const fail = (error) => {
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const ctx = resolveHostContext(payload, {
      notHostError: "Only the host can change room settings.",
    });
    if (!ctx.ok) return fail(ctx.error);
    const { room } = ctx;

    if (room.status !== "WAITING") {
      return fail("Settings can only be changed while waiting.");
    }

    if (
      payload?.hostSpectates !== undefined &&
      typeof payload.hostSpectates !== "boolean"
    ) {
      return fail("Invalid hostSpectates value.");
    }
    const nextHostSpectates =
      payload?.hostSpectates !== undefined
        ? payload.hostSpectates
        : room.hostSpectates;

    let nextMode = room.mode;
    if (payload?.mode !== undefined) {
      const parsedMode = parseModeStrict(payload.mode);
      if (!parsedMode) return fail("Unsupported game mode.");
      nextMode = parsedMode;
    }
    if (nextHostSpectates && nextMode === "pressure") {
      nextMode = "blitz";
    }

    const effectiveActiveCount = room.previewActivePlayers({
      hostSpectates: nextHostSpectates,
    }).length;
    const modeError = getDisallowedModeError(
      nextMode,
      effectiveActiveCount,
      nextHostSpectates,
    );
    if (modeError) return fail(modeError);

    let nextDifficulty = room.difficulty;
    if (payload?.difficulty !== undefined) {
      const parsedDifficulty = parseDifficultyStrict(payload.difficulty);
      if (!parsedDifficulty) return fail("Unsupported difficulty.");
      nextDifficulty = parsedDifficulty;
    }

    let nextPointsToWin = room.pointsToWin;
    let nextPuzzleCount = room.puzzleCount;
    let nextDurationSeconds = room.durationSeconds;

    if (nextMode === "time-trial") {
      if (payload?.durationSeconds !== undefined) {
        const parsed = parseDurationSecondsStrict(payload.durationSeconds);
        if (parsed === null) return fail("Unsupported durationSeconds.");
        nextDurationSeconds = parsed;
      } else {
        nextDurationSeconds = Room.sanitizeDurationSeconds(room.durationSeconds);
      }
    } else if (nextMode === "blitz") {
      if (payload?.puzzleCount !== undefined) {
        const parsed = parsePuzzleCountStrict(payload.puzzleCount);
        if (parsed === null) return fail("Unsupported puzzleCount.");
        nextPuzzleCount = parsed;
      } else {
        nextPuzzleCount = sanitizePuzzleCount(room.puzzleCount);
      }
    } else {
      const rawPoints =
        payload?.pointsToWin !== undefined
          ? payload.pointsToWin
          : payload?.scoreToWin;
      if (rawPoints !== undefined) {
        const parsed = parsePointsToWinStrict(rawPoints);
        if (parsed === null) return fail("Unsupported pointsToWin.");
        nextPointsToWin = parsed;
      } else {
        nextPointsToWin = sanitizePointsToWin(room.pointsToWin);
      }
    }

    const settingsChanged =
      nextHostSpectates !== room.hostSpectates ||
      nextMode !== room.mode ||
      nextDifficulty !== room.difficulty ||
      (nextMode === "time-trial"
        ? nextDurationSeconds !== room.durationSeconds
        : nextMode === "blitz"
          ? nextPuzzleCount !== room.puzzleCount
          : nextPointsToWin !== room.pointsToWin);

    room.mode = nextMode;
    room.difficulty = nextDifficulty;
    if (nextMode === "time-trial") {
      room.durationSeconds = nextDurationSeconds;
    } else if (nextMode === "blitz") {
      room.puzzleCount = nextPuzzleCount;
    } else {
      room.pointsToWin = nextPointsToWin;
      room.scoreToWin = nextPointsToWin;
    }
    room.setHostSpectates(nextHostSpectates);

    if (settingsChanged) {
      resetAllReadyStates(room);
    }

    room.touchActivity();
    const publicState = room.toPublicState();
    io.to(room.roomId).emit("roomUpdated", publicState);
    if (typeof ack === "function") ack({ ok: true, room: publicState });
  });

  // Allows the host to return to WAITING lobby and/or switch mode between matches (promotes connected observers)
  socket.on("switchMode", (payload = {}, ack) => {
    const fail = (error) => {
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const ctx = resolveHostContext(payload, {
      notFoundError: "Room not found",
      notMemberError: "Player is not in this room",
      notHostError: "Only the room host can switch modes",
    });
    if (!ctx.ok) return fail(ctx.error);
    const { room } = ctx;

    if (room.status === "ACTIVE" || room.status === "COUNTDOWN") {
      return fail("Cannot switch mode while a match is active");
    }

    if (
      payload?.hostSpectates !== undefined &&
      typeof payload.hostSpectates !== "boolean"
    ) {
      return fail("Invalid hostSpectates value.");
    }
    const nextHostSpectates =
      payload?.hostSpectates !== undefined
        ? payload.hostSpectates
        : room.hostSpectates;

    const nextActiveCount = room.previewActivePlayers({
      hostSpectates: nextHostSpectates,
      includeConnectedObservers: true,
    }).length;

    let explicitMode = null;
    if (payload?.mode !== undefined) {
      explicitMode = parseModeStrict(payload.mode);
      if (!explicitMode) return fail("Unsupported game mode.");
      if (nextHostSpectates && explicitMode === "pressure") {
        explicitMode = "blitz";
      }
      const modeError = getDisallowedModeError(
        explicitMode,
        nextActiveCount,
        nextHostSpectates,
      );
      if (modeError) return fail(modeError);
    }

    let nextDifficulty = room.difficulty;
    if (payload?.difficulty !== undefined) {
      const parsedDifficulty = parseDifficultyStrict(payload.difficulty);
      if (!parsedDifficulty) return fail("Unsupported difficulty.");
      nextDifficulty = parsedDifficulty;
    }

    room.setHostSpectates(nextHostSpectates);
    room.promoteConnectedObservers();

    if (explicitMode) {
      room.mode = explicitMode;
    } else {
      room.reconcileModeForPlayerCount();
    }
    room.ensureClassroomCapacity();
    room.difficulty = nextDifficulty;

    if (payload?.pointsToWin !== undefined) {
      room.pointsToWin = sanitizePointsToWin(payload.pointsToWin);
      room.scoreToWin = room.pointsToWin;
    }
    if (payload?.puzzleCount !== undefined) {
      room.puzzleCount = sanitizePuzzleCount(payload.puzzleCount);
    }
    if (payload?.durationSeconds !== undefined) {
      room.durationSeconds = Room.sanitizeDurationSeconds(
        payload.durationSeconds,
      );
    }

    room.clearCountdownTimer();
    clearBlitzTimers(room);
    clearTimeTrialTimers(room);
    room.pressureState = null;
    room.blitzState = null;
    room.timeTrialState = null;
    room.winnerPlayerId = null;
    room.status = "WAITING";
    for (const p of room.activePlayers) {
      p.resetForMatch();
    }
    room.touchActivity();

    const publicState = room.toPublicState();
    io.to(room.roomId).emit("roomUpdated", publicState);
    if (typeof ack === "function") ack({ ok: true, room: publicState });
  });

  // Allows a guest player in a room to update their display name and broadcasts roomUpdated
  socket.on("updateUsername", (payload = {}, ack) => {
    const fail = (error) => {
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const room = resolveRoom(activeRooms, socketToRoom, socket, payload?.roomId);
    if (!room) return fail("Room not found.");

    const player = room.getPlayer(socket.data.playerId);
    if (!player) return fail("Player is not in this room.");

    if (player.userId || socket.data?.userId) {
      return fail("Signed-in accounts cannot change their username in a room.");
    }

    const validation = validateGuestUsername(payload?.username);
    if (!validation.ok) return fail(validation.error);

    const nextUsername = validation.username;
    player.username = nextUsername;

    if (room.blitzState?.players?.[player.playerId]) {
      room.blitzState.players[player.playerId].username = nextUsername;
    }
    if (room.timeTrialState?.players?.[player.playerId]) {
      room.timeTrialState.players[player.playerId].username = nextUsername;
    }
    if (room.eventLeaderboardMap?.has(player.playerId)) {
      room.eventLeaderboardMap.get(player.playerId).username = nextUsername;
    }

    room.touchActivity();

    const publicState = room.toPublicState();
    io.to(room.roomId).emit("roomUpdated", publicState);
    if (typeof ack === "function") {
      ack({
        ok: true,
        username: nextUsername,
        player: player.toPublicState(),
        room: publicState,
      });
    }
  });

  // Host-only: removes a target player from the room in any status (WAITING/COUNTDOWN/ACTIVE/FINISHED)
  socket.on("kickPlayer", (payload = {}, ack) => {
    const fail = (error) => {
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const ctx = resolveHostContext(payload, {
      notHostError: "Only the host can kick players.",
    });
    if (!ctx.ok) return fail(ctx.error);
    const { room } = ctx;

    const targetPlayerId =
      typeof payload?.targetPlayerId === "string"
        ? payload.targetPlayerId.trim()
        : "";
    if (!targetPlayerId) return fail("Target playerId is required.");
    if (targetPlayerId === room.hostPlayerId) {
      return fail("Host cannot kick themselves.");
    }

    const targetPlayer = room.getPlayer(targetPlayerId);
    if (!targetPlayer) return fail("Player not found in this room.");

    const targetSocketId = targetPlayer.socketId;
    if (targetSocketId) {
      const targetSocket = io.sockets?.sockets?.get(targetSocketId);
      if (targetSocket?.leave) {
        targetSocket.leave(room.roomId);
      } else {
        io.in?.(targetSocketId)?.socketsLeave?.(room.roomId);
      }
      socketToRoom.delete(targetSocketId);
    }

    const removedPlayer = room.removePlayer(targetPlayerId);
    const kickPayload = {
      roomId: room.roomId,
      targetPlayerId: removedPlayer.playerId,
      username: removedPlayer.username,
      message: "You were removed from the room by the host.",
    };

    if (targetSocketId) {
      io.to(targetSocketId).emit("playerKicked", kickPayload);
    }
    io.to(room.roomId).emit("playerKicked", kickPayload);

    let roundEndedEmittedRoomUpdate = false;
    if (room.status === "COUNTDOWN" || room.status === "ACTIVE") {
      if (room.mode === "blitz") {
        roundEndedEmittedRoomUpdate = Boolean(
          handleBlitzPlayerKick({ io, room, playerId: removedPlayer.playerId }),
        );
      } else if (room.mode === "time-trial") {
        roundEndedEmittedRoomUpdate = Boolean(
          handleTimeTrialPlayerKick({
            io,
            room,
            playerId: removedPlayer.playerId,
          }),
        );
      } else if (
        room.mode === "pressure" &&
        removedPlayer.role !== "observer" &&
        room.isHeadToHead()
      ) {
        const forfeitPayload = forfeitPressureMatch(room, removedPlayer);
        if (forfeitPayload) {
          io.to(room.roomId).emit("pressure:gameOver", forfeitPayload);
        }
      }
    } else if (room.status === "WAITING" && room.reconcileModeForPlayerCount()) {
      resetAllReadyStates(room);
    }

    room.touchActivity();
    const publicState = room.toPublicState();
    if (!roundEndedEmittedRoomUpdate) {
      io.to(room.roomId).emit("roomUpdated", publicState);
    }
    if (typeof ack === "function") ack({ ok: true, room: publicState });
  });

  // Host-only: immediately stops timers and finalizes a COUNTDOWN or ACTIVE Blitz/Time Trial round
  socket.on("endRoundEarly", (payload = {}, ack) => {
    const fail = (error) => {
      if (typeof ack === "function") ack({ ok: false, error });
    };

    const ctx = resolveHostContext(payload, {
      notHostError: "Only the host can end the round early.",
    });
    if (!ctx.ok) return fail(ctx.error);
    const { room } = ctx;

    if (room.mode !== "blitz" && room.mode !== "time-trial") {
      return fail(
        "Ending a round early is only supported in Blitz and Time Trial modes.",
      );
    }
    if (room.status !== "COUNTDOWN" && room.status !== "ACTIVE") {
      return fail("No active round to end.");
    }

    const gameOverPayload =
      room.mode === "blitz"
        ? endBlitzRoundEarly({ io, room })
        : endTimeTrialRoundEarly({ io, room });
    if (!gameOverPayload) return fail("Unable to end the round.");

    room.touchActivity();
    if (typeof ack === "function") ack({ ok: true });
  });

  // Explicitly removes the socket from its current room
  socket.on("leaveRoom", (_payload, ack) => {
    leaveCurrentRoom({
      io,
      socket,
      activeRooms,
      socketToRoom,
      reason: "leave",
    });
    if (typeof ack === "function") {
      ack({ ok: true });
    }
  });
}

// Exposed for socketHub disconnect cleanup, matchmaking (Task 5), and tests
registerRoomHandlers.leaveCurrentRoom = leaveCurrentRoom;
registerRoomHandlers.generateRoomCode = generateRoomCode;
registerRoomHandlers.resolveDisplayName = resolveDisplayName;
registerRoomHandlers.attachInactivityMonitor = attachInactivityMonitor;
registerRoomHandlers.DEFAULT_INACTIVITY_TIMEOUT_MS =
  DEFAULT_INACTIVITY_TIMEOUT_MS;

module.exports = registerRoomHandlers;
