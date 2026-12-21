// Red Queen exams: the test evolves with the agents.
// Imports runSandboxedJs solely from ../core/sandbox-js.js (M1).
import { newId, nowIso, sha256 } from '../core/util.js';
import { runSandboxedJs } from '../core/sandbox-js.js';

const MATCHES = new Set(['number', 'text', 'yesno']);

export function makeCheck(match, answer) {
  const a = String(answer).trim();
  if (match === 'number') {
    const want = Number(a);
    return (resp) => {
      const nums = String(resp).replace(/(?<=\d),(?=\d{3}\b)/g, '').match(/-?\d+(?:\.\d+)?/g) || [];
      return nums.some((n) => {
        const v = Number(n), dec = (n.split('.')[1] || '').length;
        if (Math.abs(v - want) <= Math.max(1e-9, Math.abs(want) * 1e-9)) return true;
        return dec >= 2 && Math.abs(Number(want.toFixed(dec)) - v) < 10 ** -(dec + 1);
      });
    };
  }
  if (match === 'yesno') {
    const yes = /^y/i.test(a);
    return (resp) => {
      const s = String(resp).trim().toLowerCase();
      const y = /\byes\b/.test(s), n = /\bno\b/.test(s);
      return yes ? y && !/^\W*no\b/.test(s) : n && !/^\W*yes\b/.test(s);
    };
  }
  const esc = a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, 'iu');
  return (resp) => re.test(String(resp));
}

export function answerKey(match, stdout) {
  const lines = String(stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
  if (lines.length !== 1) return null;
  const v = lines[0].trim();
  if (!v || v.length > 80) return null;
  if (match === 'number') return /^-?\d+(?:\.\d+)?$/.test(v) && Number.isFinite(Number(v)) ? String(Number(v)) : null;
  if (match === 'yesno') return /^(yes|no)$/i.test(v) ? v.toLowerCase() : null;
  return v.length >= 2 ? v : null;
}

const norm = (t) => String(t).toLowerCase().replace(/\s+/g, ' ').trim();

export function consistentAnswer(answers, key) {
  if (answers.length < 2) return null;
  const finalNumber = (a) => {
    const nums = String(a).replace(/(?<=\d),(?=\d{3}\b)/g, '').match(/-?\d+(?:\.\d+)?/g);
    return nums ? Number(nums.at(-1)) : null;
  };
  const vals = answers.map(finalNumber);
  if (vals.some((v) => v == null)) return null;
  if (!vals.every((v) => Math.abs(v - vals[0]) < 1e-9)) return null;
  return Math.abs(vals[0] - Number(key)) < 1e-9 ? null : String(vals[0]);
}

export function sameAnswer(match, a, b) {
  if (match === 'number') {
    const x = Number(a), y = Number(b);
    return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= Math.max(1e-6, Math.abs(x) * 1e-6);
  }
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

export class Examiner {
  constructor({ store, router, agents, bench, ledger, bus, sandbox = runSandboxedJs }) {
    Object.assign(this, { store, router, agents, bench, ledger, bus, sandbox });
  }

  list(agentId, status = null) {
    return this.store.all(`SELECT * FROM exam_items WHERE agent_id = ? ${status ? 'AND status = ?' : ''} ORDER BY created`, ...(status ? [agentId, status] : [agentId]))
      .map((r) => ({ ...r, stats: JSON.parse(r.stats || '{}') }));
  }

  items(agentId, split) {
    return this.list(agentId, 'active')
      .filter((r) => (split === 'holdout' ? r.split === 'holdout' : r.split !== 'holdout'))
      .map((r) => ({
        id: r.id,
        agent: agentId,
        category: 'exam',
        task: r.task,
        check: makeCheck(r.match, r.answer),
        ...(split === 'holdout' ? { split: 'holdout' } : {}),
      }));
  }

  async propose(agentId, { count = 6, signal } = {}) {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`agent ${agentId} not found`);
    count = Math.max(1, Math.min(12, count | 0));
    const known = this.list(agentId).map((r) => r.task);
    const res = await this.router.chat({
      role: 'reason',
      privacy: 'private',
      json: true,
      temperature: 0.8,
      maxTokens: 2400,
      signal,
      messages: [
        { role: 'system', content: 'You are an exam designer for AI agents. Write hard but fair questions with one short answer, and a small JS program that prints ONLY the answer with console.log. Reply with JSON only.' },
        { role: 'user', content: `Design ${count} new questions for ${agent.name} (${agent.role}: ${agent.description}).\nAvoid:\n${known.slice(-20).map((t) => `- ${t.slice(0, 140)}`).join('\n') || '- (none)'}\n\nReturn {"items":[{"task":"...","match":"number|yesno|text","program":"..."}]}` },
      ],
    });
    let proposed = [];
    try { proposed = JSON.parse(String(res.text).match(/\{[\s\S]*\}/)?.[0] || '{}').items || []; } catch { proposed = []; }
    const accepted = [], rejected = [];
    const seen = new Set(known.map(norm));
    for (const p of proposed.slice(0, count)) {
      const task = String(p?.task || '').trim(), match = String(p?.match || '').toLowerCase(), program = String(p?.program || '');
      if (task.length < 15 || task.length > 600 || !MATCHES.has(match) || !program.trim()) { rejected.push('malformed'); continue; }
      if (seen.has(norm(task))) { rejected.push('duplicate'); continue; }
      const run = await this.sandbox(program, { timeoutMs: 5000 });
      if (run.exitCode !== 0 || run.timedOut) { rejected.push('program failed'); continue; }
      const answer = answerKey(match, run.stdout);
      if (answer == null) { rejected.push('ambiguous output'); continue; }

      const keys = [{ by: `examiner:${res.model}`, answer }];
      const second = await this.#independentKey(task, match, signal, 'code');
      if (!second.error) keys.push({ by: `code:${second.model}`, answer: second.answer });
      let finalKey = null, verdict;
      if (second.error === 'ambiguous question') verdict = 'ambiguous question';
      else if (!second.error && sameAnswer(match, answer, second.answer)) { finalKey = answer; verdict = 'agreed (2/2)'; }
      else {
        const third = await this.#independentKey(task, match, signal, 'reason');
        if (third.error === 'ambiguous question') verdict = 'ambiguous question';
        else if (third.error) verdict = second.error ? 'second key failed' : 'keys disagree';
        else {
          keys.push({ by: `reason:${third.model}`, answer: third.answer });
          const agree = keys.filter((k) => sameAnswer(match, k.answer, third.answer));
          if (agree.length >= 2) { finalKey = third.answer; verdict = `majority (${agree.length}/${keys.length})`; }
          else verdict = 'keys disagree';
        }
      }
      const stats = { keyCheck: { verdict, keys } };
      if (finalKey == null) {
        rejected.push(verdict);
        this.store.run(
          'INSERT INTO exam_items (id, agent_id, task, answer, match, split, status, origin, program, stats, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          newId('ex'), agentId, task, String(answer), match, 'train', 'unverified', `examiner:${res.model}`, program, JSON.stringify(stats), nowIso(), nowIso(),
        );
        continue;
      }
      seen.add(norm(task));
      const id = newId('ex');
      this.store.run(
        'INSERT INTO exam_items (id, agent_id, task, answer, match, split, status, origin, program, stats, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id, agentId, task, finalKey, match, 'train', 'candidate', `examiner:${res.model}`, program, JSON.stringify(stats), nowIso(), nowIso(),
      );
      accepted.push({ id, task, answer: finalKey, match, verdict });
    }
    this.ledger?.append('exam.propose', { agentId, proposed: proposed.length, accepted: accepted.length, rejected }, 'examiner');
    this.bus?.publish('exam.propose', { agentId, accepted: accepted.length, rejected: rejected.length });
    return { accepted, rejected };
  }

  async #independentKey(task, match, signal, role = 'code') {
    let res;
    try {
      res = await this.router.chat({
        role,
        privacy: 'private',
        json: true,
        temperature: 0.1,
        maxTokens: 900,
        signal,
        messages: [
          { role: 'system', content: 'Verify exam answer keys. Write small JS printing ONLY the answer with console.log. Reply with JSON: {"ambiguous": false, "program": "..."}' },
          { role: 'user', content: `Question: ${task}\nAnswer type: ${match}` },
        ],
      });
    } catch { return { error: 'second key failed' }; }
    let parsed = {};
    try { parsed = JSON.parse(String(res.text).match(/\{[\s\S]*\}/)?.[0] || '{}'); } catch { return { error: 'second key failed' }; }
    if (parsed.ambiguous === true) return { error: 'ambiguous question' };
    if (!String(parsed.program || '').trim()) return { error: 'second key failed' };
    const run = await this.sandbox(String(parsed.program), { timeoutMs: 5000 });
    if (run.exitCode !== 0 || run.timedOut) return { error: 'second key failed' };
    const answer = answerKey(match, run.stdout);
    if (answer == null) return { error: 'second key failed' };
    return { answer, model: res.model };
  }

  async trial(agentId, { repeats = 3, low = 0.2, high = 0.8, signal, onProgress } = {}) {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`agent ${agentId} not found`);
    repeats = Math.max(2, Math.min(6, repeats | 0));
    const rows = [...this.list(agentId, 'candidate'), ...this.list(agentId, 'active')];
    const total = rows.length * repeats;
    let done = 0;
    const out = { admitted: [], rejected: [], retired: [], kept: [] };
    let holdoutTurn = this.list(agentId, 'active').filter((r) => r.split === 'holdout').length < this.list(agentId, 'active').filter((r) => r.split !== 'holdout').length;
    for (const row of rows) {
      const item = { id: row.id, agent: agentId, category: 'exam', task: row.task, check: makeCheck(row.match, row.answer) };
      let pass = 0, errors = 0;
      const answers = [];
      for (let r = 0; r < repeats; r++) {
        if (signal?.aborted) throw new Error('aborted');
        const res = await this.bench.runItem(item, { agentOverride: agent, signal, seed: 8000 + r + 1 });
        if (res.error) errors++; else if (res.pass) pass++;
        if (!res.error) answers.push(String(res.answer ?? ''));
        done++;
        onProgress?.({ agentId, generation: agent.generation || 0, phase: 'exam', done, total });
      }
      if (errors > repeats / 2) { out.kept.push({ id: row.id, reason: 'runs errored; not judged' }); continue; }
      const rate = Math.round((pass / Math.max(1, repeats - errors)) * 1000) / 1000;
      const stats = { ...row.stats, lastRate: rate, trials: (row.stats.trials || 0) + 1, lastTrial: nowIso() };
      let status = row.status, split = row.split;
      if (row.status === 'candidate') {
        if (rate > low && rate < high) {
          status = 'active';
          split = holdoutTurn ? 'holdout' : 'train';
          holdoutTurn = !holdoutTurn;
          out.admitted.push({ id: row.id, rate, split });
        } else {
          const dispute = rate === 0 && row.match === 'number' ? consistentAnswer(answers, row.answer) : null;
          if (dispute != null) {
            status = 'disputed';
            stats.agentAnswer = dispute;
            out.rejected.push({ id: row.id, rate, reason: `key disputed: the agent consistently answered ${dispute}` });
          } else {
            status = 'rejected';
            out.rejected.push({ id: row.id, rate, reason: rate >= high ? 'too easy (no signal)' : 'too hard (no signal)' });
          }
        }
      } else if (rate >= 0.999 && (row.stats.lastRate ?? 0) >= 0.999) {
        status = 'retired';
        out.retired.push({ id: row.id, reason: 'saturated twice in a row' });
      } else {
        out.kept.push({ id: row.id, rate });
      }
      this.store.run('UPDATE exam_items SET status = ?, split = ?, stats = ?, updated = ? WHERE id = ?', status, split, JSON.stringify(stats), nowIso(), row.id);
    }
    this.ledger?.append('exam.trial', { agentId, repeats, admitted: out.admitted, rejected: out.rejected.map((r) => ({ id: r.id, rate: r.rate })), retired: out.retired.map((r) => r.id) }, 'examiner');
    this.bus?.publish('exam.trial', { agentId, admitted: out.admitted.length, rejected: out.rejected.length, retired: out.retired.length });
    return out;
  }

  async cycle(agentId, { count = 6, repeats = 3, signal, onProgress } = {}) {
    const proposed = await this.propose(agentId, { count, signal });
    const trial = await this.trial(agentId, { repeats, signal, onProgress });
    return { agentId, proposed, trial, active: this.list(agentId, 'active').length };
  }
}
