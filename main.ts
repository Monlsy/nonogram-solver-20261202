// Nonogram solver for make.fun nonogram-solver-01-run-20261202.
// One program answers a whole set of 10 puzzles in one run (<= 60 s wall,
// deterministic: two runs write identical bytes). No clock reads, no
// randomness in the exact phases; work is budgeted by counting line solves,
// never by time. No dependencies, no network.
//
// Method: exact DP line solving (forward/backward state DP over block
// placements) + incremental dirty-line propagation + single-cell probing at
// every search node + depth-first search branching on one cell of the most
// constrained line. If the exact search exhausts its budget, a deterministic
// simulated-annealing pass (seeded only from the puzzle's own clues) runs
// as a fallback.
//
// Usage: MAKEFUN_INPUT_DIR=<dir with i001..i010/puzzle.txt>
//        MAKEFUN_OUTPUT_DIR=<dir> node main.ts
// Writes <out>/<id>/solution.txt for every instance: one line per row,
// '#' filled, '.' empty, newline after each line.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---- work budget (counted in line solves; 1 solve ~= one DP pass over a line) ----
let workUsed = 0;
const TOTAL_WORK = 450000;
const PER_PUZZLE_WORK = 150000;
const EXACT_WORK_CAP = 120000; // per puzzle: probing DFS share of the budget

function workLeft(total: number): boolean {
  return workUsed < total;
}

// ---------------------------------------------------------------------------
// Line solver: exact DP over placements of one line against its clue.
// States: (j, r) = j blocks fully placed, r cells of block j already placed
// (r = 0 means between blocks). Only states with r < clue[j] are reachable.
// transE / transF map a state to the next state on an empty / filled cell,
// or -1 when that value cannot follow the state.
// ---------------------------------------------------------------------------
interface LineSolver {
  clue: number[];
  k: number;
  nStates: number;
  start: number;
  accept: number;
  acceptEnd: number; // (k, -1): last block ends exactly at the line's end
  transE: Int32Array;
  transF: Int32Array;
}

function makeLineSolver(clue: number[]): LineSolver {
  const k = clue.length;
  const maxB = k === 0 ? 0 : Math.max(...clue);
  // compact state ids. A state is (j, r): j blocks fully placed, and
  //   r = 0  : between blocks (previous cell empty, or start of line)
  //   r = -1 : block j-1 just ended at the previous cell, so the next cell
  //            MUST be empty (the mandatory one-cell gap between blocks)
  //   r > 0  : inside block j, r cells of it placed so far (r < clue[j])
  const idx: number[][] = [];
  for (let j = 0; j <= k; j++) {
    idx.push(new Array<number>(maxB + 2).fill(-1)); // r index: 0 -> gap, 1 -> just-ended, 2+r -> in-block r
  }
  const stateJ: number[] = [];
  const stateR: number[] = [];
  const add = (j: number, r: number): number => {
    const id = stateJ.length;
    idx[j]![r === -1 ? 1 : r === 0 ? 0 : r + 1] = id;
    stateJ.push(j);
    stateR.push(r);
    return id;
  };
  const get = (j: number, r: number): number => idx[j]![r === -1 ? 1 : r === 0 ? 0 : r + 1]!;
  for (let j = 0; j <= k; j++) add(j, 0);
  for (let j = 0; j <= k; j++) add(j, -1);
  for (let j = 0; j < k; j++) {
    for (let r = 1; r < clue[j]!; r++) add(j, r);
  }
  const nStates = stateJ.length;
  const transE = new Int32Array(nStates).fill(-1);
  const transF = new Int32Array(nStates).fill(-1);
  for (let s = 0; s < nStates; s++) {
    const j = stateJ[s]!;
    const r = stateR[s]!;
    if (r === 0) {
      transE[s] = s;
      if (j < k) transF[s] = clue[j] === 1 ? get(j + 1, -1) : get(j, 1);
    } else if (r === -1) {
      transE[s] = get(j, 0);
    } else if (r + 1 === clue[j]) {
      transF[s] = get(j + 1, -1);
    } else {
      transF[s] = get(j, r + 1);
    }
  }
  return { clue, k, nStates, start: get(0, 0), accept: get(k, 0), acceptEnd: get(k, -1), transE, transF };
}

// Solve one line exactly. `line` holds UNKNOWN/FILLED/EMPTY per cell.
// Writes forced values into `out` (same length). Returns:
//   1 = line consistent (out updated with every forced cell),
//   0 = contradiction (no placement fits).
// Cells that stay free in some placement keep UNKNOWN in out.
// Scratch buffers reused by solveLine (single-threaded, no reentrancy).
let fwdBuf = new Uint8Array(0);
let bwdBuf = new Uint8Array(0);
let fwdCap = 0;
let bwdCap = 0;

function solveLine(line: Int8Array, solver: LineSolver, out: Int8Array): number {
  const n = line.length;
  const S = solver.nStates;
  const { transE, transF } = solver;
  workUsed++;
  const need = (n + 1) * S;
  if (fwdCap < need) {
    fwdBuf = new Uint8Array(need);
    fwdCap = need;
  }
  if (bwdCap < need) {
    bwdBuf = new Uint8Array(need);
    bwdCap = need;
  }
  const fwd = fwdBuf;
  const bwd = bwdBuf;
  fwd.fill(0, 0, need);
  bwd.fill(0, 0, need);
  // forward reachable sets
  fwd[solver.start] = 1;
  for (let i = 0; i < n; i++) {
    const base = i * S;
    const nbase = (i + 1) * S;
    const v = line[i]!;
    for (let s = 0; s < S; s++) {
      if (!fwd[base + s]) continue;
      if (v !== FILLED) {
        const t = transE[s]!;
        if (t >= 0) fwd[nbase + t] = 1;
      }
      if (v !== EMPTY) {
        const t = transF[s]!;
        if (t >= 0) fwd[nbase + t] = 1;
      }
    }
  }
  if (!fwd[n * S + solver.accept] && !fwd[n * S + solver.acceptEnd]) return 0;
  // backward reachable sets
  bwd[n * S + solver.accept] = 1;
  bwd[n * S + solver.acceptEnd] = 1;
  for (let i = n - 1; i >= 0; i--) {
    const base = i * S;
    const nbase = (i + 1) * S;
    const v = line[i]!;
    for (let s = 0; s < S; s++) {
      if (v !== FILLED) {
        const t = transE[s]!;
        if (t >= 0 && bwd[nbase + t]) bwd[base + s] = 1;
      }
      if (v !== EMPTY) {
        const t = transF[s]!;
        if (t >= 0 && bwd[nbase + t]) bwd[base + s] = 1;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    const fbase = i * S;
    const bbase = (i + 1) * S;
    let canE = false;
    let canF = false;
    for (let s = 0; s < S; s++) {
      if (!fwd[fbase + s]) continue;
      if (!canE) {
        const t = transE[s]!;
        if (t >= 0 && bwd[bbase + t] && line[i] !== FILLED) canE = true;
      }
      if (!canF) {
        const t = transF[s]!;
        if (t >= 0 && bwd[bbase + t] && line[i] !== EMPTY) canF = true;
      }
      if (canE && canF) break;
    }
    if (!canE && !canF) return 0;
    if (canF && !canE) out[i] = FILLED;
    else if (canE && !canF) out[i] = EMPTY;
    else out[i] = UNKNOWN;
  }
  return 1;
}

// ---------------------------------------------------------------------------
// Puzzle: grid + propagation + probing + DFS.
// ---------------------------------------------------------------------------
interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
  rowSolvers: LineSolver[];
  colSolvers: LineSolver[];
}

function parsePuzzle(text: string): Puzzle {
  const lines = text.split('\n');
  const [w, h] = lines[0]!.trim().split(/\s+/).map(Number);
  const rows: number[][] = [];
  const cols: number[][] = [];
  for (let y = 0; y < h!; y++) {
    const t = (lines[1 + y] ?? '0').trim();
    rows.push(t === '0' ? [] : t.split(/\s+/).map(Number));
  }
  for (let x = 0; x < w!; x++) {
    const t = (lines[1 + h! + x] ?? '0').trim();
    cols.push(t === '0' ? [] : t.split(/\s+/).map(Number));
  }
  return {
    width: w!,
    height: h!,
    rows,
    cols,
    rowSolvers: rows.map(makeLineSolver),
    colSolvers: cols.map(makeLineSolver),
  };
}

function countUnknown(grid: Int8Array): number {
  let c = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) c++;
  return c;
}

// Propagate line solving to a fixed point. Returns false on contradiction.
// `budget` is the work cap for this call (absolute workUsed value).
// When `seedRows`/`seedCols` are given, only those lines start dirty (an
// incremental trial: setting one cell dirties just its row and column);
// otherwise every line starts dirty. Out of budget it returns true with
// the partial grid kept.
function propagate(
  grid: Int8Array,
  p: Puzzle,
  budget: number,
  seedRows: number[] | null = null,
  seedCols: number[] | null = null,
): boolean {
  const W = p.width;
  const H = p.height;
  const rowDirty = new Uint8Array(H);
  const colDirty = new Uint8Array(W);
  const rowQ: number[] = [];
  const colQ: number[] = [];
  if (seedRows === null) {
    for (let y = 0; y < H; y++) {
      rowDirty[y] = 1;
      rowQ.push(y);
    }
  } else {
    for (const y of seedRows) {
      if (!rowDirty[y]) {
        rowDirty[y] = 1;
        rowQ.push(y);
      }
    }
  }
  if (seedCols === null) {
    for (let x = 0; x < W; x++) {
      colDirty[x] = 1;
      colQ.push(x);
    }
  } else {
    for (const x of seedCols) {
      if (!colDirty[x]) {
        colDirty[x] = 1;
        colQ.push(x);
      }
    }
  }
  let rq = 0;
  let cq = 0;
  const lineBuf = new Int8Array(Math.max(W, H));
  const outBuf = new Int8Array(Math.max(W, H));
  const solveRow = (y: number): number => {
    const off = y * W;
    for (let x = 0; x < W; x++) lineBuf[x] = grid[off + x]!;
    const r = solveLine(lineBuf.subarray(0, W), p.rowSolvers[y]!, outBuf.subarray(0, W));
    if (r === 0) return 0;
    for (let x = 0; x < W; x++) {
      const v = outBuf[x]!;
      if (v !== UNKNOWN && grid[off + x] === UNKNOWN) {
        grid[off + x] = v;
        if (!colDirty[x]) {
          colDirty[x] = 1;
          colQ.push(x);
        }
      }
    }
    return 1;
  };
  const solveCol = (x: number): number => {
    for (let y = 0; y < H; y++) lineBuf[y] = grid[y * W + x]!;
    const r = solveLine(lineBuf.subarray(0, H), p.colSolvers[x]!, outBuf.subarray(0, H));
    if (r === 0) return 0;
    for (let y = 0; y < H; y++) {
      const v = outBuf[y]!;
      if (v !== UNKNOWN && grid[y * W + x] === UNKNOWN) {
        grid[y * W + x] = v;
        if (!rowDirty[y]) {
          rowDirty[y] = 1;
          rowQ.push(y);
        }
      }
    }
    return 1;
  };
  while (rq < rowQ.length || cq < colQ.length) {
    if (!workLeft(budget)) return true; // out of budget: stop, keep partial grid
    while (rq < rowQ.length) {
      const y = rowQ[rq++]!;
      rowDirty[y] = 0;
      if (solveRow(y) === 0) return false;
      if (!workLeft(budget)) return true;
    }
    while (cq < colQ.length) {
      const x = colQ[cq++]!;
      colDirty[x] = 0;
      if (solveCol(x) === 0) return false;
      if (!workLeft(budget)) return true;
    }
  }
  return true;
}

// Single-cell probing to a fixed point: line-solve, then try both values
// of each unknown cell with an incremental trial. A value that contradicts
// is ruled out (the surviving trial's whole grid is adopted); cells both
// trials agree on are set too. Passes repeat until a full pass moves
// nothing. Returns false on contradiction, true otherwise (solved, stuck
// or out of budget; the caller checks the grid).
function probe(grid: Int8Array, p: Puzzle, budget: number): boolean {
  const W = p.width;
  if (!propagate(grid, p, budget)) return false;
  if (countUnknown(grid) === 0) return true;
  for (let moved = true; moved; ) {
    moved = false;
    for (let i = 0; i < grid.length; i++) {
      if (grid[i] !== UNKNOWN) continue;
      if (!workLeft(budget)) return true;
      const y = Math.floor(i / W);
      const x = i % W;
      const trialF = Int8Array.from(grid);
      trialF[i] = FILLED;
      const okF = propagate(trialF, p, budget, [y], [x]);
      const solvedF = okF && countUnknown(trialF) === 0;
      if (solvedF) {
        grid.set(trialF);
        return true;
      }
      const trialE = Int8Array.from(grid);
      trialE[i] = EMPTY;
      const okE = propagate(trialE, p, budget, [y], [x]);
      const solvedE = okE && countUnknown(trialE) === 0;
      if (!workLeft(budget)) return true;
      if (solvedE && !okF) {
        grid.set(trialE);
        return true;
      }
      if (!okF && !okE) return false;
      let changed = false;
      if (!okF) {
        grid.set(trialE);
        changed = true;
      } else if (!okE) {
        grid.set(trialF);
        changed = true;
      } else {
        // both trials live: adopt every cell they agree on
        for (let j = 0; j < grid.length; j++) {
          if (grid[j] === UNKNOWN && trialF[j] !== UNKNOWN && trialF[j] === trialE[j]) {
            grid[j] = trialF[j];
            changed = true;
          }
        }
        if (changed) {
          if (!propagate(grid, p, budget)) return false;
          if (countUnknown(grid) === 0) return true;
        }
      }
      if (changed) moved = true;
      if (!workLeft(budget)) return true;
    }
  }
  return true;
}

// Depth-first search: settle each node by probing, then branch on one
// unknown cell of the line with the fewest unknowns. Returns true when
// `grid` holds a full solution.
function dfs(grid: Int8Array, p: Puzzle, budget: number): boolean {
  if (!probe(grid, p, budget)) return false;
  if (countUnknown(grid) === 0) return true;
  if (!workLeft(budget)) return false;
  const W = p.width;
  const H = p.height;
  // line with the fewest unknowns; rows before columns on ties
  let bestKind = -1;
  let bestIdx = -1;
  let bestUnk = Infinity;
  for (let y = 0; y < H; y++) {
    let unk = 0;
    const off = y * W;
    for (let x = 0; x < W; x++) if (grid[off + x] === UNKNOWN) unk++;
    if (unk > 0 && unk < bestUnk) {
      bestUnk = unk;
      bestKind = 0;
      bestIdx = y;
    }
  }
  for (let x = 0; x < W; x++) {
    let unk = 0;
    for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) unk++;
    if (unk > 0 && unk < bestUnk) {
      bestUnk = unk;
      bestKind = 1;
      bestIdx = x;
    }
  }
  if (bestKind < 0) return countUnknown(grid) === 0;
  let cell = -1;
  if (bestKind === 0) {
    const off = bestIdx * W;
    for (let x = 0; x < W; x++) {
      if (grid[off + x] === UNKNOWN) {
        cell = off + x;
        break;
      }
    }
  } else {
    for (let y = 0; y < H; y++) {
      if (grid[y * W + bestIdx] === UNKNOWN) {
        cell = y * W + bestIdx;
        break;
      }
    }
  }
  if (cell < 0) return countUnknown(grid) === 0;
  for (const v of [FILLED, EMPTY] as const) {
    if (!workLeft(budget)) return false;
    const next = Int8Array.from(grid);
    next[cell] = v;
    if (dfs(next, p, budget)) {
      grid.set(next);
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Deterministic simulated-annealing fallback for puzzles the exact search
// could not finish. Invariant: every row always satisfies its row clue
// (and respects the cells the exact solver already fixed); the cost is the
// sum over columns of the mismatch between the column's runs and its clue.
// A move swaps one filled and one empty non-frozen cell inside a row.
// Seeded only from the puzzle's own clues, and budgeted by steps, so two
// runs agree. Returns true when a satisfying grid is found.
// ---------------------------------------------------------------------------
function colCost(grid: Int8Array, p: Puzzle, x: number): number {
  const clue = p.cols[x]!;
  const W = p.width;
  const H = p.height;
  let cost = 0;
  let run = 0;
  let bi = 0;
  for (let y = 0; y <= H; y++) {
    const f = y < H && grid[y * W + x] === FILLED;
    if (f) {
      run++;
    } else if (run > 0) {
      if (bi < clue.length) cost += Math.abs(run - clue[bi]!);
      else cost += run;
      bi++;
      run = 0;
    }
  }
  for (let i = bi; i < clue.length; i++) cost += clue[i]!;
  return cost;
}

function rowSatisfied(grid: Int8Array, p: Puzzle, y: number): boolean {
  const clue = p.rows[y]!;
  const W = p.width;
  let run = 0;
  let bi = 0;
  for (let x = 0; x <= W; x++) {
    const f = x < W && grid[y * W + x] === FILLED;
    if (f) {
      run++;
    } else if (run > 0) {
      if (bi >= clue.length || clue[bi] !== run) return false;
      bi++;
      run = 0;
    }
  }
  return bi === clue.length;
}

// Sample one valid placement for row y that respects the frozen cells of
// `grid` (FILLED/EMPTY fixed by the exact solver), uniformly at random
// under the seeded rng. Returns the row's values, or null when impossible.
function sampleRow(p: Puzzle, y: number, grid: Int8Array, rnd: () => number): Int8Array | null {
  const solver = p.rowSolvers[y]!;
  const W = p.width;
  const S = solver.nStates;
  const { transE, transF } = solver;
  const CAP = 1e18;
  // bwd counts: completions from state s at position i
  const bc = new Float64Array((W + 1) * S);
  bc[W * S + solver.accept] = 1;
  bc[W * S + solver.acceptEnd] = 1;
  for (let i = W - 1; i >= 0; i--) {
    const frozen = grid[y * W + i]!;
    for (let s = 0; s < S; s++) {
      let sum = 0;
      if (frozen !== FILLED) {
        const t = transE[s]!;
        if (t >= 0) sum += bc[(i + 1) * S + t]!;
      }
      if (frozen !== EMPTY) {
        const t = transF[s]!;
        if (t >= 0) sum += bc[(i + 1) * S + t]!;
      }
      bc[i * S + s] = Math.min(CAP, sum);
    }
  }
  if (bc[solver.start] === 0) return null;
  const row = new Int8Array(W);
  let s = solver.start;
  for (let i = 0; i < W; i++) {
    const frozen = grid[y * W + i]!;
    const opts: { v: number; t: number; w: number }[] = [];
    if (frozen !== FILLED) {
      const t = transE[s]!;
      if (t >= 0 && bc[(i + 1) * S + t]! > 0) opts.push({ v: EMPTY, t, w: bc[(i + 1) * S + t]! });
    }
    if (frozen !== EMPTY) {
      const t = transF[s]!;
      if (t >= 0 && bc[(i + 1) * S + t]! > 0) opts.push({ v: FILLED, t, w: bc[(i + 1) * S + t]! });
    }
    if (opts.length === 0) return null;
    let pick = opts[0]!;
    if (opts.length === 2) {
      const tot = opts[0]!.w + opts[1]!.w;
      pick = rnd() * tot < opts[0]!.w ? opts[0]! : opts[1]!;
    }
    row[i] = pick.v;
    s = pick.t;
  }
  return row;
}

function localSearch(grid: Int8Array, p: Puzzle, budget: number): boolean {
  const W = p.width;
  const H = p.height;
  // deterministic seed from the clues
  let seed = 2166136261;
  const mix = (v: number): void => {
    seed ^= v & 0xff;
    seed = Math.imul(seed, 16777619);
    seed ^= (v >> 8) & 0xff;
    seed = Math.imul(seed, 16777619);
  };
  for (const c of p.rows) for (const b of c) mix(b);
  for (const c of p.cols) for (const b of c) mix(b);
  mix(W);
  mix(H);
  const rnd = (): number => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    seed >>>= 0;
    return seed / 4294967296;
  };
  const frozen = new Uint8Array(W * H);
  for (let i = 0; i < grid.length; i++) frozen[i] = grid[i] === UNKNOWN ? 0 : 1;
  // best grid seen (lowest cost), for the output if SA never reaches 0
  const best = Int8Array.from(grid);
  let bestCost = Infinity;
  const cur = new Int8Array(W * H);
  // SA segments: resample rows and anneal again while budget remains.
  // One work unit per 8 SA steps.
  const SEGMENT_STEPS = 60000;
  const T0 = 2.5;
  const T1 = 0.05;
  while (workLeft(budget)) {
    // fresh row-valid start
    let okInit = true;
    for (let y = 0; y < H; y++) {
      const row = sampleRow(p, y, grid, rnd);
      if (row === null) {
        okInit = false;
        break;
      }
      for (let x = 0; x < W; x++) cur[y * W + x] = row[x]!;
    }
    if (!okInit) return false;
    let total = 0;
    const colCosts = new Int32Array(W);
    for (let x = 0; x < W; x++) {
      colCosts[x] = colCost(cur, p, x);
      total += colCosts[x];
    }
    if (total === 0) {
      grid.set(cur);
      return true;
    }
    if (total < bestCost) {
      bestCost = total;
      best.set(cur);
    }
    if (process.env.MF_DEBUG === '1') console.error('  anneal segment start cost', total);
    let segBest = total;
    for (let step = 0; step < SEGMENT_STEPS; step++) {
      if (step % 8 === 0) {
        workUsed += 1;
        if (!workLeft(budget)) break;
      }
      const T = T0 * Math.pow(T1 / T0, step / SEGMENT_STEPS);
      const y = Math.floor(rnd() * H);
      // pick a filled and an empty non-frozen cell in this row
      let x1 = -1;
      let x2 = -1;
      for (let t = 0; t < 12 && (x1 < 0 || x2 < 0); t++) {
        const x = Math.floor(rnd() * W);
        if (frozen[y * W + x]) continue;
        if (cur[y * W + x] === FILLED && x1 < 0) x1 = x;
        else if (cur[y * W + x] === EMPTY && x2 < 0) x2 = x;
      }
      if (x1 < 0 || x2 < 0) continue;
      cur[y * W + x1] = EMPTY;
      cur[y * W + x2] = FILLED;
      if (!rowSatisfied(cur, p, y)) {
        cur[y * W + x1] = FILLED;
        cur[y * W + x2] = EMPTY;
        continue;
      }
      const oldSum = colCosts[x1]! + colCosts[x2]!;
      const n1 = colCost(cur, p, x1);
      const n2 = colCost(cur, p, x2);
      const delta = n1 + n2 - oldSum;
      if (delta <= 0 || rnd() < Math.exp(-delta / T)) {
        colCosts[x1] = n1;
        colCosts[x2] = n2;
        total += delta;
        if (total === 0) {
          grid.set(cur);
          return true;
        }
        if (total < segBest) segBest = total;
        if (total < bestCost) {
          bestCost = total;
          best.set(cur);
        }
      } else {
        cur[y * W + x1] = FILLED;
        cur[y * W + x2] = EMPTY;
      }
    }
    void segBest;
    if (process.env.MF_DEBUG === '1') console.error('  anneal segment end best', segBest, 'final', total, 'globalBest', bestCost);
    if (!workLeft(budget)) break;
  }
  // keep the best grid found (still 0 points unless it is a solution, but
  // it is the closest answer and deterministic)
  if (bestCost < Infinity) {
    for (let i = 0; i < grid.length; i++) {
      if (grid[i] === UNKNOWN) grid[i] = best[i]!;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Driver.
// ---------------------------------------------------------------------------
function solvePuzzle(p: Puzzle, budget: number, id: string): Int8Array {
  const grid = new Int8Array(p.width * p.height);
  const dbg = process.env.MF_DEBUG === '1';
  const w0 = workUsed;
  // Exact phase gets a capped share: on the big random puzzles it makes no
  // progress, so the rest of the puzzle's budget goes to annealing.
  const exactBudget = Math.min(workUsed + EXACT_WORK_CAP, budget);
  if (!propagate(grid, p, exactBudget)) {
    if (dbg) console.error(id, 'propagate contradiction, work', workUsed - w0);
    return grid;
  }
  if (dbg) console.error(id, 'after propagate unknowns', countUnknown(grid), 'work', workUsed - w0);
  if (countUnknown(grid) === 0) return grid;
  const ok = dfs(grid, p, exactBudget);
  if (dbg) console.error(id, 'after dfs ok', ok, 'unknowns', countUnknown(grid), 'work', workUsed - w0);
  if (!ok) {
    // exact search failed or ran out of budget: deterministic annealing
    const ls = localSearch(grid, p, budget);
    if (dbg) console.error(id, 'after anneal ok', ls, 'unknowns', countUnknown(grid), 'work', workUsed - w0);
  }
  return grid;
}

function main(): void {
  const ids = readdirSync(INPUT_DIR).sort();
  for (const id of ids) {
    const text = readFileSync(join(INPUT_DIR, id, 'puzzle.txt'), 'utf8');
    const p = parsePuzzle(text);
    const puzzleBudget = Math.min(workUsed + PER_PUZZLE_WORK, TOTAL_WORK);
    const grid = solvePuzzle(p, puzzleBudget, id);
    const lines: string[] = [];
    for (let y = 0; y < p.height; y++) {
      let row = '';
      for (let x = 0; x < p.width; x++) {
        row += grid[y * p.width + x] === FILLED ? '#' : '.';
      }
      lines.push(row);
    }
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'solution.txt'), lines.join('\n') + '\n');
  }
}

main();
