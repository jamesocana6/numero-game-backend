const jwt = require("jsonwebtoken");
const User = require("../models/User.js");

const MAX_PLAYER_ID_LENGTH = 64;

/**
 * Parses a raw HTTP `Cookie` header string into a key/value map.
 * Used during Socket.IO handshakes since Express's cookieParser middleware does not run there.
 */
function parseCookies(cookieHeader = "") {
  const cookies = {};
  if (typeof cookieHeader !== "string" || !cookieHeader) return cookies;

  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch {
      // Keep raw value if URI decoding fails on malformed cookies
      cookies[key] = rawValue;
    }
  }
  return cookies;
}

/**
 * Validates the client-supplied persistent playerId (used to recognize a player across refreshes).
 * Falls back to the ephemeral socket.id if missing or invalid.
 */
function sanitizePlayerId(rawPlayerId, fallbackSocketId) {
  if (typeof rawPlayerId !== "string") return fallbackSocketId;
  const trimmed = rawPlayerId.trim();
  if (!trimmed || trimmed.length > MAX_PLAYER_ID_LENGTH) {
    return fallbackSocketId;
  }
  return trimmed;
}

/**
 * Verifies a JWT with the given secret and returns its user_id claim, or null if invalid/expired.
 */
function verifyTokenUserId(token, secret) {
  if (!token || !secret) return null;
  try {
    const decoded = jwt.verify(token, secret);
    return decoded?.user_id ? String(decoded.user_id) : null;
  } catch {
    return null;
  }
}

/**
 * Extracts a server-trusted MongoDB userId from the Socket.IO handshake.
 * Checks the short-lived access token (`auth.token` or `jwta` cookie) first,
 * then falls back to the 7-day `jwtr` refresh cookie if `jwta` has expired.
 */
function extractVerifiedUserId(handshake) {
  const cookies = parseCookies(handshake?.headers?.cookie);
  const accessToken = handshake?.auth?.token || cookies.jwta;

  const userIdFromAccess = verifyTokenUserId(
    accessToken,
    process.env.ACCESS_TOKEN_KEY,
  );
  if (userIdFromAccess) return userIdFromAccess;

  // Fallback to httpOnly refresh cookie if the 10-minute access token expired
  return verifyTokenUserId(cookies.jwtr, process.env.REFRESH_TOKEN_KEY);
}

/**
 * Socket.IO connection middleware that attaches server-trusted identity fields to `socket.data`:
 * - `playerId`: persistent per-tab/session ID for reconnects (falls back to `socket.id`)
 * - `userId`: verified MongoDB User _id, or null for guests
 * - `username`: account username from MongoDB when signed in, or null for guests
 *
 * Guests are always allowed to connect; invalid/missing tokens simply result in `userId = null`.
 */
async function socketAuthMiddleware(socket, next) {
  const playerId = sanitizePlayerId(socket.handshake?.auth?.playerId, socket.id);
  const userId = extractVerifiedUserId(socket.handshake);

  let username = null;
  // Guard on readyState === 1 so a disconnected DB never stalls socket handshakes
  if (userId && User.db?.readyState === 1) {
    try {
      const user = await User.findById(userId).select("username").lean();
      if (user?.username) {
        username = user.username;
      }
    } catch (err) {
      // Do not block socket connection if DB lookup fails
      console.error("socketAuth user lookup failed:", err.message);
    }
  }

  socket.data.playerId = playerId;
  socket.data.userId = userId;
  socket.data.username = username;

  return next();
}

module.exports = {
  socketAuthMiddleware,
  parseCookies,
  sanitizePlayerId,
  extractVerifiedUserId,
};
