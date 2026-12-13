const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");

const Room = require("../models/Room");
const { buildNumTiles } = require("../services/puzzleService");
const { normalizeDifficulty } = require("../services/solutionValidator");
const registerRoomHandlers = require("../controllers/sockets/roomHandler");
const registerMatchmakingHandlers = require("../controllers/sockets/matchmakingHandler");
const registerPressureHandlers = require("../controllers/sockets/pressureHandler");

function createStubPuzzleGenerator() {
  let seq = 0;
  return (difficulty = "m") => {
    seq += 1;
    const tiles = ["2", "3", "4", "5", "6", "7"];
    return {
      puzzleId: `grp-${seq}-${crypto.randomUUID().slice(0, 6)}`,
      target: 5,
      tiles,
      numTiles: buildNumTiles(tiles),
      difficulty: normalizeDifficulty(difficulty),
      sampleSolution: {
        equation: "(2+3)",
        steps: [{ leftIndex: 0, rightIndex: 1, op: "+" }],
      },
    };
  };
}

const VALID_STEPS = [{ leftIndex: 0, rightIndex: 1, op: "+" }];

function createHarness() {
  const socketMap = new Map();
  const activeRooms = new Map();
  const socketToRoom = new Map();
  const unmatchedPlayers = new Map();
  const puzzleGenerator = createStubPuzzleGenerator();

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
      disconnect(reconnectGraceMs = 500) {
        socket.connected = false;
        socket.disconnected = true;
        registerRoomHandlers.leaveCurrentRoom({
          io,
          socket,
          activeRooms,
          socketToRoom,
          reason: "disconnect",
          reconnectGraceMs,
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
    registerMatchmakingHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
      unmatchedPlayers,
      inactivityTimeoutMs: 60000,
      puzzleGenerator,
    });
    registerPressureHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
      puzzleGenerator,
    });

    return socket;
  }

  function cleanup() {
    for (const room of activeRooms.values()) {
      room.destroy();
    }
    activeRooms.clear();
  }

  return { activeRooms, connectClient, cleanup };
}

describe("Private group rooms (2+ players), observers, and mode threshold rules", () => {
  it("allows up to 16 players in both private and quick play rooms (including joining quick play by room code)", async () => {
    const harness = createHarness();
    try {
      // Private room allows 16 participants, rejects 17th
      const host = harness.connectClient("s1", "p1", "P1");
      const created = await host.send("createRoom", { mode: "pressure" });
      assert.equal(created.ok, true);
      assert.equal(created.room.maxPlayers, 16);
      assert.equal(created.room.maxPlayers, Room.DEFAULT_MAX_PLAYERS);

      const roomId = created.room.roomId;
      for (let i = 2; i <= 16; i++) {
        const client = harness.connectClient(`s${i}`, `p${i}`, `P${i}`);
        const joinRes = await client.send("joinRoom", { roomId });
        assert.equal(joinRes.ok, true);
        const joinedPlayer = joinRes.room.players.find(
          (p) => p.playerId === `p${i}`,
        );
        assert.equal(joinedPlayer.role, "player");
      }

      const seventeenth = harness.connectClient("s17", "p17", "P17");
      const seventeenthRes = await seventeenth.send("joinRoom", { roomId });
      assert.equal(seventeenthRes.ok, false);
      assert.match(seventeenthRes.error, /full/i);

      // Quick Play room behaves identically: others with the room code can join as observers mid-match
      const q1 = harness.connectClient("qs1", "qp1", "QP1");
      const q2 = harness.connectClient("qs2", "qp2", "QP2");
      const q3 = harness.connectClient("qs3", "qp3", "QP3");
      await q1.send("quickMatch", { mode: "pressure" });
      const matched = await q2.send("quickMatch", { mode: "pressure" });
      assert.equal(matched.room.maxPlayers, Room.DEFAULT_MAX_PLAYERS);

      const q3Join = await q3.send("joinRoom", { roomId: matched.roomId });
      assert.equal(q3Join.ok, true);
      assert.equal(
        q3Join.room.players.find((p) => p.playerId === "qp3").role,
        "observer",
      );
      assert.deepEqual(q3Join.room.playerOrder, ["qp1", "qp2"]);

      // Returning Quick Play room to lobby promotes the observer and auto-switches to blitz
      harness.activeRooms.get(matched.roomId).status = "FINISHED";
      const returned = await q1.send("switchMode", {});
      assert.equal(returned.ok, true);
      assert.equal(returned.room.status, "WAITING");
      assert.equal(returned.room.mode, "blitz");
      assert.equal(
        returned.room.players.find((p) => p.playerId === "qp3").role,
        "player",
      );
    } finally {
      harness.cleanup();
    }
  });

  it("auto-switches pressure -> blitz at 3+ players in WAITING while keeping blitz and time-trial unchanged across 2 <-> 3+", async () => {
    const harness = createHarness();
    try {
      const p1 = harness.connectClient("s1", "p1", "P1");
      const p2 = harness.connectClient("s2", "p2", "P2");
      const p3 = harness.connectClient("s3", "p3", "P3");

      const created = await p1.send("createRoom", { mode: "pressure" });
      const roomId = created.room.roomId;
      await p2.send("joinRoom", { roomId });
      await p1.send("playerReady", { ready: true });
      await p2.send("playerReady", { ready: true });
      assert.equal(harness.activeRooms.get(roomId).mode, "pressure");

      // 3rd player joins in WAITING -> auto-switches pressure -> blitz & resets ready
      const join3 = await p3.send("joinRoom", { roomId });
      assert.equal(join3.ok, true);
      assert.equal(join3.room.mode, "blitz");
      assert.equal(
        join3.room.players.every((p) => p.ready === false),
        true,
      );

      // Ready all 3, then p3 leaves -> drops to 2 players -> blitz stays blitz (supports 2+ players)
      await p1.send("playerReady", { ready: true });
      await p2.send("playerReady", { ready: true });
      await p3.send("playerReady", { ready: true });
      p1.received.length = 0;

      await p3.send("leaveRoom", {});
      const afterLeave = p1.received.find((e) => e.event === "roomUpdated");
      assert.ok(afterLeave);
      assert.equal(afterLeave.payload.mode, "blitz");
      assert.equal(
        afterLeave.payload.players.every((p) => p.ready === true),
        true,
      );

      // Switch to time-trial with 2 players; joining 3rd and leaving back to 2 keeps time-trial unchanged
      const toTT = await p1.send("updateRoomSettings", { mode: "time-trial" });
      assert.equal(toTT.ok, true);
      assert.equal(toTT.room.mode, "time-trial");

      const join3TT = await p3.send("joinRoom", { roomId });
      assert.equal(join3TT.room.mode, "time-trial");

      await p3.send("leaveRoom", {});
      assert.equal(harness.activeRooms.get(roomId).mode, "time-trial");
    } finally {
      harness.cleanup();
    }
  });

  it("admits late joiners as observers during COUNTDOWN/ACTIVE/FINISHED and promotes connected observers on switchMode", async () => {
    const harness = createHarness();
    try {
      const p1 = harness.connectClient("s1", "p1", "P1");
      const p2 = harness.connectClient("s2", "p2", "P2");
      const obs1 = harness.connectClient("s3", "p3", "Obs1");
      const obs2 = harness.connectClient("s4", "p4", "Obs2");
      const obsDisconnected = harness.connectClient("s5", "p5", "ObsDisc");

      const created = await p1.send("createRoom", {
        mode: "pressure",
        pointsToWin: 3,
      });
      const roomId = created.room.roomId;
      await p2.send("joinRoom", { roomId });
      await p1.send("playerReady", { ready: true });
      await p2.send("playerReady", { ready: true });

      // Start Pressure match with brief countdown so we can test observer join in COUNTDOWN too
      const started = await p1.send("startGame", { roomId, countdownMs: 80 });
      assert.equal(started.ok, true);
      assert.equal(started.room.status, "COUNTDOWN");

      // Observer joins during COUNTDOWN
      const obs1Join = await obs1.send("joinRoom", { roomId });
      assert.equal(obs1Join.ok, true);
      assert.equal(
        obs1Join.room.players.find((p) => p.playerId === "p3").role,
        "observer",
      );
      assert.deepEqual(obs1Join.room.playerOrder, ["p1", "p2"]);
      assert.equal(
        obs1.received.some((e) => e.event === "pressure:matchStarted"),
        false,
      );

      // Observer cannot ready up
      const obsReady = await obs1.send("playerReady", { ready: true });
      assert.equal(obsReady.ok, false);

      // Wait for countdown to unlock -> ACTIVE
      await new Promise((r) => setTimeout(r, 100));
      const room = harness.activeRooms.get(roomId);
      assert.equal(room.status, "ACTIVE");

      // Another observer joins during ACTIVE and immediately leaves -> must NOT forfeit the match!
      const obs2Join = await obs2.send("joinRoom", { roomId });
      assert.equal(obs2Join.ok, true);
      assert.equal(
        obs2Join.room.players.find((p) => p.playerId === "p4").role,
        "observer",
      );
      await obs2.send("leaveRoom", {});
      assert.equal(room.status, "ACTIVE");

      // Finish the Pressure match (3 points)
      let p1PuzzleId = p1.received.find(
        (e) => e.event === "pressure:matchStarted",
      ).payload.puzzle.puzzleId;
      for (let i = 0; i < 3; i++) {
        const res = await p1.send("pressure:submit", {
          puzzleId: p1PuzzleId,
          steps: VALID_STEPS,
        });
        assert.equal(res.ok, true);
        if (!res.gameOver) p1PuzzleId = res.puzzle.puzzleId;
      }
      assert.equal(room.status, "FINISHED");

      // Another observer joins during FINISHED, then disconnects before switchMode
      const discJoin = await obsDisconnected.send("joinRoom", { roomId });
      assert.equal(discJoin.ok, true);
      assert.equal(
        discJoin.room.players.find((p) => p.playerId === "p5").role,
        "observer",
      );
      obsDisconnected.disconnect(500);

      // Explicitly requesting pressure on switchMode is rejected since promoting obs1 makes 3 players
      const badSwitch = await p1.send("switchMode", { mode: "pressure" });
      assert.equal(badSwitch.ok, false);
      assert.match(badSwitch.error, /1-2 players/i);

      // Returning to lobby without explicit mode promotes connected observer (p3) -> 3 players -> auto-switches to blitz
      // Disconnected observer (p5) stays observer
      const returned = await p1.send("switchMode", {});
      assert.equal(returned.ok, true);
      assert.equal(returned.room.status, "WAITING");
      assert.equal(returned.room.mode, "blitz");

      const p3State = returned.room.players.find((p) => p.playerId === "p3");
      const p5State = returned.room.players.find((p) => p.playerId === "p5");
      assert.equal(p3State.role, "player");
      assert.equal(p3State.ready, false);
      assert.equal(p5State.role, "observer");

      // Start Blitz once all 3 connected active players are ready
      const notReadyBlitz = await p1.send("startGame", { roomId });
      assert.equal(notReadyBlitz.ok, false);
      assert.match(notReadyBlitz.error, /ready/i);

      await p1.send("playerReady", { ready: true });
      await p2.send("playerReady", { ready: true });
      await obs1.send("playerReady", { ready: true });

      const startedBlitz = await p1.send("startGame", { roomId });
      assert.equal(startedBlitz.ok, true);
      assert.equal(startedBlitz.room.status, "ACTIVE");
      assert.equal(startedBlitz.room.mode, "blitz");
    } finally {
      harness.cleanup();
    }
  });

  it("allows startGame for time-trial with 2+ ready players and keeps time-trial on observer promotion", async () => {
    const harness = createHarness();
    try {
      const p1 = harness.connectClient("s1", "p1", "P1");
      const p2 = harness.connectClient("s2", "p2", "P2");
      const obs = harness.connectClient("s3", "p3", "Obs");

      const created = await p1.send("createRoom", { mode: "time-trial" });
      const roomId = created.room.roomId;
      await p2.send("joinRoom", { roomId });
      await p1.send("playerReady", { ready: true });
      await p2.send("playerReady", { ready: true });

      const started = await p1.send("startGame", { roomId });
      assert.equal(started.ok, true);
      assert.equal(started.room.status, "ACTIVE");
      assert.equal(started.room.mode, "time-trial");

      // Observer joins mid-match
      const obsJoin = await obs.send("joinRoom", { roomId });
      assert.equal(obsJoin.ok, true);
      assert.equal(
        obsJoin.room.players.find((p) => p.playerId === "p3").role,
        "observer",
      );

      // End match and return to lobby -> observer promoted, time-trial stays unchanged
      harness.activeRooms.get(roomId).status = "FINISHED";
      const back = await p1.send("switchMode", {});
      assert.equal(back.ok, true);
      assert.equal(back.room.status, "WAITING");
      assert.equal(back.room.mode, "time-trial");
      assert.equal(
        back.room.players.find((p) => p.playerId === "p3").role,
        "player",
      );
    } finally {
      harness.cleanup();
    }
  });
});
