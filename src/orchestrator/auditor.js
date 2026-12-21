// Adversarial Swarm Auditor: assigns challenger_agent !== owner_agent on high_impact,
// low_confidence, or manual triggers; produces task_audits + evidenced risks + rebuttal resolution.
import { newId, nowIso, extractJson, truncate } from '../core/util.js';

export const AUDIT_TRIGGERS = Object.freeze(['high_impact', 'low_confidence', 'manual']);
export const AUDIT_STATUSES = Object.freeze(['open', 'rebutted', 'confirmed', 'dismissed', 'resolved']);
const FALLBACK_CHALLENGERS = ['solon', 'sentinel', 'tycho', 'ariadne', 'spearhead', 'forge_keeper'];

export class Auditor {
  constructor({ store, router = null, agents = null, ledger = null, bus = null } = {}) {
    this.store = store;
    this.router = router;
    this.agents = agents;
    this.ledger = ledger;
    this.bus = bus;
  }

  shouldAudit({ riskTier = 'normal', confidence = 1, manual = false, lowConfidenceThreshold = 0.65 } = {}) {
    if (manual) return { audit: true, triggerReason: 'manual' };
    if (['high', 'critical', 'high_impact'].includes(String(riskTier).toLowerCase())) {
      return { audit: true, triggerReason: 'high_impact' };
    }
    if (Number.isFinite(Number(confidence)) && Number(confidence) < lowConfidenceThreshold) {
      return { audit: true, triggerReason: 'low_confidence' };
    }
    return { audit: false, triggerReason: null };
  }

  pickChallenger(ownerAgent, preferredChallenger = null) {
    const owner = String(ownerAgent || '').trim();
    if (preferredChallenger && preferredChallenger !== owner) return preferredChallenger;
    const pool = this.agents?.list
      ? this.agents.list().filter((a) => a.enabled !== false && a.id !== owner).map((a) => a.id)
      : [];
    const candidates = [...new Set([...pool, ...FALLBACK_CHALLENGERS])].filter((id) => id && id !== owner);
    if (!candidates.length) throw new Error(`Cannot assign challenger !== owner (${owner})`);
    // Prefer security/critic challengers first
    for (const pref of ['sentinel', 'solon', 'tycho']) {
      if (candidates.includes(pref)) return pref;
    }
    return candidates[0];
  }

  async audit({
    taskId,
    missionId = null,
    ownerAgent,
    challengerAgent = null,
    triggerReason = 'manual',
    output = '',
    instructions = '',
    evidence = '',
  }) {
    if (!taskId) throw new Error('taskId is required');
    if (!ownerAgent) throw new Error('ownerAgent is required');
    const trigger = AUDIT_TRIGGERS.includes(triggerReason) ? triggerReason : 'manual';
    const challenger = this.pickChallenger(ownerAgent, challengerAgent);
    if (challenger === ownerAgent) throw new Error('challenger_agent must differ from owner_agent');

    let risks = [];
    if (this.router?.chat) {
      try {
        const res = await this.router.chat({
          role: 'critic',
          json: true,
          temperature: 0.2,
          maxTokens: 900,
          messages: [
            { role: 'system', content: `You are ${challenger}, an adversarial auditor challenging work produced by ${ownerAgent}. Find evidenced risks, edge cases, or unverified claims. Reply with JSON only.` },
            { role: 'user', content: `Task: ${instructions || taskId}\n\nSubmitted output:\n${truncate(output, 4000)}\n\nEvidence:\n${truncate(evidence || '(none)', 1500)}\n\nReturn {"risks": [{"severity": "low|medium|high|critical", "title": "...", "evidence": "...", "mitigation": "..."}]}` },
          ],
        });
        const parsed = extractJson(res.text);
        if (Array.isArray(parsed?.risks)) {
          risks = parsed.risks.slice(0, 12).map((r, i) => ({
            id: r.id || `risk_${i + 1}`,
            severity: ['low', 'medium', 'high', 'critical'].includes(r.severity) ? r.severity : 'medium',
            title: String(r.title || 'Unspecified risk').slice(0, 200),
            evidence: String(r.evidence || 'No direct evidence provided').slice(0, 600),
            mitigation: String(r.mitigation || '').slice(0, 400),
          }));
        }
      } catch {
        // Fall back to deterministic structural checks below
      }
    }

    if (risks.length === 0) {
      risks = this.#heuristicRisks({ output, evidence, triggerReason: trigger });
    }

    const id = newId('aud');
    const created = nowIso();
    this.store.run(
      `INSERT INTO task_audits (id, task_id, mission_id, trigger_reason, owner_agent, challenger_agent, risks_json, rebuttal, status, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'open', ?)`,
      id, taskId, missionId, trigger, ownerAgent, challenger, JSON.stringify(risks), created,
    );
    this.ledger?.append('audit.create', { id, taskId, missionId, ownerAgent, challenger, trigger, riskCount: risks.length }, challenger);
    this.bus?.publish('audit.create', { id, taskId, missionId, ownerAgent, challenger, trigger, risks });
    return this.get(id);
  }

  #heuristicRisks({ output, evidence, triggerReason }) {
    const out = String(output || '');
    const ev = String(evidence || '');
    const risks = [];
    if (!out.trim()) {
      risks.push({ id: 'risk_empty', severity: 'high', title: 'Empty task output', evidence: 'output length is 0', mitigation: 'Re-run task and provide verifiable output' });
    }
    if (!ev.trim() && triggerReason === 'high_impact') {
      risks.push({ id: 'risk_no_evidence', severity: 'high', title: 'High-impact change lacks tool/test evidence', evidence: 'no tool or check evidence recorded', mitigation: 'Attach command or file_sha256 verifier evidence' });
    }
    if (/\b(TODO|FIXME|placeholder|stub|mock)\b/i.test(out)) {
      risks.push({ id: 'risk_placeholder', severity: 'medium', title: 'Potential incomplete placeholder marker detected', evidence: truncate(out.match(/.{0,30}\b(TODO|FIXME|placeholder|stub|mock)\b.{0,30}/i)?.[0] || '', 120), mitigation: 'Replace placeholders with concrete implementation' });
    }
    if (risks.length === 0) {
      risks.push({ id: 'risk_review', severity: 'low', title: `Adversarial check triggered (${triggerReason})`, evidence: `output chars=${out.length}`, mitigation: 'Verify edge cases before promotion' });
    }
    return risks;
  }

  submitRebuttal(auditId, rebuttal, { resolve = false, status = null, by = null } = {}) {
    const audit = this.get(auditId);
    if (!audit) throw new Error(`audit ${auditId} not found`);
    const nextStatus = status && AUDIT_STATUSES.includes(status)
      ? status
      : (resolve ? 'resolved' : 'rebutted');
    this.store.run('UPDATE task_audits SET rebuttal = ?, status = ? WHERE id = ?', String(rebuttal || '').slice(0, 4000), nextStatus, auditId);
    this.ledger?.append('audit.rebuttal', { id: auditId, taskId: audit.task_id, status: nextStatus }, by || audit.owner_agent);
    this.bus?.publish('audit.rebuttal', { id: auditId, taskId: audit.task_id, status: nextStatus });
    return this.get(auditId);
  }

  resolve(auditId, { status = 'resolved', resolution = null, by = 'solon' } = {}) {
    const audit = this.get(auditId);
    if (!audit) throw new Error(`audit ${auditId} not found`);
    if (!AUDIT_STATUSES.includes(status)) throw new Error(`Invalid audit status: ${status}`);
    const rebuttal = resolution !== null ? String(resolution).slice(0, 4000) : audit.rebuttal;
    this.store.run('UPDATE task_audits SET status = ?, rebuttal = ? WHERE id = ?', status, rebuttal, auditId);
    this.ledger?.append('audit.resolve', { id: auditId, taskId: audit.task_id, status }, by);
    this.bus?.publish('audit.resolve', { id: auditId, taskId: audit.task_id, status });
    return this.get(auditId);
  }

  get(id) {
    const row = this.store.get('SELECT * FROM task_audits WHERE id = ?', id);
    if (!row) return null;
    return { ...row, risks: JSON.parse(row.risks_json || '[]') };
  }

  list({ taskId = null, missionId = null, status = null, limit = 100 } = {}) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    const rows = this.store.all(
      `SELECT * FROM task_audits
       WHERE (? IS NULL OR task_id = ?)
         AND (? IS NULL OR mission_id = ?)
         AND (? IS NULL OR status = ?)
       ORDER BY created DESC LIMIT ${lim}`,
      taskId, taskId, missionId, missionId, status, status,
    );
    return rows.map((r) => ({ ...r, risks: JSON.parse(r.risks_json || '[]') }));
  }
}
