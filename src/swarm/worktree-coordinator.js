// Orca-style Swarm Worktree Coordinator: creates/lists/cleans isolated git worktrees
// under .uas/worktrees/swarm-* (distinct from M4 dev/worktrees.js .uas/worktrees/dev-*),
// with graceful directory fallback when not in a git repo, and automatic cleanup on shutdown().
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { newId, nowIso } from '../core/util.js';

const execFileAsync = promisify(execFile);

export class WorktreeCoordinator {
  constructor({ repoDir = process.cwd(), worktreeBase = null, ledger = null, bus = null } = {}) {
    this.repoDir = path.resolve(repoDir);
    this.worktreeBase = path.resolve(worktreeBase || path.join(this.repoDir, '.uas', 'worktrees'));
    this.ledger = ledger;
    this.bus = bus;
    this.active = new Map(); // id -> { id, name, branch, path, mode, created }
  }

  async isGitRepo() {
    if (!fs.existsSync(this.repoDir)) return false;
    try {
      const { stdout: inside } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: this.repoDir, windowsHide: true });
      if (inside.trim() !== 'true') return false;
      const { stdout: topRaw } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: this.repoDir, windowsHide: true });
      const top = path.resolve(topRaw.trim());
      const home = path.resolve(os.homedir());
      const tmp = path.resolve(os.tmpdir());
      // Never hijack an ancestor repo at $HOME or outside os.tmpdir() when repoDir is in os.tmpdir()
      if (top === home && this.repoDir !== home) return false;
      if ((this.repoDir === tmp || this.repoDir.startsWith(tmp + path.sep)) && !(top === tmp || top.startsWith(tmp + path.sep))) {
        return false;
      }
      // Ensure at least one commit exists so `git worktree add` can branch cleanly
      await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: this.repoDir, windowsHide: true });
      return true;
    } catch {
      return false;
    }
  }

  async create(name = '', { baseRef = 'HEAD', branchName = null } = {}) {
    const safeName = String(name || newId('wt')).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'worker';
    const id = `swarm-${safeName}-${Date.now().toString(36)}`;
    const wtPath = path.join(this.worktreeBase, id);
    const branch = branchName || `swarm/${id}`;
    fs.mkdirSync(this.worktreeBase, { recursive: true });

    const gitOk = await this.isGitRepo();
    let mode = 'fallback';
    if (gitOk) {
      try {
        await execFileAsync('git', ['worktree', 'add', '-b', branch, wtPath, baseRef], { cwd: this.repoDir, windowsHide: true });
        mode = 'git';
      } catch {
        // Fall back to isolated directory if branch/worktree creation fails
        fs.mkdirSync(wtPath, { recursive: true });
        mode = 'fallback';
      }
    } else {
      fs.mkdirSync(wtPath, { recursive: true });
    }

    const record = { id, name: safeName, branch, path: wtPath, mode, created: nowIso() };
    this.active.set(id, record);
    this.ledger?.append('swarm.worktree_create', { id, mode, branch }, 'swarm');
    this.bus?.publish('swarm.worktree_create', record);
    return record;
  }

  async list() {
    const results = new Map();
    if (await this.isGitRepo()) {
      try {
        const { stdout } = await execFileAsync('git', ['worktree', 'list', '--porcelain'], { cwd: this.repoDir, windowsHide: true });
        let cur = null;
        for (const line of stdout.split(/\r?\n/)) {
          if (line.startsWith('worktree ')) {
            if (cur) results.set(path.resolve(cur.path), cur);
            cur = { path: path.resolve(line.slice(9).trim()), branch: null, mode: 'git' };
          } else if (line.startsWith('branch ') && cur) {
            cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
          }
        }
        if (cur) results.set(path.resolve(cur.path), cur);
      } catch { /* ignore */ }
    }

    const out = [];
    if (fs.existsSync(this.worktreeBase)) {
      for (const entry of fs.readdirSync(this.worktreeBase)) {
        if (!entry.startsWith('swarm-')) continue;
        const p = path.resolve(path.join(this.worktreeBase, entry));
        const tracked = this.active.get(entry);
        const gitInfo = results.get(p);
        out.push({
          id: entry,
          name: tracked?.name || entry,
          path: p,
          branch: gitInfo?.branch || tracked?.branch || null,
          mode: gitInfo ? 'git' : (tracked?.mode || 'fallback'),
          created: tracked?.created || null,
        });
      }
    }
    return out;
  }

  async remove(idOrPath, { deleteBranch = true } = {}) {
    const targetId = path.basename(String(idOrPath));
    const tracked = this.active.get(targetId);
    const wtPath = tracked?.path || path.join(this.worktreeBase, targetId);
    const resolved = path.resolve(wtPath);

    if (await this.isGitRepo()) {
      try {
        await execFileAsync('git', ['worktree', 'remove', '--force', resolved], { cwd: this.repoDir, windowsHide: true });
      } catch { /* may be fallback dir */ }
      if (deleteBranch && tracked?.branch) {
        try {
          await execFileAsync('git', ['branch', '-D', tracked.branch], { cwd: this.repoDir, windowsHide: true });
        } catch { /* ignore */ }
      }
      try {
        await execFileAsync('git', ['worktree', 'prune'], { cwd: this.repoDir, windowsHide: true });
      } catch { /* ignore */ }
    }

    if (fs.existsSync(resolved)) {
      fs.rmSync(resolved, { recursive: true, force: true });
    }
    this.active.delete(targetId);
    this.ledger?.append('swarm.worktree_remove', { id: targetId }, 'swarm');
    this.bus?.publish('swarm.worktree_remove', { id: targetId });
    return { removed: true, id: targetId };
  }

  async cleanupAll() {
    const items = await this.list();
    for (const item of items) {
      await this.remove(item.id);
    }
    return items.length;
  }

  async shutdown() {
    return this.cleanupAll();
  }
}
