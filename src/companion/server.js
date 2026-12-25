// Companion server: a SEPARATE LAN-facing HTTP surface for paired phones/tablets.
// Security posture:
//   - the main workbench stays loopback-only; this is the only LAN-bound surface
//   - ONLY companion tokens are accepted here — operator tokens are rejected outright,
//     so a leaked LAN session never yields operator power
//   - scoped endpoints only: status, approvals list/decide, agent chat
//   - no terminal, no files, no weights, no training, no pairing management from the companion side
//   - every action is ledger-logged against the companion session id
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import { COMPANION_HTML } from './page.js';

function sha256(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

export function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ iface: name, address: a.address });
    }
  }
  return out;
}

const ASK_RATE_WINDOW_MS = 60_000;
const ASK_RATE_MAX = 20; // 20 agent asks per minute per companion session — local inference costs real CPU/GPU

export class CompanionServer {
  constructor({ agency, pairing, host = '0.0.0.0', port = 8791 }) {
    this.agency = agency;
    this.pairing = pairing;
    this.host = host;
    this.port = port;
    this.server = null;
    this.rate = new Map(); // sessionId -> timestamps[]
  }

  #json(res, status, obj) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
  }

  #session(req) {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7).trim() : null;
    if (!token) return { error: 'companion token required' };
    // operator tokens are REJECTED on this surface even though they are more powerful —
    // the companion surface never amplifies
    if (sha256(token) === sha256(this.agency.cfg.apiToken) || token === this.agency.cfg.apiToken) {
      return { error: 'operator tokens are not accepted on the companion surface — pair a device instead' };
    }
    const session = this.pairing.authenticate(token);
    if (!session) return { error: 'unknown or revoked companion token' };
    return { session, token };
  }

  async #handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;

    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(COMPANION_HTML);
      return;
    }

    if (req.method === 'POST' && path === '/capi/pair') {
      const body = await readBody(req);
      try {
        const { token, sessionId } = this.pairing.redeem({ code: body.code, label: body.label || os.hostname() });
        this.#json(res, 200, { token, sessionId });
      } catch (e) {
        this.#json(res, 403, { error: e.message });
      }
      return;
    }

    if (!path.startsWith('/capi/')) {
      this.#json(res, 404, { error: 'not found' });
      return;
    }

    const { session, error } = this.#session(req);
    if (!session) {
      this.#json(res, 401, { error });
      return;
    }
    const actor = `companion:${session.id}`;

    if (req.method === 'GET' && path === '/capi/status') {
      const a = this.agency;
      const pending = a.approvals.list('pending').length;
      this.#json(res, 200, {
        name: 'Vaughn IDE — Scott OS',
        agents: a.store.all('SELECT COUNT(*) AS n FROM agents')[0]?.n ?? 0,
        tools: a.tools.tools?.size ?? 0,
        missionsActive: a.store.all("SELECT COUNT(*) AS n FROM missions WHERE status IN ('running','queued')")[0]?.n ?? 0,
        pendingApprovals: pending,
        model: a.cfg.llm?.defaultModel || null,
        boundary: 'companion surface — scoped to status, approvals, and agent chat; no terminal, no files, no weights, no operator power',
        session: { id: session.id, label: session.label },
      });
      return;
    }

    if (req.method === 'GET' && path === '/capi/approvals') {
      const rows = this.agency.approvals.list('pending').map((ap) => ({
        id: ap.id, tool: ap.tool, args: ap.args, reason: ap.reason, created: ap.created,
        agentId: ap.agent_id, missionId: ap.mission_id,
      }));
      this.#json(res, 200, { approvals: rows });
      return;
    }

    const decideMatch = path.match(/^\/capi\/approvals\/([^/]+)\/decide$/);
    if (req.method === 'POST' && decideMatch) {
      const body = await readBody(req);
      try {
        const result = this.agency.approvals.decide(decideMatch[1], Boolean(body.approve), actor);
        this.agency.ledger.append('companion.decision', { approval: decideMatch[1], approve: Boolean(body.approve), session: session.id }, actor);
        this.#json(res, 200, { id: decideMatch[1], status: result.status || (body.approve ? 'approved' : 'denied') });
      } catch (e) {
        this.#json(res, 400, { error: e.message });
      }
      return;
    }

    if (req.method === 'POST' && path === '/capi/ask') {
      const now = Date.now();
      const stamps = (this.rate.get(session.id) || []).filter((t) => now - t < ASK_RATE_WINDOW_MS);
      if (stamps.length >= ASK_RATE_MAX) {
        this.#json(res, 429, { error: 'rate limited — agent asks cost real local inference; wait a minute' });
        return;
      }
      stamps.push(now);
      this.rate.set(session.id, stamps);
      const body = await readBody(req);
      const text = String(body.text || '').trim();
      if (!text) {
        this.#json(res, 400, { error: 'text required' });
        return;
      }
      if (text.length > 4000) {
        this.#json(res, 400, { error: '4000 chars max from companion' });
        return;
      }
      try {
        this.agency.ledger.append('companion.ask', { session: session.id, chars: text.length }, actor);
        const out = await this.agency.ask('auto', text, { privacy: 'normal' });
        this.#json(res, 200, { reply: out?.text ?? out?.reply ?? String(out ?? ''), agent: out?.agentId || 'auto' });
      } catch (e) {
        this.#json(res, 500, { error: `agent ask failed: ${e.message}` });
      }
      return;
    }

    this.#json(res, 404, { error: 'not found' });
  }

  async start() {
    if (this.server) return this;
    this.server = http.createServer((req, res) => {
      this.#handle(req, res).catch((e) => {
        if (!res.headersSent) this.#json(res, 500, { error: e.message });
        else res.end();
      });
    });
    try {
      await new Promise((resolve, reject) => {
        this.server.once('error', reject);
        this.server.listen(this.port, this.host, resolve);
      });
    } catch (e) {
      // honest failure: do not report a server that never bound
      try { this.server.close(); } catch { /* ignore */ }
      this.server = null;
      throw new Error(`companion surface could not bind ${this.host}:${this.port} — ${e.message}`);
    }
    this.port = this.server.address().port;
    return this;
  }

  async stop() {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }

  urls() {
    return lanAddresses().map((a) => `http://${a.address}:${this.port}/`);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 64 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
    req.on('error', reject);
  });
}
