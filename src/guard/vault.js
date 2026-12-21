// Local AES-256-GCM encrypted Vault supporting obk1 (random 32-byte keyfile 0600)
// and kwant.sealed/1 (scrypt/PBKDF2 passphrase-derived 32-byte key).
// Includes origin-verified credential injection (submit_secret) and pluggable password manager
// connectors (1password, bitwarden, proton-pass) with loopback/mock drivers.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso } from '../core/util.js';

export const VAULT_KINDS = Object.freeze(['login', 'card', 'totp', 'api_key', 'contact', 'secret']);

/** Encrypt plaintext with a 32-byte key using AES-256-GCM (obk1 envelope). */
export function sealObk1(plaintext, keyBuf) {
  const key = Buffer.isBuffer(keyBuf) ? keyBuf : Buffer.from(keyBuf, 'hex');
  if (key.length !== 32) throw new Error('obk1 requires a 32-byte AES-256 key');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 'obk1',
    ciphertext: enc.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
  };
}

export function openObk1(envelope, keyBuf) {
  if (!envelope || envelope.version !== 'obk1') throw new Error('Invalid obk1 envelope');
  const key = Buffer.isBuffer(keyBuf) ? keyBuf : Buffer.from(keyBuf, 'hex');
  if (key.length !== 32) throw new Error('obk1 requires a 32-byte AES-256 key');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const dec = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
  return dec.toString('utf8');
}

function deriveKey(passphrase, kdfAlgo, saltBuf, params) {
  const pass = String(passphrase ?? '');
  if (!pass) throw new Error('Passphrase is required for kwant.sealed/1');
  if (kdfAlgo === 'pbkdf2') {
    const iterations = params?.iterations || 100000;
    const digest = params?.digest || 'sha256';
    return crypto.pbkdf2Sync(pass, saltBuf, iterations, 32, digest);
  }
  const N = params?.N || 16384;
  const r = params?.r || 8;
  const p = params?.p || 1;
  return crypto.scryptSync(pass, saltBuf, 32, { N, r, p });
}

/** Encrypt plaintext with a passphrase using AES-256-GCM (kwant.sealed/1 envelope). */
export function sealKwant(plaintext, passphrase, { kdf = 'scrypt', params = null } = {}) {
  const kdfAlgo = kdf === 'pbkdf2' ? 'pbkdf2' : 'scrypt';
  const kdfParams = params || (kdfAlgo === 'pbkdf2' ? { iterations: 100000, digest: 'sha256' } : { N: 16384, r: 8, p: 1 });
  const salt = crypto.randomBytes(16);
  const key = deriveKey(passphrase, kdfAlgo, salt, kdfParams);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 'kwant.sealed/1',
    kdf_algo: kdfAlgo,
    kdf_salt: salt.toString('base64'),
    kdf_params: kdfParams,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: enc.toString('base64'),
  };
}

export function openKwant(envelope, passphrase) {
  if (!envelope || envelope.version !== 'kwant.sealed/1') throw new Error('Invalid kwant.sealed/1 envelope');
  const salt = Buffer.from(envelope.kdf_salt, 'base64');
  const params = typeof envelope.kdf_params === 'string' ? JSON.parse(envelope.kdf_params) : envelope.kdf_params;
  const key = deriveKey(passphrase, envelope.kdf_algo || 'scrypt', salt, params);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const dec = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
  return dec.toString('utf8');
}

/**
 * Safely verify whether an entry's origin matches a target page URL before injecting credentials.
 * Prevents cross-origin / lookalike domain credential exfiltration.
 */
export function websiteMatchesOrigin(entryOrigin, targetUrl) {
  const rawEntry = String(entryOrigin || '').trim();
  const rawTarget = String(targetUrl || '').trim();
  if (!rawEntry || !rawTarget) return false;
  let target;
  try { target = new URL(rawTarget); } catch { return false; }
  if (!['http:', 'https:'].includes(target.protocol)) return false;

  if (/^[a-z]+:\/\//i.test(rawEntry)) {
    let entry;
    try { entry = new URL(rawEntry); } catch { return false; }
    if (!['http:', 'https:'].includes(entry.protocol)) return false;
    if (entry.protocol !== target.protocol) return false;
    const ep = entry.port || (entry.protocol === 'https:' ? '443' : '80');
    const tp = target.port || (target.protocol === 'https:' ? '443' : '80');
    if (ep !== tp) return false;
    const eh = entry.hostname.toLowerCase();
    const th = target.hostname.toLowerCase();
    return th === eh || th.endsWith('.' + eh);
  }

  // Bare hostname entry (e.g. "example.com")
  const eh = rawEntry.toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!eh || eh.includes('/') || eh.includes(':')) return false;
  const th = target.hostname.toLowerCase();
  return th === eh || th.endsWith('.' + eh);
}

/** Built-in loopback / mock drivers for 1password, bitwarden, and proton-pass. */
function makeConnectorDriver(source) {
  return {
    name: source,
    async fetchEntries({ entries = null, baseUrl = null, token = null } = {}) {
      if (Array.isArray(entries)) return entries;
      if (baseUrl) {
        const res = await fetch(`${baseUrl.replace(/\/$/, '')}/items`, {
          headers: token ? { authorization: `Bearer ${token}` } : {},
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) throw new Error(`${source} connector returned HTTP ${res.status}`);
        const data = await res.json();
        return Array.isArray(data) ? data : (data.items || []);
      }
      return [];
    },
  };
}

export class Vault {
  constructor({ store, home = null, keyFile = null, ledger = null, bus = null } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    const dir = home || path.join(process.cwd(), 'data');
    this.keyFile = keyFile || path.join(dir, 'vault.key');
    this.drivers = new Map([
      ['1password', makeConnectorDriver('1password')],
      ['bitwarden', makeConnectorDriver('bitwarden')],
      ['proton-pass', makeConnectorDriver('proton-pass')],
    ]);
  }

  #ensureKey32() {
    fs.mkdirSync(path.dirname(this.keyFile), { recursive: true });
    if (!fs.existsSync(this.keyFile)) {
      fs.writeFileSync(this.keyFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    }
    const hex = fs.readFileSync(this.keyFile, 'utf8').trim();
    return Buffer.from(hex, 'hex');
  }

  registerConnector(name, driver) {
    this.drivers.set(name, driver);
  }

  set({
    id = null,
    source = 'local',
    kind = 'login',
    label,
    origin = null,
    username = null,
    secret,
    meta = {},
    mode = 'obk1',
    passphrase = null,
    kdf = 'scrypt',
  }) {
    if (!VAULT_KINDS.includes(kind)) throw new Error(`Unknown vault kind: ${kind}`);
    const entryId = id || newId('vlt');
    const payload = typeof secret === 'string' ? secret : JSON.stringify(secret);
    let env;
    if (mode === 'kwant.sealed/1' || passphrase) {
      env = sealKwant(payload, passphrase, { kdf });
    } else {
      env = sealObk1(payload, this.#ensureKey32());
    }
    const updated = nowIso();
    this.store.run(
      `INSERT INTO vault_secrets (id, source, kind, label, origin, username, ciphertext, iv, tag, kdf_algo, kdf_salt, kdf_params_json, meta_json, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET source=excluded.source, kind=excluded.kind, label=excluded.label,
         origin=excluded.origin, username=excluded.username, ciphertext=excluded.ciphertext,
         iv=excluded.iv, tag=excluded.tag, kdf_algo=excluded.kdf_algo, kdf_salt=excluded.kdf_salt,
         kdf_params_json=excluded.kdf_params_json, meta_json=excluded.meta_json, updated=excluded.updated`,
      entryId, source, kind, String(label || entryId), origin, username,
      env.ciphertext, env.iv, env.tag,
      env.kdf_algo || 'obk1', env.kdf_salt || null,
      env.kdf_params ? JSON.stringify(env.kdf_params) : null,
      JSON.stringify(meta || {}), updated,
    );
    this.ledger?.append('vault.set', { id: entryId, source, kind, mode: env.version, origin }, 'vault');
    return { id: entryId, source, kind, label: String(label || entryId), origin, username, version: env.version, updated };
  }

  get(id, { passphrase = null } = {}) {
    const row = this.store.get('SELECT * FROM vault_secrets WHERE id = ?', id);
    if (!row) return null;
    let plaintext;
    if (row.kdf_algo === 'obk1' || !row.kdf_salt) {
      plaintext = openObk1({ version: 'obk1', ciphertext: row.ciphertext, iv: row.iv, tag: row.tag }, this.#ensureKey32());
    } else {
      plaintext = openKwant({
        version: 'kwant.sealed/1',
        kdf_algo: row.kdf_algo,
        kdf_salt: row.kdf_salt,
        kdf_params: row.kdf_params_json ? JSON.parse(row.kdf_params_json) : {},
        iv: row.iv,
        tag: row.tag,
        ciphertext: row.ciphertext,
      }, passphrase);
    }
    let parsed = plaintext;
    try { parsed = JSON.parse(plaintext); } catch { /* plain string secret */ }
    return {
      id: row.id,
      source: row.source,
      kind: row.kind,
      label: row.label,
      origin: row.origin,
      username: row.username,
      secret: parsed,
      meta: JSON.parse(row.meta_json || '{}'),
      updated: row.updated,
    };
  }

  /** Lists non-secret metadata ONLY. Never exposes ciphertext or plaintext secrets. */
  list({ source = null, kind = null } = {}) {
    const rows = this.store.all(
      'SELECT id, source, kind, label, origin, username, kdf_algo, meta_json, updated FROM vault_secrets WHERE (? IS NULL OR source = ?) AND (? IS NULL OR kind = ?) ORDER BY updated DESC',
      source, source, kind, kind,
    );
    return rows.map((r) => ({ ...r, meta: JSON.parse(r.meta_json || '{}') }));
  }

  delete(id) {
    const res = this.store.run('DELETE FROM vault_secrets WHERE id = ?', id);
    return res.changes > 0;
  }

  /**
   * Safe credential injection (`submit_secret`):
   * Decrypted secret is returned ONLY if `websiteMatchesOrigin(entry.origin, targetUrl)` succeeds.
   */
  submitSecretPayload(idOrOrigin, targetUrl, { passphrase = null } = {}) {
    let row = this.store.get('SELECT id, origin FROM vault_secrets WHERE id = ?', idOrOrigin);
    if (!row) {
      const candidates = this.store.all('SELECT id, origin FROM vault_secrets WHERE origin IS NOT NULL');
      row = candidates.find((c) => websiteMatchesOrigin(c.origin, targetUrl) && (!idOrOrigin || c.origin === idOrOrigin || c.id === idOrOrigin));
    }
    if (!row) return { ok: false, reason: 'credential not found' };
    if (!websiteMatchesOrigin(row.origin, targetUrl)) {
      this.ledger?.append('vault.origin_denied', { id: row.id, origin: row.origin, targetUrl }, 'vault');
      return { ok: false, reason: `origin mismatch: entry ${row.origin} does not match ${targetUrl}` };
    }
    const entry = this.get(row.id, { passphrase });
    this.ledger?.append('vault.submit_secret', { id: entry.id, origin: entry.origin }, 'vault');
    return { ok: true, id: entry.id, origin: entry.origin, username: entry.username, secret: entry.secret };
  }

  async syncConnector(source, opts = {}) {
    const driver = this.drivers.get(source);
    if (!driver) throw new Error(`Unknown vault connector: ${source}`);
    const items = await driver.fetchEntries(opts);
    const imported = [];
    for (const item of items) {
      const saved = this.set({
        id: item.id || `${source}_${newId()}`,
        source,
        kind: item.kind || 'login',
        label: item.label || item.name || item.origin || 'imported',
        origin: item.origin || item.url || null,
        username: item.username || null,
        secret: item.secret ?? item.password ?? '',
        meta: item.meta || {},
        mode: opts.passphrase ? 'kwant.sealed/1' : 'obk1',
        passphrase: opts.passphrase || null,
      });
      imported.push(saved);
    }
    return { source, count: imported.length, items: imported };
  }
}
