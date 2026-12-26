#!/usr/bin/env node
// Real-browser Companion smoke — two surfaces, one system:
//   OPERATOR side (desktop viewport): start LAN surface through the UI, open pairing, real code rendered.
//   COMPANION side (mobile viewport, like a Galaxy S8+): pair through the phone UI, see live status,
//   approve a REAL pending approval from the "phone" — and verify the decision lands in the
//   production approvals machinery with session attribution.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-companion: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

async function waitFor(cdp, expression, timeoutMs = 10000) {
  if (Date.now() - scaleMeasuredAt > 5000) { scaleMeasuredAt = Date.now(); await measureScale(); }
  const end = Date.now() + timeoutMs * SCALE;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(180);
  }
  return false;
}

async function openPage(debugPort, url, { width, height, mobile }) {
  // creating the target with the URL directly is the reliable pattern on headless Edge —
  // navigate-after-about:blank races the execution context and can leave a blank document
  const created = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
  const cdp = new CdpClient(created.webSocketDebuggerUrl);
  await cdp.ready();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile });
  return cdp;
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-comp-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-comp-verify-edge-'));

  const agency = new Agency({
    home: tmpHome, port: 0,
    edge: { enabled: false }, dream: { enabled: false }, autonomy: { enabled: false },
  });
  await agency.boot({ schedulers: false, resume: false });
  agency.companionServer.port = 0; // random free port — the default 8791 may legitimately be in use on a real machine
  const server = createServer(agency);
  let edge = null;
  let operatorCdp = null;
  let phoneCdp = null;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    const debugPort = 26122 + Math.floor(Math.random() * 400);
    edge = spawn(BROWSER, [
      '--headless=new', `--remote-debugging-port=${debugPort}`, '--disable-gpu',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      `--user-data-dir=${tmpProfile}`, 'about:blank',
    ], { stdio: 'ignore' });
    for (let i = 0; i < 40; i++) {
      try { await fetch(`http://127.0.0.1:${debugPort}/json/version`); break; } catch { await sleep(200); }
    }

    // OPERATOR surface — desktop viewport, real workbench UI
    operatorCdp = await openPage(debugPort, `http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`, { width: 1440, height: 900, mobile: false });
    const connected = await waitFor(operatorCdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 12000);
    if (!connected) throw new Error('operator workbench did not connect');

    // open the Companion tab and start the LAN surface through the real UI
    await evaluate(operatorCdp, `document.querySelector('.nav-btn[data-tab="companion"]')?.click()`);
    const panelReady = await waitFor(operatorCdp, `!!document.getElementById('cp-status')`, 8000);
    if (!panelReady) throw new Error('Companion panel did not render');
    const honesty = await evaluate(operatorCdp, `document.body.innerText.includes('can never become operator tokens')`);
    if (!honesty) throw new Error('companion honesty boundary not visible in operator UI');

    // cp-status renders in the loading skeleton before the status fetch completes; the start
    // button only exists after it. Wait for the button itself — clicking with optional chaining
    // before it exists is a silent no-op, not a verification of anything.
    const btnReady = await waitFor(operatorCdp, `!!document.getElementById('cp-start-btn')`, 8000);
    if (!btnReady) throw new Error('companion start button never rendered');
    await evaluate(operatorCdp, `document.getElementById('cp-start-btn')?.click()`);
    const started = await waitFor(operatorCdp, `(document.getElementById('cp-status')?.innerText || '').includes('LAN surface live')`, 8000);
    if (!started) {
      const debug = await evaluate(operatorCdp, `document.getElementById('cp-output')?.textContent`);
      throw new Error(`LAN surface did not start through UI: ${debug}`);
    }
    if (!agency.companionServer.server) throw new Error('companion server not actually running server-side');

    // open pairing through the UI — a real one-time code renders
    await evaluate(operatorCdp, `document.getElementById('cp-invite-btn')?.click()`);
    const codeShown = await waitFor(operatorCdp, `document.querySelector('.cp-code')?.textContent.length === 6`, 6000);
    if (!codeShown) throw new Error('pairing code did not render in operator UI');
    const code = await evaluate(operatorCdp, `document.querySelector('.cp-code')?.textContent`);

    // PHONE surface — mobile viewport like a Galaxy S8+ (360x740 css px)
    const companionPort = agency.companionServer.port;
    phoneCdp = await openPage(debugPort, `http://127.0.0.1:${companionPort}/`, { width: 360, height: 740, mobile: true });
    const pairScreen = await waitFor(phoneCdp, `!!document.getElementById('pair-code')`, 8000);
    if (!pairScreen) {
      const diag = await evaluate(phoneCdp, `JSON.stringify({ url: location.href, ready: document.readyState, htmlLen: document.documentElement ? document.documentElement.outerHTML.length : -1, err: window.__err || null })`).catch((e) => `eval failed: ${e.message}`);
      throw new Error(`companion pairing screen did not render on mobile viewport — diag: ${diag}`);
    }

    // type the code and pair through the phone UI
    await evaluate(phoneCdp, `(() => {
      document.getElementById('pair-code').value = ${JSON.stringify(code)};
      document.getElementById('pair-label').value = 'Verify Galaxy S8+';
      document.querySelector('#pair-view button.primary').click();
      return true;
    })()`);
    const paired = await waitFor(phoneCdp, `document.getElementById('main-view')?.style.display !== 'none' && document.getElementById('st-tools')?.textContent.length > 1`, 8000);
    if (!paired) {
      const debug = await evaluate(phoneCdp, `document.getElementById('err')?.textContent`);
      throw new Error(`phone did not pair through its own UI: ${debug}`);
    }
    const toolsShown = await evaluate(phoneCdp, `parseInt(document.getElementById('st-tools').textContent, 10)`);
    if (!(toolsShown > 200)) throw new Error(`phone status shows wrong tool count: ${toolsShown}`);

    // raise a REAL approval server-side — the phone should see it on next refresh
    const apId = agency.approvals.request({ tool: 'terminal_exec', args: { command: 'echo companion-proof' }, reason: 'proof: phone should approve this', agentId: 'verify' });
    await evaluate(phoneCdp, `window.refresh ? refresh() : null`);
    // refresh() is inside the page scope — call it via interval timing or force evaluate
    await evaluate(phoneCdp, `(async () => { const r = await fetch('/capi/approvals', { headers: { authorization: 'Bearer ' + localStorage.getItem('companion-token') } }); const d = await r.json(); return d.approvals.length; })()`);
    // force the page's own renderer
    await evaluate(phoneCdp, `refresh()`);
    const approvalVisible = await waitFor(phoneCdp, `(document.getElementById('approvals')?.innerText || '').includes('terminal_exec')`, 8000);
    if (!approvalVisible) throw new Error('pending approval did not appear on the phone');

    // approve FROM THE PHONE through its touch UI
    await evaluate(phoneCdp, `document.querySelector('#approvals .approve')?.click()`);
    await sleep(1200);

    // the production machinery must reflect the phone's decision
    const row = agency.store.get('SELECT * FROM approvals WHERE id = ?', apId);
    if (row.status !== 'approved') throw new Error(`approval not approved after phone tap — status ${row.status}`);
    const decision = agency.store.all("SELECT * FROM ledger WHERE kind = 'companion.decision'").pop();
    if (!decision) throw new Error('companion.decision missing from ledger');
    const decisionData = JSON.parse(decision.data);
    if (!decisionData.session?.startsWith('cs_')) throw new Error('decision not attributed to a companion session');
    if (!decision.actor.startsWith('companion:')) throw new Error('ledger actor not companion-attributed');

    // the phone UI shows the resolution
    const resolved = await waitFor(phoneCdp, `(document.getElementById('approvals')?.innerText || '').includes('approved from this device') || (document.getElementById('approvals')?.innerText || '').includes('no pending approvals')`, 6000);
    if (!resolved) throw new Error('phone UI did not reflect the decision');

    // operator UI shows the paired device
    await evaluate(operatorCdp, `document.querySelector('.nav-btn[data-tab="companion"]')?.click()`);
    await sleep(600);
    const deviceListed = await waitFor(operatorCdp, `(document.getElementById('cp-sessions')?.innerText || '').includes('Verify Galaxy S8+')`, 6000);
    if (!deviceListed) throw new Error('paired device not listed operator-side');

    console.log(JSON.stringify({
      ok: true,
      verified: [
        'operator workbench authenticated, Companion tab renders with honesty boundary',
        'LAN surface started through the real operator UI',
        'one-time pairing code rendered operator-side',
        'mobile-viewport companion pairing screen rendered',
        'phone paired through its own UI with the real code — live status with correct tool count',
        'real approval raised server-side appeared on the phone',
        'approval APPROVED FROM THE PHONE touch UI',
        'production approvals machinery reflects the phone decision (status approved)',
        'ledger attributes the decision to the companion session (companion:cs_…)',
        'phone UI reflects the resolution',
        'paired device visible operator-side with its label',
      ],
      honesty: 'Both surfaces ran in one headless browser profile on loopback; the pairing, token scoping, approval machinery, ledger attribution, and UIs are the production code paths. In production the companion server binds the LAN interface; here it binds loopback because the test machine IS the network. This does not claim a native Android app, phone screen mirroring, or any wipe capability.',
    }, null, 2));
  } finally {
    try { operatorCdp?.close(); } catch { /* ignore */ }
    try { phoneCdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { await agency.companionServer.stop(); } catch { /* ignore */ }
    try { await new Promise((resolve) => server.close(() => resolve())); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    for (const d of [tmpHome, tmpProfile]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

main().catch((err) => {
  console.error(`verify-companion: FAIL — ${err.message}`);
  process.exit(1);
});
