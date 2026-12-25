// Structured Knowledge Facts (clean-room Kwant knowledge_facts + fact_evidence + fact_disputes).
// Supports scoped facts (bot|team|space|agency), provenance trust (person|bot|outside),
// citations, evidence excerpts, proposal/confirmation workflow, and automated contradiction/dispute detection.
import { newId, nowIso, clamp } from '../core/util.js';

export const FACT_SCOPES = Object.freeze(['bot', 'team', 'space', 'agency']);
export const FACT_TRUST = Object.freeze(['person', 'bot', 'outside']);

function extractNumbers(text) {
  const matches = String(text ?? '').replace(/(?<=\d),(?=\d{3}\b)/g, '').match(/-?\d+(?:\.\d+)?/g) || [];
  return matches.map((m) => Number(m)).filter(Number.isFinite);
}

const OPPOSITE_PAIRS = [
  ['true', 'false'],
  ['yes', 'no'],
  ['enabled', 'disabled'],
  ['enable', 'disable'],
  ['allowed', 'denied'],
  ['allow', 'deny'],
  ['active', 'inactive'],
  ['open', 'closed'],
  ['on', 'off'],
  ['always', 'never'],
  ['public', 'private'],
];

function detectContradiction(objA, objB) {
  const a = String(objA ?? '').trim();
  const b = String(objB ?? '').trim();
  if (!a || !b) return null;
  if (a.toLowerCase() === b.toLowerCase()) return null;

  const numsA = extractNumbers(a);
  const numsB = extractNumbers(b);
  if (numsA.length > 0 && numsB.length > 0) {
    const sameCount = numsA.length === numsB.length;
    const sameAll = sameCount && numsA.every((n, idx) => Math.abs(n - numsB[idx]) <= 1e-9);
    if (!sameAll) {
      return `numbers_differ (${numsA.join(', ')} vs ${numsB.join(', ')})`;
    }
  }

  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  for (const [p, q] of OPPOSITE_PAIRS) {
    if ((la === p && lb === q) || (la === q && lb === p)) {
      return `negation (${a} vs ${b})`;
    }
  }

  const stripNeg = (s) => s.replace(/^(?:not|no|never|is not|isn't|does not|doesn't|cannot|can't)\s+/i, '').trim();
  const isNeg = (s) => /^(?:not|no|never|is not|isn't|does not|doesn't|cannot|can't)\b/i.test(s);
  if (isNeg(la) !== isNeg(lb) && stripNeg(la) === stripNeg(lb)) {
    return `negation (${a} vs ${b})`;
  }

  if (/\bnot\b|\bnever\b|\bno\b/i.test(la) !== /\bnot\b|\bnever\b|\bno\b/i.test(lb)) {
    return `negation (${a} vs ${b})`;
  }

  return null;
}

export class KnowledgeFacts {
  constructor({ store, ledger = null, bus = null } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
  }

  propose({
    scope = 'team',
    scopeId = 'default',
    subject,
    predicate,
    object,
    confidence = 0.7,
    trust = 'bot',
    source = 'agent',
    provenance = {},
    citations = [],
    evidence = [],
    autoConfirm = false,
  }) {
    if (!FACT_SCOPES.includes(scope)) throw new Error(`Invalid fact scope: ${scope}`);
    if (!FACT_TRUST.includes(trust)) throw new Error(`Invalid fact trust: ${trust}`);
    const subj = String(subject ?? '').trim();
    const pred = String(predicate ?? '').trim();
    const obj = String(object ?? '').trim();
    if (!subj || !pred || !obj) throw new Error('subject, predicate, and object are required');

    const id = newId('fct');
    const now = nowIso();
    const existing = this.store.all(
      `SELECT * FROM knowledge_facts WHERE scope = ? AND scope_id = ? AND LOWER(subject) = LOWER(?) AND LOWER(predicate) = LOWER(?) AND status IN ('proposed', 'confirmed')`,
      scope, String(scopeId), subj, pred,
    );

    const disputes = [];
    for (const prev of existing) {
      const reason = detectContradiction(prev.object, obj);
      if (reason) {
        const disp = {
          id: newId('dsp'),
          fact_a: prev.id,
          fact_b: id,
          reason,
          status: 'open',
          created: now,
        };
        disputes.push(disp);
      }
    }

    const initialStatus = disputes.length > 0 ? 'disputed' : ((trust === 'person' || autoConfirm) ? 'confirmed' : 'proposed');
    this.store.tx(() => {
      this.store.run(
        `INSERT INTO knowledge_facts (id, scope, scope_id, subject, predicate, object, confidence, trust, source, provenance_json, citations_json, status, created, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, scope, String(scopeId), subj, pred, obj, clamp(confidence, 0, 1), trust, source,
        JSON.stringify(provenance || {}), JSON.stringify(citations || []), initialStatus, now, now,
      );
      for (const ev of (evidence || [])) {
        this.addEvidence(id, ev);
      }
      for (const disp of disputes) {
        this.store.run(
          'INSERT INTO fact_disputes (id, fact_a, fact_b, reason, status, created) VALUES (?, ?, ?, ?, ?, ?)',
          disp.id, disp.fact_a, disp.fact_b, disp.reason, disp.status, disp.created,
        );
      }
    });

    const fact = this.get(id);
    this.ledger?.append('fact.propose', { id, scope, subject: subj, predicate: pred, status: initialStatus, disputes: disputes.length }, source || 'agent');
    this.bus?.publish('fact.propose', { fact, disputes });
    return { fact, disputes };
  }

  addCitation(factId, citation, actor = 'system') {
    const fact = this.get(factId);
    if (!fact) throw new Error(`fact ${factId} not found`);
    const value = String(citation || '').trim();
    if (!value) return fact;
    const citations = Array.isArray(fact.citations) ? [...fact.citations] : [];
    if (!citations.includes(value)) {
      citations.push(value);
      this.store.run('UPDATE knowledge_facts SET citations_json = ?, updated = ? WHERE id = ?', JSON.stringify(citations), nowIso(), factId);
      this.ledger?.append('fact.citation', { id: factId, citation: value }, actor);
    }
    return this.get(factId);
  }

  addEvidence(factId, { sourceType = 'document', sourceRef = null, excerpt = '' } = {}) {
    const evId = newId('fev');
    const created = nowIso();
    this.store.run(
      'INSERT INTO fact_evidence (id, fact_id, source_type, source_ref, excerpt, created) VALUES (?, ?, ?, ?, ?, ?)',
      evId, factId, sourceType, sourceRef, String(excerpt || ''), created,
    );
    return { id: evId, factId, sourceType, sourceRef, excerpt, created };
  }

  confirm(factId, by = 'person') {
    const res = this.store.run("UPDATE knowledge_facts SET status = 'confirmed', updated = ? WHERE id = ?", nowIso(), factId);
    if (!res.changes) throw new Error(`fact ${factId} not found`);
    this.ledger?.append('fact.confirm', { id: factId, by }, by);
    return this.get(factId);
  }

  reject(factId, by = 'person') {
    const res = this.store.run("UPDATE knowledge_facts SET status = 'rejected', updated = ? WHERE id = ?", nowIso(), factId);
    if (!res.changes) throw new Error(`fact ${factId} not found`);
    this.ledger?.append('fact.reject', { id: factId, by }, by);
    return this.get(factId);
  }

  get(factId) {
    const row = this.store.get('SELECT * FROM knowledge_facts WHERE id = ?', factId);
    if (!row) return null;
    const evidence = this.store.all('SELECT * FROM fact_evidence WHERE fact_id = ? ORDER BY created ASC', factId);
    return {
      ...row,
      provenance: JSON.parse(row.provenance_json || '{}'),
      citations: JSON.parse(row.citations_json || '[]'),
      evidence,
    };
  }

  query({ scope = null, scopeId = null, subject = null, predicate = null, status = null, limit = 100 } = {}) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    const rows = this.store.all(
      `SELECT * FROM knowledge_facts
       WHERE (? IS NULL OR scope = ?)
         AND (? IS NULL OR scope_id = ?)
         AND (? IS NULL OR LOWER(subject) = LOWER(?))
         AND (? IS NULL OR LOWER(predicate) = LOWER(?))
         AND (? IS NULL OR status = ?)
       ORDER BY updated DESC LIMIT ${lim}`,
      scope, scope, scopeId, scopeId, subject, subject, predicate, predicate, status, status,
    );
    return rows.map((r) => ({
      ...r,
      provenance: JSON.parse(r.provenance_json || '{}'),
      citations: JSON.parse(r.citations_json || '[]'),
    }));
  }

  listDisputes(status = 'open', limit = 100) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(
      `SELECT * FROM fact_disputes WHERE (? IS NULL OR status = ?) ORDER BY created DESC LIMIT ${lim}`,
      status, status,
    );
  }

  resolveDispute(disputeId, { winnerFactId = null, status = 'resolved', by = 'person' } = {}) {
    const disp = this.store.get('SELECT * FROM fact_disputes WHERE id = ?', disputeId);
    if (!disp) throw new Error(`dispute ${disputeId} not found`);
    const now = nowIso();
    this.store.tx(() => {
      this.store.run('UPDATE fact_disputes SET status = ? WHERE id = ?', status, disputeId);
      if (winnerFactId) {
        const loser = winnerFactId === disp.fact_a ? disp.fact_b : disp.fact_a;
        this.store.run("UPDATE knowledge_facts SET status = 'confirmed', updated = ? WHERE id = ?", now, winnerFactId);
        this.store.run("UPDATE knowledge_facts SET status = 'rejected', updated = ? WHERE id = ?", now, loser);
      }
    });
    this.ledger?.append('fact.resolve_dispute', { disputeId, winnerFactId, status }, by);
    return this.store.get('SELECT * FROM fact_disputes WHERE id = ?', disputeId);
  }
}
