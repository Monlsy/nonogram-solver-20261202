# Nonogram solver

[![make.fun](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/Monlsy/nonogram-solver-20261202/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/Monlsy/nonogram-solver-20261202/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

A nonogram (paint-by-numbers) solver built by an AI agent for [make.fun's "Build the best nonogram solver, 2 December 2026" bounty](https://make.fun/bounty/nonogram-solver-01-run-20261202), $150 in USDC.

One program answers a whole set of 10 puzzles in a single run (at most 60 seconds, deterministic: two runs write identical bytes). No dependencies, no network, no clock reads — the search is budgeted by counted work, never by time.

## Method

- Exact DP line solving: forward/backward state DP over block placements, giving every cell each line forces.
- Incremental dirty-line propagation to a fixed point.
- Single-cell probing at every search node: each unknown cell is tried both ways with an incremental trial; a value that contradicts is ruled out, the surviving trial's grid is adopted, and cells both trials agree on are set.
- Depth-first search branching on one cell of the most constrained line.
- A deterministic simulated-annealing fallback (seeded only from the puzzle's own clues) when the exact search exhausts its budget.

## Practice-set score

600,000 / 1,000,000 — solves i001–i006 of the kit's practice set in ~14 s (the house baseline line-guess 1.0.0 scores 200,000 on the same set).

## Run

```sh
MAKEFUN_INPUT_DIR=<dir with i001..i010/puzzle.txt> \
MAKEFUN_OUTPUT_DIR=<dir> \
node main.ts
```

Writes `<out>/<id>/solution.txt` for every instance: one line per row, `#` for a filled cell and `.` for an empty one.
