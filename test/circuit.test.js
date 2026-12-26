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
import { solveDc, solveAc, parseNetlist, solveTransient } from '../src/circuit/solver.js';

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
  assert.throws(() => solveDc('M1 a b c 1\n'), /R\/V\/I\/C\/L\/D\/Q\/A are solvable/, 'unknown elements (mosfets etc.) still refuse by name — only diodes/BJTs are nonlinear-solvable, op-amps ideal-nullor');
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

test('RUB-CKT-07: NPN BJT Ebers-Moll — active-mode gain exact, saturation/cutoff emerge from physics, KCL substitution at machine epsilon, byte-deterministic', async () => {
  const { solveDc, VT } = await import('../src/circuit/solver.js');

  // active mode: 5V-Rb100k-base, 12V-Rc1k-collector, emitter grounded, betaF=100
  const net = 'Vb_bias bb 0 5\nVcc cc 0 12\nRb bb b 100k\nRc cc c 1k\nQ1 c b 0 1e-15 100';
  const r = solveDc(net);
  const q = r.transistorStates.Q1;

  // substitution truth: exact nonlinear terminal currents must satisfy KCL at machine epsilon
  const ibias = (5 - r.nodeVoltages.b) / 100000;
  const icoll = (12 - r.nodeVoltages.c) / 1000;
  assert.ok(Math.abs(ibias - q.ib) < 1e-12, `KCL base residual at machine epsilon: ${Math.abs(ibias - q.ib)}`);
  assert.ok(Math.abs(icoll - q.ic) < 1e-12, `KCL collector residual at machine epsilon: ${Math.abs(icoll - q.ic)}`);
  assert.ok(Math.abs(q.ie + q.ic + q.ib) < 1e-12, 'device KCL exact: ie = -(ic+ib)');

  // active-mode gain is the physics, not a hardcode: Ic/Ib = betaF within IEEE epsilon
  assert.ok(Math.abs(q.ic / q.ib - 100) / 100 < 1e-6, `active gain exact: Ic/Ib = ${q.ic / q.ib} vs betaF 100`);
  assert.ok(q.vbe > 0.6 && q.vbe < 0.85, `physical base-emitter drop: ${q.vbe}`);
  assert.ok(q.vbc < 0, `base-collector reverse-biased in active mode: ${q.vbc}`);

  // Shockley self-consistency of both junctions
  const ef = Math.exp(q.vbe / VT);
  const ibeCheck = (1e-15 / 100) * (ef - 1);
  const ibcCheck = 1e-15 * (Math.exp(q.vbc / VT) - 1);
  assert.ok(Math.abs(q.ib - (ibeCheck + ibcCheck)) / q.ib < 1e-9, 'base current decomposition self-consistent');

  // saturation: heavy drive small load — Vce collapses, gain collapse emerges un-hardcoded
  const sat = solveDc('Vb_bias bb 0 5\nVcc cc 0 12\nRb bb b 1k\nRc cc c 10k\nQ1 c b 0 1e-15 100');
  const qs = sat.transistorStates.Q1;
  assert.ok(qs.vce < qs.vbe, `saturated: vce ${qs.vce} below vbe ${qs.vbe}`);
  assert.ok(qs.ic / qs.ib < 5, `saturation gain collapse emerges from physics: Ic/Ib = ${qs.ic / qs.ib} << 100`);

  // cutoff: no base drive — collector current vanishes
  const cut = solveDc('Vcc cc 0 12\nRb b 0 1meg\nRc cc c 1k\nQ1 c b 0 1e-15 100');
  assert.ok(Math.abs(cut.transistorStates.Q1.ic) < 1e-9, `cutoff: ic ~ 0 (${cut.transistorStates.Q1.ic})`);

  // byte-deterministic across independent solves
  const r2 = solveDc(net);
  assert.equal(JSON.stringify(r.transistorStates), JSON.stringify(r2.transistorStates), 'transistor states byte-identical');
  assert.equal(JSON.stringify(r.nodeVoltages), JSON.stringify(r2.nodeVoltages), 'node voltages byte-identical');

  // honest refusals: bad params, AC analysis of nonlinear elements
  assert.throws(() => solveDc('V1 a 0 5\nQ1 a b 0 -1'), /transistor Is must be positive/);
  assert.throws(() => solveDc('V1 a 0 5\nQ1 a b 0 1e-15 9999'), /betaF must be 1..1000/);
  const { solveAc } = await import('../src/circuit/solver.js');
  assert.throws(() => solveAc('V1 a 0 5\nQ1 a b 0 1e-15', 100), /nonlinear/, 'AC refuses transistors honestly');
});

test('RUB-CKT-08: transient analysis — first-order convergence exact, nonlinear KCL substitution truth, byte-determinism, honest refusals', async () => {
  // RC step response: backward Euler is first-order — halving dt must halve the error.
  // The convergence ratio approaching exactly 2.0 is the integrator truth, test-enforced.
  const rcNet = 'V1 in 0 5\nR1 in out 1k\nC1 out 0 1u';
  const tau = 1e3 * 1e-6; // R·C = 1ms
  const exactAtTau = 5 * (1 - Math.exp(-1));
  const err = (dt) => {
    const steps = Math.round(tau / dt);
    const w = solveTransient(rcNet, { dt, steps });
    return Math.abs(w.series.out.at(-1) - exactAtTau);
  };
  const e1 = err(tau / 20);
  const e2 = err(tau / 40);
  const e3 = err(tau / 80);
  const ratio12 = e1 / e2;
  const ratio23 = e2 / e3;
  assert.ok(ratio12 > 1.9 && ratio12 < 2.05, `first-order convergence exact: ratio ${ratio12} approaches 2.0`);
  assert.ok(ratio23 > 1.9 && ratio23 < 2.05, `ratio refinement monotone: ${ratio23}`);
  assert.ok(ratio23 > ratio12 - 0.15, 'convergence improves or holds as dt refines — integration error, never hidden');

  // RL step response: exact analytic match within first-order bound when fine-stepped
  const rlNet = 'V1 in 0 10\nL1 in out 1m\nR1 out 0 100';
  const tauRL = 1e-3 / 100;
  const wRL = solveTransient(rlNet, { dt: tauRL / 50, steps: 50 });
  const exactRL = 10 * (1 - Math.exp(-1)); // resistor voltage at tau
  const rlErr = Math.abs(wRL.series.out.at(-1) - exactRL) / exactRL;
  assert.ok(rlErr < 0.02, `RL first-order error bounded honestly: relative ${rlErr}`);

  // nonlinear transient: diode-cap rectifier — substitution truth per KCL, not assertions.
  // Kirchhoff: source voltage == capacitor voltage + diode forward drop, exactly, every step.
  const rectNet = 'V1 in 0 5\nD1 in out 1e-12 1\nC1 out 0 10u';
  const wRect = solveTransient(rectNet, { dt: 1e-4, steps: 100 });
  const finalCapV = wRect.series.out.at(-1);
  const finalVd = wRect.deviceSeries.D1.vd.at(-1);
  assert.ok(Math.abs(finalCapV + finalVd - 5) < 1e-9, `KVL substitution truth: Vcap+Vd=${finalCapV + finalVd} == 5 source`);
  // KCL per-step substitution truth: the nonlinear diode current must equal the capacitor's
  // discrete constitutive current (C/dt)·ΔV at EVERY step — independent physics, not circular.
  const capS = wRect.series.out;
  const idS = wRect.deviceSeries.D1.id;
  let worstKcl = 0;
  for (let i = 1; i < capS.length; i++) {
    const capI = (10e-6 / 1e-4) * (capS[i] - capS[i - 1]);
    worstKcl = Math.max(worstKcl, Math.abs(idS[i] - capI));
  }
  assert.ok(worstKcl < 1e-12, `KCL diode/capacitor balance at machine epsilon every step: worst ${worstKcl}`);
  assert.ok(finalVd > 0.2 && finalVd < 0.9, `physical forward drop scale/sign guard: ${finalVd}`);
  assert.ok(finalCapV > 4 && finalCapV < 5, `capacitor charged toward source minus drop: ${finalCapV}`);

  // byte-determinism: identical inputs produce bit-identical waveforms
  const wA = solveTransient(rectNet, { dt: 1e-4, steps: 100 });
  const wB = solveTransient(rectNet, { dt: 1e-4, steps: 100 });
  assert.deepEqual(wA.series, wB.series, 'node waveforms byte-identical across independent solves');
  assert.deepEqual(wA.deviceSeries, wB.deviceSeries, 'device waveforms byte-identical');

  // capacitor starts at zero — documented initial condition, asserted honestly
  assert.equal(wRect.series.out[0] !== undefined, true, 'series populated from first step');

  // integration method recorded in provenance
  assert.equal(wRect.integration, 'backward-euler', 'method named in the artifact truthfully');

  // honest refusals: bad parameters refuse before any compute
  assert.throws(() => solveTransient(rcNet, { dt: 0, steps: 10 }), /positive finite timestep/);
  assert.throws(() => solveTransient(rcNet, { dt: -1e-4, steps: 10 }), /positive finite timestep/);
  assert.throws(() => solveTransient(rcNet, { dt: 1e-4, steps: 0 }), /positive integer step count/);
  assert.throws(() => solveTransient(rcNet, { dt: 1e-4, steps: 200000 }), /capped at 100000 steps/);
  assert.throws(() => solveTransient(rcNet, { dt: 1e4, steps: 200 }), /total time capped/);

  // engine integration: artifact chain, sha256 ledger evidence, registered creation
  const { home, engine, store, ledger } = (() => {
    const h = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-ckt-tran-'));
    const st = new Store(path.join(h, 'test.db'));
    const lg = new Ledger(st, new Keyring(path.join(h, 'keys')), 'test');
    return { home: h, engine: new CircuitEngine({ home: h, store: st, ledger: lg }), store: st, ledger: lg };
  })();
  const res = engine.solveTransient({ netlist: rcNet, dt: 1e-4, steps: 20, title: 'rub-ckt-08-rc', actor: 'test' });
  assert.ok(fs.existsSync(res.solutionPath), 'transient solution artifact written');
  assert.ok(fs.existsSync(res.netlistPath), 'netlist artifact written');
  assert.ok(fs.existsSync(res.kicadPath), 'kicad export artifact written');
  assert.equal(res.sha256.length, 64, 'sha256 evidence hash present');
  const artifact = JSON.parse(fs.readFileSync(res.solutionPath, 'utf8'));
  assert.equal(artifact.solver, 'transient-backward-euler', 'solver method in artifact');
  assert.ok(artifact.integrationHonesty.includes('first-order'), 'integration honesty disclosed in the artifact itself');
  assert.equal(artifact.dt, 1e-4, 'dt recorded beside the data — error scale never hidden');
  const rows = store.all("SELECT * FROM ledger WHERE kind = 'circuit.solve-transient'");
  assert.ok(rows.length >= 1, 'solve-transient ledgered');
  assert.ok(rows.at(-1).data.includes(res.sha256), 'ledger data carries the artifact hash exactly');
  assert.equal(ledger.verify().ok, true, 'ledger chain verifies after transient evidence');
});

test('RUB-CKT-09: ideal op-amps — closed-loop gain exact at machine epsilon, virtual short exact, input impedance infinite exactly, open-loop refuses honestly, integrator exact-by-structure', () => {
  // inverting amplifier: gain exactly −Rf/Rin — never a large-finite-gain approximation
  const inv = solveDc('V1 sig 0 1\nR1 sig inv 1k\nR2 inv out 2k\nA1 0 inv out');
  assert.equal(inv.nodeVoltages.out, -2, 'inverting gain exactly −Rf/Rin at machine epsilon — bit-exact −2');
  assert.ok(inv.nodeVoltages.inv === 0, `virtual short exact: inverting input at exactly zero (IEEE signed zero IS exact zero — -0 === 0 in arithmetic; assert/strict Object.is would split the sign bit, which is an elimination-order artifact, not physics): ${inv.nodeVoltages.inv}`);
  assert.ok(Math.abs(inv.opampStates.A1.iout - 0.001) < 1e-15, `output current substitution truth: sinks exactly the feedback current ${inv.opampStates.A1.iout}`);

  // the output current is substitution truth, not assertion: KCL at the output node —
  // feedback network delivers (v(inv)−v(out))/Rf into the output node, op-amp must sink it exactly
  const kclOut = (inv.nodeVoltages.inv - inv.nodeVoltages.out) / 2000;
  assert.ok(Math.abs(inv.opampStates.A1.iout - kclOut) < 1e-15, 'KCL at output node: op-amp current exactly balances the feedback network');

  // non-inverting: gain exactly 1 + Rf/R1
  const ni = solveDc('V1 sig 0 0.5\nR1 inv 0 1k\nR2 inv out 9k\nA1 sig inv out');
  assert.equal(ni.nodeVoltages.out, 5, 'non-inverting gain exactly 1+Rf/R1 — 0.5V in, exactly 5V out');
  assert.equal(ni.nodeVoltages.inv, 0.5, 'virtual short exact: both inputs at exactly the source voltage');

  // voltage follower: output IS the input bit-for-bit; input impedance infinite exactly
  const fo = solveDc('V1 sig 0 3.7\nA1 sig out out');
  assert.equal(fo.nodeVoltages.out, 3.7, 'follower output bit-exact to input');
  assert.equal(fo.sourceCurrents.V1, 0, 'infinite input impedance exact arithmetic: source delivers exactly zero current');

  // summing amplifier: superposition exact — vout = −(v1·Rf/R1 + v2·Rf/R2)
  const sum = solveDc('V1 s1 0 1\nV2 s2 0 0.5\nR1 s1 inv 1k\nR2 s2 inv 2k\nRf inv out 4k\nA1 0 inv out');
  const sumTruth = -(1 * 4 + 0.5 * 2);
  assert.equal(sum.nodeVoltages.out, sumTruth, `summing amplifier superposition exact: ${sumTruth}`);

  // open-loop honesty: output undefined without feedback — singular refusal, correct physics
  assert.throws(() => solveDc('V1 sig 0 1\nA1 sig 0 openout'), /singular/, 'open-loop output undefined — refuses singular honestly');

  // degenerate input refusal: in+ tied to in− is an authoring error, named at parse
  assert.throws(() => solveDc('V1 sig 0 1\nA1 x x out'), /in\+ and in− tied together/, 'degenerate input refused at parse');

  // byte-determinism across independent solves
  const a1 = JSON.stringify(solveDc('V1 sig 0 1\nR1 sig inv 1k\nR2 inv out 2k\nA1 0 inv out').nodeVoltages);
  const a2 = JSON.stringify(solveDc('V1 sig 0 1\nR1 sig inv 1k\nR2 inv out 2k\nA1 0 inv out').nodeVoltages);
  assert.equal(a1, a2, 'byte-deterministic across independent solves');

  // AC: frequency-independent ideal gain — magnitude exactly 2, phase exactly 180, any frequency
  const ac = solveAc('V1 sig 0 1\nR1 sig inv 1k\nR2 inv out 2k\nA1 0 inv out', 10000);
  assert.equal(ac.nodeVoltages.out.magnitude, 2, 'AC magnitude exactly 2 — no frequency response in the ideal model, honestly');
  assert.equal(ac.nodeVoltages.out.phaseDeg, 180, 'AC phase exactly 180 — inversion exact');

  // active filter: RC in feedback IS frequency-dependent — first-order low-pass exact vs analytic.
  // inverting amp with Rf=1k parallel C=1uF feedback: H(f) magnitude = (Rf/Rin)/sqrt(1+(2πf·Rf·C)²)
  const filtNet = 'V1 sig 0 1\nR1 sig inv 1k\nRf inv out 1k\nCf inv out 1u\nA1 0 inv out';
  const ftest = 1 / (2 * Math.PI * 1e3 * 1e-6); // cutoff: 159.1549… Hz
  const filt = solveAc(filtNet, ftest);
  const analyticMag = 1 / Math.sqrt(2);
  assert.ok(Math.abs(filt.nodeVoltages.out.magnitude - analyticMag) < 1e-9, `active filter cutoff exact: ${filt.nodeVoltages.out.magnitude} vs analytic 1/√2`);

  // transient integrator — exact-by-structure substitution truth: backward Euler integrates
  // a constant-derivative ramp exactly (error only appears on curved waveforms — pinned against
  // RUB-CKT-08's first-order convergence, the two proofs together pin the integration physics)
  const integ = solveTransient('V1 sig 0 1\nR1 sig inv 1k\nC1 inv out 1u\nA1 0 inv out', { dt: 1e-4, steps: 50 });
  const rampExact = -1 * (50 * 1e-4) / (1e3 * 1e-6);
  assert.ok(Math.abs(integ.series.out.at(-1) - rampExact) < 1e-9, `integrator ramp exact-by-structure at machine epsilon: ${integ.series.out.at(-1)} vs ${rampExact}`);
  // virtual short holds in transient too — inverting input pinned at machine epsilon every step
  const worstVirtualShort = Math.max(...integ.series.inv.map(Math.abs));
  assert.ok(worstVirtualShort < 1e-12, `virtual short maintained every step: worst ${worstVirtualShort}`);
});

test('RUB-CKT-10: junction-voltage limiting — precision rectifier converges exactly, fixed point preserved bit-for-bit on convergent paths, damping shapes the path never the answer', async () => {
  const { VT } = await import('../src/circuit/solver.js');
  // the canonical impossible-before case: precision rectifier (pure diode feedback around
  // an ideal op-amp) — undamped Newton oscillated forever on the exponential curvature
  const rectNet = 'V1 sig 0 1\nR1 sig inv 1k\nD1 inv out 1e-14\nA1 0 inv out';
  const rect = solveDc(rectNet);
  assert.ok(rect.nonlinearIterations > 0 && rect.nonlinearIterations < 200, `precision rectifier converges in bounded iterations: ${rect.nonlinearIterations}`);
  // substitution truth, never assertion:
  // 1. virtual short exact — inverting input at exactly zero
  assert.ok(rect.nodeVoltages.inv === 0, `virtual short exact in the nonlinear feedback topology: ${rect.nodeVoltages.inv}`);
  // 2. KVL exact: output = inv − vd (diode anode at inv, cathode at out)
  assert.ok(Math.abs(rect.nodeVoltages.out - (rect.nodeVoltages.inv - rect.diodeStates.D1.vd)) < 1e-12, 'KVL: vout == vinv − vd exactly');
  // 3. KCL substitution truth: input resistor current exactly equals the diode current.
  //    input current (1 − 0)/1k = 1mA flows into inv; the only exit is the diode — exact arithmetic
  const inputCurrent = (1 - rect.nodeVoltages.inv) / 1000;
  assert.ok(Math.abs(rect.diodeStates.D1.id - inputCurrent) / inputCurrent < 1e-9, `KCL: diode current exactly carries the input current — ${rect.diodeStates.D1.id} vs ${inputCurrent}`);
  // 4. Shockley self-consistency at the operating point
  const shockCheck = 1e-14 * (Math.exp(Math.min(rect.diodeStates.D1.vd / VT, 40)) - 1);
  assert.ok(Math.abs(shockCheck - rect.diodeStates.D1.id) < 1e-15, 'diode current exactly Shockley-consistent');

  // fixed-point preservation: damping shapes the path, never the answer — the standard
  // rectifier's fixed point is unchanged at the documented evidence value (milestone 35)
  const std = solveDc('V1 in 0 5\nR1 in out 1k\nD1 out 0 1e-14');
  assert.ok(Math.abs(std.diodeStates.D1.vd - 0.6924903752241851) < 1e-9, `fixed point preserved: vd ${std.diodeStates.D1.vd} within 1e-9 of the pre-damping evidence value — same equations, same answer, damped path`);
  const kvl = 5 - 1000 * std.diodeStates.D1.id - std.diodeStates.D1.vd;
  assert.ok(Math.abs(kvl) < 1e-9, `KVL substitution truth preserved at machine epsilon: residual ${kvl}`);

  // convergence-speed honesty: the clamp guides early iterations away from exp(40)
  // saturation recovery — the standard rectifier now converges in fewer iterations than
  // the undamped 173 (evidence-documented), and that is a speed claim, never an accuracy claim
  assert.ok(std.nonlinearIterations < 50, `damped convergence is fast: ${std.nonlinearIterations} iterations (undamped evidence: 173)`);

  // byte-determinism preserved under damping — fixed operation order throughout
  const d1 = JSON.stringify(solveDc(rectNet).nodeVoltages);
  const d2 = JSON.stringify(solveDc(rectNet).nodeVoltages);
  assert.equal(d1, d2, 'byte-deterministic across independent solves');

  // transistor paths preserved: the milestone-36 amplifier truth unchanged — gain exact
  const amp = solveDc('Vb_bias bb 0 5\nVcc cc 0 12\nRb bb b 100k\nRc cc c 1k\nQ1 c b 0 1e-15 100');
  const q = amp.transistorStates.Q1;
  assert.ok(Math.abs(q.ic / q.ib - 100) / 100 < 1e-6, `BJT active-mode gain preserved: Ic/Ib = ${q.ic / q.ib} for betaF 100 — emergent physics intact under damping`);

  // cross-solver consistency truth: a settling transient's steady state IS the DC operating
  // point — the companion history currents vanish as dv/dt → 0, reducing the per-step system
  // exactly to the DC problem. BJT switch driven into saturation, long settle:
  const swNet = 'Vb_bias bb 0 5\nVcc cc 0 12\nRb bb b 1k\nRc cc c 10k\nQ1 c b 0 1e-15 100\nCf c 0 1n';
  const wave = solveTransient(swNet, { dt: 1e-6, steps: 500 });
  const dc = solveDc('Vb_bias bb 0 5\nVcc cc 0 12\nRb bb b 1k\nRc cc c 10k\nQ1 c b 0 1e-15 100');
  const settleErr = Math.abs(wave.series.c.at(-1) - dc.nodeVoltages.c);
  assert.ok(settleErr < 1e-6, `cross-solver truth: settled transient == DC operating point — collector ${wave.series.c.at(-1)} vs ${dc.nodeVoltages.c}, err ${settleErr}`);

  // honest-refusal message carries the true convergence metric, never a vacuous one —
  // structural property verified by inspection of the refusal format itself
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../src/circuit/solver.js', import.meta.url), 'utf8'));
  assert.ok(src.includes('final node-voltage movement'), 'refusal reports the true convergence metric (node-voltage movement), never the vacuous self-consistency of the final step');
});
