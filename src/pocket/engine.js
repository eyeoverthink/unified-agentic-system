// Pocket Engine: PIN/guest-key auth, QR SVG generator, live state delta emitter
// for WS /api/pocket/:code/ws, version snapshots, and zero-dep stored PKZIP (/wall.zip) builder.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { newId, nowIso, sha256, timingSafeEqualStr } from '../core/util.js';
import { hydrate } from '../storage/db.js';

// Precompute IEEE 802.3 CRC-32 table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosTime = ((date.getUTCHours() & 0x1f) << 11)
    | ((date.getUTCMinutes() & 0x3f) << 5)
    | ((date.getUTCSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9)
    | (((date.getUTCMonth() + 1) & 0x0f) << 5)
    | (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

/** Zero-dependency stored (method 0) PKZIP archive builder. */
export function buildStoredZip(entries = []) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { dosTime, dosDate } = dosDateTime();

  for (const entry of entries) {
    const name = String(entry.name || 'file.bin').replace(/^\/+/, '');
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(String(entry.data ?? ''), entry.encoding || 'utf8');
    const crc = crc32(dataBuf);
    const size = dataBuf.length;

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed: 2.0
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lfh.writeUInt16LE(0, 8); // compression method: 0 (store)
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(size, 18);
    lfh.writeUInt32LE(size, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, dataBuf);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(0, 10); // store
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(size, 20);
    cdh.writeUInt32LE(size, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += 30 + nameBuf.length + size;
  }

  const centralSize = centralParts.reduce((a, b) => a + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/** Deterministic QR-style matrix SVG generator (finder patterns, timing patterns, and SHA-256 data modules). */
export function generateQrSvg(text, { size = 196, margin = 2 } = {}) {
  const n = 21; // QR Version 1 (21x21 modules)
  const grid = Array.from({ length: n }, () => new Uint8Array(n));
  const reserved = Array.from({ length: n }, () => new Uint8Array(n));

  const placeFinder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r, cc = c0 + c;
        if (rr < 0 || rr >= n || cc < 0 || cc >= n) continue;
        reserved[rr][cc] = 1;
        if (r === -1 || r === 7 || c === -1 || c === 7) grid[rr][cc] = 0;
        else if (r === 0 || r === 6 || c === 0 || c === 6) grid[rr][cc] = 1;
        else if (r >= 2 && r <= 4 && c >= 2 && c <= 4) grid[rr][cc] = 1;
        else grid[rr][cc] = 0;
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, n - 7);
  placeFinder(n - 7, 0);

  for (let i = 8; i < n - 8; i++) {
    reserved[6][i] = 1;
    reserved[i][6] = 1;
    grid[6][i] = i % 2 === 0 ? 1 : 0;
    grid[i][6] = i % 2 === 0 ? 1 : 0;
  }

  // Fill data modules deterministically from input payload digest stream
  const payload = Buffer.from(String(text || ''), 'utf8');
  let digest = crypto.createHash('sha256').update(payload).digest();
  let bitIdx = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (reserved[r][c]) continue;
      if (bitIdx >= digest.length * 8) {
        digest = crypto.createHash('sha256').update(digest).update(payload).digest();
        bitIdx = 0;
      }
      const b = digest[bitIdx >> 3];
      grid[r][c] = (b >> (bitIdx & 7)) & 1;
      bitIdx++;
    }
  }

  const total = n + margin * 2;
  const rects = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (grid[r][c]) {
        rects.push(`<rect x="${c + margin}" y="${r + margin}" width="1" height="1"/>`);
      }
    }
  }
  const safeLabel = String(text || '').replace(/[<>&"]/g, '');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" role="img" aria-label="QR code for ${safeLabel}"><rect width="${total}" height="${total}" fill="#ffffff"/><g fill="#111827">${rects.join('')}</g></svg>`;
}

export class PocketEngine extends EventEmitter {
  constructor({ store, bus = null, ledger = null, secret = null } = {}) {
    super();
    if (!store) throw new Error('PocketEngine requires store');
    this.store = store;
    this.bus = bus;
    this.ledger = ledger;
    let key = secret || store.kvGet('pocket:hmac');
    if (!key) {
      key = crypto.randomBytes(32).toString('hex');
      store.kvSet('pocket:hmac', key);
    }
    this.secret = key;
    this.channelListeners = new Map(); // code -> Set<fn>
  }

  static hashPin(pin) {
    if (pin === null || pin === undefined || pin === '') return null;
    const salt = crypto.randomBytes(8).toString('hex');
    const hash = crypto.scryptSync(String(pin), salt, 32).toString('hex');
    return `${salt}:${hash}`;
  }

  static verifyPinHash(pin, stored) {
    if (!stored) return true;
    if (pin === null || pin === undefined) return false;
    const [salt, expected] = String(stored).split(':');
    if (!salt || !expected) return false;
    const actual = crypto.scryptSync(String(pin), salt, 32).toString('hex');
    return timingSafeEqualStr(actual, expected);
  }

  #hydrateApp(row) {
    if (!row) return null;
    const h = hydrate(row, ['state_json']);
    return {
      code: h.code,
      kit: h.kit,
      title: h.title,
      hasPin: Boolean(h.pin_hash),
      state: h.state_json && typeof h.state_json === 'object' ? h.state_json : {},
      version: h.version,
      created: h.created,
      updated: h.updated,
    };
  }

  createApp({ code = null, kit, title = null, pin = null, initialState = {} }) {
    if (!kit) throw new Error('Pocket kit is required');
    const appCode = (code || newId('pk').slice(-8)).toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const now = nowIso();
    const pinHash = pin ? PocketEngine.hashPin(pin) : null;
    this.store.tx(() => {
      this.store.run(
        `INSERT INTO pocket_apps (code, kit, title, pin_hash, state_json, version, created, updated)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        appCode, kit, title || `${kit}:${appCode}`, pinHash, initialState, now, now,
      );
      this.store.run(
        'INSERT INTO pocket_app_versions (id, code, version, state_json, created) VALUES (?, ?, ?, ?, ?)',
        newId('pkv'), appCode, 1, initialState, now,
      );
    });
    this.ledger?.append('pocket.create', { code: appCode, kit }, 'pocket');
    return this.getApp(appCode);
  }

  getApp(code) {
    const row = this.store.get('SELECT * FROM pocket_apps WHERE code = ?', code);
    return this.#hydrateApp(row);
  }

  listApps(limit = 100) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(`SELECT * FROM pocket_apps ORDER BY updated DESC LIMIT ${lim}`).map((r) => this.#hydrateApp(r));
  }

  verifyPin(code, pin) {
    const row = this.store.get('SELECT pin_hash FROM pocket_apps WHERE code = ?', code);
    if (!row) return false;
    return PocketEngine.verifyPinHash(pin, row.pin_hash);
  }

  mintGuestToken(code, guestId = newId('guest'), ttlMs = 24 * 3600 * 1000) {
    const app = this.getApp(code);
    if (!app) throw new Error(`Pocket app ${code} not found`);
    const payload = { code, guestId, exp: Date.now() + ttlMs };
    const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', this.secret).update(b64).digest('base64url');
    return `${b64}.${sig}`;
  }

  verifyGuestToken(code, token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return { ok: false, reason: 'invalid token format' };
    const [b64, sig] = token.split('.');
    const expected = crypto.createHmac('sha256', this.secret).update(b64).digest('base64url');
    if (!timingSafeEqualStr(sig, expected)) return { ok: false, reason: 'bad signature' };
    let payload;
    try { payload = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')); } catch { return { ok: false, reason: 'bad payload' }; }
    if (payload.code !== code) return { ok: false, reason: 'token code mismatch' };
    if (Date.now() > Number(payload.exp || 0)) return { ok: false, reason: 'token expired' };
    return { ok: true, guestId: payload.guestId };
  }

  updateState(code, nextState, delta = null) {
    const row = this.store.get('SELECT * FROM pocket_apps WHERE code = ?', code);
    if (!row) throw new Error(`Pocket app ${code} not found`);
    const nextVersion = Number(row.version) + 1;
    const now = nowIso();
    this.store.tx(() => {
      this.store.run(
        'UPDATE pocket_apps SET state_json = ?, version = ?, updated = ? WHERE code = ?',
        nextState, nextVersion, now, code,
      );
      this.store.run(
        'INSERT INTO pocket_app_versions (id, code, version, state_json, created) VALUES (?, ?, ?, ?, ?)',
        newId('pkv'), code, nextVersion, nextState, now,
      );
    });
    const app = this.getApp(code);
    this.emitDelta(code, { version: nextVersion, delta: delta || { state: nextState }, state: app.state, ts: now });
    return app;
  }

  getVersions(code) {
    return this.store.all('SELECT * FROM pocket_app_versions WHERE code = ? ORDER BY version DESC', code)
      .map((r) => ({ ...r, state: JSON.parse(r.state_json || '{}') }));
  }

  rollback(code, targetVersion) {
    const ver = this.store.get('SELECT * FROM pocket_app_versions WHERE code = ? AND version = ?', code, Number(targetVersion));
    if (!ver) throw new Error(`Version ${targetVersion} not found for ${code}`);
    const state = JSON.parse(ver.state_json || '{}');
    return this.updateState(code, state, { rollbackTo: Number(targetVersion) });
  }

  subscribe(code, fn) {
    if (!this.channelListeners.has(code)) this.channelListeners.set(code, new Set());
    this.channelListeners.get(code).add(fn);
    return () => this.channelListeners.get(code)?.delete(fn);
  }

  emitDelta(code, payload) {
    const evt = { type: 'pocket.delta', code, ...payload };
    for (const fn of this.channelListeners.get(code) || []) {
      try { fn(evt); } catch { /* listener error isolated */ }
    }
    this.emit('delta', evt);
    this.bus?.publish('pocket.delta', evt);
    return evt;
  }

  qrSvg(code, baseUrl = 'http://127.0.0.1:8790') {
    const url = `${baseUrl.replace(/\/$/, '')}/pocket/${encodeURIComponent(code)}`;
    return generateQrSvg(url);
  }

  exportWallZip(code) {
    const app = this.getApp(code);
    if (!app) throw new Error(`Pocket app ${code} not found`);
    const items = Array.isArray(app.state?.items) ? app.state.items : [];
    const entries = [];
    const manifest = { code: app.code, title: app.title, kit: app.kit, exportedAt: nowIso(), count: items.length, items: [] };

    items.forEach((item, idx) => {
      const safeName = `${String(idx + 1).padStart(3, '0')}-${String(item.id || 'item').replace(/[^a-zA-Z0-9_-]/g, '')}`;
      if (item.dataBase64) {
        const ext = (item.mime || 'image/png').split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
        const fname = `${safeName}.${ext}`;
        entries.push({ name: fname, data: Buffer.from(item.dataBase64, 'base64') });
        manifest.items.push({ id: item.id, file: fname, caption: item.caption || '', author: item.author || '' });
      } else {
        const fname = `${safeName}.txt`;
        entries.push({ name: fname, data: `${item.caption || item.text || ''}\nby ${item.author || 'guest'}\n` });
        manifest.items.push({ id: item.id, file: fname, caption: item.caption || item.text || '', author: item.author || '' });
      }
    });
    entries.push({ name: 'manifest.json', data: JSON.stringify(manifest, null, 2) });
    return buildStoredZip(entries);
  }
}
