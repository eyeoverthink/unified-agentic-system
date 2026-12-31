// Training job abstraction: user-centric dataset building from teachings, bounded job-spec
// validation, and lifecycle orchestration over operator-configured external trainer commands.
//
// HONEST BOUNDARY (test-enforced language): the IDE does not implement training math, does not
// manage GPUs, and does not vendor Unsloth, llama.cpp, or PyTorch. A training job renders a
// validated spec into an isolated job directory (manifest + dataset JSONL) and executes the
// OPERATOR'S OWN trainer command as a managed subprocess with captured logs. Output artifacts
// are registered into the weight inventory with full provenance. Whether any actual learning
// happens is entirely a property of the operator's trainer — the IDE proves orchestration,
// not optimization.
import { createHash } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { inspectWeightFile } from './inventory.js';
import fs from 'node:fs';
import path from 'node:path';

export const TRAINING_BOUNDARY = 'orchestration-only: the IDE renders specs and runs the operator\'s trainer command; training math, GPU management, and model merging belong to that external trainer';

const METHODS = new Set(['lora', 'qlora', 'full']);
const MAX_DATASET_EXAMPLES = 50000;
const JOB_RETENTION_LIMIT = 40;

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function nowIso() {
  return new Date().toISOString();
}

/** Validate a training job spec. Returns { ok, problems, normalized }. */
export function validateTrainingSpec(spec = {}) {
  const problems = [];
  const n = { ...spec };

  if (!METHODS.has(spec.method)) problems.push(`method must be one of ${[...METHODS].join('/')} — got "${spec.method}"`);
  if (!spec.baseModel || typeof spec.baseModel !== 'string') problems.push('baseModel is required (an inventory id, an ollama tag, or a file path)');
  if (typeof spec.baseModel === 'string' && spec.baseModel.length > 300) problems.push('baseModel reference is implausibly long');

  n.rank = Number(spec.rank ?? 16);
  if (!Number.isInteger(n.rank) || n.rank < 1 || n.rank > 256) problems.push('rank must be an integer 1-256');

  n.learningRate = Number(spec.learningRate ?? 2e-4);
  if (!(n.learningRate >= 1e-6 && n.learningRate <= 1e-2)) problems.push('learningRate must be within 1e-6 .. 1e-2');

  n.epochs = Number(spec.epochs ?? 1);
  if (!Number.isInteger(n.epochs) || n.epochs < 1 || n.epochs > 50) problems.push('epochs must be an integer 1-50');

  n.batchSize = Number(spec.batchSize ?? 1);
  if (!Number.isInteger(n.batchSize) || n.batchSize < 1 || n.batchSize > 128) problems.push('batchSize must be an integer 1-128');

  n.maxSeqLen = Number(spec.maxSeqLen ?? 2048);
  if (!Number.isInteger(n.maxSeqLen) || n.maxSeqLen < 128 || n.maxSeqLen > 131072) problems.push('maxSeqLen must be an integer 128-131072');

  if (spec.maxSteps !== undefined && spec.maxSteps !== null) {
    n.maxSteps = Number(spec.maxSteps);
    if (!Number.isInteger(n.maxSteps) || n.maxSteps < 1 || n.maxSteps > 100000) problems.push('maxSteps must be an integer 1-100000');
  }

  if (spec.targetModules !== undefined) {
    if (!Array.isArray(spec.targetModules) || spec.targetModules.some((m) => typeof m !== 'string' || m.length > 80) || spec.targetModules.length > 64) {
      problems.push('targetModules must be an array of up to 64 short strings');
    } else n.targetModules = spec.targetModules;
  }

  if (spec.notes !== undefined && String(spec.notes).length > 2000) problems.push('notes capped at 2000 characters');

  return { ok: problems.length === 0, problems, normalized: n };
}

export class TrainingEngine {
  constructor({ store, ledger = null, bus = null, home, inventory = null, trainerCommand = null } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.home = home; // weights home: jobs/, datasets/ live under here
    this.inventory = inventory;
    this.trainerCommand = trainerCommand; // operator-configured template, e.g. 'python train.py --job {manifest}'
    this.processes = new Map(); // jobId -> child process
    this.cancelTimers = new Map(); // jobId -> safety-net timeout
    fs.mkdirSync(path.join(home, 'jobs'), { recursive: true });
    fs.mkdirSync(path.join(home, 'datasets'), { recursive: true });
  }

  #event(kind, detail) {
    const { actor, ...rest } = detail || {};
    this.ledger?.append(`training.${kind}`, rest, actor || 'system');
    this.bus?.emit(`training.${kind}`, detail);
  }

  // ---------- datasets ----------

  /**
   * Build a JSONL instruction dataset from user-centric teachings. Every row is real:
   * statement/context/examples come from actual lessons Vaughn taught or confirmed.
   * Format: {"messages":[{"role":"system"},{ "role":"user"},{"role":"assistant"}]}
   */
  buildDataset({ name, actor = 'operator', kinds = null, minConfidence = 0.5 } = {}) {
    if (!name || name.length > 120) throw new Error('dataset name required (max 120 chars)');
    const rows = this.store.all(
      `SELECT * FROM teachings WHERE status = 'active' AND confidence >= ? AND (feedback_positive + feedback_negative >= 0)
       ORDER BY importance DESC, updated DESC LIMIT ?`,
      minConfidence, MAX_DATASET_EXAMPLES);
    const wanted = kinds ? new Set(kinds) : null;
    const examples = [];
    for (const t of rows) {
      if (wanted && !wanted.has(t.kind)) continue;
      const lessonExamples = safeParseArray(t.examples_json);
      const sys = 'You are Vaughn\'s personal agent. Apply his taught lessons exactly.';
      if (lessonExamples.length) {
        for (const ex of lessonExamples.slice(0, 8)) {
          const user = typeof ex === 'object' ? (ex.input || ex.user || ex.prompt || '') : String(ex);
          const assistant = typeof ex === 'object' ? (ex.output || ex.assistant || ex.response || '') : '';
          if (!user) continue;
          examples.push({
            messages: [
              { role: 'system', content: sys },
              { role: 'user', content: user },
              { role: 'assistant', content: assistant || `[Apply teaching] ${t.statement}` },
            ],
            teaching_id: t.id,
            kind: t.kind,
          });
        }
      } else {
        examples.push({
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: `What applies here? (${t.kind}${t.context ? `, ${t.context}` : ''})` },
            { role: 'assistant', content: t.statement },
          ],
          teaching_id: t.id,
          kind: t.kind,
        });
      }
      if (examples.length >= MAX_DATASET_EXAMPLES) break;
    }
    if (!examples.length) throw new Error('no active teachings matched — teach lessons first, datasets are built from real lessons only');

    const jsonl = examples.map((e) => JSON.stringify({ messages: e.messages, teaching_id: e.teaching_id, kind: e.kind })).join('\n') + '\n';
    const sha256 = createHash('sha256').update(jsonl).digest('hex');
    const id = newId('ds');
    const artifactPath = path.join(this.home, 'datasets', `${id}.jsonl`);
    fs.writeFileSync(artifactPath, jsonl);
    this.store.run(
      `INSERT INTO training_datasets (id, name, source, example_count, artifact_path, sha256, meta_json, actor, created)
       VALUES (?, ?, 'teachings', ?, ?, ?, ?, ?, ?)`,
      id, name, examples.length, artifactPath, sha256,
      JSON.stringify({ kinds: kinds || 'all', minConfidence, bytes: Buffer.byteLength(jsonl) }), actor, nowIso());
    this.#event('dataset.build', { actor, id, name, examples: examples.length, sha256: sha256.slice(0, 16) });
    return this.getDataset(id);
  }

  getDataset(id) {
    const r = this.store.get('SELECT * FROM training_datasets WHERE id = ?', id);
    return r ? { ...r, meta: safeParse(r.meta_json) } : null;
  }

  listDatasets({ limit = 50 } = {}) {
    return this.store.all('SELECT * FROM training_datasets ORDER BY created DESC LIMIT ?', limit)
      .map((r) => ({ ...r, meta: safeParse(r.meta_json) }));
  }

  // ---------- jobs ----------

  validate(spec) {
    return validateTrainingSpec(spec);
  }

  /**
   * Submit a training job. The spec must validate, the dataset must exist, and a trainer
   * command template must be configured — the IDE never invents training machinery.
   */
  async submit({ name, spec = {}, datasetId, actor = 'operator' } = {}) {
    if (!name || name.length > 160) throw new Error('job name required (max 160 chars)');
    const v = validateTrainingSpec(spec);
    if (!v.ok) throw new Error(`invalid training spec: ${v.problems.join('; ')}`);
    const dataset = this.getDataset(datasetId);
    if (!dataset) throw new Error(`dataset ${datasetId} not found — build one from teachings first`);
    if (!this.trainerCommand) {
      throw new Error('no trainer command configured — set weights.trainerCommand to your own trainer (e.g. "python train_unsloth.py --job {manifest}"); the IDE orchestrates, it does not train');
    }

    const activeCount = this.store.get("SELECT COUNT(*) AS n FROM training_jobs WHERE status IN ('queued','running')").n;
    if (activeCount >= 3) throw new Error('at most 3 training jobs may be active at once — finish or cancel first');

    const id = newId('train');
    const jobDir = path.join(this.home, 'jobs', id);
    fs.mkdirSync(jobDir, { recursive: true });

    const normalized = { ...v.normalized, datasetId, datasetExamples: dataset.example_count, boundary: TRAINING_BOUNDARY };
    const manifest = {
      id, name, spec: normalized, dataset: { id: dataset.id, sha256: dataset.sha256, examples: dataset.example_count },
      created: nowIso(), actor, boundary: TRAINING_BOUNDARY,
    };
    fs.writeFileSync(path.join(jobDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    fs.copyFileSync(dataset.artifact_path, path.join(jobDir, 'dataset.jsonl'));
    fs.mkdirSync(path.join(jobDir, 'output'), { recursive: true });

    const now = nowIso();
    this.store.run(
      `INSERT INTO training_jobs (id, name, method, base_model, dataset_id, spec_json, status, executor, job_dir, actor, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', 'command', ?, ?, ?, ?)`,
      id, name, v.normalized.method, v.normalized.baseModel, datasetId, JSON.stringify(normalized), jobDir, actor, now, now);
    this.#event('submit', { actor, id, name, method: v.normalized.method, baseModel: v.normalized.baseModel });

    this.#launch(id);
    return this.getJob(id);
  }

  #renderCommand(template, job) {
    const jobDir = job.job_dir;
    const replacements = {
      jobDir,
      manifest: path.join(jobDir, 'manifest.json'),
      dataset: path.join(jobDir, 'dataset.jsonl'),
      output: path.join(jobDir, 'output'),
      baseModel: job.base_model,
    };
    return template.replace(/\{(jobDir|manifest|dataset|output|baseModel)\}/g, (_, k) => replacements[k]);
  }

  #launch(id) {
    const job = this.getJob(id);
    const commandLine = this.#renderCommand(this.trainerCommand, job);
    const logPath = path.join(job.job_dir, 'trainer.log');
    const logStream = fs.createWriteStream(logPath, { flags: 'a' });
    logStream.write(`[uas] training job ${id} "${job.name}"\n[uas] boundary: ${TRAINING_BOUNDARY}\n[uas] command: ${commandLine}\n[uas] started ${nowIso()}\n\n`);

    const child = spawn(commandLine, {
      shell: true,
      cwd: job.job_dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // posix: the child must lead its own process group or killTree's group SIGTERM (-pid)
      // silently fails with ESRCH — the shell dies but the real trainer survives holding the
      // pipes open, which hung the linux test runner ~15min (fleet director review). windows
      // already kills the whole tree through taskkill /T.
      detached: process.platform !== 'win32',
    });
    child.stdout.pipe(logStream, { end: false });
    child.stderr.pipe(logStream, { end: false });
    this.processes.set(id, child);

    this.store.run('UPDATE training_jobs SET status = ?, pid = ?, started = ?, updated = ? WHERE id = ?',
      'running', child.pid ?? null, nowIso(), nowIso(), id);
    this.#event('start', { id, pid: child.pid, command: commandLine.slice(0, 300) });

    child.on('error', (e) => {
      try {
        this.#finish(id, { status: 'failed', error: `trainer failed to start: ${e.message}`, logStream });
      } catch { /* runtime already shut down — nothing to reconcile */ }
    });
    child.on('exit', (code, signal) => {
      // the child can outlive the runtime (tests, shutdown) — reconciling state against a
      // closed store must not throw asynchronously; there is simply nothing left to reconcile
      try {
        if (code === 0) this.#finish(id, { status: 'completed', exitCode: 0, logStream });
        else this.#finish(id, { status: 'failed', exitCode: code ?? null, error: `trainer exited ${signal ? `with signal ${signal}` : `with code ${code}`}`, logStream });
      } catch { /* runtime already shut down — nothing to reconcile */ }
    });
  }

  #finish(id, { status, exitCode = null, error = null, logStream }) {
    const job = this.getJob(id);
    if (!job || ['completed', 'failed', 'cancelled'].includes(job.status)) {
      try { logStream?.end(); } catch { /* ignore */ }
      return;
    }
    const timer = this.cancelTimers.get(id);
    if (timer) { clearTimeout(timer); this.cancelTimers.delete(id); }
    if (job.status === 'cancelling' && status !== 'completed') {
      status = 'cancelled';
      error = error || 'cancelled by operator';
    }
    this.processes.delete(id);
    const now = nowIso();

    let outputWeightId = null;
    let artifacts = [];
    if (status === 'completed') {
      artifacts = this.#registerOutputs(job);
      outputWeightId = artifacts[0]?.id || null;
    }

    this.store.run('UPDATE training_jobs SET status = ?, exit_code = ?, error = ?, output_weight_id = ?, updated = ?, completed = ?, pid = NULL WHERE id = ?',
      status, exitCode, error, outputWeightId, now, now, id);
    try { logStream?.end(`\n[uas] finished ${now} status=${status}${error ? ` error=${error}` : ''}\n`); } catch { /* ignore */ }
    this.#event(status === 'completed' ? 'complete' : status === 'cancelled' ? 'cancel' : 'fail',
      { id, exitCode, error, artifacts: artifacts.map((a) => a.id) });
  }

  /** Scan a finished job's output dir for weight artifacts and register them with provenance. */
  #registerOutputs(job) {
    const outDir = path.join(job.job_dir, 'output');
    const found = [];
    const walk = (dir, depth) => {
      if (depth > 3) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full, depth + 1);
        else if (ent.isFile() && /\.(safetensors|gguf|bin|onnx|pt|pth|ckpt)$/i.test(ent.name)) {
          try { if (fs.statSync(full).size >= 100 * 1024) found.push(full); } catch { /* ignore */ }
        }
      }
    };
    walk(outDir, 0);

    const registered = [];
    if (this.inventory) {
      for (const filePath of found.slice(0, 16)) {
        const stat = fs.statSync(filePath);
        const id = newId('wgt');
        const now = nowIso();
        let arch = {};
        try {
          arch = inspectWeightFile(filePath).arch || {};
        } catch { /* header parse optional — registration still stands */ }
        this.store.run(
          `INSERT INTO weight_files (id, path, filename, format, bytes, sha256, hash_state, source, arch_json, meta_json, ollama_tag, present, first_seen, last_seen)
           VALUES (?, ?, ?, ?, ?, NULL, 'unhashed', 'training', ?, ?, NULL, 1, ?, ?)
           ON CONFLICT(path) DO UPDATE SET bytes = excluded.bytes, last_seen = excluded.last_seen, present = 1`,
          id, filePath, path.basename(filePath), path.extname(filePath).slice(1).toLowerCase(), stat.size,
          JSON.stringify(arch), JSON.stringify({ trainingJob: job.id, baseModel: job.base_model, method: job.method }), now, now);
        registered.push({ id, path: filePath, bytes: stat.size });
      }
    }
    return registered;
  }

  cancel(id, { actor = 'operator' } = {}) {
    const job = this.getJob(id);
    if (!job) throw new Error(`training job ${id} not found`);
    if (!['queued', 'running'].includes(job.status)) throw new Error(`job is already ${job.status}`);
    const child = this.processes.get(id);
    if (!child) {
      this.store.run("UPDATE training_jobs SET status = 'cancelled', updated = ?, completed = ? WHERE id = ?", nowIso(), nowIso(), id);
      this.#event('cancel', { id, actor, note: 'no live process in this runtime' });
      return { id, cancelling: true };
    }
    this.store.run("UPDATE training_jobs SET status = 'cancelling', updated = ? WHERE id = ?", nowIso(), id);
    this.#event('cancel.request', { id, actor });
    killTree(child.pid, () => {});
    // safety net: if the exit event never fires, escalate to SIGKILL/the tree kill again —
    // a trainer that survives with the pipes held open would otherwise outlive the runtime
    // and hold the host process's event loop — then force the terminal state
    const timer = setTimeout(() => {
      this.cancelTimers.delete(id);
      try {
        const j = this.getJob(id);
        if (j && j.status === 'cancelling') {
          killTree(child.pid, () => {}, true);
          this.processes.delete(id);
          this.store.run("UPDATE training_jobs SET status = 'cancelled', updated = ?, completed = ?, pid = NULL WHERE id = ?", nowIso(), nowIso(), id);
          this.#event('cancel', { id, actor, forced: true });
        }
      } catch { /* runtime already shut down — nothing to reconcile */ }
    }, 4000);
    timer.unref?.();
    this.cancelTimers.set(id, timer);
    return { id, cancelling: true };
  }

  getJob(id) {
    const r = this.store.get('SELECT * FROM training_jobs WHERE id = ?', id);
    return r ? { ...r, spec: safeParse(r.spec_json), live: this.processes.has(id) } : null;
  }

  listJobs({ status = null, limit = JOB_RETENTION_LIMIT } = {}) {
    const rows = status
      ? this.store.all('SELECT * FROM training_jobs WHERE status = ? ORDER BY created DESC LIMIT ?', status, limit)
      : this.store.all('SELECT * FROM training_jobs ORDER BY created DESC LIMIT ?', limit);
    return rows.map((r) => ({ ...r, spec: safeParse(r.spec_json), live: this.processes.has(r.id) }));
  }

  /** Read the tail of a job's trainer log. Bounded — never the whole file. */
  logTail(id, { bytes = 8192 } = {}) {
    const job = this.getJob(id);
    if (!job) throw new Error(`training job ${id} not found`);
    const logPath = path.join(job.job_dir, 'trainer.log');
    if (!fs.existsSync(logPath)) return { log: '', bytes: 0 };
    const size = fs.statSync(logPath).size;
    const start = Math.max(0, size - Math.min(bytes, 65536));
    const fd = fs.openSync(logPath, 'r');
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return { log: buf.toString('utf8'), bytes: size, truncated: start > 0 };
    } finally {
      fs.closeSync(fd);
    }
  }

  /** On boot: reconcile jobs whose process died with the previous runtime. */
  reconcile() {
    const orphans = this.store.all("SELECT id FROM training_jobs WHERE status IN ('running','cancelling','queued')");
    for (const o of orphans) {
      this.store.run("UPDATE training_jobs SET status = 'failed', error = 'runtime restarted — trainer process state unknown; resubmit to retry', updated = ?, completed = ?, pid = NULL WHERE id = ?",
        nowIso(), nowIso(), o.id);
      this.#event('fail', { id: o.id, error: 'runtime restart reconcile' });
    }
    return orphans.length;
  }
}

function killTree(pid, done, force = false) {
  if (!pid) { done?.(); return; }
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => done?.());
  } else {
    const signal = force ? 'SIGKILL' : 'SIGTERM';
    try { process.kill(-pid, signal); } catch { /* ignore */ }
    try { process.kill(pid, signal); } catch { /* ignore */ }
    done?.();
  }
}

function safeParse(text) {
  try { return JSON.parse(text || '{}'); } catch { return {}; }
}

function safeParseArray(text) {
  try { const v = JSON.parse(text || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}
