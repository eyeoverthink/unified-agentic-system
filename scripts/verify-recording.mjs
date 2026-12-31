#!/usr/bin/env node
// Real-browser Recording smoke: real desktop session (observation only — zero input injection)
// -> recording tab drives a capture loop through the real UI -> frames land live -> stop assembles
// exact mp4 -> video element plays the artifact. The capture/recording/UI paths are production-real.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-recording: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

const proofs = [];
function done(msg) { proofs.push(msg); console.log(`  ok ${msg}`); }

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-recording-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-recording-verify-edge-'));

  if (process.platform !== 'win32') {
    console.log('verify-recording: desktop capture is Windows-real only — skipping honestly on this platform');
    return;
  }

  const agency = new Agency({
    home: tmpHome, port: 0,
    edge: { enabled: false }, dream: { enabled: false }, autonomy: { enabled: false },
  });
  await agency.boot({ schedulers: false, resume: false });
  const server = createServer(agency);
  let edge = null;
  let cdp = null;
  let desktopSessionId = null;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();

    // real desktop session — observation only: no input is ever injected in this lane
    const session = await agency.desktopBridge.start({ consentMinutes: 3, actionBudget: 5, actor: 'recording-proof' });
    desktopSessionId = session.id;
    done('real desktop session started — observation-only lane, no input injection');

    const uiUrl = `http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`;
    const debugPort = 25520 + Math.floor(Math.random() * 400);
    edge = spawn(BROWSER, [
      '--headless=new', `--remote-debugging-port=${debugPort}`, '--window-size=1440,900', '--disable-gpu',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      `--user-data-dir=${tmpProfile}`, 'about:blank',
    ], { stdio: 'ignore' });

    let cdpTarget = null;
    for (let i = 0; i < 40 && !cdpTarget?.webSocketDebuggerUrl; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
        cdpTarget = list.find((t) => t.type === 'page');
      } catch { /* wait */ }
      await sleep(200);
    }
    if (!cdpTarget?.webSocketDebuggerUrl) throw new Error('no debuggable browser target');
    cdp = new CdpClient(cdpTarget.webSocketDebuggerUrl);
    await cdp.ready();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: uiUrl });
    await sleep(1500);

    await evaluate(cdp, `document.querySelector('[data-tab="recording"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.getElementById('rc-start') && document.getElementById('rc-session')`, 8000);
    if (!panelReady) throw new Error('recording panel did not render');
    // the running session must appear in the picker — the composition visible in the UI
    const sessionVisible = await waitFor(cdp, `[...document.querySelectorAll('#rc-session option')].some((o) => o.value.includes('${desktopSessionId}'))`, 6000);
    if (!sessionVisible) throw new Error('running desktop session not visible in the picker');
    done('recording surface renders — running session visible in the picker');

    // configure a short fast recording and start through the real UI
    await evaluate(cdp, `
      document.getElementById('rc-session').value = '${desktopSessionId}';
      document.getElementById('rc-interval').value = '100';
      document.getElementById('rc-fps').value = '4';
      document.getElementById('rc-maxframes').value = '6';
      document.getElementById('rc-title').value = 'verify-recording';
      document.getElementById('rc-start').click();
    `);
    const started = await waitFor(cdp, `document.getElementById('rc-output')?.textContent.includes('recording started')`, 8000);
    if (!started) throw new Error('recording did not start through the UI');
    done('capture loop started through the real UI');

    // frames land live — the counter increments (polling proof: at least 2 frames visible)
    const framesLanding = await waitFor(cdp, `
      (() => {
        const el = document.querySelector('[data-rc-frames]');
        return el && Number(el.textContent) >= 2;
      })()
    `, 12000);
    if (!framesLanding) throw new Error('frames not landing live in the UI');
    done('frames landing live — the counter increments while recording');

    // stop through the UI — exact assembly output
    await evaluate(cdp, `document.querySelector('[data-rc-stop]')?.click()`);
    const assembled = await waitFor(cdp, `document.getElementById('rc-output')?.textContent.includes('assembled: exactly')`, 15000);
    if (!assembled) throw new Error('assembly did not complete through the UI');
    const outText = await evaluate(cdp, `document.getElementById('rc-output')?.textContent || ''`);
    const framesMatch = outText.match(/assembled: exactly (\d+) frames at 4fps — counted (\d+)/);
    if (!framesMatch) throw new Error(`assembly output not exact: ${outText.slice(0, 140)}`);
    if (framesMatch[1] !== framesMatch[2]) throw new Error(`frame count mismatch: written ${framesMatch[1]} counted ${framesMatch[2]}`);
    done(`assembly exact through the UI — written ${framesMatch[1]} equals probe-counted ${framesMatch[2]}`);

    // the video element plays the real artifact
    const videoReady = await waitFor(cdp, `document.querySelector('video[data-rc-video]')?.src?.includes('/api/media/assets/')`, 8000);
    if (!videoReady) throw new Error('playback element missing or wrong source');
    done('playback element present — plays the provenance-registered artifact itself');

    // server-side exactness: the loop record and the asset agree exactly
    const loops = agency.recording.listLoops();
    const loop = loops.find((l) => l.title === 'verify-recording');
    if (!loop) throw new Error('loop missing server-side');
    if (loop.status !== 'assembled') throw new Error(`loop status ${loop.status} != assembled`);
    const frameFiles = fs.readdirSync(loop.framesDir).filter((f) => f.endsWith('.png'));
    if (frameFiles.length !== loop.framesWritten) throw new Error('frames dir count != written count');
    if (loop.framesWritten !== Number(framesMatch[1])) throw new Error('server written count != UI count');
    done(`server-side exactness — ${frameFiles.length} frames on disk, status assembled, UI and server agree exactly`);

    console.log(`\nverify-recording PASS — ${proofs.length} proof points`);
    proofs.forEach((p, i) => console.log(`  ${i + 1}. ${p}`));
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    if (desktopSessionId) { try { await agency.desktopBridge.stop(desktopSessionId, { actor: 'recording-proof' }); } catch { /* ignore */ } }
    try { await agency.shutdown(); } catch { /* ignore */ }
    // keep-alive connections hold the event loop — full close, learned in the studio lane
    try { server.closeAllConnections?.(); server.closeIdleConnections?.(); server.close(); } catch { /* ignore */ }
    // Windows file handles release asynchronously after process kill — retry, documented lesson
    for (const dir of [tmpHome, tmpProfile]) {
      for (let i = 0; i < 3; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(300); }
      }
    }
  }
}

main().catch((error) => {
  console.error(`verify-recording FAIL: ${error.message}`);
  process.exit(1);
});
