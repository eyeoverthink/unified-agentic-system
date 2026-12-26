#!/usr/bin/env node
// Real-browser Absorb smoke: authenticated UI -> capture page -> approved quarantined download -> visible evidence.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-absorb: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (!msg.id || !this.pending.has(msg.id)) return;
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    });
  }
  async ready() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function evaluate(cdp, expression, { awaitPromise = false } = {}) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
  if (res.exceptionDetails) throw new Error(`browser evaluation failed: ${JSON.stringify(res.exceptionDetails).slice(0, 500)}`);
  return res.result?.value;
}

// patience scales with measured event-loop lag — patience is not the proven property
let SCALE = 1;
let scaleMeasuredAt = 0;
async function measureScale() {
  const start = process.hrtime.bigint();
  await sleep(120);
  const lagMs = Number(process.hrtime.bigint() - start) / 1e6 - 120;
  SCALE = Math.min(3, Math.max(1, 1 + lagMs / 60));
}

async function waitFor(cdp, expression, timeoutMs = 10000) {
  if (Date.now() - scaleMeasuredAt > 5000) { scaleMeasuredAt = Date.now(); await measureScale(); }
  const end = Date.now() + timeoutMs * SCALE;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(180);
  }
  return false;
}

const PAGE_ONE = `<!doctype html><html><head><title>Vaughn Verify Root</title></head><body><h1>Verify absorb root</h1><p>Vaughn IDE is a local-first creation environment.</p><p>Absorb stores captured web artifacts with SHA-256 hashes.</p><a href="/two">two</a></body></html>`;
const PAGE_TWO = `<!doctype html><html><head><title>Verify Two</title></head><body><p>Second bounded crawl page.</p></body></html>`;
const BINARY = Buffer.from([9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);

async function startTarget() {
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE_ONE);
    } else if (req.url === '/two') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE_TWO);
    } else if (req.url === '/file.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': BINARY.length });
      res.end(BINARY);
    } else {
      res.writeHead(404); res.end('missing');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.closeIdleConnections?.();
      server.close(() => resolve());
    }),
  };
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-absorb-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-absorb-verify-edge-'));
  const target = await startTarget();
  const agency = new Agency({ home: tmpHome, port: 0, edge: { enabled: false }, dream: { enabled: false }, autonomy: { enabled: false } });
  await agency.boot({ schedulers: false, resume: false });
  const server = createServer(agency);
  let edge = null;
  let cdp = null;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    const uiUrl = `http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`;
    const debugPort = 22222 + Math.floor(Math.random() * 500);
    edge = spawn(BROWSER, [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      '--window-size=1440,900',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      `--user-data-dir=${tmpProfile}`,
      'about:blank',
    ], { stdio: 'ignore' });

    let cdpTarget = null;
    for (let i = 0; i < 40 && !cdpTarget?.webSocketDebuggerUrl; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        cdpTarget = list.find((t) => t.type === 'page');
      } catch { /* wait */ }
      await sleep(200);
    }
    if (!cdpTarget?.webSocketDebuggerUrl) throw new Error('timed out waiting for browser CDP target');
    cdp = new CdpClient(cdpTarget.webSocketDebuggerUrl);
    await cdp.ready();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: uiUrl });

    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 12000);
    if (!connected) throw new Error('workbench did not authenticate/connect');

    await evaluate(cdp, `window.confirm = () => true; document.querySelector('.nav-btn[data-tab="absorb"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.body.innerText.includes('Absorb Web & Knowledge')`, 5000);
    if (!panelReady) throw new Error('Absorb panel did not render');
    const capsReady = await waitFor(cdp, `document.getElementById('absorb-capabilities')?.innerText.includes('outside-trust')`, 8000);
    if (!capsReady) throw new Error('Absorb capability badges did not render');

    await evaluate(cdp, `(() => { const el=document.getElementById('absorb-url'); el.value=${JSON.stringify(`${target.url}/`)}; document.getElementById('absorb-fetch').click(); return true; })()`);
    const captured = await waitFor(cdp, `document.getElementById('absorb-documents')?.innerText.includes('Vaughn Verify Root')`, 10000);
    if (!captured) {
      const debug = await evaluate(cdp, `document.getElementById('absorb-output')?.textContent`);
      throw new Error(`UI page capture did not appear: ${debug}`);
    }

    await evaluate(cdp, `document.querySelector('[data-artifact-export]')?.click()`);
    const exported = await waitFor(cdp, `document.getElementById('absorb-output')?.textContent.includes('Artifact exported')`, 8000);
    if (!exported) {
      const debug = await evaluate(cdp, `document.getElementById('absorb-output')?.textContent`);
      throw new Error(`UI artifact export did not complete: ${debug}`);
    }

    await evaluate(cdp, `(() => { const el=document.getElementById('absorb-url'); el.value=${JSON.stringify(`${target.url}/file.bin`)}; document.getElementById('absorb-download').click(); return true; })()`);
    const downloaded = await waitFor(cdp, `document.getElementById('absorb-documents')?.innerText.includes('application/octet-stream')`, 12000);
    if (!downloaded) {
      const debug = await evaluate(cdp, `document.getElementById('absorb-output')?.textContent`);
      throw new Error(`approved UI download did not appear: ${debug}`);
    }

    await evaluate(cdp, `(() => { const el=document.getElementById('absorb-url'); el.value=${JSON.stringify(`${target.url}/`)}; document.getElementById('absorb-max-pages').value='2'; document.getElementById('absorb-crawl').click(); return true; })()`);
    const crawled = await waitFor(cdp, `document.getElementById('absorb-jobs')?.innerText.includes('crawl · completed') && document.getElementById('absorb-documents')?.innerText.includes('Verify Two')`, 15000);
    if (!crawled) {
      const debug = await evaluate(cdp, `document.getElementById('absorb-output')?.textContent`);
      throw new Error(`approved UI crawl did not complete: ${debug}`);
    }

    const verified = [
      'authenticated workbench',
      'Absorb tab render and capability badges',
      'real loopback page capture through the UI',
      'authenticated artifact export through the UI',
      'approval/writ quarantined binary download with scripted operator confirmation',
      'approval/writ bounded same-origin crawl with scripted operator confirmation',
      'document/job evidence visible in UI',
    ];
    let neural = null;
    if (process.argv.includes('--neural')) {
      const tags = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(4000) }).then((r) => r.json()).catch(() => null);
      if (!tags?.models?.some((m) => m.name === 'qwen3:8b')) throw new Error('--neural requires local Ollama model qwen3:8b');
      await evaluate(cdp, `(() => { const el=document.getElementById('absorb-url'); el.value=${JSON.stringify(`${target.url}/`)}; document.getElementById('absorb-model').value='qwen3:8b'; document.getElementById('absorb-extract-facts').checked=true; document.getElementById('absorb-knowledge').click(); return true; })()`);
      const absorbed = await waitFor(cdp, `document.getElementById('absorb-jobs')?.innerText.includes('absorb · absorbed') && document.getElementById('absorb-facts')?.innerText.includes('Vaughn IDE')`, 45000);
      if (!absorbed) {
        const debug = await evaluate(cdp, `JSON.stringify({out:document.getElementById('absorb-output')?.textContent,jobs:document.getElementById('absorb-jobs')?.innerText,facts:document.getElementById('absorb-facts')?.innerText})`);
        throw new Error(`neural knowledge absorption did not produce visible reviewed proposals: ${debug}`);
      }
      verified.push('qwen3:8b neural fact extraction produced a visible outside-trust proposal');
      neural = { model: 'qwen3:8b', status: 'absorbed', trustBoundary: 'proposal-only until human review' };
    }
    const output = {
      ok: true,
      verified,
      neural,
      honesty: 'The browser smoke verifies loopback capture/download/crawl mechanics. Neural mode proves one controlled extraction with qwen3:8b. It does not claim logged-in crawling, broad web crawling, media parsing, or generally reliable autonomous knowledge extraction.',
    };
    console.log(JSON.stringify(output, null, 2));
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { server.closeAllConnections?.(); server.closeIdleConnections?.(); server.close(); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    try { await target.close(); } catch { /* ignore */ }
    await sleep(250);
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((error) => {
  console.error(`verify-absorb: FAIL — ${error.message}`);
  process.exit(1);
});
