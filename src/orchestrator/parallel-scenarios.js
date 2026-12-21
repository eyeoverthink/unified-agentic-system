// Parallel Scenarios (pu_scenarios, pu_runs): multi-branch scenario runner for comparing
// competing prompts, strategies, or agent configs under a load profile.
import { newId, nowIso, errorMessage, Semaphore } from '../core/util.js';

export class ParallelScenarios {
  constructor({ store, runtime = null, router = null, ledger = null, bus = null } = {}) {
    this.store = store;
    this.runtime = runtime;
    this.router = router;
    this.ledger = ledger;
    this.bus = bus;
  }

  createScenario({ name, branches = [], loadProfile = {} } = {}) {
    if (!name || !String(name).trim()) throw new Error('scenario name is required');
    if (!Array.isArray(branches) || branches.length === 0) throw new Error('branches[] must be non-empty');
    const id = newId('pus');
    const created = nowIso();
    const normBranches = branches.map((b, i) => ({
      id: String(b.id || `branch_${i + 1}`),
      name: String(b.name || b.id || `Branch ${i + 1}`),
      agent: b.agent || 'lumen',
      prompt: String(b.prompt || ''),
      role: b.role || 'reason',
      privacy: b.privacy || 'normal',
      weight: Number.isFinite(Number(b.weight)) ? Number(b.weight) : 1,
      scoreHint: b.scoreHint,
      meta: b.meta || {},
    }));
    const profile = {
      concurrency: Math.max(1, Math.min(16, Number(loadProfile.concurrency) || 4)),
      iterations: Math.max(1, Math.min(20, Number(loadProfile.iterations) || 1)),
      timeoutMs: Math.max(500, Number(loadProfile.timeoutMs) || 30000),
    };
    this.store.run(
      'INSERT INTO pu_scenarios (id, name, branches_json, load_profile_json, created) VALUES (?, ?, ?, ?, ?)',
      id, String(name).trim(), JSON.stringify(normBranches), JSON.stringify(profile), created,
    );
    return this.getScenario(id);
  }

  getScenario(id) {
    const row = this.store.get('SELECT * FROM pu_scenarios WHERE id = ?', id);
    if (!row) return null;
    return {
      ...row,
      branches: JSON.parse(row.branches_json || '[]'),
      loadProfile: JSON.parse(row.load_profile_json || '{}'),
    };
  }

  listScenarios(limit = 100) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(`SELECT * FROM pu_scenarios ORDER BY created DESC LIMIT ${lim}`).map((r) => ({
      ...r,
      branches: JSON.parse(r.branches_json || '[]'),
      loadProfile: JSON.parse(r.load_profile_json || '{}'),
    }));
  }

  async runScenario(scenarioId, { input = '', evaluator = null, runner = null } = {}) {
    const scenario = this.getScenario(scenarioId);
    if (!scenario) throw new Error(`scenario ${scenarioId} not found`);
    const runId = newId('pur');
    const created = nowIso();
    this.store.run(
      "INSERT INTO pu_runs (id, scenario_id, results_json, winner, status, created, finished) VALUES (?, ?, '{}', NULL, 'running', ?, NULL)",
      runId, scenarioId, created,
    );

    const gate = new Semaphore(scenario.loadProfile.concurrency || 4);
    const iterations = scenario.loadProfile.iterations || 1;
    const branchResults = await Promise.all(scenario.branches.map((branch) => gate.run(async () => {
      const iterResults = [];
      for (let iter = 0; iter < iterations; iter++) {
        const t0 = Date.now();
        try {
          let output = '';
          let score = null;
          if (typeof runner === 'function') {
            const res = await runner(branch, { input, iter, scenario });
            if (res && typeof res === 'object') {
              output = res.output ?? res.final ?? JSON.stringify(res);
              if (typeof res.score === 'number') score = res.score;
            } else {
              output = String(res ?? '');
            }
          } else if (this.runtime?.run && branch.agent) {
            const prompt = input ? `${branch.prompt}\n\nInput:\n${typeof input === 'string' ? input : JSON.stringify(input)}` : branch.prompt;
            const res = await this.runtime.run(branch.agent, prompt, { privacy: branch.privacy });
            output = res.final;
            score = res.confidence ?? 0.7;
          } else if (this.router?.chat) {
            const prompt = input ? `${branch.prompt}\n\nInput:\n${typeof input === 'string' ? input : JSON.stringify(input)}` : branch.prompt;
            const res = await this.router.chat({ role: branch.role || 'reason', privacy: branch.privacy, messages: [{ role: 'user', content: prompt }] });
            output = res.text;
            score = 0.75;
          } else {
            output = `simulated:${branch.id}:${iter + 1}`;
            score = typeof branch.scoreHint === 'number' ? branch.scoreHint : 0.7;
          }

          if (typeof evaluator === 'function') {
            const evalScore = await evaluator({ branch, output, input, iter });
            score = typeof evalScore === 'number' ? evalScore : Number(evalScore?.score ?? score ?? 0);
          } else if (score === null) {
            score = output.trim() ? Math.min(1, 0.5 + Math.min(0.4, output.length / 1000)) : 0;
          }

          iterResults.push({ ok: true, output, score: Number(score) * (branch.weight ?? 1), latencyMs: Date.now() - t0 });
        } catch (err) {
          iterResults.push({ ok: false, error: errorMessage(err), score: 0, latencyMs: Date.now() - t0 });
        }
      }

      const avgScore = Math.round((iterResults.reduce((s, r) => s + r.score, 0) / iterResults.length) * 1000) / 1000;
      const avgLatencyMs = Math.round(iterResults.reduce((s, r) => s + r.latencyMs, 0) / iterResults.length);
      const passCount = iterResults.filter((r) => r.ok).length;
      return {
        branchId: branch.id,
        name: branch.name,
        avgScore,
        avgLatencyMs,
        passRate: passCount / iterResults.length,
        iterations: iterResults,
      };
    })));

    const sorted = [...branchResults].sort((a, b) => (b.avgScore - a.avgScore) || (a.avgLatencyMs - b.avgLatencyMs));
    const winner = sorted[0]?.branchId || null;
    const finished = nowIso();
    const results = { branches: branchResults, ranking: sorted.map((b) => b.branchId) };
    this.store.run(
      "UPDATE pu_runs SET results_json = ?, winner = ?, status = 'completed', finished = ? WHERE id = ?",
      JSON.stringify(results), winner, finished, runId,
    );
    this.ledger?.append('parallel_scenario.run', { runId, scenarioId, winner }, 'orchestrator');
    this.bus?.publish('parallel_scenario.run', { runId, scenarioId, winner, branches: branchResults });
    return this.getRun(runId);
  }

  getRun(runId) {
    const row = this.store.get('SELECT * FROM pu_runs WHERE id = ?', runId);
    if (!row) return null;
    return { ...row, results: JSON.parse(row.results_json || '{}') };
  }

  listRuns(scenarioId = null, limit = 50) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    const rows = this.store.all(
      `SELECT * FROM pu_runs WHERE (? IS NULL OR scenario_id = ?) ORDER BY created DESC LIMIT ${lim}`,
      scenarioId, scenarioId,
    );
    return rows.map((r) => ({ ...r, results: JSON.parse(r.results_json || '{}') }));
  }
}
