// Workspace snapshots with integrity manifests, and verified tar.gz export.
// A snapshot is a hashed point-in-time manifest of the workspace; export produces a real
// tar.gz archive whose per-file sha256 entries are verified on read-back before delivery.
// Honest boundary: this captures and verifies bytes — it is not version control, not a backup service,
// and not continuous sync.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createTarGz, readTarGz } from './tarball.js';

const SNAPSHOT_FILE_CAP = 64 * 1024 * 1024; // 64 MB per file — larger files are listed but excluded from export bytes

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export class SnapshotEngine {
  constructor({ store, ledger, workspaceDir, exportDir }) {
    this.store = store;
    this.ledger = ledger;
    this.workspaceDir = path.resolve(workspaceDir);
    this.exportDir = path.resolve(exportDir);
    fs.mkdirSync(this.exportDir, { recursive: true });
  }

  #walk(root) {
    const files = [];
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        if (ent.name.startsWith('.') || ent.name === 'node_modules') continue;
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) { walk(p); continue; }
        files.push(p);
      }
    };
    if (fs.existsSync(root)) walk(root);
    return files.sort();
  }

  // capture a point-in-time manifest of the workspace subtree: every file hashed
  capture({ label = '', dir = '', actor = 'system' } = {}) {
    const root = path.resolve(this.workspaceDir, dir);
    if (!root.startsWith(this.workspaceDir)) throw new Error('snapshot root must stay inside the workspace');
    const files = this.#walk(root);
    const manifest = [];
    let totalBytes = 0;
    for (const p of files) {
      const st = fs.statSync(p);
      const rel = path.relative(root, p).split(path.sep).join('/');
      const entry = { path: rel, size: st.size, mtime: Math.floor(st.mtimeMs) };
      if (st.size <= SNAPSHOT_FILE_CAP) {
        entry.sha256 = sha256(fs.readFileSync(p));
        totalBytes += st.size;
      } else {
        entry.excluded = 'over size cap';
      }
      manifest.push(entry);
    }
    const manifestJson = JSON.stringify(manifest, null, 1);
    const manifestHash = sha256(Buffer.from(manifestJson, 'utf8'));
    const id = `snp_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    const relRoot = path.relative(this.workspaceDir, root).split(path.sep).join('/') || '.';
    this.store.run(
      `INSERT INTO snapshots (id, label, root, file_count, total_bytes, manifest_sha256, manifest, actor, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...[id, label || `snapshot ${now.slice(0, 16).replace('T', ' ')}`, relRoot, manifest.length, totalBytes, manifestHash, manifestJson, actor, now]
    );
    this.ledger.append('snapshots.capture', { id, root: relRoot, files: manifest.length, bytes: totalBytes, manifest: manifestHash }, actor);
    return this.get(id);
  }

  get(id) {
    const row = this.store.get('SELECT * FROM snapshots WHERE id = ?', ...[id]);
    if (!row) return null;
    return { ...row, file_count: Number(row.file_count), total_bytes: Number(row.total_bytes), manifest: JSON.parse(row.manifest) };
  }

  list({ limit = 100 } = {}) {
    return this.store.all('SELECT id, label, root, file_count, total_bytes, manifest_sha256, export_path, actor, created FROM snapshots ORDER BY created DESC LIMIT ?', ...[limit])
      .map((r) => ({ ...r, file_count: Number(r.file_count), total_bytes: Number(r.total_bytes) }));
  }

  // compare two snapshots: added / removed / changed / unchanged by hash
  diff(aId, bId) {
    const a = this.get(aId);
    const b = this.get(bId);
    if (!a || !b) throw new Error('both snapshot ids must exist');
    const amap = new Map(a.manifest.map((e) => [e.path, e]));
    const bmap = new Map(b.manifest.map((e) => [e.path, e]));
    const added = [], removed = [], changed = [];
    let unchanged = 0;
    for (const [p, e] of bmap) {
      if (!amap.has(p)) added.push(p);
      else if (amap.get(p).sha256 !== e.sha256) changed.push(p);
      else unchanged++;
    }
    for (const p of amap.keys()) if (!bmap.has(p)) removed.push(p);
    return { added, removed, changed, unchanged, a: aId, b: bId };
  }

  // verify a snapshot against live disk: which files are intact/modified/missing
  verify(id) {
    const snap = this.get(id);
    if (!snap) throw new Error(`snapshot ${id} not found`);
    const root = path.resolve(this.workspaceDir, snap.root === '.' ? '' : snap.root);
    const result = { id, intact: 0, modified: [], missing: [], extraExcluded: 0 };
    for (const entry of snap.manifest) {
      if (!entry.sha256) { result.extraExcluded++; continue; }
      const p = path.join(root, entry.path);
      if (!fs.existsSync(p)) { result.missing.push(entry.path); continue; }
      const hash = sha256(fs.readFileSync(p));
      if (hash === entry.sha256) result.intact++;
      else result.modified.push(entry.path);
    }
    return result;
  }

  // export a snapshot as a real tar.gz with embedded integrity manifest; the archive bytes are
  // verified by reading them back and re-hashing before the file is finalized
  exportSnapshot({ id, actor = 'system' }) {
    const snap = this.get(id);
    if (!snap) throw new Error(`snapshot ${id} not found`);
    const root = path.resolve(this.workspaceDir, snap.root === '.' ? '' : snap.root);
    const entries = [];
    const included = [];
    for (const entry of snap.manifest) {
      if (!entry.sha256) continue;
      const p = path.join(root, entry.path);
      if (!fs.existsSync(p)) continue;
      const data = fs.readFileSync(p);
      if (sha256(data) !== entry.sha256) continue; // drifted since capture — export only snapshot-consistent bytes
      entries.push({ name: `snapshot/${entry.path}`, data, mtime: entry.mtime });
      included.push(entry);
    }
    const manifestDoc = {
      format: 'unified-agentic-system/snapshot-export@1',
      snapshot: snap.id,
      label: snap.label,
      root: snap.root,
      captured: snap.created,
      exported: new Date().toISOString(),
      files: included.map((e) => ({ path: e.path, sha256: e.sha256, size: e.size })),
      manifestSha256: snap.manifest_sha256,
    };
    entries.unshift({ name: 'snapshot/MANIFEST.json', data: Buffer.from(JSON.stringify(manifestDoc, null, 2), 'utf8') });
    const archive = createTarGz(entries);

    // read-back verification: the archive must round-trip with every hash intact before we ship it
    const roundtrip = readTarGz(archive);
    const rmap = new Map(roundtrip.map((e) => [e.name, e]));
    for (const e of included) {
      const rt = rmap.get(`snapshot/${e.path}`);
      if (!rt) throw new Error(`export verification failed: ${e.path} missing from archive round-trip`);
      if (sha256(rt.data) !== e.sha256) throw new Error(`export verification failed: ${e.path} hash mismatch in round-trip`);
    }
    if (!rmap.has('snapshot/MANIFEST.json')) throw new Error('export verification failed: manifest missing in round-trip');

    const archiveHash = sha256(archive);
    const fname = `${snap.id}-${snap.label.replace(/[^\w.-]+/g, '-').slice(0, 40)}.tar.gz`;
    const fpath = path.join(this.exportDir, fname);
    const tmp = `${fpath}.tmp`;
    fs.writeFileSync(tmp, archive);
    fs.renameSync(tmp, fpath); // atomic finalize
    this.store.run('UPDATE snapshots SET export_path = ? WHERE id = ?', ...[fpath, snap.id]);
    this.ledger.append('snapshots.export', {
      id: snap.id, file: fname, files: included.length, bytes: archive.length, sha256: archiveHash,
    }, actor);
    return { path: fpath, file: fname, files: included.length, bytes: archive.length, sha256: archiveHash, verified: true };
  }

  // export a filtered slice of the creations registry (e.g. one kind or one project) as tar.gz
  exportCreations({ registry, kind = null, project = null, ids = null, label = 'creations', actor = 'system' }) {
    let rows = registry.list({ kind, project, limit: 1000 });
    if (ids) rows = rows.filter((r) => ids.includes(r.id));
    if (!rows.length) throw new Error('no creations match the export filter');
    const entries = [];
    const included = [];
    for (const row of rows) {
      const abs = path.isAbsolute(row.path) ? row.path : path.join(this.workspaceDir, row.path);
      if (!fs.existsSync(abs)) continue;
      const data = fs.readFileSync(abs);
      const status = sha256(data) === row.sha256 ? 'intact' : 'modified-since-registration';
      entries.push({ name: `creations/${row.path}`, data });
      included.push({ path: row.path, kind: row.kind, sha256: row.sha256, size: row.size, status });
    }
    if (!entries.length) throw new Error('no creation files exist on disk anymore');
    const manifestDoc = {
      format: 'unified-agentic-system/creations-export@1',
      label, kind, project,
      exported: new Date().toISOString(),
      files: included,
    };
    entries.unshift({ name: 'creations/MANIFEST.json', data: Buffer.from(JSON.stringify(manifestDoc, null, 2), 'utf8') });
    const archive = createTarGz(entries);
    const roundtrip = readTarGz(archive);
    if (roundtrip.length !== entries.length) throw new Error('export verification failed: archive round-trip count mismatch');
    const archiveHash = sha256(archive);
    const fname = `creations-${kind || project || 'all'}-${Date.now()}.tar.gz`;
    const fpath = path.join(this.exportDir, fname);
    const tmp = `${fpath}.tmp`;
    fs.writeFileSync(tmp, archive);
    fs.renameSync(tmp, fpath);
    this.ledger.append('creations.export', { file: fname, files: included.length, bytes: archive.length, sha256: archiveHash, kind, project }, actor);
    return { path: fpath, file: fname, files: included.length, bytes: archive.length, sha256: archiveHash, verified: true };
  }
}
