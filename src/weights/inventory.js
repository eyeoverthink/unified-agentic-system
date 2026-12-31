// Weight inventory: dependency-free scanning, header parsing, and registry for local model weights.
// Honest scope: this reads bytes and metadata — it never loads tensors into memory for inference
// and never executes anything. Ollama blob digests are content-addressed sha256 by the Ollama
// project itself, so those hashes come free; loose files are hashed only on explicit request.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const WEIGHT_EXTENSIONS = new Map([
  ['.safetensors', 'safetensors'],
  ['.gguf', 'gguf'],
  ['.bin', 'bin'],
  ['.onnx', 'onnx'],
  ['.pt', 'pt'],
  ['.pth', 'pth'],
  ['.ckpt', 'ckpt'],
]);

const SKIP_DIRS = new Set(['node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information', 'AppData']);
const MIN_WEIGHT_BYTES = 100 * 1024; // 100 KiB floor — smaller files are not model weights.
const SCAN_MAX_DEPTH = 7;
const SCAN_MAX_FILES = 4000;
const HEADER_READ_BYTES = 8 * 1024 * 1024; // headers never need more than the first 8 MiB.

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Parse a safetensors header from the first bytes of a file. Pure metadata, no tensor data. */
export function parseSafetensorsHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  try {
    const headerLen = Number(buf.readBigUInt64LE(0));
    if (headerLen <= 0 || headerLen > buf.length - 8) return null; // truncated read or corrupt
    if (headerLen > 64 * 1024 * 1024) return null; // absurd header size — refuse
    const header = JSON.parse(buf.subarray(8, 8 + headerLen).toString('utf8'));
    const keys = Object.keys(header).filter((k) => k !== '__metadata__');
    const dtypes = new Set();
    let params = 0;
    for (const k of keys) {
      const t = header[k];
      if (!t || !Array.isArray(t.shape)) continue;
      if (t.dtype) dtypes.add(t.dtype);
      params += t.shape.reduce((a, b) => a * (Number(b) || 0), 1) || 0;
    }
    const meta = header.__metadata__ || {};
    return {
      format: 'safetensors',
      tensors: keys.length,
      params: params || null,
      dtypes: [...dtypes].sort(),
      architecture: meta.architecture || meta.model_type || null,
      metadata: Object.fromEntries(Object.entries(meta).slice(0, 24)),
    };
  } catch {
    return null;
  }
}

const GGUF_VALUE_SIZES = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

/** Parse a bounded slice of GGUF metadata kv pairs. Returns null on anything unrecognized. */
export function parseGgufHeader(buf, { maxKv = 512 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  try {
    if (buf.readUInt32LE(0) !== 0x46554747) return null; // 'GGUF' little-endian
    const version = buf.readUInt32LE(4);
    if (version < 2 || version > 3) return null;
    const tensorCount = Number(buf.readBigUInt64LE(8));
    const kvCount = Number(buf.readBigUInt64LE(16));
    let off = 24;
    const meta = {};
    const outOfBounds = (message) => Object.assign(new Error(message), { ggufOutOfBounds: true });
    const readString = () => {
      const len = Number(buf.readBigUInt64LE(off)); off += 8;
      if (len > 1024 * 1024) throw new Error('gguf string out of bounds');
      if (off + len > buf.length) throw outOfBounds('gguf string extends beyond the bounded header slice');
      const s = buf.subarray(off, off + len).toString('utf8'); off += len;
      return s.length > 4096 ? `${s.slice(0, 4096)}…[truncated]` : s;
    };
    const readScalar = (type) => {
      switch (type) {
        case 0: case 1: { const v = buf.readUInt8(off); off += 1; return v; }
        case 2: { const v = buf.readUInt16LE(off); off += 2; return v; }
        case 3: { const v = buf.readInt16LE(off); off += 2; return v; }
        case 4: { const v = buf.readUInt32LE(off); off += 4; return v; }
        case 5: { const v = buf.readInt32LE(off); off += 4; return v; }
        case 6: { const v = buf.readFloatLE(off); off += 4; return v; }
        case 7: { const v = buf.readUInt8(off) !== 0; off += 1; return v; }
        case 10: { const v = Number(buf.readBigUInt64LE(off)); off += 8; return v; }
        case 11: { const v = Number(buf.readBigInt64LE(off)); off += 8; return v; }
        case 12: { const v = buf.readDoubleLE(off); off += 8; return v; }
        default: throw new Error(`gguf value type ${type} unsupported`);
      }
    };
    const count = Math.min(kvCount, maxKv);
    let truncated = false;
    for (let i = 0; i < count; i++) {
      const kvStart = off;
      try {
        const key = readString();
        const type = buf.readUInt32LE(off); off += 4;
        let value;
        if (type === 8) {
          value = readString();
        } else if (type === 9) { // array
          const elemType = buf.readUInt32LE(off); off += 4;
          const len = Number(buf.readBigUInt64LE(off)); off += 8;
          if (len > 500000) throw new Error('gguf array absurd length');
          if (elemType === 8) {
            const arr = [];
            for (let j = 0; j < Math.min(len, 64); j++) arr.push(readString());
            for (let j = 64; j < len; j++) readString(); // skip remainder bounded by buffer end
            value = arr;
          } else {
            const size = GGUF_VALUE_SIZES[elemType];
            if (!size) throw new Error(`gguf array elem type ${elemType} unsupported`);
            const arr = [];
            for (let j = 0; j < len; j++) {
              const v = readScalar(elemType);
              if (arr.length < 64) arr.push(v);
            }
            value = arr.length <= 8 ? arr : `[${len} values]`;
          }
        } else {
          value = readScalar(type);
        }
        meta[key] = value;
      } catch (err) {
        if (!(err?.ggufOutOfBounds || err instanceof RangeError)) throw err;
        // HEADER_READ_BYTES is deliberately bounded. A very large tokenizer/chat-template
        // metadata block may extend past that slice; retain the metadata already proven instead
        // of declaring the whole GGUF unparseable. Corrupt files with no complete kv pairs still
        // fall through to null below, and llama.cpp remains the final execution authority.
        truncated = true;
        off = kvStart;
        break;
      }
      if (off >= buf.length) break;
    }
    if (!Object.keys(meta).length) return null;
    return {
      format: 'gguf',
      version,
      tensors: tensorCount,
      kvPairs: kvCount,
      truncated,
      architecture: meta['general.architecture'] || null,
      name: meta['general.name'] || null,
      params: meta['general.parameter_count'] ? Number(meta['general.parameter_count']) : null,
      quantization: meta['general.file_type'] ?? null,
      metadata: Object.fromEntries(Object.entries(meta).slice(0, 40)),
    };
  } catch {
    return null;
  }
}

/** Read up to HEADER_READ_BYTES from the start of a file for header parsing. */
export function readHeaderChunk(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = Math.min(fs.fstatSync(fd).size, HEADER_READ_BYTES);
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, 0);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

/** Classify and parse one weight file's header. Never throws. */
export function inspectWeightFile(filePath) {
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const format = WEIGHT_EXTENSIONS.get(ext) || 'unknown';
  const out = {
    path: filePath,
    filename: path.basename(filePath),
    format,
    bytes: stat.size,
    arch: {},
  };
  try {
    const head = readHeaderChunk(filePath);
    if (format === 'safetensors') {
      const parsed = parseSafetensorsHeader(head);
      if (parsed) out.arch = parsed;
    } else if (format === 'gguf') {
      const parsed = parseGgufHeader(head);
      if (parsed) out.arch = parsed;
    }
  } catch { /* unreadable file stays uninspected */ }
  return out;
}

/** Streaming full-file sha256. Used only on explicit hash requests, never during scans. */
export async function hashFile(filePath, { onProgress } = {}) {
  const hash = createHash('sha256');
  const total = fs.statSync(filePath).size;
  let done = 0;
  const stream = fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
  for await (const chunk of stream) {
    hash.update(chunk);
    done += chunk.length;
    if (onProgress && done % (64 * 1024 * 1024) < 4 * 1024 * 1024) onProgress(done, total);
  }
  return { sha256: hash.digest('hex'), bytes: total };
}

export class WeightInventory {
  constructor({ store, ledger = null, bus = null, home, ollama = null } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.home = home;
    this.ollama = ollama; // { url, modelsDir } — both optional, probing is best-effort.
  }

  #record(row) {
    this.store.run(
      `INSERT INTO weight_files (id, path, filename, format, bytes, sha256, hash_state, source, arch_json, meta_json, ollama_tag, present, first_seen, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET bytes = excluded.bytes, sha256 = COALESCE(excluded.sha256, weight_files.sha256),
         hash_state = CASE WHEN excluded.sha256 IS NOT NULL THEN 'hashed' ELSE weight_files.hash_state END,
         arch_json = excluded.arch_json, meta_json = excluded.meta_json, ollama_tag = COALESCE(excluded.ollama_tag, weight_files.ollama_tag),
         present = 1, last_seen = excluded.last_seen`,
      row.id, row.path, row.filename, row.format, row.bytes, row.sha256 ?? null, row.hashState || (row.sha256 ? 'hashed' : 'unhashed'),
      row.source, JSON.stringify(row.arch || {}), JSON.stringify(row.meta || {}), row.ollamaTag ?? null, 1, row.now, row.now,
    );
  }

  list({ format = null, source = null, present = null, limit = 200 } = {}) {
    const where = [];
    const args = [];
    if (format) { where.push('format = ?'); args.push(format); }
    if (source) { where.push('source = ?'); args.push(source); }
    if (present !== null) { where.push('present = ?'); args.push(present ? 1 : 0); }
    const rows = this.store.all(
      `SELECT * FROM weight_files ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY bytes DESC LIMIT ?`,
      ...args, Math.min(Math.max(1, limit), 2000),
    );
    return rows.map((r) => ({
      ...r,
      arch: safeJson(r.arch_json),
      meta: safeJson(r.meta_json),
      present: Boolean(r.present),
    }));
  }

  stats() {
    const rows = this.store.all('SELECT format, COUNT(*) AS n, SUM(bytes) AS bytes FROM weight_files WHERE present = 1 GROUP BY format');
    const total = this.store.get('SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS bytes FROM weight_files WHERE present = 1');
    const hashed = this.store.get("SELECT COUNT(*) AS n FROM weight_files WHERE hash_state = 'hashed' AND present = 1");
    const dupes = this.store.all(`SELECT sha256, COUNT(*) AS n FROM weight_files WHERE sha256 IS NOT NULL AND present = 1 GROUP BY sha256 HAVING n > 1`);
    return {
      total: total.n, totalBytes: total.bytes, hashed: hashed.n,
      duplicates: dupes.map((d) => ({ sha256: d.sha256, copies: d.n })),
      byFormat: Object.fromEntries(rows.map((r) => [r.format, { count: r.n, bytes: r.bytes }])),
    };
  }

  /**
   * Scan directories for loose weight files. Reads only headers — never hashes during scan.
   * Bounded: depth 7, 4000 files max, skip noisy system dirs.
   */
  async scanDirectories(dirs, { actor = 'operator' } = {}) {
    const now = new Date().toISOString();
    const found = [];
    const errors = [];
    let visited = 0;
    const walk = (dir, depth) => {
      if (depth > SCAN_MAX_DEPTH || found.length >= SCAN_MAX_FILES) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { errors.push(`${dir}: ${e.message}`); return; }
      for (const ent of entries) {
        if (found.length >= SCAN_MAX_FILES) return;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (!SKIP_DIRS.has(ent.name) && !ent.name.startsWith('.git')) walk(full, depth + 1);
        } else if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          if (!WEIGHT_EXTENSIONS.has(ext)) continue;
          try {
            const stat = fs.statSync(full);
            if (stat.size < MIN_WEIGHT_BYTES) continue;
            found.push(full);
          } catch { /* vanished */ }
        }
      }
    };
    for (const dir of dirs) {
      if (visited++ > 32) break;
      try { walk(dir, 0); } catch (e) { errors.push(`${dir}: ${e.message}`); }
    }

    const seenPaths = new Set();
    let inspected = 0;
    for (const filePath of found) {
      const info = inspectWeightFile(filePath);
      seenPaths.add(info.path);
      const existing = this.store.get('SELECT id, sha256, hash_state FROM weight_files WHERE path = ?', info.path);
      this.#record({
        id: existing?.id || newId('wgt'),
        path: info.path, filename: info.filename, format: info.format, bytes: info.bytes,
        sha256: existing?.sha256 ?? null, hashState: existing?.hash_state || 'unhashed',
        source: 'scan', arch: info.arch, meta: {}, now,
      });
      if (Object.keys(info.arch).length) inspected++;
    }

    // mark rows under the scanned roots that disappeared
    let missing = 0;
    for (const row of this.store.all("SELECT id, path FROM weight_files WHERE source = 'scan' AND present = 1")) {
      if (!seenPaths.has(row.path) && dirs.some((d) => row.path.startsWith(d))) {
        this.store.run('UPDATE weight_files SET present = 0, last_seen = ? WHERE id = ?', now, row.id);
        missing++;
      }
    }

    const summary = { scannedDirs: dirs.length, found: found.length, inspected, missing, errors: errors.slice(0, 8), bounded: found.length >= SCAN_MAX_FILES };
    this.ledger?.append('weights.scan', { ...summary }, actor);
    this.bus?.emit('weights.scan', summary);
    return summary;
  }

  /**
   * Inventory the Ollama server. The API is the canonical registration census; manifests are
   * resolved first through content-addressed API digest blobs (important for custom creates)
   * and then through the on-disk manifest trees as fallback/supplement. Ollama model blobs are
   * content-addressed (the digest IS the sha256), so hashes are free.
   */
  async scanOllama({ actor = 'operator' } = {}) {
    const url = this.ollama?.url || 'http://127.0.0.1:11434';
    const modelsDir = this.ollama?.modelsDir || process.env.OLLAMA_MODELS || null;
    const now = new Date().toISOString();
    const out = { reachable: false, served: 0, onDisk: 0, apiResolved: 0, treeResolved: 0, missingBlobs: 0, errors: [] };

    let tags = [];
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch(`${url}/api/tags`, { signal: ctrl.signal });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`ollama tags HTTP ${res.status}`);
      const data = await res.json();
      tags = (data.models || []).map((m) => ({
        name: m.name, size: m.size,
        family: m.details?.family || null, params: m.details?.parameter_size || null,
        quant: m.details?.quantization_level || null, digest: m.digest || null,
      }));
      out.reachable = true;
      out.served = tags.length;
    } catch (e) {
      out.errors.push(`ollama server: ${e.message}`);
    }

    if (!modelsDir) {
      out.tags = tags.map((t) => t.name);
      out.missingTags = out.tags.slice();
      this.ledger?.append('weights.ollama_scan', { reachable: out.reachable, served: out.served, onDisk: out.onDisk, missingTags: out.missingTags.length }, actor);
      this.bus?.emit('weights.ollama_scan', { reachable: out.reachable, served: out.served, onDisk: out.onDisk, missingTags: out.missingTags.length });
      return out;
    }

    const blobsDir = path.join(modelsDir, 'blobs');
    const seenPaths = new Set();
    const missingBlobPaths = new Set();
    const apiResolvedTags = new Set();
    let count = 0;

    const recordManifest = ({ tag, manifest, served, resolution }) => {
      const modelLayer = manifest?.layers?.find((l) => l.mediaType === 'application/vnd.ollama.image.model');
      if (!modelLayer) return false;
      const hex = String(modelLayer.digest || '').replace(/^sha256:/, '');
      if (!/^[0-9a-f]{64}$/.test(hex)) return false;
      const blobPath = path.join(blobsDir, `sha256-${hex}`);
      if (!fs.existsSync(blobPath)) {
        if (!missingBlobPaths.has(blobPath)) {
          missingBlobPaths.add(blobPath);
          out.missingBlobs++;
        }
        return true; // the manifest was resolved; there is simply no present model blob to inventory
      }
      if (!seenPaths.has(blobPath)) {
        seenPaths.add(blobPath);
        let arch = {};
        try {
          // ollama model blobs are extension-less GGUF files — parse as GGUF directly
          const parsed = parseGgufHeader(readHeaderChunk(blobPath));
          arch = parsed || {};
        } catch { /* header unreadable — digest still valid */ }
        if (!arch.format) arch = { format: 'gguf' }; // ollama model blobs are GGUF
        if (served) {
          arch.servedFamily = served.family;
          arch.servedParams = served.params;
          arch.servedQuant = served.quant;
        }
        this.#record({
          id: this.store.get('SELECT id FROM weight_files WHERE path = ?', blobPath)?.id || newId('wgt'),
          path: blobPath, filename: path.basename(blobPath), format: 'gguf', bytes: Number(modelLayer.size) || fs.statSync(blobPath).size,
          sha256: hex, hashState: 'content-addressed',
          source: 'ollama', arch, meta: { manifestTag: tag, resolution, resolutions: [resolution] }, ollamaTag: tag, now,
        });
        count++;
      } else {
        // same blob behind another tag — record the alias
        const row = this.store.get('SELECT meta_json, ollama_tag FROM weight_files WHERE path = ?', blobPath);
        if (row) {
          const meta = safeJson(row.meta_json);
          const aliases = new Set([row.ollama_tag, ...(meta.aliases || [])].filter(Boolean));
          aliases.add(tag);
          const resolutions = new Set([...(meta.resolutions || []), meta.resolution, resolution].filter(Boolean));
          this.store.run('UPDATE weight_files SET meta_json = ?, last_seen = ?, present = 1 WHERE path = ?',
            JSON.stringify({ ...meta, aliases: [...aliases], resolutions: [...resolutions] }), now, blobPath);
        }
      }
      return true;
    };

    // API tags are the canonical registration census. For custom-created registrations the
    // API digest can point at a content-addressed manifest blob even when no manifest-tree
    // entry exists; resolve that shape first, then use the trees only as fallback/supplement.
    if (fs.existsSync(blobsDir)) {
      for (const served of tags) {
        const digest = String(served.digest || '').replace(/^sha256:/, '');
        if (!/^[0-9a-f]{64}$/.test(digest)) continue;
        const manifestPath = path.join(blobsDir, `sha256-${digest}`);
        if (!fs.existsSync(manifestPath)) continue;
        let manifest = null;
        try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { /* corrupt or not a manifest */ }
        if (recordManifest({ tag: served.name, manifest, served, resolution: 'api-digest-blob' })) {
          apiResolvedTags.add(served.name);
          out.apiResolved++;
        }
      }
    }

    const manifestRoots = [];
    for (const layout of [
      { root: path.join(modelsDir, 'manifests', 'registry.ollama.ai', 'library') },
      { root: path.join(modelsDir, 'manifests-v2', 'ollama.com') },
    ]) {
      if (fs.existsSync(layout.root)) manifestRoots.push(layout.root);
    }
    const treeResolvedTags = new Set();
    if (manifestRoots.length) {
      const scanTree = (root, parts) => {
        let entries;
        try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
        for (const ent of entries) {
          const full = path.join(root, ent.name);
          if (ent.isDirectory()) { scanTree(full, [...parts, ent.name]); continue; }
          if (!ent.isFile()) continue;
          // layout: <ns?>/<model>/<tag-file>; drop a leading 'library' namespace for the served tag name.
          const segs = [...parts, ent.name];
          if (segs.length < 2) continue;
          const tagFile = segs[segs.length - 1];
          const modelParts = segs.slice(0, -1);
          const servedName = (modelParts[0] === 'library' ? modelParts.slice(1) : modelParts).join('/');
          const tag = `${servedName}:${tagFile}`;
          if (apiResolvedTags.has(tag) || treeResolvedTags.has(tag)) continue;
          let manifest = null;
          try { manifest = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { /* corrupt */ }
          const served = tags.find((x) => x.name === tag);
          if (recordManifest({ tag, manifest, served, resolution: 'manifest-tree' })) {
            treeResolvedTags.add(tag);
            out.treeResolved++;
          }
        }
      };
      for (const root of manifestRoots) scanTree(root, []);
    } else if (!out.apiResolved) {
      out.errors.push(`models manifest trees not found under: ${modelsDir}`);
    }
    out.onDisk = count;

    out.tags = tags.map((t) => t.name);
    out.missingTags = out.tags.filter((tag) => !apiResolvedTags.has(tag) && !treeResolvedTags.has(tag));
    this.ledger?.append('weights.ollama_scan', { reachable: out.reachable, served: out.served, onDisk: out.onDisk, apiResolved: out.apiResolved, treeResolved: out.treeResolved, missingTags: out.missingTags.length }, actor);
    this.bus?.emit('weights.ollama_scan', { reachable: out.reachable, served: out.served, onDisk: out.onDisk, apiResolved: out.apiResolved, treeResolved: out.treeResolved, missingTags: out.missingTags.length });
    return out;
  }

  /** Explicit full-file sha256. Never part of scanning. */
  async hashWeight(id, { actor = 'operator' } = {}) {
    const row = this.store.get('SELECT * FROM weight_files WHERE id = ?', id);
    if (!row) throw new Error(`weight ${id} not found`);
    if (!fs.existsSync(row.path)) throw new Error(`file missing on disk: ${row.path}`);
    const { sha256, bytes } = await hashFile(row.path);
    this.store.run("UPDATE weight_files SET sha256 = ?, hash_state = 'hashed', bytes = ?, last_seen = ? WHERE id = ?",
      sha256, bytes, new Date().toISOString(), id);
    this.ledger?.append('weights.hash', { id, sha256, bytes }, actor);
    return { id, sha256, bytes };
  }
}

function safeJson(text) {
  try { return JSON.parse(text || '{}'); } catch { return {}; }
}
