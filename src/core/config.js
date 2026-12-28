// Configuration: defaults <- agency.config.json / config.toml <- env vars (AGENCY_*, KWNT_*, UAS_*) <- overrides.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULTS = Object.freeze({
  name: 'Unified Agentic System',
  host: '127.0.0.1',
  port: 8790,
  // Local GPU inference. num_ctx is pinned: Ollama's 131k default spills an 8 GB GPU to CPU.
  ollama: { url: 'http://127.0.0.1:11434', numCtx: 8192, keepAlive: '10m', timeoutMs: 240000, modelsDir: '' },
  // Optional OpenAI-compatible local/free endpoint (LM Studio, llama.cpp server, Groq free tier).
  openaiCompat: { url: '', apiKey: '', models: [] },
  // Optional Gemini Developer API free tier (server-side cloud fallback). Never required.
  gemini: { apiKey: '', model: 'gemini-3.5-flash-lite' },
  // Browser edge tier: Firebase AI Logic hybrid (Gemini Nano on-device, cloud fallback) via a connected dashboard.
  edge: {
    enabled: true, claimTimeoutMs: 20000, resultTimeoutMs: 180000,
    overflow: { enabled: true, roles: ['fast', 'plan', 'critic', 'reason'] },
  },
  // Role -> ordered model preference. The router skips models that are not installed or whose breaker is open.
  models: {
    reason: ['fraymus-prime:v1', 'niles-fraymus:v9', 'hermes3:latest', 'llama3.1:8b', 'gemma4:latest'],
    plan: ['hermes3:latest', 'fraymus-prime:v1', 'llama3.1:8b', 'niles-fraymus:v9'],
    code: ['qwen2.5-coder:7b', 'fraymus-prime:v1', 'llama3.1:8b'],
    fast: ['llama3.2:latest', 'fraynix-3b:latest', 'llama3.1:8b'],
    critic: ['hermes3:latest', 'llama3.1:8b', 'fraymus-prime:v1'],
    continuity: ['niles-continuity-8b:latest', 'niles-continuity:latest', 'llama3.1:8b'],
    dna: ['fraynix-dna:8b', 'fraynix-8b:latest', 'llama3.1:8b'],
    vision: ['qwen3-vl:4b-16k', 'qwen3-vl:4b', 'niles-vl:latest'],
    big: ['gpt-oss:120b-cloud'],
    embed: ['nomic-embed-text:latest'],
  },
  limits: {
    localConcurrency: 1,
    maxAgentSteps: 8,
    maxTaskAttempts: 2,
    maxReplans: 2,
    maxTasksPerMission: 8,
    criticThreshold: 0.6,
    missionTimeoutMs: 45 * 60 * 1000,
    toolTimeoutMs: 30000,
    contextTokens: 6000,
  },
  skills: { first: true, bindRole: 'fast', minOverlap: 1, learnBinders: true, binderMinExamples: 3 },
  dream: { enabled: true, intervalMinutes: 30, minEpisodes: 3 },
  autonomy: { enabled: false, intervalMinutes: 15 },
  security: {
    approvalTools: ['shell', 'fs_write', 'http_post', 'mesh_send'],
    httpAllowlist: ['duckduckgo.com', 'html.duckduckgo.com', 'en.wikipedia.org', 'api.github.com', 'raw.githubusercontent.com', 'localhost', '127.0.0.1'],
    permissionMode: 'ask',
  },
  browser: { cdpUrl: '' },
  media: { comfyuiUrl: 'http://127.0.0.1:8188', comfyuiAllowRemote: false },
  weights: { ollamaModelsDir: null, trainerCommand: null },
  modelCenter: { llamaServerPath: null, llamaServerArgPrefix: [], startupTimeoutMs: 180000 },
  feeds: { allowLoopback: false },
  companion: { enabled: false, host: '0.0.0.0', port: 8794 },
  manifestDirs: [],
  peers: [],
});

/**
 * Zero-dependency clean-room TOML subset parser.
 * Supports: [section], [a.b], [[array_tables]], strings ("...", '...', """...""", '''...'''),
 * numbers (int/float/underscores/hex/oct/bin), booleans, arrays (incl. multiline), inline tables, # comments.
 */
export function parseToml(text) {
  const src = String(text ?? '').replace(/\r\n/g, '\n');
  const root = {};
  let current = root;
  let i = 0;
  const len = src.length;

  const skipWs = (includeNewlines = false) => {
    while (i < len) {
      const c = src[i];
      if (c === ' ' || c === '\t' || (includeNewlines && c === '\n')) { i++; continue; }
      if (c === '#') {
        while (i < len && src[i] !== '\n') i++;
        if (includeNewlines && src[i] === '\n') { i++; continue; }
      }
      break;
    }
  };

  const parseBasicString = (multiline) => {
    let out = '';
    if (multiline && src[i] === '\n') i++;
    while (i < len) {
      if (multiline && src.startsWith('"""', i)) { i += 3; return out; }
      if (!multiline && src[i] === '"') { i++; return out; }
      if (src[i] === '\\') {
        i++;
        const esc = src[i++];
        if (esc === 'n') out += '\n';
        else if (esc === 't') out += '\t';
        else if (esc === 'r') out += '\r';
        else if (esc === 'b') out += '\b';
        else if (esc === 'f') out += '\f';
        else if (esc === '"' || esc === '\\') out += esc;
        else if (esc === 'u') { out += String.fromCharCode(parseInt(src.slice(i, i + 4), 16)); i += 4; }
        else if (esc === 'U') { out += String.fromCodePoint(parseInt(src.slice(i, i + 8), 16)); i += 8; }
        else if (multiline && esc === '\n') { while (i < len && (src[i] === ' ' || src[i] === '\t' || src[i] === '\n')) i++; }
        else out += esc;
      } else {
        out += src[i++];
      }
    }
    throw new Error('TOML: unterminated basic string');
  };

  const parseLiteralString = (multiline) => {
    let out = '';
    if (multiline && src[i] === '\n') i++;
    while (i < len) {
      if (multiline && src.startsWith("'''", i)) { i += 3; return out; }
      if (!multiline && src[i] === "'") { i++; return out; }
      out += src[i++];
    }
    throw new Error('TOML: unterminated literal string');
  };

  const parseKeySegment = () => {
    skipWs(false);
    if (src[i] === '"') { i++; return parseBasicString(false); }
    if (src[i] === "'") { i++; return parseLiteralString(false); }
    const start = i;
    while (i < len && /[A-Za-z0-9_-]/.test(src[i])) i++;
    if (i === start) throw new Error(`TOML: expected key at offset ${i}`);
    return src.slice(start, i);
  };

  const parseKeyPath = () => {
    const parts = [parseKeySegment()];
    while (true) {
      skipWs(false);
      if (src[i] === '.') { i++; parts.push(parseKeySegment()); }
      else break;
    }
    return parts;
  };

  const parseValue = () => {
    skipWs(false);
    if (src.startsWith('"""', i)) { i += 3; return parseBasicString(true); }
    if (src.startsWith("'''", i)) { i += 3; return parseLiteralString(true); }
    if (src[i] === '"') { i++; return parseBasicString(false); }
    if (src[i] === "'") { i++; return parseLiteralString(false); }
    if (src[i] === '[') {
      i++;
      const arr = [];
      while (true) {
        skipWs(true);
        if (src[i] === ']') { i++; return arr; }
        arr.push(parseValue());
        skipWs(true);
        if (src[i] === ',') { i++; continue; }
        if (src[i] === ']') { i++; return arr; }
        throw new Error(`TOML: expected ',' or ']' in array at offset ${i}`);
      }
    }
    if (src[i] === '{') {
      i++;
      const tbl = {};
      while (true) {
        skipWs(false);
        if (src[i] === '}') { i++; return tbl; }
        const pathParts = parseKeyPath();
        skipWs(false);
        if (src[i] !== '=') throw new Error(`TOML: expected '=' in inline table at offset ${i}`);
        i++;
        const val = parseValue();
        setPath(tbl, pathParts, val);
        skipWs(false);
        if (src[i] === ',') { i++; continue; }
        if (src[i] === '}') { i++; return tbl; }
        throw new Error(`TOML: expected ',' or '}' in inline table at offset ${i}`);
      }
    }
    const start = i;
    while (i < len && !/[\s,\]}#]/.test(src[i])) i++;
    const raw = src.slice(start, i);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    if (/^0x[0-9a-fA-F_]+$/.test(raw)) return parseInt(raw.slice(2).replace(/_/g, ''), 16);
    if (/^0o[0-7_]+$/.test(raw)) return parseInt(raw.slice(2).replace(/_/g, ''), 8);
    if (/^0b[01_]+$/.test(raw)) return parseInt(raw.slice(2).replace(/_/g, ''), 2);
    const cleaned = raw.replace(/_/g, '');
    if (/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(cleaned)) return Number(cleaned);
    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw;
    throw new Error(`TOML: invalid value "${raw}" at offset ${start}`);
  };

  const setPath = (obj, parts, val) => {
    let cur = obj;
    for (let k = 0; k < parts.length - 1; k++) {
      if (cur[parts[k]] == null || typeof cur[parts[k]] !== 'object') cur[parts[k]] = {};
      cur = cur[parts[k]];
    }
    cur[parts.at(-1)] = val;
  };

  const resolveTable = (parts, isArray) => {
    let cur = root;
    for (let k = 0; k < parts.length - 1; k++) {
      const p = parts[k];
      if (Array.isArray(cur[p])) cur = cur[p].at(-1);
      else {
        if (!cur[p] || typeof cur[p] !== 'object') cur[p] = {};
        cur = cur[p];
      }
    }
    const last = parts.at(-1);
    if (isArray) {
      if (!Array.isArray(cur[last])) cur[last] = [];
      const item = {};
      cur[last].push(item);
      return item;
    }
    if (!cur[last] || typeof cur[last] !== 'object') cur[last] = {};
    return cur[last];
  };

  while (i < len) {
    skipWs(true);
    if (i >= len) break;
    if (src[i] === '[') {
      const isArray = src[i + 1] === '[';
      i += isArray ? 2 : 1;
      const parts = parseKeyPath();
      skipWs(false);
      if (isArray) {
        if (src[i] !== ']' || src[i + 1] !== ']') throw new Error(`TOML: expected ']]' at offset ${i}`);
        i += 2;
      } else {
        if (src[i] !== ']') throw new Error(`TOML: expected ']' at offset ${i}`);
        i += 1;
      }
      current = resolveTable(parts, isArray);
      skipWs(false);
      if (i < len && src[i] !== '\n') throw new Error(`TOML: unexpected trailing token after header at offset ${i}`);
      continue;
    }
    const parts = parseKeyPath();
    skipWs(false);
    if (src[i] !== '=') throw new Error(`TOML: expected '=' after key at offset ${i}`);
    i++;
    const val = parseValue();
    setPath(current, parts, val);
    skipWs(false);
    if (i < len && src[i] !== '\n') throw new Error(`TOML: unexpected trailing token at offset ${i}`);
  }
  return root;
}

function deepMerge(base, extra) {
  if (!extra || typeof extra !== 'object') return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(extra)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base?.[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * OLLAMA_HOST is the server's *bind* address (often 0.0.0.0 or ":11434"); turn it into a URL a client can call.
 */
export function ollamaClientUrl(raw) {
  if (!raw) return undefined;
  let s = String(raw).trim();
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (!u.hostname || u.hostname === '0.0.0.0' || u.hostname === '[::]' || u.hostname === '::') u.hostname = '127.0.0.1';
    if (!u.port && !/^https?:\/\/[^/]+:\d+/.test(s)) u.port = '11434';
    return `${u.protocol}//${u.host}`;
  } catch {
    return 'http://127.0.0.1:11434';
  }
}

function envOverrides(env) {
  const o = {};
  const set = (pathKeys, value) => {
    if (value === undefined || value === '') return;
    let cur = o;
    for (let i = 0; i < pathKeys.length - 1; i++) cur = cur[pathKeys[i]] ??= {};
    cur[pathKeys.at(-1)] = value;
  };
  set(['host'], env.UAS_HOST || env.AGENCY_HOST || env.KWNT_BIND);
  const portRaw = env.UAS_PORT || env.AGENCY_PORT || env.KWNT_PORT;
  set(['port'], portRaw && Number(portRaw));
  set(['ollama', 'url'], env.UAS_OLLAMA_URL || env.AGENCY_OLLAMA_URL || ollamaClientUrl(env.OLLAMA_HOST));
  const numCtxRaw = env.UAS_NUM_CTX || env.AGENCY_NUM_CTX;
  set(['ollama', 'numCtx'], numCtxRaw && Number(numCtxRaw));
  set(['ollama', 'modelsDir'], env.OLLAMA_MODELS);
  set(['openaiCompat', 'url'], env.OPENAI_COMPAT_URL);
  set(['openaiCompat', 'apiKey'], env.OPENAI_COMPAT_KEY);
  set(['gemini', 'apiKey'], env.GEMINI_API_KEY);
  set(['gemini', 'model'], env.GEMINI_MODEL);
  const concRaw = env.UAS_CONCURRENCY || env.AGENCY_CONCURRENCY;
  set(['limits', 'localConcurrency'], concRaw && Number(concRaw));
  set(['browser', 'cdpUrl'], env.KWNT_BROWSER_CDP_URL || env.UAS_BROWSER_CDP_URL);
  const manifestDirs = env.UAS_MANIFEST_DIRS || env.AGENCY_MANIFEST_DIRS;
  if (manifestDirs) set(['manifestDirs'], manifestDirs.split(path.delimiter).filter(Boolean));
  return o;
}

/**
 * Load configuration. Home directory (UAS_HOME / AGENCY_HOME / KWNT_DATA_DIR / ./data) holds
 * the database, keys, and config files (agency.config.json and/or config.toml).
 */
export function loadConfig(overrides = {}, env = process.env) {
  const home = path.resolve(overrides.home || env.UAS_HOME || env.AGENCY_HOME || env.KWNT_DATA_DIR || path.join(process.cwd(), 'data'));
  fs.mkdirSync(home, { recursive: true });
  const jsonFile = path.join(home, 'agency.config.json');
  const tomlFile = path.join(home, 'config.toml');
  const kwntToml = env.KWNT_DATA_DIR ? path.join(path.resolve(env.KWNT_DATA_DIR), 'config.toml') : null;

  let fileCfg = {};
  if (kwntToml && kwntToml !== tomlFile && fs.existsSync(kwntToml)) {
    fileCfg = deepMerge(fileCfg, parseToml(fs.readFileSync(kwntToml, 'utf8')));
  }
  if (fs.existsSync(tomlFile)) {
    fileCfg = deepMerge(fileCfg, parseToml(fs.readFileSync(tomlFile, 'utf8')));
  }
  if (fs.existsSync(jsonFile)) {
    try {
      fileCfg = deepMerge(fileCfg, JSON.parse(fs.readFileSync(jsonFile, 'utf8')));
    } catch (e) {
      throw new Error(`Invalid JSON in ${jsonFile}: ${e.message}`);
    }
  }
  if (overrides.configFile && fs.existsSync(overrides.configFile)) {
    const raw = fs.readFileSync(overrides.configFile, 'utf8');
    const parsed = overrides.configFile.endsWith('.toml') ? parseToml(raw) : JSON.parse(raw);
    fileCfg = deepMerge(fileCfg, parsed);
  }

  const cfg = deepMerge(deepMerge(deepMerge(structuredClone(DEFAULTS), fileCfg), envOverrides(env)), overrides);
  cfg.home = home;
  cfg.configFile = jsonFile;
  cfg.tomlFile = tomlFile;
  cfg.dbPath = overrides.dbPath || path.join(home, 'agency.db');
  cfg.keysDir = path.join(home, 'keys');
  cfg.workspaceDir = path.resolve(overrides.workspaceDir || fileCfg.workspaceDir || path.join(home, 'workspace'));
  cfg.exportDir = path.join(home, 'exports');
  for (const d of [cfg.keysDir, cfg.workspaceDir, cfg.exportDir]) fs.mkdirSync(d, { recursive: true });
  const tokenFile = path.join(home, 'api-token');
  const envToken = env.UAS_API_TOKEN || env.AGENCY_API_TOKEN || env.KWNT_API_TOKEN;
  if (!overrides.apiToken && !envToken && !fs.existsSync(tokenFile)) {
    fs.writeFileSync(tokenFile, crypto.randomBytes(24).toString('base64url'), { mode: 0o600 });
  }
  cfg.apiToken = overrides.apiToken || envToken || fs.readFileSync(tokenFile, 'utf8').trim();
  return cfg;
}

/** Persist a partial config change into agency.config.json (merging, never clobbering unrelated keys). */
export function saveConfigPatch(cfg, patch) {
  let current = {};
  if (fs.existsSync(cfg.configFile)) current = JSON.parse(fs.readFileSync(cfg.configFile, 'utf8'));
  const next = deepMerge(current, patch);
  fs.writeFileSync(cfg.configFile, JSON.stringify(next, null, 2));
  return next;
}
