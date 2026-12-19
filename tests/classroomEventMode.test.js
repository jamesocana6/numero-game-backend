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
const registerBlitzHandlers = require("../controllers/sockets/blitzHandler");
const registerTimeTrialHandlers = require("../controllers/sockets/timeTrialHandler");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createDeterministicPuzzleGenerator() {
  let seq = 0;
  return (difficulty = "m") => {
    seq += 1;
    const tiles = ["2", "3", "4", "5", "6", "7"];
    return {
      puzzleId: `cls-${seq}-${crypto.randomUUID().slice(0, 6)}`,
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

function createClassroomHarness({
  defaultCountdownMs = 0,
  silentCutoffMs = 200,
  stallCutoffMs = 5000,
  failsafeTimeoutMs = 5000,
  timeTrialDurationMs = 5000,
  puzzleGenerator = createDeterministicPuzzleGenerator(),
  now = Date.now,
} = {}) {
  const socketMap = new Map();
  const activeRooms = new Map();
  const socketToRoom = new Map();
  const unmatchedPlayers = new Map();

  const io = {
    sockets: {
      sockets: socketMap,
    },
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
      defaultCountdownMs,
      silentCutoffMs,
      stallCutoffMs,
      failsafeTimeoutMs,
      timeTrialDurationMs,
      puzzleGenerator,
      now,
    });
    registerPressureHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
      defaultCountdownMs,
      silentCutoffMs,
      stallCutoffMs,
      failsafeTimeoutMs,
      timeTrialDurationMs,
      puzzleGenerator,
      now,
    });
    registerBlitzHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
      defaultCountdownMs,
      silentCutoffMs,
      stallCutoffMs,
      failsafeTimeoutMs,
      puzzleGenerator,
      now,
    });
    registerTimeTrialHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
      defaultCountdownMs,
      durationMs: timeTrialDurationMs,
      puzzleGenerator,
      now,
    });

    return socket;
  }

  async function solveBlitz(client, room, count) {
    const playerId = client.data.playerId;
    let res = null;
    for (let i = 0; i < count; i++) {
      const idx = room.blitzState.players[playerId].currentPuzzleIndex;
      const puzzleId = room.blitzState.puzzles[idx].puzzleId;
      res = await client.send("blitz:submit", { puzzleId, steps: VALID_STEPS });
      assert.equal(res.ok, true);
    }
    return res;
  }

  async function solveTimeTrial(client, room, count) {
    const playerId = client.data.playerId;
    let res = null;
    for (let i = 0; i < count; i++) {
      const idx = room.timeTrialState.players[playerId].currentPuzzleIndex;
      const puzzleId = room.timeTrialState.puzzles[idx].puzzleId;
      res = await client.send("timeTrial:submit", {
        puzzleId,
        steps: VALID_STEPS,
      });
      assert.equal(res.ok, true);
    }
    return res;
  }

  function cleanup() {
    for (const room of activeRooms.values()) {
      room.destroy();
    }
    activeRooms.clear();
  }

  return {
    activeRooms,
    socketToRoom,
    connectClient,
    solveBlitz,
    solveTimeTrial,
    cleanup,
  };
}

describe("Classroom & Event Mode - hostSpectates, settings, and solo student start", () => {
  it("enforces blitz/time-trial when hostSpectates is enabled, auto-switches pressure -> blitz, and expands classroom capacity", async () => {
    const harness = createClassroomHarness();
    try {
      const host = harness.connectClient("s-host", "host-1", "Teacher");
      const created = await host.send("createRoom", { mode: "pressure" });
      assert.equal(created.ok, true);
      assert.equal(created.room.hostSpectates, false);
      assert.deepEqual(created.room.eventLeaderboard, []);
      assert.equal(created.room.mode, "pressure");

      const roomId = created.room.roomId;

      // Invalid non-boolean hostSpectates is rejected without mutating room
      const badSpectate = await host.send("updateRoomSettings", {
        roomId,
        hostSpectates: "yes",
      });
      assert.equal(badSpectate.ok, false);
      assert.equal(harness.activeRooms.get(roomId).hostSpectates, false);

      // Enabling hostSpectates on a pressure room auto-switches pressure -> blitz & expands maxPlayers
      const enabled = await host.send("updateRoomSettings", {
        roomId,
        mode: "pressure",
        hostSpectates: true,
        puzzleCount: 5,
      });
      assert.equal(enabled.ok, true);
      assert.equal(enabled.room.hostSpectates, true);
      assert.equal(enabled.room.mode, "blitz");
      assert.equal(enabled.room.puzzleCount, 5);
      assert.ok(enabled.room.maxPlayers >= 100);

      // Trying to start with 0 students fails even when hostSpectates === true
      const noStudents = await host.send("startGame", { roomId });
      assert.equal(noStudents.ok, false);
      assert.match(noStudents.error, /1 connected player/i);

      // Adding 1 student allows immediate start without ready-up!
      const alice = harness.connectClient("s-alice", "p-alice", "Alice");
      await alice.send("joinRoom", { roomId });
      assert.equal(alice.data.playerId, "p-alice");

      host.received.length = 0;
      alice.received.length = 0;

      const started = await host.send("startGame", { roomId });
      assert.equal(started.ok, true);
      assert.equal(started.room.status, "ACTIVE");
      assert.equal(started.room.hostSpectates, true);
      assert.deepEqual(started.room.playerOrder, ["p-alice"]);

      // Host receives blitz:matchStarted with isObserver: true & puzzle: null, and host is excluded from players list
      const hostStartEvt = host.received.find(
        (e) => e.event === "blitz:matchStarted",
      );
      assert.ok(hostStartEvt);
      assert.equal(hostStartEvt.payload.isObserver, true);
      assert.equal(hostStartEvt.payload.puzzle, null);
      assert.deepEqual(
        hostStartEvt.payload.players.map((p) => p.playerId),
        ["p-alice"],
      );

      // Alice receives blitz:matchStarted with isObserver: false & a valid puzzle
      const aliceStartEvt = alice.received.find(
        (e) => e.event === "blitz:matchStarted",
      );
      assert.ok(aliceStartEvt);
      assert.equal(aliceStartEvt.payload.isObserver, false);
      assert.ok(aliceStartEvt.payload.puzzle?.puzzleId);

      // Spectating host cannot submit solutions
      const hostSubmit = await host.send("blitz:submit", {
        roomId,
        puzzleId: aliceStartEvt.payload.puzzle.puzzleId,
        steps: VALID_STEPS,
      });
      assert.equal(hostSubmit.ok, false);

      // Alice finishes all 5 puzzles -> host excluded from standings, podium, sessionScores, eventLeaderboard
      const room = harness.activeRooms.get(roomId);
      const lastRes = await harness.solveBlitz(alice, room, 5);
      assert.equal(lastRes.gameOver, true);
      assert.equal(room.status, "FINISHED");
      assert.deepEqual(
        lastRes.gameOverPayload.standings.map((s) => s.playerId),
        ["p-alice"],
      );
      assert.deepEqual(
        lastRes.gameOverPayload.podium.map((s) => s.playerId),
        ["p-alice"],
      );
      assert.equal("host-1" in lastRes.gameOverPayload.sessionScores, false);
      assert.deepEqual(
        lastRes.gameOverPayload.eventLeaderboard.map((e) => ({
          playerId: e.playerId,
          rank: e.rank,
          totalPoints: e.totalPoints,
          sessionWins: e.sessionWins,
          roundsPlayed: e.roundsPlayed,
          lastRoundPoints: e.lastRoundPoints,
          lastRank: e.lastRank,
        })),
        [
          {
            playerId: "p-alice",
            rank: 1,
            totalPoints: 1,
            sessionWins: 1,
            roundsPlayed: 1,
            lastRoundPoints: 1,
            lastRank: 1,
          },
        ],
      );
    } finally {
      harness.cleanup();
    }
  });

  it("supports hostSpectates in Time Trial with reconnect grace window returning host straight to observer state", async () => {
    const harness = createClassroomHarness({ timeTrialDurationMs: 5000 });
    try {
      const host = harness.connectClient("s-host-1", "host-1", "Prof");
      const bob = harness.connectClient("s-bob", "p-bob", "Bob");

      const created = await host.send("createRoom", {
        mode: "time-trial",
        hostSpectates: true,
      });
      assert.equal(created.ok, true);
      assert.equal(created.room.hostSpectates, true);
      assert.equal(created.room.mode, "time-trial");
      const roomId = created.room.roomId;

      await bob.send("joinRoom", { roomId });

      const started = await host.send("startGame", { roomId });
      assert.equal(started.ok, true);
      assert.equal(started.room.status, "ACTIVE");

      const hostTTStart = host.received.find(
        (e) => e.event === "timeTrial:matchStarted",
      );
      assert.ok(hostTTStart);
      assert.equal(hostTTStart.payload.isObserver, true);
      assert.equal(hostTTStart.payload.puzzle, null);
      assert.deepEqual(
        hostTTStart.payload.players.map((p) => p.playerId),
        ["p-bob"],
      );

      // Host temporarily disconnects mid-round -> hostSpectates stays true & match keeps running
      host.disconnect(500);
      const room = harness.activeRooms.get(roomId);
      assert.equal(room.status, "ACTIVE");
      assert.equal(room.hostSpectates, true);
      assert.equal(room.hostPlayerId, "host-1");

      // Bob solves a puzzle while host is temporarily disconnected
      await harness.solveTimeTrial(bob, room, 2);

      // Host reconnects on a new socket within grace window -> receives isObserver: true & puzzle: null
      const hostReconnected = harness.connectClient(
        "s-host-2",
        "host-1",
        "Prof",
      );
      const rejoin = await hostReconnected.send("joinRoom", { roomId });
      assert.equal(rejoin.ok, true);
      assert.equal(rejoin.reconnected, true);
      assert.equal(rejoin.room.hostSpectates, true);
      assert.equal(rejoin.room.hostPlayerId, "host-1");
      assert.equal(rejoin.timeTrialState.isObserver, true);
      assert.equal(rejoin.timeTrialState.puzzle, null);
      assert.equal(rejoin.timeTrialState.scores["p-bob"], 2);

      const hostStateEvt = hostReconnected.received.find(
        (e) => e.event === "timeTrial:state",
      );
      assert.ok(hostStateEvt);
      assert.equal(hostStateEvt.payload.isObserver, true);
      assert.equal(hostStateEvt.payload.puzzle, null);
    } finally {
      harness.cleanup();
    }
  });
});

describe("Classroom & Event Mode - Start Next Round from FINISHED, observer promotion, and rematch guard", () => {
  it("allows startGame directly from FINISHED, promotes waiting observers, skips ready-up for event/3+ rooms, and enforces rematch voting guard", async () => {
    const harness = createClassroomHarness();
    try {
      const host = harness.connectClient("s-host", "host-1", "Host");
      const alice = harness.connectClient("s-a", "p-a", "Alice");
      const bob = harness.connectClient("s-b", "p-b", "Bob");
      const charlie = harness.connectClient("s-c", "p-c", "Charlie");

      const created = await host.send("createRoom", {
        mode: "blitz",
        puzzleCount: 5,
        hostSpectates: true,
      });
      const roomId = created.room.roomId;
      await alice.send("joinRoom", { roomId });
      await bob.send("joinRoom", { roomId });

      // Round 1 starts without ready-up
      const r1 = await host.send("startGame", { roomId });
      assert.equal(r1.ok, true);
      assert.deepEqual(r1.room.playerOrder, ["p-a", "p-b"]);

      // Charlie joins mid-Round 1 as observer
      const cJoin = await charlie.send("joinRoom", { roomId });
      assert.equal(cJoin.ok, true);
      assert.equal(
        cJoin.room.players.find((p) => p.playerId === "p-c").role,
        "observer",
      );
      assert.equal(cJoin.blitzState.isObserver, true);
      assert.equal(cJoin.blitzState.puzzle, null);

      // Finish Round 1
      const room = harness.activeRooms.get(roomId);
      await harness.solveBlitz(alice, room, 5);
      await harness.solveBlitz(bob, room, 5);
      assert.equal(room.status, "FINISHED");

      // Non-host rematch attempt is rejected with exact error message
      const badBlitzRematch = await alice.send("blitz:rematch", { roomId });
      assert.deepEqual(badBlitzRematch, {
        ok: false,
        error: "Host controls starting the next round.",
      });
      const badGenericRematch = await bob.send("rematch", { roomId });
      assert.deepEqual(badGenericRematch, {
        ok: false,
        error: "Host controls starting the next round.",
      });

      // Host clicks "Start Next Round" directly from FINISHED, switching to time-trial -> Charlie is promoted, host stays spectator!
      const r2 = await host.send("startGame", {
        roomId,
        mode: "time-trial",
        difficulty: "h",
        hostSpectates: true,
        countdownMs: 0,
      });
      assert.equal(r2.ok, true);
      assert.equal(r2.room.status, "ACTIVE");
      assert.equal(r2.room.mode, "time-trial");
      assert.equal(r2.room.difficulty, "h");
      assert.deepEqual(r2.room.playerOrder, ["p-a", "p-b", "p-c"]);
      assert.equal(
        r2.room.players.find((p) => p.playerId === "p-c").role,
        "player",
      );

      // End Round 2 early, then verify non-host timeTrial:rematch is also rejected
      const ended = await host.send("endRoundEarly", { roomId });
      assert.equal(ended.ok, true);
      assert.equal(room.status, "FINISHED");

      const badTTRematch = await charlie.send("timeTrial:rematch", { roomId });
      assert.deepEqual(badTTRematch, {
        ok: false,
        error: "Host controls starting the next round.",
      });
    } finally {
      harness.cleanup();
    }
  });

  it("keeps Ready-up enforcement for standard 1v1 rooms (hostSpectates === false && activePlayers <= 2)", async () => {
    const harness = createClassroomHarness();
    try {
      const p1 = harness.connectClient("s1", "p1", "P1");
      const p2 = harness.connectClient("s2", "p2", "P2");
      const created = await p1.send("createRoom", { mode: "blitz" });
      const roomId = created.room.roomId;
      await p2.send("joinRoom", { roomId });

      // Not ready -> rejected
      const blocked = await p1.send("startGame", { roomId });
      assert.equal(blocked.ok, false);
      assert.match(blocked.error, /ready/i);

      // Both ready -> succeeds
      await p1.send("playerReady", { ready: true });
      await p2.send("playerReady", { ready: true });
      const started = await p1.send("startGame", { roomId });
      assert.equal(started.ok, true);
    } finally {
      harness.cleanup();
    }
  });
});

describe("Classroom & Event Mode - kickPlayer across all room statuses", () => {
  it("validates permissions, kicks in WAITING/ACTIVE/FINISHED, detaches socket, and ends Blitz if all remaining racers finished", async () => {
    const harness = createClassroomHarness();
    try {
      const host = harness.connectClient("s-host", "host-1", "Host");
      const alice = harness.connectClient("s-a", "p-a", "Alice");
      const bob = harness.connectClient("s-b", "p-b", "Bob");
      const troll = harness.connectClient("s-t", "p-t", "Troll");

      const created = await host.send("createRoom", {
        mode: "blitz",
        puzzleCount: 5,
        hostSpectates: true,
      });
      const roomId = created.room.roomId;
      await alice.send("joinRoom", { roomId });
      await bob.send("joinRoom", { roomId });
      await troll.send("joinRoom", { roomId });

      // Non-host cannot kick
      const nonHostKick = await alice.send("kickPlayer", {
        roomId,
        targetPlayerId: "p-t",
      });
      assert.equal(nonHostKick.ok, false);

      // Host cannot kick self
      const selfKick = await host.send("kickPlayer", {
        roomId,
        targetPlayerId: "host-1",
      });
      assert.equal(selfKick.ok, false);

      // Kick in WAITING
      troll.received.length = 0;
      alice.received.length = 0;
      const kickWait = await host.send("kickPlayer", {
        roomId,
        targetPlayerId: "p-t",
      });
      assert.equal(kickWait.ok, true);
      assert.equal(
        kickWait.room.players.some((p) => p.playerId === "p-t"),
        false,
      );
      assert.equal(troll.joinedRooms.has(roomId), false);
      assert.equal(harness.socketToRoom.has("s-t"), false);

      // Kicked client received playerKicked exactly once
      const trollKickEvents = troll.received.filter(
        (e) => e.event === "playerKicked",
      );
      assert.equal(trollKickEvents.length, 1);
      assert.equal(trollKickEvents[0].payload.targetPlayerId, "p-t");
      assert.equal(trollKickEvents[0].payload.username, "Troll");
      assert.equal(
        trollKickEvents[0].payload.message,
        "You were removed from the room by the host.",
      );

      // Remaining members received playerKicked and roomUpdated
      assert.ok(alice.received.some((e) => e.event === "playerKicked"));
      assert.ok(alice.received.some((e) => e.event === "roomUpdated"));

      // Start Blitz with Alice and Bob; Alice finishes all 5 puzzles while Bob is still at 0
      await host.send("startGame", { roomId });
      const room = harness.activeRooms.get(roomId);
      await harness.solveBlitz(alice, room, 5);
      assert.equal(room.status, "ACTIVE"); // Waiting on Bob

      // Host kicks Bob mid-ACTIVE -> Alice is the only remaining racer and already finished -> Blitz round concludes!
      alice.received.length = 0;
      const kickActive = await host.send("kickPlayer", {
        roomId,
        targetPlayerId: "p-b",
      });
      assert.equal(kickActive.ok, true);
      assert.equal(room.status, "FINISHED");

      const gameOverEvt = alice.received.find(
        (e) => e.event === "blitz:gameOver",
      );
      assert.ok(gameOverEvt);
      assert.equal(gameOverEvt.payload.winnerPlayerId, "p-a");
      assert.deepEqual(
        gameOverEvt.payload.standings.map((s) => s.playerId),
        ["p-a"],
      );

      // Kick Alice in FINISHED
      const kickFinished = await host.send("kickPlayer", {
        roomId,
        targetPlayerId: "p-a",
      });
      assert.equal(kickFinished.ok, true);
      assert.equal(kickFinished.room.players.length, 1);
      assert.equal(kickFinished.room.players[0].playerId, "host-1");
    } finally {
      harness.cleanup();
    }
  });

  it("ends an ACTIVE or COUNTDOWN Time Trial round cleanly if the last remaining active player is kicked", async () => {
    const harness = createClassroomHarness();
    try {
      const host = harness.connectClient("s-host", "host-1", "Host");
      const alice = harness.connectClient("s-a", "p-a", "Alice");

      const created = await host.send("createRoom", {
        mode: "time-trial",
        hostSpectates: true,
      });
      const roomId = created.room.roomId;
      await alice.send("joinRoom", { roomId });
      await host.send("startGame", { roomId, countdownMs: 500 });

      const room = harness.activeRooms.get(roomId);
      assert.equal(room.status, "COUNTDOWN");

      host.received.length = 0;
      const kicked = await host.send("kickPlayer", {
        roomId,
        targetPlayerId: "p-a",
      });
      assert.equal(kicked.ok, true);
      assert.equal(room.status, "FINISHED");
      assert.ok(host.received.some((e) => e.event === "timeTrial:gameOver"));
    } finally {
      harness.cleanup();
    }
  });
});

describe("Classroom & Event Mode - endRoundEarly (Blitz & Time Trial, ACTIVE & COUNTDOWN)", () => {
  it("ends ACTIVE Blitz early with reason: host_ended, marks unfinished DNF preserving puzzlesSolved, and ranks accurately", async () => {
    let clock = 10000;
    const now = () => clock;
    const harness = createClassroomHarness({ now });
    try {
      const host = harness.connectClient("s-host", "host-1", "Host");
      const alice = harness.connectClient("s-a", "p-a", "Alice");
      const bob = harness.connectClient("s-b", "p-b", "Bob");
      const carol = harness.connectClient("s-c", "p-c", "Carol");

      const created = await host.send("createRoom", {
        mode: "blitz",
        puzzleCount: 5,
        hostSpectates: true,
      });
      const roomId = created.room.roomId;
      await alice.send("joinRoom", { roomId });
      await bob.send("joinRoom", { roomId });
      await carol.send("joinRoom", { roomId });

      // Rejected while WAITING
      const earlyWaiting = await host.send("endRoundEarly", { roomId });
      assert.equal(earlyWaiting.ok, false);

      await host.send("startGame", { roomId });
      const room = harness.activeRooms.get(roomId);

      // Non-host cannot end round early
      const nonHostEnd = await alice.send("endRoundEarly", { roomId });
      assert.equal(nonHostEnd.ok, false);

      // Alice finishes all 5 puzzles at t=13000; Bob solves 3; Carol solves 1
      clock = 13000;
      await harness.solveBlitz(alice, room, 5);
      clock = 14000;
      await harness.solveBlitz(bob, room, 3);
      clock = 15000;
      await harness.solveBlitz(carol, room, 1);

      host.received.length = 0;
      clock = 16000;
      const ended = await host.send("endRoundEarly", { roomId });
      assert.deepEqual(ended, { ok: true });
      assert.equal(room.status, "FINISHED");
      assert.equal(room.matchesPlayed, 1);

      const go = host.received.find((e) => e.event === "blitz:gameOver");
      assert.ok(go);
      assert.equal(go.payload.reason, "host_ended");
      assert.equal(go.payload.winnerPlayerId, "p-a");
      assert.deepEqual(
        go.payload.standings.map((s) => ({
          playerId: s.playerId,
          rank: s.rank,
          puzzlesSolved: s.puzzlesSolved,
          finished: s.finished,
          dnf: s.dnf,
        })),
        [
          {
            playerId: "p-a",
            rank: 1,
            puzzlesSolved: 5,
            finished: true,
            dnf: false,
          },
          {
            playerId: "p-b",
            rank: 2,
            puzzlesSolved: 3,
            finished: false,
            dnf: true,
          },
          {
            playerId: "p-c",
            rank: 3,
            puzzlesSolved: 1,
            finished: false,
            dnf: true,
          },
        ],
      );
      assert.ok(Array.isArray(go.payload.eventLeaderboard));
      assert.equal(go.payload.eventLeaderboard.length, 3);
    } finally {
      harness.cleanup();
    }
  });

  it("ends COUNTDOWN and ACTIVE Time Trial early with reason: host_ended, podium, and eventLeaderboard", async () => {
    const harness = createClassroomHarness({ timeTrialDurationMs: 60000 });
    try {
      const host = harness.connectClient("s-host", "host-1", "Host");
      const alice = harness.connectClient("s-a", "p-a", "Alice");
      const bob = harness.connectClient("s-b", "p-b", "Bob");

      const created = await host.send("createRoom", {
        mode: "time-trial",
        hostSpectates: true,
      });
      const roomId = created.room.roomId;
      await alice.send("joinRoom", { roomId });
      await bob.send("joinRoom", { roomId });

      // Start with countdown and end immediately during COUNTDOWN
      await host.send("startGame", { roomId, countdownMs: 3000 });
      const room = harness.activeRooms.get(roomId);
      assert.equal(room.status, "COUNTDOWN");

      host.received.length = 0;
      const endedCd = await host.send("endRoundEarly", { roomId });
      assert.deepEqual(endedCd, { ok: true });
      assert.equal(room.status, "FINISHED");
      assert.equal(room.countdownTimerId, null);

      const cdGo = host.received.find((e) => e.event === "timeTrial:gameOver");
      assert.ok(cdGo);
      assert.equal(cdGo.payload.reason, "host_ended");
      assert.equal(cdGo.payload.isTie, true);
      assert.ok(Array.isArray(cdGo.payload.podium));
      assert.ok(Array.isArray(cdGo.payload.eventLeaderboard));

      // Start Round 2 immediately from FINISHED, Alice scores 3, Bob scores 1, host ends early
      await host.send("startGame", { roomId, countdownMs: 0 });
      await harness.solveTimeTrial(alice, room, 3);
      await harness.solveTimeTrial(bob, room, 1);

      host.received.length = 0;
      const endedActive = await host.send("endRoundEarly", { roomId });
      assert.deepEqual(endedActive, { ok: true });
      assert.equal(room.status, "FINISHED");

      const activeGo = host.received.find(
        (e) => e.event === "timeTrial:gameOver",
      );
      assert.ok(activeGo);
      assert.equal(activeGo.payload.reason, "host_ended");
      assert.equal(activeGo.payload.winnerPlayerId, "p-a");
      assert.equal(activeGo.payload.podium.length, 2);
      assert.equal(activeGo.payload.podium[0].playerId, "p-a");
    } finally {
      harness.cleanup();
    }
  });
});

describe("Classroom & Event Mode - Cumulative Event Leaderboard & Large Classroom Capacity", () => {
  it("computes placement points with ties (max(1, N - rank + 1)), cumulative competition ranks (1, 1, 3), and clears on destroy", async () => {
    const harness = createClassroomHarness({ timeTrialDurationMs: 60000 });
    try {
      const host = harness.connectClient("s-host", "host-1", "Host");
      const alice = harness.connectClient("s-a", "p-a", "Alice");
      const bob = harness.connectClient("s-b", "p-b", "Bob");
      const carol = harness.connectClient("s-c", "p-c", "Carol");
      const dave = harness.connectClient("s-d", "p-d", "Dave");

      const created = await host.send("createRoom", {
        mode: "time-trial",
        hostSpectates: true,
      });
      const roomId = created.room.roomId;
      await alice.send("joinRoom", { roomId });
      await bob.send("joinRoom", { roomId });
      await carol.send("joinRoom", { roomId });
      await dave.send("joinRoom", { roomId });

      // Round 1 (Time Trial, N=4): Alice & Bob tie for 1st (score 3), Carol 3rd (score 2), Dave 4th (score 0)
      // Expected placement points: Alice=4, Bob=4, Carol=2, Dave=1 (isTie=true -> 0 wins awarded)
      await host.send("startGame", { roomId });
      const room = harness.activeRooms.get(roomId);
      await harness.solveTimeTrial(alice, room, 3);
      await harness.solveTimeTrial(bob, room, 3);
      await harness.solveTimeTrial(carol, room, 2);

      host.received.length = 0;
      await host.send("endRoundEarly", { roomId });

      const r1Go = host.received.find((e) => e.event === "timeTrial:gameOver");
      assert.ok(r1Go);
      assert.equal(r1Go.payload.isTie, true);
      assert.deepEqual(
        r1Go.payload.standings.map((s) => ({
          playerId: s.playerId,
          rank: s.rank,
        })),
        [
          { playerId: "p-a", rank: 1 },
          { playerId: "p-b", rank: 1 },
          { playerId: "p-c", rank: 3 },
          { playerId: "p-d", rank: 4 },
        ],
      );
      assert.deepEqual(
        r1Go.payload.eventLeaderboard.map((e) => ({
          playerId: e.playerId,
          rank: e.rank,
          totalPoints: e.totalPoints,
          sessionWins: e.sessionWins,
          roundsPlayed: e.roundsPlayed,
          lastRoundPoints: e.lastRoundPoints,
          lastRank: e.lastRank,
        })),
        [
          {
            playerId: "p-a",
            rank: 1,
            totalPoints: 4,
            sessionWins: 0,
            roundsPlayed: 1,
            lastRoundPoints: 4,
            lastRank: 1,
          },
          {
            playerId: "p-b",
            rank: 1,
            totalPoints: 4,
            sessionWins: 0,
            roundsPlayed: 1,
            lastRoundPoints: 4,
            lastRank: 1,
          },
          {
            playerId: "p-c",
            rank: 3,
            totalPoints: 2,
            sessionWins: 0,
            roundsPlayed: 1,
            lastRoundPoints: 2,
            lastRank: 3,
          },
          {
            playerId: "p-d",
            rank: 4,
            totalPoints: 1,
            sessionWins: 0,
            roundsPlayed: 1,
            lastRoundPoints: 1,
            lastRank: 4,
          },
        ],
      );

      // Round 2 (Blitz, N=4): Carol wins (rank 1 -> +4 pts, 1 win), Dave 2nd (+3 pts), Alice 3rd (+2 pts), Bob 4th (+1 pt)
      // Cumulative totals:
      // - Carol: 6 pts, 1 win (rank 1)
      // - Alice: 6 pts, 0 wins (rank 2)
      // - Bob:   5 pts, 0 wins (rank 3)
      // - Dave:  4 pts, 0 wins (rank 4)
      await host.send("startGame", { roomId, mode: "blitz", puzzleCount: 5 });
      await harness.solveBlitz(carol, room, 5);
      await harness.solveBlitz(dave, room, 4);
      await harness.solveBlitz(alice, room, 2);
      await harness.solveBlitz(bob, room, 1);

      host.received.length = 0;
      await host.send("endRoundEarly", { roomId });

      const r2Go = host.received.find((e) => e.event === "blitz:gameOver");
      assert.ok(r2Go);
      assert.deepEqual(
        r2Go.payload.eventLeaderboard.map((e) => ({
          playerId: e.playerId,
          rank: e.rank,
          totalPoints: e.totalPoints,
          sessionWins: e.sessionWins,
          roundsPlayed: e.roundsPlayed,
          lastRoundPoints: e.lastRoundPoints,
          lastRank: e.lastRank,
        })),
        [
          {
            playerId: "p-c",
            rank: 1,
            totalPoints: 6,
            sessionWins: 1,
            roundsPlayed: 2,
            lastRoundPoints: 4,
            lastRank: 1,
          },
          {
            playerId: "p-a",
            rank: 2,
            totalPoints: 6,
            sessionWins: 0,
            roundsPlayed: 2,
            lastRoundPoints: 2,
            lastRank: 3,
          },
          {
            playerId: "p-b",
            rank: 3,
            totalPoints: 5,
            sessionWins: 0,
            roundsPlayed: 2,
            lastRoundPoints: 1,
            lastRank: 4,
          },
          {
            playerId: "p-d",
            rank: 4,
            totalPoints: 4,
            sessionWins: 0,
            roundsPlayed: 2,
            lastRoundPoints: 3,
            lastRank: 2,
          },
        ],
      );

      // Late joiner sees identical server-authoritative eventLeaderboard in joinRoom ack
      const eve = harness.connectClient("s-e", "p-e", "Eve");
      const eveJoin = await eve.send("joinRoom", { roomId });
      assert.equal(eveJoin.ok, true);
      assert.deepEqual(
        eveJoin.room.eventLeaderboard.map((e) => [e.playerId, e.totalPoints]),
        [
          ["p-c", 6],
          ["p-a", 6],
          ["p-b", 5],
          ["p-d", 4],
        ],
      );

      // Destroy clears eventLeaderboard
      room.destroy();
      assert.deepEqual(room.getEventLeaderboardSnapshot(), []);
    } finally {
      harness.cleanup();
    }
  });

  it("supports large classroom sizes (60 students + spectating host) in Blitz and starts cleanly", async () => {
    const harness = createClassroomHarness();
    try {
      const host = harness.connectClient("s-host", "host-1", "Teacher");
      const created = await host.send("createRoom", {
        mode: "blitz",
        puzzleCount: 5,
        hostSpectates: true,
      });
      assert.equal(created.ok, true);
      assert.ok(created.room.maxPlayers >= 100);
      const roomId = created.room.roomId;

      for (let i = 1; i <= 60; i++) {
        const student = harness.connectClient(`s-${i}`, `p-${i}`, `Student${i}`);
        const res = await student.send("joinRoom", { roomId });
        assert.equal(res.ok, true);
      }

      const started = await host.send("startGame", { roomId });
      assert.equal(started.ok, true);
      assert.equal(started.room.status, "ACTIVE");
      assert.equal(started.room.playerOrder.length, 60);
      assert.equal(started.room.playerOrder.includes("host-1"), false);
    } finally {
      harness.cleanup();
    }
  });
});
