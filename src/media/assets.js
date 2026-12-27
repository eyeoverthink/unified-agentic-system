// Media asset registry: hashed, quarantined-by-default local artifacts.
// Dependency-free metadata extraction (image dimensions for PNG/JPEG/GIF/WebP/BMP).
// Assets are data — nothing in this subsystem ever executes or renders them server-side.
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso, sha256, truncate } from '../core/util.js';

export const MEDIA_KINDS = ['image', 'audio', 'video', 'model3d', 'document', 'other'];
export const MAX_ASSET_BYTES = 200 * 1024 * 1024; // 200 MB hard cap per asset

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp']);

export function mimeKind(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('video/')) return 'video';
  if (m === 'model/gltf-binary' || m === 'model/gltf+json' || m.includes('mesh') || m.includes('stl')) return 'model3d';
  if (m.startsWith('text/') || m.includes('pdf') || m.includes('json')) return 'document';
  return 'other';
}

export function guessMime(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.m4a': 'audio/mp4',
    '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
    '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.stl': 'model/stl',
    '.json': 'application/json', '.txt': 'text/plain', '.md': 'text/markdown', '.pdf': 'application/pdf',
  }[ext] || 'application/octet-stream';
}

/** Dependency-free image dimension extraction. Returns null when unknown. */
export function imageDimensions(buf, mime) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 10) return null;
    // PNG: 8-byte signature, IHDR width/height big-endian at offset 16
    if (mime === 'image/png' && buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    // GIF: 'GIF8', width/height little-endian at 6/8
    if (mime === 'image/gif' && buf.toString('ascii', 0, 4) === 'GIF8') {
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    }
    // BMP: 'BM', width/height little-endian at 18/22
    if (mime === 'image/bmp' && buf.toString('ascii', 0, 2) === 'BM') {
      return { width: buf.readInt32LE(18), height: Math.abs(buf.readInt32LE(22)) };
    }
    // WebP: RIFF....WEBP, VP8/VP8L/VP8X variants
    if (mime === 'image/webp' && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const fourcc = buf.toString('ascii', 12, 16);
      if (fourcc === 'VP8X') {
        return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      }
      if (fourcc === 'VP8 ' && buf.length >= 30) {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      }
      if (fourcc === 'VP8L' && buf.length >= 25) {
        const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
        const w = 1 + (((b1 & 0x3f) << 8) | b0);
        const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        return { width: w, height: h };
      }
      return null;
    }
    // JPEG: scan for SOF0-SOF15 marker (0xFFC0-0xFFCF except C4/C8/CC)
    if (mime === 'image/jpeg' && buf[0] === 0xff && buf[1] === 0xd8) {
      let off = 2;
      while (off + 9 < buf.length) {
        if (buf[off] !== 0xff) { off++; continue; }
        const marker = buf[off + 1];
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { width: buf.readUInt16BE(off + 7), height: buf.readUInt16BE(off + 5) };
        }
        const len = buf.readUInt16BE(off + 2);
        if (len < 2) return null;
        off += 2 + len;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export class MediaAssets {
  constructor({ store, home, ledger = null, bus = null }) {
    Object.assign(this, { store, ledger, bus });
    this.dir = path.join(home, 'media', 'artifacts');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  #row(r) {
    if (!r) return null;
    return {
      id: r.id, kind: r.kind, mime: r.mime, title: r.title, bytes: r.bytes, sha256: r.sha256,
      artifactPath: r.artifact_path, source: r.source, width: r.width, height: r.height,
      durationMs: r.duration_ms, provenance: JSON.parse(r.provenance_json || '{}'),
      meta: JSON.parse(r.meta_json || '{}'), tags: JSON.parse(r.tags_json || '[]'),
      created: r.created, updated: r.updated,
    };
  }

  /**
   * Register a media asset from a buffer. Exact duplicates (same sha256) return the existing row.
   * Assets are data only — never executed, never rendered server-side.
   */
  register(buf, {
    mime = 'application/octet-stream',
    title = null,
    source = 'imported',
    provenance = {},
    meta = {},
    tags = [],
    actor = 'operator',
  } = {}) {
    if (!Buffer.isBuffer(buf) || buf.length === 0) throw new Error('asset buffer is empty');
    if (buf.length > MAX_ASSET_BYTES) throw new Error(`asset exceeds the ${MAX_ASSET_BYTES / 1024 / 1024} MB cap`);
    const hash = sha256(buf);
    const existing = this.store.get('SELECT * FROM media_assets WHERE sha256 = ?', hash);
    if (existing) return { asset: this.#row(existing), deduplicated: true };

    const kind = mimeKind(mime);
    const dims = IMAGE_MIMES.has(mime) ? imageDimensions(buf, mime) : null;
    const id = newId('med');
    const ext = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp', 'image/svg+xml': '.svg', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/ogg': '.ogg', 'audio/flac': '.flac', 'video/mp4': '.mp4', 'video/webm': '.webm', 'model/gltf-binary': '.glb', 'application/json': '.json', 'text/plain': '.txt', 'text/markdown': '.md', 'application/pdf': '.pdf' }[mime] || '.bin';
    const rel = path.join('media', 'artifacts', `${hash.slice(0, 24)}${ext}`);
    const abs = path.join(this.dir, `${hash.slice(0, 24)}${ext}`);
    fs.writeFileSync(abs, buf);
    const now = nowIso();
    this.store.run(
      `INSERT INTO media_assets (id, kind, mime, title, bytes, sha256, artifact_path, source, width, height, duration_ms, provenance_json, meta_json, tags_json, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, kind, mime, title ? truncate(title, 200) : null, buf.length, hash, rel, source,
      dims?.width ?? null, dims?.height ?? null, null,
      JSON.stringify({ ...provenance, actor }), JSON.stringify(meta), JSON.stringify(tags.slice(0, 12)), now, now,
    );
    this.ledger?.append('media.asset.register', { id, kind, mime, bytes: buf.length, sha256: hash, source }, actor);
    this.bus?.publish('media.asset', { id, kind, source });
    return { asset: this.get(id), deduplicated: false };
  }

  /** Import a file from disk into the registry. */
  importFile(filePath, opts = {}) {
    const abs = path.resolve(String(filePath || ''));
    if (!fs.existsSync(abs)) throw new Error(`file not found: ${abs}`);
    const stat = fs.statSync(abs);
    if (!stat.isFile()) throw new Error(`not a file: ${abs}`);
    if (stat.size > MAX_ASSET_BYTES) throw new Error(`file exceeds the ${MAX_ASSET_BYTES / 1024 / 1024} MB cap`);
    const buf = fs.readFileSync(abs);
    return this.register(buf, {
      mime: opts.mime || guessMime(abs),
      title: opts.title || path.basename(abs),
      source: 'imported',
      provenance: { ...opts.provenance, importedFrom: abs },
      meta: opts.meta,
      tags: opts.tags,
      actor: opts.actor,
    });
  }

  get(id) { return this.#row(this.store.get('SELECT * FROM media_assets WHERE id = ?', id)); }

  artifactAbsPath(asset) {
    const p = asset?.artifactPath || asset?.artifact_path;
    if (!p) return null;
    return path.isAbsolute(p) ? p : path.join(path.dirname(this.dir), '..', p);
  }

  readArtifact(id) {
    const asset = this.get(id);
    if (!asset) throw new Error(`media asset ${id} not found`);
    const abs = this.artifactAbsPath(asset);
    if (!abs || !fs.existsSync(abs)) throw new Error(`artifact missing on disk: ${asset.artifactPath}`);
    const buf = fs.readFileSync(abs);
    if (sha256(buf) !== asset.sha256) throw new Error(`artifact integrity failure: sha256 mismatch for ${id}`);
    return { asset, buf };
  }

  list({ kind = null, source = null, limit = 60, q = null } = {}) {
    const lim = Math.min(300, Math.max(1, limit | 0));
    let rows;
    if (q) {
      const like = `%${String(q).replace(/[%_]/g, '')}%`;
      rows = this.store.all(
        `SELECT * FROM media_assets WHERE (title LIKE ? OR tags_json LIKE ?) AND (? IS NULL OR kind = ?) ORDER BY created DESC LIMIT ?`,
        like, like, kind, kind, lim,
      );
    } else {
      rows = this.store.all(
        `SELECT * FROM media_assets WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR source = ?) ORDER BY created DESC LIMIT ?`,
        kind, kind, source, source, lim,
      );
    }
    return rows.map((r) => this.#row(r));
  }

  retitle(id, title, { actor = 'operator' } = {}) {
    const asset = this.get(id);
    if (!asset) throw new Error(`media asset ${id} not found`);
    this.store.run('UPDATE media_assets SET title = ?, updated = ? WHERE id = ?', truncate(String(title || ''), 200), nowIso(), id);
    this.ledger?.append('media.asset.retitle', { id }, actor);
    return this.get(id);
  }

  stats() {
    const byKind = this.store.all('SELECT kind, COUNT(*) AS n, SUM(bytes) AS bytes FROM media_assets GROUP BY kind');
    const bySource = this.store.all('SELECT source, COUNT(*) AS n FROM media_assets GROUP BY source');
    const total = this.store.get('SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM media_assets');
    return { byKind, bySource, total: total.n, totalBytes: total.bytes };
  }
}
