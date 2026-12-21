// Zombie Hunter: scans emails, channel threads & GitHub/external threads for stale
// unanswered commitments/questions, drafts replies, and manages done/snooze/dismiss/reopen.
import { newId, nowIso } from '../core/util.js';

const COMMITMENT_RE = /\b(let me know|get back to you|will send|i'?ll send|follow(?:ing)? up|waiting on|status update|can you|could you|please review|please confirm|any update)\b|\?/i;

export class ZombieHunter {
  constructor({ store, ledger = null, bus = null, draftGenerator = null } = {}) {
    if (!store) throw new Error('ZombieHunter requires store');
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.draftGenerator = draftGenerator;
  }

  async #buildDraftReply({ source, subject, sender, summary }) {
    if (typeof this.draftGenerator === 'function') {
      try {
        const out = await this.draftGenerator({ source, subject, sender, summary });
        if (out) return String(out);
      } catch { /* fallback to deterministic template */ }
    }
    const who = sender ? String(sender).split('@')[0].split('<')[0].trim() : 'there';
    return `Hi ${who || 'there'},\n\nFollowing up on "${subject || 'this thread'}" — thank you for your patience. Here is a quick update on next steps:\n\n- Current status: in progress\n- Next action: sharing the final details shortly.\n\nBest regards,`;
  }

  async scan({ staleHours = 48, threads = [], includeEmails = true, includeChannels = true, now = Date.now() } = {}) {
    const cutoffIso = new Date(Number(now) - Math.max(0, Number(staleHours)) * 3600_000).toISOString();
    const candidates = [];

    if (includeEmails) {
      const inbound = this.store.all(
        `SELECT * FROM emails WHERE folder NOT IN ('sent', 'outbox', 'trash', 'spam') AND ts <= ? ORDER BY ts ASC LIMIT 200`,
        cutoffIso,
      );
      const outbound = this.store.all(
        `SELECT recipient, subject, ts FROM emails WHERE folder IN ('sent', 'outbox')`,
      );
      for (const eml of inbound) {
        const normSubj = String(eml.subject || '').replace(/^(re|fwd):\s*/i, '').trim().toLowerCase();
        const replied = outbound.some((o) =>
          o.ts > eml.ts
          && (String(o.recipient).toLowerCase().includes(String(eml.sender).toLowerCase())
            || String(o.subject || '').replace(/^(re|fwd):\s*/i, '').trim().toLowerCase() === normSubj));
        if (!replied && (COMMITMENT_RE.test(`${eml.subject}\n${eml.body}`) || staleHours === 0 || eml.ts <= cutoffIso)) {
          candidates.push({
            source: 'email',
            externalId: eml.id,
            subject: eml.subject,
            sender: eml.sender,
            summary: `Unanswered email from ${eml.sender}: ${String(eml.body || '').slice(0, 180)}`,
          });
        }
      }
    }

    if (includeChannels) {
      const msgs = this.store.all(
        `SELECT * FROM channel_messages WHERE direction = 'inbound' AND ts <= ? ORDER BY ts ASC LIMIT 200`,
        cutoffIso,
      );
      const replies = this.store.all(
        `SELECT channel_id, ts FROM channel_messages WHERE direction IN ('outbound', 'reply')`,
      );
      for (const m of msgs) {
        const hasReply = replies.some((r) => r.channel_id === m.channel_id && r.ts > m.ts);
        if (!hasReply && COMMITMENT_RE.test(m.body)) {
          candidates.push({
            source: 'channel',
            externalId: m.id,
            subject: `Channel ${m.channel_id} (${m.sender})`,
            sender: m.sender,
            summary: `Stale channel message: ${String(m.body || '').slice(0, 180)}`,
          });
        }
      }
    }

    for (const th of threads || []) {
      const ts = th.updatedAt || th.ts || th.createdAt || new Date(0).toISOString();
      if (ts <= cutoffIso || th.force) {
        candidates.push({
          source: th.source || 'github',
          externalId: String(th.id || th.externalId || newId('ext')),
          subject: th.subject || th.title || 'Stale thread',
          sender: th.sender || th.author || 'peer',
          summary: th.summary || th.body || 'Unanswered thread/commitment',
        });
      }
    }

    const created = [];
    const tsNow = nowIso();
    for (const c of candidates) {
      const existing = this.store.get(
        `SELECT * FROM zombie_cases WHERE source = ? AND external_id = ? AND status IN ('open', 'snoozed')`,
        c.source, c.externalId,
      );
      if (existing) continue;
      const draftReply = await this.#buildDraftReply(c);
      const id = newId('zmb');
      this.store.run(
        `INSERT INTO zombie_cases (id, source, external_id, subject, summary, draft_reply, status, detected_at, updated)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
        id, c.source, c.externalId, c.subject, c.summary, draftReply, tsNow, tsNow,
      );
      const row = this.getCase(id);
      created.push(row);
      this.bus?.publish('zombie.detected', row);
    }

    this.ledger?.append('zombie.scan', { scannedCandidates: candidates.length, createdCount: created.length }, 'zombie');
    return { ok: true, found: created.length, cases: created };
  }

  getCase(id) {
    return this.store.get('SELECT * FROM zombie_cases WHERE id = ?', id) || null;
  }

  listCases({ status = null, source = null, limit = 100 } = {}) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(
      `SELECT * FROM zombie_cases
       WHERE (? IS NULL OR status = ?)
         AND (? IS NULL OR source = ?)
       ORDER BY updated DESC LIMIT ${lim}`,
      status, status, source, source,
    );
  }

  decide(caseId, action, opts = {}) {
    const existing = this.getCase(caseId);
    if (!existing) throw new Error(`Zombie case ${caseId} not found`);
    const map = { done: 'done', snooze: 'snoozed', dismiss: 'dismissed', reopen: 'open' };
    const nextStatus = map[String(action || '').toLowerCase()];
    if (!nextStatus) throw new Error(`Invalid zombie action "${action}". Expected: done, snooze, dismiss, reopen`);

    const draftReply = opts.draftReply !== undefined ? String(opts.draftReply) : existing.draft_reply;
    const summary = opts.until && nextStatus === 'snoozed'
      ? `${existing.summary || ''}${existing.summary?.includes('[snoozed until') ? '' : ` [snoozed until ${opts.until}]`}`
      : existing.summary;
    const updated = nowIso();

    this.store.run(
      'UPDATE zombie_cases SET status = ?, draft_reply = ?, summary = ?, updated = ? WHERE id = ?',
      nextStatus, draftReply, summary, updated, caseId,
    );
    const updatedCase = this.getCase(caseId);
    this.ledger?.append('zombie.decide', { id: caseId, action, status: nextStatus }, 'zombie');
    this.bus?.publish('zombie.decided', updatedCase);
    return updatedCase;
  }
}
