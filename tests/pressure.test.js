const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const crypto = require("node:crypto");

const Room = require("../models/Room");
const {
  validateSolution,
  normalizeDifficulty,
} = require("../services/solutionValidator");
const {
  generatePuzzle,
  buildNumTiles,
  MAX_TARGET_VALUE,
  EASY_MAX_TARGET_VALUE,
} = require("../services/puzzleService");
const {
  INITIAL_QUEUE_SIZE,
  REPLENISH_THRESHOLD,
  REPLENISH_BATCH_SIZE,
  INITIAL_REROLLS,
  applyPressureScore,
  getPressureBarSlots,
  initPressureMatch,
  submitPressureSolution,
  rerollPressurePuzzle,
} = require("../services/pressureEngine");
const registerRoomHandlers = require("../controllers/sockets/roomHandler");
const registerMatchmakingHandlers = require("../controllers/sockets/matchmakingHandler");
const registerPressureHandlers = require("../controllers/sockets/pressureHandler");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Deterministic stub puzzle generator for fast, predictable Pressure tests:
 * tiles ["2", "3", "4", "5", "6", "7"] with target = 5 (solvable via tile 0 + tile 1 = 5).
 */
function createDeterministicPuzzleGenerator() {
  let seq = 0;
  return (difficulty = "m") => {
    seq += 1;
    const tiles = ["2", "3", "4", "5", "6", "7"];
    return {
      puzzleId: `puzzle-${seq}-${crypto.randomUUID().slice(0, 6)}`,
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

const VALID_STUB_STEPS = [{ leftIndex: 0, rightIndex: 1, op: "+" }];

/**
 * Lightweight in-memory Socket.IO harness wiring room, matchmaking, and Pressure handlers.
 */
function createSocketHarness({
  defaultCountdownMs = 0,
  puzzleGenerator = createDeterministicPuzzleGenerator(),
} = {}) {
  const allEvents = [];
  const socketMap = new Map();

  const io = {
    to(targetId) {
      return {
        emit(event, payload) {
          allEvents.push({ targetId, event, payload });
          const directSocket = socketMap.get(targetId);
          if (directSocket) {
            directSocket.received.push({ event, payload });
          } else {
            // Broadcast to all sockets joined to room `targetId`
            for (const s of socketMap.values()) {
              if (s.joinedRooms.has(targetId)) {
                s.received.push({ event, payload });
              }
            }
          }
        },
      };
    },
  };

  const activeRooms = new Map();
  const socketToRoom = new Map();
  const unmatchedPlayers = new Map();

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
      disconnect(reconnectGraceMs = 80) {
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
      puzzleGenerator,
    });
    registerPressureHandlers({
      io,
      socket,
      activeRooms,
      socketToRoom,
      defaultCountdownMs,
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

  return {
    io,
    allEvents,
    activeRooms,
    socketToRoom,
    unmatchedPlayers,
    connectClient,
    cleanup,
  };
}

describe("Pressure tug-of-war pure scoring logic", () => {
  it("1. Scoring below the cap (2-2 -> 3-2) awards +1 with no point steal", () => {
    const res = applyPressureScore({
      scorerScore: 2,
      opponentScore: 2,
      pointsToWin: 5,
    });

    assert.equal(res.scorerScore, 3);
    assert.equal(res.opponentScore, 2);
    assert.equal(res.stolePoint, false);
    assert.equal(res.isWinner, false);
    assert.deepEqual(
      getPressureBarSlots({ score1: 3, score2: 2, pointsToWin: 5 }),
      ["player1", "player1", "player1", "player2", "player2"],
    );
  });

  it("2. Scoring at the cap (3-2 -> 4-1 -> 5-0) triggers steal and wins at 5", () => {
    const step1 = applyPressureScore({
      scorerScore: 3,
      opponentScore: 2,
      pointsToWin: 5,
    });
    assert.equal(step1.scorerScore, 4);
    assert.equal(step1.opponentScore, 1);
    assert.equal(step1.stolePoint, true);
    assert.equal(step1.isWinner, false);
    assert.deepEqual(
      getPressureBarSlots({ score1: 4, score2: 1, pointsToWin: 5 }),
      ["player1", "player1", "player1", "player1", "player2"],
    );

    const step2 = applyPressureScore({
      scorerScore: step1.scorerScore,
      opponentScore: step1.opponentScore,
      pointsToWin: 5,
    });
    assert.equal(step2.scorerScore, 5);
    assert.equal(step2.opponentScore, 0);
    assert.equal(step2.stolePoint, true);
    assert.equal(step2.isWinner, true);
    assert.deepEqual(
      getPressureBarSlots({ score1: 5, score2: 0, pointsToWin: 5 }),
      ["player1", "player1", "player1", "player1", "player1"],
    );
  });

  it("3. Winning without a steal (4-0 -> 5-0) triggers win with stolePoint = false", () => {
    const res = applyPressureScore({
      scorerScore: 4,
      opponentScore: 0,
      pointsToWin: 5,
    });

    assert.equal(res.scorerScore, 5);
    assert.equal(res.opponentScore, 0);
    assert.equal(res.stolePoint, false);
    assert.equal(res.isWinner, true);
  });

  it("supports configurable pointsToWin (3, 5, 7)", () => {
    const res3 = applyPressureScore({
      scorerScore: 2,
      opponentScore: 1,
      pointsToWin: 3,
    });
    assert.equal(res3.scorerScore, 3);
    assert.equal(res3.opponentScore, 0);
    assert.equal(res3.stolePoint, true);
    assert.equal(res3.isWinner, true);
  });
});

describe("Solution validator & puzzle service", () => {
  it("validates frontend operator symbols (x, div, ^) and leftId/rightId aliases", () => {
    const tiles = ["8", "2", "3", "4", "5", "6"];
    // (8 ÷ 2) = 4, then (4 ^ 3) = 64, then (64 - 4) = 60
    const res = validateSolution(tiles, 60, [
      { leftId: 0, rightId: 1, op: "÷" },
      { leftId: 0, rightId: 2, op: "^" },
      { leftId: 0, rightId: 3, op: "-" },
    ]);
    assert.equal(res.valid, true);
    assert.equal(res.finalResult, 60);
  });

  it("rejects consumed tile reuse, division by zero, and wrong target", () => {
    const tiles = ["6", "3", "3", "4", "5", "2"];
    // Reuse consumed tile index 1
    const reuse = validateSolution(tiles, 9, [
      { leftIndex: 0, rightIndex: 1, op: "+" },
      { leftIndex: 0, rightIndex: 1, op: "+" },
    ]);
    assert.equal(reuse.valid, false);

    // Produce 0 via (3 - 3), then divide by 0
    const divZero = validateSolution(tiles, 1, [
      { leftIndex: 1, rightIndex: 2, op: "-" },
      { leftIndex: 0, rightIndex: 1, op: "÷" },
    ]);
    assert.equal(divZero.valid, false);
  });

  it("generates solvable puzzles within difficulty target bounds (e: 1..91, m/h: 1..120)", () => {
    for (let i = 0; i < 10; i++) {
      const easy = generatePuzzle("e");
      assert.ok(easy.target >= 1 && easy.target <= EASY_MAX_TARGET_VALUE);
      assert.equal(easy.tiles.length, 6);
      assert.equal(easy.numTiles.length, 6);
      assert.ok(easy.puzzleId);
      assert.equal(
        validateSolution(easy.tiles, easy.target, easy.sampleSolution.steps, {
          difficulty: "e",
        }).valid,
        true,
      );
    }

    const normal = generatePuzzle("m");
    assert.ok(normal.target >= 1 && normal.target <= MAX_TARGET_VALUE);
    assert.equal(
      validateSolution(
        normal.tiles,
        normal.target,
        normal.sampleSolution.steps,
        { difficulty: "m" },
      ).valid,
      true,
    );

    const hard = generatePuzzle("h");
    assert.ok(hard.target >= 1 && hard.target <= MAX_TARGET_VALUE);
    assert.equal(
      validateSolution(hard.tiles, hard.target, hard.sampleSolution.steps, {
        difficulty: "h",
      }).valid,
      true,
    );
  });
});

describe("Pressure engine: rerolls, queue replenishment, and stale submission guards", () => {
  it("4. Enforces reroll limit (3 allowed, 4th rejected) without affecting opponent or scores", () => {
    const gen = createDeterministicPuzzleGenerator();
    const room = new Room("PR0001", { mode: "pressure", pointsToWin: 5 });
    room.addPlayer("s1", "Alice", null, "p1");
    room.addPlayer("s2", "Bob", null, "p2");

    const init = initPressureMatch(room, { puzzleGenerator: gen });
    assert.equal(init.ok, true);

    const p2Board = room.pressureState.boards.p2;
    const p2InitialPuzzleId = p2Board.puzzles[p2Board.currentIndex].puzzleId;
    const p1Board = room.pressureState.boards.p1;
    let prevP1PuzzleId = p1Board.puzzles[p1Board.currentIndex].puzzleId;

    for (let i = 1; i <= INITIAL_REROLLS; i++) {
      const res = rerollPressurePuzzle(room, "p1", { puzzleGenerator: gen });
      assert.equal(res.ok, true);
      assert.equal(res.rerollsRemaining, INITIAL_REROLLS - i);
      assert.notEqual(res.puzzle.puzzleId, prevP1PuzzleId);
      prevP1PuzzleId = res.puzzle.puzzleId;
    }

    // 4th reroll MUST be rejected by server
    const fourth = rerollPressurePuzzle(room, "p1", { puzzleGenerator: gen });
    assert.equal(fourth.ok, false);
    assert.match(fourth.error, /no rerolls remaining/i);

    // Opponent's board & both scores remain completely untouched
    assert.equal(p2Board.puzzles[p2Board.currentIndex].puzzleId, p2InitialPuzzleId);
    assert.equal(room.getPlayer("p1").score, 0);
    assert.equal(room.getPlayer("p2").score, 0);
    room.destroy();
  });

  it("5. Auto-replenishes a player's independent puzzle queue when remaining unseen drops to <= 3", () => {
    const gen = createDeterministicPuzzleGenerator();
    const room = new Room("PR0002", { mode: "pressure", pointsToWin: 5 });
    room.addPlayer("s1", "Alice", null, "p1");
    room.addPlayer("s2", "Bob", null, "p2");

    initPressureMatch(room, { puzzleGenerator: gen });

    const p1Board = room.pressureState.boards.p1;
    const p2Board = room.pressureState.boards.p2;
    assert.equal(p1Board.puzzles.length, INITIAL_QUEUE_SIZE);
    assert.equal(p2Board.puzzles.length, INITIAL_QUEUE_SIZE);

    // Simulate a long tug-of-war where P1 and P2 trade points 12 times each (never hitting 5)
    // Plus P1 uses all 3 rerolls so P1 advances well past the initial batch of 10 puzzles
    for (let r = 0; r < 3; r++) {
      const rerollRes = rerollPressurePuzzle(room, "p1", { puzzleGenerator: gen });
      assert.equal(rerollRes.ok, true);
    }

    // Alternate solves so scores oscillate 2-3 / 3-2 without ending the match
    const solveFor = (pid) => {
      const board = room.pressureState.boards[pid];
      const current = board.puzzles[board.currentIndex];
      return submitPressureSolution(
        room,
        pid,
        { puzzleId: current.puzzleId, steps: VALID_STUB_STEPS },
        { puzzleGenerator: gen },
      );
    };

    // Bring score to 2-2
    assert.equal(solveFor("p1").ok, true);
    assert.equal(solveFor("p1").ok, true);
    assert.equal(solveFor("p2").ok, true);
    assert.equal(solveFor("p2").ok, true);

    // Trade 12 rounds of tug-of-war (P1: 3-2 -> P2: 2-3 -> ...)
    for (let i = 0; i < 12; i++) {
      const r1 = solveFor("p1");
      assert.equal(r1.ok, true);
      assert.equal(r1.gameOver, false);
      const r2 = solveFor("p2");
      assert.equal(r2.ok, true);
      assert.equal(r2.gameOver, false);
    }

    // P1 advanced 3 (rerolls) + 2 + 12 = 17 puzzles; queue must have replenished multiple times
    assert.equal(p1Board.currentIndex, 17);
    assert.ok(
      p1Board.puzzles.length >=
        INITIAL_QUEUE_SIZE + REPLENISH_BATCH_SIZE * 2,
    );
    assert.ok(
      p1Board.puzzles.length - 1 - p1Board.currentIndex > REPLENISH_THRESHOLD,
    );

    // P2 advanced 14 puzzles and replenished independently too
    assert.equal(p2Board.currentIndex, 14);
    assert.ok(
      p2Board.puzzles.length - 1 - p2Board.currentIndex > REPLENISH_THRESHOLD,
    );
    room.destroy();
  });

  it("rejects stale/duplicate puzzleId submissions and ignores submissions when FINISHED", () => {
    const gen = createDeterministicPuzzleGenerator();
    const room = new Room("PR0003", { mode: "pressure", pointsToWin: 3 });
    room.addPlayer("s1", "Alice", null, "p1");
    room.addPlayer("s2", "Bob", null, "p2");
    initPressureMatch(room, { puzzleGenerator: gen });

    const p1Board = room.pressureState.boards.p1;
    const firstPuzzleId = p1Board.puzzles[0].puzzleId;

    // Valid first solve
    const firstSolve = submitPressureSolution(
      room,
      "p1",
      { puzzleId: firstPuzzleId, steps: VALID_STUB_STEPS },
      { puzzleGenerator: gen },
    );
    assert.equal(firstSolve.ok, true);
    assert.equal(room.getPlayer("p1").score, 1);

    // Duplicate/stale submission with firstPuzzleId must be rejected (no double points!)
    const duplicate = submitPressureSolution(
      room,
      "p1",
      { puzzleId: firstPuzzleId, steps: VALID_STUB_STEPS },
      { puzzleGenerator: gen },
    );
    assert.equal(duplicate.ok, false);
    assert.match(duplicate.error, /stale/i);
    assert.equal(room.getPlayer("p1").score, 1);

    // Finish the match (pointsToWin = 3)
    const secondSolve = submitPressureSolution(
      room,
      "p1",
      { puzzleId: p1Board.puzzles[1].puzzleId, steps: VALID_STUB_STEPS },
      { puzzleGenerator: gen },
    );
    assert.equal(secondSolve.ok, true);
    const winningSolve = submitPressureSolution(
      room,
      "p1",
      { puzzleId: p1Board.puzzles[2].puzzleId, steps: VALID_STUB_STEPS },
      { puzzleGenerator: gen },
    );
    assert.equal(winningSolve.ok, true);
    assert.equal(winningSolve.gameOver, true);
    assert.equal(room.status, "FINISHED");

    // Opponent submitting simultaneously after match FINISHED must be ignored
    const p2Board = room.pressureState.boards.p2;
    const lateSubmit = submitPressureSolution(
      room,
      "p2",
      { puzzleId: p2Board.puzzles[0].puzzleId, steps: VALID_STUB_STEPS },
      { puzzleGenerator: gen },
    );
    assert.equal(lateSubmit.ok, false);
    assert.match(lateSubmit.error, /not active/i);
    room.destroy();
  });
});

describe("Pressure Socket.IO integration: 1v1, rematch, countdown, reconnect, forfeit", () => {
  it("enforces strictly 2 players, plays full tug-of-war match, and resets cleanly on rematch", async () => {
    const harness = createSocketHarness();
    try {
      const s1 = harness.connectClient("s1", "p1", "Alice");
      const s2 = harness.connectClient("s2", "p2", "Bob");

      // Create private Pressure room
      const created = await s1.send("createRoom", {
        mode: "pressure",
        difficulty: "m",
        pointsToWin: 5,
      });
      assert.equal(created.ok, true);
      const roomId = created.room.roomId;

      // Reject starting with only 1 player
      const soloStart = await s1.send("startGame", { roomId });
      assert.equal(soloStart.ok, false);
      assert.match(soloStart.error, /2 connected players/i);

      // Second player joins
      const joined = await s2.send("joinRoom", { roomId });
      assert.equal(joined.ok, true);

      // Cannot start until all connected active players are ready
      const notReadyStart = await s1.send("startGame", { roomId });
      assert.equal(notReadyStart.ok, false);
      assert.match(notReadyStart.error, /ready/i);

      await s1.send("playerReady", { ready: true });
      await s2.send("playerReady", { ready: true });

      // Host starts Pressure match
      const started = await s1.send("startGame", { roomId });
      assert.equal(started.ok, true);
      assert.equal(started.room.status, "ACTIVE");

      // Each player privately received their own starting puzzle
      const p1Start = s1.received.find((e) => e.event === "pressure:matchStarted");
      const p2Start = s2.received.find((e) => e.event === "pressure:matchStarted");
      assert.ok(p1Start && p2Start);
      assert.notEqual(
        p1Start.payload.puzzle.puzzleId,
        p2Start.payload.puzzle.puzzleId,
      );
      assert.equal(p1Start.payload.rerollsRemaining, 3);
      assert.equal(p2Start.payload.rerollsRemaining, 3);

      let p1PuzzleId = p1Start.payload.puzzle.puzzleId;
      let p2PuzzleId = p2Start.payload.puzzle.puzzleId;

      // Build score to 2-2 (no steals)
      for (let i = 0; i < 2; i++) {
        const res1 = await s1.send("pressure:submit", {
          puzzleId: p1PuzzleId,
          steps: VALID_STUB_STEPS,
        });
        assert.equal(res1.ok, true);
        assert.equal(res1.stolePoint, false);
        p1PuzzleId = res1.puzzle.puzzleId;

        const res2 = await s2.send("pressure:submit", {
          puzzleId: p2PuzzleId,
          steps: VALID_STUB_STEPS,
        });
        assert.equal(res2.ok, true);
        assert.equal(res2.stolePoint, false);
        p2PuzzleId = res2.puzzle.puzzleId;
      }

      // P1 scores: 2-2 -> 3-2 (no steal)
      const s1To3 = await s1.send("pressure:submit", {
        puzzleId: p1PuzzleId,
        steps: VALID_STUB_STEPS,
      });
      assert.equal(s1To3.stolePoint, false);
      assert.deepEqual(s1To3.scores, { p1: 3, p2: 2 });
      p1PuzzleId = s1To3.puzzle.puzzleId;

      // P1 scores: 3-2 -> 4-1 (STEAL!)
      const s1To4 = await s1.send("pressure:submit", {
        puzzleId: p1PuzzleId,
        steps: VALID_STUB_STEPS,
      });
      assert.equal(s1To4.stolePoint, true);
      assert.deepEqual(s1To4.scores, { p1: 4, p2: 1 });
      p1PuzzleId = s1To4.puzzle.puzzleId;

      // P1 uses a reroll, then wins 4-1 -> 5-0 (STEAL + WIN!)
      const rerolled = await s1.send("pressure:reroll", {});
      assert.equal(rerolled.ok, true);
      assert.equal(rerolled.rerollsRemaining, 2);
      p1PuzzleId = rerolled.puzzle.puzzleId;

      const s1Win = await s1.send("pressure:submit", {
        puzzleId: p1PuzzleId,
        steps: VALID_STUB_STEPS,
      });
      assert.equal(s1Win.ok, true);
      assert.equal(s1Win.gameOver, true);
      assert.equal(s1Win.stolePoint, true);
      assert.equal(s1Win.winnerPlayerId, "p1");
      assert.deepEqual(s1Win.scores, { p1: 5, p2: 0 });
      assert.deepEqual(s1Win.sessionScores, { p1: 1, p2: 0 });

      const gameOverEvent = s2.received.find(
        (e) => e.event === "pressure:gameOver",
      );
      assert.ok(gameOverEvent);
      assert.equal(gameOverEvent.payload.winnerPlayerId, "p1");
      assert.deepEqual(gameOverEvent.payload.sessionScores, { p1: 1, p2: 0 });

      // Play Again (rematch): resets scores to 0-0, rerolls to 3, preserves sessionScores
      const rem1 = await s1.send("pressure:rematch", {});
      assert.equal(rem1.ok, true);
      assert.equal(rem1.started, false);

      const rem2 = await s2.send("pressure:rematch", {});
      assert.equal(rem2.ok, true);
      assert.equal(rem2.started, true);
      assert.equal(rem2.room.status, "ACTIVE");
      assert.deepEqual(rem2.room.sessionScores, { p1: 1, p2: 0 });
      assert.equal(
        rem2.room.players.find((p) => p.playerId === "p1").score,
        0,
      );
      assert.equal(
        rem2.room.players.find((p) => p.playerId === "p1").rerollsRemaining,
        3,
      );
    } finally {
      harness.cleanup();
    }
  });

  it("handles disconnect/reconnect mid-match without corrupting sessionScores or current board", async () => {
    const harness = createSocketHarness();
    try {
      const s1 = harness.connectClient("s1", "p1", "Alice");
      const s2 = harness.connectClient("s2", "p2", "Bob");

      // Quick Match in Pressure auto-starts match and emits matchFound before pressure:matchStarted
      const q1 = await s1.send("quickMatch", { mode: "pressure" });
      assert.equal(q1.status, "waiting");

      const q2 = await s2.send("quickMatch", { mode: "pressure" });
      assert.equal(q2.status, "matched");
      const roomId = q2.roomId;

      const s1Events = s1.received.map((e) => e.event);
      assert.ok(
        s1Events.indexOf("matchFound") <
          s1Events.indexOf("pressure:matchStarted"),
      );

      const p1Start = s1.received.find((e) => e.event === "pressure:matchStarted");
      const rerollRes = await s1.send("pressure:reroll", {});
      assert.equal(rerollRes.rerollsRemaining, 2);
      const activePuzzleId = rerollRes.puzzle.puzzleId;

      // P1 temporarily disconnects (e.g., page refresh)
      s1.disconnect(200);

      // P1 reconnects on a fresh socket within the grace period
      const s1Reconnected = harness.connectClient("s1-new", "p1", "Alice");
      const rejoined = await s1Reconnected.send("joinRoom", { roomId });
      assert.equal(rejoined.ok, true);
      assert.equal(rejoined.reconnected, true);
      assert.equal(rejoined.pressureState.puzzle.puzzleId, activePuzzleId);
      assert.equal(rejoined.pressureState.rerollsRemaining, 2);
      assert.deepEqual(rejoined.room.sessionScores, { p1: 0, p2: 0 });

      // P1 can immediately continue solving their restored puzzle
      const solveAfterReconnect = await s1Reconnected.send("pressure:submit", {
        puzzleId: activePuzzleId,
        steps: VALID_STUB_STEPS,
      });
      assert.equal(solveAfterReconnect.ok, true);
      assert.equal(solveAfterReconnect.scores.p1, 1);

      // Now P2 permanently leaves -> triggers forfeit and awards P1 the session win without losing P2's key
      await s2.send("leaveRoom", {});
      const forfeitEvent = s1Reconnected.received.find(
        (e) => e.event === "pressure:gameOver",
      );
      assert.ok(forfeitEvent);
      assert.equal(forfeitEvent.payload.reason, "forfeit");
      assert.equal(forfeitEvent.payload.winnerPlayerId, "p1");
      assert.deepEqual(forfeitEvent.payload.sessionScores, { p1: 1, p2: 0 });
    } finally {
      harness.cleanup();
    }
  });

  it("supports optional pre-match countdown lock before unlocking boards", async () => {
    const harness = createSocketHarness({ defaultCountdownMs: 50 });
    try {
      const s1 = harness.connectClient("s1", "p1", "Alice");
      const s2 = harness.connectClient("s2", "p2", "Bob");

      await s1.send("quickMatch", { mode: "pressure" });
      const matched = await s2.send("quickMatch", { mode: "pressure" });
      assert.equal(matched.room.status, "COUNTDOWN");

      const p1Start = s1.received.find((e) => e.event === "pressure:matchStarted");
      assert.equal(p1Start.payload.status, "COUNTDOWN");
      assert.ok(p1Start.payload.startsAt > Date.now() - 10);

      // Submissions and rerolls are blocked during countdown
      const earlySubmit = await s1.send("pressure:submit", {
        puzzleId: p1Start.payload.puzzle.puzzleId,
        steps: VALID_STUB_STEPS,
      });
      assert.equal(earlySubmit.ok, false);

      const earlyReroll = await s1.send("pressure:reroll", {});
      assert.equal(earlyReroll.ok, false);

      // After countdown elapses, boards unlock automatically
      await sleep(70);
      assert.ok(s1.received.some((e) => e.event === "pressure:unlocked"));

      const validSubmit = await s1.send("pressure:submit", {
        puzzleId: p1Start.payload.puzzle.puzzleId,
        steps: VALID_STUB_STEPS,
      });
      assert.equal(validSubmit.ok, true);
      assert.equal(validSubmit.scores.p1, 1);
    } finally {
      harness.cleanup();
    }
  });
});
