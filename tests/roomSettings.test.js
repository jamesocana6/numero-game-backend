const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const Room = require("../models/Room");
const registerRoomHandlers = require("../controllers/sockets/roomHandler");
const registerPressureHandlers = require("../controllers/sockets/pressureHandler");

function createHarness() {
  const socketMap = new Map();
  const activeRooms = new Map();
  const socketToRoom = new Map();
  const unmatchedPlayers = new Map();

  const io = {
    to(targetId) {
      return {
        emit(event, payload) {
          const direct = socketMap.get(targetId);
          if (direct) {
            direct.received.push({ event, payload });
            return;
          }
          for (const s of socketMap.values()) {
            if (s.joinedRooms.has(targetId)) {
              s.received.push({ event, payload });
            }
          }
        },
      };
    },
  };

  function connectClient(socketId, playerId, username) {
    const ee = new EventEmitter();
    const received = [];
    const joinedRooms = new Set();

    const socket = {
      id: socketId,
      connected: true,
      disconnected: false,
      data: { playerId, userId: null, username },
      received,
      joinedRooms,
      on(event, handler) {
        ee.on(event, handler);
      },
      emit(event, payload) {
        received.push({ event, payload });
      },
      join(roomId) {
        joinedRooms.add(roomId);
      },
      leave(roomId) {
        joinedRooms.delete(roomId);
      },
      send(event, payload) {
        return new Promise((resolve) => {
          ee.emit(event, payload, resolve);
        });
      },
    };

    socketMap.set(socketId, socket);
    registerRoomHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
      unmatchedPlayers,
      inactivityTimeoutMs: 60000,
    });
    registerPressureHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
    });

    return socket;
  }

  function cleanup() {
    for (const room of activeRooms.values()) {
      room.destroy();
    }
    activeRooms.clear();
  }

  return { activeRooms, socketToRoom, connectClient, cleanup };
}

describe("updateRoomSettings socket handler", () => {
  it("rejects missing rooms, non-host callers, and non-WAITING rooms while allowing WAITING quick play rooms", async () => {
    const harness = createHarness();
    try {
      const host = harness.connectClient("s1", "p1", "Host");
      const guest = harness.connectClient("s2", "p2", "Guest");

      // Missing room
      const missing = await host.send("updateRoomSettings", {
        roomId: "NOPE99",
        mode: "blitz",
      });
      assert.deepEqual(missing, { ok: false, error: "Room not found." });

      // Create room and add guest
      const created = await host.send("createRoom", {
        mode: "pressure",
        difficulty: "m",
        pointsToWin: 5,
      });
      const roomId = created.room.roomId;
      await guest.send("joinRoom", { roomId });

      // Guest cannot update settings
      const guestAttempt = await guest.send("updateRoomSettings", {
        difficulty: "h",
      });
      assert.deepEqual(guestAttempt, {
        ok: false,
        error: "Only the host can change room settings.",
      });

      // Cannot update once match is ACTIVE
      const room = harness.activeRooms.get(roomId);
      room.status = "ACTIVE";
      const activeAttempt = await host.send("updateRoomSettings", {
        difficulty: "e",
      });
      assert.deepEqual(activeAttempt, {
        ok: false,
        error: "Settings can only be changed while waiting.",
      });

      // Cannot update when FINISHED
      room.status = "FINISHED";
      const finishedAttempt = await host.send("updateRoomSettings", {
        difficulty: "e",
      });
      assert.deepEqual(finishedAttempt, {
        ok: false,
        error: "Settings can only be changed while waiting.",
      });

      // Quick play room returned to WAITING is treated identically and CAN update settings
      room.status = "WAITING";
      room.type = "1v1";
      const quickRoomAttempt = await host.send("updateRoomSettings", {
        difficulty: "e",
      });
      assert.equal(quickRoomAttempt.ok, true);
      assert.equal(quickRoomAttempt.room.difficulty, "e");
    } finally {
      harness.cleanup();
    }
  });

  it("validates and normalizes settings, resets ready on change, preserves sessionScores, and broadcasts roomUpdated", async () => {
    const harness = createHarness();
    try {
      const host = harness.connectClient("s1", "p1", "Host");
      const guest = harness.connectClient("s2", "p2", "Guest");

      const created = await host.send("createRoom", {
        mode: "pressure",
        difficulty: "m",
        pointsToWin: 5,
      });
      const roomId = created.room.roomId;
      await guest.send("joinRoom", { roomId });

      // Seed prior session wins & mark both players ready
      const room = harness.activeRooms.get(roomId);
      room.recordMatchResult("p1");
      await host.send("playerReady", { ready: true });
      await guest.send("playerReady", { ready: true });
      assert.equal(room.getPlayer("p1").ready, true);
      assert.equal(room.getPlayer("p2").ready, true);

      // Sending identical settings is a no-op and preserves ready flags
      const noopRes = await host.send("updateRoomSettings", {
        mode: "pressure",
        difficulty: "normal",
        pointsToWin: 5,
      });
      assert.equal(noopRes.ok, true);
      assert.equal(room.getPlayer("p1").ready, true);
      assert.equal(room.getPlayer("p2").ready, true);

      const beforeActivity = room.lastActivityAt;
      guest.received.length = 0;

      // Update to time-trial + hard ("hard" -> "h") + durationSeconds = 90 (allowed for 2 players)
      const ttRes = await host.send("updateRoomSettings", {
        mode: "time-trial",
        difficulty: "hard",
        durationSeconds: 90,
      });
      assert.equal(ttRes.ok, true);
      assert.equal(ttRes.room.mode, "time-trial");
      assert.equal(ttRes.room.difficulty, "h");
      assert.equal(ttRes.room.durationSeconds, 90);
      assert.equal(ttRes.room.matchesPlayed, 1);
      assert.deepEqual(ttRes.room.sessionScores, { p1: 1, p2: 0 });
      assert.equal(room.getPlayer("p1").ready, false);
      assert.equal(room.getPlayer("p2").ready, false);
      assert.ok(room.lastActivityAt >= beforeActivity);

      // Guest received roomUpdated broadcast immediately
      const guestUpdate = guest.received.find((e) => e.event === "roomUpdated");
      assert.ok(guestUpdate);
      assert.equal(guestUpdate.payload.mode, "time-trial");
      assert.equal(guestUpdate.payload.difficulty, "h");
      assert.equal(guestUpdate.payload.durationSeconds, 90);

      // Blitz is allowed with 2 players (1v1) and supports puzzleCount (5, 10, 15)
      const blitz2p = await host.send("updateRoomSettings", {
        mode: "blitz",
        puzzleCount: 5,
      });
      assert.equal(blitz2p.ok, true);
      assert.equal(blitz2p.room.mode, "blitz");
      assert.equal(blitz2p.room.puzzleCount, 5);

      // Add a 3rd player -> pressure is rejected, while blitz + puzzleCount = 15 is allowed
      const guest2 = harness.connectClient("s3", "p3", "Guest2");
      await guest2.send("joinRoom", { roomId });
      await host.send("playerReady", { ready: true });
      await guest.send("playerReady", { ready: true });
      await guest2.send("playerReady", { ready: true });

      const pressure3p = await host.send("updateRoomSettings", {
        mode: "pressure",
      });
      assert.equal(pressure3p.ok, false);
      assert.match(pressure3p.error, /1-2 players/i);

      const blitzRes = await host.send("updateRoomSettings", {
        mode: "blitz",
        difficulty: "easy",
        puzzleCount: 15,
      });
      assert.equal(blitzRes.ok, true);
      assert.equal(blitzRes.room.mode, "blitz");
      assert.equal(blitzRes.room.difficulty, "e");
      assert.equal(blitzRes.room.puzzleCount, 15);
      assert.equal(room.getPlayer("p1").ready, false);
      assert.equal(room.getPlayer("p2").ready, false);
      assert.equal(room.getPlayer("p3").ready, false);
      assert.deepEqual(blitzRes.room.sessionScores, { p1: 1, p2: 0, p3: 0 });
    } finally {
      harness.cleanup();
    }
  });

  it("rejects unsupported mode, difficulty, pointsToWin, and durationSeconds without mutating room", async () => {
    const harness = createHarness();
    try {
      const host = harness.connectClient("s1", "p1", "Host");
      const created = await host.send("createRoom", {
        mode: "pressure",
        difficulty: "m",
        pointsToWin: 5,
      });
      const roomId = created.room.roomId;
      await host.send("playerReady", { ready: true });

      const badMode = await host.send("updateRoomSettings", {
        mode: "unknown-mode",
      });
      assert.equal(badMode.ok, false);

      const badDiff = await host.send("updateRoomSettings", {
        difficulty: "insane",
      });
      assert.equal(badDiff.ok, false);

      const badPoints = await host.send("updateRoomSettings", {
        mode: "pressure",
        pointsToWin: 10,
      });
      assert.equal(badPoints.ok, false);

      const badDuration = await host.send("updateRoomSettings", {
        mode: "time-trial",
        durationSeconds: 45,
      });
      assert.equal(badDuration.ok, false);

      const badPuzzleCount = await host.send("updateRoomSettings", {
        mode: "blitz",
        puzzleCount: 7,
      });
      assert.equal(badPuzzleCount.ok, false);

      // Room state and ready flag remain completely unchanged after failed validations
      const room = harness.activeRooms.get(roomId);
      assert.equal(room.mode, "pressure");
      assert.equal(room.difficulty, "m");
      assert.equal(room.pointsToWin, 5);
      assert.equal(room.puzzleCount, 10);
      assert.equal(room.durationSeconds, 60);
      assert.equal(room.getPlayer("p1").ready, true);
    } finally {
      harness.cleanup();
    }
  });
});

describe("updateUsername socket handler", () => {
  it("updates guest username, returns ack with room & player, and broadcasts roomUpdated", async () => {
    const harness = createHarness();
    try {
      const host = harness.connectClient("s1", "p1", null);
      const guest = harness.connectClient("s2", "p2", null);

      const created = await host.send("createRoom", {
        mode: "blitz",
        username: "GuestOne",
      });
      const roomId = created.room.roomId;
      await guest.send("joinRoom", { roomId, username: "GuestTwo" });
      await guest.send("playerReady", { ready: true });

      host.received.length = 0;

      const res = await guest.send("updateUsername", {
        roomId,
        username: "  SpeedSolver  ",
      });
      assert.equal(res.ok, true);
      assert.equal(res.username, "SpeedSolver");
      assert.equal(res.player.username, "SpeedSolver");
      assert.equal(res.player.ready, true);
      assert.equal(
        res.room.players.find((p) => p.playerId === "p2").username,
        "SpeedSolver",
      );

      // Host receives roomUpdated with the new username
      const updateEvent = host.received.find((e) => e.event === "roomUpdated");
      assert.ok(updateEvent);
      assert.equal(
        updateEvent.payload.players.find((p) => p.playerId === "p2").username,
        "SpeedSolver",
      );
    } finally {
      harness.cleanup();
    }
  });

  it("rejects missing room, non-members, invalid/profane names, and signed-in accounts without mutating state", async () => {
    const harness = createHarness();
    try {
      const host = harness.connectClient("s1", "p1", null);
      const outsider = harness.connectClient("s2", "p2", null);
      const authed = harness.connectClient("s3", "p3", "VerifiedUser");
      authed.data.userId = "mongo-user-123";

      const missing = await host.send("updateUsername", {
        roomId: "NOPE99",
        username: "NewName",
      });
      assert.deepEqual(missing, { ok: false, error: "Room not found." });

      const created = await host.send("createRoom", {
        mode: "pressure",
        username: "OriginalGuest",
      });
      const roomId = created.room.roomId;
      await authed.send("joinRoom", { roomId });

      // Outsider not in room
      const outsiderRes = await outsider.send("updateUsername", {
        roomId,
        username: "Sneaky",
      });
      assert.equal(outsiderRes.ok, false);
      assert.match(outsiderRes.error, /not in this room/i);

      // Empty / whitespace username
      const emptyRes = await host.send("updateUsername", {
        roomId,
        username: "   ",
      });
      assert.equal(emptyRes.ok, false);
      assert.match(emptyRes.error, /empty/i);

      // Over 24 characters
      const tooLongRes = await host.send("updateUsername", {
        roomId,
        username: "a".repeat(25),
      });
      assert.equal(tooLongRes.ok, false);
      assert.match(tooLongRes.error, /24 characters/i);

      // Profane username
      const profaneRes = await host.send("updateUsername", {
        roomId,
        username: "asshole",
      });
      assert.equal(profaneRes.ok, false);
      assert.match(profaneRes.error, /different username/i);

      // Signed-in account cannot change username in room
      const authedRes = await authed.send("updateUsername", {
        roomId,
        username: "FakeGuest",
      });
      assert.equal(authedRes.ok, false);
      assert.match(authedRes.error, /signed-in/i);

      // Both names remained unchanged
      const room = harness.activeRooms.get(roomId);
      assert.equal(room.getPlayer("p1").username, "OriginalGuest");
      assert.equal(room.getPlayer("p3").username, "VerifiedUser");
    } finally {
      harness.cleanup();
    }
  });
});
