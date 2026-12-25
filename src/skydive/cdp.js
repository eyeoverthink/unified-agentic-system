import fs from 'node:fs';
import net from 'node:net';

export const BROWSER_CANDIDATES = Object.freeze([
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/microsoft-edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
]);

export function locateBrowser(env = process.env) {
  if (env.UAS_SKYDIVE_BROWSER && fs.existsSync(env.UAS_SKYDIVE_BROWSER)) return env.UAS_SKYDIVE_BROWSER;
  return BROWSER_CANDIDATES.find((candidate) => fs.existsSync(candidate)) || null;
}

export async function pickLoopbackPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class CdpClient {
  constructor(wsUrl, { timeoutMs = 15000 } = {}) {
    this.wsUrl = wsUrl;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
    this.closed = false;
    this.ws = new WebSocket(wsUrl);
    this.ws.addEventListener('message', (event) => this.#onMessage(event));
    this.ws.addEventListener('close', () => this.#failPending(new Error('CDP WebSocket closed')));
    this.ws.addEventListener('error', () => this.#failPending(new Error('CDP WebSocket error')));
  }

  #onMessage(event) {
    let msg;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (msg.id && this.pending.has(msg.id)) {
      const pending = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else pending.resolve(msg.result ?? {});
      return;
    }
    if (msg.method) {
      for (const listener of this.eventListeners.get(msg.method) || []) listener(msg.params || {});
      for (const listener of this.eventListeners.get('*') || []) listener(msg);
    }
  }

  #failPending(error) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  async ready() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    if (this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) throw new Error('CDP WebSocket closed before opening');
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out connecting to ${this.wsUrl}`)), this.timeoutMs);
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error(`Could not connect to ${this.wsUrl}`)); }, { once: true });
    });
  }

  on(method, listener) {
    const list = this.eventListeners.get(method) || [];
    list.push(listener);
    this.eventListeners.set(method, list);
    return () => this.eventListeners.set(method, (this.eventListeners.get(method) || []).filter((fn) => fn !== listener));
  }

  send(method, params = {}, { timeoutMs = this.timeoutMs } = {}) {
    if (this.closed) return Promise.reject(new Error('CDP WebSocket is closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  close() {
    this.#failPending(new Error('CDP client closed'));
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

export async function evaluateCdp(cdp, expression, { awaitPromise = false, returnByValue = true, timeoutMs } = {}) {
  const res = await cdp.send('Runtime.evaluate', {
    expression: String(expression),
    returnByValue,
    awaitPromise,
    objectGroup: 'skydive',
  }, { timeoutMs });
  if (res.exceptionDetails) {
    const text = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'evaluation failed';
    throw new Error(text);
  }
  return res.result?.value;
}

export async function waitForCdpTarget(debugPort, { timeoutMs = 10000, type = 'page' } = {}) {
  const end = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < end) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1200) })).json();
      const target = list.find((item) => item.type === type && item.webSocketDebuggerUrl);
      if (target) return target;
    } catch (error) {
      lastError = error;
    }
    await sleep(180);
  }
  throw new Error(`Timed out waiting for browser CDP target on port ${debugPort}${lastError ? `: ${lastError.message}` : ''}`);
}
