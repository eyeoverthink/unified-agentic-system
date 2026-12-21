// Edge tier: browsers running the dashboard register as inference workers. Each worker executes
// jobs with Firebase AI Logic hybrid inference (Gemini Nano on-device when available, cloud Gemini
// otherwise) and reports which path actually ran (inferenceSource: ON_DEVICE | IN_CLOUD).
// Privacy-tagged tasks can be pinned to ONLY_ON_DEVICE so their content never leaves the user's machine.
import { newId, estimateTokens, sha256 } from '../core/util.js';

const SOURCES = new Set(['ON_DEVICE', 'IN_CLOUD']);
const normSource = (v) => { const s = String(v ?? '').toUpperCase(); return SOURCES.has(s) ? s : 'UNKNOWN'; };

export class EdgeHub {
  constructor(cfg, bus, ledger = null) {
    this.cfg = cfg || { enabled: true, claimTimeoutMs: 20000, resultTimeoutMs: 180000 };
    this.bus = bus;
    this.ledger = ledger;
    this.workers = new Map();
    this.queue = [];
    this.jobs = new Map();
    this.waiters = [];
    this.stats = { ON_DEVICE: 0, IN_CLOUD: 0, failed: 0 };
  }

  register({ label = 'browser', onDevice = 'unknown', modes = [], project = null, cloudModel = null } = {}) {
    const id = newId('edge');
    const clean = (v, n) => (v == null ? null : String(v).slice(0, n));
    this.workers.set(id, {
      id,
      label: String(label).slice(0, 60),
      onDevice,
      modes,
      project: clean(project, 40),
      cloudModel: clean(cloudModel, 60),
      lastSeen: Date.now(),
      busy: false,
      done: 0,
    });
    this.bus?.publish('edge.worker', { action: 'register', id, label, onDevice });
    return { id };
  }

  heartbeat(id, info = {}) {
    const w = this.workers.get(id);
    if (!w) return false;
    w.lastSeen = Date.now();
    if (info.onDevice) w.onDevice = info.onDevice;
    return true;
  }

  liveWorkers() {
    const cutoff = Date.now() - 45000;
    for (const [id, w] of this.workers) if (w.lastSeen < cutoff) this.workers.delete(id);
    return [...this.workers.values()];
  }

  get available() { return Boolean(this.cfg.enabled) && this.liveWorkers().length > 0; }

  claim(workerId, waitMs = 25000) {
    const w = this.workers.get(workerId);
    if (!w) return Promise.resolve({ error: 'unknown worker; re-register' });
    w.lastSeen = Date.now();
    const job = this.queue.shift();
    if (job) return Promise.resolve(this.#assign(job, w));
    return new Promise((resolve) => {
      const waiter = { workerId, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== waiter);
        resolve({ job: null });
      }, Math.min(waitMs, 30000));
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  #assign(job, worker) {
    job.status = 'running';
    job.workerId = worker.id;
    job.claimedAt = Date.now();
    worker.busy = true;
    clearTimeout(job.claimTimer);
    job.resultTimer = setTimeout(() => this.#fail(job, 'edge worker did not return a result in time'), this.cfg.resultTimeoutMs);
    job.resultTimer.unref?.();
    return {
      job: {
        id: job.id,
        mode: job.mode,
        messages: job.messages,
        json: job.json,
        temperature: job.temperature,
        maxTokens: job.maxTokens,
      },
    };
  }

  submit({ messages, mode = 'prefer_on_device', json = false, temperature = 0.4, maxTokens = 1024, missionId = null, origin = 'agency-job' }) {
    const job = {
      id: newId('ej'),
      messages,
      mode,
      json,
      temperature,
      maxTokens,
      missionId,
      origin,
      status: 'queued',
      created: Date.now(),
    };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    this.jobs.set(job.id, job);
    const waiter = this.waiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      const w = this.workers.get(waiter.workerId);
      if (w) waiter.resolve(this.#assign(job, w));
      else this.queue.push(job);
    } else {
      this.queue.push(job);
    }
    if (job.status === 'queued') {
      job.claimTimer = setTimeout(() => {
        if (job.status === 'queued') {
          this.queue = this.queue.filter((j) => j !== job);
          this.#fail(job, 'no edge worker claimed the job');
        }
      }, this.cfg.claimTimeoutMs);
      job.claimTimer.unref?.();
    }
    this.bus?.publish('edge.job', { id: job.id, status: job.status, mode });
    return job;
  }

  complete(workerId, jobId, { text, inferenceSource, error }) {
    const job = this.jobs.get(jobId);
    if (!job || job.workerId !== workerId || job.status !== 'running') return false;
    clearTimeout(job.resultTimer);
    const w = this.workers.get(workerId);
    if (w) {
      w.busy = false;
      w.done++;
      w.lastSeen = Date.now();
      if (normSource(inferenceSource) === 'ON_DEVICE') w.onDevice = 'available';
    }
    if (error) { this.#fail(job, error); return true; }
    job.status = 'done';
    const source = normSource(inferenceSource);
    if (this.stats[source] !== undefined) this.stats[source]++;
    const out = String(text ?? '');
    const latencyMs = Date.now() - job.created;
    this.attest({
      origin: job.origin || 'agency-job',
      job: jobId,
      missionId: job.missionId,
      mode: job.mode,
      inferenceSource: source,
      latencyMs,
      chars: out.length,
      sha256: sha256(out),
      worker: w,
    });
    job.resolve({ text: out, inferenceSource: source, latencyMs });
    this.jobs.delete(jobId);
    this.bus?.publish('edge.job', { id: jobId, status: 'done', inferenceSource: source });
    return true;
  }

  #fail(job, reason) {
    if (job.status === 'done' || job.status === 'failed') return;
    job.status = 'failed';
    clearTimeout(job.resultTimer);
    clearTimeout(job.claimTimer);
    const w = job.workerId && this.workers.get(job.workerId);
    if (w) w.busy = false;
    this.stats.failed++;
    this.jobs.delete(job.id);
    job.reject(new Error(reason));
    this.bus?.publish('edge.job', { id: job.id, status: 'failed', reason });
  }

  attest({ origin, job = null, missionId = null, mode, inferenceSource, latencyMs, chars, sha256: hash, worker = null, project = null, cloudModel = null }) {
    const source = normSource(inferenceSource);
    const entry = {
      origin: ['playground', 'judge'].includes(origin) ? origin : 'agency-job',
      job,
      ...(missionId ? { missionId: String(missionId).slice(0, 40) } : {}),
      mode: String(mode || '').slice(0, 24),
      inferenceSource: source,
      latencyMs: Math.max(0, Math.round(Number(latencyMs) || 0)),
      chars: Math.max(0, Number(chars) | 0),
      sha256: /^[0-9a-f]{64}$/.test(String(hash)) ? hash : null,
      project: worker?.project ?? (project == null ? null : String(project).slice(0, 40)),
      cloudModel: worker?.cloudModel ?? (cloudModel == null ? null : String(cloudModel).slice(0, 60)),
      worker: worker?.label ?? null,
    };
    if (entry.origin === 'playground' && this.stats[source] !== undefined) this.stats[source]++;
    return this.ledger ? this.ledger.append('edge.inference', entry, 'edge') : null;
  }

  snapshot() {
    return { enabled: this.cfg.enabled, workers: this.liveWorkers(), queued: this.queue.length, stats: { ...this.stats } };
  }
}

/** Router-facing provider wrapper for the edge hub. Model names: edge:prefer_on_device, edge:only_on_device, ... */
export class EdgeProvider {
  constructor(hub) {
    this.name = 'edge';
    this.driver = 'edge';
    this.hub = hub;
  }
  async available() { return this.hub.available; }
  async listModels() { return this.hub.available ? ['edge:prefer_on_device', 'edge:only_on_device', 'edge:prefer_in_cloud'] : []; }
  has(model) { return this.hub.available && String(model).startsWith('edge:'); }

  async chat({ model, messages, json, temperature, maxTokens, missionId, origin }) {
    const mode = String(model).split(':')[1] || 'prefer_on_device';
    const job = this.hub.submit({ messages, mode, json, temperature, maxTokens, missionId, origin });
    const r = await job.promise;
    return {
      text: r.text,
      model,
      provider: `edge/${r.inferenceSource}`,
      latencyMs: r.latencyMs,
      inferenceSource: r.inferenceSource,
      usage: { prompt: estimateTokens(JSON.stringify(messages)), completion: estimateTokens(r.text) },
    };
  }

  async embed() { throw new Error('edge provider does not embed'); }
}
