// Pocket Tunnel: tunneled share link & guest session manager.
import { newId, nowIso } from '../core/util.js';

export class PocketTunnel {
  constructor({ engine, store = null, baseUrl = 'http://127.0.0.1:8790' } = {}) {
    if (!engine) throw new Error('PocketTunnel requires PocketEngine');
    this.engine = engine;
    this.store = store;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.tunnels = new Map();
    if (this.store) {
      const saved = this.store.kvGet('pocket:tunnels', []);
      for (const t of saved) this.tunnels.set(t.token, t);
    }
  }

  #persist() {
    if (this.store) this.store.kvSet('pocket:tunnels', [...this.tunnels.values()]);
  }

  createLink(code, { baseUrl = this.baseUrl, ttlMs = 24 * 3600 * 1000, label = '' } = {}) {
    const app = this.engine.getApp(code);
    if (!app) throw new Error(`Pocket app ${code} not found`);
    const token = newId('tun');
    const guestToken = this.engine.mintGuestToken(code, `tunnel:${token}`, ttlMs);
    const expiresAt = ttlMs > 0 ? new Date(Date.now() + ttlMs).toISOString() : null;
    const url = `${baseUrl.replace(/\/$/, '')}/pocket/${encodeURIComponent(code)}?t=${encodeURIComponent(token)}`;
    const entry = {
      token,
      code,
      label,
      url,
      guestToken,
      qrSvg: this.engine.qrSvg(code, baseUrl),
      active: true,
      expiresAt,
      created: nowIso(),
    };
    this.tunnels.set(token, entry);
    this.#persist();
    return entry;
  }

  resolve(token) {
    const entry = this.tunnels.get(token);
    if (!entry || !entry.active) return { ok: false, reason: 'tunnel not found or revoked' };
    if (entry.expiresAt && Date.now() > Date.parse(entry.expiresAt)) {
      entry.active = false;
      this.#persist();
      return { ok: false, reason: 'tunnel expired' };
    }
    const app = this.engine.getApp(entry.code);
    if (!app) return { ok: false, reason: 'pocket app missing' };
    return { ok: true, tunnel: entry, app };
  }

  revoke(token) {
    const entry = this.tunnels.get(token);
    if (!entry) return false;
    entry.active = false;
    entry.revokedAt = nowIso();
    this.#persist();
    return true;
  }

  list(code = null) {
    return [...this.tunnels.values()].filter((t) => (!code || t.code === code) && t.active);
  }
}
