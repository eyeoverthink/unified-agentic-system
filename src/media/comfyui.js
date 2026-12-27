// ComfyUI bridge: bounded client for a user-owned ComfyUI server.
// Default target is loopback only. Remote ComfyUI hosts require explicit configuration —
// the bridge never scans networks and never executes anything itself; the ComfyUI server
// its owner configured is the execution boundary.
import { sha256 } from '../core/util.js';

export const DEFAULT_COMFYUI_URL = 'http://127.0.0.1:8188';
export const MAX_GRAPH_NODES = 200;
export const MAX_GRAPH_BYTES = 512 * 1024;

export class ComfyUiError extends Error {
  constructor(message, { status = null, body = null } = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

function isLoopbackHost(u) {
  return ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
}

/** Structural validation of a ComfyUI API-format workflow graph. No execution, no schema download. */
export function validateComfyGraph(graph) {
  const problems = [];
  if (!graph || typeof graph !== 'object' || Array.isArray(graph)) {
    return { ok: false, problems: ['graph must be a JSON object mapping node ids to node definitions'] };
  }
  const entries = Object.entries(graph);
  if (!entries.length) problems.push('graph is empty');
  if (entries.length > MAX_GRAPH_NODES) problems.push(`graph has ${entries.length} nodes; cap is ${MAX_GRAPH_NODES}`);
  const bytes = Buffer.byteLength(JSON.stringify(graph), 'utf8');
  if (bytes > MAX_GRAPH_BYTES) problems.push(`graph JSON is ${bytes} bytes; cap is ${MAX_GRAPH_BYTES}`);

  const ids = new Set(entries.map(([id]) => id));
  const classTypes = new Map();
  let outputNodes = 0;
  for (const [id, node] of entries) {
    if (!/^[\w.-]{1,40}$/.test(id)) problems.push(`node id "${id}" is unusual (expected simple id like "3")`);
    if (!node || typeof node !== 'object' || Array.isArray(node)) { problems.push(`node ${id}: not an object`); continue; }
    const ct = node.class_type;
    if (!ct || typeof ct !== 'string') { problems.push(`node ${id}: missing class_type`); continue; }
    classTypes.set(ct, (classTypes.get(ct) || 0) + 1);
    if (!node.inputs || typeof node.inputs !== 'object') problems.push(`node ${id}: missing inputs object`);
    if (/save|output|preview/i.test(ct)) outputNodes++;
    // Link references must point at nodes that exist in the graph.
    for (const [inputName, value] of Object.entries(node.inputs || {})) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string') {
        if (!ids.has(value[0])) problems.push(`node ${id} input "${inputName}" links to missing node "${value[0]}"`);
      }
    }
  }
  if (entries.length && outputNodes === 0) problems.push('no output/save/preview node found — generation would produce nothing collectable');
  return {
    ok: problems.length === 0,
    problems,
    stats: {
      nodes: entries.length,
      bytes,
      classTypes: [...classTypes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([type, count]) => ({ type, count })),
      outputNodes,
    },
  };
}

export class ComfyUiClient {
  constructor({ baseUrl = DEFAULT_COMFYUI_URL, timeoutMs = 15000, allowRemote = false } = {}) {
    this.baseUrl = String(baseUrl || DEFAULT_COMFYUI_URL).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.allowRemote = allowRemote;
    const u = new URL(this.baseUrl);
    if (!isLoopbackHost(u) && !allowRemote) {
      throw new Error(`ComfyUI target ${u.hostname} is not loopback; set allowRemote explicitly for a host you own`);
    }
  }

  #url(pathname) { return `${this.baseUrl}${pathname}`; }

  async #get(pathname, { raw = false, timeoutMs = this.timeoutMs } = {}) {
    const res = await fetch(this.#url(pathname), { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new ComfyUiError(`ComfyUI GET ${pathname} → HTTP ${res.status}`, { status: res.status, body: await res.text().then((t) => t.slice(0, 400)).catch(() => null) });
    return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
  }

  async #post(pathname, body, { timeoutMs = this.timeoutMs } = {}) {
    const res = await fetch(this.#url(pathname), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new ComfyUiError(`ComfyUI POST ${pathname} → HTTP ${res.status}`, { status: res.status, body: await res.text().then((t) => t.slice(0, 400)).catch(() => null) });
    return res.json();
  }

  /** Quick connectivity check. Never throws — returns a status object. */
  async ping() {
    const t0 = Date.now();
    try {
      const stats = await this.systemStats();
      return { ok: true, ms: Date.now() - t0, server: this.baseUrl, devices: stats?.devices?.length || 0, comfyuiVersion: stats?.system?.comfyui_version || null };
    } catch (e) {
      return { ok: false, ms: Date.now() - t0, server: this.baseUrl, error: e.message };
    }
  }

  systemStats() { return this.#get('/system_stats'); }
  objectInfo() { return this.#get('/object_info', { timeoutMs: 30000 }); }
  queue() { return this.#get('/queue'); }
  history(promptId = null) { return this.#get(promptId ? `/history/${encodeURIComponent(promptId)}` : '/history'); }

  async submitPrompt(graph, { clientId }) {
    const validation = validateComfyGraph(graph);
    if (!validation.ok) throw new ComfyUiError(`workflow graph failed structural validation: ${validation.problems.join('; ')}`);
    return this.#post('/prompt', { prompt: graph, client_id: clientId });
  }

  /** Fetch one output file (image or other binary) produced by a finished prompt. */
  viewFile({ filename, subfolder = '', type = 'output' }) {
    const q = new URLSearchParams({ filename: String(filename), subfolder: String(subfolder || ''), type: String(type || 'output') });
    return this.#get(`/view?${q}`, { raw: true, timeoutMs: 60000 });
  }

  /**
   * Upload an image into the server's input directory (POST /upload/image, multipart).
   * Returns the server's { name, subfolder, type } — the name is what LoadImage references.
   * overwrite defaults true: content-addressed names make overwrite idempotent, never destructive.
   */
  async uploadImage({ name, bytes, overwrite = true, timeoutMs = 60000 }) {
    if (typeof name !== 'string' || !/^[\w.-]{1,128}$/.test(name)) throw new ComfyUiError('upload name must be a simple path-safe filename');
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new ComfyUiError('upload bytes must be a non-empty buffer');
    const form = new FormData();
    form.append('image', new Blob([bytes]), name);
    if (overwrite) form.append('overwrite', 'true');
    const res = await fetch(this.#url('/upload/image'), { method: 'POST', body: form, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new ComfyUiError(`ComfyUI POST /upload/image → HTTP ${res.status}`, { status: res.status, body: await res.text().then((t) => t.slice(0, 400)).catch(() => null) });
    return res.json();
  }

  interrupt() { return this.#post('/interrupt', {}); }

  capabilities() {
    return {
      what: 'bridge to a user-owned ComfyUI server: status, node inventory, workflow submission, output collection',
      boundary: 'the bridge executes nothing itself; the owner-configured ComfyUI server is the execution boundary',
      defaultTarget: DEFAULT_COMFYUI_URL,
      remoteHosts: 'refused unless explicitly configured with allowRemote — no network scanning',
      validation: `structural only: <= ${MAX_GRAPH_NODES} nodes, <= ${MAX_GRAPH_BYTES / 1024} KiB JSON, link integrity, one output node required`,
      notYet: 'no websocket progress streaming, no model download management, no video-specific pipeline validation',
    };
  }
}

export { sha256 as _sha256ForTests };
