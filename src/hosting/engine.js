// Service hosting engine: supervised long-running child processes with lifecycle,
// bounded log capture, health probes, and honest restart policy.
//
// Honest boundary: hosted services run UNSANDBOXED as the operator user — this is a
// convenience supervisor, not a security boundary. It does not sandbox file system,
// network, or process access. No TLS termination, no internet exposure, no boot
// resurrection in v1 — services stop when the agency stops.
import { spawn } from 'node:child_process';
import net from 'node:net';
import crypto from 'node:crypto';
import { newId, nowIso } from '../core/util.js';

const STATES = ['registered', 'starting', 'healthy', 'unhealthy', 'exited', 'stopped', 'failed'];
const RESTART_POLICIES = ['never', 'on-failure'];
const MAX_LOG_CHARS = 256 * 1024; // 256 KiB ring per service
const CRASH_LOOP_WINDOW_MS = 10_000; // exits faster than this count toward crash-loop detection
const HEALTH_INTERVAL_MS = 5_000;
const HEALTH_TIMEOUT_MS = 2_000;

function scrubEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('NODE_TEST') || key === 'NODE_V8_COVERAGE') delete env[key];
  }
  return env;
}

function checkPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

export class HostEngine {
  constructor({ store, ledger = null, bus = null } = {}) {
    if (!store) throw new Error('HostEngine requires a store');
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.children = new Map(); // serviceId -> { child, logTail, since, probeTimer, backoffMs }
    this.stopping = false;
  }

  #row(r) {
    if (!r) return null;
    return {
      id: r.id, name: r.name, command: r.command, args: JSON.parse(r.args_json || '[]'),
      cwd: r.cwd, env: JSON.parse(r.env_json || '{}'), port: r.port, healthPath: r.health_path,
      restartPolicy: r.restart_policy, maxRestarts: r.max_restarts, state: r.state,
      pid: r.pid, exitCode: r.exit_code, exitSignal: r.exit_signal,
      restartCount: r.restart_count, lastExit: r.last_exit,
      created: r.created, updated: r.updated, actor: r.actor,
    };
  }

  get(idOrName) {
    const r = this.store.get('SELECT * FROM hosted_services WHERE id = ? OR name = ?', idOrName, idOrName);
    return this.#row(r);
  }

  list() {
    return this.store.all('SELECT * FROM hosted_services ORDER BY created DESC').map((r) => this.#row(r));
  }

  register({ name, command, args = [], cwd, env = {}, port = null, healthPath = '/', restartPolicy = 'never', maxRestarts = 5, actor = 'operator' }) {
    name = String(name || '').trim();
    if (!name) throw new Error('service name required');
    if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(name)) throw new Error('service name must be lowercase alphanumeric with dashes');
    if (!command || typeof command !== 'string') throw new Error('command required');
    if (!Array.isArray(args)) throw new Error('args must be an array');
    if (!cwd || typeof cwd !== 'string') throw new Error('cwd required');
    if (!RESTART_POLICIES.includes(restartPolicy)) throw new Error(`restart policy must be one of: ${RESTART_POLICIES.join(', ')}`);
    if (port != null) {
      port = Number(port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port must be an integer 1..65535');
    }
    if (this.get(name)) throw new Error(`service ${name} already registered`);
    const id = newId('svc');
    const now = nowIso();
    this.store.run(
      `INSERT INTO hosted_services (id, name, command, args_json, cwd, env_json, port, health_path, restart_policy, max_restarts, state, created, updated, actor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'registered', ?, ?, ?)`,
      id, name, command, JSON.stringify(args.map(String)), cwd, JSON.stringify(env), port, healthPath, restartPolicy, maxRestarts, now, now, actor,
    );
    this.ledger?.append('host.register', { id, name, command, port }, actor);
    this.bus?.publish('host.register', { id, name });
    return this.get(id);
  }

  unregister(idOrName, actor = 'operator') {
    const svc = this.get(idOrName);
    if (!svc) throw new Error('service not found');
    if (this.children.has(svc.id)) throw new Error('service is running — stop it before unregistering');
    this.store.run('DELETE FROM hosted_services WHERE id = ?', svc.id);
    this.ledger?.append('host.unregister', { id: svc.id, name: svc.name }, actor);
    return { unregistered: svc.name };
  }

  #setState(svc, state, extra = {}) {
    this.store.run(
      'UPDATE hosted_services SET state = ?, pid = ?, exit_code = ?, exit_signal = ?, restart_count = ?, last_exit = ?, updated = ? WHERE id = ?',
      state,
      extra.pid !== undefined ? extra.pid : svc.pid,
      extra.exitCode !== undefined ? extra.exitCode : svc.exitCode,
      extra.exitSignal !== undefined ? extra.exitSignal : svc.exitSignal,
      extra.restartCount !== undefined ? extra.restartCount : svc.restartCount,
      extra.lastExit !== undefined ? extra.lastExit : svc.lastExit,
      nowIso(), svc.id,
    );
    Object.assign(svc, { state, ...extra });
    this.bus?.publish('host.state', { id: svc.id, name: svc.name, state });
  }

  #appendLog(entry, chunk) {
    entry.logTail += chunk;
    if (entry.logTail.length > MAX_LOG_CHARS) entry.logTail = entry.logTail.slice(-MAX_LOG_CHARS);
    this.bus?.publish('host.log', { id: entry.id, chunk });
  }

  async start(idOrName, actor = 'operator') {
    const svc = this.get(idOrName);
    if (!svc) throw new Error('service not found');
    if (this.children.has(svc.id)) throw new Error('service already running');
    if (this.stopping) throw new Error('host engine is shutting down');

    if (svc.port != null) {
      const free = await checkPortFree(svc.port);
      if (!free) throw new Error(`port ${svc.port} is already in use — hosting honestly refuses instead of hijacking it`);
    }

    this.#setState(svc, 'starting', { exitCode: null, exitSignal: null });
    this.ledger?.append('host.start', { id: svc.id, name: svc.name, command: svc.command }, actor);

    const child = spawn(svc.command, svc.args, {
      cwd: svc.cwd,
      env: { ...scrubEnv(), ...svc.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });

    const entry = {
      id: svc.id,
      child,
      logTail: '',
      since: Date.now(),
      probeTimer: null,
      intentionalStop: false,
    };
    this.children.set(svc.id, entry);

    child.stdout.on('data', (d) => this.#appendLog(entry, String(d)));
    child.stderr.on('data', (d) => this.#appendLog(entry, String(d)));
    child.on('error', (err) => {
      this.#appendLog(entry, `\n[host] spawn error: ${err.message}\n`);
    });
    child.on('exit', (code, signal) => this.#onExit(svc, entry, code, signal, actor));

    this.#setState(svc, svc.port ? 'starting' : 'healthy', { pid: child.pid });
    if (!svc.port) this.#setState(svc, 'healthy', { pid: child.pid });
    if (svc.port) this.#startProbing(svc, entry);
    return this.get(svc.id);
  }

  #startProbing(svc, entry) {
    const probe = async () => {
      if (!this.children.has(svc.id)) return;
      const ok = await new Promise((resolve) => {
        const req = net.connect({ host: '127.0.0.1', port: svc.port, timeout: HEALTH_TIMEOUT_MS }, () => {
          // TCP connect success means the service is listening; HTTP-level probing happens
          // in verification. destroy immediately — we only need reachability.
          req.destroy();
          resolve(true);
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
      });
      const current = this.get(svc.id);
      if (!current || !this.children.has(svc.id)) return;
      if (ok && current.state !== 'healthy') this.#setState(current, 'healthy');
      if (!ok && current.state === 'healthy') this.#setState(current, 'unhealthy');
      if (ok) entry.everHealthy = true;
      // probe faster until the service first comes up — a slow first probe would leave
      // a healthy service looking 'starting' for seconds
      entry.probeTimer = setTimeout(probe, entry.everHealthy ? HEALTH_INTERVAL_MS : 800);
    };
    entry.probeTimer = setTimeout(probe, 300);
  }

  #onExit(svc, entry, code, signal, actor) {
    if (!this.children.has(svc.id)) return;
    if (entry.probeTimer) clearTimeout(entry.probeTimer);
    this.children.delete(svc.id);
    const lifetimeMs = Date.now() - entry.since;
    const crashed = !entry.intentionalStop;
    const fresh = this.get(svc.id) || svc;
    const restartCount = (crashed && lifetimeMs < CRASH_LOOP_WINDOW_MS) ? fresh.restartCount + 1 : fresh.restartCount;

    this.store.run(
      'UPDATE hosted_services SET pid = NULL, exit_code = ?, exit_signal = ?, restart_count = ?, last_exit = ?, updated = ? WHERE id = ?',
      code, signal, restartCount, nowIso(), nowIso(), svc.id,
    );
    this.ledger?.append('host.exit', { id: svc.id, name: svc.name, code, signal, intentional: entry.intentionalStop }, actor);
    this.bus?.publish('host.exit', { id: svc.id, name: svc.name, code, signal });

    const updated = this.get(svc.id);
    if (entry.intentionalStop || this.stopping) {
      this.#setState(updated, 'stopped');
      return;
    }

    const shouldRestart = updated.restartPolicy === 'on-failure'
      && code !== 0
      && restartCount <= updated.maxRestarts;
    if (shouldRestart) {
      const backoffMs = Math.min(500 * 2 ** restartCount, 30_000);
      this.#setState(updated, 'starting', { restartCount });
      setTimeout(() => {
        if (this.stopping) return;
        this.start(svc.id, actor).catch(() => { /* surfaced in state */ });
      }, backoffMs);
    } else {
      const crashLooped = updated.restartPolicy === 'on-failure' && restartCount > updated.maxRestarts;
      this.#setState(updated, code === 0 ? 'exited' : crashLooped ? 'failed' : 'exited', { restartCount });
    }
  }

  stop(idOrName, actor = 'operator') {
    const svc = this.get(idOrName);
    if (!svc) throw new Error('service not found');
    const entry = this.children.get(svc.id);
    if (!entry) throw new Error('service is not running');
    entry.intentionalStop = true;
    this.ledger?.append('host.stop', { id: svc.id, name: svc.name }, actor);
    entry.child.kill('SIGTERM');
    // escalate to SIGKILL if SIGTERM is ignored — honest supervision means stop means stop
    setTimeout(() => {
      if (this.children.has(svc.id)) {
        try { entry.child.kill('SIGKILL'); } catch { /* already dead */ }
      }
    }, 3000);
    return { stopping: svc.name };
  }

  async restart(idOrName, actor = 'operator') {
    const svc = this.get(idOrName);
    if (!svc) throw new Error('service not found');
    if (this.children.has(svc.id)) {
      this.stop(svc.id, actor);
      // wait for exit before respawning — bounded
      const deadline = Date.now() + 6000;
      while (this.children.has(svc.id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    return this.start(svc.id, actor);
  }

  logs(idOrName) {
    const svc = this.get(idOrName);
    if (!svc) throw new Error('service not found');
    const entry = this.children.get(svc.id);
    return {
      id: svc.id,
      name: svc.name,
      running: Boolean(entry),
      // only the live tail is kept — services that exit lose their in-memory log,
      // which the UI states honestly
      tail: entry ? entry.logTail.slice(-8192) : '',
      bounded: true,
    };
  }

  async shutdown() {
    this.stopping = true;
    for (const [id, entry] of this.children) {
      entry.intentionalStop = true;
      try { entry.child.kill('SIGTERM'); } catch { /* ignore */ }
    }
    const deadline = Date.now() + 4000;
    while (this.children.size && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    for (const [, entry] of this.children) {
      try { entry.child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    this.children.clear();
  }

  capabilities() {
    return {
      states: STATES,
      restartPolicies: RESTART_POLICIES,
      boundary: 'hosted services run unsandboxed as the operator user — supervision is lifecycle convenience, not a security boundary; no TLS termination, no internet exposure, no boot resurrection: services stop when the agency stops',
    };
  }
}

export function serviceIdFromName(name) {
  return crypto.createHash('sha256').update(String(name)).digest('hex').slice(0, 8);
}
