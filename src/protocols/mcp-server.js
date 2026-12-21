// Model Context Protocol Server (OpenBotMcpServer + Kwant /api/mcp/self + SEP-1865 UI resources):
//   - stdio JSON-RPC 2.0
//   - Streamable HTTP (POST /mcp, GET /mcp SSE stream, DELETE /mcp, Mcp-Session-Id, MCP-Protocol-Version)
//   - Scoped mcpAccess grants (budget_usd, max_concurrent, active_calls, revoked)
//   - Serves ui:// MCP Apps resources with MIME `text/html;profile=mcp-app` & enforces visibility: ["app"]
import crypto from 'node:crypto';
import readline from 'node:readline';
import { newId, nowIso, sha256, errorMessage, timingSafeEqualStr } from '../core/util.js';

const PROTOCOL = '2025-06-18';

export class McpGrantStore {
  constructor({ store = null } = {}) {
    this.store = store;
    this.memory = new Map(); // id -> grant
  }

  createGrant({ name, agentIds = ['*'], budgetUsd = null, maxConcurrent = 4 } = {}) {
    const id = newId('grant');
    const token = `uas_mcp_${crypto.randomBytes(24).toString('base64url')}`;
    const tokenSha = sha256(token);
    const created = nowIso();
    const rec = {
      id,
      name: String(name || id),
      token_sha256: tokenSha,
      agentIds: Array.isArray(agentIds) ? agentIds : [String(agentIds)],
      budget_usd: budgetUsd == null ? null : Number(budgetUsd),
      spent_usd: 0,
      max_concurrent: Math.max(1, Number(maxConcurrent) || 4),
      active_calls: 0,
      revoked: 0,
      created,
    };
    if (this.store) {
      this.store.run(
        `INSERT INTO mcp_grants (id, name, token_sha256, agent_ids_json, budget_usd, spent_usd, max_concurrent, active_calls, revoked, created)
         VALUES (?, ?, ?, ?, ?, 0, ?, 0, 0, ?)`,
        id, rec.name, tokenSha, JSON.stringify(rec.agentIds), rec.budget_usd, rec.max_concurrent, created,
      );
    } else {
      this.memory.set(id, rec);
    }
    return { id, name: rec.name, token, agentIds: rec.agentIds, budgetUsd: rec.budget_usd, maxConcurrent: rec.max_concurrent, created };
  }

  listGrants() {
    if (this.store) {
      return this.store.all('SELECT * FROM mcp_grants ORDER BY created DESC').map((r) => ({
        ...r,
        agentIds: JSON.parse(r.agent_ids_json || '[]'),
        revoked: Boolean(r.revoked),
      }));
    }
    return [...this.memory.values()].map((r) => ({ ...r, revoked: Boolean(r.revoked) }));
  }

  revokeGrant(nameOrId) {
    if (this.store) {
      const res = this.store.run('UPDATE mcp_grants SET revoked = 1 WHERE id = ? OR name = ?', nameOrId, nameOrId);
      return res.changes > 0;
    }
    let changed = false;
    for (const g of this.memory.values()) {
      if (g.id === nameOrId || g.name === nameOrId) { g.revoked = 1; changed = true; }
    }
    return changed;
  }

  authenticate(bearerToken) {
    if (!bearerToken) return null;
    const tokenSha = sha256(String(bearerToken));
    if (this.store) {
      const r = this.store.get('SELECT * FROM mcp_grants WHERE token_sha256 = ?', tokenSha);
      return r ? { ...r, agentIds: JSON.parse(r.agent_ids_json || '[]'), revoked: Boolean(r.revoked) } : null;
    }
    for (const g of this.memory.values()) {
      if (g.token_sha256 === tokenSha) return { ...g, revoked: Boolean(g.revoked) };
    }
    return null;
  }

  acquireCall(grantId, estimatedCostUsd = 0.01) {
    const g = this.listGrants().find((x) => x.id === grantId);
    if (!g) return { ok: false, reason: 'grant not found' };
    if (g.revoked) return { ok: false, reason: 'grant revoked' };
    if (g.active_calls >= g.max_concurrent) {
      return { ok: false, reason: `max_concurrent (${g.max_concurrent}) exceeded` };
    }
    const est = Math.max(0, Number(estimatedCostUsd) || 0);
    if (g.budget_usd !== null && g.spent_usd + est > g.budget_usd) {
      return { ok: false, reason: `budget_usd ($${g.budget_usd}) exhausted` };
    }
    if (this.store) {
      this.store.run('UPDATE mcp_grants SET active_calls = active_calls + 1 WHERE id = ?', grantId);
    } else {
      this.memory.get(grantId).active_calls += 1;
    }
    return { ok: true, grant: g };
  }

  releaseCall(grantId, costUsd = 0.01) {
    const safeCost = Math.max(0, Number.isFinite(Number(costUsd)) ? Number(costUsd) : 0.01);
    if (this.store) {
      this.store.run(
        'UPDATE mcp_grants SET active_calls = MAX(0, active_calls - 1), spent_usd = spent_usd + ? WHERE id = ?',
        safeCost, grantId,
      );
    } else if (this.memory.has(grantId)) {
      const g = this.memory.get(grantId);
      g.active_calls = Math.max(0, g.active_calls - 1);
      g.spent_usd += safeCost;
    }
  }
}

export class McpServer {
  constructor(agency = {}, {
    input = process.stdin,
    output = process.stdout,
    log = () => {},
    grants = null,
    apps = null,
    requireGrant = false,
    requireAuth = undefined,
    masterToken = null,
    internalAppToken = null,
  } = {}) {
    this.agency = agency;
    this.input = input;
    this.output = output;
    this.log = log;
    this.grants = grants || new McpGrantStore({ store: agency?.store || null });
    this.apps = apps || agency?.mcpApps || null;
    this.requireGrant = requireGrant;
    this.requireAuth = requireAuth !== undefined ? requireAuth : true;
    this.masterToken = masterToken || agency?.cfg?.apiToken || null;
    this.internalAppToken = internalAppToken || null;
    this.sessions = new Map(); // sessionId -> { id, sseResponses: Set }
    this.extraTools = new Map(); // name -> { def, handler }
    this.extraResources = new Map(); // uri -> { resource, read }
    this.prompts = [];
  }

  registerTool(def, handler) {
    this.extraTools.set(def.name, { def, handler });
  }

  registerResource(resource, readFn) {
    this.extraResources.set(resource.uri, { resource, read: readFn });
  }

  #coreTools() {
    return [
      {
        name: 'agency_mission',
        description: 'Run a full multi-agent mission (plan, execute, verify, synthesize) and return the deliverable.',
        inputSchema: {
          type: 'object',
          required: ['goal'],
          properties: {
            goal: { type: 'string' },
            mode: { type: 'string', enum: ['standard', 'logic_chain', 'consensus'] },
            privacy: { type: 'string', enum: ['normal', 'private'] },
            timeoutSec: { type: 'number' },
          },
        },
      },
      {
        name: 'agency_ask',
        description: 'Ask one specialist agent to do a task.',
        inputSchema: { type: 'object', required: ['agent', 'task'], properties: { agent: { type: 'string' }, task: { type: 'string' } } },
      },
      {
        name: 'agency_agents',
        description: "List the agency's agents with roles, tools and fitness.",
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'memory_search',
        description: "Search the agency's long-term memory.",
        inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' }, k: { type: 'number' } } },
      },
      {
        name: 'memory_save',
        description: "Save a fact to the agency's long-term memory.",
        inputSchema: { type: 'object', required: ['content'], properties: { content: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } } },
      },
      {
        name: 'ledger_verify',
        description: 'Verify the signed hash-chained ledger and return the Merkle root.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'workflow_run',
        description: 'Run a saved workflow by id with a JSON input.',
        inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, input: { type: 'object' } } },
      },
    ];
  }

  listTools({ caller = 'model' } = {}) {
    const tools = [...this.#coreTools()];
    for (const { def } of this.extraTools.values()) {
      const vis = def._meta?.ui?.visibility;
      if (caller === 'model' && Array.isArray(vis) && vis.length > 0 && !vis.includes('model')) continue;
      tools.push(def);
    }
    if (this.apps) {
      for (const t of this.apps.listTools({ caller })) {
        tools.push(t);
      }
    }
    return tools;
  }

  listResources() {
    const out = [];
    for (const { resource } of this.extraResources.values()) out.push(resource);
    if (this.apps) {
      for (const r of this.apps.listResources()) out.push(r);
    }
    return out;
  }

  async readResource(uri) {
    if (this.extraResources.has(uri)) {
      const { resource, read } = this.extraResources.get(uri);
      const data = await read(uri);
      return {
        contents: [
          {
            uri,
            mimeType: resource.mimeType || 'text/plain',
            ...(typeof data === 'string' ? { text: data } : data),
            ...(resource._meta ? { _meta: resource._meta } : {}),
          },
        ],
      };
    }
    if (this.apps && this.apps.hasResource(uri)) {
      return this.apps.readResource(uri);
    }
    throw new Error(`Resource not found: ${uri}`);
  }

  async #callCore(name, args) {
    const a = this.agency;
    switch (name) {
      case 'agency_mission': {
        if (!a?.missions) throw new Error('missions not configured');
        const m = a.missions.create(args.goal, { mode: args.mode, privacy: args.privacy });
        const done = await a.missions.waitFor(m.id, Math.min(3600, args.timeoutSec || 1800) * 1000);
        return done.status === 'completed'
          ? `${done.result.deliverable}\n\n(mission ${done.id}, score ${done.score})`
          : `Mission ${done.id} ${done.status}: ${done.error || ''}`;
      }
      case 'agency_ask': {
        if (!a?.runtime) throw new Error('runtime not configured');
        const r = await a.runtime.run(args.agent, args.task);
        return r.final;
      }
      case 'agency_agents':
        return JSON.stringify((a?.agents?.list?.() || []).map((x) => ({ id: x.id, name: x.name, role: x.role, tools: x.tools, fitness: x.fitness })), null, 2);
      case 'memory_search':
        return JSON.stringify(a?.memory ? await a.memory.recall(args.query, { k: args.k || 6 }) : [], null, 2);
      case 'memory_save':
        return JSON.stringify(a?.memory ? await a.memory.write({ content: args.content, kind: 'fact', tags: args.tags || ['mcp'], source: 'mcp' }) : { ok: false });
      case 'ledger_verify':
        return JSON.stringify(a?.ledger ? a.ledger.verify() : { ok: true, count: 0 });
      case 'workflow_run':
        return JSON.stringify(a?.workflows ? await a.workflows.run(args.id, args.input || {}) : { ok: false }, null, 2);
      default:
        return null;
    }
  }

  #checkGrantAgentScope(grant, name, args = {}) {
    if (!grant || !Array.isArray(grant.agentIds) || grant.agentIds.length === 0 || grant.agentIds.includes('*')) {
      return { ok: true };
    }
    const allowed = new Set(grant.agentIds.map((x) => String(x)));
    const targetAgent = args.agent ?? args.agentId ?? args.bot ?? args.recipient ?? null;
    if (targetAgent !== null && targetAgent !== undefined && String(targetAgent) !== '') {
      if (!allowed.has(String(targetAgent))) {
        return { ok: false, code: -32003, reason: `agent "${targetAgent}" is not permitted by grant` };
      }
    } else if (name === 'agency_ask' || name === 'agency_mission') {
      return { ok: false, code: -32003, reason: `tool "${name}" requires an allowed target agent in grant agentIds` };
    }
    return { ok: true };
  }

  #resolveServerToolCost(name) {
    const extraMeta = this.extraTools.get(name)?.def?._meta;
    const appMeta = this.apps?.tools?.get?.(name)?.def?._meta;
    const coreCosts = {
      agency_mission: 0.05,
      agency_ask: 0.02,
      workflow_run: 0.02,
    };
    const metaCost = Number(extraMeta?.costUsd ?? appMeta?.costUsd ?? coreCosts[name]);
    return Number.isFinite(metaCost) && metaCost > 0 ? metaCost : 0.01;
  }

  async callTool(name, args = {}, { caller = 'model', grant = null } = {}) {
    const safeArgs = args && typeof args === 'object' ? args : {};
    const scopeCheck = this.#checkGrantAgentScope(grant, name, safeArgs);
    if (!scopeCheck.ok) {
      return {
        content: [{ type: 'text', text: `Grant denied (-32003): ${scopeCheck.reason}` }],
        isError: true,
        errorCode: -32003,
      };
    }

    const serverCost = this.#resolveServerToolCost(name);
    let acquired = false;
    if (grant) {
      const acq = this.grants.acquireCall(grant.id, serverCost);
      if (!acq.ok) {
        return { content: [{ type: 'text', text: `Grant denied: ${acq.reason}` }], isError: true };
      }
      acquired = true;
    }

    try {
      // Check MCP Apps tools first
      if (this.apps && this.apps.hasTool(name)) {
        return await this.apps.callTool(name, safeArgs, { caller, agency: this.agency });
      }
      // Check custom registered tools
      if (this.extraTools.has(name)) {
        const { def, handler } = this.extraTools.get(name);
        const vis = def._meta?.ui?.visibility;
        if (caller === 'app' && Array.isArray(vis) && !vis.includes('app')) {
          return { content: [{ type: 'text', text: `Tool "${name}" is not visible to apps` }], isError: true };
        }
        const out = await handler(safeArgs, { caller, agency: this.agency });
        if (out && Array.isArray(out.content)) return out;
        return {
          content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 2) }],
          ...(out && typeof out === 'object' ? { structuredContent: out } : {}),
        };
      }
      // Core tools
      const coreOut = await this.#callCore(name, safeArgs);
      if (coreOut !== null) {
        return { content: [{ type: 'text', text: String(coreOut) }] };
      }
      // Fallback to ToolRegistry if attached
      if (this.agency?.tools?.has?.(name)) {
        const agentId = safeArgs.agentId || safeArgs.agent || (grant?.agentIds?.length === 1 && grant.agentIds[0] !== '*' ? grant.agentIds[0] : 'mcp');
        const r = await this.agency.tools.call(name, safeArgs, { agentId });
        return {
          content: [{ type: 'text', text: r.output }],
          ...(r.data && typeof r.data === 'object' ? { structuredContent: r.data } : {}),
          isError: !r.ok,
        };
      }
      return { content: [{ type: 'text', text: `Error: unknown tool ${name}` }], isError: true };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${errorMessage(e)}` }], isError: true };
    } finally {
      if (acquired) this.grants.releaseCall(grant.id, serverCost);
    }
  }

  async handleMessage(msg, { caller = 'model', grant = null } = {}) {
    const { id, method, params } = msg || {};
    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || PROTOCOL,
            capabilities: {
              tools: { listChanged: true },
              resources: { subscribe: false, listChanged: true },
              prompts: { listChanged: false },
            },
            serverInfo: { name: 'unified-agentic-system', version: '1.0.0' },
          },
        };
      }
      if (method === 'notifications/initialized' || method?.startsWith('notifications/')) return undefined;
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: this.listTools({ caller }) } };
      if (method === 'tools/call') {
        const res = await this.callTool(params?.name, params?.arguments || {}, { caller, grant });
        return { jsonrpc: '2.0', id, result: res };
      }
      if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: this.listResources() } };
      if (method === 'resources/read') {
        const res = await this.readResource(params?.uri);
        return { jsonrpc: '2.0', id, result: res };
      }
      if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: this.prompts } };
      if (id !== undefined) {
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
      }
    } catch (e) {
      if (id !== undefined) {
        return { jsonrpc: '2.0', id, error: { code: -32603, message: errorMessage(e) } };
      }
    }
    return undefined;
  }

  async handle(msg, opts = {}) {
    const resp = await this.handleMessage(msg, opts);
    if (resp && this.output?.write && opts.writeToOutput !== false) {
      this.output.write(JSON.stringify(resp) + '\n');
    }
    return resp;
  }

  /**
   * Handle Streamable HTTP & SSE requests on `/mcp`.
   * Accepts both `uas_mcp_*` grant Bearer tokens and optional `masterToken` (via constructor or `ctx.masterToken`).
   * Rejects missing/invalid/revoked tokens with 401 when `requireAuth !== false`.
   * Never trusts spoofable `x-mcp-caller: app` on external HTTP requests.
   */
  async handleHttp(req, res, ctx = {}) {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
    const effectiveMaster = ctx?.masterToken ?? this.masterToken;
    const requireAuth = ctx?.requireAuth !== undefined ? ctx.requireAuth : this.requireAuth;

    const isMaster = Boolean(token && effectiveMaster && timingSafeEqualStr(token, effectiveMaster));
    let grant = null;
    if (!isMaster && token) {
      grant = this.grants.authenticate(token);
    }

    if (grant && grant.revoked) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'MCP grant has been revoked' }));
      return;
    }

    if (this.requireGrant && !grant) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Valid MCP grant bearer token required' }));
      return;
    }

    if (requireAuth !== false && !isMaster && !grant) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized: valid Bearer token or MCP grant required' }));
      return;
    }

    const sessionHeader = req.headers['mcp-session-id'];
    if (req.method === 'GET') {
      const accept = String(req.headers.accept || '');
      if (accept.includes('text/event-stream')) {
        const sid = sessionHeader || newId('mcpsess');
        if (!this.sessions.has(sid)) this.sessions.set(sid, { id: sid, sseResponses: new Set() });
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'mcp-session-id': sid,
          'mcp-protocol-version': PROTOCOL,
        });
        res.write(`event: endpoint\ndata: /mcp\n\n`);
        this.sessions.get(sid).sseResponses.add(res);
        req.on('close', () => this.sessions.get(sid)?.sseResponses.delete(res));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-protocol-version': PROTOCOL });
      res.end(JSON.stringify({ protocolVersion: PROTOCOL, tools: this.listTools().length, resources: this.listResources().length }));
      return;
    }

    if (req.method === 'DELETE') {
      if (sessionHeader) this.sessions.delete(sessionHeader);
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let msg;
      try {
        msg = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }
      const sid = sessionHeader || newId('mcpsess');
      if (!this.sessions.has(sid)) this.sessions.set(sid, { id: sid, sseResponses: new Set() });
      const appTok = req.headers['x-mcp-app-token'];
      const caller = (this.internalAppToken && appTok && timingSafeEqualStr(String(appTok), String(this.internalAppToken)))
        ? 'app'
        : 'model';
      const resp = await this.handleMessage(msg, { caller, grant });
      const headers = {
        'content-type': 'application/json',
        'mcp-session-id': sid,
        'mcp-protocol-version': PROTOCOL,
      };
      if (!resp) {
        res.writeHead(202, headers);
        res.end();
        return;
      }
      res.writeHead(200, headers);
      res.end(JSON.stringify(resp));
      return;
    }

    res.writeHead(405, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
  }

  start() {
    const rl = readline.createInterface({ input: this.input });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
        return;
      }
      this.handle(msg);
    });
    this.log('UAS MCP server ready on stdio');
    return rl;
  }
}
