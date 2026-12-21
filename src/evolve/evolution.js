// Ouroboros evolution: a genetic algorithm over agent genomes with measured fitness.
import { newId, nowIso, errorMessage } from '../core/util.js';
import { mutate, crossover, genomeToTraits, geneticDistance, DEFAULT_TRAITS, GENE_SPEC } from '../core/dna.js';
import { SUITES, wilson, agentItems } from '../telemetry/bench.js';

const BASE_RATE = 0.04;
const MAX_RATE = 0.12;
const round3 = (x) => Math.round(x * 1000) / 1000;

export function summarize(results) {
  const n = results.length;
  const pass = results.filter((r) => r.pass).length;
  const steps = results.reduce((s, r) => s + (r.steps || 0), 0);
  const passRate = n ? pass / n : 0;
  const cost = n ? Math.min(0.1, (steps / n) * 0.01) : 0;
  return { fitness: round3(passRate - cost), passRate: round3(passRate), passed: pass, runs: n, cost: round3(cost), ci95: wilson(pass, n), results };
}

export function paired(incumbent, challenger) {
  const key = (r) => `${r.id}|${r.seed}`;
  const base = new Map(incumbent.map((r) => [key(r), r.pass]));
  let wins = 0, losses = 0, ties = 0;
  for (const r of challenger) {
    if (!base.has(key(r))) continue;
    const b = base.get(key(r));
    if (r.pass && !b) wins++; else if (!r.pass && b) losses++; else ties++;
  }
  return { wins, losses, ties };
}

export function signTest(wins, losses) {
  const n = wins + losses;
  if (n === 0) return 1;
  let p = 0, c = 1;
  for (let k = 0; k <= n; k++) {
    if (k >= wins) p += c;
    c = (c * (n - k)) / (k + 1);
  }
  return round3(p / 2 ** n);
}

export function traitDiff(fromGenome, toGenome) {
  const a = genomeToTraits(fromGenome), b = genomeToTraits(toGenome);
  return GENE_SPEC.map((s) => s.key).filter((k) => a[k] !== b[k]).map((k) => ({ trait: k, from: a[k], to: b[k] }));
}

export class Evolution {
  constructor({ store, agents, bench, ledger, bus, examiner = null }) {
    Object.assign(this, { store, agents, bench, ledger, bus, examiner });
    this.jobs = new Map();
    this.active = null;
    for (const id of this.store?.kvGet('evolution:jobs', []) || []) {
      const j = this.store.kvGet(`evolution:job:${id}`);
      if (!j) continue;
      if (j.status === 'running') {
        j.status = 'interrupted';
        j.error = 'the server stopped while this job was running; finished generations are kept';
        j.finished = nowIso();
        this.store.kvSet(`evolution:job:${id}`, j);
      }
      this.jobs.set(id, j);
    }
  }

  #persist(job) {
    if (!this.store) return;
    const { ctrl, ...rest } = job;
    this.store.kvSet(`evolution:job:${job.id}`, rest);
    const ids = this.store.kvGet('evolution:jobs', []);
    if (!ids.includes(job.id)) this.store.kvSet('evolution:jobs', [...ids, job.id].slice(-20));
  }

  listJobs() {
    return [...this.jobs.values()].map(({ ctrl, result, ...j }) => ({ ...j, hasResult: Boolean(result) })).sort((a, b) => String(b.started).localeCompare(String(a.started)));
  }

  async calibrate(agentId, { repeats = 3, signal, onProgress } = {}) {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`agent ${agentId} not found`);
    repeats = Math.max(1, Math.min(5, repeats | 0));
    const items = [...this.itemsFor(agentId), ...this.holdoutFor(agentId)];
    const seeds = Array.from({ length: repeats }, (_, r) => 7000 + r + 1);
    const total = items.length * repeats * 2;
    let done = 0;
    const onRun = () => { done++; onProgress?.({ agentId, generation: agent.generation || 0, phase: 'calibrate', done, total }); };
    const a = await this.evaluate(agent, agent.genome, items, seeds, { signal, onRun });
    const b = await this.evaluate(agent, agent.genome, items, seeds, { signal, onRun });
    const pr = paired(a.results, b.results);
    const cells = pr.wins + pr.losses + pr.ties;
    const discordant = pr.wins + pr.losses;
    const perItem = items.map((i) => {
      const rs = [...a.results, ...b.results].filter((r) => r.id === i.id);
      const k = rs.filter((r) => r.pass).length;
      return { id: i.id, split: i.split === 'holdout' ? 'holdout' : 'train', passed: k, runs: rs.length, rate: round3(k / Math.max(1, rs.length)) };
    });
    const res = {
      agentId, generation: agent.generation || 0, seeds, cells, discordant,
      noiseRate: round3(discordant / Math.max(1, cells)), noiseCi95: wilson(discordant, cells),
      armA: a.passRate, armB: b.passRate, perItem, measured: nowIso(),
    };
    this.store?.kvSet(`calibration:${agentId}`, res);
    this.ledger?.append('evolution.calibration', { agentId, cells, discordant, noiseRate: res.noiseRate, armA: a.passRate, armB: b.passRate }, 'agency');
    this.bus?.publish('evolution.calibration', { agentId, noiseRate: res.noiseRate, cells });
    return res;
  }

  calibration(agentId) { return this.store?.kvGet(`calibration:${agentId}`); }

  itemsFor(agentId) {
    const own = [...agentItems(agentId, 'train'), ...(this.examiner?.items(agentId, 'train') || [])];
    return own.length ? own : SUITES.core.filter((i) => ['reasoning', 'format'].includes(i.category)).map((i) => ({ ...i, agent: agentId }));
  }

  holdoutFor(agentId) { return [...agentItems(agentId, 'holdout'), ...(this.examiner?.items(agentId, 'holdout') || [])]; }

  async evaluate(agent, genome, items, seeds, { signal, onRun } = {}) {
    const candidate = { ...agent, genome, traits: { ...DEFAULT_TRAITS, ...genomeToTraits(genome) } };
    const results = [];
    for (const seed of seeds) {
      for (const item of items) {
        if (signal?.aborted) throw new Error('aborted');
        const r = await this.bench.runItem(item, { agentOverride: candidate, signal, seed });
        results.push({ id: r.id, pass: r.pass, steps: r.steps || 0, ms: r.ms, seed, ...(r.error ? { error: r.error } : {}) });
        onRun?.();
      }
    }
    const errors = results.filter((r) => r.error);
    if (errors.length > results.length / 2) {
      throw new Error(`evolution aborted: ${errors.length}/${results.length} runs errored. First error: ${errors[0].error}`);
    }
    return { ...summarize(results.filter((r) => !r.error)), errors: errors.length };
  }

  #population(agent, partner, size, mutationRate) {
    const genomes = [agent.genome];
    const phenotypes = new Set([JSON.stringify(genomeToTraits(agent.genome))]);
    for (let attempts = 0; genomes.length < size && attempts < 400; attempts++) {
      const useCross = partner && genomes.length % 2 === 0;
      const g = useCross ? mutate(crossover(agent.genome, partner.genome), mutationRate / 2).genome : mutate(agent.genome, mutationRate).genome;
      const p = JSON.stringify(genomeToTraits(g));
      if (!phenotypes.has(p)) { phenotypes.add(p); genomes.push(g); }
    }
    return genomes;
  }

  async evolve(agentId, { population = 4, mutationRate = BASE_RATE, repeats = 1, confirm = true, minGain = 0.02, alpha = 0.1, maxConfirmRounds = 3, signal, onProgress } = {}) {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`agent ${agentId} not found`);
    population = Math.max(2, Math.min(8, population | 0));
    repeats = Math.max(1, Math.min(5, repeats | 0));
    const items = this.itemsFor(agentId);
    const partner = this.agents.list().filter((a) => a.id !== agentId && a.fitness != null).sort((a, b) => b.fitness - a.fitness)[0];
    const genomes = this.#population(agent, partner, population, mutationRate);
    const generation = (agent.generation || 0) + 1;
    const screenSeeds = Array.from({ length: repeats }, (_, r) => generation * 1000 + r + 1);
    const totalRuns = items.length * repeats * (genomes.length + (confirm ? 2 * Math.max(1, Math.min(5, maxConfirmRounds | 0)) : 0));
    let done = 0, stage = 'screening';
    const progress = (phase, extra = {}) => onProgress?.({ agentId, generation, phase, done, total: totalRuns, ...extra });
    const onRun = () => { done++; progress(stage); };

    const scored = [];
    for (const [i, g] of genomes.entries()) {
      const f = await this.evaluate(agent, g, items, screenSeeds, { signal, onRun });
      const row = { id: newId('ev'), genome: g, incumbent: g === agent.genome, distance: round3(geneticDistance(agent.genome, g)), ...f };
      scored.push(row);
      this.bus?.publish('evolution.candidate', { agentId, generation, index: i, incumbent: row.incumbent, fitness: f.fitness, passRate: f.passRate, distance: row.distance });
    }
    const incumbent = scored.find((s) => s.incumbent);
    const challenger = scored.filter((s) => !s.incumbent).sort((a, b) => b.fitness - a.fitness || a.distance - b.distance)[0];

    let confirmation = null, promoted = false, reason;
    if (!challenger) reason = 'no distinct challenger could be bred';
    else if (challenger.fitness <= incumbent.fitness) reason = `best challenger ${challenger.fitness} did not beat incumbent ${incumbent.fitness} on screening`;
    else if (!confirm) {
      promoted = challenger.fitness - incumbent.fitness >= minGain;
      reason = promoted ? 'beat incumbent on screening (confirmation disabled)' : `screening gain below the minimum ${minGain}; treated as a tie`;
    } else {
      stage = 'confirm';
      progress(stage);
      const rounds = Math.max(1, Math.min(5, maxConfirmRounds | 0));
      const lookAlpha = round3(alpha / rounds);
      const ciRuns = [], ccRuns = [], roundLog = [];
      for (let k = 0; k < rounds; k++) {
        const seeds = Array.from({ length: repeats }, (_, r) => generation * 1000 + 500 + k * repeats + r + 1);
        const ci = await this.evaluate(agent, incumbent.genome, items, seeds, { signal, onRun });
        const cc = await this.evaluate(agent, challenger.genome, items, seeds, { signal, onRun });
        ciRuns.push(...ci.results);
        ccRuns.push(...cc.results);
        const pr = paired(ciRuns, ccRuns);
        const p = signTest(pr.wins, pr.losses);
        const confInc = summarize(ciRuns), confCh = summarize(ccRuns);
        roundLog.push({ round: k + 1, seeds, incumbent: ci.fitness, challenger: cc.fitness, paired: pr, p });
        const gain = round3(confCh.fitness - confInc.fitness);
        if (confCh.fitness < confInc.fitness) { reason = `screening win did not hold on fresh seeds (${confCh.fitness} vs ${confInc.fitness})`; break; }
        if (pr.losses > pr.wins) { reason = `challenger lost more fresh paired cells than it won (${pr.wins} wins, ${pr.losses} losses)`; break; }
        if (pr.wins + pr.losses === 0) {
          if (gain >= minGain) { promoted = true; reason = `efficiency gain ${gain} with identical correctness on ${ciRuns.length} fresh cells`; }
          else if (k === rounds - 1) reason = `pooled gain ${gain} is below minimum ${minGain}`;
          if (promoted || k === rounds - 1) break;
          continue;
        }
        if (p <= lookAlpha && gain >= minGain) {
          promoted = true;
          reason = `confirmed on fresh seeds after ${k + 1} round(s): ${confCh.fitness} vs ${confInc.fitness} (+${gain})`;
          break;
        }
        if (k === rounds - 1) {
          reason = p > lookAlpha ? `fresh paired ${pr.wins} wins, ${pr.losses} losses not significant (p=${p})` : `gain ${gain} below minimum ${minGain}`;
        }
      }
      const last = roundLog.at(-1);
      const confInc = summarize(ciRuns), confCh = summarize(ccRuns);
      const pooledInc = summarize([...incumbent.results, ...ciRuns]);
      const pooledCh = summarize([...challenger.results, ...ccRuns]);
      confirmation = {
        seeds: roundLog.flatMap((r) => r.seeds), rounds: roundLog, lookAlpha,
        incumbent: { fitness: confInc.fitness, passRate: confInc.passRate, ci95: confInc.ci95 },
        challenger: { fitness: confCh.fitness, passRate: confCh.passRate, ci95: confCh.ci95 },
        pooled: { incumbent: pooledInc.fitness, challenger: pooledCh.fitness, incumbentCi95: pooledInc.ci95, challengerCi95: pooledCh.ci95 },
        paired: last.paired, signTestP: last.p,
      };
    }

    for (const s of scored) {
      const detail = {
        passRate: s.passRate, passed: s.passed, runs: s.runs, ci95: s.ci95, cost: s.cost,
        seeds: screenSeeds, items: items.map((i) => i.id), mutationRate: round3(mutationRate),
        perRun: s.results, ...(s === challenger && confirmation ? { confirmation } : {}),
      };
      this.store?.run(
        'INSERT INTO evolution (id, agent_id, generation, genome, fitness, parent_a, parent_b, promoted, created, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        s.id, agentId, generation, s.genome, s.fitness, s.incumbent ? null : agentId, partner && !s.incumbent ? partner.id : null,
        promoted && s === challenger ? 1 : 0, nowIso(), JSON.stringify(detail),
      );
    }
    const newFitness = promoted ? (confirmation ? confirmation.pooled.challenger : challenger.fitness)
      : (confirmation ? confirmation.pooled.incumbent : incumbent.fitness);
    if (promoted) this.agents.setGenome(agentId, challenger.genome, { generation, fitness: newFitness });
    else this.store?.run('UPDATE agents SET generation = ?, fitness = ? WHERE id = ?', generation, newFitness, agentId);

    const changes = challenger ? traitDiff(agent.genome, challenger.genome) : [];
    const summary = {
      agentId, generation, promoted, reason, items: items.map((i) => i.id), repeats, seeds: screenSeeds, mutationRate: round3(mutationRate),
      incumbent: incumbent.fitness, best: challenger?.fitness ?? null, fitness: newFitness,
      challengerChanges: changes, confirmation,
      traits: promoted ? genomeToTraits(challenger.genome) : agent.traits,
      candidates: scored.map((s) => ({ incumbent: s.incumbent, fitness: s.fitness, passRate: s.passRate, ci95: s.ci95, distance: s.distance })),
    };
    this.ledger?.append('evolution', { agentId, generation, promoted, reason, incumbent: incumbent.fitness, best: summary.best, changes }, 'agency');
    this.bus?.publish('evolution.generation', { agentId, generation, promoted, reason, incumbent: incumbent.fitness, best: summary.best });
    return summary;
  }

  async run(agentId, { generations = 1, patience = 2, adaptive = true, holdout = true, holdoutRepeats = 3, mutationRate = BASE_RATE, ...opts } = {}) {
    const startAgent = this.agents.get(agentId);
    if (!startAgent) throw new Error(`agent ${agentId} not found`);
    const max = Math.max(1, Math.min(20, generations | 0));
    const out = [];
    let rate = mutationRate, stalled = 0, stoppedEarly = false;
    for (let g = 0; g < max; g++) {
      const r = await this.evolve(agentId, { ...opts, mutationRate: rate });
      out.push(r);
      if (r.promoted) { stalled = 0; rate = mutationRate; }
      else { stalled++; if (adaptive) rate = Math.min(MAX_RATE, rate * 1.5); }
      if (patience > 0 && stalled >= patience && g < max - 1) { stoppedEarly = true; break; }
    }
    const finalAgent = this.agents.get(agentId);
    const result = {
      agentId, generations: out, promotions: out.filter((r) => r.promoted).length, finalFitness: out.at(-1).fitness,
      stoppedEarly, startGenome: startAgent.genome, finalGenome: finalAgent.genome, changes: traitDiff(startAgent.genome, finalAgent.genome),
    };
    if (holdout) result.holdout = await this.validateHoldout(agentId, startAgent, finalAgent, { repeats: holdoutRepeats, signal: opts.signal, onProgress: opts.onProgress });
    return result;
  }

  async validateHoldout(agentId, startAgent, finalAgent, { repeats = 3, signal, onProgress } = {}) {
    const items = this.holdoutFor(agentId);
    if (!items.length) return { skipped: 'no held-out items for this agent' };
    if (startAgent.genome === finalAgent.genome) return { skipped: 'genome unchanged, nothing to validate' };
    repeats = Math.max(1, Math.min(5, repeats | 0));
    const generation = finalAgent.generation || 0;
    const seeds = Array.from({ length: repeats }, (_, r) => generation * 1000 + 900 + r + 1);
    const total = items.length * repeats * 2;
    let done = 0;
    const onRun = () => { done++; onProgress?.({ agentId, generation, phase: 'holdout', done, total }); };
    const before = await this.evaluate(finalAgent, startAgent.genome, items, seeds, { signal, onRun });
    const after = await this.evaluate(finalAgent, finalAgent.genome, items, seeds, { signal, onRun });
    const pr = paired(before.results, after.results);
    const delta = round3(after.fitness - before.fitness);
    const verdict = after.passRate > before.passRate && pr.wins > pr.losses ? 'improved out of sample'
      : after.passRate < before.passRate || pr.losses > pr.wins ? 'worse out of sample (overfit to training items)'
        : 'no accuracy change out of sample';
    const res = {
      items: items.map((i) => i.id), seeds, verdict, delta, paired: pr,
      before: { fitness: before.fitness, passRate: before.passRate, ci95: before.ci95, perRun: before.results },
      after: { fitness: after.fitness, passRate: after.passRate, ci95: after.ci95, perRun: after.results },
    };
    this.ledger?.append('evolution.holdout', { agentId, generation, verdict, delta, paired: pr }, 'agency');
    this.bus?.publish('evolution.holdout', { agentId, generation, verdict, delta });
    return res;
  }

  start(target, opts = {}) {
    const ids = Array.isArray(target) ? [...new Set(target)] : [target];
    if (!ids.length) throw new Error('no agents to evolve');
    for (const id of ids) if (!this.agents.get(id)) throw new Error(`agent ${id} not found`);
    if (this.active) throw new Error(`evolution job ${this.active} is already running`);
    const fleet = Array.isArray(target);
    const kind = ['calibrate', 'exam'].includes(opts.kind) ? opts.kind : 'evolve';
    if (kind === 'exam' && !this.examiner) throw new Error('no examiner configured');
    const ctrl = new AbortController();
    const job = { id: newId('evo'), kind, agentId: fleet ? ids.join(',') : ids[0], agents: ids, status: 'running', started: nowIso(), progress: null, result: null, error: null, ctrl };
    this.jobs.set(job.id, job);
    this.active = job.id;
    this.#persist(job);
    let lastPhase = '';
    const onProgress = (p) => {
      job.progress = { ...p, agentIndex: ids.indexOf(p.agentId), agentCount: ids.length };
      this.bus?.publish('evolution.progress', { jobId: job.id, ...job.progress }, { ephemeral: true });
      const phaseKey = `${p.agentId}:${p.generation}:${p.phase}`;
      if (phaseKey !== lastPhase) { lastPhase = phaseKey; this.#persist(job); }
    };
    const work = kind === 'exam'
      ? (async () => { const agents = []; for (const id of ids) agents.push(await this.examiner.cycle(id, { count: opts.count, repeats: opts.repeats, signal: ctrl.signal, onProgress })); return { kind, agents }; })()
      : kind === 'calibrate'
        ? (async () => { const agents = []; for (const id of ids) agents.push(await this.calibrate(id, { repeats: opts.repeats, signal: ctrl.signal, onProgress })); return { kind, agents }; })()
        : fleet
          ? (async () => { const agents = []; for (const id of ids) agents.push(await this.run(id, { ...opts, signal: ctrl.signal, onProgress })); return { fleet: true, agents, promotions: agents.reduce((s, a) => s + a.promotions, 0), finalFitness: Object.fromEntries(agents.map((a) => [a.agentId, a.finalFitness])) }; })()
          : this.run(ids[0], { ...opts, signal: ctrl.signal, onProgress });
    const agentId = job.agentId;
    work
      .then((r) => { job.status = 'done'; job.result = r; }, (e) => { job.status = ctrl.signal.aborted ? 'cancelled' : 'failed'; job.error = errorMessage(e); })
      .finally(() => {
        job.finished = nowIso();
        this.active = null;
        this.#persist(job);
        this.bus?.publish('evolution.done', job.error ? { jobId: job.id, agentId, error: job.error } : { jobId: job.id, agentId, promotions: job.result.promotions, finalFitness: job.result.finalFitness });
      });
    return { jobId: job.id, status: job.status, agents: ids, kind };
  }

  cancel(jobId) {
    const j = this.jobs.get(jobId);
    if (!j || j.status !== 'running') return false;
    j.ctrl.abort();
    return true;
  }

  status(jobId = null) {
    if (jobId) {
      const j = this.jobs.get(jobId);
      if (!j) return null;
      const { ctrl, ...rest } = j;
      return rest;
    }
    return { active: this.active, jobs: this.listJobs() };
  }
}
