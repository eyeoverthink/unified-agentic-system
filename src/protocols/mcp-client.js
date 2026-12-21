// MCP Client (stdio, Streamable HTTP, SSE) + McpServerStore (projection_mcp_servers parity).
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { nowIso, truncate } from '../core/util.js';

const PROTOCOL = '2025-06-18';

export const BUILTIN_MCP_BRIDGES = Object.freeze([
  { name: 'canva', transport: 'http', url: 'https://mcp.canva.com/mcp', safeTools: ['search_designs', 'get_design'] },
  { name: 'linear', transport: 'http', url: 'https://mcp.linear.app/mcp', safeTools: ['list_issues', 'get_issue'] },
  { name: 'notion', transport: 'http', url: 'https://mcp.notion.com/mcp', safeTools: ['search', 'fetch'] },
  { name: 'figma', transport: 'http', url: 'https://mcp.figma.com/mcp', safeTools: ['get_file', 'get_comments'] },
  { name: 'sentry', transport: 'http', url: 'https://mcp.sentry.dev/mcp', safeTools: ['list_issues', 'get_issue'] },
  { name: 'stripe', transport: 'http', url: 'https://mcp.stripe.com/', safeTools: ['list_customers', 'list_invoices'] },
  { name: 'github', transport: 'http', url: 'https://api.githubcopilot.com/mcp/', safeTools: ['get_issue', 'list_pull_requests'] },
  { name: 'computer-use', transport: 'stdio', command: 'node', args: ['bin/uas-mcp.js', 'serve'], safeTools: ['list_capture_sources', 'capture_screen'] },
  { name: 'memory', transport: 'stdio', command: 'node', args: ['bin/uas-mcp.js', 'serve'], safeTools: ['memory_search'] },
]);

export class McpServerStore {
  constructor({ store = null, policy = null } = {}) {
    this.store = store;
    this.policy = policy;
    this.memory = new Map();
  }

  list() {
    if (this.store) {
      return this.store.all('SELECT * FROM mcp_servers ORDER BY name ASC').map((r) => ({
        name: r.name,
        transport: r.transport,
        command: r.command,
        args: JSON.parse(r.args_json || '[]'),
        url: r.url,
        env: JSON.parse(r.env_json || '{}'),
        oauth: JSON.parse(r.oauth_json || '{}'),
        safeTools: JSON.parse(r.safe_tools_json || '[]'),
        enabled: Boolean(r.enabled),
        updated: r.updated,
      }));
    }
    return [...this.memory.values()];
  }

  get(name) {
    return this.list().find((s) => s.name === name) || null;
  }

  save(def) {
    if (!def?.name || !def?.transport) throw new Error('MCP server definition requires name and transport');
    const updated = nowIso();
    const rec = {
      name: String(def.name),
      transport: String(def.transport),
      command: def.command || null,
      args: Array.isArray(def.args) ? def.args : [],
      url: def.url || null,
      env: def.env || {},
      oauth: def.oauth || {},
      safeTools: Array.isArray(def.safeTools) ? def.safeTools : [],
      enabled: def.enabled !== false,
      updated,
    };
    if (this.store) {
      this.store.run(
        `INSERT INTO mcp_servers (name, transport, command, args_json, url, env_json, oauth_json, safe_tools_json, enabled, updated)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET transport=excluded.transport, command=excluded.command, args_json=excluded.args_json,
           url=excluded.url, env_json=excluded.env_json, oauth_json=excluded.oauth_json, safe_tools_json=excluded.safe_tools_json,
           enabled=excluded.enabled, updated=excluded.updated`,
        rec.name, rec.transport, rec.command, JSON.stringify(rec.args), rec.url,
        JSON.stringify(rec.env), JSON.stringify(rec.oauth), JSON.stringify(rec.safeTools),
        rec.enabled ? 1 : 0, updated,
      );
    } else {
      this.memory.set(rec.name, rec);
    }
    return rec;
  }

  setEnabled(name, enabled) {
    if (this.store) {
      const res = this.store.run('UPDATE mcp_servers SET enabled = ?, updated = ? WHERE name = ?', enabled ? 1 : 0, nowIso(), name);
      return res.changes > 0;
    }
    const cur = this.memory.get(name);
    if (!cur) return false;
    cur.enabled = Boolean(enabled);
    cur.updated = nowIso();
    return true;
  }

  remove(name) {
    if (this.store) {
      return this.store.run('DELETE FROM mcp_servers WHERE name = ?', name).changes > 0;
    }
    return this.memory.delete(name);
  }
}

export class McpClient {
  constructor({
    name = 'mcp',
    transport = 'stdio',
    command = null,
    args = [],
    env = {},
    url = null,
    headers = {},
    safeTools = [],
    oauthRelay = null,
    policy = null,
  } = {}) {
    Object.assign(this, { name, transport, command, args, env, url, headers, safeTools, oauthRelay, policy });
    this.nextId = 1;
    this.pending = new Map();
    this.proc = null;
    this.sessionId = null;
    this.serverInfo = null;
    this.capabilities = {};
  }

  async connect(timeoutMs = 15000) {
    if (this.policy) {
      const pol = this.policy.checkMcpServer(this.name, { inRegistry: true });
      if (!pol.allow) throw new Error(pol.reason);
    }

    if (this.transport === 'http' || this.transport === 'sse') {
      if (!this.url) throw new Error(`MCP ${this.name} (${this.transport}) requires url`);
      const initRes = await this.request('initialize', {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: { name: 'unified-agentic-system', version: '1.0.0' },
      }, timeoutMs);
      this.serverInfo = initRes?.serverInfo || null;
      this.capabilities = initRes?.capabilities || {};
      await this.#notifyHttp('notifications/initialized', {});
      return this;
    }

    // stdio transport
    const useShell = process.platform === 'win32' && !path.isAbsolute(this.command);
    const quote = (s) => (useShell && /[\s"]/.test(s) ? `"${String(s).replace(/"/g, '\\"')}"` : s);
    this.proc = spawn(quote(this.command), this.args.map(quote), {
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: useShell,
      windowsHide: true,
    });
    this.stderrTail = '';
    this.proc.stderr.on('data', (d) => { this.stderrTail = (this.stderrTail + d.toString()).slice(-2000); });
    readline.createInterface({ input: this.proc.stdout }).on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    });
    this.proc.on('exit', (code) => {
      for (const p of this.pending.values()) {
        p.reject(new Error(`MCP server ${this.name} exited (code ${code})${this.stderrTail ? `: ${this.stderrTail.trim().split('\n').slice(-3).join(' | ')}` : ''}`));
      }
      this.pending.clear();
    });
    const initRes = await this.request('initialize', {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'unified-agentic-system', version: '1.0.0' },
    }, timeoutMs);
    this.serverInfo = initRes?.serverInfo || null;
    this.capabilities = initRes?.capabilities || {};
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return this;
  }

  #authHeaders() {
    const out = { ...this.headers };
    const tok = this.oauthRelay?.getToken?.(this.name)?.access_token;
    if (tok && !out.authorization && !out.Authorization) {
      out.authorization = `Bearer ${tok}`;
    }
    if (this.sessionId) out['mcp-session-id'] = this.sessionId;
    out['mcp-protocol-version'] = PROTOCOL;
    return out;
  }

  async #notifyHttp(method, params) {
    try {
      await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.#authHeaders() },
        body: JSON.stringify({ jsonrpc: '2.0', method, params }),
        signal: AbortSignal.timeout(5000),
      });
    } catch { /* notification best-effort */ }
  }

  async request(method, params = {}, timeoutMs = 60000) {
    const id = this.nextId++;
    if (this.transport === 'http' || this.transport === 'sse') {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...this.#authHeaders() },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        throw new Error(`MCP HTTP ${res.status}: ${truncate(txt, 300)}`);
      }
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('text/event-stream')) {
        const raw = await res.text();
        const dataLines = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
        for (const dl of dataLines) {
          try {
            const parsed = JSON.parse(dl);
            if (parsed.id === id) {
              if (parsed.error) throw new Error(parsed.error.message);
              return parsed.result;
            }
          } catch { /* skip non-json sse */ }
        }
        throw new Error('No matching JSON-RPC SSE response');
      }
      const msg = await res.json();
      if (msg.error) throw new Error(msg.error.message);
      return msg.result;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${this.name} ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async listTools() {
    return (await this.request('tools/list', {})).tools || [];
  }

  async callTool(name, args = {}) {
    const r = await this.request('tools/call', { name, arguments: args });
    const text = (r.content || []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
    if (r.isError) throw new Error(truncate(text, 500));
    return text;
  }

  async listResources() {
    return (await this.request('resources/list', {})).resources || [];
  }

  async readResource(uri) {
    return this.request('resources/read', { uri });
  }

  /** Register remote tools into the agency ToolRegistry as mcp.<server>.<tool>. */
  async registerInto(registry) {
    const tools = await this.listTools();
    const names = [];
    for (const t of tools) {
      const local = `mcp.${this.name}.${t.name}`.toLowerCase().replace(/[^a-z0-9_.]/g, '_').slice(0, 64);
      registry.register({
        name: local,
        category: 'mcp',
        description: `[MCP ${this.name}] ${t.description || t.name}`,
        untrusted: true,
        risk: this.safeTools.includes(t.name) ? 'safe' : 'approval',
        params: t.inputSchema && t.inputSchema.type === 'object'
          ? { type: 'object', properties: t.inputSchema.properties || {}, required: t.inputSchema.required || [] }
          : { type: 'object', properties: {} },
        run: (args) => this.callTool(t.name, args),
      });
      names.push(local);
    }
    return names;
  }

  close() {
    try { this.proc?.kill(); } catch { /* gone */ }
  }
}
