// Continuous deployment: measured, rollback-verified delivery of updates to managed targets.
// A target is a directory with a verification command and an update source — a git ref or a
// file tree. Every deploy applies the update, runs the target's own verification, and keeps
// the result only when it passes; failures roll back (git reset --hard to the pre-deploy ref,
// or byte-for-byte tree restoration for file targets). Service restart is NEVER automatic:
// it is a separate, explicit, approval-backed action. Honest boundary: this is measured local
// deployment with evidence — not a remote-server deployer, not a release pipeline for teams,
// and never unattended self-modification of this runtime without operator approval.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { parseMetrics, runCommand } from '../ouroboros/loop.js';

const FILE_TREE_CAP_BYTES = 256 * 1024 * 1024; // file-target pre-image cap — larger trees are refused honestly
const FILE_TREE_CAP_FILES = 20000;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function nowIso() {
  return new Date().toISOString();
}

function rowToTarget(r) {
  if (!r) return null;
  return {
    id: r.id, path: r.path, name: r.name, verifyCommand: r.verify_command,
    sourceKind: r.source_kind, sourceRef: r.source_ref, restartCommand: r.restart_command,
    passPattern: r.pass_pattern, failPattern: r.fail_pattern, enabled: Boolean(r.enabled),
    created: r.created, actor: r.actor,
  };
}

function rowToCycle(r) {
  if (!r) return null;
  return {
    id: r.id, targetId: r.target_id, started: r.started, finished: r.finished,
    verdict: r.verdict, reason: r.reason, preState: r.pre_state, postState: r.post_state,
    metrics: JSON.parse(r.metrics_json || '{}'), rolledBack: Boolean(r.rolled_back),
    restart: r.restart, actor: r.actor,
  };
}

async function git(args, cwd) {
  const res = await runCommand(`git ${args}`, { cwd, timeoutMs: 120000 });
  return res;
}

function walkTree(root) {
  const files = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name.startsWith('.deploy-')) continue;
      const abs = path.join(d, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile()) files.push(abs);
      if (files.length > FILE_TREE_CAP_FILES) throw new Error(`file tree exceeds ${FILE_TREE_CAP_FILES} files — refusing pre-image honestly rather than deploying without rollback`);
    }
  };
  walk(root);
  return files;
}

function copyTreeOverlay(src, dest) {
  const written = [];
  const copy = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const s = path.join(d, ent.name);
      const rel = path.relative(src, s);
      const t = path.join(dest, rel);
      if (ent.isDirectory()) {
        fs.mkdirSync(t, { recursive: true });
        copy(s);
      } else if (ent.isFile()) {
        fs.mkdirSync(path.dirname(t), { recursive: true });
        fs.copyFileSync(s, t);
        written.push(rel);
      }
    }
  };
  copy(src);
  return written;
}

export class DeployEngine {
  constructor({ store, ledger, home }) {
    this.store = store;
    this.ledger = ledger;
    this.home = home;
  }

  registerTarget({ path: targetPath, name = null, verifyCommand, sourceKind, sourceRef = '', restartCommand = null, passPattern = null, failPattern = null, actor = 'operator' }) {
    if (!targetPath || !fs.existsSync(targetPath)) throw new Error(`target path does not exist: ${targetPath || '(empty)'}`);
    if (!verifyCommand) throw new Error('verification command is required — deployment without measurement is not deployment, it is hope');
    if (!['git', 'files'].includes(sourceKind)) throw new Error("source kind must be 'git' or 'files'");
    const resolved = path.resolve(targetPath);
    if (sourceKind === 'git') {
      if (!fs.existsSync(path.join(resolved, '.git'))) throw new Error('git source kind requires the target to be a git repository');
      if (!sourceRef) throw new Error("git targets need a source ref — a branch or ref to merge (e.g. 'main' or 'origin/main')");
    }
    if (sourceKind === 'files') {
      if (!sourceRef || !fs.existsSync(sourceRef)) throw new Error(`files source kind requires an existing source directory, got: ${sourceRef || '(empty)'}`);
    }
    const existing = this.store.get('SELECT id FROM deploy_targets WHERE path = ?', resolved);
    if (existing) throw new Error(`target already registered: ${resolved}`);
    const id = newId('dep');
    this.store.run(
      `INSERT INTO deploy_targets (id, path, name, verify_command, source_kind, source_ref, restart_command, pass_pattern, fail_pattern, created, actor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, resolved, name || path.basename(resolved), verifyCommand, sourceKind, sourceRef, restartCommand, passPattern, failPattern, nowIso(), actor,
    );
    this.ledger?.append('deploy.target_registered', { id, path: resolved, sourceKind, sourceRef }, actor);
    return this.getTarget(id);
  }

  getTarget(id) {
    const t = rowToTarget(this.store.get('SELECT * FROM deploy_targets WHERE id = ?', id));
    if (!t) return null;
    const last = rowToCycle(this.store.get('SELECT * FROM deploy_cycles WHERE target_id = ? ORDER BY started DESC LIMIT 1', id));
    const count = this.store.get('SELECT COUNT(*) AS n FROM deploy_cycles WHERE target_id = ?', id).n;
    return { ...t, lastCycle: last, cycles: count };
  }

  listTargets() {
    return this.store.all('SELECT id FROM deploy_targets ORDER BY created').map((r) => this.getTarget(r.id));
  }

  unregisterTarget(id, { actor = 'operator' } = {}) {
    const t = this.getTarget(id);
    if (!t) throw new Error(`target ${id} not found`);
    this.store.run('DELETE FROM deploy_targets WHERE id = ?', id);
    this.ledger?.append('deploy.target_unregistered', { id, path: t.path }, actor);
    return { unregistered: id };
  }

  async #capturePreState(target) {
    if (target.sourceKind === 'git') {
      const head = await git('rev-parse HEAD', target.path);
      if (head.exitCode !== 0) throw new Error(`cannot read git HEAD: ${head.output.slice(-300)}`);
      const dirty = await git('status --porcelain', target.path);
      if (dirty.output.trim()) {
        throw new Error('target repository is dirty — refusing to deploy over uncommitted work. Commit, stash, or clean first.');
      }
      return { kind: 'git', ref: head.output.trim().split('\n')[0] };
    }
    // files: byte-capture the whole tree (bounded — refused honestly beyond caps)
    const files = walkTree(target.path);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-deploy-preimage-'));
    let bytes = 0;
    const manifest = [];
    for (const abs of files) {
      const rel = path.relative(target.path, abs);
      const content = fs.readFileSync(abs);
      bytes += content.length;
      if (bytes > FILE_TREE_CAP_BYTES) {
        fs.rmSync(tmp, { recursive: true, force: true });
        throw new Error('file tree exceeds 256 MiB pre-image cap — refusing to deploy without rollback capability');
      }
      const dst = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, content);
      manifest.push({ rel, sha256: sha256(content) });
    }
    return { kind: 'files', preImageDir: tmp, manifest, treeHash: sha256(Buffer.from(manifest.map((m) => `${m.rel}:${m.sha256}`).join('\n'))) };
  }

  async #applyUpdate(target) {
    if (target.sourceKind === 'git') {
      // fetch first when a remote exists — honest no-op when there is none
      const remotes = await git('remote', target.path);
      if (remotes.output.trim()) {
        const fetchRes = await git('fetch --all --prune', target.path);
        if (fetchRes.exitCode !== 0) return { applied: false, detail: `git fetch failed: ${fetchRes.output.slice(-300)}` };
      }
      const merge = await git(`merge --ff-only ${target.sourceRef}`, target.path);
      if (merge.exitCode !== 0) {
        return { applied: false, detail: `merge --ff-only ${target.sourceRef} failed (diverged or nothing to merge): ${merge.output.slice(-300)}` };
      }
      if (/Already up to date/i.test(merge.output)) return { applied: false, detail: 'already up to date — nothing to deploy', noop: true };
      return { applied: true, detail: merge.output.slice(-400) };
    }
    const written = copyTreeOverlay(path.resolve(target.sourceRef), target.path);
    if (!written.length) return { applied: false, detail: 'source tree is empty — nothing to deploy', noop: true };
    return { applied: true, detail: `${written.length} files overlaid`, files: written };
  }

  async #rollback(target, preState) {
    if (preState.kind === 'git') {
      const res = await git(`reset --hard ${preState.ref}`, target.path);
      return { ok: res.exitCode === 0, detail: res.output.slice(-200), method: `git reset --hard ${preState.ref.slice(0, 8)}` };
    }
    // files: remove everything now present, restore the pre-image byte-for-byte
    const nowFiles = walkTree(target.path);
    for (const abs of nowFiles) fs.rmSync(abs, { force: true });
    copyTreeOverlay(preState.preImageDir, target.path);
    // verify byte-exactness against the manifest
    const mismatches = [];
    for (const entry of preState.manifest) {
      const abs = path.join(target.path, entry.rel);
      if (!fs.existsSync(abs) || sha256(fs.readFileSync(abs)) !== entry.sha256) mismatches.push(entry.rel);
    }
    const extra = walkTree(target.path).map((a) => path.relative(target.path, a)).filter((rel) => !preState.manifest.some((m) => m.rel === rel));
    return { ok: mismatches.length === 0 && extra.length === 0, detail: mismatches.length || extra.length ? `mismatches: ${mismatches.join(',')} extra: ${extra.join(',')}` : 'tree restored byte-for-byte (sha256-verified)', method: 'file-tree pre-image restore' };
  }

  #cleanupPreState(preState) {
    if (preState?.kind === 'files' && preState.preImageDir) {
      try { fs.rmSync(preState.preImageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  async deploy({ targetId, actor = 'operator' }) {
    const target = this.getTarget(targetId);
    if (!target) throw new Error(`deploy target ${targetId} not found`);
    if (!target.enabled) throw new Error(`deploy target ${targetId} is disabled`);
    const id = newId('dcyc');
    const started = nowIso();
    let verdict = 'failed';
    let reason = '';
    let metrics = { exitCode: -1, pass: null, fail: null, ok: false };
    let rolledBack = false;
    let preState = null;
    let postState = '';

    try {
      // 1. pre-state — rollback capability comes first, always
      preState = await this.#capturePreState(target);
      // 2. apply the update
      const apply = await this.#applyUpdate(target);
      if (!apply.applied) {
        verdict = apply.noop ? 'noop' : 'failed';
        reason = apply.detail;
        return this.#finishCycle({ id, target, started, verdict, reason, metrics, rolledBack, preState, postState, actor });
      }
      // 3. post-state marker
      if (target.sourceKind === 'git') {
        const head = await git('rev-parse HEAD', target.path);
        postState = head.output.trim().split('\n')[0];
      } else {
        postState = `overlaid:${apply.files?.length ?? 0}`;
      }
      // 4. measure — the target's own verification is the judge
      const run = await runCommand(target.verifyCommand, { cwd: target.path });
      metrics = parseMetrics(run.output, run.exitCode, { pass: target.passPattern, fail: target.failPattern });
      metrics.durationMs = run.durationMs;
      metrics.outputTail = run.output.slice(-2000);
      if (run.timedOut) metrics.timedOut = true;
      // 5. judge
      if (metrics.ok) {
        verdict = 'deployed';
        reason = `verification green — ${metrics.pass !== null ? `${metrics.pass} pass, ` : ''}${metrics.fail !== null ? `${metrics.fail} fail, ` : ''}exit ${metrics.exitCode}`;
      } else {
        verdict = 'rolled-back';
        reason = `verification failed after deploy (${metrics.fail !== null ? `${metrics.fail} failures, ` : ''}exit ${metrics.exitCode}) — rolling back`;
        const rb = await this.#rollback(target, preState);
        rolledBack = true;
        reason += `; rollback: ${rb.detail}`;
        if (!rb.ok) {
          verdict = 'rollback-failed';
          reason += ' — ROLLBACK DID NOT VERIFY CLEAN; manual intervention required';
        }
      }
    } catch (err) {
      verdict = 'failed';
      reason = err.message;
    } finally {
      this.#cleanupPreState(preState);
    }
    return this.#finishCycle({ id, target, started, verdict, reason, metrics, rolledBack, preState, postState, actor });
  }

  #finishCycle({ id, target, started, verdict, reason, metrics, rolledBack, preState, postState, actor }) {
    const finished = nowIso();
    this.store.run(
      `INSERT INTO deploy_cycles (id, target_id, started, finished, verdict, reason, pre_state, post_state, metrics_json, rolled_back, restart, actor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, target.id, started, finished, verdict, reason,
      preState ? (preState.kind === 'git' ? `git:${preState.ref}` : `files:${preState.treeHash}`) : '',
      postState, JSON.stringify({ exitCode: metrics.exitCode, pass: metrics.pass, fail: metrics.fail, durationMs: metrics.durationMs }),
      rolledBack ? 1 : 0, target.restartCommand && verdict === 'deployed' ? 'pending-operator' : 'none', actor,
    );
    this.ledger?.append('deploy.cycle', {
      id, targetId: target.id, verdict, rolledBack,
      metrics: { exitCode: metrics.exitCode, pass: metrics.pass, fail: metrics.fail },
    }, actor);
    return { id, targetId: target.id, verdict, reason, rolledBack, metrics, restart: target.restartCommand && verdict === 'deployed' ? 'pending-operator' : 'none' };
  }

  cycles({ targetId = null, limit = 50 } = {}) {
    const rows = targetId
      ? this.store.all('SELECT * FROM deploy_cycles WHERE target_id = ? ORDER BY started DESC LIMIT ?', targetId, limit)
      : this.store.all('SELECT * FROM deploy_cycles ORDER BY started DESC LIMIT ?', limit);
    return rows.map(rowToCycle);
  }

  stats() {
    const targets = this.store.get('SELECT COUNT(*) AS n FROM deploy_targets').n;
    const cycles = this.store.get('SELECT COUNT(*) AS n FROM deploy_cycles').n;
    const byVerdict = {};
    for (const row of this.store.all('SELECT verdict, COUNT(*) AS n FROM deploy_cycles GROUP BY verdict')) byVerdict[row.verdict] = row.n;
    const rolledBack = this.store.get('SELECT COUNT(*) AS n FROM deploy_cycles WHERE rolled_back = 1').n;
    return { targets, cycles, byVerdict, rolledBack };
  }
}
