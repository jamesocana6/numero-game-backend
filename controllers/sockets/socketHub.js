const registerRoomHandlers = require("./roomHandler");
const registerMatchmakingHandlers = require("./matchmakingHandler");
const registerPressureHandlers = require("./pressureHandler");
const registerBlitzHandlers = require("./blitzHandler");
const registerTimeTrialHandlers = require("./timeTrialHandler");
const { socketAuthMiddleware } = require("../../middleware/socketAuth");

// Shared in-memory multiplayer state across all connected sockets
const users = new Set(); // Socket IDs currently in the multiplayer lobby
const activeRooms = new Map(); // roomId -> Room instance
const socketToRoom = new Map(); // socket.id -> roomId (for O(1) disconnect cleanup)
const unmatchedPlayers = new Map(); // mode -> FIFO Quick Play matchmaking queue

/**
 * Entry point for Socket.IO multiplayer.
 * Registers auth middleware, lobby presence tracking, room/matchmaking handlers,
 * and disconnect cleanup.
 */
module.exports = function initializeSockets(io) {
  // Attach verified userId, username, and persistent playerId to every socket before connection
  io.use(socketAuthMiddleware);

  io.on("connection", (socket) => {
    console.log(
      "A user connected:",
      socket.id,
      "playerId:",
      socket.data.playerId,
      "userId:",
      socket.data.userId || "guest",
    );

    // Track users who enter the multiplayer lobby and broadcast live online count
    socket.on("joinLobby", () => {
      users.add(socket.id);
      io.emit("activeUsers", { count: users.size });
    });

    // Delegate domain-specific events to dedicated handler modules
    registerRoomHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
      unmatchedPlayers,
    });
    registerMatchmakingHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
      unmatchedPlayers,
    });
    registerPressureHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
    });
    registerBlitzHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
    });
    registerTimeTrialHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
    });

    // Clean up lobby presence, Quick Play queue, and any active room membership on disconnect
    socket.on("disconnect", () => {
      console.log("A user disconnected:", socket.id);
      users.delete(socket.id);
      io.emit("activeUsers", { count: users.size });

      registerMatchmakingHandlers.removeFromQuickMatchQueue(
        unmatchedPlayers,
        socket,
      );
      registerRoomHandlers.leaveCurrentRoom({
        io,
        socket,
        activeRooms,
        socketToRoom,
        reason: "disconnect",
      });
    });
  });
};
