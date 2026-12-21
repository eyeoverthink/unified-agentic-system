// Continuous Goals & SLO Monitors: runs periodic checks, records goal_observations,
// and opens remediation missions (goal_mission_links) after confirm_failures breaches.
import fs from 'node:fs';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { newId, nowIso, errorMessage, truncate } from '../core/util.js';

const execAsync = promisify(exec);

export class GoalMonitor {
  constructor({ store, missions = null, verifier = null, ledger = null, bus = null, fetchFn = null } = {}) {
    this.store = store;
    this.missions = missions;
    this.verifier = verifier;
    this.ledger = ledger;
    this.bus = bus;
    this.fetchFn = fetchFn || globalThis.fetch;
    this.evaluators = new Map();
    this._timer = null;
  }

  registerEvaluator(kind, fn) {
    this.evaluators.set(kind, fn);
  }

  create({ goal, checkSpec = {}, checks = [], everyMinutes = 15, confirmFailures = 2, enabled = true } = {}) {
    if (!goal || !String(goal).trim()) throw new Error('goal description is required');
    const id = newId('gol');
    const created = nowIso();
    this.store.tx(() => {
      this.store.run(
        `INSERT INTO goals (id, goal, check_spec_json, every_minutes, confirm_failures, consecutive_failures, enabled, last_run, created)
         VALUES (?, ?, ?, ?, ?, 0, ?, NULL, ?)`,
        id, String(goal).trim(), JSON.stringify(checkSpec || {}), Math.max(1, Number(everyMinutes) || 15),
        Math.max(1, Number(confirmFailures) || 2), enabled ? 1 : 0, created,
      );
      const list = Array.isArray(checks) && checks.length ? checks : (checkSpec?.kind ? [checkSpec] : []);
      for (const c of list) {
        this.store.run(
          'INSERT INTO goal_checks (id, goal_id, kind, spec_json, created) VALUES (?, ?, ?, ?, ?)',
          newId('gck'), id, String(c.kind || 'custom'), JSON.stringify(c), created,
        );
      }
    });
    this.ledger?.append('goal.create', { id, goal: truncate(goal, 200), confirmFailures }, 'operator');
    return this.get(id);
  }

  get(id) {
    const row = this.store.get('SELECT * FROM goals WHERE id = ?', id);
    if (!row) return null;
    const checks = this.store.all('SELECT * FROM goal_checks WHERE goal_id = ? ORDER BY created ASC', id)
      .map((c) => ({ ...c, spec: JSON.parse(c.spec_json || '{}') }));
    const observations = this.store.all('SELECT * FROM goal_observations WHERE goal_id = ? ORDER BY ts DESC LIMIT 20', id)
      .map((o) => ({ ...o, ok: Boolean(o.ok), metric: JSON.parse(o.metric_json || '{}') }));
    const missions = this.store.all('SELECT * FROM goal_mission_links WHERE goal_id = ? ORDER BY created DESC', id);
    return {
      ...row,
      enabled: Boolean(row.enabled),
      checkSpec: JSON.parse(row.check_spec_json || '{}'),
      checks,
      observations,
      missions,
    };
  }

  list({ enabled = null } = {}) {
    const rows = this.store.all(
      'SELECT * FROM goals WHERE (? IS NULL OR enabled = ?) ORDER BY created DESC LIMIT 200',
      enabled === null ? null : (enabled ? 1 : 0),
      enabled === null ? null : (enabled ? 1 : 0),
    );
    return rows.map((r) => ({ ...r, enabled: Boolean(r.enabled), checkSpec: JSON.parse(r.check_spec_json || '{}') }));
  }

  update(id, patch = {}) {
    const g = this.get(id);
    if (!g) throw new Error(`goal ${id} not found`);
    const nextGoal = patch.goal !== undefined ? String(patch.goal) : g.goal;
    const nextEvery = patch.everyMinutes !== undefined ? Math.max(1, Number(patch.everyMinutes)) : g.every_minutes;
    const nextConfirm = patch.confirmFailures !== undefined ? Math.max(1, Number(patch.confirmFailures)) : g.confirm_failures;
    const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (g.enabled ? 1 : 0);
    const nextSpec = patch.checkSpec !== undefined ? JSON.stringify(patch.checkSpec) : g.check_spec_json;
    this.store.run(
      'UPDATE goals SET goal = ?, check_spec_json = ?, every_minutes = ?, confirm_failures = ?, enabled = ? WHERE id = ?',
      nextGoal, nextSpec, nextEvery, nextConfirm, nextEnabled, id,
    );
    return this.get(id);
  }

  delete(id) {
    this.store.tx(() => {
      this.store.run('DELETE FROM goal_checks WHERE goal_id = ?', id);
      this.store.run('DELETE FROM goal_observations WHERE goal_id = ?', id);
      this.store.run('DELETE FROM goal_mission_links WHERE goal_id = ?', id);
      this.store.run('DELETE FROM goals WHERE id = ?', id);
    });
  }

  async #runSingleCheck(spec) {
    const kind = String(spec?.kind || 'custom');
    if (this.evaluators.has(kind)) {
      return await this.evaluators.get(kind)(spec);
    }
    if (typeof spec?.fn === 'function') {
      return await spec.fn(spec);
    }
    if (kind === 'http') {
      const res = await this.fetchFn(spec.url, { method: spec.method || 'GET' });
      const body = await res.text();
      const expectedStatus = spec.status !== undefined ? Number(spec.status) : null;
      let ok = expectedStatus !== null ? res.status === expectedStatus : (res.status >= 200 && res.status < 300);
      if (ok && spec.bodyIncludes) ok = body.includes(String(spec.bodyIncludes));
      return { ok, metric: { status: res.status, bytes: body.length }, error: ok ? null : `HTTP ${res.status}` };
    }
    if (kind === 'command') {
      try {
        const { stdout } = await execAsync(spec.command, { timeout: Number(spec.timeoutMs) || 10000, windowsHide: true });
        const ok = spec.stdoutIncludes ? stdout.includes(spec.stdoutIncludes) : true;
        return { ok, metric: { stdout: truncate(stdout, 400) }, error: ok ? null : 'stdout mismatch' };
      } catch (err) {
        return { ok: false, metric: { code: err.code ?? 1 }, error: errorMessage(err) };
      }
    }
    if (kind === 'file_exists') {
      const ok = fs.existsSync(spec.path);
      return { ok, metric: { path: spec.path, exists: ok }, error: ok ? null : `missing ${spec.path}` };
    }
    if (kind === 'metric') {
      const val = Number(spec.value);
      const min = spec.min !== undefined ? Number(spec.min) : -Infinity;
      const max = spec.max !== undefined ? Number(spec.max) : Infinity;
      const ok = Number.isFinite(val) && val >= min && val <= max;
      return { ok, metric: { value: val, min, max }, error: ok ? null : `metric ${val} out of range [${min}, ${max}]` };
    }
    if (typeof spec?.ok === 'boolean') {
      return { ok: spec.ok, metric: spec.metric || {}, error: spec.ok ? null : (spec.error || 'check failed') };
    }
    return { ok: true, metric: {}, error: null };
  }

  async evaluate(id, { checkOverride = null } = {}) {
    const g = this.get(id);
    if (!g) throw new Error(`goal ${id} not found`);
    const specs = checkOverride
      ? [checkOverride]
      : (g.checks.length ? g.checks.map((c) => c.spec) : [g.checkSpec]);

    const results = [];
    for (const spec of specs) {
      try {
        results.push(await this.#runSingleCheck(spec));
      } catch (err) {
        results.push({ ok: false, metric: {}, error: errorMessage(err) });
      }
    }

    const ok = results.every((r) => Boolean(r.ok));
    const errText = results.filter((r) => !r.ok).map((r) => r.error || 'failed').join('; ') || null;
    const metric = { checks: results.map((r) => r.metric || {}) };
    const ts = nowIso();
    const obsId = newId('gob');

    const consecutive = ok ? 0 : (g.consecutive_failures + 1);
    this.store.tx(() => {
      this.store.run(
        'INSERT INTO goal_observations (id, goal_id, ok, metric_json, error, ts) VALUES (?, ?, ?, ?, ?, ?)',
        obsId, id, ok ? 1 : 0, JSON.stringify(metric), errText, ts,
      );
      this.store.run('UPDATE goals SET consecutive_failures = ?, last_run = ? WHERE id = ?', consecutive, ts, id);
    });

    let missionOpened = null;
    if (!ok && consecutive >= g.confirm_failures && this.missions) {
      // Avoid opening duplicate active remediation missions for the same goal
      const existingActive = this.store.get(
        `SELECT m.id FROM goal_mission_links l JOIN missions m ON m.id = l.mission_id
         WHERE l.goal_id = ? AND m.status IN ('queued','planning','running','synthesizing') LIMIT 1`,
        id,
      );
      if (!existingActive) {
        const createdMission = this.missions.create(
          `Remediate breached goal "${g.goal}" (${consecutive} consecutive failures): ${errText || 'check failed'}`,
          { mode: 'standard', autoStart: g.checkSpec?.autoStartMission !== false },
        );
        this.store.run(
          'INSERT OR IGNORE INTO goal_mission_links (goal_id, mission_id, created) VALUES (?, ?, ?)',
          id, createdMission.id, ts,
        );
        missionOpened = createdMission;
        this.ledger?.append('goal.breach_mission', { goalId: id, missionId: createdMission.id, consecutiveFailures: consecutive }, 'goals');
        this.bus?.publish('goal.breach', { goalId: id, missionId: createdMission.id, consecutiveFailures: consecutive, error: errText });
      }
    }

    this.bus?.publish('goal.observation', { goalId: id, ok, consecutiveFailures: consecutive, error: errText });
    return { goal: this.get(id), observation: { id: obsId, ok, metric, error: errText, ts }, consecutiveFailures: consecutive, missionOpened };
  }

  async tick(nowMs = Date.now()) {
    const due = [];
    for (const g of this.list({ enabled: true })) {
      const last = g.last_run ? Date.parse(g.last_run) : 0;
      if (!last || nowMs - last >= g.every_minutes * 60000) {
        due.push(await this.evaluate(g.id));
      }
    }
    return due;
  }

  start(intervalMs = 60000) {
    if (this._timer) return;
    this._timer = setInterval(() => { this.tick().catch(() => {}); }, Math.max(1000, intervalMs));
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }
}
