const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");

const Room = require("../models/Room");
const { buildNumTiles } = require("../services/puzzleService");
const { normalizeDifficulty } = require("../services/solutionValidator");
const {
  ROUND_DURATION_MS,
  INITIAL_BATCH_SIZE,
  PREFETCH_BATCH_SIZE,
  PREFETCH_THRESHOLD,
  initTimeTrialMatch,
  submitTimeTrialSolution,
  endTimeTrialRound,
} = require("../services/timeTrialEngine");
const registerRoomHandlers = require("../controllers/sockets/roomHandler");
const registerMatchmakingHandlers = require("../controllers/sockets/matchmakingHandler");
const registerPressureHandlers = require("../controllers/sockets/pressureHandler");
const registerTimeTrialHandlers = require("../controllers/sockets/timeTrialHandler");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Deterministic stub puzzle generator for fast, predictable Time Trial tests:
 * tiles ["2", "3", "4", "5", "6", "7"] with target = 5 (solvable via tile 0 + tile 1 = 5).
 */
function createDeterministicPuzzleGenerator() {
  let seq = 0;
  return (difficulty = "m") => {
    seq += 1;
    const tiles = ["2", "3", "4", "5", "6", "7"];
    return {
      puzzleId: `tt-${seq}-${crypto.randomUUID().slice(0, 6)}`,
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
 * Lightweight in-memory Socket.IO harness wiring room, matchmaking, pressure, and Time Trial handlers.
 */
function createTimeTrialHarness({
  defaultCountdownMs = 0,
  timeTrialDurationMs = 120,
  puzzleGenerator = createDeterministicPuzzleGenerator(),
  puzzleBatchFetcher = undefined,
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
      timeTrialDurationMs,
      puzzleGenerator,
      puzzleBatchFetcher,
      now,
    });
    registerPressureHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
      defaultCountdownMs,
      timeTrialDurationMs,
      puzzleGenerator,
      puzzleBatchFetcher,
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
      puzzleBatchFetcher,
      now,
    });

    return socket;
  }

  async function createStartedTimeTrialRoom({
    playerCount = 2,
    difficulty = "m",
    countdownMs = defaultCountdownMs,
  } = {}) {
    const clients = [];
    for (let i = 1; i <= playerCount; i++) {
      clients.push(connectClient(`s${i}`, `p${i}`, `Player${i}`));
    }

    const created = await clients[0].send("createRoom", {
      mode: "time-trial",
      difficulty,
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

    return { roomId, room: activeRooms.get(roomId), clients };
  }

  async function solveForClient(client, room, count) {
    const playerId = client.data.playerId;
    let lastRes = null;
    for (let i = 0; i < count; i++) {
      const idx = room.timeTrialState.players[playerId].currentPuzzleIndex;
      const puzzleId = room.timeTrialState.puzzles[idx].puzzleId;
      lastRes = await client.send("timeTrial:submit", {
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
    allEvents,
    activeRooms,
    connectClient,
    createStartedTimeTrialRoom,
    solveForClient,
    cleanup,
  };
}

describe("Time Trial engine: shared queue, prefetching, concurrency lock, buffer safety, and expiration", () => {
  it("1. Generates initial 5 puzzles and prefetches +5 at puzzle #4 (index === 3) and puzzle #9 (index === 8)", async () => {
    assert.equal(ROUND_DURATION_MS, 60000);
    assert.equal(INITIAL_BATCH_SIZE, 5);
    assert.equal(PREFETCH_BATCH_SIZE, 5);
    assert.equal(PREFETCH_THRESHOLD, 2);

    let clock = 10000;
    const now = () => clock;
    const gen = createDeterministicPuzzleGenerator();

    const room = new Room("TT0001", { mode: "time-trial", difficulty: "h" });
    room.addPlayer("s1", "Alice", null, "p1");
    room.addPlayer("s2", "Bob", null, "p2");

    const init = initTimeTrialMatch(room, { puzzleGenerator: gen, now });
    assert.equal(init.ok, true);
    assert.equal(room.status, "ACTIVE");
    assert.equal(room.timeTrialState.roundStartedAt, 10000);
    assert.equal(room.timeTrialState.endsAt, 70000);
    assert.equal(room.timeTrialState.puzzles.length, 5);
    assert.equal(
      room.timeTrialState.puzzles.every((p) => p.difficulty === "h"),
      true,
    );

    const solveOne = async (pid) => {
      clock += 500;
      const idx = room.timeTrialState.players[pid].currentPuzzleIndex;
      const puzzle = room.timeTrialState.puzzles[idx];
      return submitTimeTrialSolution(
        room,
        pid,
        { puzzleId: puzzle.puzzleId, steps: VALID_STEPS },
        { puzzleGenerator: gen, now },
      );
    };

    // Invalid move rejected; neither player advances
    const invalid = await submitTimeTrialSolution(
      room,
      "p1",
      {
        puzzleId: room.timeTrialState.puzzles[0].puzzleId,
        steps: INVALID_STEPS,
      },
      { puzzleGenerator: gen, now },
    );
    assert.equal(invalid.ok, false);
    assert.equal(room.timeTrialState.players.p1.score, 0);
    assert.equal(room.timeTrialState.players.p2.score, 0);

    // Solve puzzle 0 (index -> 1) and puzzle 1 (index -> 2): still 5 puzzles, no prefetch yet
    const s0 = await solveOne("p1");
    assert.equal(s0.ok, true);
    assert.equal(room.timeTrialState.players.p1.currentPuzzleIndex, 1);
    assert.equal(room.timeTrialState.players.p2.currentPuzzleIndex, 0); // p2 untouched
    assert.equal(room.timeTrialState.puzzles.length, 5);

    // Duplicate/stale puzzleId rejected
    const stale = await submitTimeTrialSolution(
      room,
      "p1",
      {
        puzzleId: room.timeTrialState.puzzles[0].puzzleId,
        steps: VALID_STEPS,
      },
      { puzzleGenerator: gen, now },
    );
    assert.equal(stale.ok, false);
    assert.match(stale.error, /stale|invalid/i);

    const s1 = await solveOne("p1");
    assert.equal(s1.ok, true);
    assert.equal(room.timeTrialState.players.p1.currentPuzzleIndex, 2);
    assert.equal(room.timeTrialState.puzzles.length, 5);

    // Solve puzzle 2 -> reaches puzzle #4 (index === 3, remaining 5 - 3 = 2 <= 2) -> triggers +5 prefetch!
    const s2 = await solveOne("p1");
    assert.equal(s2.ok, true);
    assert.equal(s2.prefetchTriggered, true);
    assert.equal(room.timeTrialState.players.p1.currentPuzzleIndex, 3);
    assert.equal(room.timeTrialState.puzzles.length, 10);
    assert.equal(s2.nextPuzzle.puzzleId, room.timeTrialState.puzzles[3].puzzleId);

    // Solve puzzles 3, 4, 5, 6 (index -> 4, 5, 6, 7): still 10 puzzles
    for (let i = 0; i < 4; i++) {
      const res = await solveOne("p1");
      assert.equal(res.ok, true);
      assert.equal(room.timeTrialState.puzzles.length, 10);
    }
    assert.equal(room.timeTrialState.players.p1.currentPuzzleIndex, 7);

    // Solve puzzle 7 -> reaches puzzle #9 (index === 8, remaining 10 - 8 = 2 <= 2) -> triggers +5 prefetch!
    const s7 = await solveOne("p1");
    assert.equal(s7.ok, true);
    assert.equal(s7.prefetchTriggered, true);
    assert.equal(room.timeTrialState.players.p1.currentPuzzleIndex, 8);
    assert.equal(room.timeTrialState.puzzles.length, 15);
    assert.equal(s7.nextPuzzle.puzzleId, room.timeTrialState.puzzles[8].puzzleId);

    // p2 solves the exact same shared sequence starting from index 0
    const p2First = await solveOne("p2");
    assert.equal(p2First.ok, true);
    assert.equal(
      p2First.nextPuzzle.puzzleId,
      room.timeTrialState.puzzles[1].puzzleId,
    );

    room.destroy();
  });

  it("2. Concurrency lock & buffer safety: simultaneous puzzle #4 crossings append only 5 puzzles (total 10), and fast player awaits in-flight fetch", async () => {
    let clock = 20000;
    const now = () => clock;
    const gen = createDeterministicPuzzleGenerator();

    const room = new Room("TT0002", { mode: "time-trial", difficulty: "m" });
    room.addPlayer("s1", "Alice", null, "p1");
    room.addPlayer("s2", "Bob", null, "p2");

    initTimeTrialMatch(room, { puzzleGenerator: gen, now });
    assert.equal(room.timeTrialState.puzzles.length, 5);

    // Advance both p1 and p2 to index 2 (about to hit index 3 simultaneously)
    for (let idx = 0; idx < 2; idx++) {
      const puzzleId = room.timeTrialState.puzzles[idx].puzzleId;
      await submitTimeTrialSolution(
        room,
        "p1",
        { puzzleId, steps: VALID_STEPS },
        { puzzleGenerator: gen, now },
      );
      await submitTimeTrialSolution(
        room,
        "p2",
        { puzzleId, steps: VALID_STEPS },
        { puzzleGenerator: gen, now },
      );
    }
    assert.equal(room.timeTrialState.puzzles.length, 5);

    // Controlled async batch fetcher so we can verify concurrency lock AND buffer safety deterministically
    let fetchCallCount = 0;
    let releaseFetch = null;
    const puzzleBatchFetcher = (count, difficulty) => {
      fetchCallCount += 1;
      return new Promise((resolve) => {
        releaseFetch = () => {
          const batch = [];
          for (let i = 0; i < count; i++) {
            batch.push(gen(difficulty));
          }
          resolve(batch);
        };
      });
    };

    // Both p1 and p2 submit puzzle #3 (index 2 -> index 3) simultaneously!
    const puzzle2Id = room.timeTrialState.puzzles[2].puzzleId;
    const [p1Res, p2Res] = await Promise.all([
      submitTimeTrialSolution(
        room,
        "p1",
        { puzzleId: puzzle2Id, steps: VALID_STEPS },
        { puzzleGenerator: gen, puzzleBatchFetcher, now },
      ),
      submitTimeTrialSolution(
        room,
        "p2",
        { puzzleId: puzzle2Id, steps: VALID_STEPS },
        { puzzleGenerator: gen, puzzleBatchFetcher, now },
      ),
    ]);

    assert.equal(p1Res.ok, true);
    assert.equal(p2Res.ok, true);
    // Concurrency guard: fetcher called strictly ONCE while lock is active!
    assert.equal(fetchCallCount, 1);
    assert.equal(room.timeTrialState.isFetchingPuzzles, true);
    assert.equal(room.timeTrialState.puzzles.length, 5);

    // Buffer safety: p1 blazes through index 3 and index 4 while the async fetch is STILL in flight!
    const p1Idx3 = await submitTimeTrialSolution(
      room,
      "p1",
      {
        puzzleId: room.timeTrialState.puzzles[3].puzzleId,
        steps: VALID_STEPS,
      },
      { puzzleGenerator: gen, puzzleBatchFetcher, now },
    );
    assert.equal(p1Idx3.ok, true);
    assert.equal(fetchCallCount, 1); // Still only 1 fetch in flight

    // Now p1 solves index 4 -> advances to index 5 (past current length 5) -> MUST await in-flight Promise!
    let p1Idx4Resolved = false;
    const p1Idx4Promise = submitTimeTrialSolution(
      room,
      "p1",
      {
        puzzleId: room.timeTrialState.puzzles[4].puzzleId,
        steps: VALID_STEPS,
      },
      { puzzleGenerator: gen, puzzleBatchFetcher, now },
    ).then((res) => {
      p1Idx4Resolved = true;
      return res;
    });

    // Yield microtasks: p1 MUST still be awaiting the in-flight fetch (not errored or dropped)
    await sleep(15);
    assert.equal(p1Idx4Resolved, false);
    assert.equal(fetchCallCount, 1);

    // Resolve the single in-flight fetch -> appends 5 puzzles (total 10, NOT 15) and delivers puzzle #6!
    releaseFetch();
    const p1Idx4 = await p1Idx4Promise;
    assert.equal(p1Idx4.ok, true);
    assert.equal(fetchCallCount, 1);
    assert.equal(room.timeTrialState.puzzles.length, 10);
    assert.equal(room.timeTrialState.isFetchingPuzzles, false);
    assert.equal(
      p1Idx4.nextPuzzle.puzzleId,
      room.timeTrialState.puzzles[5].puzzleId,
    );

    room.destroy();
  });

  it("3. 60-second expiration rejects late submissions after endsAt and resolves both clear winner and exact-score tie", async () => {
    let clock = 100000;
    const now = () => clock;
    const gen = createDeterministicPuzzleGenerator();

    // Part A: Clear winner + late submission rejection after endsAt
    const room = new Room("TT0003", { mode: "time-trial", difficulty: "m" });
    room.addPlayer("s1", "Alice", null, "p1");
    room.addPlayer("s2", "Bob", null, "p2");

    initTimeTrialMatch(room, { puzzleGenerator: gen, now });
    assert.equal(room.timeTrialState.endsAt, 160000);

    // p1 solves 2 puzzles, p2 solves 1 puzzle before endsAt
    clock = 110000;
    await submitTimeTrialSolution(
      room,
      "p1",
      { puzzleId: room.timeTrialState.puzzles[0].puzzleId, steps: VALID_STEPS },
      { puzzleGenerator: gen, now },
    );
    clock = 120000;
    await submitTimeTrialSolution(
      room,
      "p1",
      { puzzleId: room.timeTrialState.puzzles[1].puzzleId, steps: VALID_STEPS },
      { puzzleGenerator: gen, now },
    );
    clock = 130000;
    await submitTimeTrialSolution(
      room,
      "p2",
      { puzzleId: room.timeTrialState.puzzles[0].puzzleId, steps: VALID_STEPS },
      { puzzleGenerator: gen, now },
    );

    // Simulate network latency: packet arrives 1ms AFTER endsAt (before timer callback fires)
    clock = 160001;
    const lateSubmit = await submitTimeTrialSolution(
      room,
      "p2",
      { puzzleId: room.timeTrialState.puzzles[1].puzzleId, steps: VALID_STEPS },
      { puzzleGenerator: gen, now },
    );
    assert.equal(lateSubmit.ok, false);
    assert.match(lateSubmit.error, /expired/i);
    assert.equal(room.timeTrialState.players.p2.score, 1);

    // End round -> clear winner p1 (2 vs 1), session headToHead updated to { p1: 1, p2: 0 }
    const winPayload = endTimeTrialRound(room, { reason: "timeout", now });
    assert.ok(winPayload);
    assert.equal(room.status, "FINISHED");
    assert.equal(winPayload.isTie, false);
    assert.equal(winPayload.winnerPlayerId, "p1");
    assert.equal(winPayload.winnerUsername, "Alice");
    assert.deepEqual(winPayload.scores, { p1: 2, p2: 1 });
    assert.deepEqual(winPayload.headToHead, { p1: 1, p2: 0 });
    assert.deepEqual(winPayload.sessionScores, { p1: 1, p2: 0 });

    // Guard against double-firing endTimeTrialRound
    assert.equal(endTimeTrialRound(room, { reason: "timeout", now }), null);
    assert.deepEqual(room.getSessionScoresSnapshot(), { p1: 1, p2: 0 });

    // Part B: Exact-score tie in rematch -> isTie = true, NO session win awarded, tie-break display order by lastSolvedAt asc
    clock = 200000;
    initTimeTrialMatch(room, { puzzleGenerator: gen, now });

    // p2 solves 2 puzzles EARLIER than p1 solves 2 puzzles
    clock = 205000;
    await submitTimeTrialSolution(
      room,
      "p2",
      { puzzleId: room.timeTrialState.puzzles[0].puzzleId, steps: VALID_STEPS },
      { puzzleGenerator: gen, now },
    );
    clock = 210000;
    await submitTimeTrialSolution(
      room,
      "p2",
      { puzzleId: room.timeTrialState.puzzles[1].puzzleId, steps: VALID_STEPS },
      { puzzleGenerator: gen, now },
    );
    clock = 215000;
    await submitTimeTrialSolution(
      room,
      "p1",
      { puzzleId: room.timeTrialState.puzzles[0].puzzleId, steps: VALID_STEPS },
      { puzzleGenerator: gen, now },
    );
    clock = 225000;
    await submitTimeTrialSolution(
      room,
      "p1",
      { puzzleId: room.timeTrialState.puzzles[1].puzzleId, steps: VALID_STEPS },
      { puzzleGenerator: gen, now },
    );

    clock = 260000;
    const tiePayload = endTimeTrialRound(room, { reason: "timeout", now });
    assert.ok(tiePayload);
    assert.equal(tiePayload.isTie, true);
    assert.equal(tiePayload.winnerPlayerId, null);
    assert.equal(tiePayload.winnerUsername, null);
    assert.deepEqual(tiePayload.tiedPlayerIds, ["p2", "p1"]);
    // Display order tie-broken by lastSolvedAt ascending (p2 reached 2 earlier than p1)
    assert.deepEqual(
      tiePayload.standings.map((s) => s.playerId),
      ["p2", "p1"],
    );
    // Session score unchanged on tie (still 1-0, matchesPlayed = 2)
    assert.deepEqual(tiePayload.headToHead, { p1: 1, p2: 0 });
    assert.deepEqual(tiePayload.sessionScores, { p1: 1, p2: 0 });
    assert.equal(tiePayload.matchesPlayed, 2);

    room.destroy();
  });
});

describe("Time Trial Socket.IO integration: live timer, rematch, quickMatch, reconnect, and ghost-timer cleanup", () => {
  it("runs a live round to timeout, emits timeTrial:gameOver, and resets cleanly on Play Again preserving headToHead", async () => {
    const harness = createTimeTrialHarness({ timeTrialDurationMs: 80 });
    try {
      const { room, clients } = await harness.createStartedTimeTrialRoom({
        playerCount: 2,
      });
      const [s1, s2] = clients;

      // Both players received timeTrial:matchStarted with the same starting puzzle and synced endsAt
      const p1Start = s1.received.find(
        (e) => e.event === "timeTrial:matchStarted",
      );
      const p2Start = s2.received.find(
        (e) => e.event === "timeTrial:matchStarted",
      );
      assert.ok(p1Start && p2Start);
      assert.equal(
        p1Start.payload.puzzle.puzzleId,
        p2Start.payload.puzzle.puzzleId,
      );
      assert.ok(p1Start.payload.endsAt > p1Start.payload.roundStartedAt);

      // p1 solves 3 puzzles (triggering +5 prefetch at index 3 -> 10 total), p2 solves 1
      await harness.solveForClient(s1, room, 3);
      await harness.solveForClient(s2, room, 1);
      assert.equal(room.timeTrialState.puzzles.length, 10);

      // Broadcasted lightweight score updates
      assert.ok(
        s2.received.some(
          (e) =>
            e.event === "timeTrial:scoreUpdated" &&
            e.payload.playerId === "p1" &&
            e.payload.score === 3,
        ),
      );

      // Wait for server round timer to expire
      await sleep(110);

      assert.equal(room.status, "FINISHED");
      const goEvent = s1.received.find((e) => e.event === "timeTrial:gameOver");
      assert.ok(goEvent);
      assert.equal(goEvent.payload.isTie, false);
      assert.equal(goEvent.payload.winnerPlayerId, "p1");
      assert.deepEqual(goEvent.payload.scores, { p1: 3, p2: 1 });
      assert.deepEqual(goEvent.payload.headToHead, { p1: 1, p2: 0 });

      // Submissions after expiration are rejected
      const late = await s1.send("timeTrial:submit", {
        puzzleId: room.timeTrialState.puzzles[3].puzzleId,
        steps: VALID_STEPS,
      });
      assert.equal(late.ok, false);

      // Play Again (rematch): resets scores to 0, fresh 5-puzzle batch, restarts clock, preserves headToHead
      const r1 = await s1.send("rematch", {});
      assert.equal(r1.ok, true);
      assert.equal(r1.started, false);

      const r2 = await s2.send("rematch", {});
      assert.equal(r2.ok, true);
      assert.equal(r2.started, true);
      assert.equal(room.status, "ACTIVE");
      assert.equal(room.timeTrialState.puzzles.length, 5);
      assert.equal(room.timeTrialState.players.p1.score, 0);
      assert.equal(room.timeTrialState.players.p2.score, 0);
      assert.deepEqual(room.getSessionScoresSnapshot(), { p1: 1, p2: 0 });
    } finally {
      harness.cleanup();
    }
  });

  it("cleans up the server timer on room destruction so no ghost timeTrial:gameOver ever fires", async () => {
    const harness = createTimeTrialHarness({ timeTrialDurationMs: 70 });
    try {
      const { room, clients } = await harness.createStartedTimeTrialRoom({
        playerCount: 2,
      });
      const [s1, s2] = clients;
      assert.ok(room.timeTrialState.roundTimerId !== null);

      // Both players leave -> room is destroyed immediately and timer MUST be cleared
      await s1.send("leaveRoom", {});
      await s2.send("leaveRoom", {});
      assert.equal(harness.activeRooms.size, 0);
      assert.equal(room.timeTrialState.roundTimerId, null);

      // Wait past round duration to verify zero ghost gameOver events fire
      await sleep(100);
      assert.equal(
        harness.allEvents.some((e) => e.event === "timeTrial:gameOver"),
        false,
      );
    } finally {
      harness.cleanup();
    }
  });

  it("supports 1v1 Quick Match auto-start, mid-round reconnect restoring state, and 3-player group lobbies", async () => {
    const harness = createTimeTrialHarness({ timeTrialDurationMs: 250 });
    try {
      // Quick Match 1v1 auto-starts Time Trial
      const q1 = harness.connectClient("qs1", "qp1", "Quick1");
      const q2 = harness.connectClient("qs2", "qp2", "Quick2");
      await q1.send("quickMatch", { mode: "time-trial" });
      const matched = await q2.send("quickMatch", { mode: "time-trial" });
      assert.equal(matched.status, "matched");
      const qRoom = harness.activeRooms.get(matched.roomId);
      assert.equal(qRoom.status, "ACTIVE");

      // qp1 solves 1 puzzle, disconnects, and reconnects within grace window
      await harness.solveForClient(q1, qRoom, 1);
      q1.disconnect(300);

      const q1Reconnected = harness.connectClient("qs1-new", "qp1", "Quick1");
      const rejoined = await q1Reconnected.send("joinRoom", {
        roomId: matched.roomId,
      });
      assert.equal(rejoined.ok, true);
      assert.equal(rejoined.reconnected, true);
      assert.equal(rejoined.timeTrialState.score, 1);
      assert.equal(rejoined.timeTrialState.currentPuzzleIndex, 1);
      assert.equal(
        rejoined.timeTrialState.puzzle.puzzleId,
        qRoom.timeTrialState.puzzles[1].puzzleId,
      );

      // 3-player group lobby: headToHead is null, sessionWins map tracks wins
      const group = await harness.createStartedTimeTrialRoom({
        playerCount: 3,
      });
      await harness.solveForClient(group.clients[1], group.room, 2);
      const groupEnd = endTimeTrialRound(group.room, { reason: "timeout" });
      assert.equal(groupEnd.isTie, false);
      assert.equal(groupEnd.winnerPlayerId, "p2");
      assert.equal(groupEnd.headToHead, null);
      assert.deepEqual(groupEnd.sessionWins, { p1: 0, p2: 1, p3: 0 });
    } finally {
      harness.cleanup();
    }
  });
});
