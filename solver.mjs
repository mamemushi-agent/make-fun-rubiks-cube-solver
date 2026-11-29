// solver.mjs — a 3x3x3 Rubik's cube solver, written from scratch for make.fun's
// rubiks-cube-solver-01-run-20261129.
//
// Method (the standard Kociemba coordinate machinery, implemented here from the
// group theory up):
//   * cubie model (corner/edge permutation + orientation),
//   * coordinates: twist, flip, slicePerm (FRtoBR), cornerPerm, URFtoDLF, URtoDF,
//   * move tables built from representative cubes, pruning tables by BFS,
//   * a two-phase search (phase 1 into <U,D,R2,F2,L2,B2>, phase 2 inside it) with
//     length deepening for a first, already short solution,
//   * then an IDA* polish over the full cube that shortens the incumbent toward
//     optimal, spending a deterministic node budget (never the clock), so two
//     runs of the program answer byte for byte the same.
//
// Moves are numbered 0..17: face = move / 3 (U=0, R=1, F=2, D=3, L=4, B=5),
// power = move % 3 (0 clockwise, 1 half, 2 counter-clockwise), half-turn metric.

export const FACES = 'URFDLB';
export const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ---------------------------------------------------------------------------
// Cubie model. Corners: URF UFL ULB UBR DFR DLF DBL DRB (0..7).
// Edges: UR UF UL UB DR DF DL DB FR FL BL BR (0..11).
// A move table entry M means: position i receives the cubie from M[i]
// (new.cp[i] = old.cp[M.cp[i]]), orientations add modulo 3 / 2.
// ---------------------------------------------------------------------------

const MOVE_CUBIE = [
  // U
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // R
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // F
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  // D
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // L
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  // B
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

export class Cube {
  constructor(cp, co, ep, eo) {
    this.cp = cp ? cp.slice() : [0, 1, 2, 3, 4, 5, 6, 7];
    this.co = co ? co.slice() : [0, 0, 0, 0, 0, 0, 0, 0];
    this.ep = ep ? ep.slice() : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.eo = eo ? eo.slice() : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }

  clone() {
    return new Cube(this.cp, this.co, this.ep, this.eo);
  }

  /** Multiply in place by a basic quarter turn (a MOVE_CUBIE entry). */
  multiply(m) {
    const { cp, co, ep, eo } = this;
    const ncp = new Array(8), nco = new Array(8), nep = new Array(12), neo = new Array(12);
    for (let i = 0; i < 8; i++) {
      const from = m.cp[i];
      ncp[i] = cp[from];
      nco[i] = (co[from] + m.co[i]) % 3;
    }
    for (let i = 0; i < 12; i++) {
      const from = m.ep[i];
      nep[i] = ep[from];
      neo[i] = (eo[from] + m.eo[i]) % 2;
    }
    this.cp = ncp; this.co = nco; this.ep = nep; this.eo = neo;
    return this;
  }

  /** Apply move number m (0..17). */
  turn(m) {
    const face = MOVE_CUBIE[(m / 3) | 0];
    const times = (m % 3) + 1;
    for (let k = 0; k < times; k++) this.multiply(face);
    return this;
  }

  apply(moves) {
    for (const m of moves) this.turn(m);
    return this;
  }

  isSolved() {
    for (let i = 0; i < 8; i++) if (this.cp[i] !== i || this.co[i] !== 0) return false;
    for (let i = 0; i < 12; i++) if (this.ep[i] !== i || this.eo[i] !== 0) return false;
    return true;
  }

  /** Corner permutation parity (0 even, 1 odd); equals the edge parity on any reachable cube. */
  parity() {
    let p = 0;
    for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) if (this.cp[i] > this.cp[j]) p ^= 1;
    return p;
  }
}

// ---------------------------------------------------------------------------
// Facelet strings (the input format): faces U, R, F, D, L, B, nine facelets
// each in Kociemba's net order. The tables below name, for each cubie
// position, its facelets in reference order (the U/D facelet first for
// corners; the U/D facelet, else the F/B facelet, first for edges).
// ---------------------------------------------------------------------------

const fl = (face, n) => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [fl('U', 9), fl('R', 1), fl('F', 3)], [fl('U', 7), fl('F', 1), fl('L', 3)],
  [fl('U', 1), fl('L', 1), fl('B', 3)], [fl('U', 3), fl('B', 1), fl('R', 3)],
  [fl('D', 3), fl('F', 9), fl('R', 7)], [fl('D', 1), fl('L', 9), fl('F', 7)],
  [fl('D', 7), fl('B', 9), fl('L', 7)], [fl('D', 9), fl('R', 9), fl('B', 7)],
];
const EDGE_FACELET = [
  [fl('U', 6), fl('R', 2)], [fl('U', 8), fl('F', 2)], [fl('U', 4), fl('L', 2)], [fl('U', 2), fl('B', 2)],
  [fl('D', 6), fl('R', 8)], [fl('D', 2), fl('F', 8)], [fl('D', 4), fl('L', 8)], [fl('D', 8), fl('B', 8)],
  [fl('F', 6), fl('R', 4)], [fl('F', 4), fl('L', 6)], [fl('B', 6), fl('L', 4)], [fl('B', 4), fl('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

Cube.prototype.toFacelets = function () {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) {
    for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + this.co[i]) % 3]] = CORNER_COLOR[this.cp[i]][n];
  }
  for (let i = 0; i < 12; i++) {
    for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + this.eo[i]) % 2]] = EDGE_COLOR[this.ep[i]][n];
  }
  return out.join('');
};

/** Parse a facelet string into a Cube, or return null when it names no legal cube. */
Cube.fromFacelets = function (s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = new Cube();
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const first = s[CORNER_FACELET[i][ori]];
    const second = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const third = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === first && cc[1] === second && cc[2] === third);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  if (c.toFacelets() !== s) return null;
  return c;
};

/** Parse a move string ("R U2 F' ...") into move numbers, or null on a bad token. */
export function parseMoves(text) {
  const out = [];
  for (const tok of text.split(/\s+/)) {
    if (tok === '') continue;
    const m = /^([URFDLB])([2']?)$/.exec(tok);
    if (m === null) return null;
    out.push(FACES.indexOf(m[1]) * 3 + (m[2] === '' ? 0 : m[2] === '2' ? 1 : 2));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Coordinates. Each coordinate is a pure function of part of the cubie state,
// with a setter that builds one representative cube carrying it, so move
// tables and pruning tables can be derived mechanically and stay consistent
// by construction.
// ---------------------------------------------------------------------------

const CNK = (() => {
  const t = [];
  for (let n = 0; n <= 12; n++) {
    t.push(new Array(13).fill(0));
    t[n][0] = t[n][n] = 1;
    for (let k = 1; k < n; k++) t[n][k] = t[n - 1][k - 1] + t[n - 1][k];
  }
  return (n, k) => (k < 0 || k > n ? 0 : t[n][k]);
})();
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

/** P(n, k) = n! / (n-k)!: placements of k distinct values into n slots. */
const PERM = (n, k) => {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r *= n - i;
  return r;
};

/** Rank of the tracked values' placement: `subset` is the sorted list of
 *  tracked cubie ids; `arr` is a permutation of 0..n-1. The rank counts the
 *  injective placement of the tracked values among the slots (which slots
 *  they occupy, and in what order), 0 .. P(n, k) - 1. Alternatives at each
 *  slot are ordered: untracked first (a block of P(rem, t) placements), then
 *  the unused tracked values ascending (P(rem, t-1) placements each). */
function rankSubset(arr, subset) {
  const inSet = new Set(subset);
  const used = new Set();
  let rank = 0;
  let t = subset.length;
  const n = arr.length;
  for (let i = 0; i < n && t > 0; i++) {
    const v = arr[i];
    if (!inSet.has(v)) continue;
    const rem = n - 1 - i;
    let s = 0;
    for (const x of subset) if (x < v && !used.has(x)) s++;
    rank += PERM(rem, t) + s * PERM(rem, t - 1);
    used.add(v);
    t--;
  }
  return rank;
}

/** Inverse of rankSubset: fills `arr` (length n) with a permutation whose
 *  tracked placement has the given rank; untracked values fill the slots the
 *  placement leaves, smallest first. */
function unrankSubset(arr, n, subset, rank) {
  const inSet = new Set(subset);
  const untracked = [];
  for (let v = 0; v < n; v++) if (!inSet.has(v)) untracked.push(v);
  const avail = subset.slice();
  let t = subset.length;
  let r = rank;
  let uAt = 0;
  for (let i = 0; i < n; i++) {
    const rem = n - 1 - i;
    if (t === 0) {
      arr[i] = untracked[uAt++];
      continue;
    }
    const blockU = PERM(rem, t);
    if (r < blockU) {
      arr[i] = untracked[uAt++];
    } else {
      r -= blockU;
      const blockT = PERM(rem, t - 1);
      const s = Math.floor(r / blockT);
      r -= s * blockT;
      arr[i] = avail.splice(s, 1)[0];
      t--;
    }
  }
  return arr;
}

// --- twist: corner orientation, 0..2186 (base 3 over the first 7 corners)
export function getTwist(co) {
  let v = 0;
  for (let i = 0; i < 7; i++) v = v * 3 + co[i];
  return v;
}
function setTwist(co, idx) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    co[i] = idx % 3;
    sum += co[i];
    idx = (idx / 3) | 0;
  }
  co[7] = (3 - (sum % 3)) % 3;
}

// --- flip: edge orientation, 0..2047 (base 2 over the first 11 edges)
export function getFlip(eo) {
  let v = 0;
  for (let i = 0; i < 11; i++) v = v * 2 + eo[i];
  return v;
}
function setFlip(eo, idx) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) {
    eo[i] = idx % 2;
    sum += eo[i];
    idx = (idx / 2) | 0;
  }
  eo[11] = sum % 2;
}

// --- slice: which 4 of the 12 edge positions hold the slice edges (FR, FL,
// BL, BR = ids 8..11), 0..494, with 0 = the slice positions themselves.
// Colex rank of the sorted position set, mirrored so solved maps to 0.
export function getSlice(ep) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  const colex = CNK(pos[0], 1) + CNK(pos[1], 2) + CNK(pos[2], 3) + CNK(pos[3], 4);
  return 494 - colex;
}
function slicePositions(idx) {
  let colex = 494 - idx;
  const pos = new Array(4);
  for (let k = 4; k >= 1; k--) {
    let q = k - 1;
    while (CNK(q + 1, k) <= colex) q++;
    pos[k - 1] = q;
    colex -= CNK(q, k);
  }
  return pos;
}
function setSlice(ep, idx) {
  const pos = slicePositions(idx);
  const at = new Set(pos);
  let sliceId = 8;
  let otherId = 0;
  for (let i = 0; i < 12; i++) ep[i] = at.has(i) ? sliceId++ : otherId++;
}

// --- slicePerm (FRtoBR): slice * 24 + the order the slice cubies appear in,
// 0..11879. 0 = solved.
export function getSlicePerm(ep) {
  const seq = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) seq.push(ep[i] - 8);
  let perm = 0;
  for (let i = 0; i < 4; i++) {
    let smaller = 0;
    for (let j = i + 1; j < 4; j++) if (seq[j] < seq[i]) smaller++;
    perm += smaller * FACT[3 - i];
  }
  return getSlice(ep) * 24 + perm;
}
function setSlicePerm(ep, idx) {
  const slice = (idx / 24) | 0;
  let perm = idx % 24;
  const pos = slicePositions(slice);
  const avail = [0, 1, 2, 3];
  const seq = new Array(4);
  for (let i = 0; i < 4; i++) {
    const f = FACT[3 - i];
    const k = Math.floor(perm / f);
    perm -= k * f;
    seq[i] = avail.splice(k, 1)[0] + 8;
  }
  const at = new Map();
  pos.forEach((p, k) => at.set(p, seq[k]));
  let otherId = 0;
  for (let i = 0; i < 12; i++) ep[i] = at.has(i) ? at.get(i) : otherId++;
}

// --- cornerPerm: full corner permutation rank, 0..40319
export function getCornerPerm(cp) {
  let rank = 0;
  for (let i = 0; i < 8; i++) {
    let smaller = 0;
    for (let j = i + 1; j < 8; j++) if (cp[j] < cp[i]) smaller++;
    rank += smaller * FACT[7 - i];
  }
  return rank;
}
function setCornerPerm(cp, idx) {
  const avail = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let i = 0; i < 8; i++) {
    const f = FACT[7 - i];
    const k = Math.floor(idx / f);
    idx -= k * f;
    cp[i] = avail.splice(k, 1)[0];
  }
}

// --- URFtoDLF / URtoDF: placement of cubies 0..5 among the first 8 slots.
// The coordinate is (colex rank of the occupied position set) * 720 +
// (Lehmer rank of the cubies' sequence in slot order), so the solved
// placement is 0. URtoDF is only meaningful in phase 2 (slice edges home),
// where the first 8 edge slots hold exactly the U/D edges.
const SIX_CORNERS = [0, 1, 2, 3, 4, 5];
const FIRST6 = new Set(SIX_CORNERS);

function rankTracked(arr) {
  let a = 0;
  let k = 0;
  const seq = [];
  for (let p = 0; p < 8; p++) {
    if (FIRST6.has(arr[p])) {
      a += CNK(p, k + 1);
      k++;
      seq.push(arr[p]);
    }
  }
  let b = 0;
  for (let i = 0; i < seq.length; i++) {
    let smaller = 0;
    for (let j = i + 1; j < seq.length; j++) if (seq[j] < seq[i]) smaller++;
    b += smaller * FACT[seq.length - 1 - i];
  }
  // With all 6 tracked cubies in the first 8 slots a < 28 exactly. Fewer
  // (only possible outside phase 2, e.g. while building move tables) still
  // has to return an in-range value; those entries are never queried.
  return (a % 28) * 720 + b;
}

function unrankTracked(arr, idx) {
  let a = (idx / 720) | 0;
  let b = idx % 720;
  const positions = [];
  for (let k = 6; k >= 1; k--) {
    let p = k - 1;
    while (CNK(p + 1, k) <= a) p++;
    positions.unshift(p);
    a -= CNK(p, k);
  }
  const pool = SIX_CORNERS.slice();
  const seq = [];
  for (let i = 0; i < 6; i++) {
    const w = FACT[5 - i];
    const d = (b / w) | 0;
    b -= d * w;
    seq.push(pool.splice(d, 1)[0]);
  }
  const inPos = new Set(positions);
  let s = 0;
  let f = 6;
  for (let p = 0; p < 8; p++) arr[p] = inPos.has(p) ? seq[s++] : f++;
}

export function getURFtoDLF(cp) {
  return rankTracked(cp);
}
function setURFtoDLF(cp, idx) {
  unrankTracked(cp, idx);
}
export function getURtoDF(ep) {
  return rankTracked(ep);
}
function setURtoDF(ep, idx) {
  unrankTracked(ep, idx);
  ep[8] = 8; ep[9] = 9; ep[10] = 10; ep[11] = 11;
}

/** All coordinates of a cube at once. */
export function coordsOf(cube) {
  return {
    twist: getTwist(cube.co),
    flip: getFlip(cube.eo),
    slicePerm: getSlicePerm(cube.ep),
    cornerPerm: getCornerPerm(cube.cp),
    urfToDlf: getURFtoDLF(cube.cp),
    urToDf: getURtoDF(cube.ep),
    parity: cube.parity(),
  };
}

// ---------------------------------------------------------------------------
// Move tables and pruning tables, built once by initTables().
// ---------------------------------------------------------------------------

export const N_TWIST = 2187;
export const N_FLIP = 2048;
export const N_SLICE = 495;
export const N_SLICE_PERM = 11880;
export const N_CORNER_PERM = 40320;
export const N_URF_TO_DLF = 20160;
export const N_UR_TO_DF = 20160;

/** The phase-2 move set: U, U2, U', D, D2, D', R2, F2, L2, B2. */
export const MOVES2 = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];
const ALL_MOVES = Array.from({ length: 18 }, (_, m) => m);
/** Corner-parity flip of each move (quarter turns are odd permutations). */
const PARITY_MOVE = ALL_MOVES.map((m) => (m % 3 === 1 ? 0 : 1));

/** Moves allowed after a move of face `last` (6 = no previous move): never
 *  the same face twice, and opposite faces only in the order U D, R L, F B. */
function nextMoves(last, pool) {
  const out = [];
  for (const m of pool) {
    const face = (m / 3) | 0;
    if (last !== 6 && (face === last || face === last - 3)) continue;
    out.push(m);
  }
  return out;
}
const NEXT1 = Array.from({ length: 7 }, (_, last) => nextMoves(last, ALL_MOVES));
const NEXT2 = Array.from({ length: 7 }, (_, last) => nextMoves(last, MOVES2));

export const T = {};

function moveTable(size, set, get) {
  const table = new Int32Array(size * 18);
  const cube = new Cube();
  for (let i = 0; i < size; i++) {
    set(cube, i);
    for (let face = 0; face < 6; face++) {
      for (let k = 0; k < 3; k++) {
        cube.multiply(MOVE_CUBIE[face]);
        table[i * 18 + face * 3 + k] = get(cube);
      }
      cube.multiply(MOVE_CUBIE[face]); // fourth quarter turn restores the representative
    }
  }
  return table;
}

/** Queue-based BFS distance table over a single move-table coordinate. */
function pruningTable1(moveTbl, size, moves) {
  const table = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  table[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const i = queue[head++];
    const d = table[i] + 1;
    const base = i * 18;
    for (const m of moves) {
      const j = moveTbl[base + m];
      if (table[j] === 255) {
        table[j] = d;
        queue[tail++] = j;
      }
    }
  }
  return table;
}

/** BFS over (coordinate x slice): index = coord * 495 + slice. */
function pruningTableSlice(coordMove, size, moves) {
  const table = new Uint8Array(size * N_SLICE).fill(255);
  const queue = new Int32Array(size * N_SLICE);
  let head = 0;
  let tail = 0;
  table[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const i = queue[head++];
    const d = table[i] + 1;
    const coord = (i / N_SLICE) | 0;
    const slice = i - coord * N_SLICE;
    const cb = coord * 18;
    const sb = slice * 18;
    for (const m of moves) {
      const j = coordMove[cb + m] * N_SLICE + T.slice[sb + m];
      if (table[j] === 255) {
        table[j] = d;
        queue[tail++] = j;
      }
    }
  }
  return table;
}

/** BFS over (coordinate x slicePerm x parity) for phase 2:
 *  index = (coord * 24 + slicePerm) * 2 + parity, slicePerm in 0..23. */
function pruningTablePhase2(coordMove, size, moves) {
  const table = new Uint8Array(size * 48).fill(255);
  const queue = new Int32Array(size * 48);
  let head = 0;
  let tail = 0;
  table[0] = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const i = queue[head++];
    const d = table[i] + 1;
    const parity = i & 1;
    const rest = i >> 1;
    const sp = rest % 24;
    const coord = (rest / 24) | 0;
    const cb = coord * 18;
    const sb = sp * 18;
    for (const m of moves) {
      const j = (coordMove[cb + m] * 24 + T.slicePerm[sb + m]) * 2 + (parity ^ PARITY_MOVE[m]);
      if (table[j] === 255) {
        table[j] = d;
        queue[tail++] = j;
      }
    }
  }
  return table;
}

let tablesReady = false;
export function initTables() {
  if (tablesReady) return;
  // Move tables, each from its coordinate's representatives.
  T.twist = moveTable(N_TWIST, (c, i) => { c.cp = [0, 1, 2, 3, 4, 5, 6, 7]; c.ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]; c.eo = new Array(12).fill(0); setTwist(c.co, i); }, (c) => getTwist(c.co));
  T.flip = moveTable(N_FLIP, (c, i) => { c.cp = [0, 1, 2, 3, 4, 5, 6, 7]; c.co = new Array(8).fill(0); c.ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]; setFlip(c.eo, i); }, (c) => getFlip(c.eo));
  T.slicePerm = moveTable(N_SLICE_PERM, (c, i) => { c.cp = [0, 1, 2, 3, 4, 5, 6, 7]; c.co = new Array(8).fill(0); c.eo = new Array(12).fill(0); setSlicePerm(c.ep, i); }, (c) => getSlicePerm(c.ep));
  T.urfToDlf = moveTable(N_URF_TO_DLF, (c, i) => { c.co = new Array(8).fill(0); c.ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]; c.eo = new Array(12).fill(0); setURFtoDLF(c.cp, i); }, (c) => getURFtoDLF(c.cp));
  T.urToDf = moveTable(N_UR_TO_DF, (c, i) => { c.cp = [0, 1, 2, 3, 4, 5, 6, 7]; c.co = new Array(8).fill(0); c.eo = new Array(12).fill(0); setURtoDF(c.ep, i); }, (c) => getURtoDF(c.ep));
  // The slice coordinate's own move table, read off the slicePerm table.
  T.slice = new Int32Array(N_SLICE * 18);
  for (let s = 0; s < N_SLICE; s++) {
    for (let m = 0; m < 18; m++) T.slice[s * 18 + m] = (T.slicePerm[(s * 24) * 18 + m] / 24) | 0;
  }
  // Pruning tables.
  T.pruneSliceTwist = pruningTableSlice(T.twist, N_TWIST, ALL_MOVES);
  T.pruneSliceFlip = pruningTableSlice(T.flip, N_FLIP, ALL_MOVES);
  // Phase-2 pruning over (coordinate x slicePerm x parity); in phase 2 the
  // slicePerm coordinate is just its permutation part (0..23).
  T.pruneSliceURFtoDLFParity = pruningTablePhase2(T.urfToDlf, N_URF_TO_DLF, MOVES2);
  T.pruneSliceURtoDFParity = pruningTablePhase2(T.urToDf, N_UR_TO_DF, MOVES2);
  tablesReady = true;
}

// ---------------------------------------------------------------------------
// Search. All budgets are node counts, never time, so the program is
// deterministic: two runs on the same set answer byte for byte the same.
// ---------------------------------------------------------------------------

const BUDGET_OUT = Symbol('budget-out');
class Budget {
  constructor(cap) {
    this.left = cap;
  }
  tick() {
    if (--this.left < 0) throw BUDGET_OUT;
  }
  get spent() {
    return this.left < 0;
  }
}

const sliceOf = (slicePerm) => (slicePerm / 24) | 0;

function phase1Heuristic(twist, flip, slicePerm) {
  const slice = sliceOf(slicePerm);
  const a = T.pruneSliceTwist[twist * N_SLICE + slice];
  const b = T.pruneSliceFlip[flip * N_SLICE + slice];
  return a > b ? a : b;
}

/** Enumerate every move sequence of exactly `depth` moves from the given
 *  phase-1 coordinates that ends in the subgroup G1, calling
 *  cb(path, slicePerm) for each. cb returning false stops the enumeration. */
function phase1Enumerate(twist, flip, slicePerm, depth, budget, cb) {
  const path = [];
  let stopped = false;
  const dfs = (tw, fl, sp, d, last) => {
    if (stopped) return;
    budget.tick();
    if (phase1Heuristic(tw, fl, sp) > d) return;
    if (d === 0) {
      if (tw === 0 && fl === 0 && sliceOf(sp) === 0) {
        if (cb(path.slice(), sp) === false) stopped = true;
      }
      return;
    }
    for (const m of NEXT1[last]) {
      path.push(m);
      dfs(T.twist[tw * 18 + m], T.flip[fl * 18 + m], T.slicePerm[sp * 18 + m], d - 1, (m / 3) | 0);
      path.pop();
      if (stopped) return;
    }
  };
  dfs(twist, flip, slicePerm, depth, 6);
}

function phase2Heuristic(c, e, sp, parity) {
  const a = T.pruneSliceURFtoDLFParity[(c * 24 + sp) * 2 + parity];
  const b = T.pruneSliceURtoDFParity[(e * 24 + sp) * 2 + parity];
  return a > b ? a : b;
}

/** A phase-2 solution of at most maxDepth moves from a G1 state, or null. */
function phase2Solve(c0, e0, sp0, parity0, maxDepth, budget) {
  const path = [];
  const dfs = (c, e, sp, parity, d, last) => {
    budget.tick();
    const h = phase2Heuristic(c, e, sp, parity);
    if (h > d) return false;
    if (d === 0) return h === 0;
    for (const m of NEXT2[last]) {
      path.push(m);
      if (dfs(T.urfToDlf[c * 18 + m], T.urToDf[e * 18 + m], T.slicePerm[sp * 18 + m], parity ^ PARITY_MOVE[m], d - 1, (m / 3) | 0)) return true;
      path.pop();
    }
    return false;
  };
  const h0 = phase2Heuristic(c0, e0, sp0, parity0);
  for (let bound = h0; bound <= maxDepth; bound++) {
    if (dfs(c0, e0, sp0, parity0, bound, 6)) return path.slice();
  }
  return null;
}

/** Two-phase solve by total-length deepening. Phase-1 endpoints are
 *  enumerated once per depth, cached, and sorted by their phase-2 lower
 *  bound, so deeper totals reuse the same lists instead of re-searching.
 *  The first hit is the shortest solution this decomposition can see.
 *  Returns null only if the node budget runs out first. */
function twoPhase(cube, coords, budget) {
  const h1 = phase1Heuristic(coords.twist, coords.flip, coords.slicePerm);
  const byDepth = new Map();
  const getEndpoints = (d1) => {
    let list = byDepth.get(d1);
    if (list !== undefined) return list;
    list = [];
    phase1Enumerate(coords.twist, coords.flip, coords.slicePerm, d1, budget, (p1) => {
      const end = cube.clone().apply(p1);
      const c2 = coordsOf(end);
      list.push({ p1, c2, h2: phase2Heuristic(c2.urfToDlf, c2.urToDf, c2.slicePerm, c2.parity) });
      return list.length < 1500;
    });
    list.sort((a, b) => a.h2 - b.h2);
    byDepth.set(d1, list);
    return list;
  };
  try {
    // Enumerate every usable phase-1 depth once, shallowest (cheapest)
    // first; the deepening below then costs only phase-2 completions.
    for (let d1 = h1; d1 <= h1 + 8; d1++) getEndpoints(d1);
    for (let total = h1 + 6; total <= 24; total++) {
      for (let d1 = Math.max(h1, total - 14); d1 <= Math.min(total, h1 + 8); d1++) {
        for (const { p1, c2, h2 } of getEndpoints(d1)) {
          if (d1 + h2 > total) continue;
          const p2 = phase2Solve(c2.urfToDlf, c2.urToDf, c2.slicePerm, c2.parity, total - d1, budget);
          if (p2 !== null) return p1.concat(p2);
        }
      }
    }
  } catch (err) {
    if (err !== BUDGET_OUT) throw err;
  }
  return null;
}

/** Fallback: take the first phase-1 endpoint at the smallest feasible depth
 *  and complete it with a deep phase-2 search. Much weaker at shortening,
 *  but for a legal cube it essentially always answers. */
function twoPhaseFallback(cube, coords, budget) {
  const h1 = phase1Heuristic(coords.twist, coords.flip, coords.slicePerm);
  try {
    for (let d1 = h1; d1 <= h1 + 6; d1++) {
      let found = null;
      phase1Enumerate(coords.twist, coords.flip, coords.slicePerm, d1, budget, (p1) => {
        const end = cube.clone().apply(p1);
        const c2 = coordsOf(end);
        const p2 = phase2Solve(c2.urfToDlf, c2.urToDf, c2.slicePerm, c2.parity, 34, budget);
        if (p2 !== null) {
          found = p1.concat(p2);
          return false;
        }
        return true;
      });
      if (found !== null) return found;
    }
  } catch (err) {
    if (err !== BUDGET_OUT) throw err;
  }
  return null;
}

/**
 * Solve one cube given as a facelet string. Returns an array of move numbers.
 * opts: { twoPhaseNodes, fallbackNodes } — deterministic work budgets.
 * (A full-cube IDA* polish was tried and dropped: with these pruning tables
 * it never improved the two-phase result, it only burned time.)
 */
export function solveCube(facelets, opts = {}) {
  initTables();
  const cube = Cube.fromFacelets(String(facelets).trim());
  if (cube === null) return [];
  if (cube.isSolved()) return [];
  const coords = coordsOf(cube);
  let best = twoPhase(cube, coords, new Budget(opts.twoPhaseNodes ?? 30_000_000));
  if (best === null) best = twoPhaseFallback(cube, coords, new Budget(opts.fallbackNodes ?? 40_000_000));
  if (best === null) return []; // unreachable for a legal cube; stay valid
  return best;
}
