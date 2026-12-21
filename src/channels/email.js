// Email adapter: IMAP/SMTP MIME parser, mailboxes, templates/signatures/rules,
// 10s send_after timer, mail_wait_code OTP extraction, and loopback/SMTP/IMAP transports.
import { EventEmitter } from 'node:events';
import { newId, nowIso, safeJsonParse } from '../core/util.js';
import { hydrate } from '../storage/db.js';

export const EMAIL_AUTO_SEND_AFTER_MS = 10_000;

export const MAILBOX_PRESETS = {
  gmail: { imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465, tls: true },
  outlook: { imapHost: 'outlook.office365.com', imapPort: 993, smtpHost: 'smtp.office365.com', smtpPort: 587, tls: true },
  icloud: { imapHost: 'imap.mail.me.com', imapPort: 993, smtpHost: 'smtp.mail.me.com', smtpPort: 587, tls: true },
  imap_smtp: { imapHost: 'localhost', imapPort: 993, smtpHost: 'localhost', smtpPort: 587, tls: true },
  loopback: { imapHost: '127.0.0.1', imapPort: 0, smtpHost: '127.0.0.1', smtpPort: 0, tls: false },
};

function decodeQuotedPrintable(input) {
  return String(input || '')
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/** Zero-dep RFC 5322 / MIME email parser. */
export function parseMime(raw) {
  const text = String(raw || '');
  const splitMatch = text.match(/\r?\n\r?\n/);
  const headerBlock = splitMatch ? text.slice(0, splitMatch.index) : text;
  const bodyBlock = splitMatch ? text.slice(splitMatch.index + splitMatch[0].length) : '';

  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const headers = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
  }

  const contentType = headers['content-type'] || 'text/plain';
  const boundaryMatch = contentType.match(/boundary="?([^";\s]+)"?/i);
  let body = bodyBlock;
  let html = null;

  if (boundaryMatch) {
    const boundary = boundaryMatch[1];
    const parts = bodyBlock.split(new RegExp(`--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?\\r?\\n?`));
    const texts = [];
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const parsed = parseMime(trimmed);
      const pType = (parsed.headers['content-type'] || 'text/plain').toLowerCase();
      if (pType.includes('text/html') && !html) html = parsed.body;
      else if (pType.includes('text/plain')) texts.push(parsed.body);
    }
    body = texts.join('\n') || (html ? html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : bodyBlock);
  } else {
    const enc = (headers['content-transfer-encoding'] || '').toLowerCase();
    if (enc === 'base64') {
      try { body = Buffer.from(bodyBlock.replace(/\s+/g, ''), 'base64').toString('utf8'); } catch { /* keep */ }
    } else if (enc === 'quoted-printable') {
      body = decodeQuotedPrintable(bodyBlock);
    }
  }

  return {
    headers,
    from: headers.from || '',
    to: headers.to || '',
    subject: headers.subject || '(no subject)',
    messageId: headers['message-id'] || null,
    inReplyTo: headers['in-reply-to'] || null,
    date: headers.date || null,
    body: body.trim(),
    html,
  };
}

/** Extract verification / OTP codes (4-8 digits or G-XXXXXX) from email text. */
export function extractOtp(text) {
  const s = String(text || '');
  const patterns = [
    /\b(?:verification|security|login|auth(?:entication)?|one[- ]time|otp|passcode|pin)\s*(?:code|pin|number)?\s*(?:is|:|#)?\s*([A-Z]-?\d{4,8}|\d{4,8})\b/i,
    /\bcode\s*(?:is|:|#)\s*([A-Z]-?\d{4,8}|\d{4,8})\b/i,
    /\b([A-Z]-\d{5,8})\b/,
    /\b(\d{6})\b/,
    /\b(\d{4,8})\b/,
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m?.[1]) return m[1];
  }
  return null;
}

export class EmailAdapter extends EventEmitter {
  constructor({ store = null, bus = null, ledger = null, mode = 'loopback', autoSendAfterMs = EMAIL_AUTO_SEND_AFTER_MS } = {}) {
    super();
    this.store = store;
    this.bus = bus;
    this.ledger = ledger;
    this.mode = mode;
    this.autoSendAfterMs = autoSendAfterMs;
    this.templates = new Map();
    this.timers = new Map(); // emailId -> Timeout
    this.memMailboxes = new Map();
    this.memEmails = new Map();

    // Seed sensible default templates
    this.saveTemplate('reply_ack', {
      subject: 'Re: {{subject}}',
      body: 'Hi {{name}},\n\nThanks for reaching out regarding {{topic}}. We have received your message and will follow up shortly.\n',
    });
  }

  #hydrateMailbox(row) {
    if (!row) return null;
    const h = hydrate(row, ['config_json', 'rules_json']);
    return {
      ...h,
      config: h.config_json,
      rules: Array.isArray(h.rules_json) ? h.rules_json : [],
      enabled: Boolean(h.enabled),
    };
  }

  #hydrateEmail(row) {
    if (!row) return null;
    const h = hydrate(row, ['headers_json']);
    return {
      ...h,
      headers: h.headers_json || {},
    };
  }

  createMailbox({ id = newId('mbx'), email, preset = 'loopback', config = {}, signature = '', rules = [], enabled = true }) {
    if (!email) throw new Error('Mailbox email is required');
    const basePreset = MAILBOX_PRESETS[preset] || MAILBOX_PRESETS.loopback;
    const mergedConfig = { ...basePreset, ...config };
    const updated = nowIso();
    if (this.store) {
      this.store.run(
        `INSERT INTO mailboxes (id, email, preset, config_json, signature, rules_json, enabled, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET email = excluded.email, preset = excluded.preset,
           config_json = excluded.config_json, signature = excluded.signature,
           rules_json = excluded.rules_json, enabled = excluded.enabled, updated = excluded.updated`,
        id, email, preset, mergedConfig, signature, rules, enabled ? 1 : 0, updated,
      );
      return this.getMailbox(id);
    }
    const mb = { id, email, preset, config: mergedConfig, signature, rules, enabled: Boolean(enabled), updated };
    this.memMailboxes.set(id, mb);
    return mb;
  }

  getMailbox(id) {
    if (this.store) {
      return this.#hydrateMailbox(this.store.get('SELECT * FROM mailboxes WHERE id = ? OR email = ?', id, id));
    }
    return this.memMailboxes.get(id) || [...this.memMailboxes.values()].find((m) => m.email === id) || null;
  }

  listMailboxes() {
    if (this.store) {
      return this.store.all('SELECT * FROM mailboxes ORDER BY updated DESC').map((r) => this.#hydrateMailbox(r));
    }
    return [...this.memMailboxes.values()];
  }

  setSignature(mailboxId, signature) {
    const mb = this.getMailbox(mailboxId);
    if (!mb) throw new Error(`Mailbox ${mailboxId} not found`);
    const updated = nowIso();
    if (this.store) {
      this.store.run('UPDATE mailboxes SET signature = ?, updated = ? WHERE id = ?', String(signature ?? ''), updated, mb.id);
      return this.getMailbox(mb.id);
    }
    mb.signature = String(signature ?? '');
    mb.updated = updated;
    return mb;
  }

  addRule(mailboxId, rule) {
    const mb = this.getMailbox(mailboxId);
    if (!mb) throw new Error(`Mailbox ${mailboxId} not found`);
    const entry = { id: rule.id || newId('rule'), ...rule };
    const rules = [...(mb.rules || []), entry];
    const updated = nowIso();
    if (this.store) {
      this.store.run('UPDATE mailboxes SET rules_json = ?, updated = ? WHERE id = ?', rules, updated, mb.id);
      return this.getMailbox(mb.id);
    }
    mb.rules = rules;
    mb.updated = updated;
    return mb;
  }

  saveTemplate(name, { subject = '', body = '' }) {
    if (!name) throw new Error('Template name is required');
    const tpl = { name, subject: String(subject), body: String(body), updated: nowIso() };
    this.templates.set(name, tpl);
    return tpl;
  }

  listTemplates() {
    return [...this.templates.values()];
  }

  renderTemplate(name, vars = {}) {
    const tpl = this.templates.get(name);
    if (!tpl) throw new Error(`Email template "${name}" not found`);
    const sub = (s) => s.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
    return { subject: sub(tpl.subject), body: sub(tpl.body) };
  }

  #evaluateRules(mailbox, email) {
    let folder = email.folder || 'inbox';
    const headers = { ...(email.headers || {}) };
    for (const r of mailbox?.rules || []) {
      const m = r.match || {};
      if (m.fromContains && !String(email.sender || '').toLowerCase().includes(String(m.fromContains).toLowerCase())) continue;
      if (m.subjectContains && !String(email.subject || '').toLowerCase().includes(String(m.subjectContains).toLowerCase())) continue;
      if (m.bodyContains && !String(email.body || '').toLowerCase().includes(String(m.bodyContains).toLowerCase())) continue;
      if (r.folder) folder = r.folder;
      if (r.action === 'move' && r.targetFolder) folder = r.targetFolder;
      if (r.action === 'star') headers.starred = true;
      if (r.action === 'mark_read') headers.read = true;
    }
    return { folder, headers };
  }

  receiveEmail({ mailboxId, raw = null, sender, recipient, subject, body, headers = {}, folder = 'inbox', ts = nowIso() }) {
    let mb = mailboxId ? this.getMailbox(mailboxId) : this.listMailboxes()[0];
    if (!mb && mailboxId) {
      mb = this.createMailbox({ id: mailboxId, email: recipient || `${mailboxId}@localhost`, preset: 'loopback' });
    }
    if (!mb) mb = this.createMailbox({ id: 'default', email: recipient || 'agent@localhost', preset: 'loopback' });

    let parsed = null;
    if (raw) parsed = parseMime(raw);

    const record = {
      id: newId('eml'),
      mailbox_id: mb.id,
      folder,
      sender: parsed?.from || sender || 'unknown@localhost',
      recipient: parsed?.to || recipient || mb.email,
      subject: parsed?.subject || subject || '(no subject)',
      body: parsed?.body || body || '',
      headers: { ...(parsed?.headers || {}), ...headers, read: false },
      status: 'received',
      send_after: null,
      ts,
    };

    const ruled = this.#evaluateRules(mb, record);
    record.folder = ruled.folder;
    record.headers = ruled.headers;

    if (this.store) {
      this.store.run(
        `INSERT INTO emails (id, mailbox_id, folder, sender, recipient, subject, body, headers_json, status, send_after, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.id, record.mailbox_id, record.folder, record.sender, record.recipient,
        record.subject, record.body, record.headers, record.status, record.send_after, record.ts,
      );
    } else {
      this.memEmails.set(record.id, record);
    }

    this.emit('email', record);
    this.bus?.publish('email.received', { id: record.id, mailboxId: record.mailbox_id, sender: record.sender, subject: record.subject });
    return record;
  }

  findEmails({ mailboxId = null, folder = null, query = '', unreadOnly = false, limit = 50 } = {}) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    let rows;
    if (this.store) {
      const like = query ? `%${query}%` : null;
      rows = this.store.all(
        `SELECT * FROM emails
         WHERE (? IS NULL OR mailbox_id = ?)
           AND (? IS NULL OR folder = ?)
           AND (? IS NULL OR subject LIKE ? OR body LIKE ? OR sender LIKE ? OR recipient LIKE ?)
         ORDER BY ts DESC LIMIT ${lim}`,
        mailboxId, mailboxId, folder, folder, like, like, like, like, like,
      ).map((r) => this.#hydrateEmail(r));
    } else {
      const q = String(query || '').toLowerCase();
      rows = [...this.memEmails.values()]
        .filter((e) => (!mailboxId || e.mailbox_id === mailboxId)
          && (!folder || e.folder === folder)
          && (!q || [e.subject, e.body, e.sender, e.recipient].some((f) => String(f).toLowerCase().includes(q))))
        .sort((a, b) => b.ts.localeCompare(a.ts))
        .slice(0, lim);
    }
    if (unreadOnly) rows = rows.filter((e) => !e.headers?.read);
    return rows;
  }

  readEmail(id, { markRead = true } = {}) {
    const email = this.store
      ? this.#hydrateEmail(this.store.get('SELECT * FROM emails WHERE id = ?', id))
      : this.memEmails.get(id) || null;
    if (!email) return null;
    if (markRead && !email.headers?.read) {
      return this.updateEmail(id, { read: true });
    }
    return email;
  }

  updateEmail(id, patch = {}) {
    const email = this.store
      ? this.#hydrateEmail(this.store.get('SELECT * FROM emails WHERE id = ?', id))
      : this.memEmails.get(id) || null;
    if (!email) throw new Error(`Email ${id} not found`);
    const headers = { ...(email.headers || {}) };
    if (patch.read !== undefined) headers.read = Boolean(patch.read);
    if (patch.starred !== undefined) headers.starred = Boolean(patch.starred);
    if (patch.labels !== undefined) headers.labels = patch.labels;
    const folder = patch.folder || email.folder;
    const status = patch.status || email.status;

    if (this.store) {
      this.store.run('UPDATE emails SET folder = ?, status = ?, headers_json = ? WHERE id = ?', folder, status, headers, id);
      return this.#hydrateEmail(this.store.get('SELECT * FROM emails WHERE id = ?', id));
    }
    Object.assign(email, { folder, status, headers });
    return email;
  }

  organizeEmails({ ids = [], folder = null, labels = null, read = null } = {}) {
    const updated = [];
    for (const id of ids) {
      const patch = {};
      if (folder !== null) patch.folder = folder;
      if (labels !== null) patch.labels = labels;
      if (read !== null) patch.read = read;
      updated.push(this.updateEmail(id, patch));
    }
    return updated;
  }

  async sendEmail({ mailboxId = null, to, subject, body = '', template = null, vars = {}, headers = {}, sendAfterMs = this.autoSendAfterMs, immediate = false }) {
    if (!to) throw new Error('Recipient email "to" is required');
    let mb = mailboxId ? this.getMailbox(mailboxId) : this.listMailboxes()[0];
    if (!mb) mb = this.createMailbox({ id: mailboxId || 'default', email: 'agent@localhost', preset: 'loopback' });

    let finalSubject = subject;
    let finalBody = body;
    if (template) {
      const rendered = this.renderTemplate(template, vars);
      if (!finalSubject) finalSubject = rendered.subject;
      if (!finalBody) finalBody = rendered.body;
    }
    if (mb.signature && !String(finalBody).includes(mb.signature)) {
      finalBody = `${String(finalBody).trimEnd()}\n\n--\n${mb.signature}`;
    }

    const id = newId('eml');
    const delayMs = immediate ? 0 : Math.max(0, Number(sendAfterMs ?? this.autoSendAfterMs));
    const sendAfterIso = delayMs > 0 ? new Date(Date.now() + delayMs).toISOString() : null;
    const status = delayMs > 0 ? 'queued' : 'sent';
    const ts = nowIso();

    const record = {
      id,
      mailbox_id: mb.id,
      folder: delayMs > 0 ? 'outbox' : 'sent',
      sender: mb.email,
      recipient: String(to),
      subject: String(finalSubject || '(no subject)'),
      body: String(finalBody || ''),
      headers: { ...headers, read: true },
      status,
      send_after: sendAfterIso,
      ts,
    };

    if (this.store) {
      this.store.run(
        `INSERT INTO emails (id, mailbox_id, folder, sender, recipient, subject, body, headers_json, status, send_after, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.id, record.mailbox_id, record.folder, record.sender, record.recipient,
        record.subject, record.body, record.headers, record.status, record.send_after, record.ts,
      );
    } else {
      this.memEmails.set(record.id, record);
    }

    if (delayMs > 0) {
      const timer = setTimeout(() => {
        this.timers.delete(id);
        this.dispatchQueued(id).catch(() => {});
      }, delayMs);
      timer.unref?.();
      this.timers.set(id, timer);
      this.bus?.publish('email.queued', { id, mailboxId: mb.id, to: record.recipient, sendAfter: sendAfterIso });
      return { ok: true, id, status: 'queued', sendAfter: sendAfterIso, email: record };
    }

    await this.#deliverOutbound(record, mb);
    return { ok: true, id, status: 'sent', email: record };
  }

  async #deliverOutbound(record, mailbox) {
    if (this.mode !== 'loopback' && mailbox?.config?.smtpRelayUrl) {
      const res = await fetch(mailbox.config.smtpRelayUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: record.sender, to: record.recipient, subject: record.subject, body: record.body, headers: record.headers }),
      });
      if (!res.ok) throw new Error(`SMTP relay HTTP ${res.status}`);
    }
    this.ledger?.append('email.sent', { id: record.id, to: record.recipient, subject: record.subject }, mailbox?.id || 'email');
    this.bus?.publish('email.sent', { id: record.id, to: record.recipient, subject: record.subject });
  }

  async dispatchQueued(id) {
    const email = this.readEmail(id, { markRead: false });
    if (!email || email.status !== 'queued') return null;
    const mb = this.getMailbox(email.mailbox_id);
    const updated = this.updateEmail(id, { folder: 'sent', status: 'sent' });
    await this.#deliverOutbound(updated, mb);
    return updated;
  }

  async flushDue({ force = false } = {}) {
    const queued = this.findEmails({ folder: 'outbox', limit: 200 }).filter((e) => e.status === 'queued');
    const now = Date.now();
    const sent = [];
    for (const e of queued) {
      const due = force || !e.send_after || Date.parse(e.send_after) <= now;
      if (due) {
        const t = this.timers.get(e.id);
        if (t) { clearTimeout(t); this.timers.delete(e.id); }
        sent.push(await this.dispatchQueued(e.id));
      }
    }
    return sent;
  }

  cancelQueued(id) {
    const t = this.timers.get(id);
    if (t) { clearTimeout(t); this.timers.delete(id); }
    const email = this.readEmail(id, { markRead: false });
    if (!email || email.status !== 'queued') return false;
    this.updateEmail(id, { folder: 'drafts', status: 'canceled' });
    this.bus?.publish('email.canceled', { id });
    return true;
  }

  /** Wait for an OTP/verification code in matching inbound emails. */
  async waitCode({ mailboxId = null, senderPattern = null, subjectPattern = null, timeoutMs = 5000, sinceTs = null } = {}) {
    const senderRe = senderPattern ? new RegExp(senderPattern, 'i') : null;
    const subjectRe = subjectPattern ? new RegExp(subjectPattern, 'i') : null;

    const matchEmail = (e) => {
      if (e.folder === 'sent' || e.folder === 'outbox') return null;
      if (mailboxId && e.mailbox_id !== mailboxId) return null;
      if (sinceTs && e.ts < sinceTs) return null;
      if (senderRe && !senderRe.test(e.sender)) return null;
      if (subjectRe && !subjectRe.test(e.subject)) return null;
      const code = extractOtp(`${e.subject}\n${e.body}`);
      return code ? { code, emailId: e.id, sender: e.sender, subject: e.subject, ts: e.ts } : null;
    };

    const existing = this.findEmails({ mailboxId, limit: 50 });
    for (const e of existing) {
      const found = matchEmail(e);
      if (found) return { ok: true, ...found };
    }

    return new Promise((resolve) => {
      let done = false;
      const finish = (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.off('email', onEmail);
        resolve(res);
      };
      const onEmail = (e) => {
        const found = matchEmail(e);
        if (found) finish({ ok: true, ...found });
      };
      const timer = setTimeout(() => finish({ ok: false, error: `mail_wait_code timed out after ${timeoutMs}ms` }), Math.max(10, Number(timeoutMs || 5000)));
      timer.unref?.();
      this.on('email', onEmail);
    });
  }

  shutdown() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
