// RUB-OURO-01: measurement correctness — real subprocess execution, pass/fail parsing, exit codes.
// RUB-OURO-02: the keep/rollback judgment — a breaking mutation is rolled back byte-for-byte,
// a clean mutation is kept, a measurement-only cycle mutates nothing.
// RUB-OURO-03: registry lifecycle, ledger evidence, escape refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Store } from '../src/storage/db.js';
import { Ledger } from '../src/core/ledger.js';
import { Keyring } from '../src/core/identity.js';
import { OuroborosLoop, parseMetrics } from '../src/ouroboros/loop.js';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'uas-ouro-test-'));
}

function setup() {
  const home = tmpdir();
  fs.mkdirSync(path.join(home, 'keys'), { recursive: true });
  const store = new Store(':memory:');
  const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
  return { home, store, ledger, loop: new OuroborosLoop({ store, ledger }) };
}

// build a real fixture project: a node test file + a verify command that runs it
function makeProject(home, { passing = true } = {}) {
  const dir = path.join(home, 'fixture-project');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'calc.js'), 'export function add(a, b) { return a + b; }\n');
  fs.writeFileSync(path.join(dir, 'calc.test.js'), `
import test from 'node:test';
import assert from 'node:assert/strict';
import { add } from './calc.js';
test('add works', () => assert.equal(add(1, 2), 3));
${passing ? "test('add negative', () => assert.equal(add(-1, -1), -2));" : "test('broken on purpose', () => assert.equal(add(1, 1), 5));"}
`);
  return { dir, verifyCommand: 'node --test calc.test.js' };
}

test('RUB-OURO-01: measurement correctness — real subprocess, parseMetrics, exit codes', async () => {
  const { home, loop } = setup();
  const proj = makeProject(home);
  const p = loop.registerProject({ path: proj.dir, verifyCommand: proj.verifyCommand, actor: 'test' });
  assert.ok(p.id.startsWith('obp_'));

  const m = await loop.measure(loop.getProject(p.id));
  assert.equal(m.exitCode, 0);
  assert.equal(m.ok, true);
  assert.equal(m.pass, 2, `expected 2 passes, got ${m.pass} — output tail: ${m.outputTail?.slice(-200)}`);
  assert.equal(m.fail, 0);

  // parseMetrics honesty: no counts when output lacks them
  const bare = parseMetrics('some random output', 1);
  assert.equal(bare.pass, null);
  assert.equal(bare.ok, false);

  fs.rmSync(home, { recursive: true, force: true });
});

test('RUB-OURO-02: keep/rollback judgment — breaking mutation rolled back byte-for-byte, clean kept, measurement-only inert', async () => {
  const { home, store, loop } = setup();
  const proj = makeProject(home);
  const p = loop.registerProject({ path: proj.dir, verifyCommand: proj.verifyCommand, actor: 'test' });
  const calcPath = path.join(proj.dir, 'calc.js');
  const originalBytes = fs.readFileSync(calcPath);

  // 1. breaking mutation: introduce a bug that fails the project's own tests
  const breaking = await loop.cycle({
    projectId: p.id,
    mutation: { files: [{ path: 'calc.js', content: 'export function add(a, b) { return a + b + 1; } // broken\n' }] },
    mutationLabel: 'breaking change', actor: 'test',
  });
  assert.equal(breaking.verdict, 'regressed');
  assert.equal(breaking.rolledBack, true);
  assert.equal(breaking.baseline.ok, true);
  assert.equal(breaking.after.ok, false);
  // bytes restored EXACTLY
  assert.equal(sha256(fs.readFileSync(calcPath)), sha256(originalBytes), 'rollback must restore byte-identical content');

  // 2. clean mutation: add a feature with its own test — passes grow, verdict improved/kept
  const clean = await loop.cycle({
    projectId: p.id,
    mutation: { files: [
      { path: 'calc.js', content: 'export function add(a, b) { return a + b; }\nexport function sub(a, b) { return a - b; }\n' },
      { path: 'sub.test.js', content: 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { sub } from "./calc.js";\ntest("sub works", () => assert.equal(sub(5, 3), 2));\n' },
    ] },
    mutationLabel: 'add subtraction', actor: 'test',
  });
  // note: verify command only runs calc.test.js, so passes stay 2 — verdict kept (no regression), file KEPT on disk
  assert.equal(clean.rolledBack, false);
  assert.ok(['kept', 'improved'].includes(clean.verdict), `unexpected verdict ${clean.verdict}`);
  assert.ok(fs.readFileSync(calcPath, 'utf8').includes('sub'), 'clean mutation must stay applied');

  // 3. measurement-only cycle mutates nothing
  const before = sha256(fs.readFileSync(calcPath));
  const measureOnly = await loop.cycle({ projectId: p.id, mutation: null, actor: 'test' });
  assert.equal(measureOnly.verdict, 'measurement-only');
  assert.equal(measureOnly.rolledBack, false);
  assert.equal(sha256(fs.readFileSync(calcPath)), before);

  // 4. broken baseline honesty: a mutation may not hide behind an already-failing project
  fs.writeFileSync(path.join(proj.dir, 'calc.test.js'), `
import test from 'node:test';
import assert from 'node:assert/strict';
test('intentionally broken baseline', () => assert.equal(1, 2));
`);
  const sneaky = await loop.cycle({
    projectId: p.id,
    mutation: { files: [{ path: 'sneaky.js', content: '// nothing useful\n' }] },
    actor: 'test',
  });
  assert.equal(sneaky.verdict, 'regressed');
  assert.match(sneaky.reason, /broken baseline/);
  assert.equal(sneaky.rolledBack, true);
  assert.ok(!fs.existsSync(path.join(proj.dir, 'sneaky.js')), 'new file from a rejected mutation must be removed on rollback');

  // cycle history recorded
  const cycles = loop.cycles({ projectId: p.id });
  assert.ok(cycles.length >= 4);
  assert.ok(cycles.some((c) => c.verdict === 'regressed' && c.rolled_back === 1));

  const stats = loop.stats();
  assert.ok(stats.rolledBack >= 2);

  fs.rmSync(home, { recursive: true, force: true });
});

test('RUB-OURO-03: registry lifecycle, escape refusal, ledger evidence', async () => {
  const { home, store, loop } = setup();
  const proj = makeProject(home);

  // duplicate registration refused
  const p = loop.registerProject({ path: proj.dir, verifyCommand: proj.verifyCommand, actor: 'test' });
  assert.throws(() => loop.registerProject({ path: proj.dir, verifyCommand: 'x' }), /already registered/);
  assert.throws(() => loop.registerProject({ path: path.join(proj.dir, 'nonexistent'), verifyCommand: 'x' }), /not found/);
  assert.throws(() => loop.registerProject({ path: proj.dir, verifyCommand: '' }), /verifyCommand required/);

  // mutation path escape refused before any write
  await assert.rejects(() => loop.cycle({
    projectId: p.id,
    mutation: { files: [{ path: '../../evil.txt', content: 'escape' }] },
    actor: 'test',
  }), /escapes the project/);
  assert.ok(!fs.existsSync(path.join(home, 'evil.txt')));

  // ledger evidence across the lifecycle
  await loop.cycle({ projectId: p.id, mutation: null, actor: 'test' });
  const kinds = new Set(store.all("SELECT kind FROM ledger WHERE kind LIKE 'ouroboros.%'").map((r) => r.kind));
  assert.ok(kinds.has('ouroboros.project_registered'));
  assert.ok(kinds.has('ouroboros.cycle'));

  // unregister
  const gone = loop.unregisterProject(p.id, {});
  assert.equal(gone.removed, true);
  assert.equal(loop.getProject(p.id), null);

  fs.rmSync(home, { recursive: true, force: true });
});
