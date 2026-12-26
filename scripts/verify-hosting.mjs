#!/usr/bin/env node
// Real-browser service-hosting smoke: write a real node HTTP service fixture -> register and
// start it through the operator UI -> real health probe observes the real listening socket ->
// real bytes fetched over the real network -> logs visible in the UI -> stop lifecycle ->
// ledger evidence. Everything real: child processes, ports, bytes, states.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-hosting: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

async function evaluate(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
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

async function waitFor(cdp, expression, timeoutMs = 15000) {
  if (Date.now() - scaleMeasuredAt > 5000) { scaleMeasuredAt = Date.now(); await measureScale(); }
  const end = Date.now() + timeoutMs * SCALE;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(200);
  }
  return false;
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-host-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-host-verify-edge-'));
  const svcDir = path.join(tmpHome, 'svc');
  fs.mkdirSync(svcDir, { recursive: true });
  const svcPort = 33400 + Math.floor(Math.random() * 500);
  fs.writeFileSync(path.join(svcDir, 'server.js'), `
const http = require('node:http');
http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('hosted-service-real-bytes');
}).listen(${svcPort}, '127.0.0.1', () => console.log('verify service listening'));
`);

  const agency = new Agency({ home: tmpHome });
  await agency.boot();
  const server = createServer(agency);
  let edge = null;
  let cdp = null;
  const verified = [];
  const t0 = Date.now();

  function done(item) {
    verified.push(item);
    console.log(`  ok ${item} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();

    const debugPort = 27200 + Math.floor(Math.random() * 400);
    edge = spawn(BROWSER, [
      '--headless=new', `--remote-debugging-port=${debugPort}`, '--disable-gpu',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      `--user-data-dir=${tmpProfile}`, 'about:blank',
    ], { stdio: 'ignore' });
    for (let i = 0; i < 40; i++) {
      try { await fetch(`http://127.0.0.1:${debugPort}/json/version`); break; } catch { await sleep(200); }
    }

    const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(`http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`)}`, { method: 'PUT' })).json();
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.ready();
    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 12000);
    if (!connected) throw new Error('operator workbench did not connect');
    done('authenticated workbench');

    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="hosting"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.body.innerText.includes('Service Hosting') && document.getElementById('host-form')`, 8000);
    if (!panelReady) throw new Error('hosting panel did not render');
    done('hosting tab render');

    const honesty = await evaluate(cdp, `document.body.innerText.includes('unsandboxed') && document.body.innerText.includes('not a security boundary')`);
    if (!honesty) throw new Error('hosting honesty boundary not visible');
    done('honesty boundary visible: unsandboxed supervision, not a security boundary');

    // register through the real UI form
    await evaluate(cdp, `(() => {
      document.getElementById('host-name').value = 'verify-svc';
      document.getElementById('host-command').value = ${JSON.stringify(process.execPath)};
      document.getElementById('host-args').value = 'server.js';
      document.getElementById('host-cwd').value = ${JSON.stringify(svcDir.replace(/\\/g, '/'))};
      document.getElementById('host-port').value = '${svcPort}';
      document.getElementById('host-form').dispatchEvent(new Event('submit', { cancelable: true }));
      return true;
    })()`);
    const registered = await waitFor(cdp, `document.getElementById('host-services')?.innerText.includes('verify-svc')`, 8000);
    if (!registered) throw new Error('service did not register through UI');
    done('service registered through the operator UI');

    // start through the UI
    await evaluate(cdp, `document.querySelector('button[data-act="start"]')?.click()`);
    const startedHealthy = await waitFor(cdp, `document.querySelector('[data-service-id] [data-role="state"]')?.textContent === 'healthy'`, 15000);
    if (!startedHealthy) {
      const state = await evaluate(cdp, `document.querySelector('[data-service-id] [data-role="state"]')?.textContent`);
      throw new Error(`service did not reach healthy through UI (state: ${state})`);
    }
    done('service started through UI and health probe observed the real listening socket');

    // real bytes over the real network — the child process is actually serving
    const body = await fetch(`http://127.0.0.1:${svcPort}/`).then((r) => r.text());
    if (body !== 'hosted-service-real-bytes') throw new Error(`served bytes wrong: ${JSON.stringify(body)}`);
    done('real bytes fetched from the hosted child process over the network');

    // logs through the UI
    await evaluate(cdp, `document.querySelector('button[data-act="logs"]')?.click()`);
    const logsVisible = await waitFor(cdp, `document.getElementById('host-output')?.textContent.includes('verify service listening')`, 8000);
    if (!logsVisible) throw new Error('service logs not visible in UI');
    done('live bounded log tail visible in the UI');

    // stop through the UI
    await evaluate(cdp, `document.querySelector('button[data-act="stop"]')?.click()`);
    const stopped = await waitFor(cdp, `document.querySelector('[data-service-id] [data-role="state"]')?.textContent === 'stopped'`, 10000);
    if (!stopped) throw new Error('service did not stop through UI');
    done('service stopped through the UI');

    // server-side invariants
    const svc = agency.hosting.get('verify-svc');
    if (!svc) throw new Error('service missing server-side');
    if (svc.state !== 'stopped') throw new Error(`final state not stopped: ${svc.state}`);
    const portFreeAgain = await fetch(`http://127.0.0.1:${svcPort}/`).then(() => false).catch(() => true);
    if (!portFreeAgain) throw new Error('port still serving after stop — supervision is dishonest');
    done('server-side state consistent; port truly released after stop');

    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'host.%'").map((r) => r.kind));
    for (const k of ['host.register', 'host.start', 'host.stop', 'host.exit']) {
      if (!kinds.has(k)) throw new Error(`ledger missing ${k}`);
    }
    done('hosting lifecycle in the signed ledger');

    console.log(JSON.stringify({
      ok: true,
      verified,
      honesty: 'A real node child process served real bytes on a real port, started/stopped through the real operator UI. Health probes observed the actual listening socket. Logs are bounded in-memory tails — honestly gone after exit. Supervision is lifecycle convenience: children run unsandboxed as the operator, which the UI and capabilities declare. No TLS, no internet exposure, no boot resurrection.',
    }, null, 2));
  } catch (error) {
    console.error(`verify-hosting: FAIL — ${error.message}`);
    process.exitCode = 1;
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    try { server.closeAllConnections?.(); server.closeIdleConnections?.(); server.close(); } catch { /* ignore */ }
    for (const dir of [tmpHome, tmpProfile]) {
      for (let i = 0; i < 3; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(300); }
      }
    }
  }
}

main();
