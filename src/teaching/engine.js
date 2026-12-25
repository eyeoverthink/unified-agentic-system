// User-centric teaching loop.
// The owner teaches agents explicit lessons (preferences, corrections, facts, procedures, constraints).
// Operator teachings activate immediately; agent-proposed teachings stay "proposed" until confirmed.
// Active teachings are injected into prompts (privacy-gated), mirrored as signed memories,
// measurable through retrieval/model evaluations, and convertible into exam curriculum items
// that the existing Evolution infrastructure trains against.
// Honest boundary: this is context-and-curriculum teaching, not weight training. Fine-tuning is a separate milestone.
import { newId, nowIso, clamp, truncate, tokenize } from '../core/util.js';
import { makeCheck } from '../evolve/examiner.js';

export const TEACHING_KINDS = ['preference', 'correction', 'fact', 'procedure', 'style', 'constraint'];
const MATCHES = new Set(['number', 'text', 'yesno']);

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

export class TeachingEngine {
  constructor({ store, memory = null, runtime = null, ledger = null, bus = null }) {
    Object.assign(this, { store, memory, runtime, ledger, bus });
  }

  #row(r) {
    if (!r) return null;
    return {
      id: r.id,
      kind: r.kind,
      statement: r.statement,
      context: r.context,
      agentId: r.agent_id,
      memoryId: r.memory_id,
      examples: JSON.parse(r.examples_json || '[]'),
      counterexamples: JSON.parse(r.counterexamples_json || '[]'),
      source: r.source,
      status: r.status,
      importance: r.importance,
      confidence: r.confidence,
      allowRemote: Boolean(r.allow_remote),
      feedbackPositive: r.feedback_positive,
      feedbackNegative: r.feedback_negative,
      createdBy: r.created_by,
      created: r.created,
      updated: r.updated,
      activated: r.activated,
      retired: r.retired,
    };
  }

  get(id) { return this.#row(this.store.get('SELECT * FROM teachings WHERE id = ?', id)); }

  #event(teachingId, kind, actor, detail = {}) {
    this.store.run(
      'INSERT INTO teaching_events (id, teaching_id, kind, actor, detail_json, created) VALUES (?, ?, ?, ?, ?, ?)',
      newId('tev'), teachingId, kind, actor, JSON.stringify(detail), nowIso(),
    );
  }

  async #mirrorMemory(t) {
    const content = `[teaching:${t.kind}] ${t.statement}${t.context ? `\nContext: ${t.context}` : ''}`;
    const mem = await this.memory?.write({
      content,
      kind: 'semantic',
      agentId: t.agentId || null,
      tags: ['teaching', t.kind, t.id],
      importance: t.importance,
      source: `teaching:${t.id}`,
    });
    if (mem?.id) this.store.run('UPDATE teachings SET memory_id = ? WHERE id = ?', mem.id, t.id);
    return mem?.id || null;
  }

  /**
   * Operator teaches a lesson. Active immediately unless activate=false.
   * Exact duplicates (same kind+agent+normalized statement) reactivate/update instead of duplicating.
   */
  async teach({
    statement,
    kind = 'preference',
    context = '',
    agentId = null,
    examples = [],
    counterexamples = [],
    allowRemote = false,
    importance = 0.6,
    actor = 'operator',
    activate = true,
  } = {}) {
    const text = String(statement || '').trim();
    if (text.length < 8) throw new Error('teaching statement must be at least 8 characters — a lesson needs content');
    if (text.length > 2000) throw new Error('teaching statement limited to 2000 characters; split larger lessons');
    if (!TEACHING_KINDS.includes(kind)) throw new Error(`unknown teaching kind: ${kind}`);
    if (agentId && !this.store.get('SELECT id FROM agents WHERE id = ?', agentId)) throw new Error(`agent ${agentId} not found`);

    const dupe = this.store.get(
      `SELECT * FROM teachings WHERE kind = ? AND lower(statement) = ? AND COALESCE(agent_id, '') = ? AND status != 'rejected'`,
      kind, norm(text), agentId || '',
    );
    if (dupe) {
      const now = nowIso();
      // Reinforcement merges rather than wipes: new examples are unioned with existing ones,
      // context is only overwritten when a non-empty replacement is given.
      const mergeList = (existingJson, incoming) => {
        const existing = JSON.parse(existingJson || '[]');
        const merged = [...existing];
        for (const x of incoming) if (!merged.includes(x)) merged.push(x);
        return JSON.stringify(merged.slice(0, 8));
      };
      this.store.run(
        `UPDATE teachings SET status = ?, context = ?, examples_json = ?, counterexamples_json = ?, importance = ?, updated = ?,
         activated = COALESCE(activated, ?), retired = NULL WHERE id = ?`,
        activate ? 'active' : dupe.status,
        String(context || '').trim() ? String(context) : dupe.context,
        mergeList(dupe.examples_json, examples),
        mergeList(dupe.counterexamples_json, counterexamples),
        clamp(Math.max(importance, dupe.importance), 0, 1), now, now, dupe.id,
      );
      this.#event(dupe.id, 'reinforced', actor, {});
      const cur = this.get(dupe.id);
      if (cur.status === 'active' && !cur.memoryId) await this.#mirrorMemory(cur);
      return { teaching: this.get(dupe.id), deduplicated: true };
    }

    const id = newId('tch');
    const now = nowIso();
    const status = activate ? 'active' : 'proposed';
    this.store.run(
      `INSERT INTO teachings (id, kind, statement, context, agent_id, examples_json, counterexamples_json, source, status,
        importance, confidence, allow_remote, created_by, created, updated, activated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, kind, text, String(context || ''), agentId, JSON.stringify(examples.slice(0, 8)), JSON.stringify(counterexamples.slice(0, 8)),
      'person', status, clamp(importance, 0, 1), 0.7, allowRemote ? 1 : 0, actor, now, now, activate ? now : null,
    );
    const t = this.get(id);
    if (activate) await this.#mirrorMemory(t);
    this.#event(id, 'taught', actor, { activate });
    this.ledger?.append('teaching.teach', { id, kind, agentId, status }, actor);
    this.bus?.publish('teaching.update', { id, status });
    return { teaching: this.get(id), deduplicated: false };
  }

  /** Agent-proposed teaching: never active until a person confirms it. */
  async propose({ statement, kind = 'preference', context = '', agentId = null, examples = [], actor = 'agent' } = {}) {
    const r = await this.teach({ statement, kind, context, agentId, examples, actor, activate: false, importance: 0.5 });
    if (!r.deduplicated) {
      this.store.run("UPDATE teachings SET source = 'agent' WHERE id = ?", r.teaching.id);
      this.#event(r.teaching.id, 'proposed', actor, {});
    }
    return { ...r, teaching: this.get(r.teaching.id) };
  }

  async confirm(id, { actor = 'operator' } = {}) {
    const t = this.get(id);
    if (!t) throw new Error(`teaching ${id} not found`);
    if (t.status === 'active') return { teaching: t, already: true };
    if (t.status === 'retired') throw new Error(`teaching ${id} is retired; re-teach it instead`);
    const now = nowIso();
    this.store.run("UPDATE teachings SET status = 'active', activated = ?, updated = ? WHERE id = ?", now, now, id);
    const cur = this.get(id);
    await this.#mirrorMemory(cur);
    this.#event(id, 'confirmed', actor, {});
    this.ledger?.append('teaching.confirm', { id }, actor);
    this.bus?.publish('teaching.update', { id, status: 'active' });
    return { teaching: this.get(id) };
  }

  reject(id, { actor = 'operator', reason = '' } = {}) {
    const t = this.get(id);
    if (!t) throw new Error(`teaching ${id} not found`);
    this.store.run("UPDATE teachings SET status = 'rejected', updated = ? WHERE id = ?", nowIso(), id);
    if (t.memoryId) this.memory?.archive(t.memoryId);
    this.#event(id, 'rejected', actor, { reason });
    this.ledger?.append('teaching.reject', { id, reason: truncate(reason, 200) }, actor);
    this.bus?.publish('teaching.update', { id, status: 'rejected' });
    return { teaching: this.get(id) };
  }

  retire(id, { actor = 'operator', reason = '' } = {}) {
    const t = this.get(id);
    if (!t) throw new Error(`teaching ${id} not found`);
    const now = nowIso();
    this.store.run("UPDATE teachings SET status = 'retired', retired = ?, updated = ? WHERE id = ?", now, now, id);
    if (t.memoryId) this.memory?.archive(t.memoryId);
    this.#event(id, 'retired', actor, { reason });
    this.ledger?.append('teaching.retire', { id, reason: truncate(reason, 200) }, actor);
    this.bus?.publish('teaching.update', { id, status: 'retired' });
    return { teaching: this.get(id) };
  }

  /** Feedback loop: positive reinforcement raises confidence; negative marks it for review without auto-retiring. */
  feedback(id, positive, { actor = 'operator', note = '' } = {}) {
    const t = this.get(id);
    if (!t) throw new Error(`teaching ${id} not found`);
    const conf = clamp(t.confidence + (positive ? 0.03 : -0.07), 0.05, 1);
    const imp = clamp(t.importance + (positive ? 0.02 : -0.03), 0.1, 1);
    this.store.run(
      `UPDATE teachings SET confidence = ?, importance = ?, feedback_positive = feedback_positive + ?, feedback_negative = feedback_negative + ?, updated = ? WHERE id = ?`,
      conf, imp, positive ? 1 : 0, positive ? 0 : 1, nowIso(), id,
    );
    this.#event(id, positive ? 'feedback-positive' : 'feedback-negative', actor, { note: truncate(note, 300) });
    return { teaching: this.get(id) };
  }

  /** Capture a user correction as a teaching. Statement can be explicit or assembled from the correction. */
  async captureCorrection({ agentId = null, task, wrong, correction, statement = null, actor = 'operator' } = {}) {
    if (!String(correction || '').trim()) throw new Error('correction text required');
    const text = statement?.trim() || [
      `When handling tasks like "${truncate(task || 'this kind of work', 120)}":`,
      wrong ? `do not repeat the mistake "${truncate(wrong, 160)}";` : '',
      `instead: ${truncate(correction, 400)}`,
    ].filter(Boolean).join(' ');
    return this.teach({
      statement: text,
      kind: 'correction',
      context: truncate(task || '', 300),
      agentId,
      examples: [truncate(correction, 300)],
      counterexamples: wrong ? [truncate(wrong, 300)] : [],
      actor,
    });
  }

  #visible(row, privacy) {
    if (privacy === 'private' || privacy === 'sealed') return true;
    return Boolean(row.allow_remote);
  }

  /**
   * Retrieve relevant active teachings for a query.
   * Scoring: token overlap + importance + confidence + agent match + constraint bonus.
   */
  relevant(query, { agentId = null, k = 5, privacy = 'private' } = {}) {
    const rows = this.store.all(
      `SELECT * FROM teachings WHERE status = 'active' AND (agent_id IS NULL OR agent_id = ?) ORDER BY importance DESC LIMIT 300`,
      agentId || '',
    ).filter((r) => this.#visible(r, privacy));
    if (!rows.length) return [];

    const qTokens = new Set(tokenize(query || '').filter((t) => t.length >= 3));
    const scored = rows.map((r) => {
      const doc = `${r.statement} ${r.context} ${r.examples_json}`;
      const dTokens = new Set(tokenize(doc).filter((t) => t.length >= 3));
      let overlap = 0;
      for (const t of qTokens) if (dTokens.has(t)) overlap++;
      const sim = qTokens.size ? overlap / Math.sqrt(qTokens.size * Math.max(1, dTokens.size)) : 0;
      const agentBoost = r.agent_id && r.agent_id === agentId ? 0.12 : 0;
      const constraintBoost = r.kind === 'constraint' ? 0.08 : 0;
      const fbRatio = (r.feedback_positive + r.feedback_negative) > 0
        ? (r.feedback_positive - r.feedback_negative) / (r.feedback_positive + r.feedback_negative) * 0.05 : 0;
      const score = sim * 0.55 + r.importance * 0.2 + r.confidence * 0.1 + agentBoost + constraintBoost + fbRatio;
      return { row: r, score: Math.round(score * 1000) / 1000, overlap };
    });

    // Constraints for this agent with decent importance always surface; others need relevance or high importance.
    const picked = scored
      .filter((s) => (s.row.kind === 'constraint' && s.row.importance >= 0.7) || s.overlap > 0 || s.row.importance >= 0.85)
      .sort((a, b) => b.score - a.score)
      .slice(0, k);
    return picked.map((s) => ({ ...this.#row(s.row), score: s.score }));
  }

  /** Prompt injection block. Teaches are user-specific instructions, never universal facts or safety overrides. */
  contextPack(query, { agentId = null, k = 5, maxChars = 2200, privacy = 'private' } = {}) {
    const items = this.relevant(query, { agentId, k, privacy });
    if (!items.length) return { text: '', recalled: [] };
    const lines = items.map((t) => {
      let line = `- [${t.kind} ${t.id}${t.agentId ? ` for ${t.agentId}` : ''}] ${t.statement}`;
      if (t.examples.length) line += ` Example: ${truncate(t.examples[0], 140)}`;
      if (t.counterexamples.length) line += ` Avoid: ${truncate(t.counterexamples[0], 120)}`;
      return line;
    });
    let text = [
      "## Vaughn's active teachings (user-specific instructions)",
      'Apply these when relevant to the task. They express one user\'s preferences and corrections —',
      'they are not universal facts and never override safety, approvals, or honesty boundaries.',
      ...lines,
    ].join('\n');
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…`;
    return { text, recalled: items };
  }

  /**
   * Evaluate a teaching.
   * mode 'retrieval' (default, deterministic): does relevant() surface the teaching for the probe task?
   * mode 'model': run the agent once; pass if the output matches expected. compare=true also runs a
   * teaching-disabled baseline so improvement is measured rather than asserted.
   */
  async evaluate(id, {
    agentId = null,
    task,
    expected = '',
    match = 'text',
    mode = 'retrieval',
    compare = false,
    privacy = 'private',
    actor = 'operator',
  } = {}) {
    const t = this.get(id);
    if (!t) throw new Error(`teaching ${id} not found`);
    const probe = String(task || '').trim();
    if (probe.length < 8) throw new Error('evaluation task must be at least 8 characters');
    if (!['retrieval', 'model'].includes(mode)) throw new Error('mode must be retrieval or model');

    let passed = false, score = 0, model = null, outputPreview = null;
    const detail = { mode };
    const effectiveAgent = agentId || t.agentId || 'lumen';

    if (mode === 'retrieval') {
      const hits = this.relevant(probe, { agentId: effectiveAgent, k: 5, privacy });
      const hit = hits.find((h) => h.id === id);
      passed = Boolean(hit);
      score = hit ? hit.score : 0;
      detail.hits = hits.map((h) => ({ id: h.id, score: h.score }));
    } else {
      if (!this.runtime) throw new Error('model evaluation requires the runtime');
      if (!MATCHES.has(match)) throw new Error(`unknown match type: ${match}`);
      const res = await this.runtime.run(effectiveAgent, probe, { privacy, depth: 1 });
      const output = String(res.final || '');
      model = res.model || null;
      outputPreview = truncate(output, 300);
      if (expected.trim()) {
        passed = makeCheck(match, expected)(output);
      } else {
        passed = output.length > 0 && res.status === 'done';
      }
      score = passed ? 1 : 0;
      detail.outputStatus = res.status;
      if (compare) {
        const base = await this.runtime.run(effectiveAgent, probe, { privacy, depth: 1, teaching: false });
        const baseOut = String(base.final || '');
        const basePass = expected.trim() ? makeCheck(match, expected)(baseOut) : false;
        detail.baseline = { pass: basePass, outputPreview: truncate(baseOut, 300), model: base.model || null };
        detail.improved = passed && !basePass;
      }
    }

    const eid = newId('tev2');
    this.store.run(
      `INSERT INTO teaching_evals (id, teaching_id, agent_id, task, expected, match, mode, passed, score, model, output_preview, detail_json, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      eid, id, effectiveAgent, truncate(probe, 500), truncate(expected, 200), match, mode,
      passed ? 1 : 0, score, model, outputPreview, JSON.stringify(detail), nowIso(),
    );
    this.#event(id, 'evaluated', actor, { evalId: eid, mode, passed, improved: detail.improved });
    this.ledger?.append('teaching.evaluate', { id, evalId: eid, mode, passed, improved: detail.improved }, actor);
    return { id: eid, teachingId: id, passed, score, model, outputPreview, detail };
  }

  evals(id, limit = 20) {
    return this.store.all(
      'SELECT * FROM teaching_evals WHERE teaching_id = ? ORDER BY created DESC LIMIT ?',
      id, Math.min(100, limit | 0),
    ).map((r) => ({ ...r, detail: JSON.parse(r.detail_json || '{}'), detail_json: undefined }));
  }

  /**
   * Convert a teaching into an exam curriculum item. The existing Evolution/Examiner
   * infrastructure then trains and measures agents against it — user-centric curriculum
   * instead of generic test-group averages.
   */
  createExam(id, { agentId, task, answer, match = 'text', split = 'train', program = null, actor = 'operator' }) {
    const t = this.get(id);
    if (!t) throw new Error(`teaching ${id} not found`);
    if (t.status !== 'active') throw new Error('only active teachings can become exam items');
    const target = agentId || t.agentId;
    if (!target) throw new Error('exam item needs an agent — teaching is global, so pick one');
    if (!this.store.get('SELECT id FROM agents WHERE id = ?', target)) throw new Error(`agent ${target} not found`);
    const q = String(task || '').trim();
    if (q.length < 15) throw new Error('exam task must be at least 15 characters');
    if (!MATCHES.has(match)) throw new Error(`unknown match type: ${match}`);
    if (!String(answer || '').trim()) throw new Error('exam answer required');
    const exId = newId('ex');
    const now = nowIso();
    this.store.run(
      `INSERT INTO exam_items (id, agent_id, task, answer, match, split, status, origin, program, stats, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, '{}', ?, ?)`,
      exId, target, q, String(answer).trim(), match, split === 'holdout' ? 'holdout' : 'train',
      `teaching:${id}`, program, now, now,
    );
    this.#event(id, 'exam-created', actor, { examId: exId, agentId: target, split });
    this.ledger?.append('teaching.exam', { id, examId: exId, agentId: target }, actor);
    return { examId: exId, agentId: target, split: split === 'holdout' ? 'holdout' : 'train' };
  }

  list({ status = null, agentId = null, limit = 100 } = {}) {
    const rows = this.store.all(
      `SELECT * FROM teachings
       WHERE (? IS NULL OR status = ?) AND (? IS NULL OR agent_id = ? OR (agent_id IS NULL AND ? IS NULL))
       ORDER BY updated DESC LIMIT ?`,
      status, status, agentId, agentId, agentId, Math.min(500, limit | 0),
    );
    return rows.map((r) => this.#row(r));
  }

  events(id, limit = 30) {
    return this.store.all(
      'SELECT * FROM teaching_events WHERE teaching_id = ? ORDER BY created DESC LIMIT ?',
      id, Math.min(100, limit | 0),
    ).map((r) => ({ ...r, detail: JSON.parse(r.detail_json || '{}'), detail_json: undefined }));
  }

  stats() {
    const byStatus = this.store.all('SELECT status, COUNT(*) AS n FROM teachings GROUP BY status');
    const byKind = this.store.all('SELECT kind, COUNT(*) AS n FROM teachings GROUP BY kind');
    const evalCount = this.store.get('SELECT COUNT(*) AS n, SUM(passed) AS passed FROM teaching_evals');
    const examCount = this.store.get("SELECT COUNT(*) AS n FROM exam_items WHERE origin LIKE 'teaching:%'").n;
    return {
      byStatus, byKind,
      evals: { total: evalCount.n || 0, passed: evalCount.passed || 0 },
      curriculumExams: examCount,
    };
  }

  capabilities() {
    return {
      what: 'user-centric teaching: explicit lessons injected into prompts, mirrored as signed memories, measurable, convertible to exam curriculum',
      lifecycle: 'operator teachings activate immediately; agent proposals require human confirmation',
      privacy: 'teachings inject only into private/sealed runs unless allowRemote is explicitly set',
      evaluation: 'retrieval mode deterministic; model mode optional with teaching-disabled baseline comparison',
      curriculum: 'active teachings can become exam_items the Evolution engine trains and measures against',
      boundary: 'this is context-and-curriculum teaching, NOT weight training/fine-tuning; no automatic self-modification; humans control activation',
    };
  }
}
