// Companion pairing: one-time short-lived invites redeemable for scoped companion tokens.
// Tokens are stored as sha256 hashes — never plaintext at rest. Companion tokens are NOT
// operator tokens: they only work on the companion surface, and operator tokens are rejected there.
import crypto from 'node:crypto';

const INVITE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CODE_CHARSET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // unambiguous: no I/L/O/0/1

function sha256(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function makeCode(len = 6) {
  const bytes = crypto.randomBytes(len);
  return [...bytes].map((b) => CODE_CHARSET[b % CODE_CHARSET.length]).join('');
}

export class CompanionPairing {
  constructor({ store, ledger }) {
    this.store = store;
    this.ledger = ledger;
  }

  // operator opens a pairing window: one-time code, 5-minute expiry
  invite({ actor = 'operator' } = {}) {
    this.expireInvites();
    const code = makeCode();
    const now = new Date();
    this.store.run(
      'INSERT INTO companion_invites (code, created, expires, used, actor) VALUES (?, ?, ?, NULL, ?)',
      code, now.toISOString(), new Date(now.getTime() + INVITE_TTL_MS).toISOString(), actor
    );
    this.ledger.append('companion.invite', { expiresInSec: INVITE_TTL_MS / 1000 }, actor);
    return { code, expiresAt: new Date(now.getTime() + INVITE_TTL_MS).toISOString() };
  }

  expireInvites() {
    const now = new Date().toISOString();
    this.store.run('UPDATE companion_invites SET used = ? WHERE used IS NULL AND expires < ?', now, now);
  }

  // phone redeems a code for a scoped companion token; the plaintext token is returned once
  // and only its hash is stored
  redeem({ code, label = '' } = {}) {
    if (!code) throw new Error('pairing code required');
    this.expireInvites();
    const row = this.store.get('SELECT * FROM companion_invites WHERE code = ?', String(code).trim().toUpperCase());
    if (!row) throw new Error('unknown pairing code');
    if (row.used) throw new Error('pairing code already used or expired');
    if (row.expires < new Date().toISOString()) throw new Error('pairing code expired');
    const token = `cmp_${crypto.randomBytes(24).toString('base64url')}`;
    const id = `cs_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    this.store.run('UPDATE companion_invites SET used = ? WHERE code = ?', now, row.code);
    this.store.run(
      'INSERT INTO companion_sessions (id, token_sha256, label, created, last_seen, revoked, actor) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      id, sha256(token), label || 'companion', now, now, row.actor
    );
    this.ledger.append('companion.paired', { session: id, label: label || 'companion' }, row.actor);
    return { token, sessionId: id };
  }

  // resolve a bearer token to a live session — touches last_seen
  authenticate(token) {
    if (!token || typeof token !== 'string') return null;
    const row = this.store.get('SELECT * FROM companion_sessions WHERE token_sha256 = ?', sha256(token));
    if (!row || row.revoked) return null;
    this.store.run('UPDATE companion_sessions SET last_seen = ? WHERE id = ?', new Date().toISOString(), row.id);
    return { id: row.id, label: row.label };
  }

  sessions() {
    return this.store.all('SELECT id, label, created, last_seen, revoked FROM companion_sessions ORDER BY created DESC')
      .map((r) => ({ ...r, active: !r.revoked }));
  }

  revoke(id, { actor = 'operator' } = {}) {
    const row = this.store.get('SELECT * FROM companion_sessions WHERE id = ?', id);
    if (!row) throw new Error(`companion session ${id} not found`);
    if (!row.revoked) {
      this.store.run('UPDATE companion_sessions SET revoked = ? WHERE id = ?', new Date().toISOString(), id);
      this.ledger.append('companion.revoked', { session: id }, actor);
    }
    return { id, revoked: true };
  }

  stats() {
    const sessions = this.sessions();
    return {
      activeSessions: sessions.filter((s) => s.active).length,
      totalSessions: sessions.length,
    };
  }
}
