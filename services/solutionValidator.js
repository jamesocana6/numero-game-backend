/**
 * Server-authoritative solution evaluator and validator matching the frontend
 * CompuTiles/Numero tile-combination semantics (`evaluateEquationStep` & `tileChange`).
 *
 * Pure functions with zero Socket.IO dependency.
 */

const VALID_OPERATORS = new Set(["+", "-", "*", "/", "^"]);
const VALID_DIFFICULTIES = new Set(["e", "m", "h"]);
const TARGET_TOLERANCE = 1e-6;
const MIN_STEPS = 1;
const MAX_STEPS = 5;
const TILE_COUNT = 6;

/**
 * Normalizes difficulty aliases (`easy`/`normal`/`medium`/`hard` or `e`/`m`/`h`)
 * to the canonical frontend keys: `"e"`, `"m"`, or `"h"`. Defaults to `"m"`.
 */
function normalizeDifficulty(rawDifficulty) {
  if (typeof rawDifficulty !== "string") return "m";
  const cleaned = rawDifficulty.trim().toLowerCase();
  if (cleaned === "e" || cleaned === "easy") return "e";
  if (cleaned === "m" || cleaned === "normal" || cleaned === "medium") return "m";
  if (cleaned === "h" || cleaned === "hard") return "h";
  return "m";
}

/**
 * Matches frontend `checkAns({ difficulty })`: valid for `"e"`, `"m"`, or `"h"`.
 */
function checkAns({ difficulty }) {
  return VALID_DIFFICULTIES.has(difficulty);
}

/**
 * Normalizes operator symbols (`x`, `X`, `×` -> `*`; `÷` -> `/`).
 * Returns the canonical operator string or null if unsupported.
 */
function normalizeOperator(rawOp) {
  if (typeof rawOp !== "string") return null;
  const trimmed = rawOp.trim();
  if (trimmed === "x" || trimmed === "X" || trimmed === "×") return "*";
  if (trimmed === "÷") return "/";
  return VALID_OPERATORS.has(trimmed) ? trimmed : null;
}

/**
 * Rounds non-integer intermediate values to 3 decimal places, matching frontend
 * `if (tempAns % 1 !== 0) tempAns = parseFloat(tempAns).toFixed(3)`.
 */
function roundToFrontendPrecision(value) {
  if (value % 1 !== 0) {
    return Number(parseFloat(value).toFixed(3));
  }
  return value;
}

/**
 * Applies a single binary operator to `(left, right)` and rejects invalid results
 * (`NaN`, `Infinity`, `-Infinity`, division by zero).
 */
function applyOp(left, right, rawOp, { roundDecimals = true } = {}) {
  const op = normalizeOperator(rawOp);
  if (!op || !Number.isFinite(left) || !Number.isFinite(right)) {
    return null;
  }

  let result;
  switch (op) {
    case "+":
      result = parseFloat(left) + parseFloat(right);
      break;
    case "-":
      result = left - right;
      break;
    case "*":
      result = left * right;
      break;
    case "/":
      if (right === 0) return null;
      result = left / right;
      break;
    case "^":
      if (left === 0 && right < 0) return null;
      result = left ** right;
      break;
    default:
      return null;
  }

  if (Number.isNaN(result) || !Number.isFinite(result)) {
    return null;
  }

  return roundDecimals ? roundToFrontendPrecision(result) : result;
}

/**
 * Replays a sequence of validated steps against a fresh copy of the starting 6 tiles.
 * Mirrors frontend `tileChange`: writes each step result into `leftIndex` and marks
 * `rightIndex` as consumed (`"empty"` / `$invisible = true`).
 */
function replaySteps(numericTiles, normalizedSteps, roundDecimals) {
  const values = [...numericTiles];
  const active = Array(numericTiles.length).fill(true);
  let lastResult = null;

  for (let i = 0; i < normalizedSteps.length; i++) {
    const { leftIndex, rightIndex, op } = normalizedSteps[i];
    if (!active[leftIndex] || !active[rightIndex]) {
      return {
        ok: false,
        error: `Step ${i + 1} references an already consumed tile`,
      };
    }

    const result = applyOp(values[leftIndex], values[rightIndex], op, {
      roundDecimals,
    });
    if (result === null) {
      return {
        ok: false,
        error: `Step ${i + 1} produced an invalid or non-finite result`,
      };
    }

    values[leftIndex] = result;
    active[rightIndex] = false;
    lastResult = result;
  }

  return { ok: true, finalResult: lastResult };
}

/**
 * Extracts tile index from either `leftIndex`/`rightIndex` or frontend `leftId`/`rightId`.
 */
function resolveStepIndices(step) {
  const leftIndex =
    step.leftIndex !== undefined ? step.leftIndex : step.leftId;
  const rightIndex =
    step.rightIndex !== undefined ? step.rightIndex : step.rightId;
  return { leftIndex, rightIndex };
}

/**
 * Authoritatively validates a submitted sequence of 1-5 steps against a puzzle's
 * starting 6 tiles and numeric `target`.
 */
function validateSolution(tiles, target, steps, { difficulty = "m" } = {}) {
  const canonicalDifficulty = normalizeDifficulty(difficulty);
  if (!checkAns({ difficulty: canonicalDifficulty })) {
    return { valid: false, error: "Unsupported difficulty" };
  }
  if (!Array.isArray(tiles) || tiles.length !== TILE_COUNT) {
    return { valid: false, error: "Invalid puzzle tile state" };
  }
  if (!Number.isFinite(target)) {
    return { valid: false, error: "Invalid puzzle target" };
  }
  if (
    !Array.isArray(steps) ||
    steps.length < MIN_STEPS ||
    steps.length > MAX_STEPS
  ) {
    return {
      valid: false,
      error: `Solution must contain between ${MIN_STEPS} and ${MAX_STEPS} steps`,
    };
  }

  const numericTiles = tiles.map((tile) =>
    typeof tile === "object" && tile !== null ? Number(tile.value) : Number(tile),
  );
  if (!numericTiles.every((n) => Number.isFinite(n))) {
    return { valid: false, error: "Puzzle tiles contain non-numeric values" };
  }

  const normalizedSteps = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== "object") {
      return { valid: false, error: `Step ${i + 1} is malformed` };
    }

    const { leftIndex, rightIndex } = resolveStepIndices(step);
    if (
      !Number.isInteger(leftIndex) ||
      !Number.isInteger(rightIndex) ||
      leftIndex < 0 ||
      leftIndex >= TILE_COUNT ||
      rightIndex < 0 ||
      rightIndex >= TILE_COUNT
    ) {
      return {
        valid: false,
        error: `Step ${i + 1} has out-of-range tile indices`,
      };
    }

    if (leftIndex === rightIndex) {
      return {
        valid: false,
        error: `Step ${i + 1} cannot combine a tile with itself`,
      };
    }

    const normalizedOp = normalizeOperator(step.op);
    if (!normalizedOp) {
      return {
        valid: false,
        error: `Step ${i + 1} has an unsupported operator`,
      };
    }

    normalizedSteps.push({ leftIndex, rightIndex, op: normalizedOp });
  }

  // Primary check: exact frontend 3-decimal intermediate rounding
  const roundedReplay = replaySteps(numericTiles, normalizedSteps, true);
  if (!roundedReplay.ok) {
    return { valid: false, error: roundedReplay.error };
  }
  if (Math.abs(roundedReplay.finalResult - target) < TARGET_TOLERANCE) {
    return {
      valid: true,
      finalResult: roundedReplay.finalResult,
      normalizedSteps,
    };
  }

  // Fallback check: unrounded float arithmetic for repeating-decimal chains (e.g. (2 / 6) * 6 = 2)
  const exactReplay = replaySteps(numericTiles, normalizedSteps, false);
  if (
    exactReplay.ok &&
    Math.abs(exactReplay.finalResult - target) < TARGET_TOLERANCE
  ) {
    return {
      valid: true,
      finalResult: exactReplay.finalResult,
      normalizedSteps,
    };
  }

  return {
    valid: false,
    error: `Final result (${roundedReplay.finalResult}) does not equal target (${target})`,
  };
}

module.exports = {
  VALID_OPERATORS,
  VALID_DIFFICULTIES,
  TARGET_TOLERANCE,
  TILE_COUNT,
  normalizeDifficulty,
  checkAns,
  normalizeOperator,
  roundToFrontendPrecision,
  applyOp,
  validateSolution,
};
