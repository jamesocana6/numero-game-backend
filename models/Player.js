/**
 * Represents a single participant inside a multiplayer Room, tracking their
 * identity, role, connection state, match score, and readiness.
 */
module.exports = class Player {
  constructor(
    socketId,
    username,
    userId = null,
    playerId = socketId,
    role = "player",
  ) {
    this.playerId = playerId; // Persistent ID used to match players across page refreshes
    this.socketId = socketId; // Active Socket.IO connection ID
    this.username = username;
    this.userId = userId; // Verified MongoDB User _id, or null for guests
    this.role = role; // 'host' | 'player' | 'observer' (future non-playing classroom hosts)
    this.connected = true; // False during a temporary disconnect grace window
    this.disconnectTimerId = null; // Pending grace-period timeout before removing player
    this.score = 0;
    this.sessionWins = 0; // Cumulative match wins in this room session (persists across rematches)
    this.ready = false;
  }

  /**
   * Cancels any pending disconnect grace-period timer for this player.
   */
  clearDisconnectTimer() {
    if (this.disconnectTimerId) {
      clearTimeout(this.disconnectTimerId);
      this.disconnectTimerId = null;
    }
  }

  /**
   * Resets per-match progress when starting a new game or rematch
   * (preserves `sessionWins` for the ongoing room session).
   */
  resetForMatch() {
    this.score = 0;
    this.ready = false;
  }

  /**
   * Returns a safe client-facing snapshot of the player matching frontend expectations
   * (omitting internal fields like userId and timer handles).
   */
  toPublicState() {
    return {
      playerId: this.playerId,
      socketId: this.socketId,
      username: this.username,
      role: this.role,
      score: this.score,
      sessionWins: this.sessionWins,
      ready: this.ready,
      connected: this.connected,
    };
  }
};
