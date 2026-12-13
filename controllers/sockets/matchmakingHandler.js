const Room = require("../../models/Room.js");
const { startPressureMatch } = require("./pressureHandler");
const { startBlitzMatch } = require("./blitzHandler");
const { startTimeTrialMatch } = require("./timeTrialHandler");
const {
  generateRoomCode,
  resolveDisplayName,
  attachInactivityMonitor,
  leaveCurrentRoom,
  DEFAULT_INACTIVITY_TIMEOUT_MS,
} = require("./roomHandler");

const QUICK_MATCH_DIFFICULTY = "m";

/**
 * Checks whether a queued entry's socket is still live and eligible to be matched.
 */
function isEntryConnected(entry) {
  if (!entry?.socket) return false;
  if (entry.socket.disconnected === true) return false;
  if (entry.socket.connected === false) return false;
  return true;
}

/**
 * Returns the FIFO queue array for `mode`, supporting both a per-mode `Map`
 * (recommended for multi-mode matchmaking) and a legacy flat `Array`.
 */
function getModeQueue(unmatchedPlayers, mode) {
  if (unmatchedPlayers instanceof Map) {
    if (!unmatchedPlayers.has(mode)) {
      unmatchedPlayers.set(mode, []);
    }
    return unmatchedPlayers.get(mode);
  }
  return unmatchedPlayers;
}

/**
 * Returns all queue arrays managed by `unmatchedPlayers`.
 */
function getAllQueues(unmatchedPlayers) {
  if (unmatchedPlayers instanceof Map) {
    return Array.from(unmatchedPlayers.values());
  }
  return Array.isArray(unmatchedPlayers) ? [unmatchedPlayers] : [];
}

/**
 * Removes any queue entries matching this socket or persistent playerId across all mode queues.
 * Returns true if at least one entry was removed.
 */
function removeFromQuickMatchQueue(unmatchedPlayers, socket) {
  const playerId = socket.data?.playerId;
  let removed = false;

  for (const queue of getAllQueues(unmatchedPlayers)) {
    for (let i = queue.length - 1; i >= 0; i--) {
      const entry = queue[i];
      if (
        entry.socket.id === socket.id ||
        (playerId && entry.playerId === playerId)
      ) {
        queue.splice(i, 1);
        removed = true;
      }
    }
  }
  return removed;
}

/**
 * Pulls the oldest live opponent from a mode's FIFO matchmaking queue, skipping any
 * stale disconnected sockets and never returning the same playerId.
 */
function dequeueValidOpponent(queue, currentSocket) {
  const currentPlayerId = currentSocket.data?.playerId;

  while (queue.length > 0) {
    const candidate = queue.shift();
    if (!isEntryConnected(candidate)) {
      continue;
    }
    if (
      candidate.socket.id === currentSocket.id ||
      (currentPlayerId && candidate.playerId === currentPlayerId)
    ) {
      continue;
    }
    return candidate;
  }
  return null;
}

/**
 * Registers Quick Play matchmaking Socket.IO listeners (`quickMatch`, `cancelQuickMatch`)
 * using per-mode FIFO queues (`blitz`, `time-trial`, etc.) so players only match within
 * their chosen game mode.
 */
function registerMatchmakingHandlers({
  io,
  socket,
  activeRooms,
  socketToRoom,
  unmatchedPlayers,
  inactivityTimeoutMs = DEFAULT_INACTIVITY_TIMEOUT_MS,
  defaultCountdownMs = 0,
  silentCutoffMs = undefined,
  stallCutoffMs = undefined,
  failsafeTimeoutMs = undefined,
  timeTrialDurationMs = undefined,
  puzzleGenerator = undefined,
  puzzleBatchFetcher = undefined,
  now = Date.now,
}) {
  // Enters Quick Play matchmaking for the requested mode (defaults to "blitz")
  socket.on("quickMatch", (payload = {}, ack) => {
    const { username, mode: rawMode } = payload || {};
    const mode = Room.normalizeMode(rawMode);
    const displayName = resolveDisplayName(socket, username);
    const playerId = socket.data.playerId;

    // Leave any existing room before entering matchmaking
    leaveCurrentRoom({
      io,
      socket,
      activeRooms,
      socketToRoom,
      reason: "leave",
    });

    const targetQueue = getModeQueue(unmatchedPlayers, mode);

    // If the player was queued in a different mode, remove that stale entry first
    if (unmatchedPlayers instanceof Map) {
      for (const [queuedMode, queue] of unmatchedPlayers.entries()) {
        if (queuedMode === mode) continue;
        for (let i = queue.length - 1; i >= 0; i--) {
          if (
            queue[i].socket.id === socket.id ||
            (playerId && queue[i].playerId === playerId)
          ) {
            queue.splice(i, 1);
          }
        }
      }
    }

    // Guard against duplicate queue entries for the same socket or playerId in this mode
    const existingEntry = targetQueue.find(
      (entry) => entry.socket.id === socket.id || entry.playerId === playerId,
    );
    if (existingEntry) {
      existingEntry.socket = socket;
      existingEntry.username = displayName;
      socket.emit("waitingForOpponent", { mode });
      if (typeof ack === "function") {
        ack({ ok: true, status: "waiting", mode });
      }
      return;
    }

    // Attempt to pair with the longest-waiting live opponent in this mode's FIFO queue
    const opponent = dequeueValidOpponent(targetQueue, socket);
    if (!opponent) {
      targetQueue.push({
        socket,
        playerId,
        userId: socket.data.userId,
        username: displayName,
        mode,
        queuedAt: Date.now(),
      });
      socket.emit("waitingForOpponent", { mode });
      if (typeof ack === "function") {
        ack({ ok: true, status: "waiting", mode });
      }
      return;
    }

    // Pair both players into a freshly created 1v1 room using the mode's default rules
    const roomId = generateRoomCode(activeRooms);
    const room = new Room(roomId, {
      type: "1v1",
      mode,
      difficulty: QUICK_MATCH_DIFFICULTY,
    });

    activeRooms.set(roomId, room);
    attachInactivityMonitor({
      io,
      room,
      activeRooms,
      socketToRoom,
      inactivityTimeoutMs,
    });

    opponent.socket.join(roomId);
    socket.join(roomId);
    socketToRoom.set(opponent.socket.id, roomId);
    socketToRoom.set(socket.id, roomId);

    room.addPlayer(
      opponent.socket.id,
      opponent.username,
      opponent.userId,
      opponent.playerId,
    );
    room.addPlayer(socket.id, displayName, socket.data.userId, playerId);

    // Emit matchFound first so both clients enter the room, then deal starting boards
    let publicState = room.toPublicState();
    if (mode === "pressure") {
      const started = startPressureMatch({
        io,
        room,
        activeRooms,
        countdownMs: defaultCountdownMs,
        puzzleGenerator,
        emitMatchFound: true,
        emitRoomUpdated: true,
      });
      if (started.ok) {
        publicState = started.room;
      }
    } else if (mode === "blitz") {
      const started = startBlitzMatch({
        io,
        room,
        activeRooms,
        countdownMs: defaultCountdownMs,
        silentCutoffMs,
        stallCutoffMs,
        failsafeTimeoutMs,
        puzzleGenerator,
        now,
        emitMatchFound: true,
        emitRoomUpdated: true,
      });
      if (started.ok) {
        publicState = started.room;
      }
    } else if (mode === "time-trial") {
      const started = startTimeTrialMatch({
        io,
        room,
        activeRooms,
        durationMs: timeTrialDurationMs,
        countdownMs: defaultCountdownMs,
        puzzleGenerator,
        puzzleBatchFetcher,
        now,
        emitMatchFound: true,
        emitRoomUpdated: true,
      });
      if (started.ok) {
        publicState = started.room;
      }
    } else {
      io.to(roomId).emit("matchFound", { roomId, room: publicState });
      io.to(roomId).emit("roomUpdated", publicState);
    }

    if (typeof ack === "function") {
      ack({ ok: true, status: "matched", roomId, room: publicState });
    }
  });

  // Removes the player from any Quick Play waiting queue
  socket.on("cancelQuickMatch", (_payload, ack) => {
    const cancelled = removeFromQuickMatchQueue(unmatchedPlayers, socket);
    if (typeof ack === "function") {
      ack({ ok: true, cancelled });
    }
  });
}

// Exposed for disconnect/room-entry cleanup and tests
registerMatchmakingHandlers.removeFromQuickMatchQueue =
  removeFromQuickMatchQueue;

module.exports = registerMatchmakingHandlers;
