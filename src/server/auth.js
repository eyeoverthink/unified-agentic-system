// HTTP & WebSocket Authentication, kl1.* One-Time Sign-In Links, HttpOnly Session Cookies,
// CSRF Origin Validation, and External Agent Connections (`agent_connections` + `agent_connection_calls`).
import crypto from 'node:crypto';
import { newId, nowIso, sha256, timingSafeEqualStr } from '../core/util.js';

export const SESSION_COOKIE_NAME = 'uas_session';
export const DEFAULT_SIGNIN_TTL_MS = 15 * 60 * 1000;
export const SESSION_MAX_AGE_SEC = 365 * 24 * 3600;

export function parseCookies(req) {
  const raw = req?.headers?.cookie || '';
  const out = {};
  for (const part of String(raw).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function extractBearer(req) {
  const h = req?.headers?.authorization || '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  return '';
}

export function extractWsProtocolToken(req) {
  const proto = String(req?.headers?.['sec-websocket-protocol'] || '');
  for (const p of proto.split(',')) {
    const s = p.trim();
    if (s.startsWith('openbot-token.')) return s.slice('openbot-token.'.length);
  }
  return '';
}

export function isLoopbackAddress(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

export class AuthManager {
  constructor({ store, apiToken, ledger = null, bus = null, allowedOrigins = [] } = {}) {
    this.store = store;
    this.apiToken = String(apiToken || '');
    this.tokenBuf = Buffer.from(this.apiToken, 'utf8');
    this.ledger = ledger;
    this.bus = bus;
    this.allowedOrigins = new Set(allowedOrigins || []);
    this.signinLinks = new Map(); // token -> { token, createdAt, expiresAt, used, label }
    this.sessions = new Map(); // sessionId -> { id, createdAt, expiresAt, via }
    this.deviceRequests = new Map(); // id -> { id, label, code, status, sessionId, createdAt }
  }

  verifyApiToken(candidate) {
    if (!candidate || !this.tokenBuf.length) return false;
    const buf = Buffer.from(String(candidate), 'utf8');
    return buf.length === this.tokenBuf.length && crypto.timingSafeEqual(buf, this.tokenBuf);
  }

  /** Create a 15-minute one-time kl1.* sign-in token/link. */
  createSigninLink({ baseUrl = 'http://127.0.0.1:8790', ttlMs = DEFAULT_SIGNIN_TTL_MS, label = 'operator' } = {}) {
    const token = `kl1.${crypto.randomBytes(24).toString('base64url')}`;
    const now = Date.now();
    const rec = {
      token,
      label: String(label || 'operator'),
      createdAt: nowIso(),
      expiresAt: now + Math.max(1000, Number(ttlMs) || DEFAULT_SIGNIN_TTL_MS),
      used: false,
    };
    this.signinLinks.set(token, rec);
    this.ledger?.append('auth.signin_link_created', { label: rec.label }, 'auth');
    const url = `${baseUrl.replace(/\/$/, '')}/#kwnt_token=${encodeURIComponent(token)}`;
    return { token, url, expiresAt: new Date(rec.expiresAt).toISOString() };
  }

  /** Redeem a one-time kl1.* token for an HttpOnly session cookie. */
  redeemSigninToken(token) {
    const rec = this.signinLinks.get(String(token || '').trim());
    if (!rec) return { ok: false, reason: 'invalid signin token' };
    if (rec.used) return { ok: false, reason: 'signin token already used' };
    if (Date.now() > rec.expiresAt) {
      this.signinLinks.delete(rec.token);
      return { ok: false, reason: 'signin token expired' };
    }
    rec.used = true;
    const sessionId = `sess_${crypto.randomBytes(24).toString('base64url')}`;
    const sess = {
      id: sessionId,
      via: 'kl1',
      label: rec.label,
      createdAt: nowIso(),
      expiresAt: Date.now() + SESSION_MAX_AGE_SEC * 1000,
    };
    this.sessions.set(sessionId, sess);
    const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(sessionId)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SEC}`;
    this.ledger?.append('auth.signin_redeemed', { sessionId: sessionId.slice(0, 12), label: rec.label }, 'auth');
    return { ok: true, sessionId, cookie, expiresAt: new Date(sess.expiresAt).toISOString() };
  }

  verifySessionCookie(req) {
    const cookies = parseCookies(req);
    const sid = cookies[SESSION_COOKIE_NAME];
    if (!sid) return null;
    const sess = this.sessions.get(sid);
    if (!sess) return null;
    if (Date.now() > sess.expiresAt) {
      this.sessions.delete(sid);
      return null;
    }
    return sess;
  }

  listSessions() {
    const now = Date.now();
    const out = [];
    for (const [id, s] of this.sessions.entries()) {
      if (now > s.expiresAt) this.sessions.delete(id);
      else out.push({ id: `${id.slice(0, 12)}...`, fullId: id, via: s.via, label: s.label, createdAt: s.createdAt });
    }
    return out;
  }

  revokeSession(id) {
    return this.sessions.delete(id);
  }

  createDeviceRequest({ label = 'browser' } = {}) {
    const id = newId('sreq');
    const code = crypto.randomBytes(3).toString('hex').toUpperCase();
    const rec = { id, label, code, status: 'pending', sessionId: null, createdAt: nowIso() };
    this.deviceRequests.set(id, rec);
    this.bus?.publish('auth.device_request', { id, label, code });
    return rec;
  }

  listSigninRequests() {
    return [...this.deviceRequests.values()];
  }

  decideSigninRequest(id, approve) {
    const rec = this.deviceRequests.get(id);
    if (!rec) return null;
    if (approve) {
      rec.status = 'approved';
      const sessionId = `sess_${crypto.randomBytes(24).toString('base64url')}`;
      this.sessions.set(sessionId, {
        id: sessionId,
        via: 'device_approval',
        label: rec.label,
        createdAt: nowIso(),
        expiresAt: Date.now() + SESSION_MAX_AGE_SEC * 1000,
      });
      rec.sessionId = sessionId;
    } else {
      rec.status = 'denied';
    }
    return rec;
  }

  /** Authenticate HTTP or WS request using Bearer token, query token, ws subprotocol token, or HttpOnly cookie. */
  authenticateRequest(req, url = null) {
    const bearer = extractBearer(req);
    if (bearer && this.verifyApiToken(bearer)) {
      return { ok: true, method: 'bearer' };
    }
    const wsTok = extractWsProtocolToken(req);
    if (wsTok && this.verifyApiToken(wsTok)) {
      return { ok: true, method: 'ws-protocol', protocol: `openbot-token.${wsTok}` };
    }
    const qTok = url?.searchParams?.get('token');
    if (qTok && this.verifyApiToken(qTok)) {
      return { ok: true, method: 'query' };
    }
    const sess = this.verifySessionCookie(req);
    if (sess) {
      return { ok: true, method: 'cookie', sessionId: sess.id };
    }
    return { ok: false };
  }

  /** CSRF Origin check for state-changing requests. */
  checkCsrfOrigin(req) {
    const m = String(req?.method || 'GET').toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) return { ok: true };
    const origin = req.headers?.origin;
    if (!origin) return { ok: true }; // Non-browser / curl / CLI clients send no Origin
    try {
      const o = new URL(origin);
      const host = req.headers?.host || '';
      if (o.host === host) return { ok: true };
      if (['127.0.0.1', 'localhost', '[::1]'].includes(o.hostname)) return { ok: true };
      if (this.allowedOrigins.has(origin)) return { ok: true };
      return { ok: false, reason: `CSRF origin rejected: ${origin}` };
    } catch {
      return { ok: false, reason: 'Invalid Origin header' };
    }
  }

  // ---------- External Agent Connections (`agent_connections` & `agent_connection_calls`) ----------
  createAgentConnection({ name, spaces = ['default'], bots = ['*'] } = {}) {
    const id = newId('aconn');
    const token = `uac_${crypto.randomBytes(24).toString('base64url')}`;
    const tokenSha = sha256(token);
    const created = nowIso();
    this.store.run(
      `INSERT INTO agent_connections (id, name, token_sha256, spaces_json, bots_json, calls_ok, calls_refused, created)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?)`,
      id,
      String(name || id),
      tokenSha,
      JSON.stringify(spaces),
      JSON.stringify(bots),
      created,
    );
    this.ledger?.append('auth.agent_connection_created', { id, name, spaces, bots }, 'auth');
    return { id, name: String(name || id), token, tokenSha256: tokenSha, spaces, bots, created };
  }

  listAgentConnections() {
    return this.store.all('SELECT id, name, token_sha256, spaces_json, bots_json, calls_ok, calls_refused, created FROM agent_connections ORDER BY created DESC')
      .map((r) => ({
        id: r.id,
        name: r.name,
        tokenSha256: r.token_sha256,
        spaces: JSON.parse(r.spaces_json || '[]'),
        bots: JSON.parse(r.bots_json || '[]'),
        callsOk: r.calls_ok,
        callsRefused: r.calls_refused,
        created: r.created,
      }));
  }

  deleteAgentConnection(id) {
    const res = this.store.run('DELETE FROM agent_connections WHERE id = ?', id);
    return res.changes > 0;
  }

  authenticateAgentConnection(token, { spaceId = 'default', botId = null, method = 'connect' } = {}) {
    if (!token) return { ok: false, reason: 'missing connection token' };
    const tokenSha = sha256(String(token));
    const row = this.store.get('SELECT * FROM agent_connections WHERE token_sha256 = ?', tokenSha);
    if (!row) return { ok: false, reason: 'unknown connection token' };
    const spaces = JSON.parse(row.spaces_json || '[]');
    const bots = JSON.parse(row.bots_json || '[]');
    const spaceOk = spaces.includes('*') || !spaceId || spaces.includes(spaceId);
    const botOk = bots.includes('*') || !botId || bots.includes(botId);
    const ok = spaceOk && botOk;
    const status = ok ? 'ok' : 'refused';
    const detail = ok ? `space=${spaceId} bot=${botId || '*'}` : `denied space=${spaceId} bot=${botId || '*'}`;
    this.store.run(
      `UPDATE agent_connections SET ${ok ? 'calls_ok = calls_ok + 1' : 'calls_refused = calls_refused + 1'} WHERE id = ?`,
      row.id,
    );
    this.store.run(
      'INSERT INTO agent_connection_calls (id, connection_id, method, status, detail, ts) VALUES (?, ?, ?, ?, ?, ?)',
      newId('acc'), row.id, method, status, detail, nowIso(),
    );
    return ok
      ? { ok: true, connectionId: row.id, name: row.name, spaces, bots }
      : { ok: false, connectionId: row.id, reason: detail };
  }

  listAgentConnectionCalls(connectionId = null, limit = 100) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return connectionId
      ? this.store.all(`SELECT * FROM agent_connection_calls WHERE connection_id = ? ORDER BY ts DESC LIMIT ${lim}`, connectionId)
      : this.store.all(`SELECT * FROM agent_connection_calls ORDER BY ts DESC LIMIT ${lim}`);
  }
}

export function applySecurityHeaders(res) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('x-frame-options', 'SAMEORIGIN');
}
