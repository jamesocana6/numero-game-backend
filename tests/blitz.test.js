const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");

const Room = require("../models/Room");
const { buildNumTiles } = require("../services/puzzleService");
const { normalizeDifficulty } = require("../services/solutionValidator");
const {
  DEFAULT_PUZZLE_COUNT,
  ALLOWED_PUZZLE_COUNTS,
  FAILSAFE_TIMEOUT_BY_PUZZLE_COUNT,
  sanitizePuzzleCount,
  getFailsafeTimeoutMs,
  initBlitzMatch,
  submitBlitzSolution,
  endBlitzRound,
  buildBlitzStandings,
} = require("../services/blitzEngine");
const registerRoomHandlers = require("../controllers/sockets/roomHandler");
const registerMatchmakingHandlers = require("../controllers/sockets/matchmakingHandler");
const registerPressureHandlers = require("../controllers/sockets/pressureHandler");
const registerBlitzHandlers = require("../controllers/sockets/blitzHandler");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Deterministic stub puzzle generator for fast, predictable Blitz tests:
 * tiles ["2", "3", "4", "5", "6", "7"] with target = 5 (solvable via tile 0 + tile 1 = 5).
 */
function createDeterministicPuzzleGenerator() {
  let seq = 0;
  return (difficulty = "m") => {
    seq += 1;
    const tiles = ["2", "3", "4", "5", "6", "7"];
    return {
      puzzleId: `blitz-${seq}-${crypto.randomUUID().slice(0, 6)}`,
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
const INVALID_STEPS = [{ leftIndex: 0, rightIndex: 2, op: "+" }]; // 2 + 4 = 6 !== 5

/**
 * Lightweight in-memory Socket.IO harness wiring room, matchmaking, pressure, and Blitz handlers.
 */
function createBlitzHarness({
  defaultCountdownMs = 0,
  silentCutoffMs = 80,
  stallCutoffMs = undefined,
  failsafeTimeoutMs = 5000,
  puzzleGenerator = createDeterministicPuzzleGenerator(),
  now = Date.now,
} = {}) {
  const allEvents = [];
  const socketMap = new Map();
  const activeRooms = new Map();
  const socketToRoom = new Map();
  const unmatchedPlayers = new Map();

  const io = {
    to(targetId) {
      return {
        emit(event, payload) {
          allEvents.push({ targetId, event, payload });
          const directSocket = socketMap.get(targetId);
          if (directSocket) {
            directSocket.received.push({ event, payload });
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
        allEvents.push({ targetId: socketId, event, payload });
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
      disconnect(reconnectGraceMs = 200) {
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

    return socket;
  }

  /**
   * Helper: creates a Blitz room with `playerCount` ready players and starts the race.
   */
  async function createStartedBlitzRoom({
    playerCount,
    puzzleCount = 5,
    difficulty = "m",
    maxPlayers = Math.max(8, playerCount),
    countdownMs = defaultCountdownMs,
  }) {
    const clients = [];
    for (let i = 1; i <= playerCount; i++) {
      clients.push(connectClient(`s${i}`, `p${i}`, `Player${i}`));
    }

    const created = await clients[0].send("createRoom", {
      mode: "blitz",
      difficulty,
      puzzleCount,
      maxPlayers,
    });
    assert.equal(created.ok, true);
    const roomId = created.room.roomId;

    for (let i = 1; i < clients.length; i++) {
      const joined = await clients[i].send("joinRoom", { roomId });
      assert.equal(joined.ok, true);
    }

    for (const c of clients) {
      const readyRes = await c.send("playerReady", { ready: true });
      assert.equal(readyRes.ok, true);
    }

    const started = await clients[0].send("startGame", { roomId, countdownMs });
    assert.equal(started.ok, true);

    return {
      roomId,
      room: activeRooms.get(roomId),
      clients,
    };
  }

  /**
   * Helper: solves `count` consecutive puzzles for a connected Blitz client.
   */
  async function solvePuzzlesForClient(client, room, count) {
    const playerId = client.data.playerId;
    let lastRes = null;
    for (let i = 0; i < count; i++) {
      const idx = room.blitzState.players[playerId].currentPuzzleIndex;
      const puzzleId = room.blitzState.puzzles[idx].puzzleId;
      lastRes = await client.send("blitz:submit", {
        puzzleId,
        steps: VALID_STEPS,
      });
      assert.equal(lastRes.ok, true);
    }
    return lastRes;
  }

  function cleanup() {
    for (const room of activeRooms.values()) {
      room.destroy();
    }
    activeRooms.clear();
  }

  return {
    io,
    allEvents,
    activeRooms,
    socketToRoom,
    connectClient,
    createStartedBlitzRoom,
    solvePuzzlesForClient,
    cleanup,
  };
}

describe("Blitz configuration & pure ranking / engine logic", () => {
  it("validates puzzleCount (5, 10, 15) and maps generous failsafe timeouts", () => {
    assert.equal(DEFAULT_PUZZLE_COUNT, 10);
    assert.deepEqual(Array.from(ALLOWED_PUZZLE_COUNTS), [5, 10, 15]);
    assert.equal(sanitizePuzzleCount(5), 5);
    assert.equal(sanitizePuzzleCount(10), 10);
    assert.equal(sanitizePuzzleCount(15), 15);
    assert.equal(sanitizePuzzleCount(7), DEFAULT_PUZZLE_COUNT);
    assert.equal(sanitizePuzzleCount("invalid"), DEFAULT_PUZZLE_COUNT);

    assert.equal(getFailsafeTimeoutMs(5), FAILSAFE_TIMEOUT_BY_PUZZLE_COUNT[5]);
    assert.equal(getFailsafeTimeoutMs(10), FAILSAFE_TIMEOUT_BY_PUZZLE_COUNT[10]);
    assert.equal(getFailsafeTimeoutMs(15), FAILSAFE_TIMEOUT_BY_PUZZLE_COUNT[15]);
    assert.equal(getFailsafeTimeoutMs(5), 5 * 60 * 1000);
    assert.equal(getFailsafeTimeoutMs(10), 8 * 60 * 1000);
    assert.equal(getFailsafeTimeoutMs(15), 12 * 60 * 1000);
  });

  it("4. Sorts final standings: finishers by completionTimeMs asc, then DNFs by puzzlesSolved desc & lastSolvedAt asc", () => {
    let clock = 10000;
    const now = () => clock;
    const gen = createDeterministicPuzzleGenerator();

    const room = new Room("BLZ001", {
      mode: "blitz",
      difficulty: "h",
      puzzleCount: 5,
      maxPlayers: 10,
    });
    for (let i = 1; i <= 6; i++) {
      room.addPlayer(`s${i}`, `P${i}`, null, `p${i}`);
    }

    const init = initBlitzMatch(room, { puzzleGenerator: gen, now });
    assert.equal(init.ok, true);
    assert.equal(room.blitzState.roundStartedAt, 10000);
    assert.equal(room.blitzState.puzzles.length, 5);
    // Fixed difficulty: every generated puzzle matches the room's selected difficulty
    assert.equal(
      room.blitzState.puzzles.every((p) => p.difficulty === "h"),
      true,
    );

    const solve = (pid, advanceMs) => {
      clock += advanceMs;
      const idx = room.blitzState.players[pid].currentPuzzleIndex;
      const res = submitBlitzSolution(
        room,
        pid,
        { puzzleId: room.blitzState.puzzles[idx].puzzleId, steps: VALID_STEPS },
        { now },
      );
      assert.equal(res.ok, true);
      return res;
    };

    // p3 finishes fastest (completionTimeMs = 1500)
    for (let i = 0; i < 5; i++) solve("p3", 300);
    assert.equal(room.blitzState.players.p3.finished, true);
    assert.equal(room.blitzState.players.p3.completionTimeMs, 1500);

    // p1 finishes second (completionTimeMs = 4000)
    for (let i = 0; i < 5; i++) solve("p1", 500);
    assert.equal(room.blitzState.players.p1.finished, true);
    assert.equal(room.blitzState.players.p1.completionTimeMs, 4000);

    // p5 solves 3 puzzles (lastSolvedAt = 14300)
    solve("p5", 100);
    solve("p5", 100);
    solve("p5", 100);

    // p2 solves 4 puzzles (lastSolvedAt = 14700)
    for (let i = 0; i < 4; i++) solve("p2", 100);

    // p4 also solves 3 puzzles, but LATER than p5 (lastSolvedAt = 15000)
    solve("p4", 100);
    solve("p4", 100);
    solve("p4", 100);

    // p6 solves 0 puzzles (lastSolvedAt = null)

    // End round via cutoff/failsafe
    const gameOver = endBlitzRound(room, { reason: "cutoff", now });
    assert.ok(gameOver);
    assert.equal(room.status, "FINISHED");
    assert.equal(gameOver.winnerPlayerId, "p3");
    assert.deepEqual(gameOver.sessionScores, {
      p1: 0,
      p2: 0,
      p3: 1,
      p4: 0,
      p5: 0,
      p6: 0,
    });

    // Guard against double-firing endBlitzRound
    const secondEnd = endBlitzRound(room, { reason: "cutoff", now });
    assert.equal(secondEnd, null);
    assert.equal(room.sessionScores.p3, 1);

    const ids = gameOver.standings.map((s) => s.playerId);
    assert.deepEqual(ids, ["p3", "p1", "p2", "p5", "p4", "p6"]);

    // Verify podium (top 3) & DNF flags
    assert.deepEqual(
      gameOver.podium.map((p) => p.playerId),
      ["p3", "p1", "p2"],
    );
    assert.equal(gameOver.standings[0].finished, true);
    assert.equal(gameOver.standings[0].completionTimeMs, 1500);
    assert.equal(gameOver.standings[0].dnf, false);
    assert.equal(gameOver.standings[0].sessionWins, 1);

    assert.equal(gameOver.standings[1].finished, true);
    assert.equal(gameOver.standings[1].completionTimeMs, 4000);
    assert.equal(gameOver.standings[1].dnf, false);

    // DNFs all have dnf = true and completionTimeMs = null
    for (let i = 2; i < gameOver.standings.length; i++) {
      assert.equal(gameOver.standings[i].finished, false);
      assert.equal(gameOver.standings[i].dnf, true);
      assert.equal(gameOver.standings[i].completionTimeMs, null);
    }

    // Confirm standalone buildBlitzStandings matches
    assert.deepEqual(
      buildBlitzStandings(room).map((s) => s.playerId),
      ["p3", "p1", "p2", "p5", "p4", "p6"],
    );

    room.destroy();
  });

  it("5. Rejects duplicate, stale, future, invalid, and post-finish puzzleId submissions without affecting other players", () => {
    const gen = createDeterministicPuzzleGenerator();
    const room = new Room("BLZ002", { mode: "blitz", puzzleCount: 5 });
    room.addPlayer("s1", "Alice", null, "p1");
    room.addPlayer("s2", "Bob", null, "p2");

    initBlitzMatch(room, { puzzleGenerator: gen });
    const puzzles = room.blitzState.puzzles;

    // Both players start on the exact same shared puzzle 0
    assert.equal(room.blitzState.players.p1.currentPuzzleIndex, 0);
    assert.equal(room.blitzState.players.p2.currentPuzzleIndex, 0);

    // Invalid math steps rejected; neither player advances
    const badMath = submitBlitzSolution(room, "p1", {
      puzzleId: puzzles[0].puzzleId,
      steps: INVALID_STEPS,
    });
    assert.equal(badMath.ok, false);
    assert.equal(room.blitzState.players.p1.puzzlesSolved, 0);
    assert.equal(room.blitzState.players.p2.puzzlesSolved, 0);

    // Future puzzleId rejected
    const future = submitBlitzSolution(room, "p1", {
      puzzleId: puzzles[1].puzzleId,
      steps: VALID_STEPS,
    });
    assert.equal(future.ok, false);
    assert.match(future.error, /stale|invalid/i);

    // Valid submission advances ONLY p1; p2 stays at index 0
    const firstSolve = submitBlitzSolution(room, "p1", {
      puzzleId: puzzles[0].puzzleId,
      steps: VALID_STEPS,
    });
    assert.equal(firstSolve.ok, true);
    assert.equal(firstSolve.puzzlesSolved, 1);
    assert.equal(firstSolve.nextPuzzle.puzzleId, puzzles[1].puzzleId);
    assert.equal(room.blitzState.players.p1.currentPuzzleIndex, 1);
    assert.equal(room.blitzState.players.p2.currentPuzzleIndex, 0);

    // Duplicate/stale submission of puzzle 0 by p1 MUST be rejected
    const duplicate = submitBlitzSolution(room, "p1", {
      puzzleId: puzzles[0].puzzleId,
      steps: VALID_STEPS,
    });
    assert.equal(duplicate.ok, false);
    assert.match(duplicate.error, /stale|invalid/i);
    assert.equal(room.blitzState.players.p1.puzzlesSolved, 1);
    assert.equal(room.blitzState.players.p1.currentPuzzleIndex, 1);

    // Finish remaining 4 puzzles for p1
    for (let i = 1; i < 5; i++) {
      const res = submitBlitzSolution(room, "p1", {
        puzzleId: puzzles[i].puzzleId,
        steps: VALID_STEPS,
      });
      assert.equal(res.ok, true);
    }
    assert.equal(room.blitzState.players.p1.finished, true);

    // Submitting after finishing MUST be rejected
    const postFinish = submitBlitzSolution(room, "p1", {
      puzzleId: puzzles[4].puzzleId,
      steps: VALID_STEPS,
    });
    assert.equal(postFinish.ok, false);
    assert.match(postFinish.error, /already finished/i);

    // p2 solves all 5 -> round ends
    for (let i = 0; i < 5; i++) {
      const res = submitBlitzSolution(room, "p2", {
        puzzleId: puzzles[i].puzzleId,
        steps: VALID_STEPS,
      });
      assert.equal(res.ok, true);
    }
    assert.equal(room.status, "FINISHED");

    // Any submission after FINISHED is rejected
    const afterEnd = submitBlitzSolution(room, "p2", {
      puzzleId: puzzles[4].puzzleId,
      steps: VALID_STEPS,
    });
    assert.equal(afterEnd.ok, false);
    assert.match(afterEnd.error, /not active/i);

    room.destroy();
  });
});

describe("Blitz silent cutoff, lobby sizes, disconnect handling, and Socket.IO flows", () => {
  it("1. > 8 players (9 players): 5th finisher starts 30s silent cutoff; remaining unfinished players marked DNF on expiry", async () => {
    let clock = 50000;
    const now = () => {
      clock += 100;
      return clock;
    };
    const harness = createBlitzHarness({
      silentCutoffMs: 70,
      failsafeTimeoutMs: 5000,
      now,
    });

    try {
      const { room, clients } = await harness.createStartedBlitzRoom({
        playerCount: 9,
        puzzleCount: 5,
        difficulty: "m",
      });

      assert.equal(room.status, "ACTIVE");
      assert.equal(room.blitzState.startingPlayerCount, 9);
      assert.equal(room.blitzState.halfwayThreshold, 5);

      // Every player received the exact same starting puzzle (shared queue)
      const firstPuzzleIds = clients.map(
        (c) =>
          c.received.find((e) => e.event === "blitz:matchStarted").payload
            .puzzle.puzzleId,
      );
      assert.equal(new Set(firstPuzzleIds).size, 1);

      // 1st through 4th finishers do NOT start the silent cutoff timer
      for (let i = 0; i < 4; i++) {
        await harness.solvePuzzlesForClient(clients[i], room, 5);
        assert.equal(room.blitzState.finishedCount, i + 1);
        assert.equal(room.blitzState.cutoffTriggered, false);
        assert.equal(room.blitzState.cutoffTimerId, null);
      }

      // 6th and 7th make partial progress (3 puzzles and 1 puzzle)
      await harness.solvePuzzlesForClient(clients[5], room, 3);
      await harness.solvePuzzlesForClient(clients[6], room, 1);

      // 5th finisher reaches Math.ceil(9 / 2) = 5 -> starts silent cutoff timer!
      const fifthFinish = await harness.solvePuzzlesForClient(
        clients[4],
        room,
        5,
      );
      assert.equal(fifthFinish.finished, true);
      assert.equal(fifthFinish.gameOver, false);
      assert.equal(room.blitzState.finishedCount, 5);
      assert.equal(room.blitzState.cutoffTriggered, true);
      assert.ok(room.blitzState.cutoffTimerId !== null);

      // Verify cutoff is STRICTLY SILENT (no cutoff event or timer property leaked to clients)
      const allSerialized = JSON.stringify(harness.allEvents);
      assert.equal(allSerialized.includes("cutoff"), false);
      assert.equal(allSerialized.includes("halfwayThreshold"), false);

      // Wait for silent cutoff timer to expire
      await sleep(100);

      assert.equal(room.status, "FINISHED");
      assert.equal(room.blitzState.cutoffTimerId, null);
      assert.equal(room.blitzState.failsafeTimerId, null);

      const gameOverEvents = clients[0].received.filter(
        (e) => e.event === "blitz:gameOver",
      );
      assert.equal(gameOverEvents.length, 1);
      const go = gameOverEvents[0].payload;
      assert.equal(go.reason, "cutoff");
      assert.equal(go.winnerPlayerId, "p1");
      assert.equal(go.sessionScores.p1, 1);

      // First 5 are finishers sorted by completionTimeMs asc; remaining 4 are DNF sorted by puzzlesSolved desc
      const finishers = go.standings.slice(0, 5);
      const dnfs = go.standings.slice(5);
      assert.equal(finishers.every((s) => s.finished && !s.dnf), true);
      assert.equal(
        dnfs.every((s) => !s.finished && s.dnf && s.completionTimeMs === null),
        true,
      );
      assert.deepEqual(
        dnfs.map((s) => s.playerId),
        ["p6", "p7", "p8", "p9"],
      );
      assert.equal(dnfs[0].puzzlesSolved, 3);
      assert.equal(dnfs[1].puzzlesSolved, 1);
      assert.equal(dnfs[2].puzzlesSolved, 0);
      assert.equal(dnfs[3].puzzlesSolved, 0);
    } finally {
      harness.cleanup();
    }
  });

  it("2. <= 8 players (8 players): 4th finisher does NOT trigger 30s cutoff; round ends only when all 8 finish", async () => {
    const harness = createBlitzHarness({
      silentCutoffMs: 50,
      failsafeTimeoutMs: 5000,
    });

    try {
      const { room, clients } = await harness.createStartedBlitzRoom({
        playerCount: 8,
        puzzleCount: 5,
      });

      assert.equal(room.blitzState.startingPlayerCount, 8);
      assert.equal(room.blitzState.halfwayThreshold, null);

      // First 4 players finish -> NO cutoff triggered
      for (let i = 0; i < 4; i++) {
        await harness.solvePuzzlesForClient(clients[i], room, 5);
      }
      assert.equal(room.blitzState.finishedCount, 4);
      assert.equal(room.blitzState.cutoffTriggered, false);
      assert.equal(room.blitzState.cutoffTimerId, null);

      // Wait longer than silentCutoffMs: round MUST still be ACTIVE!
      await sleep(80);
      assert.equal(room.status, "ACTIVE");
      assert.equal(
        clients[0].received.some((e) => e.event === "blitz:gameOver"),
        false,
      );

      // Players 5, 6, 7 finish -> still ACTIVE until 8th finishes
      for (let i = 4; i < 7; i++) {
        await harness.solvePuzzlesForClient(clients[i], room, 5);
        assert.equal(room.status, "ACTIVE");
        assert.equal(room.blitzState.cutoffTriggered, false);
      }

      // 8th player finishes -> round ends immediately with 0 DNFs
      const eighth = await harness.solvePuzzlesForClient(clients[7], room, 5);
      assert.equal(eighth.gameOver, true);
      assert.equal(room.status, "FINISHED");
      assert.equal(room.blitzState.failsafeTimerId, null);

      const go = clients[0].received.find(
        (e) => e.event === "blitz:gameOver",
      ).payload;
      assert.equal(go.reason, "all_finished");
      assert.equal(go.standings.length, 8);
      assert.equal(go.standings.every((s) => s.finished && !s.dnf), true);
    } finally {
      harness.cleanup();
    }
  });

  it("3. All players finish BEFORE the 30s silent cutoff expires: timer is cleared cleanly and no DNFs are assigned", async () => {
    const harness = createBlitzHarness({
      silentCutoffMs: 120,
      failsafeTimeoutMs: 5000,
    });

    try {
      const { room, clients } = await harness.createStartedBlitzRoom({
        playerCount: 9,
        puzzleCount: 5,
      });

      // 5 players finish -> starts silent cutoff timer
      for (let i = 0; i < 5; i++) {
        await harness.solvePuzzlesForClient(clients[i], room, 5);
      }
      assert.equal(room.blitzState.cutoffTriggered, true);
      assert.ok(room.blitzState.cutoffTimerId !== null);

      // Remaining 4 players finish BEFORE silentCutoffMs elapses
      for (let i = 5; i < 9; i++) {
        await harness.solvePuzzlesForClient(clients[i], room, 5);
      }

      assert.equal(room.status, "FINISHED");
      assert.equal(room.blitzState.cutoffTimerId, null);
      assert.equal(room.blitzState.failsafeTimerId, null);

      // Wait past silentCutoffMs to confirm timer was cleared and does NOT double-fire
      await sleep(160);

      const gameOverEvents = clients[0].received.filter(
        (e) => e.event === "blitz:gameOver",
      );
      assert.equal(gameOverEvents.length, 1);

      const go = gameOverEvents[0].payload;
      assert.equal(go.reason, "all_finished");
      assert.equal(go.standings.length, 9);
      assert.equal(go.standings.every((s) => s.finished && !s.dnf), true);
      assert.equal(go.sessionScores[go.winnerPlayerId], 1);
    } finally {
      harness.cleanup();
    }
  });

  it("handles mid-round disconnect (marks DNF, re-checks completion) and preserves finished player results on disconnect", async () => {
    const harness = createBlitzHarness({ failsafeTimeoutMs: 5000 });

    try {
      const { room, clients } = await harness.createStartedBlitzRoom({
        playerCount: 3,
        puzzleCount: 5,
      });

      // p1 finishes all 5 puzzles
      await harness.solvePuzzlesForClient(clients[0], room, 5);
      assert.equal(room.blitzState.players.p1.finished, true);
      const p1Time = room.blitzState.players.p1.completionTimeMs;

      // p1 disconnects AFTER finishing -> keeps finished = true and completionTimeMs!
      clients[0].disconnect(500);
      assert.equal(room.blitzState.players.p1.finished, true);
      assert.equal(room.blitzState.players.p1.dnf, false);
      assert.equal(room.blitzState.players.p1.completionTimeMs, p1Time);
      assert.equal(room.status, "ACTIVE");

      // p2 solves 2 puzzles, then disconnects -> immediately marked dnf = true, round still ACTIVE for p3
      await harness.solvePuzzlesForClient(clients[1], room, 2);
      clients[1].disconnect(500);
      assert.equal(room.blitzState.players.p2.dnf, true);
      assert.equal(room.blitzState.players.p2.completionTimeMs, null);
      assert.equal(room.status, "ACTIVE");

      // p3 disconnects before finishing -> marked dnf = true -> all remaining connected players finished -> round ends!
      clients[2].disconnect(500);
      assert.equal(room.blitzState.players.p3.dnf, true);
      assert.equal(room.status, "FINISHED");
      assert.equal(room.winnerPlayerId, "p1");
      assert.equal(room.sessionScores.p1, 1);
    } finally {
      harness.cleanup();
    }
  });

  it("triggers hard failsafe timeout for AFK small lobbies and awards no win when nobody finishes", async () => {
    const harness = createBlitzHarness({ failsafeTimeoutMs: 60 });

    try {
      const { room, clients } = await harness.createStartedBlitzRoom({
        playerCount: 2,
        puzzleCount: 5,
      });

      // Only p1 solves 2 puzzles, then both go AFK
      await harness.solvePuzzlesForClient(clients[0], room, 2);

      await sleep(90);

      assert.equal(room.status, "FINISHED");
      const go = clients[0].received.find(
        (e) => e.event === "blitz:gameOver",
      ).payload;
      assert.equal(go.reason, "failsafe");
      assert.equal(go.winnerPlayerId, null);
      assert.deepEqual(go.sessionScores, { p1: 0, p2: 0 });
      assert.deepEqual(
        go.standings.map((s) => s.playerId),
        ["p1", "p2"],
      );
      assert.equal(go.standings.every((s) => s.dnf && !s.finished), true);
    } finally {
      harness.cleanup();
    }
  });

  it("supports 1v1 Quick Match Blitz, rematch (Play Again) preserving sessionWins, countdown lock, and observer state", async () => {
    const harness = createBlitzHarness({
      defaultCountdownMs: 40,
      failsafeTimeoutMs: 5000,
    });

    try {
      const s1 = harness.connectClient("s1", "p1", "Alice");
      const s2 = harness.connectClient("s2", "p2", "Bob");
      const obs = harness.connectClient("s3", "p3", "Observer");

      const q1 = await s1.send("quickMatch", { mode: "blitz" });
      assert.equal(q1.status, "waiting");

      const q2 = await s2.send("quickMatch", { mode: "blitz" });
      assert.equal(q2.status, "matched");
      const roomId = q2.roomId;
      const room = harness.activeRooms.get(roomId);
      assert.equal(room.mode, "blitz");
      assert.equal(room.status, "COUNTDOWN");

      // Submissions blocked during COUNTDOWN
      const earlySubmit = await s1.send("blitz:submit", {
        puzzleId: room.blitzState.puzzles[0].puzzleId,
        steps: VALID_STEPS,
      });
      assert.equal(earlySubmit.ok, false);

      // Wait for countdown unlock
      await sleep(60);
      assert.equal(room.status, "ACTIVE");
      assert.ok(room.blitzState.roundStartedAt > 0);
      assert.ok(s1.received.some((e) => e.event === "blitz:unlocked"));

      // Observer joins mid-round and receives blitz:state with puzzle = null
      const obsJoin = await obs.send("joinRoom", { roomId });
      assert.equal(obsJoin.ok, true);
      assert.equal(obsJoin.blitzState.isObserver, true);
      assert.equal(obsJoin.blitzState.puzzle, null);
      assert.equal(obsJoin.blitzState.players.length, 2);

      // Override puzzleCount for fast completion: both finish all 10 puzzles
      await harness.solvePuzzlesForClient(s1, room, 10);
      await harness.solvePuzzlesForClient(s2, room, 10);
      assert.equal(room.status, "FINISHED");
      assert.equal(room.sessionScores.p1, 1);

      // Play Again via generic `rematch` event starts a fresh Blitz match and preserves sessionScores
      const r1 = await s1.send("rematch", { countdownMs: 0 });
      assert.equal(r1.ok, true);
      assert.equal(r1.started, false);

      const r2 = await s2.send("rematch", { countdownMs: 0 });
      assert.equal(r2.ok, true);
      assert.equal(r2.started, true);
      assert.equal(room.status, "ACTIVE");
      assert.equal(room.blitzState.players.p1.puzzlesSolved, 0);
      assert.equal(room.blitzState.players.p2.puzzlesSolved, 0);
      assert.deepEqual(room.getSessionScoresSnapshot(), { p1: 1, p2: 0 });
    } finally {
      harness.cleanup();
    }
  });
});

describe("Blitz per-player 60s stall cutoff (<= 8 players only)", () => {
  it("does NOT arm stall timers for > 8 players (keeps 30s post-finish cutoff only)", async () => {
    const harness = createBlitzHarness({
      silentCutoffMs: 120,
      stallCutoffMs: 50,
      failsafeTimeoutMs: 5000,
    });

    try {
      const { room } = await harness.createStartedBlitzRoom({
        playerCount: 9,
        puzzleCount: 5,
      });

      assert.equal(room.blitzState.stallTimers.size, 0);

      // Waiting past stallCutoffMs MUST NOT mark anyone DNF in a 9-player lobby
      await sleep(80);
      assert.equal(room.status, "ACTIVE");
      assert.equal(
        Object.values(room.blitzState.players).every((p) => !p.dnf),
        true,
      );
    } finally {
      harness.cleanup();
    }
  });

  it("arms stall timers only when round unlocks to ACTIVE (not during COUNTDOWN), resets on valid solves, and ends round when all players are finished || dnf", async () => {
    const harness = createBlitzHarness({
      defaultCountdownMs: 60,
      stallCutoffMs: 90,
      failsafeTimeoutMs: 5000,
    });

    try {
      const { room, clients } = await harness.createStartedBlitzRoom({
        playerCount: 3,
        puzzleCount: 5,
      });
      const [p1, p2, p3] = clients;

      // During COUNTDOWN: zero stall timers armed
      assert.equal(room.status, "COUNTDOWN");
      assert.equal(room.blitzState.stallTimers.size, 0);

      // Wait for countdown unlock -> ACTIVE
      await sleep(75);
      assert.equal(room.status, "ACTIVE");
      assert.equal(room.blitzState.stallTimers.size, 3);

      // p1 solves 1 puzzle at +45ms (resets p1's 90ms timer) and p2 solves 1 puzzle; p3 stalls!
      await sleep(45);
      await harness.solvePuzzlesForClient(p1, room, 1);
      await harness.solvePuzzlesForClient(p2, room, 1);

      // At +65ms after those solves (~110ms after unlock): p3's stall timer MUST have fired,
      // while p1 and p2 are still alive because their timers reset!
      await sleep(65);
      assert.equal(room.status, "ACTIVE");
      assert.equal(room.blitzState.players.p3.dnf, true);
      assert.equal(room.blitzState.players.p3.finished, false);
      assert.equal(room.blitzState.players.p3.completionTimeMs, null);
      assert.equal(room.blitzState.stallTimers.has("p3"), false);

      // Verify blitz:progress was emitted with dnf: true for p3
      const p3StallProgress = p1.received.find(
        (e) =>
          e.event === "blitz:progress" &&
          e.payload.playerId === "p3" &&
          e.payload.dnf === true,
      );
      assert.ok(p3StallProgress);
      assert.equal(p3StallProgress.payload.finished, false);
      assert.equal(p3StallProgress.payload.completionTimeMs, null);

      // p1 finishes all remaining 4 puzzles -> p1's stall timer is cleared; p2 still has a timer
      await harness.solvePuzzlesForClient(p1, room, 4);
      assert.equal(room.blitzState.players.p1.finished, true);
      assert.equal(room.blitzState.stallTimers.has("p1"), false);
      assert.equal(room.blitzState.stallTimers.has("p2"), true);
      assert.equal(room.status, "ACTIVE");

      // Now p2 stalls out -> all active players are now finished || dnf -> emits blitz:gameOver!
      await sleep(110);
      assert.equal(room.status, "FINISHED");
      assert.equal(room.blitzState.stallTimers.size, 0);
      assert.equal(room.blitzState.players.p2.dnf, true);

      const gameOver = p1.received.find((e) => e.event === "blitz:gameOver");
      assert.ok(gameOver);
      assert.equal(gameOver.payload.reason, "stall_cutoff");
      assert.equal(gameOver.payload.winnerPlayerId, "p1");
      assert.deepEqual(
        gameOver.payload.standings.map((s) => ({
          id: s.playerId,
          finished: s.finished,
          dnf: s.dnf,
        })),
        [
          { id: "p1", finished: true, dnf: false },
          { id: "p2", finished: false, dnf: true },
          { id: "p3", finished: false, dnf: true },
        ],
      );
    } finally {
      harness.cleanup();
    }
  });

  it("cleans up stall timers on disconnect, blitz:gameOver, switchMode, room close, and rematch with no stale firing", async () => {
    const harness = createBlitzHarness({
      stallCutoffMs: 80,
      failsafeTimeoutMs: 5000,
    });

    try {
      const { roomId, room, clients } = await harness.createStartedBlitzRoom({
        playerCount: 3,
        puzzleCount: 5,
      });
      const [p1, p2, p3] = clients;
      assert.equal(room.blitzState.stallTimers.size, 3);

      // p3 disconnects -> p3's stall timer cleared immediately (20ms grace expires before room-close check)
      p3.disconnect(20);
      assert.equal(room.blitzState.stallTimers.has("p3"), false);
      assert.equal(room.blitzState.stallTimers.size, 2);

      // p1 & p2 both finish quickly -> blitz:gameOver clears all stall timers
      await harness.solvePuzzlesForClient(p1, room, 5);
      await harness.solvePuzzlesForClient(p2, room, 5);
      assert.equal(room.status, "FINISHED");
      assert.equal(room.blitzState.stallTimers.size, 0);

      // Start next round immediately via host (3 active players -> host controls next round; non-host rematch rejected)
      const nonHostRematch = await p2.send("blitz:rematch", {});
      assert.equal(nonHostRematch.ok, false);
      assert.equal(
        nonHostRematch.error,
        "Host controls starting the next round.",
      );
      const rematchRes = await p1.send("blitz:rematch", {});
      assert.equal(rematchRes.ok, true);
      assert.equal(rematchRes.started, true);
      assert.equal(room.status, "ACTIVE");
      assert.equal(room.blitzState.stallTimers.size, 2);

      // Keep both players alive past round-1's original expiry window by solving once
      await sleep(50);
      await harness.solvePuzzlesForClient(p1, room, 1);
      await harness.solvePuzzlesForClient(p2, room, 1);
      assert.equal(room.blitzState.players.p1.dnf, false);
      assert.equal(room.blitzState.players.p2.dnf, false);

      // Finish round 2, then host calls switchMode -> blitzState cleared, 0 stall timers
      await harness.solvePuzzlesForClient(p1, room, 4);
      await harness.solvePuzzlesForClient(p2, room, 4);
      assert.equal(room.status, "FINISHED");

      const backToLobby = await p1.send("switchMode", { roomId });
      assert.equal(backToLobby.ok, true);
      assert.equal(room.blitzState, null);

      // Start a 3rd match and have everyone leave (room close) -> timers cleared cleanly
      await p1.send("playerReady", { ready: true });
      await p2.send("playerReady", { ready: true });
      await p1.send("startGame", { roomId });
      const closingBlitzState = room.blitzState;
      assert.equal(closingBlitzState.stallTimers.size, 2);

      await p1.send("leaveRoom", {});
      await p2.send("leaveRoom", {});
      assert.equal(closingBlitzState.stallTimers.size, 0);
      assert.equal(harness.activeRooms.has(roomId), false);
    } finally {
      harness.cleanup();
    }
  });
});
