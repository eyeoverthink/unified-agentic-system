// Hosted Static Sites Publisher: local /sites/:slug/* hosting enforcing
// <= 10 active sites, <= 20 files/site, <= 2 MiB total/site, and TTL expiry.
import { newId, nowIso } from '../core/util.js';

export const MAX_SITES = 10;
export const MAX_FILES_PER_SITE = 20;
export const MAX_SITE_BYTES = 2 * 1024 * 1024; // 2 MiB

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.ico': 'image/x-icon',
};

function mimeFor(filePath) {
  const idx = filePath.lastIndexOf('.');
  const ext = idx >= 0 ? filePath.slice(idx).toLowerCase() : '';
  return MIME_MAP[ext] || 'application/octet-stream';
}

function normalizeSlug(slug) {
  const s = String(slug || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!s) throw new Error('Hosted site slug is required');
  return s;
}

function normalizeRelPath(rel) {
  let p = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!p) p = 'index.html';
  if (p.includes('..') || p.includes('\0')) throw new Error(`Invalid site file path: ${rel}`);
  return p;
}

function normalizeFiles(filesInput) {
  let entries;
  if (Array.isArray(filesInput)) {
    entries = filesInput.map((f) => [f.path || f.name, f]);
  } else if (filesInput && typeof filesInput === 'object') {
    entries = Object.entries(filesInput);
  } else {
    throw new Error('files must be an object map or array');
  }

  if (entries.length === 0) throw new Error('Hosted site must include at least 1 file');
  if (entries.length > MAX_FILES_PER_SITE) {
    throw new Error(`Hosted site exceeds max ${MAX_FILES_PER_SITE} files (got ${entries.length})`);
  }

  const normalized = {};
  let totalBytes = 0;

  for (const [rawPath, rawVal] of entries) {
    const filePath = normalizeRelPath(rawPath);
    let contentStr;
    let encoding = 'utf8';
    let contentType = mimeFor(filePath);

    if (Buffer.isBuffer(rawVal)) {
      encoding = 'base64';
      contentStr = rawVal.toString('base64');
      totalBytes += rawVal.length;
    } else if (rawVal && typeof rawVal === 'object') {
      encoding = rawVal.encoding === 'base64' ? 'base64' : 'utf8';
      contentType = rawVal.contentType || contentType;
      if (Buffer.isBuffer(rawVal.content)) {
        encoding = 'base64';
        contentStr = rawVal.content.toString('base64');
        totalBytes += rawVal.content.length;
      } else {
        contentStr = String(rawVal.content ?? rawVal.data ?? '');
        totalBytes += Buffer.byteLength(contentStr, encoding === 'base64' ? 'base64' : 'utf8');
      }
    } else {
      contentStr = String(rawVal ?? '');
      totalBytes += Buffer.byteLength(contentStr, 'utf8');
    }

    if (totalBytes > MAX_SITE_BYTES) {
      throw new Error(`Hosted site exceeds max ${MAX_SITE_BYTES} bytes (2 MiB)`);
    }

    normalized[filePath] = { content: contentStr, encoding, contentType };
  }

  return { files: normalized, totalBytes, fileCount: entries.length };
}

export class SitePublisher {
  constructor({ store, ledger = null, bus = null, baseUrl = '' } = {}) {
    if (!store) throw new Error('SitePublisher requires store');
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  purgeExpired(now = Date.now()) {
    const iso = new Date(now).toISOString();
    const res = this.store.run('DELETE FROM hosted_sites WHERE expires_at IS NOT NULL AND expires_at <= ?', iso);
    return res.changes || 0;
  }

  #hydrate(row) {
    if (!row) return null;
    const files = JSON.parse(row.files_json || '{}');
    let totalBytes = 0;
    for (const f of Object.values(files)) {
      totalBytes += Buffer.byteLength(String(f.content || ''), f.encoding === 'base64' ? 'base64' : 'utf8');
    }
    return {
      id: row.id,
      slug: row.slug,
      url: row.url,
      files,
      fileCount: Object.keys(files).length,
      totalBytes,
      expiresAt: row.expires_at,
      created: row.created,
    };
  }

  publish({ slug, files, ttlMs = null, expiresAt = null, replace = false }) {
    this.purgeExpired();
    const cleanSlug = normalizeSlug(slug);
    const existing = this.store.get('SELECT * FROM hosted_sites WHERE slug = ?', cleanSlug);

    if (existing && !replace) {
      throw new Error(`Hosted site "${cleanSlug}" already exists; use replace_site to overwrite`);
    }
    if (!existing) {
      const count = this.store.get('SELECT COUNT(*) AS n FROM hosted_sites')?.n || 0;
      if (count >= MAX_SITES) {
        throw new Error(`Hosted site limit reached (max ${MAX_SITES} active sites)`);
      }
    }

    const { files: normFiles, totalBytes, fileCount } = normalizeFiles(files);
    const expIso = expiresAt || (ttlMs && Number(ttlMs) > 0 ? new Date(Date.now() + Number(ttlMs)).toISOString() : null);
    const url = `${this.baseUrl}/sites/${cleanSlug}/`;
    const created = existing?.created || nowIso();
    const id = existing?.id || newId('site');

    this.store.run(
      `INSERT INTO hosted_sites (id, slug, files_json, url, expires_at, created)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(slug) DO UPDATE SET files_json = excluded.files_json, url = excluded.url, expires_at = excluded.expires_at`,
      id, cleanSlug, normFiles, url, expIso, created,
    );

    const site = this.get(cleanSlug);
    this.ledger?.append(existing ? 'site.replace' : 'site.publish', { slug: cleanSlug, fileCount, totalBytes }, 'sites');
    this.bus?.publish('site.published', { slug: cleanSlug, url, fileCount, totalBytes });
    return site;
  }

  replace({ slug, files, ttlMs = null, expiresAt = null }) {
    const cleanSlug = normalizeSlug(slug);
    const existing = this.store.get('SELECT id FROM hosted_sites WHERE slug = ?', cleanSlug);
    if (!existing) throw new Error(`Hosted site "${cleanSlug}" not found`);
    return this.publish({ slug: cleanSlug, files, ttlMs, expiresAt, replace: true });
  }

  get(slug) {
    this.purgeExpired();
    const cleanSlug = normalizeSlug(slug);
    return this.#hydrate(this.store.get('SELECT * FROM hosted_sites WHERE slug = ?', cleanSlug));
  }

  list({ includeExpired = false } = {}) {
    if (!includeExpired) this.purgeExpired();
    return this.store.all('SELECT * FROM hosted_sites ORDER BY created DESC').map((r) => this.#hydrate(r));
  }

  delete(slug) {
    const cleanSlug = normalizeSlug(slug);
    const res = this.store.run('DELETE FROM hosted_sites WHERE slug = ?', cleanSlug);
    if (res.changes > 0) {
      this.ledger?.append('site.delete', { slug: cleanSlug }, 'sites');
      this.bus?.publish('site.deleted', { slug: cleanSlug });
    }
    return { ok: res.changes > 0, slug: cleanSlug, deleted: res.changes > 0 };
  }

  resolveFile(slug, relPath = 'index.html') {
    const site = this.get(slug);
    if (!site) return { ok: false, status: 404, error: 'Site not found or expired' };
    const cleanPath = normalizeRelPath(relPath);
    const file = site.files[cleanPath] || (cleanPath.endsWith('/') ? site.files[`${cleanPath}index.html`] : null);
    if (!file) return { ok: false, status: 404, error: `File ${cleanPath} not found` };
    const body = Buffer.from(String(file.content || ''), file.encoding === 'base64' ? 'base64' : 'utf8');
    return { ok: true, status: 200, contentType: file.contentType || mimeFor(cleanPath), body };
  }
}
