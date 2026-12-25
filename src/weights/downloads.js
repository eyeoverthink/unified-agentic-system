// Download manager: real streaming HTTP downloads for model weights with progress,
// sha256 verification, cancellation, and ledger evidence. No mocking: bytes that land
// on disk came off the wire. Operator-initiated only — nothing downloads autonomously.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';

const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024 * 1024; // 50 GiB hard cap per file.
const MAX_CONCURRENT = 2;

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Resolve a Hugging Face repo/file/revision triple into the canonical CDN resolve URL. */
export function huggingFaceUrl(repo, file, revision = 'main') {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) throw new Error('repo must look like "org/name"');
  if (!file || file.includes('..') || file.startsWith('/')) throw new Error('file must be a relative path inside the repo');
  if (!/^[\w.-]+$/.test(revision)) throw new Error('revision must be a simple ref');
  return `https://huggingface.co/${repo}/resolve/${encodeURIComponent(revision)}/${file.split('/').map(encodeURIComponent).join('/')}`;
}

export class DownloadManager {
  constructor({ store, ledger = null, bus = null, destDir } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.destDir = destDir;
    this.active = new Map(); // id -> { controller, promise }
  }

  #row(id) {
    const r = this.store.get('SELECT * FROM download_jobs WHERE id = ?', id);
    return r || null;
  }

  list({ status = null, limit = 50 } = {}) {
    const rows = status
      ? this.store.all('SELECT * FROM download_jobs WHERE status = ? ORDER BY created DESC LIMIT ?', status, limit)
      : this.store.all('SELECT * FROM download_jobs ORDER BY created DESC LIMIT ?', limit);
    return rows.map((r) => ({ ...r, active: this.active.has(r.id) }));
  }

  get(id) {
    const r = this.#row(id);
    return r ? { ...r, active: this.active.has(id) } : null;
  }

  /**
   * Start a download. The caller is responsible for operator confirmation upstream —
   * this layer enforces protocol, size, and integrity, and writes signed evidence.
   */
  async start({ url, destPath = null, sha256 = null, actor = 'operator', weightHint = null } = {}) {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('url is not valid'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('only http/https downloads are allowed');
    if (sha256 && !/^[0-9a-f]{64}$/i.test(sha256)) throw new Error('sha256 must be 64 hex characters');

    const filename = destPath ? path.basename(destPath) : decodeURIComponent(parsed.pathname.split('/').pop() || 'download.bin');
    const dest = destPath || path.join(this.destDir, filename);
    const resolvedDest = path.resolve(dest);
    if (this.destDir && !destPath && !resolvedDest.startsWith(path.resolve(this.destDir))) {
      throw new Error('destination escapes the download directory');
    }
    fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });

    const duplicate = this.store.get(
      "SELECT id FROM download_jobs WHERE url = ? AND dest_path = ? AND status IN ('queued','running')", url, resolvedDest);
    if (duplicate) throw new Error(`already downloading to that destination: ${duplicate.id}`);

    const id = newId('dl');
    const now = new Date().toISOString();
    this.store.run(
      `INSERT INTO download_jobs (id, url, dest_path, status, bytes_total, bytes_done, sha256_expected, actor, created, updated)
       VALUES (?, ?, ?, 'queued', NULL, 0, ?, ?, ?, ?)`,
      id, url, resolvedDest, sha256 ? sha256.toLowerCase() : null, actor, now, now);
    this.ledger?.append('weights.download.start', { id, url: url.slice(0, 200), dest: resolvedDest }, actor);

    const controller = new AbortController();
    const promise = this.#run(id, url, resolvedDest, controller.signal).catch((e) => e); // errors recorded in-row
    this.active.set(id, { controller, promise });
    promise.finally(() => this.active.delete(id));
    return this.get(id);
  }

  async #run(id, url, dest, signal) {
    const touch = () => new Date().toISOString();
    const setStatus = (status, extra = {}) => {
      const cols = Object.entries(extra).map(([k]) => `${k} = ?`).join(', ');
      this.store.run(`UPDATE download_jobs SET status = ?, updated = ?${cols ? ', ' + cols : ''} WHERE id = ?`,
        status, touch(), ...Object.values(extra), id);
      this.bus?.emit('weights.download.progress', { id, status, ...extra });
    };

    setStatus('running');
    const tmpPath = `${dest}.part`;
    let bytesDone = 0;
    try {
      const res = await fetch(url, { signal, redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
      const total = Number(res.headers.get('content-length')) || null;
      if (total && total > MAX_DOWNLOAD_BYTES) throw new Error(`file too large: ${(total / 1e9).toFixed(1)} GB exceeds the 50 GB cap`);
      if (total) setStatus('running', { bytes_total: total });

      const hash = createHash('sha256');
      let lastPersist = Date.now();
      const meter = new Transform({
        highWaterMark: 1024 * 1024,
        transform: (chunk, _enc, cb) => {
          bytesDone += chunk.length;
          hash.update(chunk);
          if (bytesDone > MAX_DOWNLOAD_BYTES) { cb(new Error('download exceeded the 50 GB cap mid-stream')); return; }
          if (Date.now() - lastPersist > 750) {
            lastPersist = Date.now();
            try {
              this.store.run('UPDATE download_jobs SET bytes_done = ?, updated = ? WHERE id = ?', bytesDone, touch(), id);
              this.bus?.emit('weights.download.progress', { id, status: 'running', bytes_done: bytesDone });
            } catch { /* row vanished — stream will end anyway */ }
          }
          cb(null, chunk);
        },
      });

      if (!res.body) throw new Error('response had no body stream');
      const { Readable } = await import('node:stream');
      await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(tmpPath));

      const digest = hash.digest('hex');
      const row = this.store.get('SELECT sha256_expected FROM download_jobs WHERE id = ?', id);
      if (row?.sha256_expected && row.sha256_expected !== digest) {
        try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
        setStatus('failed', { error: `sha256 mismatch: expected ${row.sha256_expected.slice(0, 16)}… got ${digest.slice(0, 16)}…`, bytes_done: bytesDone, sha256_actual: digest, completed: touch() });
        this.ledger?.append('weights.download.fail', { id, reason: 'sha256-mismatch' }, 'system');
        return;
      }
      fs.renameSync(tmpPath, dest);
      setStatus('completed', { bytes_done: bytesDone, bytes_total: bytesDone, sha256_actual: digest, completed: touch() });
      this.ledger?.append('weights.download.complete', { id, bytes: bytesDone, sha256: digest }, 'system');
    } catch (e) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      const cancelled = e?.name === 'AbortError' || /aborted/i.test(e?.message || '');
      setStatus(cancelled ? 'cancelled' : 'failed', { error: cancelled ? 'cancelled by operator' : e.message, bytes_done: bytesDone, completed: touch() });
      this.ledger?.append(cancelled ? 'weights.download.cancel' : 'weights.download.fail', { id, reason: e.message?.slice(0, 200) }, 'system');
    }
  }

  cancel(id, { actor = 'operator' } = {}) {
    const entry = this.active.get(id);
    if (!entry) {
      const row = this.#row(id);
      if (!row) throw new Error(`download ${id} not found`);
      if (['completed', 'failed', 'cancelled'].includes(row.status)) throw new Error(`download already ${row.status}`);
      throw new Error('download is not active in this process');
    }
    entry.controller.abort();
    return { id, cancelling: true };
  }
}
