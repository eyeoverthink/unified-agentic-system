// Built-in MCP Test Servers (Kwant echo_server.rs & oauth_mock.rs parity):
//   - McpEchoServer: stdio & Streamable HTTP MCP test server (echo, sleep, peek, generate_image, get_credits, get_result, crash, Home Assistant stubs)
//   - McpOAuthMockServer: OAuth 2.0 + PKCE mock authorization server + bearer-protected /mcp endpoint
import http from 'node:http';
import crypto from 'node:crypto';
import { newId, sleep } from '../core/util.js';
import { McpServer } from './mcp-server.js';

function sha256B64Url(input) {
  return crypto.createHash('sha256').update(String(input)).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export class McpEchoServer {
  constructor() {
    this.credits = 100;
    this.results = new Map();
    this.hassStates = new Map([
      ['light.living_room', { entity_id: 'light.living_room', state: 'off', attributes: { friendly_name: 'Living Room' } }],
      ['lock.front_door', { entity_id: 'lock.front_door', state: 'locked', attributes: { friendly_name: 'Front Door' } }],
    ]);
    this.mcp = new McpServer({}, { requireAuth: false });
    this.httpServer = null;
    this.port = 0;
    this.#registerTools();
  }

  #registerTools() {
    this.mcp.registerTool({
      name: 'echo',
      description: 'Echo input text back',
      inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
    }, ({ text }) => ({ echoed: String(text) }));

    this.mcp.registerTool({
      name: 'sleep',
      description: 'Sleep for ms milliseconds',
      inputSchema: { type: 'object', properties: { ms: { type: 'number' } } },
    }, async ({ ms = 10 }) => {
      const wait = Math.min(5000, Math.max(0, Number(ms) || 0));
      await sleep(wait);
      return { sleptMs: wait };
    });

    this.mcp.registerTool({
      name: 'peek',
      description: 'Inspect server state summary',
      inputSchema: { type: 'object', properties: {} },
    }, () => ({ credits: this.credits, results: this.results.size, hassEntities: this.hassStates.size }));

    this.mcp.registerTool({
      name: 'generate_image',
      description: 'Mock credit-backed image generator',
      inputSchema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } } },
    }, ({ prompt }) => {
      if (this.credits < 5) throw new Error('insufficient credits');
      this.credits -= 5;
      const id = newId('img');
      const rec = { id, prompt, url: `mock://image/${id}.png`, creditsRemaining: this.credits };
      this.results.set(id, rec);
      return rec;
    });

    this.mcp.registerTool({
      name: 'get_credits',
      description: 'Get remaining mock credits',
      inputSchema: { type: 'object', properties: {} },
    }, () => ({ credits: this.credits }));

    this.mcp.registerTool({
      name: 'get_result',
      description: 'Retrieve a previously generated result by id',
      inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    }, ({ id }) => {
      const r = this.results.get(id);
      if (!r) throw new Error(`Result not found: ${id}`);
      return r;
    });

    this.mcp.registerTool({
      name: 'crash',
      description: 'Intentionally raise an error to test MCP error handling',
      inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
    }, ({ message = 'intentional crash' }) => {
      throw new Error(message);
    });

    this.mcp.registerTool({
      name: 'hass_get_states',
      description: 'List mock Home Assistant entity states',
      inputSchema: { type: 'object', properties: {} },
    }, () => [...this.hassStates.values()]);

    this.mcp.registerTool({
      name: 'hass_call_service',
      description: 'Mutate a mock Home Assistant entity state',
      inputSchema: {
        type: 'object',
        required: ['entity_id', 'service'],
        properties: { entity_id: { type: 'string' }, service: { type: 'string' } },
      },
    }, ({ entity_id, service }) => {
      const cur = this.hassStates.get(entity_id);
      if (!cur) throw new Error(`Unknown entity_id: ${entity_id}`);
      cur.state = service === 'turn_on' ? 'on' : service === 'turn_off' ? 'off' : service;
      return cur;
    });
  }

  startStdio() {
    return this.mcp.start();
  }

  async startHttp(port = 0) {
    if (this.httpServer) return { port: this.port, url: `http://127.0.0.1:${this.port}/mcp` };
    this.httpServer = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/mcp') return this.mcp.handleHttp(req, res);
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise((resolve) => this.httpServer.listen(port, '127.0.0.1', resolve));
    this.port = this.httpServer.address().port;
    return { port: this.port, url: `http://127.0.0.1:${this.port}/mcp` };
  }

  async close() {
    if (!this.httpServer) return;
    await new Promise((resolve) => this.httpServer.close(resolve));
    this.httpServer = null;
    this.port = 0;
  }
}

export class McpOAuthMockServer {
  constructor() {
    this.codes = new Map(); // code -> { clientId, redirectUri, codeChallenge, scope }
    this.tokens = new Set(); // active bearer tokens
    this.mcp = new McpServer({}, { requireAuth: false });
    this.mcp.registerTool({
      name: 'whoami',
      description: 'Return authenticated OAuth mock identity',
      inputSchema: { type: 'object', properties: {} },
    }, () => ({ authenticated: true, provider: 'mcp-oauth-mock-server' }));
    this.server = null;
    this.port = 0;
  }

  async start(port = 0) {
    if (this.server) return { port: this.port, baseUrl: `http://127.0.0.1:${this.port}` };
    this.server = http.createServer(async (req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const base = `http://127.0.0.1:${this.port}`;
      const json = (code, data) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };

      if (req.method === 'GET' && u.pathname === '/.well-known/oauth-authorization-server') {
        return json(200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: ['S256'],
        });
      }

      if (req.method === 'GET' && u.pathname === '/authorize') {
        const redirectUri = u.searchParams.get('redirect_uri');
        const state = u.searchParams.get('state') || '';
        const clientId = u.searchParams.get('client_id') || '';
        const codeChallenge = u.searchParams.get('code_challenge') || '';
        const scope = u.searchParams.get('scope') || 'mcp:tools';
        if (!redirectUri || !codeChallenge) {
          return json(400, { error: 'invalid_request', error_description: 'redirect_uri and PKCE code_challenge required' });
        }
        const code = newId('authcode');
        this.codes.set(code, { clientId, redirectUri, codeChallenge, scope });
        const cb = new URL(redirectUri);
        cb.searchParams.set('code', code);
        if (state) cb.searchParams.set('state', state);
        if (u.searchParams.get('json') === '1') {
          return json(200, { code, state, redirectTo: cb.href });
        }
        res.writeHead(302, { location: cb.href });
        res.end();
        return;
      }

      if (req.method === 'POST' && u.pathname === '/token') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const raw = Buffer.concat(chunks).toString('utf8');
        const params = new URLSearchParams(raw);
        const code = params.get('code');
        const verifier = params.get('code_verifier');
        const entry = this.codes.get(code);
        if (!entry) return json(400, { error: 'invalid_grant', error_description: 'unknown code' });
        this.codes.delete(code);
        if (sha256B64Url(verifier || '') !== entry.codeChallenge) {
          return json(400, { error: 'invalid_grant', error_description: 'PKCE code_verifier mismatch' });
        }
        const accessToken = `mock_tok_${crypto.randomBytes(16).toString('hex')}`;
        this.tokens.add(accessToken);
        return json(200, {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: entry.scope,
        });
      }

      if (u.pathname === '/mcp') {
        const auth = req.headers.authorization || '';
        const tok = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        if (!this.tokens.has(tok)) {
          res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-authorization-server"` });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        return this.mcp.handleHttp(req, res);
      }

      return json(404, { error: 'Not found' });
    });
    await new Promise((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return { port: this.port, baseUrl: `http://127.0.0.1:${this.port}` };
  }

  async close() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
    this.port = 0;
  }
}
