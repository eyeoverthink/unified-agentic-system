// Unified HTTP/WS/SSE Server + PWA Static Host (zero dependencies: node:http + pure-Node RFC 6455 WS).
// Binds 127.0.0.1 by default, enforces timing-safe Bearer / kl1.* HttpOnly cookie auth on /api/*,
// security headers, CSRF origin check, SSE /api/events, Streamable HTTP /mcp, and serves web/ PWA.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorMessage } from '../core/util.js';
import { AuthManager, applySecurityHeaders } from './auth.js';
import { attachWebSocketServer } from './ws.js';
import { registerCoreRoutes } from './routes-core.js';
import { registerDomainRoutes } from './routes-domains.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

export class HttpError extends Error {
  constructor(status, msg) {
    super(msg);
    this.status = status;
  }
}

function rateLimiter(perMinute) {
  const buckets = new Map();
  return (key) => {
    const now = Date.now();
    const b = buckets.get(key) || { tokens: perMinute, at: now };
    b.tokens = Math.min(perMinute, b.tokens + ((now - b.at) / 60000) * perMinute);
    b.at = now;
    if (b.tokens < 1) {
      buckets.set(key, b);
      return false;
    }
    b.tokens -= 1;
    buckets.set(key, b);
    if (buckets.size > 5000) buckets.clear();
    return true;
  };
}

async function readJson(req, limit = 2_000_000) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, 'request body too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

function compilePattern(pattern) {
  const keys = [];
  const src = pattern.replace(/:(\w+)|\/\*$/g, (_match, key) => {
    if (key) {
      keys.push(key);
      return '([^/]+)';
    }
    keys.push('wildcard');
    return '/(.*)';
  });
  return { re: new RegExp('^' + src + '$'), keys };
}

export function createServer(agency, { webDir = path.join(ROOT, 'web') } = {}) {
  const routes = [];
  const add = (method, pattern, handler, opts = {}) => {
    const { re, keys } = compilePattern(pattern);
    routes.push({ method, re, keys, handler, public: Boolean(opts.public), limit: opts.limit });
  };

  const auth = new AuthManager({
    store: agency.store,
    apiToken: agency.cfg.apiToken,
    ledger: agency.ledger,
    bus: agency.bus,
  });
  agency.auth = auth;

  const need = (v, msg) => {
    if (v === undefined || v === null || v === '') throw new HttpError(400, msg);
    return v;
  };
  const found = (v, what = 'resource') => {
    if (!v) throw new HttpError(404, `${what} not found`);
    return v;
  };

  const hookLimit = rateLimiter(60);
  const meshLimit = rateLimiter(120);

  registerCoreRoutes({ add, agency, auth, HttpError, need, found, hookLimit, meshLimit });
  registerDomainRoutes({ add, agency, auth, HttpError, need, found });

  const sse = (req, res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (evt) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
    for (const evt of agency.bus.tail(80)) send(evt);
    const onEvt = (evt) => send(evt);
    agency.bus.on('*', onEvt);
    const ping = setInterval(() => res.write(': ping\n\n'), 20000);
    ping.unref?.();
    req.on('close', () => {
      agency.bus.off('*', onEvt);
      clearInterval(ping);
    });
  };

  const serveStatic = (res, pathname) => {
    const resolvedWeb = path.resolve(webDir);
    if (!fs.existsSync(path.join(resolvedWeb, 'index.html'))) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><meta charset="utf-8"><title>Unified Agentic System</title><body><h1>Unified Agentic System API Running</h1></body>');
    }
    const cleanPath = pathname === '/' ? '/index.html' : pathname;
    let file = path.resolve(resolvedWeb, '.' + decodeURIComponent(cleanPath));
    if (!file.startsWith(resolvedWeb) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(resolvedWeb, 'index.html');
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': file.endsWith('index.html') || file.endsWith('sw.js') ? 'no-cache' : 'public, max-age=3600',
    });
    fs.createReadStream(file).pipe(res);
  };

  const hasTraversal = (raw) => {
    const seg = String(raw || '').split('?')[0];
    let decoded = seg;
    try { decoded = decodeURIComponent(seg); } catch { return true; }
    return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(seg)
      || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decoded)
      || seg.includes('\0')
      || decoded.includes('\0');
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    applySecurityHeaders(res);

    try {
      if (hasTraversal(req.url)) throw new HttpError(404, 'not_found');

      const csrf = auth.checkCsrfOrigin(req);
      if (!csrf.ok) throw new HttpError(403, csrf.reason);

      if (req.method === 'GET' && url.pathname === '/api/events') {
        if (!auth.authenticateRequest(req, url).ok) throw new HttpError(401, 'unauthorized');
        return sse(req, res);
      }

      const route = routes.find((r) => r.method === req.method && r.re.test(url.pathname));
      if (!route) {
        if (req.method === 'GET' && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/sites/')) {
          return serveStatic(res, url.pathname);
        }
        throw new HttpError(404, `no route ${req.method} ${url.pathname}`);
      }

      if (!route.public && !auth.authenticateRequest(req, url).ok) {
        throw new HttpError(401, 'unauthorized: send Authorization: Bearer <api-token>');
      }
      if (route.limit && !route.limit(req.socket.remoteAddress || 'x')) {
        throw new HttpError(429, 'rate limit exceeded');
      }

      const m = url.pathname.match(route.re);
      const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(m[i + 1] || '')]));
      // `/mcp` reads its own raw request stream inside McpServer.handleHttp
      const rawBodyRoute = url.pathname === '/mcp' || url.pathname === '/api/mcp/self' || url.pathname === '/api/mcp/gateway';
      const body = !rawBodyRoute && ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : {};
      const out = await route.handler({ req, res, url, params, body });
      if (res.writableEnded) return;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out ?? null));
    } catch (e) {
      const msg = errorMessage(e);
      const status = e.status || (/not found/i.test(msg) ? 404 : /required|invalid|must|cannot|unknown/i.test(msg) ? 400 : 500);
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      if (!res.writableEnded) res.end(JSON.stringify({ error: msg }));
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  attachWebSocketServer(server, { auth, agency });
  const origClose = server.close.bind(server);
  server.close = (cb) => {
    server.closeWsPeers?.();
    const out = origClose(cb);
    server.closeIdleConnections?.();
    return out;
  };
  server.auth = auth;
  return server;
}
