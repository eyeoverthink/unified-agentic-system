#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-skydive: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-sky-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-sky-verify-edge-'));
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
    const debugPort = 21222 + Math.floor(Math.random() * 500);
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

    let target = null;
    for (let i = 0; i < 40 && !target?.webSocketDebuggerUrl; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        target = list.find((t) => t.type === 'page');
      } catch { /* wait */ }
      await sleep(200);
    }
    if (!target?.webSocketDebuggerUrl) throw new Error('timed out waiting for browser CDP target');
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.ready();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: uiUrl });

    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 40000);
    if (!connected) throw new Error('workbench did not authenticate/connect');

    await evaluate(cdp, `window.confirm = () => true; document.querySelector('.nav-btn[data-tab="skydive"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.body.innerText.includes('Skydive Visual Operator')`, 5000);
    if (!panelReady) throw new Error('Skydive panel did not render');
    const capsReady = await waitFor(cdp, `document.getElementById('sky-capabilities')?.innerText.includes('real browser pixels')`, 8000);
    if (!capsReady) throw new Error('Skydive capabilities did not report real browser pixels');
    const desktopReady = await waitFor(cdp, `document.body.innerText.includes('Real Desktop Control') && document.getElementById('desk-capabilities')?.innerText.length > 0`, 8000);
    if (!desktopReady) throw new Error('Real Desktop Control panel did not render capability state');

    const targetHtml = `<html><title>UI Sky Target</title><body><h1>Target</h1><input id="q" placeholder="Proof field"><button id="b">Go</button><div id="out"></div><script>b.onclick=()=>out.textContent='went:'+q.value</script></body></html>`;
    const targetUrl = `data:text/html,${encodeURIComponent(targetHtml)}`;
    await evaluate(cdp, `(() => { const el=document.getElementById('sky-url'); el.value=${JSON.stringify(targetUrl)}; document.getElementById('sky-headless').checked=true; document.getElementById('sky-isolated').checked=true; document.getElementById('sky-live').checked=false; document.getElementById('sky-live').dispatchEvent(new Event('change',{bubbles:true})); document.getElementById('sky-start').click(); return true; })()`);
    const started = await waitFor(cdp, `document.getElementById('sky-session-meta')?.innerText.includes('running')`, 15000);
    if (!started) {
      const debug = await evaluate(cdp, `document.getElementById('sky-output')?.textContent`);
      throw new Error(`Skydive session did not start from UI: ${debug}`);
    }
    const pixelsReady = await waitFor(cdp, `(document.getElementById('sky-screen')?.src || '').startsWith('data:image/png;base64,') && document.getElementById('sky-screen').src.length > 2000`, 10000);
    if (!pixelsReady) throw new Error('Skydive live PNG pixels did not appear in the UI');
    const refsReady = await waitFor(cdp, `document.getElementById('sky-elements')?.innerText.includes('Proof field')`, 10000);
    if (!refsReady) throw new Error('semantic refs did not appear in the UI');

    await evaluate(cdp, `(() => { document.getElementById('sky-ref').value='v1'; document.getElementById('sky-type-text').value='Vaughn'; document.getElementById('sky-type').click(); return true; })()`);
    const typed = await waitFor(cdp, `document.getElementById('sky-output')?.textContent.includes('typedLength')`, 10000);
    if (!typed) throw new Error('manual UI typing did not complete');
    const typeSettled = await waitFor(cdp, `document.getElementById('sky-busy-badge')?.textContent.includes('ready')`, 10000);
    if (!typeSettled) throw new Error('UI stayed busy after typing');
    await evaluate(cdp, `(() => { document.getElementById('sky-ref').value='v2'; document.getElementById('sky-click-ref').click(); return true; })()`);
    const clicked = await waitFor(cdp, `document.getElementById('sky-elements')?.innerText.includes('went:Vaughn') || document.getElementById('sky-output')?.textContent.includes('went:Vaughn')`, 10000);
    if (!clicked) {
      const debug = await evaluate(cdp, `JSON.stringify({out:document.getElementById('sky-output')?.textContent, elements:document.getElementById('sky-elements')?.innerText, actions:document.getElementById('sky-actions')?.innerText, meta:document.getElementById('sky-session-meta')?.innerText})`);
      throw new Error(`manual UI ref click did not publish the typed value: ${debug}`);
    }
    const streamReady = await waitFor(cdp, `document.getElementById('sky-actions')?.innerText.includes('type') && document.getElementById('sky-actions')?.innerText.includes('click')`, 8000);
    if (!streamReady) throw new Error('visible action stream did not record type/click');

    await evaluate(cdp, `document.getElementById('sky-stop')?.click()`);
    const stopped = await waitFor(cdp, `document.getElementById('sky-session-meta')?.innerText.includes('stopped')`, 10000);
    if (!stopped) throw new Error('Skydive session did not stop from UI');

    console.log('verify-skydive: PASS — authenticated UI rendered, real PNG pixels streamed, desktop panel rendered, semantic refs appeared, manual type/click acted through real CDP, action stream recorded evidence, and stop worked.');
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((error) => {
  console.error(`verify-skydive: FAIL — ${error.message}`);
  process.exit(1);
});
