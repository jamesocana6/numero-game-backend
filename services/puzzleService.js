const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  applyOp,
  validateSolution,
  normalizeDifficulty,
  TARGET_TOLERANCE,
  TILE_COUNT,
} = require("./solutionValidator");

const MAX_TARGET_VALUE = 120;
const EASY_MAX_TARGET_VALUE = 91;
const ALL_OPS = ["+", "-", "*", "/", "^"];
const EASY_OPS = ["+", "-", "*", "/"];

const DIFFICULTY_CONFIG = {
  e: {
    minTarget: 1,
    maxTarget: EASY_MAX_TARGET_VALUE,
    ops: EASY_OPS,
    stepWeights: [
      { steps: 1, weight: 0.25 },
      { steps: 2, weight: 0.75 },
    ],
    datasetFile: "abdEasy.json",
  },
  m: {
    minTarget: 1,
    maxTarget: MAX_TARGET_VALUE,
    ops: ALL_OPS,
    stepWeights: [
      { steps: 1, weight: 0.15 },
      { steps: 2, weight: 0.45 },
      { steps: 3, weight: 0.4 },
    ],
    datasetFile: "abdNormal.json",
  },
  h: {
    minTarget: 1,
    maxTarget: MAX_TARGET_VALUE,
    ops: ALL_OPS,
    stepWeights: [
      { steps: 2, weight: 0.2 },
      { steps: 3, weight: 0.3 },
      { steps: 4, weight: 0.3 },
      { steps: 5, weight: 0.2 },
    ],
    datasetFile: "abdHard.json",
  },
};

const DEFAULT_DATASET_DIR = path.join(__dirname, "..", "data");
const datasetCache = new Map();

/**
 * Matches frontend `randomNumberToMax`: returns a random integer in `1..max`
 * (clamped to `1..91` when `difficulty === "e"`).
 */
function randomNumberToMax({ max = MAX_TARGET_VALUE, difficulty } = {}) {
  const effectiveMax = difficulty === "e" ? EASY_MAX_TARGET_VALUE : max;
  return Math.floor(Math.random() * effectiveMax) + 1;
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function pickWeightedStepCount(stepWeights) {
  const r = Math.random();
  let cumulative = 0;
  for (const entry of stepWeights) {
    cumulative += entry.weight;
    if (r <= cumulative) return entry.steps;
  }
  return stepWeights[stepWeights.length - 1].steps;
}

/**
 * Shuffles an array of 6 tiles and returns both the shuffled values and an
 * `oldIndex -> newIndex` mapping so constructed solution steps stay valid.
 */
function shuffleWithIndexMap(items) {
  const indexed = items.map((value, oldIndex) => ({ value, oldIndex }));
  for (let i = indexed.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [indexed[i], indexed[j]] = [indexed[j], indexed[i]];
  }

  const shuffled = indexed.map((entry) => entry.value);
  const oldToNew = Array(items.length);
  indexed.forEach((entry, newIndex) => {
    oldToNew[entry.oldIndex] = newIndex;
  });

  return { shuffled, oldToNew };
}

/**
 * Wraps 6 tile strings in the frontend `numTileReroll` object format.
 */
function buildNumTiles(tiles) {
  return tiles.map((value, id) => ({
    id,
    value: String(value),
    $invisible: false,
  }));
}

/**
 * Returns a client-safe puzzle object without exposing the server-side `sampleSolution`.
 */
function toPublicPuzzle(puzzle) {
  if (!puzzle) return null;
  return {
    puzzleId: puzzle.puzzleId,
    target: puzzle.target,
    tiles: [...puzzle.tiles],
    numTiles: puzzle.numTiles.map((tile) => ({ ...tile })),
    difficulty: puzzle.difficulty,
  };
}

function hasOneStepSolution(tiles, target, { allowPower = true } = {}) {
  const nums = tiles.map(Number);
  const ops = allowPower ? ALL_OPS : EASY_OPS;

  for (let i = 0; i < nums.length; i++) {
    for (let j = i + 1; j < nums.length; j++) {
      const a = nums[i];
      const b = nums[j];
      for (const op of ops) {
        const ab = applyOp(a, b, op, { roundDecimals: true });
        if (ab !== null && Math.abs(ab - target) < TARGET_TOLERANCE) {
          return true;
        }
        if (op === "-" || op === "/" || op === "^") {
          const ba = applyOp(b, a, op, { roundDecimals: true });
          if (ba !== null && Math.abs(ba - target) < TARGET_TOLERANCE) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function hasAddSubTwoStepSolution(tiles, target) {
  const nums = tiles.map(Number);
  for (let i = 0; i < nums.length; i++) {
    for (let j = i + 1; j < nums.length; j++) {
      for (let k = j + 1; k < nums.length; k++) {
        const a = nums[i];
        const b = nums[j];
        const c = nums[k];
        const candidates = [
          a + b + c,
          a + b - c,
          a - b + c,
          -a + b + c,
          a - b - c,
          b - a - c,
          c - a - b,
        ];
        for (const value of candidates) {
          if (Math.abs(value - target) < TARGET_TOLERANCE) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

/**
 * Lazily loads and caches a precomputed ABD JSON dataset (`abdEasy.json`,
 * `abdNormal.json`, `abdHard.json`) from `data/` if present on disk.
 */
function loadAbdDataset(difficulty, datasetDir = DEFAULT_DATASET_DIR) {
  const config = DIFFICULTY_CONFIG[difficulty];
  if (!config) return null;

  const filePath = path.join(datasetDir, config.datasetFile);
  if (datasetCache.has(filePath)) {
    return datasetCache.get(filePath);
  }

  if (!fs.existsSync(filePath)) {
    datasetCache.set(filePath, null);
    return null;
  }

  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    datasetCache.set(filePath, parsed);
    return parsed;
  } catch (err) {
    console.error(`Failed to load ABD dataset ${filePath}:`, err.message);
    datasetCache.set(filePath, null);
    return null;
  }
}

/**
 * Generates a puzzle from a loaded ABD dataset, matching frontend `numTileReroll`.
 */
function generateFromAbdDataset(dataset, difficulty, config, previousTarget) {
  const validTargets = [];
  for (let t = config.minTarget; t <= config.maxTarget; t++) {
    const entry = dataset[String(t)];
    if (entry && Array.isArray(entry.solutions) && entry.solutions.length > 0) {
      validTargets.push(t);
    }
  }
  if (validTargets.length === 0) return null;

  const filteredTargets =
    previousTarget != null && validTargets.length > 1
      ? validTargets.filter((t) => t !== previousTarget)
      : validTargets;

  const target =
    filteredTargets[Math.floor(Math.random() * filteredTargets.length)];
  const solutions = dataset[String(target)].solutions;
  const chosen = solutions[Math.floor(Math.random() * solutions.length)];

  const rawTiles = String(chosen.numberTiles).split("");
  if (rawTiles.length !== TILE_COUNT) return null;

  const { shuffled } = shuffleWithIndexMap(rawTiles);
  return {
    puzzleId: crypto.randomUUID(),
    target,
    tiles: shuffled,
    numTiles: buildNumTiles(shuffled),
    difficulty,
    sampleSolution: {
      equation: chosen.equation || null,
      steps: null,
    },
  };
}

function tryConstructStep(leftVal, rightVal, op) {
  if (op === "*" && (leftVal === 1 || rightVal === 1)) return null;
  if (op === "/" && rightVal === 1) return null;
  if (op === "^") {
    if (
      !Number.isInteger(rightVal) ||
      rightVal < 2 ||
      rightVal > 4 ||
      leftVal === 1 ||
      leftVal === 0 ||
      Math.abs(leftVal) > 12
    ) {
      return null;
    }
  }

  const result = applyOp(leftVal, rightVal, op, { roundDecimals: true });
  if (result === null || Math.abs(result) > 500) return null;

  if (op === "/" && leftVal % rightVal !== 0) {
    const scaled = result * 1000;
    if (Math.abs(scaled - Math.round(scaled)) > 1e-6) return null;
    if (Math.abs(leftVal / rightVal - result) > 1e-6) return null;
  }
  return result;
}

/**
 * Fallback dynamic puzzle generator used when ABD JSON files are not yet present in `data/`.
 * Produces guaranteed-solvable puzzles verified by `validateSolution`.
 */
function generateDynamicPuzzle(
  difficulty,
  config,
  { previousTarget = null, stepCount = null, maxAttempts = 600 } = {},
) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const targetSteps =
      stepCount != null ? stepCount : pickWeightedStepCount(config.stepWeights);
    const coreTileCount = targetSteps + 1;

    const baseTiles = Array.from({ length: TILE_COUNT }, () => randomInt(1, 9));
    const activeNodes = [];
    for (let i = 0; i < coreTileCount; i++) {
      activeNodes.push({
        index: i,
        value: baseTiles[i],
        expr: String(baseTiles[i]),
      });
    }

    const rawSteps = [];
    let usedNonAddSub = false;
    let buildFailed = false;

    for (let s = 0; s < targetSteps; s++) {
      const posA = randomInt(0, activeNodes.length - 1);
      let posB = randomInt(0, activeNodes.length - 2);
      if (posB >= posA) posB += 1;

      const leftNode = activeNodes[posA];
      const rightNode = activeNodes[posB];

      const candidateOps = [...config.ops];
      for (let i = candidateOps.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [candidateOps[i], candidateOps[j]] = [candidateOps[j], candidateOps[i]];
      }

      let chosenOp = null;
      let nextValue = null;
      for (const op of candidateOps) {
        if (
          difficulty === "h" &&
          targetSteps === 2 &&
          s === targetSteps - 1 &&
          !usedNonAddSub &&
          (op === "+" || op === "-")
        ) {
          continue;
        }
        const computed = tryConstructStep(leftNode.value, rightNode.value, op);
        if (computed !== null) {
          chosenOp = op;
          nextValue = computed;
          break;
        }
      }

      if (chosenOp === null) {
        buildFailed = true;
        break;
      }

      if (chosenOp === "*" || chosenOp === "/" || chosenOp === "^") {
        usedNonAddSub = true;
      }

      rawSteps.push({
        leftIndex: leftNode.index,
        rightIndex: rightNode.index,
        op: chosenOp,
      });

      leftNode.value = nextValue;
      leftNode.expr = `(${leftNode.expr}${chosenOp}${rightNode.expr})`;
      activeNodes.splice(posB, 1);
    }

    if (buildFailed || activeNodes.length !== 1) continue;

    const candidateTarget = activeNodes[0].value;
    if (
      !Number.isInteger(candidateTarget) ||
      candidateTarget < config.minTarget ||
      candidateTarget > config.maxTarget ||
      candidateTarget === previousTarget
    ) {
      continue;
    }

    if (difficulty === "h") {
      if (hasOneStepSolution(baseTiles, candidateTarget, { allowPower: true })) {
        continue;
      }
      if (hasAddSubTwoStepSolution(baseTiles, candidateTarget)) {
        continue;
      }
    }

    const stringTiles = baseTiles.map(String);
    const { shuffled, oldToNew } = shuffleWithIndexMap(stringTiles);
    const remappedSteps = rawSteps.map((step) => ({
      leftIndex: oldToNew[step.leftIndex],
      rightIndex: oldToNew[step.rightIndex],
      op: step.op,
    }));

    const check = validateSolution(shuffled, candidateTarget, remappedSteps, {
      difficulty,
    });
    if (!check.valid) continue;

    return {
      puzzleId: crypto.randomUUID(),
      target: candidateTarget,
      tiles: shuffled,
      numTiles: buildNumTiles(shuffled),
      difficulty,
      sampleSolution: {
        equation: activeNodes[0].expr,
        steps: remappedSteps,
      },
    };
  }

  throw new Error(
    `Unable to generate a valid ${difficulty} puzzle after ${maxAttempts} attempts`,
  );
}

/**
 * Generates a single solvable puzzle for the requested difficulty (`"e"`, `"m"`, or `"h"`).
 * Uses ABD datasets (`data/abdEasy.json`, `data/abdNormal.json`, `data/abdHard.json`)
 * when available, falling back seamlessly to the verified dynamic generator.
 */
function generatePuzzle(
  rawDifficulty = "m",
  { previousTarget = null, datasetDir = DEFAULT_DATASET_DIR, stepCount = null } = {},
) {
  const difficulty = normalizeDifficulty(rawDifficulty);
  const config = DIFFICULTY_CONFIG[difficulty];

  if (stepCount == null) {
    const dataset = loadAbdDataset(difficulty, datasetDir);
    if (dataset) {
      const fromDataset = generateFromAbdDataset(
        dataset,
        difficulty,
        config,
        previousTarget,
      );
      if (fromDataset) return fromDataset;
    }
  }

  return generateDynamicPuzzle(difficulty, config, {
    previousTarget,
    stepCount,
  });
}

/**
 * Generates a batch of `count` puzzles while avoiding consecutive duplicate targets.
 */
function generatePuzzleBatch(
  count,
  rawDifficulty = "m",
  { lastTarget = null, puzzleGenerator = generatePuzzle } = {},
) {
  const difficulty = normalizeDifficulty(rawDifficulty);
  const batch = [];
  let previousTarget = lastTarget;

  for (let i = 0; i < count; i++) {
    const puzzle = puzzleGenerator(difficulty, { previousTarget });
    batch.push(puzzle);
    previousTarget = puzzle.target;
  }

  return batch;
}

module.exports = {
  MAX_TARGET_VALUE,
  EASY_MAX_TARGET_VALUE,
  DIFFICULTY_CONFIG,
  randomNumberToMax,
  shuffleWithIndexMap,
  buildNumTiles,
  toPublicPuzzle,
  generatePuzzle,
  generatePuzzleBatch,
};
