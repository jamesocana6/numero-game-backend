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
const CLASSROOM_MAX_PLAYERS = 120;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_MODE = "pressure";
const ALLOWED_MODES = new Set(["blitz", "time-trial", "pressure"]);
const DEFAULT_DURATION_SECONDS = 60;
const ALLOWED_DURATION_SECONDS = new Set([60, 90, 120]);

/**
 * Returns the allowed game modes for a given active player count in private rooms:
 * - hostSpectates === true: blitz or time-trial only
 * - 1-2 players: pressure, blitz, or time-trial
 * - 3+ players: blitz or time-trial
 */
function getAllowedModesForPlayerCount(playerCount, hostSpectates = false) {
  return hostSpectates || playerCount >= 3
    ? ["blitz", "time-trial"]
    : ["pressure", "blitz", "time-trial"];
}

/**
 * Returns the default game mode for a given active player count in private rooms.
 */
function getDefaultModeForPlayerCount(playerCount, hostSpectates = false) {
  return hostSpectates || playerCount >= 3 ? "blitz" : "pressure";
}

/**
 * Checks whether `mode` is allowed for the given active player count and spectate setting.
 */
function isModeAllowedForPlayerCount(mode, playerCount, hostSpectates = false) {
  return getAllowedModesForPlayerCount(playerCount, hostSpectates).includes(mode);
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
      maxPlayers = undefined,
      hostSpectates = false,
    } = {},
  ) {
    this.roomId = roomId;
    this.type = type; // '1v1' | 'private'
    this.hostSpectates = Boolean(hostSpectates);
    const normalizedMode = normalizeMode(mode); // 'pressure' | 'blitz' | 'time-trial'
    this.mode =
      this.hostSpectates && normalizedMode === "pressure"
        ? "blitz"
        : normalizedMode;
    this.difficulty = normalizeDifficulty(difficulty); // 'e' | 'm' | 'h'
    this.pointsToWin = sanitizePointsToWin(pointsToWin); // 3 | 5 | 7 (default 5)
    this.scoreToWin = this.pointsToWin; // Synced alias for Pressure clients
    this.puzzleCount = sanitizePuzzleCount(puzzleCount); // 5 | 10 | 15 (default 10)
    this.durationSeconds = sanitizeDurationSeconds(durationSeconds); // 60 | 90 | 120 (default 60)

    const defaultCap =
      this.hostSpectates ||
      this.mode === "blitz" ||
      this.mode === "time-trial"
        ? CLASSROOM_MAX_PLAYERS
        : DEFAULT_MAX_PLAYERS;
    const hasExplicitMaxPlayers =
      maxPlayers !== undefined && maxPlayers !== null;
    const parsedMaxPlayers = Number(maxPlayers);
    this._customMaxPlayers =
      hasExplicitMaxPlayers &&
      Number.isInteger(parsedMaxPlayers) &&
      parsedMaxPlayers >= 2;
    this.maxPlayers = this._customMaxPlayers
      ? Math.min(parsedMaxPlayers, CLASSROOM_MAX_PLAYERS)
      : defaultCap;

    this.hostPlayerId = null; // Persistent playerId of the room host
    this.status = "WAITING"; // 'WAITING' | 'COUNTDOWN' | 'ACTIVE' | 'FINISHED'
    this.players = {}; // Map of playerId -> Player
    this.winnerPlayerId = null;

    // Mode-specific authoritative state (server-side only; private puzzles never leak in toPublicState)
    this.pressureState = null;
    this.blitzState = null;
    this.timeTrialState = null;

    // Per-room session score & cumulative event leaderboard tracking (persists across rounds)
    this.matchesPlayed = 0;
    this.sessionScores = {}; // Map of playerId -> cumulative match wins in this room
    this.eventLeaderboardMap = new Map(); // Map of playerId -> cumulative event entry

    // Lifecycle & cleanup timers
    this.lastActivityAt = Date.now();
    this.countdownTimerId = null;
    this.inactivityTimerId = null;
    this._inactivityConfig = null;
  }

  /**
   * Returns true if `playerId` is the room host AND the room has `hostSpectates: true`.
   */
  isSpectatingHost(playerId) {
    return Boolean(
      this.hostSpectates && playerId && this.hostPlayerId === playerId,
    );
  }

  /**
   * Minimum connected active solvers required to start a match in this room.
   */
  getMinPlayersToStart() {
    return this.hostSpectates ? 1 : 2;
  }

  /**
   * Whether this room skips per-player ready-up checks (Classroom / Event / 3+ players).
   */
  skipsReadyCheck() {
    return this.hostSpectates || this.activePlayers.length > 2;
  }

  /**
   * Previews the active solver list for a candidate `hostSpectates` setting,
   * optionally including connected observers that would be promoted.
   */
  previewActivePlayers({
    hostSpectates = this.hostSpectates,
    includeConnectedObservers = false,
  } = {}) {
    return Object.values(this.players).filter(
      (p) =>
        (p.role !== "observer" || (includeConnectedObservers && p.connected)) &&
        !(hostSpectates && p.playerId === this.hostPlayerId),
    );
  }

  /**
   * Updates `hostSpectates`, keeping host readiness, pre-match `sessionScores`,
   * and classroom capacity consistent.
   */
  setHostSpectates(enabled) {
    this.hostSpectates = Boolean(enabled);
    const host = this.hostPlayerId ? this.getPlayer(this.hostPlayerId) : null;
    if (this.hostSpectates) {
      if (this.matchesPlayed === 0) {
        delete this.sessionScores[this.hostPlayerId];
      }
      if (host) host.ready = false;
    } else if (host && !(this.hostPlayerId in this.sessionScores)) {
      this.sessionScores[this.hostPlayerId] = host.sessionWins || 0;
    }
    this.ensureClassroomCapacity();
  }

  /**
   * Expands room capacity to classroom size when switching to event/group modes
   * (unless an explicit custom cap was provided on creation).
   */
  ensureClassroomCapacity() {
    if (
      !this._customMaxPlayers &&
      (this.hostSpectates ||
        this.mode === "blitz" ||
        this.mode === "time-trial") &&
      this.maxPlayers < CLASSROOM_MAX_PLAYERS
    ) {
      this.maxPlayers = CLASSROOM_MAX_PLAYERS;
    }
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
    if (
      assignedRole !== "observer" &&
      !this.isSpectatingHost(player.playerId)
    ) {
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
        this.connectedActivePlayers[0] ||
        this.activePlayers[0] ||
        Object.values(this.players).find((p) => p.connected) ||
        Object.values(this.players)[0] ||
        null;
      this.hostPlayerId = nextHost ? nextHost.playerId : null;
      if (nextHost) {
        nextHost.role = "host";
      }
      // Permanent host departure transfers ownership to an active participant
      if (this.hostSpectates) {
        this.hostSpectates = false;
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
    return Object.values(this.players).filter(
      (p) =>
        p.role !== "observer" &&
        !(this.hostSpectates && p.playerId === this.hostPlayerId),
    );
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
   * when returning a room to WAITING or starting a new round (excluding a spectating host).
   */
  promoteConnectedObservers() {
    const promoted = [];
    for (const player of Object.values(this.players)) {
      if (
        player.role === "observer" &&
        player.connected &&
        !this.isSpectatingHost(player.playerId)
      ) {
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
   * Auto-switches room mode across the 2 <-> 3+ active player threshold or when
   * `hostSpectates` is enabled if the current mode is no longer allowed,
   * keeping `time-trial` unchanged. Returns true if `this.mode` changed.
   */
  reconcileModeForPlayerCount() {
    const count = this.activePlayers.length;
    if (isModeAllowedForPlayerCount(this.mode, count, this.hostSpectates)) {
      return false;
    }
    this.mode = getDefaultModeForPlayerCount(count, this.hostSpectates);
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
      if (this.isSpectatingHost(playerId)) continue;
      if (!(playerId in snapshot)) {
        snapshot[playerId] = wins;
      }
    }
    return snapshot;
  }

  /**
   * Accumulates per-round placement points into this room's server-authoritative
   * cumulative `eventLeaderboard`:
   * - points = max(1, N - rank + 1) for N active participants in `standings`
   * - tied players sharing `rank` earn identical points
   * - excludes spectating host whenever `hostSpectates === true`
   */
  recordEventRoundResults({
    standings = [],
    winnerPlayerId = null,
    isTie = false,
  } = {}) {
    const eligibleStandings = (
      Array.isArray(standings) ? standings : []
    ).filter(
      (entry) => entry?.playerId && !this.isSpectatingHost(entry.playerId),
    );
    if (eligibleStandings.length === 0) {
      return this.getEventLeaderboardSnapshot();
    }

    // Reset last-round deltas for players who did not participate in this round
    for (const existing of this.eventLeaderboardMap.values()) {
      existing.lastRoundPoints = 0;
      existing.lastRank = null;
    }

    const total = eligibleStandings.length;
    eligibleStandings.forEach((entry, idx) => {
      const rank =
        typeof entry.rank === "number" && entry.rank >= 1
          ? entry.rank
          : idx + 1;
      const earned = Math.max(1, total - rank + 1);
      const prev = this.eventLeaderboardMap.get(entry.playerId);
      const roomPlayer = this.getPlayer(entry.playerId);
      const wonRound =
        !isTie && Boolean(winnerPlayerId && entry.playerId === winnerPlayerId);
      const sessionWins =
        typeof entry.sessionWins === "number"
          ? entry.sessionWins
          : typeof this.sessionScores[entry.playerId] === "number"
            ? this.sessionScores[entry.playerId]
            : (prev?.sessionWins ?? 0) + (wonRound ? 1 : 0);

      this.eventLeaderboardMap.set(entry.playerId, {
        playerId: entry.playerId,
        username:
          roomPlayer?.username || entry.username || prev?.username || "Player",
        totalPoints: (prev?.totalPoints ?? 0) + earned,
        sessionWins,
        roundsPlayed: (prev?.roundsPlayed ?? 0) + 1,
        lastRoundPoints: earned,
        lastRank: rank,
        connected: roomPlayer
          ? roomPlayer.connected
          : Boolean(entry.connected ?? false),
      });
    });

    return this.getEventLeaderboardSnapshot();
  }

  /**
   * Returns a sorted, competition-ranked snapshot of the cumulative `eventLeaderboard`.
   * Sorts by totalPoints desc -> sessionWins desc -> roundsPlayed desc -> username asc.
   * Players tied on both totalPoints and sessionWins share the same `rank` (1, 1, 3).
   */
  getEventLeaderboardSnapshot() {
    if (this.eventLeaderboardMap.size === 0) return [];

    const entries = [];
    for (const entry of this.eventLeaderboardMap.values()) {
      if (this.isSpectatingHost(entry.playerId)) continue;
      const roomPlayer = this.getPlayer(entry.playerId);
      entries.push({
        playerId: entry.playerId,
        username: roomPlayer?.username || entry.username || "Player",
        totalPoints: entry.totalPoints ?? 0,
        sessionWins:
          roomPlayer?.sessionWins ??
          this.sessionScores[entry.playerId] ??
          entry.sessionWins ??
          0,
        roundsPlayed: entry.roundsPlayed ?? 0,
        lastRoundPoints: entry.lastRoundPoints ?? 0,
        lastRank: typeof entry.lastRank === "number" ? entry.lastRank : null,
        connected: Boolean(roomPlayer && roomPlayer.connected),
      });
    }

    const sorted = entries.sort(
      (a, b) =>
        b.totalPoints - a.totalPoints ||
        b.sessionWins - a.sessionWins ||
        b.roundsPlayed - a.roundsPlayed ||
        String(a.username || "").localeCompare(String(b.username || "")),
    );

    let rank = 1;
    return sorted.map((entry, idx) => {
      if (idx > 0) {
        const prev = sorted[idx - 1];
        if (
          entry.totalPoints !== prev.totalPoints ||
          entry.sessionWins !== prev.sessionWins
        ) {
          rank = idx + 1;
        }
      }
      return { ...entry, rank };
    });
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
      hostSpectates: this.hostSpectates,
      matchesPlayed: this.matchesPlayed,
      sessionScores: this.getSessionScoresSnapshot(),
      eventLeaderboard: this.getEventLeaderboardSnapshot(),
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
    this.eventLeaderboardMap.clear();
    for (const player of Object.values(this.players)) {
      player.clearDisconnectTimer();
    }
  }
}

Room.normalizeMode = normalizeMode;
Room.DEFAULT_MAX_PLAYERS = DEFAULT_MAX_PLAYERS;
Room.CLASSROOM_MAX_PLAYERS = CLASSROOM_MAX_PLAYERS;
Room.ALLOWED_DURATION_SECONDS = Array.from(ALLOWED_DURATION_SECONDS);
Room.sanitizeDurationSeconds = sanitizeDurationSeconds;
Room.getAllowedModesForPlayerCount = getAllowedModesForPlayerCount;
Room.isModeAllowedForPlayerCount = isModeAllowedForPlayerCount;

module.exports = Room;
