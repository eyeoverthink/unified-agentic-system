// Sandbox Runtime: workspace containment, multi-root directories,
// network domain allow/deny filter, HTTP/SOCKS5 policy gate, and managed process execution.
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { newId, truncate } from '../core/util.js';
import { runSandboxedJs, resolveInWorkspace } from '../core/sandbox-js.js';
import { fetchRisk, shellRisk } from '../guard/safety-floors.js';

export function isPrivateIp(ip) {
  if (!ip) return false;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  return ip === '::1' || ip === '::' || /^f[cd]/i.test(ip) || /^fe80/i.test(ip);
}

export class SandboxRuntime {
  constructor({ cfg = null, policy = null, ledger = null, workspaceDir = null, store = null } = {}) {
    this.store = store;
    this.cfg = cfg || { workspaceDir: process.cwd(), security: { httpAllowlist: ['localhost', '127.0.0.1'] }, limits: { toolTimeoutMs: 30000 } };
    this.policy = policy;
    this.ledger = ledger;
    this.primaryRoot = path.resolve(workspaceDir || this.cfg.workspaceDir || process.cwd());
    this.workspaceRoots = [this.primaryRoot];
    // folders the operator mounted stay mounted after a restart; ones that are gone are skipped
    for (const dir of this.store?.kvGet?.('sandbox:roots', []) || []) {
      if (!this.workspaceRoots.includes(dir) && fs.existsSync(dir) && fs.statSync(dir).isDirectory()) this.workspaceRoots.push(dir);
    }
    this.processes = new Map(); // shellId -> { id, proc, command, cwd, stdout, stderr, exitCode, running, startedAt }
  }

  addWorkspaceDirectory(dirPath) {
    const resolved = path.resolve(String(dirPath || ''));
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new Error(`Directory does not exist: ${resolved}`);
    }
    if (!this.workspaceRoots.includes(resolved)) {
      this.workspaceRoots.push(resolved);
      this.store?.kvSet?.('sandbox:roots', this.workspaceRoots.slice(1));
      this.ledger?.append('sandbox.add_workspace', { dir: resolved }, 'sandbox');
    }
    return { added: resolved, roots: [...this.workspaceRoots] };
  }

  getWorkspaceRoots() {
    return [...this.workspaceRoots];
  }

  /**
   * Resolve a path inside any registered workspace root, rejecting traversal and symlink escapes.
   */
  resolvePath(targetPath, baseRoot = null) {
    const raw = String(targetPath || '.');
    const roots = baseRoot ? [path.resolve(baseRoot)] : this.workspaceRoots;
    for (const root of roots) {
      const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
      if (candidate === root || candidate.startsWith(root + path.sep)) {
        // Also verify realpath when existing to block symlink escapes
        if (fs.existsSync(candidate)) {
          const realRoot = fs.realpathSync(root);
          const realCand = fs.realpathSync(candidate);
          if (realCand !== realRoot && !realCand.startsWith(realRoot + path.sep)) {
            throw new Error(`symlink escapes workspace sandbox: ${raw}`);
          }
        }
        return candidate;
      }
    }
    // Fallback to M1 resolveInWorkspace error semantics for primary root
    return resolveInWorkspace(this.primaryRoot, raw);
  }

  /**
   * Network domain allow/deny filter + SafetyFloors + Enterprise Policy gate.
   */
  async checkNetwork(rawUrl, { allowLoopback = true, requireAllowlist = true } = {}) {
    let u;
    try {
      u = new URL(String(rawUrl));
    } catch {
      return { allow: false, reason: 'invalid URL' };
    }
    if (!['http:', 'https:'].includes(u.protocol)) {
      return { allow: false, reason: `disallowed protocol ${u.protocol}` };
    }

    const fr = fetchRisk(u.href);
    if (!fr.allow && fr.riskClass === 'ssrf') {
      return { allow: false, reason: fr.reason };
    }

    if (this.policy) {
      const pol = this.policy.checkNetworkDomain(u.hostname);
      if (!pol.allow) return { allow: false, reason: pol.reason };
    }

    const host = u.hostname.toLowerCase();
    const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
    if (isLocal && !allowLoopback) {
      return { allow: false, reason: `loopback host ${host} blocked` };
    }

    const allowlist = this.cfg?.security?.httpAllowlist || ['localhost', '127.0.0.1'];
    if (requireAllowlist && !isLocal) {
      const ok = allowlist.some((d) => host === d.toLowerCase() || host.endsWith('.' + d.toLowerCase()));
      if (!ok) {
        return { allow: false, reason: `host ${host} is not on httpAllowlist` };
      }
    }

    if (!isLocal) {
      try {
        const addrs = await dns.lookup(host, { all: true });
        if (addrs.some((a) => isPrivateIp(a.address))) {
          return { allow: false, reason: `host ${host} resolves to a private IP` };
        }
      } catch {
        // Offline DNS resolution failure — fail closed on non-local hosts
        return { allow: false, reason: `DNS lookup failed for ${host}` };
      }
    }

    return { allow: true, url: u, host };
  }

  /**
   * Evaluate a SOCKS5 / HTTP CONNECT policy target (`host`, `port`).
   */
  async evaluateProxyTarget(host, port = 443, { allowLoopback = true, requireAllowlist = false } = {}) {
    const cleanHost = String(host || '').trim().toLowerCase();
    const numPort = Number(port);
    if (!cleanHost || !Number.isInteger(numPort) || numPort < 1 || numPort > 65535) {
      return { allow: false, reason: 'invalid proxy target host/port' };
    }
    const scheme = numPort === 443 ? 'https' : 'http';
    const check = await this.checkNetwork(`${scheme}://${cleanHost}:${numPort}/`, { allowLoopback, requireAllowlist });
    this.ledger?.append('sandbox.proxy_gate', { host: cleanHost, port: numPort, allow: check.allow, reason: check.reason || 'ok' }, 'sandbox');
    return check;
  }

  /**
   * Parse a SOCKS5 CONNECT frame (RFC 1928) and check it against the domain/IP policy gate.
   */
  async checkSocks5ConnectPacket(buf) {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (b.length < 7 || b[0] !== 0x05 || b[1] !== 0x01) {
      return { allow: false, reason: 'invalid SOCKS5 CONNECT request' };
    }
    const atyp = b[3];
    let host = '';
    let portOffset = 0;
    if (atyp === 0x01 && b.length >= 10) {
      host = `${b[4]}.${b[5]}.${b[6]}.${b[7]}`;
      portOffset = 8;
    } else if (atyp === 0x03) {
      const len = b[4];
      if (b.length < 5 + len + 2) return { allow: false, reason: 'truncated SOCKS5 domain' };
      host = b.subarray(5, 5 + len).toString('utf8');
      portOffset = 5 + len;
    } else if (atyp === 0x04 && b.length >= 22) {
      const groups = [];
      for (let i = 4; i < 20; i += 2) groups.push(b.readUInt16BE(i).toString(16));
      host = `[${groups.join(':')}]`;
      portOffset = 20;
    } else {
      return { allow: false, reason: `unsupported SOCKS5 ATYP ${atyp}` };
    }
    const port = b.readUInt16BE(portOffset);
    const decision = await this.evaluateProxyTarget(host, port, { allowLoopback: true, requireAllowlist: false });
    return { ...decision, host, port };
  }

  runJs(code, { timeoutMs = 10000, cwd = null } = {}) {
    return runSandboxedJs(code, { timeoutMs, cwd: cwd ? this.resolvePath(cwd) : this.primaryRoot });
  }

  startExec(command, { cwd = null, timeoutMs = 60000, maxOutputBytes = 65536 } = {}) {
    const sr = shellRisk(command);
    if (!sr.allow) throw new Error(sr.reason);
    const resolvedCwd = cwd ? this.resolvePath(cwd) : this.primaryRoot;
    const id = newId('sh');
    const proc = spawn(String(command), {
      cwd: resolvedCwd,
      shell: true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      // posix: the shell must lead its own process group or the tree kill can only
      // signal the shell itself — the real command survives orphaned holding the
      // pipes open (duet review: a 2s timeout returned after 25s). windows kills
      // the whole tree through taskkill /T.
      detached: process.platform !== 'win32',
    });
    const rec = {
      id,
      proc,
      command: String(command),
      cwd: resolvedCwd,
      stdout: '',
      stderr: '',
      exitCode: null,
      running: true,
      timedOut: false,
      startedAt: Date.now(),
      donePromise: null,
    };
    const appendCap = (cur, chunk) => (
      Buffer.byteLength(cur, 'utf8') < maxOutputBytes ? cur + chunk.toString('utf8') : cur
    );
    proc.stdout.on('data', (d) => { rec.stdout = appendCap(rec.stdout, d); });
    proc.stderr.on('data', (d) => { rec.stderr = appendCap(rec.stderr, d); });
    const timer = setTimeout(() => {
      rec.timedOut = true;
      killTree(proc, 'SIGKILL');
    }, timeoutMs);
    rec.donePromise = new Promise((resolve) => {
      proc.on('close', (code) => {
        clearTimeout(timer);
        rec.running = false;
        rec.exitCode = code;
        resolve({
          shellId: id,
          exitCode: code,
          timedOut: rec.timedOut,
          stdout: truncate(rec.stdout, 16000),
          stderr: truncate(rec.stderr, 8000),
        });
      });
    });
    this.processes.set(id, rec);
    return rec;
  }

  async exec(command, opts = {}) {
    const rec = this.startExec(command, opts);
    if (opts.background) {
      return { shellId: rec.id, running: true, cwd: rec.cwd };
    }
    return rec.donePromise;
  }

  execOutput(shellId, { waitMs = 0 } = {}) {
    const rec = this.processes.get(shellId);
    if (!rec) throw new Error(`Unknown shellId: ${shellId}`);
    if (waitMs > 0 && rec.running) {
      return Promise.race([
        rec.donePromise,
        new Promise((r) => setTimeout(() => r({
          shellId: rec.id,
          running: rec.running,
          exitCode: rec.exitCode,
          stdout: rec.stdout,
          stderr: rec.stderr,
        }), waitMs)),
      ]);
    }
    return {
      shellId: rec.id,
      running: rec.running,
      exitCode: rec.exitCode,
      timedOut: rec.timedOut,
      stdout: rec.stdout,
      stderr: rec.stderr,
    };
  }

  writeToProcess(shellId, input) {
    const rec = this.processes.get(shellId);
    if (!rec) throw new Error(`Unknown shellId: ${shellId}`);
    if (!rec.running) throw new Error(`Process ${shellId} has already exited`);
    rec.proc.stdin.write(String(input ?? ''));
    return { ok: true, shellId, bytes: Buffer.byteLength(String(input ?? ''), 'utf8') };
  }

  killShell(shellId) {
    const rec = this.processes.get(shellId);
    if (!rec) return { ok: false, reason: `Unknown shellId: ${shellId}` };
    if (rec.running) {
      killTree(rec.proc, 'SIGTERM');
      setTimeout(() => { if (rec.running) killTree(rec.proc, 'SIGKILL'); }, 200);
    }
    return { ok: true, shellId };
  }

  shutdown() {
    for (const id of this.processes.keys()) {
      this.killShell(id);
    }
  }
}

// Kill the whole process tree of a shell-launched command. shell:true means the
// direct child is an intermediate shell — killing it alone orphans the real
// command, which then holds the pipes open and pins the host event loop. posix:
// signal the process group (-pid, valid because the spawn is detached), then the
// direct pid as fallback. windows: taskkill /T walks the tree, /F because a
// timeout/cancel deadline has already passed.
function killTree(proc, signal) {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], () => {});
    return;
  }
  try { process.kill(-proc.pid, signal); } catch { /* ignore */ }
  try { process.kill(proc.pid, signal); } catch { /* ignore */ }
}

