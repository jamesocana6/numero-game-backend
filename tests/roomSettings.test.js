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
  it("rejects missing rooms, non-host callers, non-WAITING rooms, and non-private rooms", async () => {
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

      // Create private room and add guest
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

      // Cannot update a non-private (1v1 quickmatch) room even if WAITING
      room.status = "WAITING";
      room.type = "1v1";
      const quickRoomAttempt = await host.send("updateRoomSettings", {
        difficulty: "e",
      });
      assert.deepEqual(quickRoomAttempt, {
        ok: false,
        error: "Settings can only be changed while waiting.",
      });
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

      // Update to blitz + hard ("hard" -> "h") + pointsToWin = 7
      const blitzRes = await host.send("updateRoomSettings", {
        mode: "blitz",
        difficulty: "hard",
        pointsToWin: 7,
      });
      assert.equal(blitzRes.ok, true);
      assert.equal(blitzRes.room.mode, "blitz");
      assert.equal(blitzRes.room.difficulty, "h");
      assert.equal(blitzRes.room.pointsToWin, 7);
      assert.equal(blitzRes.room.scoreToWin, 7);
      assert.equal(blitzRes.room.matchesPlayed, 1);
      assert.deepEqual(blitzRes.room.sessionScores, { p1: 1, p2: 0 });
      assert.equal(room.getPlayer("p1").ready, false);
      assert.equal(room.getPlayer("p2").ready, false);
      assert.ok(room.lastActivityAt >= beforeActivity);

      // Guest received roomUpdated broadcast immediately
      const guestUpdate = guest.received.find((e) => e.event === "roomUpdated");
      assert.ok(guestUpdate);
      assert.equal(guestUpdate.payload.mode, "blitz");
      assert.equal(guestUpdate.payload.difficulty, "h");
      assert.equal(guestUpdate.payload.pointsToWin, 7);

      // Re-ready players, then switch to time-trial with durationSeconds = 90 & difficulty = "easy"
      await host.send("playerReady", { ready: true });
      await guest.send("playerReady", { ready: true });
      const ttRes = await host.send("updateRoomSettings", {
        mode: "time-trial",
        difficulty: "easy",
        durationSeconds: 90,
      });
      assert.equal(ttRes.ok, true);
      assert.equal(ttRes.room.mode, "time-trial");
      assert.equal(ttRes.room.difficulty, "e");
      assert.equal(ttRes.room.durationSeconds, 90);
      assert.equal(room.getPlayer("p1").ready, false);
      assert.equal(room.getPlayer("p2").ready, false);
      assert.deepEqual(ttRes.room.sessionScores, { p1: 1, p2: 0 });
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

      // Room state and ready flag remain completely unchanged after failed validations
      const room = harness.activeRooms.get(roomId);
      assert.equal(room.mode, "pressure");
      assert.equal(room.difficulty, "m");
      assert.equal(room.pointsToWin, 5);
      assert.equal(room.durationSeconds, 60);
      assert.equal(room.getPlayer("p1").ready, true);
    } finally {
      harness.cleanup();
    }
  });
});
