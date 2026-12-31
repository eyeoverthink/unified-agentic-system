// llama.cpp runtime lifecycle for the Model Command Center.
// Real process management only: a runtime row means a spawned llama-server child, an API-key
// protected OpenAI-compatible endpoint, a health probe, log capture, and a router profile.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { newId, nowIso, sleep, errorMessage, truncate } from '../core/util.js';
import { parseGgufHeader, readHeaderChunk } from '../weights/inventory.js';
import { readJsonBounded } from './hf.js';

const execFileAsync = promisify(execFile);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const PROFILE_PREFIX = 'mcrt_';

export function runtimeProfileId(runtimeId) {
  return `${PROFILE_PREFIX}${String(runtimeId || '').replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host || '').toLowerCase());
}

export function isTailscaleIpv4(ip) {
  const m = String(ip || '').match(/^100\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const second = Number(m[1]);
  return second >= 64 && second <= 127 && [2, 3].every((i) => Number(m[i]) >= 0 && Number(m[i]) <= 255);
}

export function parseLlamaDevices(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*([^:]+):\s+(.+?)(?:\s+\((\d+(?:\.\d+)?) MiB(?:,\s*(\d+(?:\.\d+)?) MiB free)?\))?\s*$/);
    if (!m || /^available devices$/i.test(m[1])) continue;
    out.push({
      id: m[1].trim(),
      name: m[2].trim(),
      totalMiB: m[3] ? Number(m[3]) : null,
      freeMiB: m[4] ? Number(m[4]) : null,
    });
  }
  return out;
}

function normalizeSecret(secret) {
  if (!secret) return '';
  if (typeof secret === 'string') return secret;
  if (typeof secret === 'object') return secret.token || secret.apiKey || secret.key || secret.secret || '';
  return '';
}

async function listenProbe(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(null));
    srv.listen(port, host, () => {
      const actual = srv.address()?.port || null;
      srv.close(() => resolve(actual));
    });
  });
}

async function allocatePort(host, preferred = 0) {
  const p = Number(preferred) || 0;
  if (p) {
    if (p < 1024 || p > 65535) throw new Error('port must be 1024..65535');
    const actual = await listenProbe(p, host);
    if (actual !== p) throw new Error(`port ${p} is already in use on ${host}`);
    return p;
  }
  const actual = await listenProbe(0, host);
  if (!actual) throw new Error(`could not allocate a loopback port on ${host}`);
  return actual;
}

function boundedInteger(value, name, min, max, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer ${min}..${max}`);
  return n;
}

async function killProcessTree(child, { graceMs = 1200 } = {}) {
  const pid = child?.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try { await execFileAsync('taskkill', ['/pid', String(pid), '/t', '/f'], { timeout: 5000, windowsHide: true }); } catch { /* already dead */ }
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch {
      try { child.kill('SIGTERM'); } catch { /* already dead */ }
    }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode) return;
    await sleep(80);
  }
  if (process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGKILL'); } catch {
      try { child.kill('SIGKILL'); } catch { /* already dead */ }
    }
    const hardDeadline = Date.now() + 600;
    while (Date.now() < hardDeadline) {
      if (child.exitCode !== null || child.signalCode) return;
      await sleep(60);
    }
  }
}

/** Byte-capped runtime log sink. On overflow it keeps a truncation marker plus the newest bytes. */
export class BoundedLogFile extends Writable {
  constructor(file, { maxBytes = 256 * 1024 } = {}) {
    super();
    this.file = file;
    this.maxBytes = Math.max(4096, Number(maxBytes) || 256 * 1024);
    this.keepBytes = Math.floor(this.maxBytes / 2);
    this.recent = Buffer.alloc(0);
    this.size = 0;
    this.fd = fs.openSync(file, 'w+');
    try { this.size = fs.fstatSync(this.fd).size; } catch { this.size = 0; }
  }

  #remember(buf) {
    this.recent = this.recent.length ? Buffer.concat([this.recent, buf]) : Buffer.from(buf);
    if (this.recent.length > this.keepBytes) this.recent = Buffer.from(this.recent.subarray(this.recent.length - this.keepBytes));
  }

  _write(chunk, _encoding, callback) {
    try {
      const data = Buffer.from(chunk);
      if (this.size + data.length <= this.maxBytes) {
        fs.writeSync(this.fd, data, 0, data.length, this.size);
        this.size += data.length;
      } else {
        const notice = Buffer.from(`\n--- log truncated at ${this.maxBytes} bytes; newest bytes retained ---\n`, 'utf8');
        const combined = this.recent.length ? Buffer.concat([this.recent, data]) : data;
        const room = Math.max(0, this.maxBytes - notice.length);
        const tail = combined.subarray(Math.max(0, combined.length - room));
        fs.ftruncateSync(this.fd, 0);
        fs.writeSync(this.fd, notice, 0, notice.length, 0);
        fs.writeSync(this.fd, tail, 0, tail.length, notice.length);
        this.size = notice.length + tail.length;
      }
      this.#remember(data);
      callback();
    } catch (err) {
      callback(err);
    }
  }

  _final(callback) {
    try { fs.closeSync(this.fd); callback(); } catch (err) { callback(err); }
  }

  _destroy(_err, callback) {
    try { fs.closeSync(this.fd); } catch { /* already closed */ }
    callback();
  }
}

/** Runtime manager owns process truth. It never claims a row is healthy without an HTTP probe. */
export class LlamaRuntimeManager {
  constructor({
    store,
    ledger = null,
    bus = null,
    home,
    inventory = null,
    router = null,
    vault = null,
    tailscale = null,
    serverPath = null,
    serverArgPrefix = [],
    startupTimeoutMs = 180000,
    spawnImpl = spawn,
    execFileImpl = null,
    fetchImpl = fetch,
  } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.home = home;
    this.inventory = inventory;
    this.router = router;
    this.vault = vault;
    this.tailscale = tailscale;
    this.configuredServerPath = serverPath;
    this.serverArgPrefix = Array.isArray(serverArgPrefix) ? serverArgPrefix : [];
    this.startupTimeoutMs = Math.min(30 * 60 * 1000, Math.max(5000, Number(startupTimeoutMs) || 180000));
    this.spawnImpl = spawnImpl;
    this.execFileImpl = execFileImpl;
    this.fetchImpl = fetchImpl;
    this.processes = new Map(); // runtimeId -> child
    this.detectCache = { at: 0, value: null };
    fs.mkdirSync(this.runtimeHome(), { recursive: true });
    this.markOrphans();
  }

  runtimeHome() {
    return path.join(this.home || process.cwd(), 'model-runtimes');
  }

  async #execFile(file, args, opts = {}) {
    if (this.execFileImpl) return this.execFileImpl(file, args, opts);
    return execFileAsync(file, args, { timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024, ...opts });
  }

  async resolveServerPath() {
    if (this.configuredServerPath) return this.configuredServerPath;
    for (const envName of ['LLAMA_SERVER_PATH', 'LLAMA_SERVER', 'LLAMA_CPP_SERVER']) {
      if (process.env[envName]) return process.env[envName];
    }
    const names = process.platform === 'win32' ? ['llama-server.exe', 'llama-server'] : ['llama-server'];
    for (const name of names) {
      try {
        const finder = process.platform === 'win32' ? 'where' : 'which';
        const { stdout } = await this.#execFile(finder, [name], { timeout: 4000 });
        const first = String(stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
        if (first) return first;
      } catch { /* try next spelling */ }
    }
    if (process.platform === 'win32') {
      const localAppData = process.env.LOCALAPPDATA || '';
      const userProfile = process.env.USERPROFILE || '';
      const candidates = [
        localAppData ? path.join(localAppData, 'Microsoft', 'WinGet', 'Packages', 'ggml.llamacpp_Microsoft.Winget.Source_8wekyb3d8bbwe', 'llama-server.exe') : null,
        localAppData ? path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'llama-server.exe') : null,
        userProfile ? path.join(userProfile, 'scoop', 'shims', 'llama-server.exe') : null,
        path.join('C:\\Program Files', 'llama.cpp', 'llama-server.exe'),
      ].filter(Boolean);
      for (const candidate of candidates) {
        try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* keep looking */ }
      }
    }
    return null;
  }

  async detect({ force = false } = {}) {
    if (!force && this.detectCache.value && Date.now() - this.detectCache.at < 15000) return this.detectCache.value;
    const serverPath = await this.resolveServerPath();
    if (!serverPath) {
      const value = {
        available: false,
        serverPath: null,
        version: null,
        devices: [],
        acceleration: 'unavailable',
        boundary: 'llama-server is not on PATH and modelCenter.llamaServerPath is not configured; local GGUF serving is honestly unavailable',
      };
      this.detectCache = { at: Date.now(), value };
      return value;
    }
    let version = null;
    let devices = [];
    let versionError = null;
    try {
      const { stdout, stderr } = await this.#execFile(serverPath, [...this.serverArgPrefix, '--version'], { timeout: 8000 });
      version = String(stdout || stderr || '').trim().split(/\r?\n/).slice(0, 3).join(' | ') || null;
    } catch (err) {
      versionError = errorMessage(err);
    }
    try {
      const { stdout, stderr } = await this.#execFile(serverPath, [...this.serverArgPrefix, '--list-devices'], { timeout: 8000 });
      devices = parseLlamaDevices(`${stdout || ''}\n${stderr || ''}`);
    } catch { /* device listing is optional on older builds */ }
    const value = {
      available: !versionError,
      serverPath,
      version,
      versionError,
      devices,
      acceleration: devices.length
        ? `llama.cpp backend devices reported: ${devices.map((d) => d.id).join(', ')}`
        : 'no backend devices reported by --list-devices; llama.cpp may run CPU-only or use a build without device reporting',
      boundary: 'hardware acceleration is delegated to llama.cpp; the IDE starts/stops the process and probes the endpoint but never manages CUDA/Vulkan memory itself',
    };
    this.detectCache = { at: Date.now(), value };
    return value;
  }

  #row(id) {
    return this.store.get('SELECT * FROM model_runtimes WHERE id = ?', id) || null;
  }

  #hydrate(row) {
    if (!row) return null;
    return {
      ...row,
      config: JSON.parse(row.config_json || '{}'),
      live: this.processes.has(row.id),
    };
  }

  get(id) {
    return this.#hydrate(this.#row(id));
  }

  list({ limit = 80 } = {}) {
    return this.store.all('SELECT * FROM model_runtimes ORDER BY updated DESC LIMIT ?', Math.min(200, Math.max(1, limit)))
      .map((r) => this.#hydrate(r));
  }

  markOrphans() {
    const rows = this.store.all("SELECT id FROM model_runtimes WHERE status IN ('starting','running','stopping')");
    for (const row of rows) {
      this.store.run("UPDATE model_runtimes SET status = 'orphaned', last_error = ?, updated = ? WHERE id = ?",
        'parent process restarted; child process ownership cannot be re-established safely', nowIso(), row.id);
      this.#removeTransientKey(row.id);
      this.#disableProfile(row.id);
    }
  }

  #disableProfile(runtimeId) {
    const profileId = runtimeProfileId(runtimeId);
    this.store.run('UPDATE llm_profiles SET enabled = 0, updated = ? WHERE id = ?', nowIso(), profileId);
    this.router?.retireProfileProvider?.(profileId);
  }

  #runtimeKeyPath(runtimeId) {
    if (!/^[A-Za-z0-9_-]+$/.test(String(runtimeId || ''))) return null;
    return path.join(this.runtimeHome(), String(runtimeId), 'api.key');
  }

  #removeTransientKey(runtimeId) {
    const keyPath = this.#runtimeKeyPath(runtimeId);
    if (!keyPath) return;
    try { fs.rmSync(keyPath, { force: true }); } catch { /* best effort secret hygiene */ }
  }

  /** Retire both forms of a runtime credential once the process is no longer managed live. */
  #retireRuntimeKey(runtimeId) {
    this.#removeTransientKey(runtimeId);
    try { this.vault?.delete?.(this.#apiKeyRef(runtimeId)); } catch { /* best effort secret hygiene */ }
  }

  #registerProfile(row, apiKeyRef) {
    if (!this.router) return null;
    return this.router.upsertProfile({
      id: runtimeProfileId(row.id),
      driver: 'llamacpp',
      name: `GGUF ${row.alias}`,
      endpoint: row.endpoint,
      protocol: 'openai-compat',
      apiKeyRef,
      priority: 5,
      enabled: row.status === 'running',
      config: {
        model: row.alias,
        models: [row.alias],
        runtimeId: row.id,
        weightId: row.weight_id || null,
        managed: true,
        source: 'model-center',
        forbidRedirects: true,
        remote: false,
      },
      endpoints: [{ url: row.endpoint, model: row.alias, priority: 1 }],
    });
  }

  #apiKeyRef(runtimeId) {
    return `mc-rt-${runtimeId}`;
  }

  #runtimeSecret(runtimeId) {
    if (!this.vault) return '';
    try {
      return normalizeSecret(this.vault.get(this.#apiKeyRef(runtimeId))?.secret);
    } catch {
      return '';
    }
  }

  #authHeaders(runtimeId) {
    const key = this.#runtimeSecret(runtimeId);
    return key ? { authorization: `Bearer ${key}` } : {};
  }

  async #probeModels(endpoint, runtimeId, timeoutMs = 2500) {
    const res = await this.fetchImpl(`${endpoint.replace(/\/$/, '')}/models`, {
      headers: this.#authHeaders(runtimeId),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`endpoint /models HTTP ${res.status}`);
    return readJsonBounded(res, { maxBytes: 1024 * 1024 });
  }

  async #waitHealthy({ row, child, timeoutMs }) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    let exited = null;
    child.once('exit', (code, signal) => { exited = { code, signal }; });
    while (Date.now() < deadline) {
      if (exited) throw new Error(`llama-server exited before becoming healthy (code ${exited.code ?? 'null'}, signal ${exited.signal ?? 'none'}); see log tail`);
      try {
        await this.#probeModels(row.endpoint, row.id, 2500);
        return;
      } catch (err) {
        lastError = err;
        await sleep(400);
      }
    }
    throw new Error(`llama-server did not become healthy within ${timeoutMs}ms (${errorMessage(lastError) || 'no probe error detail'})`);
  }

  async start({
    weightId = null,
    modelPath = null,
    alias = null,
    host = '127.0.0.1',
    port = 0,
    ctxSize = 4096,
    gpuLayers = null,
    device = null,
    threads = null,
    exposeTailnet = false,
    startupTimeoutMs = null,
    actor = 'operator',
  } = {}) {
    if (!this.vault?.set) throw new Error('managed llama.cpp runtimes require the vault; refusing API-key orchestration without sealed secret storage');
    const detect = await this.detect();
    if (!detect.available || !detect.serverPath) throw new Error(detect.boundary || 'llama-server is unavailable');

    let weight = null;
    if (weightId) {
      weight = this.inventory?.list?.({ limit: 2000 }).find((w) => w.id === weightId) || null;
      if (!weight) throw new Error(`weight ${weightId} not found in inventory`);
      if (!weight.present) throw new Error(`weight ${weightId} is marked missing`);
      modelPath = modelPath || weight.path;
    }
    if (!modelPath) throw new Error('modelPath or weightId is required');
    const resolvedModel = path.resolve(String(modelPath));
    if (!fs.existsSync(resolvedModel) || !fs.statSync(resolvedModel).isFile()) throw new Error(`model file not found: ${resolvedModel}`);
    const gguf = parseGgufHeader(readHeaderChunk(resolvedModel));
    if (!gguf) throw new Error('model file is not a parseable GGUF (header validation refused the start)');
    if (!gguf.architecture) throw new Error('GGUF header lacks general.architecture; refusing to guess what the file is');

    let bindHost = String(host || '127.0.0.1').trim();
    let tailscaleIp = null;
    if (exposeTailnet) {
      tailscaleIp = await this.tailscale?.ip4?.();
      if (!tailscaleIp) throw new Error('tailscale exposure requested but no tailnet IPv4 address is available');
      bindHost = tailscaleIp;
    } else if (!isLoopbackHost(bindHost)) {
      if (!isTailscaleIpv4(bindHost)) throw new Error('non-loopback binds are refused except an explicit tailscale IPv4 address');
      tailscaleIp = await this.tailscale?.ip4?.();
      if (tailscaleIp !== bindHost) throw new Error(`refusing bind: ${bindHost} is not this machine's active tailscale IPv4`);
    } else {
      bindHost = '127.0.0.1';
    }

    const actualPort = await allocatePort(bindHost, port);
    const id = newId('mrt');
    const defaultAlias = weight?.ollama_tag
      || (weight?.filename ? path.basename(weight.filename, path.extname(weight.filename)) : null)
      || path.basename(resolvedModel, path.extname(resolvedModel));
    const cleanAlias = String(alias || defaultAlias)
      .replace(/[^\w.:/-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90) || `model-${id.slice(-6)}`;
    const endpoint = `http://${bindHost}:${actualPort}/v1`;
    const runtimeDir = path.join(this.runtimeHome(), id);
    fs.mkdirSync(runtimeDir, { recursive: true });
    const keyPath = path.join(runtimeDir, 'api.key');
    const apiKey = `mc_${crypto.randomBytes(24).toString('base64url')}`;
    const logPath = path.join(runtimeDir, 'llama-server.log');
    const now = nowIso();
    const cfg = {
      ctxSize: boundedInteger(ctxSize, 'ctxSize', 128, 262144, 4096),
      gpuLayers: gpuLayers === null || gpuLayers === undefined || gpuLayers === '' ? null : String(gpuLayers),
      device: device ? String(device) : null,
      threads: boundedInteger(threads, 'threads', 1, 256, null),
      exposeTailnet: Boolean(exposeTailnet),
      startupTimeoutMs: boundedInteger(startupTimeoutMs, 'startupTimeoutMs', 5000, 30 * 60 * 1000, this.startupTimeoutMs),
      gguf: { architecture: gguf.architecture, version: gguf.version, tensors: gguf.tensors, name: gguf.name || null },
    };
    if (cfg.device && !/^[A-Za-z0-9_,.-]{1,120}$/.test(cfg.device)) throw new Error('device contains unsupported characters');
    if (cfg.gpuLayers !== null && !/^(auto|all|\d{1,3})$/.test(cfg.gpuLayers)) throw new Error('gpuLayers must be auto, all, or an integer 0..999');

    this.store.run(
      `INSERT INTO model_runtimes (id, weight_id, model_path, runtime, status, host, port, pid, endpoint, alias, config_json, log_path, actor, created, updated)
       VALUES (?, ?, ?, 'llama.cpp', 'starting', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      id, weightId || weight?.id || null, resolvedModel, bindHost, actualPort, endpoint, cleanAlias,
      JSON.stringify(cfg), logPath, actor, now, now,
    );
    const keyRef = this.#apiKeyRef(id);
    try {
      this.vault.set({
        id: keyRef,
        source: 'model-center',
        kind: 'api_key',
        label: `llama.cpp runtime ${cleanAlias}`,
        origin: endpoint,
        secret: apiKey,
        meta: { runtimeId: id, scope: 'llama.cpp OpenAI-compatible endpoint', neverDisplay: true },
      });
      fs.writeFileSync(keyPath, `${apiKey}\n`, { mode: 0o600 });
    } catch (err) {
      try { fs.rmSync(keyPath, { force: true }); } catch { /* best effort cleanup of a key file this start just created */ }
      try { this.vault.delete?.(keyRef); } catch { /* best effort rollback of a key this start just created */ }
      this.store.run("UPDATE model_runtimes SET status = 'failed', last_error = ?, updated = ? WHERE id = ?", `runtime key storage failed: ${errorMessage(err)}`, nowIso(), id);
      throw err;
    }

    const args = [
      ...this.serverArgPrefix,
      '--model', resolvedModel,
      '--alias', cleanAlias,
      '--host', bindHost,
      '--port', String(actualPort),
      '--ctx-size', String(cfg.ctxSize),
      '--api-key-file', keyPath,
      '--no-webui',
    ];
    if (cfg.threads) args.push('--threads', String(cfg.threads));
    if (cfg.gpuLayers !== null) args.push('--gpu-layers', cfg.gpuLayers);
    if (cfg.device) args.push('--device', cfg.device);

    let child;
    try {
      child = this.spawnImpl(detect.serverPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      this.#retireRuntimeKey(id);
      this.store.run("UPDATE model_runtimes SET status = 'failed', last_error = ?, updated = ? WHERE id = ?", errorMessage(err), nowIso(), id);
      throw err;
    }
    this.processes.set(id, child);
    const logStream = new BoundedLogFile(logPath, { maxBytes: 256 * 1024 });
    logStream.on('error', (err) => {
      this.ledger?.append('modelcenter.runtime.log_error', { id, error: errorMessage(err).slice(0, 160) }, actor);
    });
    child.stdout?.pipe(logStream);
    child.stderr?.pipe(logStream);
    child.once('error', (err) => {
      try {
        this.#retireRuntimeKey(id);
        this.store.run("UPDATE model_runtimes SET status = 'failed', last_error = ?, updated = ? WHERE id = ?", errorMessage(err), nowIso(), id);
        this.#disableProfile(id);
      } catch { /* store may already be closed during host shutdown */ }
    });
    child.once('exit', (code, signal) => {
      this.processes.delete(id);
      this.#retireRuntimeKey(id);
      try {
        const cur = this.#row(id);
        if (cur && !['stopping', 'stopped', 'failed'].includes(cur.status)) {
          this.store.run("UPDATE model_runtimes SET status = 'failed', last_error = ?, updated = ?, stopped = ? WHERE id = ?",
            `llama-server exited (code ${code ?? 'null'}, signal ${signal ?? 'none'})`, nowIso(), nowIso(), id);
          this.#disableProfile(id);
        }
      } catch { /* store may already be closed during host shutdown */ }
      logStream.end();
    });

    this.store.run('UPDATE model_runtimes SET pid = ?, updated = ? WHERE id = ?', child.pid || null, nowIso(), id);
    this.ledger?.append('modelcenter.runtime.start', {
      id, alias: cleanAlias, host: bindHost, port: actualPort, tailnet: Boolean(exposeTailnet),
      weightId: weightId || weight?.id || null, ctxSize: cfg.ctxSize, gpuLayers: cfg.gpuLayers, device: cfg.device,
    }, actor);
    this.bus?.publish('modelcenter.runtime', { id, status: 'starting' });

    const row = this.#row(id);
    try {
      await this.#waitHealthy({ row, child, timeoutMs: cfg.startupTimeoutMs });
      fs.rmSync(keyPath, { force: true });
      await this.#probeModels(row.endpoint, row.id, 2500);
    } catch (err) {
      await killProcessTree(child).catch(() => {});
      this.#retireRuntimeKey(id);
      this.store.run("UPDATE model_runtimes SET status = 'failed', last_error = ?, updated = ?, stopped = ? WHERE id = ?",
        errorMessage(err), nowIso(), nowIso(), id);
      this.#disableProfile(id);
      throw err;
    }

    try {
      this.store.run("UPDATE model_runtimes SET status = 'running', started = ?, updated = ?, last_error = NULL WHERE id = ?", nowIso(), nowIso(), id);
    } catch (err) {
      await killProcessTree(child).catch(() => {});
      this.#retireRuntimeKey(id);
      throw err;
    }
    const healthy = this.#row(id);
    let profile = null;
    try {
      profile = this.#registerProfile(healthy, keyRef);
    } catch (err) {
      await killProcessTree(child).catch(() => {});
      this.#retireRuntimeKey(id);
      this.store.run("UPDATE model_runtimes SET status = 'failed', last_error = ?, updated = ?, stopped = ? WHERE id = ?",
        `router profile registration failed: ${errorMessage(err)}`, nowIso(), nowIso(), id);
      this.#disableProfile(id);
      throw err;
    }
    this.ledger?.append('modelcenter.runtime.healthy', { id, alias: cleanAlias, endpointHost: bindHost, port: actualPort }, actor);
    this.bus?.publish('modelcenter.runtime', { id, status: 'running' });
    return { ...this.#hydrate(healthy), profile };
  }

  async stop(id, { actor = 'operator' } = {}) {
    const row = this.#row(id);
    if (!row) throw new Error('runtime not found');
    if (['stopped', 'failed'].includes(row.status)) return { ...this.#hydrate(row), stopped: true, already: true };
    this.store.run("UPDATE model_runtimes SET status = 'stopping', updated = ? WHERE id = ?", nowIso(), id);
    const child = this.processes.get(id);
    if (!child) {
      this.store.run("UPDATE model_runtimes SET status = 'orphaned', last_error = ?, updated = ? WHERE id = ?",
        'no live child handle in this process; refusing to kill by pid because pid reuse cannot be ruled out', nowIso(), id);
      this.#retireRuntimeKey(id);
      this.#disableProfile(id);
      return { ...this.#hydrate(this.#row(id)), stopped: false, orphaned: true };
    }
    await killProcessTree(child);
    this.processes.delete(id);
    this.#retireRuntimeKey(id);
    this.store.run("UPDATE model_runtimes SET status = 'stopped', last_error = NULL, updated = ?, stopped = ? WHERE id = ?", nowIso(), nowIso(), id);
    this.#disableProfile(id);
    this.ledger?.append('modelcenter.runtime.stop', { id, alias: row.alias }, actor);
    this.bus?.publish('modelcenter.runtime', { id, status: 'stopped' });
    return { ...this.#hydrate(this.#row(id)), stopped: true };
  }

  async smoke(id, { prompt = 'Reply with the single word: ready', timeoutMs = 60000 } = {}) {
    const row = this.#row(id);
    if (!row) throw new Error('runtime not found');
    if (row.status !== 'running' || !this.processes.has(id)) throw new Error(`runtime is ${row.status}; smoke requires a live managed process`);
    const started = Date.now();
    const res = await this.fetchImpl(`${row.endpoint.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...this.#authHeaders(id) },
      body: JSON.stringify({
        model: row.alias,
        messages: [
          { role: 'system', content: 'You are a minimal endpoint smoke test. Answer briefly.' },
          { role: 'user', content: String(prompt).slice(0, 500) },
        ],
        temperature: 0,
        max_tokens: 8,
      }),
      signal: AbortSignal.timeout(Math.min(180000, Math.max(5000, Number(timeoutMs) || 60000))),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`smoke HTTP ${res.status}: ${text.slice(0, 220)}`);
    let json = null;
    try { json = JSON.parse(text); } catch { throw new Error('smoke response was not JSON'); }
    const content = json.choices?.[0]?.message?.content ?? json.choices?.[0]?.text ?? '';
    const out = {
      ok: true,
      runtimeId: id,
      model: json.model || row.alias,
      text: String(content).trim(),
      latencyMs: Date.now() - started,
      usage: json.usage || null,
    };
    this.ledger?.append('modelcenter.runtime.smoke', { id, latencyMs: out.latencyMs, model: out.model }, 'operator');
    return out;
  }

  logTail(id, { bytes = 8192 } = {}) {
    const row = this.#row(id);
    if (!row) throw new Error('runtime not found');
    const max = Math.min(65536, Math.max(1024, Number(bytes) || 8192));
    let log = '';
    try {
      const fd = fs.openSync(row.log_path, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const start = Math.max(0, size - max);
        const buf = Buffer.alloc(Math.min(max, size));
        fs.readSync(fd, buf, 0, buf.length, start);
        log = buf.toString('utf8');
      } finally { fs.closeSync(fd); }
    } catch { log = ''; }
    return { id, log, truncated: log.length >= max, path: row.log_path };
  }

  async shutdown() {
    const ids = [...this.processes.keys()];
    for (const id of ids) {
      try { await this.stop(id, { actor: 'system-shutdown' }); } catch { /* best effort */ }
    }
  }
}
