// Entry point for make.fun's "Build the best Rubik's Cube solver"
// (rubiks-cube-solver-01-run-20261129). For every instance directory in the
// input dir, reads cube.txt (a 54-letter facelet string), solves it with the
// two-phase solver in solver.mjs, and writes solution.txt (whitespace-
// separated HTM move tokens) into the output dir.
//
// The solver is deterministic: its search budgets count search nodes, never
// the clock, and it uses no randomness, so two runs on the same input set
// produce byte-identical outputs.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initTables, moveName, solveCube } from './solver.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

initTables();
for (const id of readdirSync(I).sort()) {
  let moves: number[] = [];
  try {
    if (!statSync(join(I, id)).isDirectory()) continue;
    const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
    moves = solveCube(facelets);
  } catch {
    // A single unreadable or unsolvable instance must not fail the whole
    // run: an empty move string is valid format (it just scores no points).
    moves = [];
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}
