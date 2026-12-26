// Circuit solver core: netlist parsing (SPICE-like subset) and Modified Nodal Analysis
// for linear DC resistive networks. The linear algebra is IEEE-double deterministic —
// identical inputs produce byte-identical outputs because the operation order is fixed.
// Honest boundary: linear DC only — no AC sweep, no transients, no nonlinear elements
// (diodes/transistors), no PCB layout. Refuses what it cannot solve exactly.

export class CircuitError extends Error {}

/** Parse a SPICE-like netlist subset.
 *  Lines: R<name> <nodeA> <nodeB> <ohms>
 *         V<name> <nodeP> <nodeN> <volts>   (independent voltage source)
 *         I<name> <nodeP> <nodeN> <amps>    (independent current source, positive into nodeP... SPICE: current flows from nodeP to nodeN through the source)
 *  Node '0'/'gnd'/'GND' is ground. Comments start with '*' or '#'. Case-insensitive.
 *  Values support suffixes: k=1e3, M/meg=1e6, m=1e-3, u=1e-6, n=1e-9 (careful: 'M' mega vs 'm' milli — SPICE is case-insensitive so meg=1e6, m=1e-3).
 *  Returns { components: [...], nodes: Set }. Refuses unknown element types honestly. */
export function parseNetlist(text) {
  const components = [];
  const nodes = new Set();
  const lines = String(text ?? '').split(/\r?\n/);
  for (let ln = 0; ln < lines.length; ln++) {
    const raw = lines[ln].trim();
    if (!raw || raw.startsWith('*') || raw.startsWith('#') || raw.startsWith('.')) continue;
    const tok = raw.split(/\s+/);
    const kind = tok[0][0].toUpperCase();
    const name = tok[0];
    if (!'RVI'.includes(kind)) {
      throw new CircuitError(`line ${ln + 1}: element "${name}" — only R/V/I (resistor, voltage source, current source) are solvable in this lane; no diodes/transistors/capacitors/inductors yet`);
    }
    if (tok.length < 4) throw new CircuitError(`line ${ln + 1}: "${raw}" needs two nodes and a value`);
    const [a, b] = [tok[1], tok[2]];
    const value = parseValue(tok[3], ln + 1);
    if ('RVI'.includes(kind)) {
      if (kind === 'R' && !(value > 0)) throw new CircuitError(`line ${ln + 1}: resistance must be positive, got ${value}`);
      if (kind !== 'R' && !Number.isFinite(value)) throw new CircuitError(`line ${ln + 1}: bad value`);
    }
    for (const n of [a, b]) {
      if (!isGround(n)) nodes.add(n);
    }
    components.push({ kind, name, a, b, value });
  }
  if (components.length === 0) throw new CircuitError('empty netlist — nothing to solve');
  return { components, nodes };
}

function isGround(n) {
  return n === '0' || /^gnd$/i.test(n);
}

function parseValue(tok, line) {
  const m = /^([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(meg|k|m|u|n|g)?$/i.exec(String(tok).trim());
  if (!m) throw new CircuitError(`line ${line}: cannot parse value "${tok}"`);
  let v = parseFloat(m[1]);
  const suffix = (m[2] || '').toLowerCase();
  const mult = { meg: 1e6, k: 1e3, m: 1e-3, u: 1e-6, n: 1e-9, g: 1e9 }[suffix];
  if (mult) v *= mult;
  return v;
}

/** Solve a linear system Ax = b by Gaussian elimination with partial pivoting.
 *  Fixed operation order => IEEE-double deterministic. Throws on singular matrices. */
export function solveLinear(A, b) {
  const n = A.length;
  // augmented copy — never mutate caller memory
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    // partial pivot
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-300) throw new CircuitError('circuit matrix is singular — check for floating nodes or shorted voltage sources');
    if (piv !== col) [M[piv], M[col]] = [M[col], M[piv]];
    const d = M[col][col];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / d;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  const x = new Array(n);
  for (let i = 0; i < n; i++) x[i] = M[i][n] / M[i][i];
  return x;
}

/** Modified Nodal Analysis DC operating point.
 *  Returns { nodeVoltages: {node: volts}, sourceCurrents: {vsource: amps}, determinant-free proof shape }.
 *  Node voltages are absolute w.r.t. ground. Current positive INTO the voltage source's positive terminal. */
export function solveDc(netlistText) {
  const { components, nodes } = parseNetlist(netlistText);
  const nodeList = [...nodes].sort(); // fixed order — determinism
  const nodeIndex = new Map(nodeList.map((n, i) => [n, i]));
  const vsrcs = components.filter((c) => c.kind === 'V');
  const n = nodeList.length;
  const m = vsrcs.length;
  const size = n + m;
  if (n === 0) throw new CircuitError('no non-ground nodes — nothing to solve');

  const A = Array.from({ length: size }, () => new Array(size).fill(0));
  const z = new Array(size).fill(0);
  const idx = (node) => (isGround(node) ? -1 : nodeIndex.get(node));

  for (const c of components) {
    const ia = idx(c.a);
    const ib = idx(c.b);
    if (c.kind === 'R') {
      const g = 1 / c.value;
      if (ia >= 0) A[ia][ia] += g;
      if (ib >= 0) A[ib][ib] += g;
      if (ia >= 0 && ib >= 0) { A[ia][ib] -= g; A[ib][ia] -= g; }
    } else if (c.kind === 'I') {
      // current source: positive value flows FROM a TO b through the source — injects into b... SPICE convention: positive current flows out of node a through the source into node b? Standard MNA: current source from a to b means current leaves a, enters b.
      if (ia >= 0) z[ia] -= c.value;
      if (ib >= 0) z[ib] += c.value;
    } else if (c.kind === 'V') {
      const k = n + vsrcs.indexOf(c);
      if (ia >= 0) { A[ia][k] += 1; A[k][ia] += 1; }
      if (ib >= 0) { A[ib][k] -= 1; A[k][ib] -= 1; }
      z[k] += c.value;
    }
  }

  const x = solveLinear(A, z);
  const nodeVoltages = {};
  for (const node of nodeList) nodeVoltages[node] = x[nodeIndex.get(node)];
  const sourceCurrents = {};
  vsrcs.forEach((c, i) => { sourceCurrents[c.name] = x[n + i]; });
  return {
    nodeVoltages,
    sourceCurrents,
    nodeCount: n,
    voltageSourceCount: m,
    componentCount: components.length,
  };
}

/** Series/parallel sanity helpers for verification and UI display. */
export function voltageDivider(vin, r1, r2) {
  return vin * (r2 / (r1 + r2));
}
