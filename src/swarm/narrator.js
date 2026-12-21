// Swarm Narrator: validates untrusted view.json (64 KB cap, closed enums
// decision|failure|review|stuck|quota|error|fyi, seq <= head citation check,
// systemAttention from failed/stuck members) and sandboxed view.html CSP metadata.
import fs from 'node:fs';
import path from 'node:path';

export const VIEW_MAX_BYTES = 64 * 1024;
export const ATTENTION_KINDS = Object.freeze(['decision', 'failure', 'review', 'stuck', 'quota', 'error', 'fyi']);
export const DEFAULT_STUCK_MS = 10 * 60 * 1000;
export const DEFAULT_STEP_ERROR_SETTLE_MS = 60 * 1000;

const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;

export const VIEW_HTML_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "connect-src 'none'",
  "frame-ancestors 'none'",
].join('; ');

export function getViewCspMetadata() {
  return {
    sandbox: 'allow-scripts',
    csp: VIEW_HTML_CSP,
    maxBytes: VIEW_MAX_BYTES,
    headers: {
      'Content-Security-Policy': VIEW_HTML_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  };
}

function collectCitations(obj, out = []) {
  if (!obj || typeof obj !== 'object') return out;
  if (Array.isArray(obj)) {
    for (const item of obj) collectCitations(item, out);
    return out;
  }
  if (obj.seq !== undefined) out.push(obj.seq);
  if (Array.isArray(obj.refs)) out.push(...obj.refs);
  if (Array.isArray(obj.citations)) {
    for (const c of obj.citations) out.push(typeof c === 'object' && c !== null ? c.seq : c);
  }
  for (const key of ['attention', 'items', 'cards', 'sections', 'highlights', 'events']) {
    if (Array.isArray(obj[key])) collectCitations(obj[key], out);
  }
  return out;
}

function collectAttentionItems(obj) {
  const list = [];
  for (const key of ['attention', 'items', 'cards', 'highlights']) {
    if (Array.isArray(obj?.[key])) list.push(...obj[key]);
  }
  return list;
}

/**
 * Validate untrusted view.json against 64 KB cap, closed enum kinds, and seq <= headSeq citations.
 */
export function validateViewJson(rawOrObj, { headSeq = 0 } = {}) {
  const raw = typeof rawOrObj === 'string' ? rawOrObj : JSON.stringify(rawOrObj ?? null);
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes > VIEW_MAX_BYTES) {
    return { ok: false, error: `view.json exceeds ${VIEW_MAX_BYTES} byte limit (${bytes} bytes)`, bytes };
  }
  let parsed;
  try {
    parsed = typeof rawOrObj === 'string' ? JSON.parse(rawOrObj) : structuredClone(rawOrObj);
  } catch (err) {
    return { ok: false, error: `invalid JSON: ${err.message}`, bytes };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'view.json root must be a JSON object', bytes };
  }

  for (const item of collectAttentionItems(parsed)) {
    if (item && typeof item === 'object' && item.kind !== undefined) {
      if (!ATTENTION_KINDS.includes(item.kind)) {
        return { ok: false, error: `invalid attention kind "${item.kind}" (expected: ${ATTENTION_KINDS.join('|')})`, bytes };
      }
    }
  }

  if (parsed.kind !== undefined && !ATTENTION_KINDS.includes(parsed.kind)) {
    return { ok: false, error: `invalid root kind "${parsed.kind}"`, bytes };
  }

  const seqs = collectCitations(parsed);
  for (const s of seqs) {
    if (s === undefined || s === null) continue;
    const n = Number(s);
    if (!Number.isInteger(n) || n < 1 || n > Number(headSeq)) {
      return { ok: false, error: `invalid seq citation ${s} (head=${headSeq})`, bytes };
    }
  }

  return { ok: true, view: parsed, bytes, citationsChecked: seqs.length };
}

export function validateViewHtml(html) {
  const raw = String(html ?? '');
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes > VIEW_MAX_BYTES) {
    return { ok: false, error: `view.html exceeds ${VIEW_MAX_BYTES} byte limit (${bytes} bytes)`, bytes };
  }
  return { ok: true, html: raw, bytes, ...getViewCspMetadata() };
}

export function computeSystemAttention(members = [], { nowMs = Date.now(), stuckMs = DEFAULT_STUCK_MS, stepErrorSettleMs = DEFAULT_STEP_ERROR_SETTLE_MS } = {}) {
  const list = Array.isArray(members)
    ? members
    : Object.entries(members || {}).map(([name, m]) => ({ name, ...m }));

  const attention = [];
  for (const m of list) {
    const name = m.name || m.agent_id || 'member';
    const status = String(m.status || '').toLowerCase();
    const err = m.last_error ? String(m.last_error) : '';
    const lastStepMs = m.last_step_at ? Date.parse(m.last_step_at) : 0;
    const ageMs = lastStepMs ? Math.max(0, nowMs - lastStepMs) : 0;

    if (err && QUOTA_RE.test(err)) {
      attention.push({ kind: 'quota', member: name, summary: `${name} hit model/API quota`, detail: err });
      continue;
    }
    if (status === 'failed' || status === 'dead') {
      attention.push({ kind: 'failure', member: name, summary: `${name} failed`, detail: err || status });
      continue;
    }
    if (err && (status === 'error' || ageMs >= stepErrorSettleMs || !lastStepMs)) {
      attention.push({ kind: 'error', member: name, summary: `${name} stopped on an error`, detail: err });
      continue;
    }
    if (!m.in_wait && status === 'working' && lastStepMs && ageMs >= stuckMs) {
      attention.push({ kind: 'stuck', member: name, summary: `${name} has made no progress for ${Math.round(ageMs / 60000)}m`, detail: `last_step_at=${m.last_step_at}` });
    }
  }
  return attention;
}

export class Narrator {
  constructor({ dir = null, board = null } = {}) {
    this.dir = dir ? path.resolve(dir) : null;
    this.board = board;
    this._lastGoodView = null;
  }

  loadAndValidate({ headSeq = null, members = null, nowMs = Date.now() } = {}) {
    const head = headSeq !== null ? headSeq : (this.board?.headSeq?.() ?? 0);
    const rosterMembers = members !== null ? members : (this.board?.listMembers?.() ?? []);
    const systemAttention = computeSystemAttention(rosterMembers, { nowMs });
    const viewJsonPath = this.dir ? path.join(this.dir, 'view.json') : null;
    const viewHtmlPath = this.dir ? path.join(this.dir, 'view.html') : null;

    let viewResult = { ok: false, error: 'no view.json' };
    if (viewJsonPath && fs.existsSync(viewJsonPath)) {
      const stat = fs.statSync(viewJsonPath);
      if (stat.size > VIEW_MAX_BYTES) {
        viewResult = { ok: false, error: `view.json exceeds ${VIEW_MAX_BYTES} bytes (${stat.size})` };
      } else {
        viewResult = validateViewJson(fs.readFileSync(viewJsonPath, 'utf8'), { headSeq: head });
        if (viewResult.ok) this._lastGoodView = viewResult.view;
      }
    }

    let htmlMeta = getViewCspMetadata();
    let hasHtml = false;
    if (viewHtmlPath && fs.existsSync(viewHtmlPath)) {
      const stat = fs.statSync(viewHtmlPath);
      if (stat.size <= VIEW_MAX_BYTES) {
        hasHtml = true;
        htmlMeta = { ...htmlMeta, bytes: stat.size };
      }
    }

    return {
      ok: viewResult.ok,
      view: viewResult.ok ? viewResult.view : this._lastGoodView,
      error: viewResult.ok ? null : viewResult.error,
      systemAttention,
      hasHtml,
      htmlMeta,
      headSeq: head,
    };
  }

  writeView(viewObj, { headSeq = null } = {}) {
    const head = headSeq !== null ? headSeq : (this.board?.headSeq?.() ?? 0);
    const check = validateViewJson(viewObj, { headSeq: head });
    if (!check.ok) throw new Error(check.error);
    this._lastGoodView = check.view;
    if (this.dir) {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(path.join(this.dir, 'view.json'), JSON.stringify(check.view, null, 2));
    }
    return check;
  }

  writeViewHtml(html) {
    const check = validateViewHtml(html);
    if (!check.ok) throw new Error(check.error);
    if (this.dir) {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(path.join(this.dir, 'view.html'), check.html);
    }
    return check;
  }
}
