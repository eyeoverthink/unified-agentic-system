// Ouroboros: the measured-change loop. Mutations (from operators or agents) are applied to a
// managed project, the project's own verification command is run before AND after, and the
// change is kept only when measurement says it did not regress — otherwise files are restored
// byte-for-byte. The loop does not invent improvements; it judges them, honestly, with evidence.
// Continuous deployment mode: measurement-only cycles on a cadence prove a project still passes
// its own gates and record drift.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const VERIFY_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes hard cap per verification run
const OUTPUT_CAP = 256 * 1024;

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// parse pass/fail counts from verification output — node --test style by default,
// configurable per project. Exit code is always recorded; counts are evidence, not truth theater.
export function parseMetrics(output, exitCode, patterns = {}) {
  const passRe = patterns.pass ? new RegExp(patterns.pass) : /[ℹ✔]?\s*pass\s+(\d+)/i;
  const failRe = patterns.fail ? new RegExp(patterns.fail) : /[ℹ✖]?\s*fail\s+(\d+)/i;
  const passMatch = output.match(passRe);
  const failMatch = output.match(failRe);
  return {
    exitCode,
    pass: passMatch ? Number(passMatch[1]) : null,
    fail: failMatch ? Number(failMatch[1]) : null,
    ok: exitCode === 0 && (failMatch ? Number(failMatch[1]) === 0 : true),
  };
}

export function runCommand(command, { cwd, timeoutMs = VERIFY_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const isWin = process.platform === 'win32';
    // scrub test-runner context env so a project verification that itself uses node --test
    // is not falsely suppressed as "recursive" when the host process is also a test runner
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('NODE_TEST') || key === 'NODE_V8_COVERAGE') delete env[key];
    }
    const child = spawn(isWin ? 'cmd.exe' : '/bin/sh', isWin ? ['/c', command] : ['-c', command], {
      cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env,
    });
    let out = '';
    let truncated = false;
    const cap = (chunk) => {
      if (out.length < OUTPUT_CAP) out += chunk.toString('utf8');
      else truncated = true;
    };
    child.stdout.on('data', cap);
    child.stderr.on('data', cap);
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, output: `spawn error: ${err.message}`, durationMs: Date.now() - started, timedOut: false, truncated });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const timedOut = Date.now() - started >= timeoutMs - 50 && signal === 'SIGKILL';
      resolve({ exitCode: code ?? -1, output: out, durationMs: Date.now() - started, timedOut, truncated });
    });
  });
}

export class OuroborosLoop {
  constructor({ store, ledger }) {
    this.store = store;
    this.ledger = ledger;
  }

  // ---------- managed project registry ----------
  registerProject({ path: projectPath, name = null, verifyCommand, passPattern = null, failPattern = null, actor = 'operator' }) {
    const abs = path.resolve(projectPath);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`project directory not found: ${projectPath}`);
    if (!verifyCommand || typeof verifyCommand !== 'string') throw new Error('verifyCommand required — the loop judges by the project\'s own verification');
    const existing = this.store.get('SELECT id FROM ouroboros_projects WHERE path = ?', abs);
    if (existing) throw new Error(`project already registered: ${abs}`);
    const id = `obp_${crypto.randomBytes(8).toString('hex')}`;
    const now = new Date().toISOString();
    this.store.run(
      'INSERT INTO ouroboros_projects (id, path, name, verify_command, pass_pattern, fail_pattern, created, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, abs, name || path.basename(abs), verifyCommand, passPattern, failPattern, now, actor
    );
    this.ledger.append('ouroboros.project_registered', { id, path: abs, verifyCommand }, actor);
    return this.getProject(id);
  }

  getProject(id) {
    const row = this.store.get('SELECT * FROM ouroboros_projects WHERE id = ?', id);
    return row || null;
  }

  listProjects() {
    return this.store.all('SELECT * FROM ouroboros_projects ORDER BY created DESC').map((r) => ({
      ...r,
      cycles: this.store.get('SELECT COUNT(*) AS n FROM ouroboros_cycles WHERE project_id = ?', r.id)?.n ?? 0,
      lastCycle: this.store.get('SELECT verdict, finished, id FROM ouroboros_cycles WHERE project_id = ? ORDER BY started DESC LIMIT 1', r.id) || null,
    }));
  }

  unregisterProject(id, { actor = 'operator' } = {}) {
    const row = this.getProject(id);
    if (!row) throw new Error(`project ${id} not found`);
    this.store.run('DELETE FROM ouroboros_projects WHERE id = ?', id);
    this.ledger.append('ouroboros.project_unregistered', { id, path: row.path }, actor);
    return { id, removed: true };
  }

  // ---------- measurement ----------
  async measure(project) {
    const result = await runCommand(project.verify_command, { cwd: project.path });
    const metrics = parseMetrics(result.output, result.exitCode, { pass: project.pass_pattern, fail: project.fail_pattern });
    return {
      ...metrics,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      outputTail: result.output.slice(-4000),
      outputTruncated: result.truncated,
    };
  }

  // judgment: after must not regress versus baseline.
  // regression = newly nonzero exit code, increased failures, or decreased passes.
  judge(baseline, after) {
    if (after.timedOut) return { verdict: 'regressed', reason: 'verification timed out after the mutation' };
    if (!after.ok) {
      if (baseline.ok) return { verdict: 'regressed', reason: `verification now failing (exit ${after.exitCode}) — it passed before` };
    }
    if (after.fail !== null && baseline.fail !== null && after.fail > baseline.fail) {
      return { verdict: 'regressed', reason: `failures increased ${baseline.fail} → ${after.fail}` };
    }
    if (after.pass !== null && baseline.pass !== null && after.pass < baseline.pass) {
      return { verdict: 'regressed', reason: `passes decreased ${baseline.pass} → ${after.pass}` };
    }
    if (!after.ok && !baseline.ok) {
      return { verdict: 'regressed', reason: 'verification was already failing and still fails — a mutation may not hide behind a broken baseline' };
    }
    const improved = (after.pass !== null && baseline.pass !== null && after.pass > baseline.pass)
      || (after.fail !== null && baseline.fail !== null && after.fail < baseline.fail);
    return { verdict: improved ? 'improved' : 'kept', reason: improved ? 'metrics improved' : 'no regression measured' };
  }

  // ---------- the cycle ----------
  // mutation: { files: [{ path, content }] } — explicit writes, applied after byte-backup;
  // or null for a measurement-only (continuous verification) cycle.
  async cycle({ projectId, mutation = null, actor = 'operator', mutationLabel = '' }) {
    const project = this.getProject(projectId);
    if (!project) throw new Error(`project ${projectId} not found`);
    const id = `obc_${crypto.randomBytes(8).toString('hex')}`;
    const started = new Date().toISOString();

    // 1. baseline measurement — the loop never judges without a before
    const baseline = await this.measure(project);

    // 2. backup bytes of every file the mutation will touch (plus parent dirs record)
    const backups = new Map();
    if (mutation?.files?.length) {
      for (const f of mutation.files) {
        const abs = path.resolve(project.path, f.path);
        if (!abs.startsWith(path.resolve(project.path))) throw new Error(`mutation path escapes the project: ${f.path}`);
        backups.set(abs, fs.existsSync(abs) ? fs.readFileSync(abs) : null);
      }
    }

    // 3. apply the mutation
    let applied = [];
    if (mutation?.files?.length) {
      for (const f of mutation.files) {
        const abs = path.resolve(project.path, f.path);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, f.content, 'utf8');
        applied.push(f.path);
      }
    }

    // 4. after measurement
    const after = await this.measure(project);

    // 5. judgment
    let verdictDetail;
    if (!mutation?.files?.length) {
      verdictDetail = { verdict: 'measurement-only', reason: 'no mutation — continuous verification cycle' };
    } else {
      verdictDetail = this.judge(baseline, after);
    }

    // 6. rollback when regressed — restore bytes exactly
    let rolledBack = false;
    if (mutation?.files?.length && verdictDetail.verdict === 'regressed') {
      for (const [abs, bytes] of backups) {
        if (bytes === null) {
          try { fs.unlinkSync(abs); } catch { /* ignore */ }
        } else {
          fs.writeFileSync(abs, bytes);
        }
      }
      rolledBack = true;
      // prove the rollback: files must be byte-identical to backup now
      for (const [abs, bytes] of backups) {
        if (bytes !== null && fs.existsSync(abs)) {
          const nowBytes = fs.readFileSync(abs);
          if (sha256(nowBytes) !== sha256(bytes)) {
            verdictDetail.reason += ' — WARNING: rollback verification mismatch on ' + path.basename(abs);
          }
        }
      }
    }

    const finished = new Date().toISOString();
    const record = {
      baseline: { ...baseline, outputTail: undefined },
      after: { ...after, outputTail: undefined },
      baselineOutputTail: baseline.outputTail,
      afterOutputTail: after.outputTail,
    };
    this.store.run(
      `INSERT INTO ouroboros_cycles (id, project_id, started, finished, verdict, reason, mutation_label, files, baseline_json, after_json, rolled_back, actor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, projectId, started, finished, verdictDetail.verdict, verdictDetail.reason, mutationLabel || null,
      JSON.stringify(applied), JSON.stringify(record.baseline), JSON.stringify(record.after), rolledBack ? 1 : 0, actor
    );
    this.ledger.append('ouroboros.cycle', {
      id, project: projectId, verdict: verdictDetail.verdict, rolledBack,
      baseline: { pass: baseline.pass, fail: baseline.fail, ok: baseline.ok },
      after: { pass: after.pass, fail: after.fail, ok: after.ok },
      files: applied,
    }, actor);

    return {
      id, project: projectId, verdict: verdictDetail.verdict, reason: verdictDetail.reason,
      rolledBack, files: applied,
      baseline: record.baseline, after: record.after,
      started, finished,
    };
  }

  cycles({ projectId = null, limit = 50 } = {}) {
    const sql = projectId
      ? 'SELECT * FROM ouroboros_cycles WHERE project_id = ? ORDER BY started DESC LIMIT ?'
      : 'SELECT * FROM ouroboros_cycles ORDER BY started DESC LIMIT ?';
    const rows = projectId ? this.store.all(sql, projectId, limit) : this.store.all(sql, limit);
    return rows.map((r) => ({
      ...r,
      files: JSON.parse(r.files || '[]'),
      baseline: JSON.parse(r.baseline_json || '{}'),
      after: JSON.parse(r.after_json || '{}'),
      baseline_json: undefined, after_json: undefined,
    }));
  }

  stats() {
    const rows = this.store.all('SELECT verdict, COUNT(*) AS n FROM ouroboros_cycles GROUP BY verdict');
    const byVerdict = {};
    for (const r of rows) byVerdict[r.verdict] = r.n;
    return {
      projects: this.store.get('SELECT COUNT(*) AS n FROM ouroboros_projects')?.n ?? 0,
      cycles: this.store.get('SELECT COUNT(*) AS n FROM ouroboros_cycles')?.n ?? 0,
      rolledBack: this.store.get('SELECT COUNT(*) AS n FROM ouroboros_cycles WHERE rolled_back = 1')?.n ?? 0,
      byVerdict,
    };
  }
}
