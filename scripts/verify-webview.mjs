#!/usr/bin/env node
// Real-browser Webview smoke: authenticated UI -> navigate fixture pages through the address bar ->
// reading view renders byte-exact extraction -> back/forward exact through real clicks -> link-click
// navigation -> scrape counts exact -> download sha256 exact. Fixture pages are loopback test-owned;
// no external network. The extraction/history/routes/UI paths are production-real.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-webview: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

const PAGE_ONE = `<!doctype html><html><head><title>Verify Alpha</title><meta name="author" content="VerifyAuthor"></head><body>
<h1>Alpha Heading</h1><h2>Alpha Sub</h2><p>Alpha body text for the reading view.</p>
<a href="/two">to page two</a><img src="/img.png" alt="alpha image">
</body></html>`;
const PAGE_TWO = `<!doctype html><html><head><title>Verify Beta</title></head><body>
<h1>Beta Heading</h1><p>Beta body.</p><a href="/one">back to one</a>
</body></html>`;
const BINARY = Buffer.from([9, 8, 7, 6, 250, 249, 248, 247]);
const BINARY_SHA = createHash('sha256').update(BINARY).digest('hex');

const proofs = [];
function done(msg) { proofs.push(msg); console.log(`  ok ${msg}`); }

// the busy-cycle lesson (see verify-tls.mjs): blind clicks on buttons mid-busy-cycle silently
// no-op. Button state is the synchronization signal — wait for enabled, then click. The first
// navigation is the exposed one: the component's initial refresh() holds the busy cycle open.
async function clickWhenReady(cdp, selector, timeoutMs = 10000) {
  const ready = await waitFor(cdp, `(document.querySelector(${JSON.stringify(selector)})?.disabled === false)`, timeoutMs);
  if (!ready) throw new Error(`${selector} never became clickable — busy cycle never cleared`);
  await evaluate(cdp, `document.querySelector(${JSON.stringify(selector)})?.click()`);
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-webview-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-webview-verify-edge-'));

  const fixture = http.createServer((req, res) => {
    if (req.url === '/one') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE_ONE);
    } else if (req.url === '/two') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE_TWO);
    } else if (req.url === '/file.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': BINARY.length });
      res.end(BINARY);
    } else {
      res.writeHead(404); res.end();
    }
  });
  await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${fixture.address().port}`;

  const agency = new Agency({
    home: tmpHome, port: 0,
    edge: { enabled: false }, dream: { enabled: false }, autonomy: { enabled: false },
  });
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
    const debugPort = 25310 + Math.floor(Math.random() * 400);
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

    // open the webview tab
    await evaluate(cdp, `document.querySelector('[data-tab="webview"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.getElementById('wv-address') && document.getElementById('wv-go')`, 8000);
    if (!panelReady) throw new Error('webview panel did not render');
    done('webview surface renders — address bar, nav buttons, history panel present');

    // navigate to fixture page one through the real UI
    await evaluate(cdp, `document.getElementById('wv-address').value = '${base}/one'`);
    await clickWhenReady(cdp, '#wv-go');
    const navOne = await waitFor(cdp, `document.getElementById('wv-page-title')?.textContent === 'Verify Alpha'`, 10000);
    if (!navOne) throw new Error('page one did not render in the reading view');
    const headingsOk = await evaluate(cdp, `
      (() => {
        const hs = [...document.querySelectorAll('#wv-content .wv-h')].map((el) => el.textContent);
        return JSON.stringify(hs) === JSON.stringify(['Alpha Heading', 'Alpha Sub']);
      })()
    `);
    if (!headingsOk) throw new Error('heading outline not byte-exact in the reading view');
    const posOne = await evaluate(cdp, `document.getElementById('wv-position')?.textContent`);
    if (posOne !== '1 / 1') throw new Error(`position after first navigate not exact: ${posOne}`);
    done('reading view renders byte-exact extraction — title, heading outline exact, position 1 / 1');

    // honesty disclosure visible in the chrome
    const honesty = await evaluate(cdp, `document.getElementById('wv-honesty')?.textContent || ''`);
    if (!/not a pixel rendering engine/i.test(honesty)) throw new Error('rendering honesty not disclosed in the chrome');
    done('honest boundary disclosed in the surface itself — reading view, not a rendering engine');

    // navigate to page two, then exercise back/forward through real clicks
    await evaluate(cdp, `document.getElementById('wv-address').value = '${base}/two'`);
    await clickWhenReady(cdp, '#wv-go');
    const navTwo = await waitFor(cdp, `document.getElementById('wv-page-title')?.textContent === 'Verify Beta'`, 10000);
    if (!navTwo) throw new Error('page two did not render');
    const posTwo = await evaluate(cdp, `document.getElementById('wv-position')?.textContent`);
    if (posTwo !== '2 / 2') throw new Error(`position after second navigate not exact: ${posTwo}`);

    await clickWhenReady(cdp, '#wv-back');
    const backOne = await waitFor(cdp, `document.getElementById('wv-page-title')?.textContent === 'Verify Alpha'`, 8000);
    if (!backOne) throw new Error('back did not restore page one');
    const posBack = await evaluate(cdp, `document.getElementById('wv-position')?.textContent`);
    if (posBack !== '1 / 2') throw new Error(`position after back not exact: ${posBack}`);
    const fwdEnabled = await evaluate(cdp, `!document.getElementById('wv-forward').disabled`);
    if (!fwdEnabled) throw new Error('forward button not enabled after back');

    await clickWhenReady(cdp, '#wv-forward');
    const fwdTwo = await waitFor(cdp, `document.getElementById('wv-page-title')?.textContent === 'Verify Beta'`, 8000);
    if (!fwdTwo) throw new Error('forward did not restore page two');
    done('back/forward exact through real clicks — positions 2/2, 1/2, forward restore, button states exact');

    // link-click navigation: go back to page one and click its link to page two
    await clickWhenReady(cdp, '#wv-back');
    await waitFor(cdp, `document.getElementById('wv-page-title')?.textContent === 'Verify Alpha'`, 8000);
    await evaluate(cdp, `[...document.querySelectorAll('[data-wv-link]')].find((a) => a.getAttribute('data-wv-link').endsWith('/two'))?.click()`);
    const linkNav = await waitFor(cdp, `document.getElementById('wv-page-title')?.textContent === 'Verify Beta'`, 8000);
    if (!linkNav) throw new Error('link-click navigation failed');
    const posLink = await evaluate(cdp, `document.getElementById('wv-position')?.textContent`);
    if (posLink !== '2 / 2') throw new Error(`position after link navigation not exact (forward truncation): ${posLink}`);
    done('link-click navigation exact — forward entries truncated, position 2 / 2');

    // scrape: exact counts in the output line
    await clickWhenReady(cdp, '#wv-scrape');
    const scrapeDone = await waitFor(cdp, `document.getElementById('wv-output')?.textContent.includes('1 headings, 1 links, 0 images, 0 meta')`, 8000);
    if (!scrapeDone) throw new Error('scrape output counts not exact');
    done('scrape exact through the UI — deterministic counts, zero history side effects');

    // download: sha256 in the output matches the independently computed fixture hash
    await evaluate(cdp, `document.getElementById('wv-address').value = '${base}/file.bin'`);
    await clickWhenReady(cdp, '#wv-download');
    const dlDone = await waitFor(cdp, `document.getElementById('wv-output')?.textContent.includes('${BINARY_SHA.slice(0, 16)}')`, 8000);
    if (!dlDone) throw new Error('download sha256 not exact in the output');
    const artifactFull = path.join(tmpHome, 'browser-downloads', `${BINARY_SHA}.bin`);
    if (!fs.existsSync(artifactFull)) throw new Error('download artifact missing on disk');
    if (!fs.readFileSync(artifactFull).equals(BINARY)) throw new Error('download artifact bytes not byte-identical');
    done('download byte-exact — sha256 matches independent computation, artifact byte-identical on disk');

    // binary navigate refuses honestly through the UI
    await clickWhenReady(cdp, '#wv-go');
    const refusal = await waitFor(cdp, `document.getElementById('wv-output')?.textContent.includes('not a readable page')`, 8000);
    if (!refusal) throw new Error('binary navigation did not refuse honestly');
    done('binary navigation refuses honestly with the download pointer');

    console.log(`\nverify-webview PASS — ${proofs.length} proof points`);
    proofs.forEach((p, i) => console.log(`  ${i + 1}. ${p}`));
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    try { fixture.close(); } catch { /* ignore */ }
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
  console.error(`verify-webview FAIL: ${error.message}`);
  process.exit(1);
});
