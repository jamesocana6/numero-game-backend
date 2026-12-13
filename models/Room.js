const Player = require("./Player.js");
const { normalizeDifficulty } = require("../services/solutionValidator");
const {
  DEFAULT_POINTS_TO_WIN,
  sanitizePointsToWin,
} = require("../services/pressureEngine");
const {
  DEFAULT_PUZZLE_COUNT,
  sanitizePuzzleCount,
  clearBlitzTimers,
} = require("../services/blitzEngine");
const { clearTimeTrialTimers } = require("../services/timeTrialEngine");

const DEFAULT_MAX_PLAYERS = 16;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_MODE = "pressure";
const ALLOWED_MODES = new Set(["blitz", "time-trial", "pressure"]);
const DEFAULT_DURATION_SECONDS = 60;
const ALLOWED_DURATION_SECONDS = new Set([60, 90, 120]);

/**
 * Returns the allowed game modes for a given active player count in private rooms:
 * - 1-2 players: pressure, blitz, or time-trial
 * - 3+ players: blitz or time-trial
 */
function getAllowedModesForPlayerCount(playerCount) {
  return playerCount >= 3
    ? ["blitz", "time-trial"]
    : ["pressure", "blitz", "time-trial"];
}

/**
 * Returns the default game mode for a given active player count in private rooms.
 */
function getDefaultModeForPlayerCount(playerCount) {
  return playerCount >= 3 ? "blitz" : "pressure";
}

/**
 * Checks whether `mode` is allowed for the given active player count.
 */
function isModeAllowedForPlayerCount(mode, playerCount) {
  return getAllowedModesForPlayerCount(playerCount).includes(mode);
}

/**
 * Validates `durationSeconds` against allowed values (60, 90, or 120), defaulting to 60.
 */
function sanitizeDurationSeconds(rawValue) {
  const parsed = Number(rawValue);
  if (Number.isInteger(parsed) && ALLOWED_DURATION_SECONDS.has(parsed)) {
    return parsed;
  }
  return DEFAULT_DURATION_SECONDS;
}

/**
 * Normalizes client mode strings (e.g. "timeTrial", "time_trial", "time-trial-60", "pressure")
 * onto canonical mode keys, falling back to "pressure".
 */
function normalizeMode(rawMode) {
  if (typeof rawMode !== "string") return DEFAULT_MODE;
  const cleaned = rawMode.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (
    cleaned === "timetrial" ||
    cleaned === "time-trial-60" ||
    cleaned === "time-trial-60s"
  ) {
    return "time-trial";
  }
  return ALLOWED_MODES.has(cleaned) ? cleaned : DEFAULT_MODE;
}

/**
 * Represents an in-memory multiplayer room and its participants.
 * Players are keyed by persistent `playerId` so page refreshes can reattach
 * to the same seat during the reconnect grace period without corrupting session scores.
 */
class Room {
  constructor(
    roomId,
    {
      type = "1v1",
      mode = DEFAULT_MODE,
      difficulty = "m",
      pointsToWin = DEFAULT_POINTS_TO_WIN,
      puzzleCount = DEFAULT_PUZZLE_COUNT,
      durationSeconds = DEFAULT_DURATION_SECONDS,
      maxPlayers = DEFAULT_MAX_PLAYERS,
    } = {},
  ) {
    this.roomId = roomId;
    this.type = type; // '1v1' | 'private'
    this.mode = normalizeMode(mode); // 'pressure' | 'blitz' | 'time-trial'
    this.difficulty = normalizeDifficulty(difficulty); // 'e' | 'm' | 'h'
    this.pointsToWin = sanitizePointsToWin(pointsToWin); // 3 | 5 | 7 (default 5)
    this.scoreToWin = this.pointsToWin; // Synced alias for Pressure clients
    this.puzzleCount = sanitizePuzzleCount(puzzleCount); // 5 | 10 | 15 (default 10)
    this.durationSeconds = sanitizeDurationSeconds(durationSeconds); // 60 | 90 | 120 (default 60)
    const parsedMaxPlayers = Number(maxPlayers);
    this.maxPlayers =
      Number.isInteger(parsedMaxPlayers) && parsedMaxPlayers >= 2
        ? Math.min(parsedMaxPlayers, DEFAULT_MAX_PLAYERS)
        : DEFAULT_MAX_PLAYERS;
    this.hostPlayerId = null; // Persistent playerId of the room host
    this.status = "WAITING"; // 'WAITING' | 'COUNTDOWN' | 'ACTIVE' | 'FINISHED'
    this.players = {}; // Map of playerId -> Player
    this.winnerPlayerId = null;

    // Mode-specific authoritative state (server-side only; private puzzles never leak in toPublicState)
    this.pressureState = null;
    this.blitzState = null;
    this.timeTrialState = null;

    // Per-room session score tracking (persists across rematches within this room)
    this.matchesPlayed = 0;
    this.sessionScores = {}; // Map of playerId -> cumulative match wins in this room

    // Lifecycle & cleanup timers
    this.lastActivityAt = Date.now();
    this.countdownTimerId = null;
    this.inactivityTimerId = null;
    this._inactivityConfig = null;
  }

  /**
   * Creates and stores a new Player keyed by persistent `playerId`.
   * Assigns the first non-observer participant as host (`role = "host"`).
   */
  addPlayer(
    socketId,
    username,
    userId = null,
    playerId = socketId,
    role = "player",
  ) {
    let assignedRole = role;
    if (!this.hostPlayerId && role !== "observer") {
      this.hostPlayerId = playerId;
      assignedRole = "host";
    }
    const player = new Player(socketId, username, userId, playerId, assignedRole);
    if (assignedRole !== "observer") {
      const existingWins = this.sessionScores[player.playerId] || 0;
      player.sessionWins = existingWins;
      this.sessionScores[player.playerId] = existingWins;
    }
    this.players[player.playerId] = player;
    this.touchActivity();
    return player;
  }

  /**
   * Reattaches a disconnected player to a new Socket.IO connection after a refresh,
   * preserving their seat, score, sessionWins, and role.
   */
  reattachPlayer(playerId, newSocketId) {
    const player = this.players[playerId];
    if (!player) return null;

    player.clearDisconnectTimer();
    player.socketId = newSocketId;
    player.connected = true;
    this.touchActivity();
    return player;
  }

  /**
   * Removes a player by `playerId`, clearing any pending disconnect timer
   * and promoting the next remaining player if host left.
   * Preserves `sessionScores` once a match has started or been played.
   */
  removePlayer(playerId) {
    const removed = this.players[playerId] || null;
    if (!removed) return null;

    removed.clearDisconnectTimer();
    delete this.players[playerId];
    if (this.status === "WAITING" && this.matchesPlayed === 0) {
      delete this.sessionScores[playerId];
    }

    if (this.hostPlayerId === removed.playerId) {
      const nextHost =
        this.connectedActivePlayers[0] || this.activePlayers[0] || null;
      this.hostPlayerId = nextHost ? nextHost.playerId : null;
      if (nextHost) {
        nextHost.role = "host";
      }
    }
    return removed;
  }

  getPlayer(playerId) {
    return this.players[playerId] || null;
  }

  getPlayerBySocketId(socketId) {
    return (
      Object.values(this.players).find((player) => player.socketId === socketId) ||
      null
    );
  }

  get playerCount() {
    return Object.keys(this.players).length;
  }

  get activePlayers() {
    return Object.values(this.players).filter((p) => p.role !== "observer");
  }

  get connectedActivePlayers() {
    return this.activePlayers.filter((p) => p.connected);
  }

  isFull() {
    if (this.maxPlayers == null) return false;
    return this.playerCount >= this.maxPlayers;
  }

  /**
   * Promotes any connected `observer` participants to `role: "player"` (`ready: false`)
   * when returning a room to WAITING so they participate in the next match.
   */
  promoteConnectedObservers() {
    const promoted = [];
    for (const player of Object.values(this.players)) {
      if (player.role === "observer" && player.connected) {
        player.role = "player";
        player.ready = false;
        const existingWins = this.sessionScores[player.playerId] || 0;
        player.sessionWins = existingWins;
        this.sessionScores[player.playerId] = existingWins;
        promoted.push(player);
      }
    }
    return promoted;
  }

  /**
   * Auto-switches room mode across the 2 <-> 3+ active player threshold if the
   * current mode is no longer allowed, keeping `time-trial` unchanged.
   * Returns true if `this.mode` changed.
   */
  reconcileModeForPlayerCount() {
    const count = this.activePlayers.length;
    if (isModeAllowedForPlayerCount(this.mode, count)) {
      return false;
    }
    this.mode = getDefaultModeForPlayerCount(count);
    return true;
  }

  isHeadToHead() {
    return this.type === "1v1" || this.type === "private";
  }

  /**
   * Records a completed match result in this room's cumulative session scoreboard.
   * Persists across rematches for the lifetime of the room.
   */
  recordMatchResult(winnerPlayerId = null) {
    this.matchesPlayed += 1;
    for (const player of this.activePlayers) {
      if (!(player.playerId in this.sessionScores)) {
        this.sessionScores[player.playerId] = player.sessionWins || 0;
      }
    }
    if (winnerPlayerId) {
      const nextWins = (this.sessionScores[winnerPlayerId] || 0) + 1;
      this.sessionScores[winnerPlayerId] = nextWins;
      if (this.players[winnerPlayerId]) {
        this.players[winnerPlayerId].sessionWins = nextWins;
      }
    }
  }

  /**
   * Returns a shallow copy of the room's per-player cumulative match wins.
   */
  getSessionScoresSnapshot() {
    const snapshot = {};
    for (const player of this.activePlayers) {
      snapshot[player.playerId] = player.sessionWins;
    }
    for (const [playerId, wins] of Object.entries(this.sessionScores)) {
      if (!(playerId in snapshot)) {
        snapshot[playerId] = wins;
      }
    }
    return snapshot;
  }

  /**
   * Builds a map of playerId -> score, cumulative sessionScores, and a sorted standings array.
   */
  buildScoreSummary() {
    const scores = {};
    const sessionScores = this.getSessionScoresSnapshot();
    const standings = this.activePlayers
      .map((player) => {
        scores[player.playerId] = player.score;
        sessionScores[player.playerId] = player.sessionWins;
        return {
          playerId: player.playerId,
          username: player.username,
          score: player.score,
          sessionWins: player.sessionWins,
          connected: player.connected,
        };
      })
      .sort((a, b) => b.score - a.score);

    return { scores, sessionScores, standings };
  }

  /**
   * Clears any pending pre-match countdown unlock timer.
   */
  clearCountdownTimer() {
    if (this.countdownTimerId) {
      clearTimeout(this.countdownTimerId);
      this.countdownTimerId = null;
    }
  }

  /**
   * Returns a safe client-facing snapshot of the room (omits private per-player puzzle queues).
   */
  toPublicState() {
    const boards = this.pressureState?.boards || null;
    const blitzPlayers = this.blitzState?.players || null;
    const timeTrialPlayers = this.timeTrialState?.players || null;
    return {
      roomId: this.roomId,
      type: this.type,
      status: this.status,
      mode: this.mode,
      difficulty: this.difficulty,
      pointsToWin: this.pointsToWin,
      scoreToWin: this.scoreToWin,
      puzzleCount: this.puzzleCount,
      durationSeconds: this.durationSeconds,
      maxPlayers: this.maxPlayers,
      startsAt:
        this.pressureState?.startsAt ||
        this.blitzState?.startsAt ||
        this.timeTrialState?.startsAt ||
        null,
      roundStartedAt:
        this.blitzState?.roundStartedAt ||
        this.timeTrialState?.roundStartedAt ||
        null,
      endsAt: this.timeTrialState?.endsAt || null,
      playerOrder: this.pressureState
        ? [...this.pressureState.playerOrder]
        : this.blitzState
          ? [...this.blitzState.playerOrder]
          : this.timeTrialState
            ? [...this.timeTrialState.playerOrder]
            : [],
      hostPlayerId: this.hostPlayerId,
      matchesPlayed: this.matchesPlayed,
      sessionScores: this.getSessionScoresSnapshot(),
      winnerPlayerId: this.winnerPlayerId,
      players: Object.values(this.players).map((player) => {
        const base = player.toPublicState();
        if (boards && boards[player.playerId]) {
          base.rerollsRemaining = boards[player.playerId].rerollsRemaining;
        }
        if (blitzPlayers && blitzPlayers[player.playerId]) {
          const bp = blitzPlayers[player.playerId];
          base.puzzlesSolved = bp.puzzlesSolved;
          base.finished = bp.finished;
          base.completionTimeMs = bp.completionTimeMs;
          base.dnf = bp.dnf;
        }
        if (timeTrialPlayers && timeTrialPlayers[player.playerId]) {
          base.score = timeTrialPlayers[player.playerId].score;
        }
        return base;
      }),
    };
  }

  touchActivity() {
    this.lastActivityAt = Date.now();
    if (this._inactivityConfig) {
      this._scheduleInactivityTimer();
    }
  }

  startInactivityMonitor(
    activeRoomsMap,
    { timeoutMs = DEFAULT_INACTIVITY_TIMEOUT_MS, onTimeout = null } = {},
  ) {
    this._inactivityConfig = { activeRoomsMap, timeoutMs, onTimeout };
    this._scheduleInactivityTimer();
  }

  _scheduleInactivityTimer() {
    if (this.inactivityTimerId) {
      clearTimeout(this.inactivityTimerId);
      this.inactivityTimerId = null;
    }
    if (!this._inactivityConfig) return;

    const { activeRoomsMap, timeoutMs, onTimeout } = this._inactivityConfig;
    this.inactivityTimerId = setTimeout(() => {
      console.log(`Room ${this.roomId} closed due to inactivity.`);
      if (typeof onTimeout === "function") {
        onTimeout(this);
      }
      this.destroy();
      activeRoomsMap.delete(this.roomId);
    }, timeoutMs);
  }

  destroy() {
    this.clearCountdownTimer();
    clearBlitzTimers(this);
    clearTimeTrialTimers(this);
    if (this.inactivityTimerId) {
      clearTimeout(this.inactivityTimerId);
      this.inactivityTimerId = null;
    }
    this._inactivityConfig = null;
    for (const player of Object.values(this.players)) {
      player.clearDisconnectTimer();
    }
  }
}

Room.normalizeMode = normalizeMode;
Room.DEFAULT_MAX_PLAYERS = DEFAULT_MAX_PLAYERS;
Room.ALLOWED_DURATION_SECONDS = Array.from(ALLOWED_DURATION_SECONDS);
Room.sanitizeDurationSeconds = sanitizeDurationSeconds;
Room.isModeAllowedForPlayerCount = isModeAllowedForPlayerCount;

module.exports = Room;
