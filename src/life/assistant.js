// Life Assistant: life_moments, quiet-hours nudges, .ics export, and undoable life_receipts.
import { newId, nowIso } from '../core/util.js';
import { hydrate } from '../storage/db.js';
import { autoIngest } from './ingest.js';

function formatIcsUtc(iso) {
  const d = new Date(iso || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

function escapeIcs(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

export class LifeAssistant {
  constructor({ store, ledger = null, bus = null, quietHours = { startHour: 22, endHour: 7 } } = {}) {
    if (!store) throw new Error('LifeAssistant requires store');
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.quietHours = store.kvGet('life:quiet_hours', quietHours) || quietHours;
  }

  #hydrateMoment(row) {
    if (!row) return null;
    const h = hydrate(row, ['meta_json']);
    return { ...h, meta: h.meta_json && typeof h.meta_json === 'object' ? h.meta_json : {} };
  }

  setQuietHours({ startHour = 22, endHour = 7, tz = 'UTC' }) {
    this.quietHours = {
      startHour: Math.max(0, Math.min(23, Number(startHour))),
      endHour: Math.max(0, Math.min(23, Number(endHour))),
      tz,
    };
    this.store.kvSet('life:quiet_hours', this.quietHours);
    return this.quietHours;
  }

  isQuietHour(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    let hour = d.getUTCHours();
    if (this.quietHours.tz && this.quietHours.tz !== 'UTC') {
      try {
        const parts = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: this.quietHours.tz }).formatToParts(d);
        const h = Number(parts.find((p) => p.type === 'hour')?.value);
        if (Number.isFinite(h)) hour = h % 24;
      } catch { /* fallback to UTC */ }
    }
    const { startHour, endHour } = this.quietHours;
    if (startHour === endHour) return false;
    if (startHour < endHour) return hour >= startHour && hour < endHour;
    return hour >= startHour || hour < endHour;
  }

  #recordReceipt(action, snapshot) {
    const id = newId('lrcpt');
    const created = nowIso();
    this.store.run(
      'INSERT INTO life_receipts (id, action, snapshot_json, undone, created) VALUES (?, ?, ?, 0, ?)',
      id, action, snapshot, created,
    );
    return { id, action, snapshot, undone: false, created };
  }

  addMoment({ kind = 'event', title, atTs = null, location = null, source = 'manual', meta = {}, status = 'active' }, { withReceipt = true } = {}) {
    if (!title) throw new Error('Moment title is required');
    const id = newId('lm');
    const created = nowIso();
    this.store.run(
      `INSERT INTO life_moments (id, kind, title, at_ts, location, source, meta_json, status, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, kind, String(title), atTs, location, source, meta, status, created,
    );
    const moment = this.getMoment(id);
    const receipt = withReceipt ? this.#recordReceipt('create', { insertedIds: [id] }) : null;
    this.ledger?.append('life.moment_add', { id, kind, title }, 'life');
    this.bus?.publish('life.moment', { action: 'create', moment });
    return { moment, receipt };
  }

  ingest({ format = 'auto', content, source = 'ingest' }) {
    const parsed = autoIngest({ format, content, source });
    const inserted = [];
    const created = nowIso();

    this.store.tx(() => {
      for (const item of parsed.moments) {
        const id = newId('lm');
        this.store.run(
          `INSERT INTO life_moments (id, kind, title, at_ts, location, source, meta_json, status, created)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
          id, item.kind || 'event', item.title, item.at_ts || null, item.location || null,
          item.source || source, item.meta || {}, created,
        );
        inserted.push(this.getMoment(id));
      }
    });

    const receipt = this.#recordReceipt('ingest', {
      format: parsed.format,
      insertedIds: inserted.map((m) => m.id),
    });
    this.ledger?.append('life.ingest', { format: parsed.format, count: inserted.length, receiptId: receipt.id }, 'life');
    this.bus?.publish('life.ingest', { format: parsed.format, count: inserted.length, receiptId: receipt.id });
    return { ok: true, format: parsed.format, count: inserted.length, moments: inserted, receipt };
  }

  getMoment(id) {
    return this.#hydrateMoment(this.store.get('SELECT * FROM life_moments WHERE id = ?', id));
  }

  listMoments({ kind = null, status = 'active', fromTs = null, toTs = null, limit = 100 } = {}) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(
      `SELECT * FROM life_moments
       WHERE (? IS NULL OR kind = ?)
         AND (? IS NULL OR status = ?)
         AND (? IS NULL OR at_ts >= ?)
         AND (? IS NULL OR at_ts <= ?)
       ORDER BY COALESCE(at_ts, created) ASC LIMIT ${lim}`,
      kind, kind, status, status, fromTs, fromTs, toTs, toTs,
    ).map((r) => this.#hydrateMoment(r));
  }

  updateMoment(id, patch = {}) {
    const prev = this.store.get('SELECT * FROM life_moments WHERE id = ?', id);
    if (!prev) throw new Error(`Life moment ${id} not found`);
    const nextMeta = patch.meta ? { ...JSON.parse(prev.meta_json || '{}'), ...patch.meta } : JSON.parse(prev.meta_json || '{}');
    this.store.run(
      'UPDATE life_moments SET kind = ?, title = ?, at_ts = ?, location = ?, status = ?, meta_json = ? WHERE id = ?',
      patch.kind ?? prev.kind,
      patch.title ?? prev.title,
      patch.atTs !== undefined ? patch.atTs : prev.at_ts,
      patch.location !== undefined ? patch.location : prev.location,
      patch.status ?? prev.status,
      nextMeta,
      id,
    );
    const receipt = this.#recordReceipt('update', { previous: prev });
    return { moment: this.getMoment(id), receipt };
  }

  deleteMoment(id) {
    const prev = this.store.get('SELECT * FROM life_moments WHERE id = ?', id);
    if (!prev) return { ok: false, deleted: false };
    this.store.run('DELETE FROM life_moments WHERE id = ?', id);
    const receipt = this.#recordReceipt('delete', { deleted: prev });
    return { ok: true, deleted: true, receipt };
  }

  listReceipts(limit = 50) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(`SELECT * FROM life_receipts ORDER BY created DESC LIMIT ${lim}`)
      .map((r) => ({ ...r, snapshot: JSON.parse(r.snapshot_json || '{}'), undone: Boolean(r.undone) }));
  }

  undo(receiptId) {
    const row = this.store.get('SELECT * FROM life_receipts WHERE id = ?', receiptId);
    if (!row) throw new Error(`Life receipt ${receiptId} not found`);
    if (row.undone) return { ok: true, alreadyUndone: true, receiptId };
    const snap = JSON.parse(row.snapshot_json || '{}');

    this.store.tx(() => {
      if (row.action === 'ingest' || row.action === 'create') {
        for (const id of snap.insertedIds || []) {
          this.store.run('DELETE FROM life_moments WHERE id = ?', id);
        }
      } else if (row.action === 'update' && snap.previous) {
        const p = snap.previous;
        this.store.run(
          'UPDATE life_moments SET kind = ?, title = ?, at_ts = ?, location = ?, status = ?, meta_json = ? WHERE id = ?',
          p.kind, p.title, p.at_ts, p.location, p.status, p.meta_json, p.id,
        );
      } else if (row.action === 'delete' && snap.deleted) {
        const d = snap.deleted;
        this.store.run(
          `INSERT OR REPLACE INTO life_moments (id, kind, title, at_ts, location, source, meta_json, status, created)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          d.id, d.kind, d.title, d.at_ts, d.location, d.source, d.meta_json, d.status, d.created,
        );
      }
      this.store.run('UPDATE life_receipts SET undone = 1 WHERE id = ?', receiptId);
    });

    this.ledger?.append('life.undo', { receiptId, action: row.action }, 'life');
    this.bus?.publish('life.undo', { receiptId, action: row.action });
    return { ok: true, receiptId, action: row.action, undone: true };
  }

  computeNudges({ now = new Date(), windowMinutes = 120 } = {}) {
    const ref = now instanceof Date ? now : new Date(now);
    const startIso = ref.toISOString();
    const endIso = new Date(ref.getTime() + Math.max(1, Number(windowMinutes)) * 60_000).toISOString();
    const quiet = this.isQuietHour(ref);
    const upcoming = this.listMoments({ status: 'active', fromTs: startIso, toTs: endIso, limit: 100 });
    return upcoming.map((m) => {
      const urgent = Boolean(m.meta?.urgent || m.kind === 'deadline');
      const suppressed = quiet && !urgent;
      return {
        momentId: m.id,
        title: m.title,
        kind: m.kind,
        atTs: m.at_ts,
        location: m.location,
        urgent,
        quietHoursActive: quiet,
        deliver: !suppressed,
        quietSuppressed: suppressed,
      };
    });
  }

  exportIcs({ status = 'active', prodId = '-//UAS//Life Assistant//EN' } = {}) {
    const moments = this.listMoments({ status, limit: 500 }).filter((m) => m.at_ts);
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      `PRODID:${prodId}`,
      'CALSCALE:GREGORIAN',
    ];
    for (const m of moments) {
      const dtStart = formatIcsUtc(m.at_ts);
      const dtEnd = m.meta?.dtend ? formatIcsUtc(m.meta.dtend) : formatIcsUtc(new Date(Date.parse(m.at_ts) + 3600_000).toISOString());
      lines.push('BEGIN:VEVENT');
      lines.push(`UID:${m.id}@uas.local`);
      lines.push(`DTSTAMP:${formatIcsUtc(m.created)}`);
      lines.push(`DTSTART:${dtStart}`);
      lines.push(`DTEND:${dtEnd}`);
      lines.push(`SUMMARY:${escapeIcs(m.title)}`);
      if (m.location) lines.push(`LOCATION:${escapeIcs(m.location)}`);
      if (m.meta?.description) lines.push(`DESCRIPTION:${escapeIcs(m.meta.description)}`);
      lines.push('END:VEVENT');
    }
    lines.push('END:VCALENDAR');
    return lines.join('\r\n') + '\r\n';
  }
}
