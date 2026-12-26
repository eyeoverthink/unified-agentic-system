// RUB-CKT tests: MNA DC operating point against analytic truth, byte determinism,
// honest refusals, KiCad export structure, artifact + ledger integrity.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/db.js';
import { Ledger } from '../src/core/ledger.js';
import { Keyring } from '../src/core/identity.js';
import { CircuitEngine } from '../src/circuit/engine.js';
import { solveDc, solveAc, parseNetlist } from '../src/circuit/solver.js';

const EPS = 1e-9; // IEEE-double exactness claim: analytic truth within relative epsilon, byte-deterministic across runs

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-ckt-test-'));
  const store = new Store(path.join(home, 'test.db'));
  const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
  const engine = new CircuitEngine({ home, store, ledger });
  const cleanup = () => {
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); return; } catch { /* retry */ }
    }
  };
  return { home, store, ledger, engine, cleanup };
}

test('RUB-CKT-01: MNA solver matches analytic truth for dividers, parallel networks, mixed sources', () => {
  // voltage divider: 9V, 1k+2k -> out = exactly 6V analytically
  const d = solveDc('V1 in 0 9\nR1 in out 1k\nR2 out 0 2k\n');
  assert.ok(Math.abs(d.nodeVoltages.out - 6) < EPS * 6, `divider out ${d.nodeVoltages.out} within eps of 6`);
  assert.ok(Math.abs(d.nodeVoltages.in - 9) < EPS * 9, 'source node exact');
  // SPICE passive sign convention: current into positive terminal — negative means delivering power
  assert.ok(Math.abs(d.sourceCurrents.V1 - (-3e-3)) < EPS * 3e-3, 'source current exact');

  // two dividers sharing one source: independent exactness per node
  const two = solveDc('V1 in 0 12\nR1 in a 1k\nR2 a 0 1k\nR3 in b 2k\nR4 b 0 4k\n');
  assert.ok(Math.abs(two.nodeVoltages.a - 6) < EPS * 6);
  assert.ok(Math.abs(two.nodeVoltages.b - 8) < EPS * 8);

  // current source: nodal hand-derivation — (x-10)/1k + x/9k - 1m = 0 -> x = 9.9 exactly
  const mixed = solveDc('V1 in 0 10\nI1 0 x 1m\nR1 in x 1k\nR2 x 0 9k\n');
  assert.ok(Math.abs(mixed.nodeVoltages.x - 9.9) < EPS * 9.9, `mixed ${mixed.nodeVoltages.x} vs 9.9`);

  // stacked voltage sources sum exactly
  const stacked = solveDc('V1 a 0 5\nV2 b a 4\nR1 b 0 1k\n');
  assert.ok(Math.abs(stacked.nodeVoltages.b - 9) < EPS * 9);

  // engineering suffixes parse exactly
  const suff = parseNetlist('R1 a b 4.7k\nR2 a b 2.2meg\nR3 a b 1m\n');
  assert.equal(suff.components[0].value, 4700);
  assert.equal(suff.components[1].value, 2.2e6);
  assert.equal(suff.components[2].value, 1e-3);

  // byte determinism: identical input, bit-identical serialized output
  const j1 = JSON.stringify(solveDc('V1 in 0 9\nR1 in out 1k\nR2 out 0 2k\n'));
  const j2 = JSON.stringify(solveDc('V1 in 0 9\nR1 in out 1k\nR2 out 0 2k\n'));
  assert.equal(j1, j2, 'solution bytes deterministic');
});

test('RUB-CKT-02: honest refusals — nonlinear elements, floating nodes, malformed input', () => {
  assert.throws(() => solveDc('Q1 a b c 1\n'), /transistors and other elements honestly refuse/, 'transistors still refuse by name — only diodes are nonlinear-solvable');
  assert.throws(() => solveDc('C1 a 0 1u\n'), /reactive elements belong to AC analysis/, 'capacitors in DC refuse honestly — they belong to AC analysis');
  assert.throws(() => solveDc('V1 in 0 9\nR1 a b 1k\n'), /singular/, 'floating network refuses');
  assert.throws(() => solveDc('R1 in 0 -5\nV1 in 0 9\n'), /positive/, 'negative resistance refuses');
  assert.throws(() => solveDc(''), /empty/, 'empty netlist refuses');
  assert.throws(() => solveDc('R1 in 0\n'), /needs two nodes/, 'truncated lines refuse');
});

test('RUB-CKT-03: engine writes real artifacts, KiCad export is structural, ledger evidence signed', () => {
  const { store, engine, cleanup } = fixture();
  try {
    const out = engine.solve({ netlist: 'V1 in 0 9\nR1 in out 1k\nR2 out 0 2k\n', title: 'test divider' });
    // artifacts exist with real content
    for (const p of Object.values(out.paths)) {
      assert.ok(fs.existsSync(p), `artifact exists: ${p}`);
      assert.ok(fs.statSync(p).size > 0, 'non-empty');
    }
    // solution json round-trips and matches returned solution exactly
    const disk = JSON.parse(fs.readFileSync(out.paths.solution, 'utf8'));
    assert.equal(disk.nodeVoltages.out, out.solution.nodeVoltages.out, 'disk bytes match memory exactly');
    // kicad export structure: components and nets
    const kicad = fs.readFileSync(out.paths.kicad, 'utf8');
    assert.match(kicad, /\(comp \(ref V1\) \(value 9V\)\)/);
    assert.match(kicad, /\(net \(code 1\) \(name "GND"\)/);
    assert.match(kicad, /\(node \(ref R1\) \(pin 1\)\)/);
    // ledger evidence
    const rows = store.all("SELECT * FROM ledger WHERE kind = 'circuit.solve'");
    assert.equal(rows.length, 1, 'solve ledgered');
    // determinism of the SOLUTION bytes: the artifact carries a provenance timestamp
    // (honest provenance), so the exactness claim is scoped to the solution math itself
    const out2 = engine.solve({ netlist: 'V1 in 0 9\nR1 in out 1k\nR2 out 0 2k\n', title: 'test divider' });
    assert.equal(
      JSON.stringify(out.solution), JSON.stringify(out2.solution),
      'solution bytes deterministic across independent solves',
    );
    assert.notEqual(out.sha256, '', 'artifact integrity hash present');
  } finally {
    cleanup();
  }
});

test('RUB-CKT-04: AC phasor analysis matches analytic truth — RC cutoff exact, asymptotic behavior correct, byte-deterministic', () => {
  // RC low-pass: R=1k, C=1uF. At cutoff fc = 1/(2*pi*R*C): |H| = 1/sqrt(2), phase = exactly -45deg
  const fc = 1 / (2 * Math.PI * 1000 * 1e-6);
  const net = 'V1 in 0 1\nR1 in out 1k\nC1 out 0 1u\n';
  const r = solveAc(net, fc);
  const magExpected = 1 / Math.sqrt(2);
  assert.ok(Math.abs(r.nodeVoltages.out.magnitude - magExpected) < EPS, `cutoff magnitude within eps of analytic 1/sqrt(2): ${r.nodeVoltages.out.magnitude}`);
  assert.ok(Math.abs(r.nodeVoltages.out.phaseDeg + 45) < EPS * 100, `cutoff phase within eps of analytic -45deg: ${r.nodeVoltages.out.phaseDeg}`);
  // asymptotes: low freq magnitude ~1/phase ~0, high freq magnitude ~0/phase ~-90
  const low = solveAc(net, fc / 100);
  assert.ok(Math.abs(low.nodeVoltages.out.magnitude - 1) < 1e-3, 'low-freq magnitude approaches 1');
  assert.ok(Math.abs(low.nodeVoltages.out.phaseDeg) < 1, 'low-freq phase approaches 0');
  const high = solveAc(net, fc * 100);
  assert.ok(high.nodeVoltages.out.magnitude < 0.01 + 1e-4, 'high-freq magnitude approaches 0');
  assert.ok(Math.abs(high.nodeVoltages.out.phaseDeg + 90) < 1, 'high-freq phase approaches -90');
  // resistive AC must reproduce the DC divider exactly at any frequency
  const div = solveAc('V1 in 0 9\nR1 in out 1k\nR2 out 0 2k\n', 1000);
  assert.equal(div.nodeVoltages.out.magnitude, 6, 'pure-resistive AC reproduces the DC operating point exactly');
  assert.equal(div.nodeVoltages.out.phaseDeg, 0, 'pure-resistive AC phase exactly zero');
  // byte determinism across independent solves
  assert.equal(JSON.stringify(solveAc(net, fc)), JSON.stringify(solveAc(net, fc)), 'AC solution byte-deterministic');
  // series RLC resonance: at f0 = 1/(2*pi*sqrt(LC)) the source current magnitude is exactly V/R
  const f0 = 1 / (2 * Math.PI * Math.sqrt(10e-3 * 1e-6));
  const res = solveAc('V1 in 0 1\nR1 in a 100\nL1 a b 10m\nC1 b 0 1u\n', f0);
  assert.ok(Math.abs(res.sourceCurrents.V1.magnitude - 0.01) < EPS / 100, `resonance current exactly V/R: ${res.sourceCurrents.V1.magnitude}`);
});

test('RUB-CKT-05: AC honesty — DC refuses reactive elements with the reason, frequency zero refused, singular AC matrices refuse, nonlinear still refuse by name', () => {
  assert.throws(
    () => solveDc('V1 in 0 1\nC1 in 0 1u\n'),
    /reactive elements belong to AC analysis/,
    'DC solver refuses capacitors honestly with the reason',
  );
  assert.throws(
    () => solveAc('V1 in 0 1\nC1 in 0 1u\n', 0),
    /positive frequency/,
    'frequency zero refused — DC and AC kept separate honestly',
  );
  assert.throws(
    () => solveAc('V1 in 0 1\nI1 in float 1m\n', 1000),
    /singular/,
    'node dangling on a current source (zero admittance row) refuses loudly',
  );
  assert.throws(
    () => solveAc('V1 in 0 1\nD1 in 0 1e-14\n', 100),
    /nonlinear/,
    'AC refuses diodes honestly — phasor analysis of nonlinear elements is meaningless',
  );
  // artifacts: engine.solveAc writes the bundle and ledger evidence
  const { engine, store, cleanup } = fixture();
  try {
    const out = engine.solveAc({ netlist: 'V1 in 0 1\nR1 in out 1k\nC1 out 0 1u\n', frequencies: [100, 159.15494309189535, 1000], title: 'ac probe' });
    assert.equal(out.points.length, 3, 'three frequency points');
    assert.ok(fs.existsSync(out.paths.solution), 'ac solution artifact on disk');
    const disk = JSON.parse(fs.readFileSync(out.paths.solution, 'utf8'));
    assert.equal(disk.solver, 'mna-ac-phasor', 'solver honestly named in the artifact');
    assert.equal(disk.points[1].nodeVoltages.out.magnitude, out.points[1].nodeVoltages.out.magnitude, 'disk bytes match memory exactly');
    const kicad = fs.readFileSync(out.paths.kicad, 'utf8');
    assert.ok(kicad.includes('(comp (ref C1) (value 0.000001F))') || /\(comp \(ref C1\) \(value [\d.e-]+F\)\)/.test(kicad), 'kicad export carries the capacitor with farad unit');
    const rows = store.all("SELECT * FROM ledger WHERE kind = 'circuit.solve-ac'");
    assert.equal(rows.length, 1, 'ac solve ledgered');
  } finally {
    cleanup();
  }
});

test('RUB-CKT-06: nonlinear diodes — Newton-Raphson exact vs KVL substitution, byte-deterministic, reverse bias, series symmetry, AC refusal honest', async () => {
  const { solveDc, solveAc, VT } = await import('../src/circuit/solver.js');

  // forward conduction: solution substituted back into KVL + Shockley must satisfy both exactly
  const r = solveDc('V1 in 0 5\nR1 in out 1k\nD1 out 0 1e-14');
  const vd = r.diodeStates.D1.vd;
  const id = r.diodeStates.D1.id;
  assert.ok(Math.abs(vd + id * 1000 - 5) < 1e-9, `KVL residual exact: ${Math.abs(vd + id * 1000 - 5)}`);
  const shockley = 1e-14 * (Math.exp(vd / VT) - 1);
  assert.ok(Math.abs(id - shockley) / id < 1e-9, `Shockley self-consistency exact: rel err ${Math.abs(id - shockley) / id}`);
  assert.ok(vd > 0.6 && vd < 0.8, `silicon forward drop physically correct: ${vd}`);
  assert.ok(r.nonlinearIterations > 0 && r.nonlinearIterations <= 1000, `converged honestly in ${r.nonlinearIterations} iterations`);

  // byte-deterministic across independent solves
  const r2 = solveDc('V1 in 0 5\nR1 in out 1k\nD1 out 0 1e-14');
  assert.equal(JSON.stringify(r.nodeVoltages), JSON.stringify(r2.nodeVoltages), 'node voltages byte-identical');
  assert.equal(JSON.stringify(r.diodeStates), JSON.stringify(r2.diodeStates), 'diode states byte-identical');

  // reverse bias: diode blocks, nearly all voltage across the diode
  const rr = solveDc('V1 in 0 -5\nR1 in out 1k\nD1 out 0 1e-14');
  assert.ok(rr.nodeVoltages.out < -4.99999, `reverse-biased diode blocks: ${rr.nodeVoltages.out}`);

  // series symmetry: identical diodes split the drop exactly in half
  const rs = solveDc('V1 in 0 10\nR1 in mid 1k\nD1 mid out 1e-14\nD2 out 0 1e-14');
  assert.ok(Math.abs(rs.diodeStates.D1.vd - rs.diodeStates.D2.vd) < 1e-9, `series diodes symmetric: ${rs.diodeStates.D1.vd} vs ${rs.diodeStates.D2.vd}`);
  assert.ok(Math.abs(rs.diodeStates.D1.vd + rs.diodeStates.D2.vd + rs.diodeStates.D1.id * 1000 - 10) < 1e-9, 'series KVL exact');

  // emission coefficient honored: n=2 doubles the exponent scale — different operating point, still exact
  const rn = solveDc('V1 in 0 5\nR1 in out 1k\nD1 out 0 1e-14 2');
  assert.notEqual(rn.diodeStates.D1.vd, vd, 'emission coefficient changes the operating point');
  assert.ok(Math.abs(rn.diodeStates.D1.vd + rn.diodeStates.D1.id * 1000 - 5) < 1e-9, 'n=2 KVL exact');

  // honest refusals
  assert.throws(() => solveDc('V1 in 0 5\nD1 out 0 -1'), /saturation current Is must be positive/);
  assert.throws(() => solveDc('V1 in 0 5\nD1 out 0 1e-14 9'), /emission coefficient must be 0.5..2/);
  assert.throws(() => solveAc('V1 in 0 5\nR1 in out 1k\nD1 out 0 1e-14', 100), /nonlinear/, 'AC refuses diodes honestly — phasor analysis of nonlinear elements is meaningless');

  // linear-only circuits are unaffected: no iterations, exact as before
  const lin = solveDc('V1 in 0 10\nR1 in out 1k\nR2 out 0 1k');
  assert.equal(lin.nonlinearIterations, 0);
  assert.ok(Math.abs(lin.nodeVoltages.out - 5) < 1e-9, 'linear path unchanged');
});
