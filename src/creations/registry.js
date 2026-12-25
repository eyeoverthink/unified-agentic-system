// Unified creations registry: every file Vaughn or his agents make, cataloged with
// kind detection, format metadata (STL/G-code/images/etc), sha256 provenance, and ledger evidence.
// Honest boundary: this catalogs and extracts metadata — it does not slice, print, simulate, or render.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { imageDimensions, guessMime } from '../media/assets.js';

export const CREATION_KINDS = ['code', 'web', 'media', 'circuit', 'fabrication', 'document', 'data', 'archive', 'other'];

const EXT_KIND = new Map(Object.entries({
  '.js': 'code', '.mjs': 'code', '.cjs': 'code', '.ts': 'code', '.tsx': 'code', '.jsx': 'code',
  '.py': 'code', '.rs': 'code', '.go': 'code', '.c': 'code', '.cpp': 'code', '.h': 'code', '.hpp': 'code',
  '.java': 'code', '.kt': 'code', '.swift': 'code', '.rb': 'code', '.php': 'code', '.cs': 'code',
  '.sh': 'code', '.ps1': 'code', '.bat': 'code', '.lua': 'code', '.scad': 'fabrication',
  '.html': 'web', '.htm': 'web', '.css': 'web', '.svg': 'web',
  '.png': 'media', '.jpg': 'media', '.jpeg': 'media', '.gif': 'media', '.webp': 'media', '.bmp': 'media',
  '.mp3': 'media', '.wav': 'media', '.ogg': 'media', '.flac': 'media', '.m4a': 'media',
  '.mp4': 'media', '.webm': 'media', '.mov': 'media', '.avi': 'media', '.mkv': 'media',
  '.kicad_pcb': 'circuit', '.kicad_sch': 'circuit', '.sch': 'circuit', '.brd': 'circuit',
  '.fzz': 'circuit', '.net': 'circuit', '.kicad_pro': 'circuit', '.gerber': 'circuit', '.gbr': 'circuit',
  '.stl': 'fabrication', '.gcode': 'fabrication', '.3mf': 'fabrication', '.obj': 'fabrication',
  '.step': 'fabrication', '.stp': 'fabrication', '.amf': 'fabrication', '.dxf': 'fabrication',
  '.md': 'document', '.txt': 'document', '.pdf': 'document', '.doc': 'document', '.docx': 'document',
  '.rtf': 'document', '.odt': 'document', '.epub': 'document',
  '.json': 'data', '.jsonl': 'data', '.csv': 'data', '.xml': 'data', '.yaml': 'data', '.yml': 'data',
  '.toml': 'data', '.sqlite': 'data', '.db': 'data', '.sql': 'data',
  '.zip': 'archive', '.tar': 'archive', '.gz': 'archive', '.tgz': 'archive', '.7z': 'archive', '.rar': 'archive',
}));

export function detectKind(filePath) {
  return EXT_KIND.get(path.extname(filePath).toLowerCase()) || 'other';
}

// dependency-free binary STL metadata: 80-byte header, uint32 triangle count at offset 80,
// 50 bytes per triangle; ascii STL starts with 'solid' and counts 'facet' occurrences
export function stlMetadata(buf) {
  if (buf.length < 84) {
    const head = buf.subarray(0, Math.min(buf.length, 512)).toString('latin1').trimStart();
    if (head.startsWith('solid')) {
      const text = buf.toString('latin1');
      const facets = (text.match(/facet\s+normal/g) || []).length;
      return { format: 'stl-ascii', triangles: facets, valid: facets > 0 };
    }
    return { format: 'stl', valid: false, reason: 'too small for binary, no solid header' };
  }
  const head = buf.subarray(0, 5).toString('latin1');
  if (head === 'solid') {
    const text = buf.toString('latin1');
    const facets = (text.match(/facet\s+normal/g) || []).length;
    return { format: 'stl-ascii', triangles: facets, valid: facets > 0 };
  }
  const triangles = buf.readUInt32LE(80);
  const expected = 84 + triangles * 50;
  return {
    format: 'stl-binary',
    triangles,
    valid: expected === buf.length,
    bytesExpected: expected,
    bytesActual: buf.length,
  };
}

// dependency-free G-code analysis: layers, filament, moves, bounds from real slicer comments/coords
export function gcodeMetadata(buf) {
  const text = buf.toString('latin1');
  const lines = text.split(/\r?\n/);
  const meta = { format: 'gcode', lines: lines.length, moves: 0, extrusionMoves: 0 };
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, maxZ = 0;
  let layerCount = 0;
  let filamentMm = null;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (/^;\s*LAYER_CHANGE/i.test(t) || /^;LAYER:/.test(t)) layerCount++;
    const fil = t.match(/^;\s*filament used \[mm\]\s*=\s*([\d.]+)/i);
    if (fil) filamentMm = parseFloat(fil[1]);
    if (/^G[01](\s|$)/i.test(t)) {
      meta.moves++;
      const body = t.split(';')[0];
      if (/\sE-?\d*\.?\d*[1-9]/.test(body)) meta.extrusionMoves++;
      const axis = (letter) => {
        const m = body.match(new RegExp(`\\s${letter}(-?\\d+(?:\\.\\d+)?)`, 'i'));
        return m ? parseFloat(m[1]) : undefined;
      };
      const x = axis('X'), y = axis('Y'), z = axis('Z');
      if (x !== undefined) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); }
      if (y !== undefined) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
      if (z !== undefined) maxZ = Math.max(maxZ, z);
    }
  }
  if (layerCount) meta.layers = layerCount;
  if (filamentMm !== null) meta.filamentMm = filamentMm;
  if (isFinite(minX)) {
    meta.boundsMm = {
      x: +(maxX - minX).toFixed(2),
      y: +(maxY - minY).toFixed(2),
      z: +maxZ.toFixed(2),
    };
  }
  return meta;
}

export function extractCreationMetadata(buf, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.stl') return stlMetadata(buf);
  if (ext === '.gcode') return gcodeMetadata(buf);
  const mime = guessMime(filePath);
  if (mime.startsWith('image/')) {
    const dims = imageDimensions(buf, mime);
    if (dims) return { format: ext.slice(1), width: dims.width, height: dims.height };
  }
  if (ext === '.scad') {
    const text = buf.toString('utf8');
    return {
      format: 'openscad',
      modules: (text.match(/^\s*module\s+\w+/gm) || []).length,
      lines: text.split('\n').length,
    };
  }
  if (ext === '.kicad_pcb' || ext === '.kicad_sch' || ext === '.kicad_pro') {
    const text = buf.toString('utf8');
    return {
      format: 'kicad',
      sexpr: text.trimStart().startsWith('('),
      lines: text.split('\n').length,
    };
  }
  return null;
}

export class CreationRegistry {
  constructor({ store, ledger, workspaceDir }) {
    this.store = store;
    this.ledger = ledger;
    this.workspaceDir = workspaceDir;
  }

  #row(row) {
    if (!row) return null;
    return {
      ...row,
      metadata: row.metadata ? JSON.parse(row.metadata) : null,
      size: Number(row.size),
    };
  }

  // register a real file as a creation — reads bytes, hashes, detects kind, extracts metadata
  register({ filePath, title = null, source = 'manual', actor = 'system', project = null }) {
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`file not found: ${filePath}`);
    const buf = fs.readFileSync(abs);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const kind = detectKind(abs);
    let metadata = null;
    try { metadata = extractCreationMetadata(buf, abs); } catch { /* metadata extraction is best-effort */ }
    const rel = path.relative(this.workspaceDir, abs);
    const relPosix = rel.startsWith('..') ? abs : rel.split(path.sep).join('/');
    const existing = this.store.get('SELECT * FROM creations WHERE path = ?', ...[relPosix]);
    const now = new Date().toISOString();
    if (existing) {
      if (existing.sha256 === sha256) {
        return { ...this.#row(existing), unchanged: true };
      }
      this.store.run(
        'UPDATE creations SET sha256 = ?, size = ?, metadata = ?, updated = ?, version = version + 1 WHERE path = ?',
        ...[sha256, buf.length, metadata ? JSON.stringify(metadata) : null, now, relPosix]
      );
      this.ledger.append('creations.update', { path: relPosix, sha256, version: existing.version + 1 }, actor);
      return { ...this.#row(this.store.get('SELECT * FROM creations WHERE path = ?', ...[relPosix])), unchanged: false };
    }
    const id = `crt_${crypto.randomBytes(8).toString('hex')}`;
    this.store.run(
      `INSERT INTO creations (id, path, title, kind, sha256, size, metadata, source, project, created, updated, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      ...[id, relPosix, title || path.basename(abs), kind, sha256, buf.length, metadata ? JSON.stringify(metadata) : null, source, project, now, now]
    );
    this.ledger.append('creations.register', { id, path: relPosix, kind, sha256, size: buf.length, source }, actor);
    return this.#row(this.store.get('SELECT * FROM creations WHERE id = ?', ...[id]));
  }

  // scan a workspace subtree, registering every file within size caps
  scan({ dir = '', maxBytes = 64 * 1024 * 1024, actor = 'system' } = {}) {
    const root = path.resolve(this.workspaceDir, dir);
    if (!root.startsWith(path.resolve(this.workspaceDir))) throw new Error('scan dir must stay inside the workspace');
    const results = { added: 0, updated: 0, unchanged: 0, skipped: 0, errors: 0 };
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) { walk(p); continue; }
        try {
          const st = fs.statSync(p);
          if (st.size > maxBytes || st.size === 0) { results.skipped++; continue; }
          const before = this.store.get('SELECT sha256, version FROM creations WHERE path = ?', ...[path.relative(this.workspaceDir, p).split(path.sep).join('/')]);
          const r = this.register({ filePath: p, source: 'scan', actor });
          if (r.unchanged) results.unchanged++;
          else if (before) results.updated++;
          else results.added++;
        } catch { results.errors++; }
      }
    };
    if (fs.existsSync(root)) walk(root);
    this.ledger.append('creations.scan', { dir: dir || '.', ...results }, actor);
    return results;
  }

  list({ kind = null, project = null, limit = 200 } = {}) {
    let sql = 'SELECT * FROM creations WHERE 1=1';
    const params = [];
    if (kind) { sql += ' AND kind = ?'; params.push(kind); }
    if (project) { sql += ' AND project = ?'; params.push(project); }
    sql += ' ORDER BY updated DESC LIMIT ?';
    params.push(limit);
    return this.store.all(sql, ...params).map((r) => this.#row(r));
  }

  get(id) {
    return this.#row(this.store.get('SELECT * FROM creations WHERE id = ?', ...[id]));
  }

  stats() {
    const rows = this.store.all('SELECT kind, COUNT(*) AS n, SUM(size) AS bytes FROM creations GROUP BY kind');
    const out = { total: 0, bytes: 0, byKind: {} };
    for (const r of rows) {
      out.byKind[r.kind] = { count: r.n, bytes: Number(r.bytes || 0) };
      out.total += r.n;
      out.bytes += Number(r.bytes || 0);
    }
    return out;
  }

  // verify a registered file still matches its recorded hash — honest tamper detection
  verify(id) {
    const row = this.get(id);
    if (!row) throw new Error(`creation ${id} not found`);
    const abs = path.isAbsolute(row.path) ? row.path : path.join(this.workspaceDir, row.path);
    if (!fs.existsSync(abs)) return { id, path: row.path, status: 'missing' };
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
    return { id, path: row.path, status: sha256 === row.sha256 ? 'intact' : 'modified', sha256 };
  }
}
