// Deterministic Test Harness Helpers for unified_agentic_system.
// Provides:
//   - Isolated temp UAS_HOME / workspace creation with Windows-safe cleanup
//   - ScriptedProvider / scripted Agency builder (zero external network/LLM calls)
//   - Ephemeral 127.0.0.1:0 HTTP/WS/SSE test server starter & stopper
//   - Pure-Node RFC 6455 WebSocket test client (masked frames, ping/pong, close)
//   - CLI subprocess runner (bin/uas.js, bin/uas-mcp.js, bin/verify-receipt.js, electron/main.js)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Agency } from '../src/agency.js';
import { ScriptedProvider } from '../src/llm/providers.js';
import { createServer } from '../src/server/server.js';
import { computeAcceptKey, decodeFrames } from '../src/server/ws.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function makeTempWorkspace(prefix = 'uas-test-') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(base, 'home');
  const workspaceDir = path.join(base, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });

  const cleanup = () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(base, { recursive: true, force: true });
        return;
      } catch {
        // Brief synchronous wait on Windows if SQLite WAL handle is flushing
        const end = Date.now() + 25;
        while (Date.now() < end) { /* spin */ }
      }
    }
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  };

  return { base, home, workspaceDir, cleanup };
}

/**
 * Create a booted Agency wired with an optional ScriptedProvider and isolated temp storage.
 * Always call `await ctx.cleanup()` in `after` / `finally`.
 */
export async function createTestAgency({
  scriptedHandler = null,
  scriptedResponses = null,
  boot = true,
  schedulers = false,
  includePresets = false,
  overrides = {},
} = {}) {
  const tmp = makeTempWorkspace();
  const agency = new Agency({
    home: tmp.home,
    workspaceDir: tmp.workspaceDir,
    port: 0,
    ollama: { url: 'http://127.0.0.1:1', timeoutMs: 200 },
    edge: { enabled: false, overflow: { enabled: false, roles: [] } },
    dream: { enabled: false },
    autonomy: { enabled: false },
    ...overrides,
  });

  let scripted = null;
  if (scriptedHandler || scriptedResponses) {
    scripted = new ScriptedProvider({
      name: 'scripted',
      driver: 'scripted',
      models: ['scripted-local', 'llama3.1:8b', 'llama3.2:latest'],
      remote: false,
      handler: scriptedHandler,
      responses: scriptedResponses,
    });
    agency.router.addProvider(scripted);
  }

  if (boot) {
    await agency.boot({ schedulers, resume: false, includePresets });
  }

  const cleanup = async () => {
    try { await agency.shutdown(); } catch { /* ignore */ }
    tmp.cleanup();
  };

  return { agency, scripted, ...tmp, cleanup };
}

export { ScriptedProvider };

/** Start an ephemeral HTTP/WS server on 127.0.0.1:0. */
export async function startTestServer(agency) {
  const server = createServer(agency);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsBaseUrl = `ws://127.0.0.1:${addr.port}`;

  const close = async () => {
    server.closeWsPeers?.();
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return {
    server,
    port: addr.port,
    baseUrl,
    wsBaseUrl,
    token: agency.cfg.apiToken,
    close,
  };
}

/** Convenience JSON/text HTTP fetch helper against test server. */
export async function httpRequest(baseUrl, reqPath, {
  method = 'GET',
  token = null,
  headers = {},
  body = undefined,
} = {}) {
  const hdrs = { ...headers };
  if (token) hdrs.authorization = `Bearer ${token}`;
  let payload = body;
  if (body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body)) {
    hdrs['content-type'] = hdrs['content-type'] || 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: hdrs,
    body: payload,
    signal: AbortSignal.timeout(15000),
  });
  const raw = await res.text();
  let json = null;
  try { json = JSON.parse(raw); } catch { /* non-JSON */ }
  return { status: res.status, headers: res.headers, text: raw, json };
}

/** Encode a masked client-to-server RFC 6455 frame. */
export function encodeMaskedClientFrame({ opcode = 0x1, payload = Buffer.alloc(0), fin = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  const len = data.length;
  const mask = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.from(data);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

/**
 * Pure-Node RFC 6455 WebSocket test client (zero dependencies).
 * Verifies HTTP 101 Switching Protocols + Sec-WebSocket-Accept SHA-1 digest.
 */
export async function connectWs(wsUrl, { headers = {}, protocols = [], timeoutMs = 5000 } = {}) {
  const u = new URL(wsUrl);
  const host = u.hostname;
  const port = Number(u.port || (u.protocol === 'wss:' ? 443 : 80));
  const reqPath = `${u.pathname}${u.search}`;
  const secKey = crypto.randomBytes(16).toString('base64');
  const expectedAccept = computeAcceptKey(secKey);

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`WebSocket connect timeout: ${wsUrl}`));
    }, timeoutMs);

    let handshakeDone = false;
    let rawBuf = Buffer.alloc(0);
    const queue = [];
    const waiters = [];

    const pushMsg = (msg) => {
      if (waiters.length > 0) {
        const w = waiters.shift();
        w.resolve(msg);
      } else {
        queue.push(msg);
      }
    };

    const handleWsBytes = (chunk) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      const { frames, remaining } = decodeFrames(rawBuf);
      rawBuf = remaining;
      for (const f of frames) {
        if (f.opcode === 0x8) {
          socket.end();
          continue;
        }
        if (f.opcode === 0x9) {
          socket.write(encodeMaskedClientFrame({ opcode: 0xA, payload: f.payload }));
          continue;
        }
        if (f.opcode === 0x1) {
          const text = f.payload.toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* plain text */ }
          pushMsg({ opcode: f.opcode, text, json, payload: f.payload });
        } else if (f.opcode === 0x2) {
          pushMsg({ opcode: f.opcode, text: null, json: null, payload: f.payload });
        }
      }
    };

    const client = {
      socket,
      protocol: null,
      headers: {},
      sendText(data) {
        const str = typeof data === 'string' ? data : JSON.stringify(data);
        socket.write(encodeMaskedClientFrame({ opcode: 0x1, payload: Buffer.from(str, 'utf8') }));
      },
      sendPing(payload = 'ping') {
        socket.write(encodeMaskedClientFrame({ opcode: 0x9, payload: Buffer.from(payload, 'utf8') }));
      },
      waitForMessage(predicate = null, waitTimeoutMs = 5000) {
        if (typeof predicate === 'number') {
          waitTimeoutMs = predicate;
          predicate = null;
        }
        if (predicate) {
          const idx = queue.findIndex(predicate);
          if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
        } else if (queue.length > 0) {
          return Promise.resolve(queue.shift());
        }
        return new Promise((resMsg, rejMsg) => {
          const t = setTimeout(() => {
            const idx = waiters.findIndex((x) => x.resolve === wrappedResolve);
            if (idx >= 0) waiters.splice(idx, 1);
            rejMsg(new Error('Timed out waiting for WebSocket message'));
          }, waitTimeoutMs);
          const wrappedResolve = (m) => {
            if (predicate && !predicate(m)) {
              // Keep waiting for matching frame
              queue.push(m);
              return;
            }
            clearTimeout(t);
            resMsg(m);
          };
          waiters.push({ resolve: wrappedResolve, reject: rejMsg });
        });
      },
      async close() {
        try {
          if (!socket.destroyed) {
            socket.write(encodeMaskedClientFrame({ opcode: 0x8, payload: Buffer.from([0x03, 0xe8]) }));
            socket.end();
          }
        } catch { /* ignore */ }
        await new Promise((r) => setTimeout(r, 20));
        if (!socket.destroyed) socket.destroy();
      },
    };

    socket.on('error', (err) => {
      clearTimeout(timer);
      if (!handshakeDone) reject(err);
      while (waiters.length) waiters.shift().reject(err);
    });

    socket.on('data', (chunk) => {
      if (handshakeDone) {
        handleWsBytes(chunk);
        return;
      }
      rawBuf = Buffer.concat([rawBuf, chunk]);
      const sep = rawBuf.indexOf('\r\n\r\n');
      if (sep < 0) return;
      const headText = rawBuf.subarray(0, sep).toString('utf8');
      const rest = rawBuf.subarray(sep + 4);
      rawBuf = Buffer.alloc(0);

      const lines = headText.split('\r\n');
      const statusLine = lines[0] || '';
      const respHeaders = {};
      for (const l of lines.slice(1)) {
        const idx = l.indexOf(':');
        if (idx > 0) respHeaders[l.slice(0, idx).trim().toLowerCase()] = l.slice(idx + 1).trim();
      }
      if (!statusLine.includes('101')) {
        clearTimeout(timer);
        socket.destroy();
        reject(new Error(`WebSocket upgrade failed: ${statusLine}`));
        return;
      }
      if (respHeaders['sec-websocket-accept'] !== expectedAccept) {
        clearTimeout(timer);
        socket.destroy();
        reject(new Error(`Invalid Sec-WebSocket-Accept: ${respHeaders['sec-websocket-accept']}`));
        return;
      }
      handshakeDone = true;
      clearTimeout(timer);
      client.headers = respHeaders;
      client.protocol = respHeaders['sec-websocket-protocol'] || null;
      if (rest.length > 0) handleWsBytes(rest);
      resolve(client);
    });

    socket.on('connect', () => {
      const reqLines = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${u.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${secKey}`,
        'Sec-WebSocket-Version: 13',
      ];
      if (protocols.length) reqLines.push(`Sec-WebSocket-Protocol: ${protocols.join(', ')}`);
      for (const [k, v] of Object.entries(headers)) reqLines.push(`${k}: ${v}`);
      socket.write(reqLines.join('\r\n') + '\r\n\r\n');
    });
  });
}

/** Run a Node CLI script in-process-isolated child process and collect stdout/stderr/exitCode. */
export function runCli(scriptRelPath, args = [], { env = {}, cwd = ROOT, stdin = null, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    const scriptAbs = path.isAbsolute(scriptRelPath) ? scriptRelPath : path.join(ROOT, scriptRelPath);
    const child = spawn(process.execPath, [scriptAbs, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, timedOut, stdout, stderr });
    });
    if (stdin !== null && stdin !== undefined) {
      child.stdin.end(String(stdin));
    } else {
      child.stdin.end();
    }
  });
}
