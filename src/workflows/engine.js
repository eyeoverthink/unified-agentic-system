// Visual 12-Node + Agency Workflow DAG Engine.
// Supports all 12 OpenBot card types (trigger, agent, llm, condition, approval, output, prompt,
// image, asset, note, shape, text) + Agency node types (input, tool, memory_recall, memory_write,
// transform, merge, mission, human_gate), cycle check, branch pruning, give_answer JSON schema
// validation, concurrency limits, and webhook deployment (/hooks/:id).
import crypto from 'node:crypto';
import { newId, nowIso, sha256, extractJson, truncate, errorMessage, Semaphore } from '../core/util.js';
import { TRIGGER_SOURCES, normalizeTriggerEvent } from './triggers.js';

export const OPENBOT_CARD_TYPES = Object.freeze({
  trigger: 'Workflow entry trigger (manual, schedule, webhook, github, discord, telegram, slack, email)',
  agent: 'Run an agent on a templated task',
  llm: 'Prompt a model role ({{templates}}), optional json and privacy',
  condition: 'Boolean test on a value (contains|equals|regex|truthy|gt|lt)',
  approval: 'Pause for human approval or structured give_answer response',
  output: 'Mark the workflow result',
  prompt: 'Render a reusable prompt template block',
  image: 'Generate or pass an image asset',
  asset: 'Attach a file/media asset descriptor',
  note: 'Visual canvas sticky note (non-blocking annotation)',
  shape: 'Visual canvas shape/frame (non-blocking annotation)',
  text: 'Visual canvas text block (non-blocking annotation / static text)',
});

export const AGENCY_NODE_TYPES = Object.freeze({
  input: 'Workflow input (optionally a field of it)',
  tool: 'Call a tool with templated args',
  memory_recall: 'Hybrid memory search',
  memory_write: 'Write a memory',
  transform: 'Template string, or JSON pick of a path',
  merge: 'Concatenate all upstream outputs',
  mission: 'Run a full mission and wait for the deliverable',
  human_gate: 'Pause until a human approves in the dashboard',
});

export const NODE_TYPES = Object.freeze({
  ...OPENBOT_CARD_TYPES,
  ...AGENCY_NODE_TYPES,
});

const ANNOTATION_TYPES = new Set(['note', 'shape', 'text']);

function getPath(obj, path) {
  if (!path) return obj;
  let cur = obj;
  for (const p of String(path).split('.')) {
    if (cur == null) return undefined;
    if (typeof cur === 'string') {
      const j = extractJson(cur);
      cur = j && typeof j === 'object' ? j : undefined;
      if (cur == null) return undefined;
    }
    cur = cur[p];
  }
  return cur;
}

export function renderTemplate(tpl, scope) {
  return String(tpl ?? '').replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, key) => {
    const [head, ...rest] = key.split('.');
    const base = head === 'input' ? scope.input : scope.nodes[head];
    const v = getPath(base, rest.join('.'));
    if (v === undefined || v === null) return '';
    return typeof v === 'string' ? v : JSON.stringify(v);
  });
}

function renderDeep(value, scope) {
  if (typeof value === 'string') return renderTemplate(value, scope);
  if (Array.isArray(value)) return value.map((v) => renderDeep(v, scope));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, renderDeep(v, scope)]));
  return value;
}

/** Validate `give_answer` / `workflow_answer` payload against a JSON-schema subset. */
export function validateAnswerSchema(value, schema, at = 'answer') {
  if (!schema || typeof schema !== 'object') return [];
  const errs = [];
  const typeOf = (v) => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);
  if (schema.type) {
    const actual = typeOf(value);
    const matches = (t) => (t === 'integer' ? Number.isInteger(value) : t === 'number' ? typeof value === 'number' && Number.isFinite(value) : actual === t);
    const ok = Array.isArray(schema.type) ? schema.type.some(matches) : matches(schema.type);
    if (!ok) return [`${at} must be ${Array.isArray(schema.type) ? schema.type.join('|') : schema.type} (got ${actual})`];
  }
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${at} must be one of ${schema.enum.join(', ')}`);
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errs.push(`${at} shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errs.push(`${at} longer than ${schema.maxLength}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${at} < ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errs.push(`${at} > ${schema.maximum}`);
  }
  if (schema.type === 'object' && value && typeof value === 'object') {
    for (const req of schema.required || []) {
      if (value[req] === undefined) errs.push(`${at}.${req} is required`);
    }
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      if (value[k] !== undefined) errs.push(...validateAnswerSchema(value[k], sub, `${at}.${k}`));
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) {
        if (!(k in (schema.properties || {}))) errs.push(`${at}.${k} is not allowed`);
      }
    }
  }
  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    value.forEach((item, i) => errs.push(...validateAnswerSchema(item, schema.items, `${at}[${i}]`)));
  }
  return errs;
}

export function validateWorkflow(def) {
  const errs = [];
  if (!def || !Array.isArray(def.nodes) || def.nodes.length === 0) return ['workflow needs nodes[]'];
  const ids = new Set();
  for (const n of def.nodes) {
    if (!n.id || !/^[\w-]{1,40}$/.test(n.id)) errs.push(`bad node id ${n.id}`);
    if (ids.has(n.id)) errs.push(`duplicate node id ${n.id}`);
    ids.add(n.id);
    if (!NODE_TYPES[n.type]) errs.push(`node ${n.id}: unknown type ${n.type}`);
    if (n.type === 'trigger' && n.data?.source && !TRIGGER_SOURCES.includes(String(n.data.source).toLowerCase())) {
      errs.push(`node ${n.id}: unknown trigger source ${n.data.source}`);
    }
  }
  for (const e of def.edges || []) {
    if (!ids.has(e.from) || !ids.has(e.to)) errs.push(`edge ${e.from}->${e.to} references unknown node`);
  }
  // Cycle check via Kahn's algorithm
  const indeg = new Map([...ids].map((i) => [i, 0]));
  for (const e of def.edges || []) if (indeg.has(e.to)) indeg.set(e.to, indeg.get(e.to) + 1);
  const q = [...indeg].filter(([, d]) => d === 0).map(([i]) => i);
  let seen = 0;
  while (q.length) {
    const id = q.shift();
    seen++;
    for (const e of def.edges || []) {
      if (e.from === id) {
        indeg.set(e.to, indeg.get(e.to) - 1);
        if (indeg.get(e.to) === 0) q.push(e.to);
      }
    }
  }
  if (seen !== ids.size) errs.push('workflow graph has a cycle');
  return errs;
}

export class WorkflowEngine {
  constructor(deps = {}) {
    Object.assign(this, deps); // store, router, runtime, tools, memory, missions, approvals, ledger, bus, tracer, maxConcurrency
    this.maxConcurrency = Math.max(1, Number(deps.maxConcurrency) || 4);
    this._pendingAnswers = new Map(); // runId -> { nodeId, schema, resolve, reject }
  }

  seedDefaults() {
    for (const wf of SEED_WORKFLOWS) {
      if (!this.get(wf.id)) {
        this.save(wf);
      }
    }
  }

  save({ id = null, name, description = '', def }) {
    const errs = validateWorkflow(def);
    if (errs.length) throw new Error(`invalid workflow: ${errs.join('; ')}`);
    const wid = id || newId('wf');
    const existing = this.store.get('SELECT id, version FROM workflows WHERE id = ?', wid);
    if (existing) {
      this.store.run('UPDATE workflows SET name = ?, description = ?, def = ?, version = version + 1, updated = ? WHERE id = ?', name, description, def, nowIso(), wid);
    } else {
      this.store.run('INSERT INTO workflows (id, name, description, def, created, updated) VALUES (?, ?, ?, ?, ?, ?)', wid, name, description, def, nowIso(), nowIso());
    }
    this.ledger?.append('workflow.save', { id: wid, defHash: sha256(JSON.stringify(def)) }, 'operator');
    return this.get(wid);
  }

  get(id) {
    const r = this.store.get('SELECT * FROM workflows WHERE id = ?', id);
    return r ? { id: r.id, name: r.name, description: r.description, def: JSON.parse(r.def), version: r.version, deployed: Boolean(r.api_key_hash), created: r.created, updated: r.updated } : null;
  }

  list() {
    return this.store.all("SELECT id, name, description, version, api_key_hash IS NOT NULL AS deployed, json_array_length(def, '$.nodes') AS node_count, updated FROM workflows ORDER BY updated DESC LIMIT 200");
  }

  remove(id) {
    this.store.run('DELETE FROM workflows WHERE id = ?', id);
  }

  /** Deploy as webhook API (/hooks/:id): returns raw key once; only SHA-256 hash is stored. */
  deploy(id) {
    if (!this.get(id)) throw new Error('workflow not found');
    const key = `wfk_${crypto.randomBytes(24).toString('base64url')}`;
    this.store.run('UPDATE workflows SET api_key_hash = ? WHERE id = ?', sha256(key), id);
    this.ledger?.append('workflow.deploy', { id }, 'operator');
    return { id, key, endpoint: `/hooks/${id}` };
  }

  undeploy(id) {
    this.store.run('UPDATE workflows SET api_key_hash = NULL WHERE id = ?', id);
  }

  checkKey(id, key) {
    const r = this.store.get('SELECT api_key_hash FROM workflows WHERE id = ?', id);
    if (!r?.api_key_hash || !key) return false;
    const a = Buffer.from(r.api_key_hash);
    const b = Buffer.from(sha256(key));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  async handleWebhook(id, { key = null, headers = {}, body = {} } = {}) {
    const wf = this.get(id);
    if (!wf) return { status: 404, ok: false, error: 'workflow not found' };
    const provided = key || headers['x-agency-key'] || headers['X-Agency-Key'] || '';
    if (!this.checkKey(id, provided)) {
      return { status: 401, ok: false, error: 'invalid or missing x-agency-key' };
    }
    const result = await this.run(id, body);
    const httpStatus = result.status === 'completed' ? 200 : 500;
    return { ...result, runStatus: result.status, status: httpStatus, ok: result.status === 'completed' };
  }

  runs(workflowId = null, limit = 30) {
    const lim = Math.min(200, Math.max(1, limit | 0));
    return workflowId
      ? this.store.all(`SELECT id, workflow_id, status, created, finished, error FROM workflow_runs WHERE workflow_id = ? ORDER BY created DESC LIMIT ${lim}`, workflowId)
      : this.store.all(`SELECT id, workflow_id, status, created, finished, error FROM workflow_runs ORDER BY created DESC LIMIT ${lim}`);
  }

  getRun(id) {
    const r = this.store.get('SELECT * FROM workflow_runs WHERE id = ?', id);
    return r ? { ...r, input: JSON.parse(r.input || 'null'), output: JSON.parse(r.output || 'null'), node_states: JSON.parse(r.node_states || '{}') } : null;
  }

  /** Provide a structured answer (`give_answer`) to a paused approval/human_gate node. */
  answerRun(runId, answer, { approved = true, by = 'operator' } = {}) {
    const pending = this._pendingAnswers.get(runId);
    if (!pending) throw new Error(`no paused approval/answer gate for run ${runId}`);
    if (approved && pending.schema) {
      const errs = validateAnswerSchema(answer, pending.schema);
      if (errs.length) throw new Error(`give_answer schema validation failed: ${errs.join('; ')}`);
    }
    this._pendingAnswers.delete(runId);
    pending.resolve({ approved: Boolean(approved), answer, by });
    return { ok: true, runId, nodeId: pending.nodeId, approved: Boolean(approved) };
  }

  async run(id, input = {}, { signal, maxConcurrency = null } = {}) {
    const wf = this.get(id);
    if (!wf) throw new Error('workflow not found');
    const runId = newId('wr');
    this.store.run('INSERT INTO workflow_runs (id, workflow_id, status, input, created) VALUES (?, ?, ?, ?, ?)', runId, id, 'running', input, nowIso());
    const span = this.tracer?.start(`workflow ${wf.name}`, { kind: 'workflow', traceId: runId, attrs: { workflowId: id } });
    const { nodes, edges = [] } = wf.def;
    const state = Object.fromEntries(nodes.map((n) => [n.id, { status: 'pending' }]));
    const scope = { input, nodes: {} };
    const gate = new Semaphore(maxConcurrency || this.maxConcurrency);

    const incoming = (nid) => edges.filter((e) => e.to === nid);
    const upstreamValues = (nid) => incoming(nid).filter((e) => state[e.from].status === 'done').map((e) => scope.nodes[e.from]).filter((v) => v !== undefined);
    const edgeActive = (e) => {
      const src = state[e.from];
      if (src.status !== 'done') return false;
      if (e.when === undefined || e.when === null) return true;
      return Boolean(scope.nodes[e.from]) === (e.when === true || e.when === 'true');
    };

    try {
      for (;;) {
        if (signal?.aborted) throw new Error('aborted');
        let progressed = false;
        const ready = [];
        for (const n of nodes) {
          if (state[n.id].status !== 'pending') continue;
          const inc = incoming(n.id);
          if (inc.some((e) => ['pending', 'running'].includes(state[e.from].status))) continue;
          if (inc.length && !inc.some(edgeActive)) {
            state[n.id] = { status: 'skipped' };
            progressed = true;
            continue;
          }
          ready.push(n);
        }
        if (!ready.length && !progressed) break;
        await Promise.all(ready.map((n) => gate.run(async () => {
          state[n.id] = { status: 'running', started: Date.now() };
          this.bus?.publish('workflow.node', { runId, node: n.id, status: 'running' });
          try {
            const out = await this.#exec(n, scope, upstreamValues(n.id), { span, runId, signal });
            scope.nodes[n.id] = out;
            state[n.id] = { status: 'done', ms: Date.now() - state[n.id].started, preview: truncate(typeof out === 'string' ? out : JSON.stringify(out), 300) };
          } catch (e) {
            state[n.id] = { status: 'failed', error: errorMessage(e) };
            throw new Error(`node ${n.id} failed: ${errorMessage(e)}`);
          } finally {
            this.bus?.publish('workflow.node', { runId, node: n.id, status: state[n.id].status });
          }
        })));
      }
      const outNode = nodes.find((n) => n.type === 'output' && state[n.id].status === 'done');
      let output;
      if (outNode) {
        output = scope.nodes[outNode.id];
      } else {
        const execNodes = [...nodes].reverse().filter((n) => !ANNOTATION_TYPES.has(n.type) && state[n.id].status === 'done');
        const fallbackNode = execNodes[0] || [...nodes].reverse().find((n) => state[n.id].status === 'done');
        output = fallbackNode ? scope.nodes[fallbackNode.id] : null;
      }
      this.store.run("UPDATE workflow_runs SET status = 'completed', output = ?, node_states = ?, finished = ? WHERE id = ?", { result: output ?? null }, state, nowIso(), runId);
      span?.end('ok');
      this.ledger?.append('workflow.run', { workflowId: id, runId, ok: true }, 'agency');
      return { runId, status: 'completed', output, nodes: state };
    } catch (e) {
      this._pendingAnswers.delete(runId);
      this.store.run("UPDATE workflow_runs SET status = 'failed', error = ?, node_states = ?, finished = ? WHERE id = ?", errorMessage(e), state, nowIso(), runId);
      span?.end('error', { error: errorMessage(e) });
      this.ledger?.append('workflow.run', { workflowId: id, runId, ok: false }, 'agency');
      return { runId, status: 'failed', error: errorMessage(e), nodes: state };
    }
  }

  async #exec(node, scope, upstream, { span, runId, signal }) {
    const d = node.data || {};
    const prev = upstream.length ? upstream.at(-1) : scope.input;
    const r = (t) => renderTemplate(t ?? '{{input}}', { ...scope, nodes: { ...scope.nodes, prev } });

    switch (node.type) {
      case 'trigger': {
        const source = String(d.source || scope.input?.trigger?.source || 'manual').toLowerCase();
        const payload = scope.input && Object.keys(scope.input).length ? scope.input : (d.payload || {});
        return normalizeTriggerEvent(source, payload);
      }
      case 'input':
        return d.field ? getPath(scope.input, d.field) : scope.input;
      case 'prompt':
        return r(d.template || d.prompt || d.text || '{{prev}}');
      case 'text':
        return d.text !== undefined ? r(d.text) : (d.content !== undefined ? r(d.content) : prev);
      case 'note':
      case 'shape':
        return d.text !== undefined ? r(d.text) : (d.label !== undefined ? r(d.label) : prev);
      case 'image': {
        const prompt = r(d.prompt || '{{prev}}');
        if (this.tools?.has?.('generate_image')) {
          const res = await this.tools.call('generate_image', { prompt, model: d.model, aspectRatio: d.aspectRatio }, { agentId: 'workflow', span });
          if (!res.ok) throw new Error(res.output);
          return res.data ?? res.output;
        }
        return { kind: 'image', prompt, model: d.model || 'default', url: d.url || null };
      }
      case 'asset':
        return {
          kind: 'asset',
          name: r(d.name || 'asset'),
          mimeType: d.mimeType || 'application/octet-stream',
          uri: d.uri ? r(d.uri) : null,
          data: d.data !== undefined ? renderDeep(d.data, { ...scope, nodes: { ...scope.nodes, prev } }) : prev,
        };
      case 'llm': {
        const res = await this.router.chat({
          role: d.role || 'reason',
          privacy: d.privacy || 'normal',
          json: Boolean(d.json),
          temperature: d.temperature ?? 0.4,
          maxTokens: d.maxTokens || 1200,
          signal,
          span: span?.child(`node ${node.id}`, { kind: 'llm' }),
          messages: [...(d.system ? [{ role: 'system', content: r(d.system) }] : []), { role: 'user', content: r(d.prompt || '{{prev}}') }],
        });
        return d.json ? (extractJson(res.text) ?? res.text) : res.text.trim();
      }
      case 'agent': {
        const res = await this.runtime.run(d.agent || 'lumen', r(d.task || d.prompt || '{{prev}}'), { span, signal, privacy: d.privacy });
        return res.final;
      }
      case 'tool': {
        const res = await this.tools.call(d.tool, renderDeep(d.args || {}, { ...scope, nodes: { ...scope.nodes, prev } }), { agentId: 'workflow', span });
        if (res.pending) {
          const decision = await this.approvals.wait(res.approvalId, d.approvalTimeoutMs || 0);
          if (decision.status !== 'approved') throw new Error(`approval ${decision.status}`);
          const again = await this.tools.call(d.tool, renderDeep(d.args || {}, { ...scope, nodes: { ...scope.nodes, prev } }), { agentId: 'workflow', span, writ: decision.writ });
          if (!again.ok) throw new Error(again.output);
          return again.data ?? again.output;
        }
        if (!res.ok) throw new Error(res.output);
        return res.data ?? res.output;
      }
      case 'memory_recall':
        return (await this.memory.recall(r(d.query || '{{prev}}'), { k: d.k || 5 })).map((m) => ({ id: m.id, kind: m.kind, content: m.content, score: m.score }));
      case 'memory_write':
        return this.memory.write({ content: r(d.content || '{{prev}}'), kind: d.kind || 'fact', tags: d.tags || ['workflow'], source: `workflow:${runId}` });
      case 'condition': {
        const v = d.path ? getPath(prev, d.path) : prev;
        const s = typeof v === 'string' ? v : JSON.stringify(v ?? '');
        switch (d.op || 'truthy') {
          case 'contains': return s.toLowerCase().includes(String(r(d.value)).toLowerCase());
          case 'equals': return s.trim() === String(r(d.value)).trim();
          case 'regex': return new RegExp(d.value, 'i').test(s);
          case 'gt': return Number(v) > Number(d.value);
          case 'lt': return Number(v) < Number(d.value);
          default: return Boolean(v) && s !== 'false' && s !== '""';
        }
      }
      case 'transform':
        return d.pick ? getPath(prev, d.pick) : r(d.template || '{{prev}}');
      case 'merge':
        return upstream.map((u) => (typeof u === 'string' ? u : JSON.stringify(u, null, 2))).join(d.separator ?? '\n\n---\n\n');
      case 'mission': {
        const m = this.missions.create(r(d.goal || '{{prev}}'), { mode: d.mode, privacy: d.privacy });
        const done = await this.missions.waitFor(m.id, d.timeoutMs || 1800000);
        if (done.status !== 'completed') throw new Error(`mission ${done.status}: ${done.error || ''}`);
        return done.result.deliverable;
      }
      case 'approval':
      case 'human_gate': {
        if (d.autoApprove === true) {
          if (d.schema && d.answer !== undefined) {
            const errs = validateAnswerSchema(d.answer, d.schema);
            if (errs.length) throw new Error(`give_answer schema validation failed: ${errs.join('; ')}`);
            return d.answer;
          }
          return prev;
        }
        if (d.schema || !this.approvals) {
          this.bus?.publish('workflow.waiting_answer', { runId, nodeId: node.id, message: r(d.message || 'Approval/answer required'), schema: d.schema || null });
          const decision = await new Promise((resolve, reject) => {
            const timer = d.timeoutMs ? setTimeout(() => { this._pendingAnswers.delete(runId); reject(new Error('approval timeout')); }, d.timeoutMs) : null;
            this._pendingAnswers.set(runId, {
              nodeId: node.id,
              schema: d.schema || null,
              resolve: (val) => { if (timer) clearTimeout(timer); resolve(val); },
              reject: (err) => { if (timer) clearTimeout(timer); reject(err); },
            });
          });
          if (!decision.approved) throw new Error(`${node.type} rejected by ${decision.by}`);
          return decision.answer !== undefined ? decision.answer : prev;
        }
        const apId = this.approvals.request({
          tool: 'workflow_gate',
          args: { runId, node: node.id, message: r(d.message || 'Continue the workflow?'), preview: truncate(typeof prev === 'string' ? prev : JSON.stringify(prev), 1500) },
          reason: `workflow ${node.type}`,
        });
        const decision = await this.approvals.wait(apId, d.timeoutMs || 0);
        if (decision.status !== 'approved') throw new Error(`${node.type} ${decision.status}`);
        return prev;
      }
      case 'output':
        return d.template ? r(d.template) : prev;
      default:
        throw new Error(`unknown node type ${node.type}`);
    }
  }
}

export function registerTools(registry, deps = {}) {
  const wf = deps.workflows || deps;
  if (!registry?.register) throw new Error('ToolRegistry with register() is required');

  registry.register({
    name: 'list_workflows',
    description: 'List saved visual/DAG workflows.',
    params: { type: 'object', properties: {} },
    risk: 'safe',
    run: async () => wf.list(),
  });

  registry.register({
    name: 'read_workflow',
    description: 'Read a workflow definition by id.',
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    risk: 'safe',
    run: async ({ id }) => {
      const found = wf.get(id);
      if (!found) throw new Error(`workflow ${id} not found`);
      return found;
    },
  });

  registry.register({
    name: 'edit_workflow',
    description: 'Create or update a workflow definition (validates node types and cycle freedom).',
    params: {
      type: 'object',
      required: ['name', 'def'],
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        def: { type: 'object' },
      },
    },
    risk: 'safe',
    run: async ({ id, name, description, def }) => wf.save({ id, name, description, def }),
  });

  registry.register({
    name: 'delete_workflow',
    description: 'Delete a workflow by id.',
    params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    risk: 'safe',
    run: async ({ id }) => {
      wf.remove(id);
      return { deleted: true, id };
    },
  });

  registry.register({
    name: 'workflow_run',
    description: 'Execute a workflow by id with an input payload.',
    params: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' }, input: { type: 'object' } },
    },
    risk: 'safe',
    run: async ({ id, input }) => wf.run(id, input || {}),
  });

  registry.register({
    name: 'read_workflow_runs',
    description: 'Read execution history for a workflow (or a specific runId).',
    params: {
      type: 'object',
      properties: { workflowId: { type: 'string' }, runId: { type: 'string' }, limit: { type: 'integer' } },
    },
    risk: 'safe',
    run: async ({ workflowId, runId, limit }) => (runId ? wf.getRun(runId) : wf.runs(workflowId || null, limit || 30)),
  });

  registry.register({
    name: 'workflow_answer',
    description: 'Submit a structured give_answer / approval response to a paused workflow run.',
    params: {
      type: 'object',
      required: ['runId'],
      properties: { runId: { type: 'string' }, answer: {}, approved: { type: 'boolean' } },
    },
    risk: 'safe',
    run: async ({ runId, answer, approved = true }) => wf.answerRun(runId, answer, { approved }),
  });
}

export const SEED_WORKFLOWS = [
  {
    id: 'wf_research_brief', name: 'Research brief', description: 'Scout researches a topic, Lumen writes a brief, Solon reviews it.',
    def: {
      nodes: [
        { id: 'topic', type: 'input', data: { field: 'topic' } },
        { id: 'research', type: 'agent', data: { agent: 'spearhead', task: 'Research this topic and report the key facts with source URLs: {{topic}}' } },
        { id: 'brief', type: 'agent', data: { agent: 'lumen', task: 'Write a one-page brief on "{{topic}}" from these findings. Keep the sources.\n\n{{research}}' } },
        { id: 'review', type: 'llm', data: { role: 'critic', json: true, prompt: 'Review this brief for accuracy and completeness. Return {"score":0..1,"issues":[...]}.\n\n{{brief}}' } },
        { id: 'out', type: 'output', data: { template: '{{brief}}\n\n---\nReview score: {{review.score}}' } },
      ],
      edges: [{ from: 'topic', to: 'research' }, { from: 'research', to: 'brief' }, { from: 'brief', to: 'review' }, { from: 'review', to: 'out' }],
    },
  },
  {
    id: 'wf_verified_code', name: 'Verified code', description: 'ForgeKeeper writes code and proves it in the sandbox; Solon checks it.',
    def: {
      nodes: [
        { id: 'spec', type: 'input', data: { field: 'spec' } },
        { id: 'build', type: 'agent', data: { agent: 'forge_keeper', task: 'Write a self-contained JavaScript solution with tests (console.log the results) and run it with code_run until it passes. Spec: {{spec}}' } },
        { id: 'check', type: 'agent', data: { agent: 'solon', task: 'Verify this solution meets the spec "{{spec}}". Re-run the code with code_run if needed.\n\n{{build}}' } },
        { id: 'out', type: 'merge', data: {} },
      ],
      edges: [{ from: 'spec', to: 'build' }, { from: 'build', to: 'check' }, { from: 'build', to: 'out' }, { from: 'check', to: 'out' }],
    },
  },
  {
    id: 'wf_triage', name: 'Triage router', description: 'Classifies a request and routes it to the analyst or the scribe.',
    def: {
      nodes: [
        { id: 'req', type: 'input', data: { field: 'request' } },
        { id: 'classify', type: 'llm', data: { role: 'fast', json: true, prompt: 'Classify the request. Return {"quantitative": true|false}.\nRequest: {{req}}' } },
        { id: 'isQuant', type: 'condition', data: { path: 'quantitative', op: 'truthy' } },
        { id: 'analyst', type: 'agent', data: { agent: 'tycho', task: '{{req}}' } },
        { id: 'scribe', type: 'agent', data: { agent: 'lumen', task: '{{req}}' } },
        { id: 'out', type: 'merge', data: {} },
      ],
      edges: [{ from: 'req', to: 'classify' }, { from: 'classify', to: 'isQuant' }, { from: 'isQuant', to: 'analyst', when: true }, { from: 'isQuant', to: 'scribe', when: false }, { from: 'analyst', to: 'out' }, { from: 'scribe', to: 'out' }],
    },
  },
  {
    id: 'wf_private_draft', name: 'Private draft (on-device)', description: 'Drafts sensitive text with privacy=private: local GPU or the browser on-device model only, never cloud.',
    def: {
      nodes: [
        { id: 'notes', type: 'input', data: { field: 'notes' } },
        { id: 'draft', type: 'llm', data: { role: 'fast', privacy: 'private', prompt: 'Turn these private notes into a clear, polite draft message:\n{{notes}}' } },
        { id: 'gate', type: 'human_gate', data: { message: 'Approve this private draft?' } },
        { id: 'out', type: 'output', data: {} },
      ],
      edges: [{ from: 'notes', to: 'draft' }, { from: 'draft', to: 'gate' }, { from: 'gate', to: 'out' }],
    },
  },
  {
    id: 'wf_memory_digest', name: 'Memory digest', description: 'Recalls memories on a subject, condenses them, and stores the digest as semantic memory.',
    def: {
      nodes: [
        { id: 'subject', type: 'input', data: { field: 'subject' } },
        { id: 'recall', type: 'memory_recall', data: { query: '{{subject}}', k: 10 } },
        { id: 'digest', type: 'llm', data: { role: 'continuity', prompt: 'Condense these memories about "{{subject}}" into 3-6 durable facts. Memories:\n{{recall}}' } },
        { id: 'store', type: 'memory_write', data: { kind: 'semantic', content: 'Digest on {{subject}}: {{digest}}', tags: ['digest'] } },
        { id: 'out', type: 'output', data: { template: '{{digest}}' } },
      ],
      edges: [{ from: 'subject', to: 'recall' }, { from: 'recall', to: 'digest' }, { from: 'digest', to: 'store' }, { from: 'store', to: 'out' }],
    },
  },
];
