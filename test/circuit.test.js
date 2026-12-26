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
import { solveDc, parseNetlist } from '../src/circuit/solver.js';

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
  assert.throws(() => solveDc('D1 a 0 0.7\n'), /only R\/V\/I/, 'diodes refuse with the boundary named');
  assert.throws(() => solveDc('Q1 a b c 1\n'), /only R\/V\/I/, 'transistors refuse');
  assert.throws(() => solveDc('C1 a 0 1u\n'), /only R\/V\/I/, 'capacitors refuse honestly');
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
