// Automation Discovery: analyzes task, mission, and chat history to propose
// recurring routine suggestions in routine_suggestions.
import { newId, nowIso, truncate } from '../core/util.js';

const CADENCE_RULES = [
  { re: /\b(every\s+hour|hourly)\b/i, cron: '0 * * * *', label: 'Hourly' },
  { re: /\b(every\s+morning|daily\s+at\s+9|each\s+morning)\b/i, cron: '0 9 * * *', label: 'Daily 9:00 AM' },
  { re: /\b(every\s+evening|daily\s+at\s+5|end\s+of\s+day)\b/i, cron: '0 17 * * *', label: 'Daily 5:00 PM' },
  { re: /\b(every\s+day|daily)\b/i, cron: '0 9 * * *', label: 'Daily' },
  { re: /\b(every\s+monday|weekly\s+on\s+monday)\b/i, cron: '0 9 * * 1', label: 'Weekly Monday' },
  { re: /\b(every\s+week|weekly)\b/i, cron: '0 9 * * 1', label: 'Weekly' },
  { re: /\b(weekdays|mon-fri)\b/i, cron: '0 9 * * 1-5', label: 'Weekdays 9:00 AM' },
];

function normalizePromptKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '<date>')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

export class AutomationDiscovery {
  constructor({ store, bus = null, ledger = null } = {}) {
    this.store = store;
    this.bus = bus;
    this.ledger = ledger;
  }

  discover({ minRepeats = 2, limit = 200 } = {}) {
    const samples = [];
    try {
      for (const m of this.store.all(`SELECT id, goal AS text, created FROM missions ORDER BY created DESC LIMIT ${limit | 0}`)) {
        samples.push({ source: 'mission', id: m.id, text: m.text, created: m.created });
      }
    } catch { /* ignore */ }
    try {
      for (const p of this.store.all(`SELECT id, content AS text, timestamp AS created FROM prompt_history ORDER BY timestamp DESC LIMIT ${limit | 0}`)) {
        samples.push({ source: 'prompt_history', id: p.id, text: p.text, created: p.created });
      }
    } catch { /* ignore */ }
    try {
      for (const c of this.store.all(`SELECT id, body AS text, ts AS created FROM channel_messages ORDER BY ts DESC LIMIT ${limit | 0}`)) {
        samples.push({ source: 'channel_message', id: c.id, text: c.text, created: c.created });
      }
    } catch { /* ignore */ }

    const groups = new Map();
    for (const s of samples) {
      const key = normalizePromptKey(s.text);
      if (!key || key.length < 8) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    }

    const existing = new Set(
      this.store.all('SELECT prompt FROM routine_suggestions').map((r) => normalizePromptKey(r.prompt)),
    );

    const createdSuggestions = [];
    const now = nowIso();

    for (const [key, list] of groups) {
      if (existing.has(key)) continue;
      const sampleText = list[0].text;
      const cadence = CADENCE_RULES.find((r) => r.re.test(sampleText));
      if (!cadence && list.length < minRepeats) continue;

      const cron = cadence ? cadence.cron : '0 9 * * *';
      const title = cadence ? `${cadence.label}: ${truncate(sampleText, 48)}` : `Recurring: ${truncate(sampleText, 52)}`;
      const id = newId('rsg');
      const evidence = {
        occurrences: list.length,
        cadenceMatched: cadence?.label || null,
        sources: list.slice(0, 5).map((x) => ({ source: x.source, id: x.id, created: x.created })),
      };

      this.store.run(
        "INSERT INTO routine_suggestions (id, title, cron, prompt, evidence_json, status, created) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
        id, title, cron, sampleText, JSON.stringify(evidence), now,
      );
      existing.add(key);
      const item = this.get(id);
      createdSuggestions.push(item);
      this.bus?.publish('automation.suggestion', item);
    }

    if (createdSuggestions.length) {
      this.ledger?.append('automation.discover', { count: createdSuggestions.length }, 'discovery');
    }
    return createdSuggestions;
  }

  get(id) {
    const row = this.store.get('SELECT * FROM routine_suggestions WHERE id = ?', id);
    return row ? { ...row, evidence: JSON.parse(row.evidence_json || '{}') } : null;
  }

  listSuggestions(status = null, limit = 100) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    const rows = this.store.all(
      `SELECT * FROM routine_suggestions WHERE (? IS NULL OR status = ?) ORDER BY created DESC LIMIT ${lim}`,
      status, status,
    );
    return rows.map((r) => ({ ...r, evidence: JSON.parse(r.evidence_json || '{}') }));
  }

  acceptSuggestion(id, { scheduler, agentId = 'lumen', tz = 'UTC' } = {}) {
    const s = this.get(id);
    if (!s) throw new Error(`suggestion ${id} not found`);
    if (!scheduler) throw new Error('scheduler is required to accept suggestion');
    // Always create newly accepted automations with enabled: false
    const routine = scheduler.create({
      name: s.title,
      agentId,
      cron: s.cron,
      tz,
      prompt: `agentapi new-conversation -- ${s.prompt}`,
      enabled: false,
    });
    this.store.run("UPDATE routine_suggestions SET status = 'accepted' WHERE id = ?", id);
    return { suggestion: this.get(id), routine };
  }

  dismissSuggestion(id) {
    this.store.run("UPDATE routine_suggestions SET status = 'dismissed' WHERE id = ?", id);
    return this.get(id);
  }
}
