// Shared, dependency-free helpers used across the unified agentic system.
import crypto from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'; // Crockford-ish base32, lowercase

/** Time-sortable unique id: 10 chars of time + 12 chars of randomness, with an optional prefix. */
export function newId(prefix = '') {
  let t = Date.now();
  let time = '';
  for (let i = 0; i < 10; i++) { time = ALPHABET[t % 32] + time; t = Math.floor(t / 32); }
  const bytes = crypto.randomBytes(12);
  let rand = '';
  for (const b of bytes) rand += ALPHABET[b % 32];
  return prefix ? `${prefix}_${time}${rand}` : `${time}${rand}`;
}

export const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** Deterministic JSON: object keys sorted recursively. Used for hashing and signatures. */
export function canonical(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}

export const nowIso = () => new Date().toISOString();
export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(+n) ? +n : lo));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function safeJsonParse(text, fallback = null) {
  if (typeof text !== 'string') return text ?? fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

/** Constant-time string comparison via SHA-256 digests. */
export function timingSafeEqualStr(a, b) {
  const h1 = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const h2 = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(h1, h2) && String(a ?? '').length === String(b ?? '').length;
}

/**
 * Pull the first balanced JSON object/array out of free-form model output.
 * Handles ```json fences, leading prose, and trailing commentary. Returns null if none parses.
 */
export function extractJson(text) {
  if (text == null) return null;
  if (typeof text === 'object') return text;
  const s = String(text);
  const direct = safeJsonParse(s.trim());
  if (direct !== null && typeof direct === 'object') return direct;
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    const f = safeJsonParse(fence[1].trim());
    if (f !== null && typeof f === 'object') return f;
  }
  for (let start = 0; start < s.length; start++) {
    const open = s[start];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) {
          const candidate = safeJsonParse(s.slice(start, i + 1));
          if (candidate !== null) return candidate;
          break;
        }
      }
    }
  }
  return null;
}

/** Rough token estimate (≈3.6 chars/token, conservative for code). */
export const estimateTokens = (text) => Math.ceil(String(text ?? '').length / 3.6);

export function truncate(text, max = 2000) {
  const s = String(text ?? '');
  return s.length <= max ? s : s.slice(0, max) + `\n…[truncated ${s.length - max} chars]`;
}

export function slug(value, max = 40) {
  const s = String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, max);
  return s || 'item';
}

/** Promise with timeout that also aborts an AbortController if given. */
export async function withTimeout(promise, ms, label = 'operation', controller) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  try { return await Promise.race([promise, timeout]); } finally { clearTimeout(timer); }
}

/** Counting semaphore for bounding concurrency (e.g. one model on an 8 GB GPU at a time). */
export class Semaphore {
  constructor(max = 1) { this.max = Math.max(1, max); this.active = 0; this.queue = []; }
  async acquire() {
    if (this.active < this.max) { this.active++; return; }
    await new Promise((r) => this.queue.push(r));
    this.active++;
  }
  release() {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }
  async run(fn) {
    await this.acquire();
    try { return await fn(); } finally { this.release(); }
  }
}

/** Cosine similarity between two equal-length numeric vectors. */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

/**
 * Local embedding used when no embedding model is reachable: signed feature hashing of
 * word unigrams, bigrams and character trigrams into a fixed-size, L2-normalized vector.
 * Deterministic, offline, and good enough for lexical-semantic recall.
 */
export function hashEmbed(text, dims = 384) {
  const v = new Float64Array(dims);
  const words = String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) || [];
  const add = (feature, weight) => {
    const h = crypto.createHash('md5').update(feature).digest();
    const idx = h.readUInt32LE(0) % dims;
    const sign = h[4] & 1 ? 1 : -1;
    v[idx] += sign * weight;
  };
  for (let i = 0; i < words.length; i++) {
    add('w:' + words[i], 1.0);
    if (i + 1 < words.length) add('b:' + words[i] + '_' + words[i + 1], 0.7);
    const w = `#${words[i]}#`;
    for (let j = 0; j + 3 <= w.length; j++) add('c:' + w.slice(j, j + 3), 0.35);
  }
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return Array.from(v, (x) => x / norm);
}

export function tokenize(text) {
  return (String(text ?? '').toLowerCase().match(/[a-z0-9][a-z0-9_-]{1,}/g) || []);
}

const STOP = new Set('the a an and or of to in on for with is are was were be been it this that these those as at by from into about over under not no yes you your we our they their i me my he she his her them can will would should could do does did done has have had than then so if but what which who whom how when where why all any each some such only own same too very just also more most other'.split(' '));

/** Lightweight keyphrase/entity extraction for the knowledge graph (capitalized spans + frequent terms). */
export function extractEntities(text, max = 12) {
  const s = String(text ?? '');
  const out = new Map();
  for (const m of s.matchAll(/\b([A-Z][a-zA-Z0-9]+(?:[ -][A-Z][a-zA-Z0-9]+){0,3})\b/g)) {
    const e = m[1].trim();
    if (e.length < 3 || STOP.has(e.toLowerCase())) continue;
    out.set(e.toLowerCase(), (out.get(e.toLowerCase()) || 0) + 2);
  }
  for (const w of tokenize(s)) {
    if (w.length < 5 || STOP.has(w) || /^\d+$/.test(w)) continue;
    out.set(w, (out.get(w) || 0) + 1);
  }
  return [...out.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([e]) => e);
}

export function errorMessage(err) {
  if (!err) return 'unknown error';
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : JSON.stringify(err);
}
