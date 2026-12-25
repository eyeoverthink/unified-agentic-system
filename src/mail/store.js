// Hosted mailbox persistence: mailbox management with generated credentials,
// message storage with per-mailbox folder UID sequences, flags, quota accounting.
import crypto from 'node:crypto';
import { newId, nowIso } from '../core/util.js';

function hashCredential(secret) {
  return crypto.createHash('sha256').update(`uas-mailbox-credential:${secret}`).digest('hex');
}

export function verifyCredential(secret, hash) {
  if (!secret || !hash) return false;
  const a = Buffer.from(hashCredential(secret));
  const b = Buffer.from(hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export class MailStore {
  constructor({ store, ledger = null, bus = null } = {}) {
    if (!store) throw new Error('MailStore requires a store');
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
  }

  #mbRow(r) {
    if (!r) return null;
    return {
      id: r.id, address: r.address, displayName: r.display_name,
      quotaBytes: r.quota_bytes, created: r.created, actor: r.actor,
    };
  }

  #msgRow(r) {
    if (!r) return null;
    return {
      id: r.id, mailboxId: r.mailbox_id, folder: r.folder, uid: r.uid,
      messageId: r.message_id_header, from: r.from_addr, to: JSON.parse(r.to_addrs_json || '[]'),
      subject: r.subject, flags: JSON.parse(r.flags_json || '[]'), size: r.size,
      created: r.created,
      // raw is intentionally not hydrated in list rows — fetched per-message
    };
  }

  createMailbox({ address, displayName = null, quotaBytes = 50 * 1024 * 1024, actor = 'operator' }) {
    address = String(address || '').trim().toLowerCase();
    if (!/^[\w.+-]+@[\w.-]+$/.test(address)) throw new Error('address must look like localpart@domain');
    if (this.getMailbox(address)) throw new Error(`mailbox ${address} already exists`);
    const id = newId('mbh');
    // the credential is shown ONCE at creation — only its hash persists
    const credential = `mbk-${crypto.randomBytes(18).toString('base64url')}`;
    this.store.run(
      'INSERT INTO hosted_mailboxes (id, address, display_name, credential_hash, quota_bytes, created, actor) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, address, displayName, hashCredential(credential), quotaBytes, nowIso(), actor,
    );
    this.ledger?.append('mail.mailbox.create', { id, address }, actor);
    this.bus?.publish('mail.mailbox.create', { id, address });
    return { mailbox: this.getMailbox(address), credential };
  }

  getMailbox(idOrAddress) {
    const r = this.store.get('SELECT * FROM hosted_mailboxes WHERE id = ? OR address = ?', idOrAddress, idOrAddress);
    return this.#mbRow(r);
  }

  listMailboxes() {
    return this.store.all('SELECT * FROM hosted_mailboxes ORDER BY created DESC').map((r) => {
      const mb = this.#mbRow(r);
      const stats = this.store.get('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM hosted_messages WHERE mailbox_id = ?', r.id);
      mb.messages = stats?.n || 0;
      mb.usedBytes = stats?.bytes || 0;
      return mb;
    });
  }

  deleteMailbox(idOrAddress, actor = 'operator') {
    const mb = this.getMailbox(idOrAddress);
    if (!mb) throw new Error('mailbox not found');
    this.store.run('DELETE FROM hosted_messages WHERE mailbox_id = ?', mb.id);
    this.store.run('DELETE FROM hosted_mailboxes WHERE id = ?', mb.id);
    this.ledger?.append('mail.mailbox.delete', { id: mb.id, address: mb.address }, actor);
    return { deleted: mb.address };
  }

  authenticate(address, credential) {
    const r = this.store.get('SELECT * FROM hosted_mailboxes WHERE address = ?', String(address || '').toLowerCase());
    if (!r) return null;
    if (!verifyCredential(credential, r.credential_hash)) return null;
    return this.#mbRow(r);
  }

  /** Store a message into a mailbox folder with the next UID. Quota enforced honestly. */
  deliver({ mailboxId, folder = 'INBOX', fromAddr, toAddrs = [], subject = null, messageIdHeader = null, raw }) {
    if (!raw || typeof raw !== 'string') throw new Error('raw message required');
    const mb = this.getMailbox(mailboxId);
    if (!mb) throw new Error('recipient mailbox not hosted here');
    const usage = this.store.get('SELECT COALESCE(SUM(size), 0) AS bytes FROM hosted_messages WHERE mailbox_id = ?', mb.id);
    if ((usage?.bytes || 0) + raw.length > mb.quotaBytes) {
      throw new Error(`mailbox over quota (${mb.quotaBytes} bytes) — delivery refused honestly, not silently dropped`);
    }
    const seq = this.store.get('SELECT COALESCE(MAX(uid), 0) AS maxuid FROM hosted_messages WHERE mailbox_id = ? AND folder = ?', mb.id, folder);
    const uid = (seq?.maxuid || 0) + 1;
    const id = newId('mhm');
    this.store.run(
      `INSERT INTO hosted_messages (id, mailbox_id, folder, uid, message_id_header, from_addr, to_addrs_json, subject, flags_json, size, raw, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)`,
      id, mb.id, folder, uid, messageIdHeader, String(fromAddr || ''), JSON.stringify(toAddrs), subject, raw.length, raw, nowIso(),
    );
    this.bus?.publish('mail.message', { mailbox: mb.address, uid, subject });
    return { id, uid, mailbox: mb.address };
  }

  listMessages(mailboxId, { folder = 'INBOX', limit = 100 } = {}) {
    return this.store.all(
      'SELECT * FROM hosted_messages WHERE mailbox_id = ? AND folder = ? ORDER BY uid DESC LIMIT ?',
      mailboxId, folder, limit,
    ).map((r) => this.#msgRow(r));
  }

  messageCount(mailboxId, folder = 'INBOX') {
    return this.store.get('SELECT COUNT(*) AS n FROM hosted_messages WHERE mailbox_id = ? AND folder = ?', mailboxId, folder)?.n || 0;
  }

  recentUid(mailboxId, folder = 'INBOX') {
    return this.store.get('SELECT COALESCE(MAX(uid), 0) AS u FROM hosted_messages WHERE mailbox_id = ? AND folder = ?', mailboxId, folder)?.u || 0;
  }

  unseenCount(mailboxId, folder = 'INBOX') {
    return this.store.all('SELECT flags_json FROM hosted_messages WHERE mailbox_id = ? AND folder = ?', mailboxId, folder)
      .filter((r) => !JSON.parse(r.flags_json || '[]').includes('\\Seen')).length;
  }

  fetchByUid(mailboxId, folder, uid, { includeRaw = true } = {}) {
    const r = this.store.get('SELECT * FROM hosted_messages WHERE mailbox_id = ? AND folder = ? AND uid = ?', mailboxId, folder, uid);
    if (!r) return null;
    const out = { ...this.#msgRow(r) };
    if (includeRaw) out.raw = r.raw;
    return out;
  }

  fetchBySeq(mailboxId, folder, seq, { includeRaw = true } = {}) {
    // sequence numbers are 1-based positions in ascending UID order
    const rows = this.store.all('SELECT * FROM hosted_messages WHERE mailbox_id = ? AND folder = ? ORDER BY uid ASC', mailboxId, folder);
    const r = rows[seq - 1];
    if (!r) return null;
    const out = { ...this.#msgRow(r) };
    if (includeRaw) out.raw = r.raw;
    return out;
  }

  allInFolder(mailboxId, folder) {
    return this.store.all('SELECT * FROM hosted_messages WHERE mailbox_id = ? AND folder = ? ORDER BY uid ASC', mailboxId, folder)
      .map((r) => ({ ...this.#msgRow(r), raw: r.raw }));
  }

  setFlags(mailboxId, folder, uid, flags, { mode = 'replace' } = {}) {
    const msg = this.fetchByUid(mailboxId, folder, uid, { includeRaw: false });
    if (!msg) return null;
    let next;
    if (mode === 'add') next = [...new Set([...msg.flags, ...flags])];
    else if (mode === 'remove') next = msg.flags.filter((f) => !flags.includes(f));
    else next = flags;
    this.store.run('UPDATE hosted_messages SET flags_json = ? WHERE mailbox_id = ? AND folder = ? AND uid = ?',
      JSON.stringify(next), mailboxId, folder, uid);
    return { uid, flags: next };
  }
}
