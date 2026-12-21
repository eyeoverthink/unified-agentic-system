// Routine Scheduler: 5-field CRON_TZ=<IANA> evaluator using Intl.DateTimeFormat,
// next-run calculator, missed-run recovery, --reuse-conversation, check scripts,
// and direct Agency routing for `agentapi new-conversation -- <prompt>`.
import { newId, nowIso, sha256, errorMessage, truncate } from '../core/util.js';
import { runSandboxedJs } from '../core/sandbox-js.js';

const MONTH_NAMES = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const DOW_NAMES = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const WEEKDAY_SHORT = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

const dtfCache = new Map();
function getFormatter(tz) {
  if (dtfCache.has(tz)) return dtfCache.get(tz);
  // Throws RangeError if tz is not a valid IANA time zone
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  });
  dtfCache.set(tz, fmt);
  return fmt;
}

export function getZonedParts(date, tz = 'UTC') {
  const fmt = getFormatter(tz);
  const parts = fmt.formatToParts(date instanceof Date ? date : new Date(date));
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = Number(map.hour);
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: hour === 24 ? 0 : hour,
    minute: Number(map.minute),
    dow: WEEKDAY_SHORT[map.weekday] ?? 0,
  };
}

function parseField(raw, min, max, names = null, isDow = false) {
  const s = String(raw).trim().toLowerCase();
  if (!s) throw new Error('empty cron field');
  const values = new Set();
  const normalizeNum = (tok) => {
    if (names && tok in names) return names[tok];
    if (!/^\d+$/.test(tok)) throw new Error(`invalid cron token "${tok}"`);
    let n = Number(tok);
    if (isDow && n === 7) n = 0;
    if (n < min || n > max) throw new Error(`cron value ${n} out of range [${min}, ${max}]`);
    return n;
  };

  for (const part of s.split(',')) {
    const [rangeStr, stepStr] = part.split('/');
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`invalid cron step "${stepStr}"`);
    let lo, hi;
    if (rangeStr === '*') {
      lo = min;
      hi = max;
    } else if (rangeStr.includes('-')) {
      const [a, b] = rangeStr.split('-');
      lo = normalizeNum(a);
      hi = normalizeNum(b);
      if (isDow && b === '7') hi = 6;
      if (lo > hi) throw new Error(`invalid cron range "${rangeStr}"`);
    } else {
      const v = normalizeNum(rangeStr);
      if (stepStr === undefined) {
        values.add(v);
        continue;
      }
      lo = v;
      hi = max;
    }
    for (let v = lo; v <= hi; v += step) {
      values.add(isDow && v === 7 ? 0 : v);
    }
  }
  return {
    wildcard: s === '*',
    values,
  };
}

export function parseCronSpec(expr, defaultTz = 'UTC') {
  let s = String(expr || '').trim();
  let tz = defaultTz || 'UTC';
  const tzMatch = s.match(/^(?:CRON_TZ|TZ)=([^\s]+)\s+([\s\S]+)$/);
  if (tzMatch) {
    tz = tzMatch[1];
    s = tzMatch[2].trim();
  }
  // Validate IANA timezone
  getFormatter(tz);

  const fields = s.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Expected 5-field cron expression, got ${fields.length}: "${s}"`);
  }
  const [minRaw, hourRaw, domRaw, monRaw, dowRaw] = fields;
  return {
    raw: expr,
    cron: fields.join(' '),
    tz,
    minute: parseField(minRaw, 0, 59),
    hour: parseField(hourRaw, 0, 23),
    dom: parseField(domRaw, 1, 31),
    month: parseField(monRaw, 1, 12, MONTH_NAMES),
    dow: parseField(dowRaw, 0, 6, DOW_NAMES, true),
  };
}

export function cronMatches(parsed, date) {
  const p = getZonedParts(date, parsed.tz);
  if (!parsed.minute.values.has(p.minute)) return false;
  if (!parsed.hour.values.has(p.hour)) return false;
  if (!parsed.month.values.has(p.month)) return false;
  const domMatch = parsed.dom.values.has(p.day);
  const dowMatch = parsed.dow.values.has(p.dow);
  // Standard Vixie cron semantics: if both dom and dow are restricted, either matching triggers
  if (!parsed.dom.wildcard && !parsed.dow.wildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

export function nextCronRun(expr, afterDate = new Date(), defaultTz = 'UTC') {
  const parsed = typeof expr === 'string' ? parseCronSpec(expr, defaultTz) : expr;
  const startMs = (afterDate instanceof Date ? afterDate.getTime() : Date.parse(afterDate)) || Date.now();
  let t = Math.floor(startMs / 60000) * 60000 + 60000;
  const maxMinutes = 366 * 24 * 60;
  const endMs = t + maxMinutes * 60000;

  while (t <= endMs) {
    const p = getZonedParts(new Date(t), parsed.tz);
    const monthOk = parsed.month.values.has(p.month);
    const domMatch = parsed.dom.values.has(p.day);
    const dowMatch = parsed.dow.values.has(p.dow);
    const dayOk = (!parsed.dom.wildcard && !parsed.dow.wildcard) ? (domMatch || dowMatch) : (domMatch && dowMatch);

    if (!monthOk || !dayOk) {
      // Safe jump: align to next hour boundary when well before midnight, else <=30m steps so midnight DST never skips :00/:30
      const stepMins = p.hour < 22 ? (60 - p.minute) : Math.min(30, 60 - p.minute);
      t += Math.max(1, stepMins) * 60000;
      continue;
    }
    if (!parsed.hour.values.has(p.hour)) {
      // Safe jump: never step past :00 of the next existing local hour (including DST spring-forward)
      const stepMins = Math.min(30, 60 - p.minute);
      t += Math.max(1, stepMins) * 60000;
      continue;
    }
    if (parsed.minute.values.has(p.minute)) {
      return new Date(t);
    }
    t += 60000;
  }
  throw new Error(`No cron run found within 366 days for "${parsed.raw}"`);
}

/**
 * Parse `agentapi new-conversation [--model=...] -- <prompt>` command tokens or args array.
 */
export function parseAgentApiCommand(argsOrPrompt) {
  if (Array.isArray(argsOrPrompt)) {
    let reuseConversation = false;
    let model = null;
    let prompt = '';
    const sepIdx = argsOrPrompt.indexOf('--');
    const head = sepIdx >= 0 ? argsOrPrompt.slice(0, sepIdx) : argsOrPrompt;
    for (const tok of head) {
      if (tok === '--reuse-conversation') reuseConversation = true;
      else if (String(tok).startsWith('--model=')) model = String(tok).slice(8);
    }
    if (sepIdx >= 0) {
      prompt = argsOrPrompt.slice(sepIdx + 1).join(' ');
    } else if (argsOrPrompt.includes('new-conversation')) {
      const idx = argsOrPrompt.indexOf('new-conversation');
      prompt = argsOrPrompt.slice(idx + 1).filter((t) => !String(t).startsWith('--')).join(' ');
    }
    return { isAgentApi: argsOrPrompt.includes('agentapi'), reuseConversation, model, prompt };
  }
  const s = String(argsOrPrompt || '').trim();
  const m = s.match(/^agentapi\s+new-conversation\b([\s\S]*?)\s+--\s+([\s\S]+)$/);
  if (m) {
    const flags = m[1] || '';
    const modelMatch = flags.match(/--model=([^\s]+)/);
    return {
      isAgentApi: true,
      reuseConversation: /--reuse-conversation/.test(flags),
      model: modelMatch ? modelMatch[1] : null,
      prompt: m[2].trim(),
    };
  }
  return { isAgentApi: false, reuseConversation: false, model: null, prompt: s };
}

export class RoutineScheduler {
  constructor({ store, agents = null, runtime = null, missions = null, bus = null, ledger = null, cfg = null } = {}) {
    this.store = store;
    this.agents = agents;
    this.runtime = runtime;
    this.missions = missions;
    this.bus = bus;
    this.ledger = ledger;
    this.cfg = cfg;
    this._timer = null;
  }

  create({
    id = null,
    name,
    agentId = 'lumen',
    cron,
    tz = null,
    prompt,
    reuseConversation = false,
    sidecarId = null,
    enabled = false,
    checkScript = null,
    webhookKey = null,
  } = {}) {
    if (!name || !String(name).trim()) throw new Error('routine name is required');
    if (!cron) throw new Error('cron expression is required');
    const parsed = parseCronSpec(cron, tz || 'UTC');
    const rid = id || newId('rtn');
    const created = nowIso();
    const nextRun = nextCronRun(parsed, new Date(), parsed.tz).toISOString();

    this.store.run(
      `INSERT INTO routines (id, name, agent_id, cron, tz, prompt, reuse_conversation, sidecar_id, enabled, check_script, webhook_key_hash, last_run, next_run, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      rid,
      String(name).trim(),
      String(agentId || 'lumen'),
      parsed.cron,
      parsed.tz,
      String(prompt || ''),
      reuseConversation ? 1 : 0,
      sidecarId,
      enabled ? 1 : 0,
      checkScript,
      webhookKey ? sha256(webhookKey) : null,
      nextRun,
      created,
    );
    this.ledger?.append('routine.create', { id: rid, name, agentId, cron: parsed.cron, tz: parsed.tz, enabled: Boolean(enabled) }, 'operator');
    this.bus?.publish('routine.create', { id: rid, name, enabled: Boolean(enabled), nextRun });
    return this.get(rid);
  }

  get(id) {
    const r = this.store.get('SELECT * FROM routines WHERE id = ?', id);
    if (!r) return null;
    return {
      ...r,
      reuse_conversation: Boolean(r.reuse_conversation),
      enabled: Boolean(r.enabled),
    };
  }

  list({ enabled = null } = {}) {
    const rows = this.store.all(
      'SELECT * FROM routines WHERE (? IS NULL OR enabled = ?) ORDER BY created DESC LIMIT 200',
      enabled === null ? null : (enabled ? 1 : 0),
      enabled === null ? null : (enabled ? 1 : 0),
    );
    return rows.map((r) => ({ ...r, reuse_conversation: Boolean(r.reuse_conversation), enabled: Boolean(r.enabled) }));
  }

  update(id, patch = {}) {
    const cur = this.get(id);
    if (!cur) throw new Error(`routine ${id} not found`);
    const nextCron = patch.cron !== undefined ? patch.cron : cur.cron;
    const nextTz = patch.tz !== undefined ? patch.tz : cur.tz;
    const parsed = parseCronSpec(nextCron, nextTz);
    const nextRun = (patch.cron !== undefined || patch.tz !== undefined)
      ? nextCronRun(parsed, new Date(), parsed.tz).toISOString()
      : cur.next_run;

    this.store.run(
      `UPDATE routines SET name = ?, agent_id = ?, cron = ?, tz = ?, prompt = ?, reuse_conversation = ?, enabled = ?, check_script = ?, next_run = ? WHERE id = ?`,
      patch.name !== undefined ? String(patch.name) : cur.name,
      patch.agentId !== undefined ? String(patch.agentId) : cur.agent_id,
      parsed.cron,
      parsed.tz,
      patch.prompt !== undefined ? String(patch.prompt) : cur.prompt,
      patch.reuseConversation !== undefined ? (patch.reuseConversation ? 1 : 0) : (cur.reuse_conversation ? 1 : 0),
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : (cur.enabled ? 1 : 0),
      patch.checkScript !== undefined ? patch.checkScript : cur.check_script,
      nextRun,
      id,
    );
    return this.get(id);
  }

  enable(id) { return this.update(id, { enabled: true }); }
  disable(id) { return this.update(id, { enabled: false }); }

  delete(id) {
    this.store.tx(() => {
      this.store.run('DELETE FROM routine_runs WHERE routine_id = ?', id);
      this.store.run('DELETE FROM routines WHERE id = ?', id);
    });
  }

  connectAgent(routineId, agentId) {
    return this.update(routineId, { agentId });
  }

  disconnectAgent(routineId) {
    return this.update(routineId, { agentId: 'unassigned' });
  }

  async #runCheckScript(routine) {
    if (!routine.check_script) return { ok: true, skipped: false };
    try {
      const code = `const out = (() => { ${routine.check_script} })(); console.log(JSON.stringify({ ok: Boolean(out) }));`;
      const res = await runSandboxedJs(code, { timeoutMs: 5000, cwd: this.cfg?.workspaceDir || process.cwd() });
      const parsed = JSON.parse(String(res.stdout || '{}').trim() || '{}');
      return { ok: Boolean(parsed.ok), skipped: !parsed.ok };
    } catch (err) {
      return { ok: false, skipped: false, error: errorMessage(err) };
    }
  }

  async runRoutine(id, { trigger = 'manual', input = null, now = new Date() } = {}) {
    const routine = this.get(id);
    if (!routine) throw new Error(`routine ${id} not found`);
    const runId = newId('rrn');
    const started = nowIso();
    this.store.run(
      "INSERT INTO routine_runs (id, routine_id, status, output, error, started, finished) VALUES (?, ?, 'running', NULL, NULL, ?, NULL)",
      runId, id, started,
    );

    try {
      const check = await this.#runCheckScript(routine);
      if (check.skipped) {
        const finished = nowIso();
        this.store.run("UPDATE routine_runs SET status = 'skipped', output = 'check_script returned false', finished = ? WHERE id = ?", finished, runId);
        return this.getRun(runId);
      }
      if (!check.ok) {
        throw new Error(`check_script failed: ${check.error}`);
      }

      const cmdInfo = parseAgentApiCommand(routine.prompt);
      const reuse = routine.reuse_conversation || cmdInfo.reuseConversation;
      const convKey = `routine_conv:${routine.id}`;
      let conversationId = reuse ? this.store.kvGet(convKey, null) : null;
      if (!conversationId) {
        conversationId = newId('conv');
        if (reuse) this.store.kvSet(convKey, conversationId);
      }

      const effectivePrompt = input
        ? `${cmdInfo.prompt}\n\nTrigger (${trigger}): ${typeof input === 'string' ? input : JSON.stringify(input)}`
        : cmdInfo.prompt;

      let output = '';
      if (this.runtime?.run && routine.agent_id && routine.agent_id !== 'unassigned') {
        const res = await this.runtime.run(routine.agent_id, effectivePrompt, {
          conversationId,
          reuseConversation: reuse,
          model: cmdInfo.model || undefined,
          source: `routine:${routine.id}`,
        });
        output = res?.final ?? JSON.stringify(res);
      } else if (this.missions?.create) {
        const m = this.missions.create(effectivePrompt, { agents: routine.agent_id ? [routine.agent_id] : null });
        const done = await this.missions.waitFor(m.id, 60000);
        output = done?.result?.deliverable || done?.status || '';
      } else {
        output = `dispatched:${routine.agent_id}:${conversationId}:${cmdInfo.prompt}`;
      }

      const finished = nowIso();
      const nextRun = nextCronRun(routine.cron, now, routine.tz).toISOString();
      this.store.tx(() => {
        this.store.run(
          "UPDATE routine_runs SET status = 'completed', output = ?, finished = ? WHERE id = ?",
          truncate(String(output), 8000), finished, runId,
        );
        this.store.run('UPDATE routines SET last_run = ?, next_run = ? WHERE id = ?', finished, nextRun, id);
      });
      this.ledger?.append('routine.run', { routineId: id, runId, trigger, conversationId, reuse, ok: true }, routine.agent_id || 'scheduler');
      this.bus?.publish('routine.run', { routineId: id, runId, status: 'completed', conversationId });
      return { ...this.getRun(runId), conversationId, reuseConversation: reuse };
    } catch (err) {
      const finished = nowIso();
      const msg = errorMessage(err);
      this.store.run("UPDATE routine_runs SET status = 'failed', error = ?, finished = ? WHERE id = ?", msg, finished, runId);
      this.ledger?.append('routine.run', { routineId: id, runId, trigger, ok: false, error: msg }, 'scheduler');
      this.bus?.publish('routine.run', { routineId: id, runId, status: 'failed', error: msg });
      return this.getRun(runId);
    }
  }

  getRun(runId) {
    return this.store.get('SELECT * FROM routine_runs WHERE id = ?', runId) || null;
  }

  runs(routineId = null, limit = 50) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return routineId
      ? this.store.all(`SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY started DESC LIMIT ${lim}`, routineId)
      : this.store.all(`SELECT * FROM routine_runs ORDER BY started DESC LIMIT ${lim}`);
  }

  async recoverMissedRuns(now = new Date()) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    const enabled = this.list({ enabled: true });
    const recovered = [];
    for (const r of enabled) {
      const nextMs = r.next_run ? Date.parse(r.next_run) : 0;
      if (nextMs && nextMs <= nowMs) {
        recovered.push(await this.runRoutine(r.id, { trigger: 'missed_recovery', now }));
      }
    }
    return recovered;
  }

  start(intervalMs = 30000) {
    if (this._timer) return;
    this._timer = setInterval(() => { this.recoverMissedRuns().catch(() => {}); }, Math.max(1000, intervalMs));
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }
}

export function registerTools(registry, deps = {}) {
  const sched = deps.scheduler || deps.automation || deps.routines || deps;
  if (!registry?.register) throw new Error('ToolRegistry with register() is required');

  registry.register({
    name: 'list_routine_flows',
    description: 'List scheduled automation routines and their assigned agents.',
    params: { type: 'object', properties: { enabledOnly: { type: 'boolean' } } },
    risk: 'safe',
    run: async ({ enabledOnly } = {}) => sched.list(enabledOnly ? { enabled: true } : {}),
  });

  registry.register({
    name: 'connect_routine_agents',
    description: 'Assign an agent to execute a scheduled routine.',
    params: {
      type: 'object',
      required: ['routineId', 'agentId'],
      properties: { routineId: { type: 'string' }, agentId: { type: 'string' } },
    },
    risk: 'safe',
    run: async ({ routineId, agentId }) => sched.connectAgent(routineId, agentId),
  });

  registry.register({
    name: 'disconnect_routine_agents',
    description: 'Disconnect the assigned agent from a scheduled routine.',
    params: {
      type: 'object',
      required: ['routineId'],
      properties: { routineId: { type: 'string' } },
    },
    risk: 'safe',
    run: async ({ routineId }) => sched.disconnectAgent(routineId),
  });
}
