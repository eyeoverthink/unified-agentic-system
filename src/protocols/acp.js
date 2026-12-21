// Agent Client Protocol (ACP v1/v2) + cognition.ai/* Capabilities & Multi-Location Connectors.
// Supports:
//   - initialize (negotiating v1/v2 + cognition.ai/* capabilities)
//   - session/new, session/load, session/prompt (branching message_nodes & session_messages)
//   - cognition.ai/subagent/{foreground,background,cancel}
//   - cognition.ai/revert/{listSteps,preview,execute,forkFromStep}
//   - cognition.ai/mcp/{listServers,toggleServer,toggleTool}
//   - cognition.ai/plugins/{list,toggle}
//   - _cognition.ai/browserPreview/{start,stop,events}
//   - cognition.ai/handoff/{export,import}
//   - Multi-location transport descriptors: local, ssh-remote+, wsl+, devin-cloud+
import { newId, nowIso, errorMessage } from '../core/util.js';

export const COGNITION_CAPABILITIES = Object.freeze({
  'cognition.ai': {
    version: 2,
    subagent: { foreground: true, background: true, cancel: true },
    revert: { listSteps: true, preview: true, execute: true, forkFromStep: true },
    mcp: { listServers: true, toggleServer: true, toggleTool: true },
    plugins: { list: true, toggle: true },
    browserPreview: { start: true, stop: true, events: true },
    handoff: { export: true, import: true },
  },
  transports: ['local', 'ssh-remote+', 'wsl+', 'devin-cloud+'],
});

export function parseLocationUri(loc = 'local') {
  const s = String(loc || 'local');
  if (s.startsWith('ssh-remote+')) return { kind: 'ssh-remote', target: s.slice('ssh-remote+'.length) };
  if (s.startsWith('wsl+')) return { kind: 'wsl', distro: s.slice('wsl+'.length) };
  if (s.startsWith('devin-cloud+')) return { kind: 'devin-cloud', env: s.slice('devin-cloud+'.length) };
  return { kind: 'local', target: s };
}

export class AcpServer {
  constructor({ store = null, runtime = null, previewProxy = null, ledger = null, bus = null } = {}) {
    this.store = store;
    this.runtime = runtime;
    this.previewProxy = previewProxy;
    this.ledger = ledger;
    this.bus = bus;
    this.sessions = new Map(); // in-memory fallback + active state
    this.mcpServers = new Map();
    this.plugins = new Map();
    this.disabledTools = new Set();
    this.subagents = new Map(); // runId -> { sessionId, agentId, mode, status, nodeId }
  }

  #ensureSession(sessionId) {
    if (this.sessions.has(sessionId)) return this.sessions.get(sessionId);
    if (this.store) {
      const row = this.store.get('SELECT * FROM sessions WHERE id = ?', sessionId);
      if (row) {
        const nodes = this.store.all('SELECT * FROM message_nodes WHERE session_id = ? ORDER BY row_id ASC', sessionId)
          .map((n) => ({ ...n, chatMessage: JSON.parse(n.chat_message) }));
        const mem = {
          id: row.id,
          workingDirectory: row.working_directory,
          backendType: row.backend_type,
          model: row.model,
          permissionMode: row.permission_mode,
          nodes,
          headNodeId: nodes.at(-1)?.node_id || null,
          seq: nodes.length,
        };
        this.sessions.set(sessionId, mem);
        return mem;
      }
    }
    return null;
  }

  #appendNode(sess, parentNodeId, chatMessage) {
    const nodeId = newId('node');
    const createdAt = nowIso();
    const rec = {
      session_id: sess.id,
      node_id: nodeId,
      parent_node_id: parentNodeId,
      chatMessage,
      created_at: createdAt,
    };
    sess.nodes.push(rec);
    sess.headNodeId = nodeId;
    sess.seq += 1;

    if (this.store) {
      this.store.run(
        'INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at) VALUES (?, ?, ?, ?, ?)',
        sess.id, nodeId, parentNodeId, JSON.stringify(chatMessage), createdAt,
      );
      this.store.run(
        'INSERT INTO session_messages (id, session_id, sequence_number, role, content, timestamp) VALUES (?, ?, ?, ?, ?, ?)',
        newId('smsg'), sess.id, sess.seq, chatMessage.role || 'assistant', String(chatMessage.content || ''), createdAt,
      );
      this.store.run('UPDATE sessions SET last_activity_at = ? WHERE id = ?', createdAt, sess.id);
    }
    return rec;
  }

  #getBranchChain(sess, fromNodeId = sess.headNodeId) {
    const byId = new Map(sess.nodes.map((n) => [n.node_id, n]));
    const chain = [];
    let cur = fromNodeId ? byId.get(fromNodeId) : null;
    while (cur) {
      chain.unshift(cur);
      cur = cur.parent_node_id ? byId.get(cur.parent_node_id) : null;
    }
    return chain;
  }

  async handle(msg) {
    const { id, method, params = {} } = msg || {};
    const ok = (result) => (id !== undefined ? { jsonrpc: '2.0', id, result } : undefined);
    const err = (code, message) => (id !== undefined ? { jsonrpc: '2.0', id, error: { code, message } } : undefined);

    try {
      switch (method) {
        case 'initialize': {
          const reqVer = Number(params.protocolVersion) || 2;
          const protocolVersion = reqVer >= 2 ? 2 : 1;
          return ok({
            protocolVersion,
            serverInfo: { name: 'uas-acp', version: '2.0.0' },
            capabilities: {
              ...COGNITION_CAPABILITIES,
              sessions: { new: true, load: true, prompt: true },
            },
            clientCapabilities: params.capabilities || {},
          });
        }

        case 'session/new': {
          const sessionId = params.sessionId || newId('sess');
          const workingDirectory = params.workingDirectory || params.cwd || process.cwd();
          const location = parseLocationUri(params.location || 'local');
          const now = nowIso();
          const sess = {
            id: sessionId,
            workingDirectory,
            backendType: location.kind,
            model: params.model || 'default',
            permissionMode: params.permissionMode || 'ask',
            nodes: [],
            headNodeId: null,
            seq: 0,
          };
          this.sessions.set(sessionId, sess);
          this.store?.run(
            'INSERT INTO sessions (id, working_directory, backend_type, model, permission_mode, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            sessionId, workingDirectory, location.kind, sess.model, sess.permissionMode, now, now,
          );
          return ok({ sessionId, backendType: location.kind, workingDirectory, headNodeId: null });
        }

        case 'session/load': {
          const sess = this.#ensureSession(params.sessionId);
          if (!sess) return err(-32004, `Session not found: ${params.sessionId}`);
          return ok({ sessionId: sess.id, headNodeId: sess.headNodeId, steps: this.#getBranchChain(sess).length });
        }

        case 'session/prompt': {
          const sess = this.#ensureSession(params.sessionId);
          if (!sess) return err(-32004, `Session not found: ${params.sessionId}`);
          const text = String(params.prompt ?? params.text ?? '');
          const userNode = this.#appendNode(sess, sess.headNodeId, { role: 'user', content: text });
          let replyText = `ACP processed: ${text}`;
          if (this.runtime?.run) {
            const res = await this.runtime.run(params.agentId || 'lumen', text, { sessionId: sess.id });
            replyText = res?.final ?? String(res ?? '');
          }
          const assistantNode = this.#appendNode(sess, userNode.node_id, { role: 'assistant', content: replyText });
          this.ledger?.append('acp.prompt', { sessionId: sess.id, nodeId: assistantNode.node_id }, 'acp');
          return ok({
            sessionId: sess.id,
            stopReason: 'end_turn',
            userNodeId: userNode.node_id,
            nodeId: assistantNode.node_id,
            headNodeId: sess.headNodeId,
            output: replyText,
          });
        }

        case 'cognition.ai/subagent/foreground':
        case 'cognition.ai/subagent/background': {
          const mode = method.endsWith('background') ? 'background' : 'foreground';
          const sess = this.#ensureSession(params.sessionId);
          if (!sess) return err(-32004, `Session not found: ${params.sessionId}`);
          const agentId = String(params.agentId || 'helix');
          const task = String(params.task || params.prompt || '');
          const runId = newId('sub');
          const sub = { id: runId, sessionId: sess.id, agentId, mode, status: 'running', headNodeId: sess.headNodeId };
          this.subagents.set(runId, sub);
          const execSub = async () => {
            const res = this.runtime?.run ? await this.runtime.run(agentId, task, { sessionId: sess.id }) : { final: `[${agentId}] ${task}` };
            const node = this.#appendNode(sess, sess.headNodeId, { role: 'subagent', agentId, content: res?.final || '' });
            sub.status = 'completed';
            sub.headNodeId = node.node_id;
            sub.output = res?.final || '';
            this.store?.run(
              'INSERT INTO subagent_heads (session_id, agent_id, chain_node_id, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, agent_id) DO UPDATE SET chain_node_id=excluded.chain_node_id, updated_at=excluded.updated_at',
              sess.id, agentId, node.node_id, nowIso(),
            );
            return sub;
          };
          if (mode === 'background') {
            execSub().catch((e) => { sub.status = 'failed'; sub.error = errorMessage(e); });
            return ok({ runId, status: 'running', mode });
          }
          const done = await execSub();
          return ok(done);
        }

        case 'cognition.ai/subagent/cancel': {
          const sub = this.subagents.get(params.runId);
          if (!sub) return err(-32004, `Subagent run not found: ${params.runId}`);
          sub.status = 'canceled';
          return ok({ runId: sub.id, status: 'canceled' });
        }

        case 'cognition.ai/revert/listSteps': {
          const sess = this.#ensureSession(params.sessionId);
          if (!sess) return err(-32004, `Session not found: ${params.sessionId}`);
          const chain = this.#getBranchChain(sess);
          return ok({
            sessionId: sess.id,
            headNodeId: sess.headNodeId,
            steps: chain.map((n, i) => ({
              stepIndex: i,
              nodeId: n.node_id,
              parentNodeId: n.parent_node_id,
              role: n.chatMessage.role,
              preview: String(n.chatMessage.content || '').slice(0, 120),
              createdAt: n.created_at,
            })),
          });
        }

        case 'cognition.ai/revert/preview': {
          const sess = this.#ensureSession(params.sessionId);
          if (!sess) return err(-32004, `Session not found: ${params.sessionId}`);
          const chain = this.#getBranchChain(sess);
          const idx = chain.findIndex((n) => n.node_id === params.nodeId);
          if (idx < 0) return err(-32004, `Node not found in active branch: ${params.nodeId}`);
          return ok({
            sessionId: sess.id,
            targetNodeId: params.nodeId,
            revertedNodes: chain.slice(idx + 1).map((n) => n.node_id),
          });
        }

        case 'cognition.ai/revert/execute': {
          const sess = this.#ensureSession(params.sessionId);
          if (!sess) return err(-32004, `Session not found: ${params.sessionId}`);
          const exists = sess.nodes.some((n) => n.node_id === params.nodeId);
          if (!exists) return err(-32004, `Node not found: ${params.nodeId}`);
          sess.headNodeId = params.nodeId;
          return ok({ sessionId: sess.id, headNodeId: sess.headNodeId, reverted: true });
        }

        case 'cognition.ai/revert/forkFromStep': {
          const sess = this.#ensureSession(params.sessionId);
          if (!sess) return err(-32004, `Session not found: ${params.sessionId}`);
          const target = sess.nodes.find((n) => n.node_id === params.nodeId);
          if (!target) return err(-32004, `Node not found: ${params.nodeId}`);
          // Fork creates a new branch node whose parent_node_id is params.nodeId
          const forkNode = this.#appendNode(sess, target.node_id, {
            role: 'user',
            content: String(params.prompt || '[forked branch]'),
            forkedFrom: target.node_id,
          });
          return ok({
            sessionId: sess.id,
            forkedFrom: target.node_id,
            newNodeId: forkNode.node_id,
            headNodeId: sess.headNodeId,
            branchLength: this.#getBranchChain(sess).length,
          });
        }

        case 'cognition.ai/mcp/listServers': {
          const fromDb = this.store
            ? this.store.all('SELECT name, transport, enabled FROM mcp_servers ORDER BY name').map((r) => ({ ...r, enabled: Boolean(r.enabled) }))
            : [];
          const merged = [...fromDb, ...this.mcpServers.values()];
          return ok({ servers: merged });
        }

        case 'cognition.ai/mcp/toggleServer': {
          const name = String(params.name || '');
          const enabled = Boolean(params.enabled);
          this.store?.run('UPDATE mcp_servers SET enabled = ? WHERE name = ?', enabled ? 1 : 0, name);
          if (this.mcpServers.has(name)) this.mcpServers.get(name).enabled = enabled;
          else this.mcpServers.set(name, { name, enabled });
          return ok({ name, enabled });
        }

        case 'cognition.ai/mcp/toggleTool': {
          const key = `${params.server || '*'}:${params.tool}`;
          if (params.enabled === false) this.disabledTools.add(key);
          else this.disabledTools.delete(key);
          return ok({ tool: key, enabled: !this.disabledTools.has(key) });
        }

        case 'cognition.ai/plugins/list':
          return ok({ plugins: [...this.plugins.values()] });

        case 'cognition.ai/plugins/toggle': {
          const name = String(params.name || '');
          const cur = this.plugins.get(name) || { name, enabled: true };
          cur.enabled = Boolean(params.enabled);
          this.plugins.set(name, cur);
          return ok(cur);
        }

        case '_cognition.ai/browserPreview/start': {
          if (!this.previewProxy) return err(-32603, 'BrowserPreviewProxy not configured');
          const info = await this.previewProxy.registerTarget(params.url);
          return ok(info);
        }

        case '_cognition.ai/browserPreview/stop': {
          await this.previewProxy?.close();
          return ok({ stopped: true });
        }

        case '_cognition.ai/browserPreview/events':
          return ok({ events: [] });

        case 'cognition.ai/handoff/export': {
          const sess = this.#ensureSession(params.sessionId);
          if (!sess) return err(-32004, `Session not found: ${params.sessionId}`);
          return ok({
            format: 'uas-handoff/1',
            sessionId: sess.id,
            workingDirectory: sess.workingDirectory,
            chain: this.#getBranchChain(sess),
          });
        }

        case 'cognition.ai/handoff/import': {
          const bundle = params.bundle || {};
          const newSessId = newId('sess');
          const sess = {
            id: newSessId,
            workingDirectory: bundle.workingDirectory || process.cwd(),
            backendType: 'local',
            model: 'default',
            permissionMode: 'ask',
            nodes: [],
            headNodeId: null,
            seq: 0,
          };
          this.sessions.set(newSessId, sess);
          for (const n of bundle.chain || []) {
            this.#appendNode(sess, sess.headNodeId, n.chatMessage || { role: 'user', content: String(n) });
          }
          return ok({ sessionId: newSessId, importedNodes: sess.nodes.length });
        }

        default:
          return err(-32601, `Method not found: ${method}`);
      }
    } catch (e) {
      return err(-32603, errorMessage(e));
    }
  }
}

export class AcpClient {
  constructor(serverOrTransport) {
    this.target = serverOrTransport;
    this.nextId = 1;
  }

  async request(method, params = {}) {
    const req = { jsonrpc: '2.0', id: this.nextId++, method, params };
    const res = typeof this.target.handle === 'function'
      ? await this.target.handle(req)
      : await this.target(req);
    if (res?.error) throw new Error(`ACP error ${res.error.code}: ${res.error.message}`);
    return res?.result;
  }
}
