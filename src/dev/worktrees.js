// Dev Mode Git Worktrees & Commit Tracker (.uas/worktrees/dev-* prefix).
// Distinct from M3 swarm/worktree-coordinator (.uas/worktrees/swarm-*).
// Falls back cleanly when workspace is not a git repo and cleans up on shutdown().
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { newId, nowIso } from '../core/util.js';

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export class DevWorktrees {
  constructor({ cfg = null, store = null, ledger = null, workspaceDir = null } = {}) {
    this.cfg = cfg;
    this.store = store;
    this.ledger = ledger;
    this.repoDir = path.resolve(workspaceDir || cfg?.workspaceDir || process.cwd());
    this.worktreesRoot = path.join(this.repoDir, '.uas', 'worktrees');
    this.active = new Map(); // id -> { id, branch, path, isGit, repoId, taskId, status, created }
  }

  isGitRepo(dir = this.repoDir) {
    try {
      return runGit(dir, ['rev-parse', '--is-inside-work-tree']) === 'true';
    } catch {
      return false;
    }
  }

  registerRepo({ path: repoPath = this.repoDir, remoteUrl = null, forgeType = 'local', branch = null } = {}) {
    const abs = path.resolve(repoPath);
    const curBranch = branch || (this.isGitRepo(abs) ? runGit(abs, ['rev-parse', '--abbrev-ref', 'HEAD']) : 'main');
    const id = newId('repo');
    const rec = { id, path: abs, remoteUrl, forgeType, branch: curBranch, created: nowIso() };
    this.store?.run(
      'INSERT INTO dev_repos (id, path, remote_url, forge_type, branch, created) VALUES (?, ?, ?, ?, ?, ?)',
      id, abs, remoteUrl, forgeType, curBranch, rec.created,
    );
    return rec;
  }

  create({ branch = null, taskId = null, repoId = null, repoDir = this.repoDir } = {}) {
    const id = newId('dev');
    const folderName = `dev-${id.replace(/^dev_/, '')}`;
    const wtPath = path.join(this.worktreesRoot, folderName);
    const branchName = branch || `uas/${folderName}`;
    fs.mkdirSync(this.worktreesRoot, { recursive: true });

    const isGit = this.isGitRepo(repoDir);
    if (isGit) {
      try {
        runGit(repoDir, ['worktree', 'add', '-b', branchName, wtPath]);
      } catch {
        // Branch may already exist or repo has no commits yet
        fs.mkdirSync(wtPath, { recursive: true });
      }
    } else {
      fs.mkdirSync(wtPath, { recursive: true });
    }

    const rec = {
      id,
      repoId,
      repoDir: path.resolve(repoDir),
      branch: branchName,
      path: wtPath,
      taskId,
      isGit,
      status: 'active',
      created: nowIso(),
    };
    this.active.set(id, rec);
    this.store?.run(
      'INSERT INTO dev_worktrees (id, repo_id, branch, path, task_id, status, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, repoId, branchName, wtPath, taskId, 'active', rec.created,
    );
    this.ledger?.append('dev.worktree.create', { id, branch: branchName, path: wtPath }, 'dev');
    return rec;
  }

  list() {
    if (this.store) {
      return this.store.all('SELECT * FROM dev_worktrees ORDER BY created DESC LIMIT 100');
    }
    return [...this.active.values()];
  }

  diff(worktreeId) {
    const wt = this.active.get(worktreeId);
    if (!wt) throw new Error(`Unknown dev worktree: ${worktreeId}`);
    if (!this.isGitRepo(wt.path)) return '';
    try {
      return runGit(wt.path, ['diff']);
    } catch {
      return '';
    }
  }

  commit(worktreeId, message) {
    const wt = this.active.get(worktreeId);
    if (!wt) throw new Error(`Unknown dev worktree: ${worktreeId}`);
    if (!this.isGitRepo(wt.path)) return { ok: false, reason: 'not a git repository' };
    runGit(wt.path, ['add', '-A']);
    const out = runGit(wt.path, ['commit', '-m', String(message || 'uas dev commit')]);
    const sha = runGit(wt.path, ['rev-parse', 'HEAD']);
    this.ledger?.append('dev.worktree.commit', { id: worktreeId, sha }, 'dev');
    return { ok: true, sha, output: out };
  }

  remove(worktreeId) {
    const wt = this.active.get(worktreeId);
    if (!wt) return false;
    if (wt.isGit && this.isGitRepo(wt.repoDir)) {
      try { runGit(wt.repoDir, ['worktree', 'remove', '--force', wt.path]); } catch { /* fallback fs rm */ }
    }
    if (fs.existsSync(wt.path)) {
      fs.rmSync(wt.path, { recursive: true, force: true });
    }
    wt.status = 'removed';
    this.active.delete(worktreeId);
    this.store?.run("UPDATE dev_worktrees SET status = 'removed' WHERE id = ?", worktreeId);
    return true;
  }

  shutdown() {
    for (const id of [...this.active.keys()]) {
      this.remove(id);
    }
    // Clean up any orphaned dev-* directories under .uas/worktrees
    if (fs.existsSync(this.worktreesRoot)) {
      for (const entry of fs.readdirSync(this.worktreesRoot)) {
        if (entry.startsWith('dev-')) {
          fs.rmSync(path.join(this.worktreesRoot, entry), { recursive: true, force: true });
        }
      }
    }
  }
}
