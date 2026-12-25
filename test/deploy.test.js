// RUB-DEPLOY-01/02/03: continuous deployment — measured, rollback-verified, honestly bounded.
// Uses real git repositories and real node --test verification subprocesses in temp fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/storage/db.js';
import { Ledger } from '../src/core/ledger.js';
import { Keyring } from '../src/core/identity.js';
import { DeployEngine } from '../src/deploy/engine.js';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-deploy-test-'));
  const store = new Store(path.join(home, 'test.db'));
  const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
  const deploy = new DeployEngine({ store, ledger, home });
  const cleanup = async () => {
    // Windows holds file locks while spawned git/node children finish exiting (git can also
    // detach auto-gc children even with gc.auto=0 in some operations). Cleanup is hygiene,
    // not verification: retry asynchronously, then leave remaining litter to the OS temp
    // cleaner rather than failing a green test on lock semantics.
    for (let i = 0; i < 15; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); return; } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 400));
    }
  };
  return { home, store, ledger, deploy, cleanup };
}

function gitInit(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const opts = { cwd: dir, stdio: 'pipe' };
  execFileSync('git', ['init', '-b', 'main'], opts);
  execFileSync('git', ['config', 'gc.auto', '0'], opts); // no detached auto-gc children holding Windows file locks
  execFileSync('git', ['-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '--allow-empty', '-m', 'init'], opts);
}

function gitCommit(dir, message) {
  const opts = { cwd: dir, stdio: 'pipe' };
  execFileSync('git', ['add', '-A'], opts);
  execFileSync('git', ['-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '-m', message], opts);
  return execFileSync('git', ['rev-parse', 'HEAD'], opts).toString().trim();
}

function writeProject(dir, broken = false) {
  fs.writeFileSync(path.join(dir, 'calc.js'), broken
    ? 'export function add(a, b) { return a + b + 1; } // sabotage\n'
    : 'export function add(a, b) { return a + b; }\n');
  fs.writeFileSync(path.join(dir, 'calc.test.js'), [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { add } from "./calc.js";',
    'test("add works", () => assert.equal(add(1, 2), 3));',
    '',
  ].join('\n'));
}

test('RUB-DEPLOY-01: git deploy — green update kept, breaking update rolled back to the exact pre-deploy ref', async (t) => {
  const { home, deploy, cleanup } = fixture();
  t.after(cleanup);

  // upstream repo: the source of truth; target: a clone
  const upstream = path.join(home, 'upstream');
  gitInit(upstream);
  writeProject(upstream);
  gitCommit(upstream, 'working calc');
  const target = path.join(home, 'target');
  execFileSync('git', ['clone', upstream, target], { stdio: 'pipe' });

  const reg = deploy.registerTarget({
    path: target, verifyCommand: 'node --test calc.test.js',
    sourceKind: 'git', sourceRef: 'origin/main',
  });
  assert.ok(reg.id.startsWith('dep_'));

  // good update upstream -> deploy keeps it
  writeProject(upstream);
  fs.writeFileSync(path.join(upstream, 'feature.js'), 'export const version = 2;\n');
  gitCommit(upstream, 'add feature');
  const good = await deploy.deploy({ targetId: reg.id });
  assert.equal(good.verdict, 'deployed', good.reason);
  assert.equal(good.metrics.pass, 1);
  assert.equal(good.rolledBack, false);
  assert.ok(fs.existsSync(path.join(target, 'feature.js')), 'feature file deployed');

  // deploying again with nothing new upstream is an honest noop
  const noop = await deploy.deploy({ targetId: reg.id });
  assert.equal(noop.verdict, 'noop', noop.reason);

  // breaking update upstream -> deploy rolls back to the exact pre-deploy ref
  const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: target }).toString().trim();
  writeProject(upstream, true);
  gitCommit(upstream, 'sabotage calc');
  const bad = await deploy.deploy({ targetId: reg.id });
  assert.equal(bad.verdict, 'rolled-back', bad.reason);
  assert.equal(bad.rolledBack, true);
  const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: target }).toString().trim();
  assert.equal(headAfter, headBefore, 'git ref restored exactly');
  const calcContent = fs.readFileSync(path.join(target, 'calc.js'), 'utf8');
  assert.ok(!calcContent.includes('sabotage'), 'sabotage content rolled back');
  assert.ok(calcContent.includes('return a + b;'), 'working content restored');
});

test('RUB-DEPLOY-02: dirty-repo refusal, files-target overlay + byte-exact rollback, ledger evidence', async (t) => {
  const { home, store, deploy, cleanup } = fixture();
  t.after(cleanup);

  // dirty git repo is refused BEFORE any mutation
  const repoDir = path.join(home, 'dirty-repo');
  gitInit(repoDir);
  writeProject(repoDir);
  gitCommit(repoDir, 'baseline');
  fs.writeFileSync(path.join(repoDir, 'dirty.txt'), 'uncommitted work\n');
  const reg = deploy.registerTarget({
    path: repoDir, verifyCommand: 'node --test calc.test.js', sourceKind: 'git', sourceRef: 'main',
  });
  const refused = await deploy.deploy({ targetId: reg.id });
  assert.equal(refused.verdict, 'failed');
  assert.ok(refused.reason.includes('dirty'), `reason should cite dirtiness: ${refused.reason}`);
  assert.ok(fs.existsSync(path.join(repoDir, 'dirty.txt')), 'uncommitted work untouched');
  fs.rmSync(path.join(repoDir, 'dirty.txt'));

  // files target: overlay deploy of a breaking tree rolls back byte-for-byte
  const fileTarget = path.join(home, 'file-target');
  fs.mkdirSync(fileTarget, { recursive: true });
  writeProject(fileTarget);
  const preBytes = sha256(fs.readFileSync(path.join(fileTarget, 'calc.js')));
  const fileSource = path.join(home, 'file-source');
  fs.mkdirSync(fileSource, { recursive: true });
  fs.writeFileSync(path.join(fileSource, 'calc.js'), 'export function add(a, b) { return 0; } // broken\n');
  fs.writeFileSync(path.join(fileSource, 'new-file.js'), 'export const x = 1;\n');

  const fileReg = deploy.registerTarget({
    path: fileTarget, verifyCommand: 'node --test calc.test.js', sourceKind: 'files', sourceRef: fileSource,
  });
  const fileDeploy = await deploy.deploy({ targetId: fileReg.id });
  assert.equal(fileDeploy.verdict, 'rolled-back', fileDeploy.reason);
  assert.equal(fileDeploy.rolledBack, true);
  assert.equal(sha256(fs.readFileSync(path.join(fileTarget, 'calc.js'))), preBytes, 'calc.js restored byte-for-byte');
  assert.ok(!fs.existsSync(path.join(fileTarget, 'new-file.js')), 'deployed extra file removed by rollback');
  assert.ok(fileDeploy.reason.includes('byte-for-byte') || fileDeploy.reason.includes('restored'), `rollback evidence in reason: ${fileDeploy.reason}`);

  // a good files deploy is kept
  fs.writeFileSync(path.join(fileSource, 'calc.js'), 'export function add(a, b) { return a + b; }\nexport const v = 3;\n');
  const goodDeploy = await deploy.deploy({ targetId: fileReg.id });
  assert.equal(goodDeploy.verdict, 'deployed', goodDeploy.reason);
  assert.ok(fs.readFileSync(path.join(fileTarget, 'calc.js'), 'utf8').includes('v = 3'));

  // ledger evidence
  const kinds = new Set(store.all("SELECT kind FROM ledger WHERE kind LIKE 'deploy.%'").map((r) => r.kind));
  assert.ok(kinds.has('deploy.target_registered'), 'registration in ledger');
  assert.ok(kinds.has('deploy.cycle'), 'cycles in ledger');
});

test('RUB-DEPLOY-03: registration validation + restart never automatic', async (t) => {
  const { home, deploy, cleanup } = fixture();
  t.after(cleanup);

  // missing verify command refused
  assert.throws(() => deploy.registerTarget({ path: home, sourceKind: 'files', sourceRef: home }), /verification command/i);
  // nonexistent path refused
  assert.throws(() => deploy.registerTarget({ path: path.join(home, 'nope'), verifyCommand: 'x', sourceKind: 'git', sourceRef: 'main' }), /does not exist/);
  // git kind on non-repo refused
  assert.throws(() => deploy.registerTarget({ path: home, verifyCommand: 'x', sourceKind: 'git', sourceRef: 'main' }), /git repository/);
  // files kind with missing source refused
  assert.throws(() => deploy.registerTarget({ path: home, verifyCommand: 'x', sourceKind: 'files' }), /source directory/);

  // restart is reported as pending-operator, never executed by deploy
  const tgt = path.join(home, 'restart-target');
  fs.mkdirSync(tgt, { recursive: true });
  writeProject(tgt);
  const src = path.join(home, 'restart-source');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'extra.js'), 'export const e = 1;\n');
  const marker = path.join(home, 'restart-marker.txt');
  const reg = deploy.registerTarget({
    path: tgt, verifyCommand: 'node --test calc.test.js', sourceKind: 'files', sourceRef: src,
    restartCommand: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'restarted')"`,
  });
  const res = await deploy.deploy({ targetId: reg.id });
  assert.equal(res.verdict, 'deployed', res.reason);
  assert.equal(res.restart, 'pending-operator');
  assert.ok(!fs.existsSync(marker), 'restart command MUST NOT have run automatically');
});
