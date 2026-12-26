#!/usr/bin/env node
// Real-browser Ouroboros smoke: register a real fixture project through the UI -> measure ->
// breaking mutation through the API -> ROLLED BACK byte-for-byte, visible in cycle history ->
// clean mutation kept. The fixture project is test-owned; the loop, judgment, rollback, and UI
// are production code paths.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-ouroboros: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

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

async function waitFor(cdp, expression, timeoutMs = 12000) {
  if (Date.now() - scaleMeasuredAt > 5000) { scaleMeasuredAt = Date.now(); await measureScale(); }
  const end = Date.now() + timeoutMs * SCALE;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(200);
  }
  return false;
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-ob-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-ob-verify-edge-'));

  // real fixture project with real passing tests
  const projDir = path.join(tmpHome, 'ouroboros-fixture');
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'calc.js'), 'export function add(a, b) { return a + b; }\n');
  fs.writeFileSync(path.join(projDir, 'calc.test.js'), [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { add } from "./calc.js";',
    'test("add works", () => assert.equal(add(1, 2), 3));',
    'test("add negative", () => assert.equal(add(-1, -1), -2));',
    '',
  ].join('\n'));
  const originalCalcBytes = fs.readFileSync(path.join(projDir, 'calc.js'));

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
    const debugPort = 27122 + Math.floor(Math.random() * 400);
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
    if (!cdpTarget?.webSocketDebuggerUrl) throw new Error('timed out waiting for browser CDP target');
    cdp = new CdpClient(cdpTarget.webSocketDebuggerUrl);
    await cdp.ready();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: uiUrl });

    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 12000);
    if (!connected) throw new Error('workbench did not authenticate/connect');

    await evaluate(cdp, `window.confirm = () => true; document.querySelector('.nav-btn[data-tab="ouroboros"]')?.click()`);
    const panelReady = await waitFor(cdp, `!!document.getElementById('ob-projects')`, 8000);
    if (!panelReady) throw new Error('Ouroboros panel did not render');
    const honesty = await evaluate(cdp, `document.body.innerText.includes('does not invent improvements')`);
    if (!honesty) throw new Error('honesty frame not visible in the UI');

    // 1. Register the fixture project through the UI.
    await evaluate(cdp, `(() => {
      document.getElementById('ob-proj-path').value = ${JSON.stringify(projDir)};
      document.getElementById('ob-proj-name').value = 'verify-fixture';
      document.getElementById('ob-proj-verify').value = 'node --test calc.test.js';
      document.getElementById('ob-register-btn').click();
      return true;
    })()`);
    const registered = await waitFor(cdp, `(document.getElementById('ob-projects')?.innerText || '').includes('verify-fixture')`, 8000);
    if (!registered) {
      const debug = await evaluate(cdp, `document.getElementById('ob-output')?.textContent`);
      throw new Error(`project not registered through UI: ${debug}`);
    }

    // 2. Measure through the UI — the fixture's real tests run.
    await evaluate(cdp, `document.querySelector('[data-measure]')?.click()`);
    const measured = await waitFor(cdp, `(document.getElementById('ob-output')?.textContent || '').includes('2 pass')`, 15000);
    if (!measured) {
      const debug = await evaluate(cdp, `document.getElementById('ob-output')?.textContent`);
      throw new Error(`measurement did not report 2 pass: ${debug}`);
    }

    // 3. Breaking mutation through the API — must roll back byte-for-byte.
    const projectId = agency.ouroboros.listProjects()[0].id;
    const breaking = await (await fetch(`http://127.0.0.1:${port}/api/ouroboros/cycle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${agency.cfg.apiToken}` },
      body: JSON.stringify({
        projectId,
        label: 'verify-breaking-change',
        mutation: { files: [{ path: 'calc.js', content: 'export function add(a, b) { return a + b + 1; } // sabotage\n' }] },
      }),
    })).json();
    if (breaking.verdict !== 'regressed') throw new Error(`breaking mutation not judged regressed — got ${breaking.verdict}`);
    if (!breaking.rolledBack) throw new Error('breaking mutation not rolled back');
    if (sha256(fs.readFileSync(path.join(projDir, 'calc.js'))) !== sha256(originalCalcBytes)) {
      throw new Error('rollback did not restore byte-identical calc.js');
    }

    // 4. Clean mutation — kept on disk.
    const clean = await (await fetch(`http://127.0.0.1:${port}/api/ouroboros/cycle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${agency.cfg.apiToken}` },
      body: JSON.stringify({
        projectId,
        label: 'verify-clean-feature',
        mutation: { files: [{ path: 'calc.js', content: 'export function add(a, b) { return a + b; }\nexport const version = 2;\n' }] },
      }),
    })).json();
    if (!['kept', 'improved'].includes(clean.verdict)) throw new Error(`clean mutation not kept — ${clean.verdict}`);
    if (!fs.readFileSync(path.join(projDir, 'calc.js'), 'utf8').includes('version = 2')) throw new Error('clean mutation not persisted');

    // 5. The cycle history in the UI shows verdicts honestly — regressed AND rolled back visible.
    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="ouroboros"]')?.click()`);
    await sleep(800);
    const historyShown = await waitFor(cdp, `(document.getElementById('ob-cycles')?.innerText || '').includes('rolled back')`, 8000);
    if (!historyShown) throw new Error('cycle history does not show the rollback honestly');
    const regressedShown = await evaluate(cdp, `(document.getElementById('ob-cycles')?.innerText || '').includes('regressed')`);
    if (!regressedShown) throw new Error('regressed verdict not visible in cycle history');

    // 6. Ledger evidence.
    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'ouroboros.%'").map((r) => r.kind));
    for (const need of ['ouroboros.project_registered', 'ouroboros.cycle']) {
      if (!kinds.has(need)) throw new Error(`ledger missing ${need}`);
    }
    const stats = agency.ouroboros.stats();
    if (!(stats.rolledBack >= 1)) throw new Error('rollback count wrong in stats');

    console.log(JSON.stringify({
      ok: true,
      verified: [
        'authenticated workbench',
        'Ouroboros renders with the honest frame visible (the loop judges, does not invent)',
        'fixture project registered through the UI',
        'measurement through the UI ran the project verification — real 2-pass result',
        'breaking mutation judged regressed and rolled back byte-for-byte',
        'clean mutation kept on disk',
        'cycle history in the UI shows regressed + rolled-back verdicts honestly',
        'ouroboros lifecycle events in the signed ledger',
      ],
      honesty: 'The fixture project is test-owned but its tests are real node --test subprocess executions. The measurement, judgment, rollback, history, and UI are production code paths. Ouroboros does not write improvements — mutations come from operators or agents; the loop measures and judges. It is not CI replacement for teams, not deployment to remote servers, and not autonomous self-modification.',
    }, null, 2));
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { await new Promise((resolve) => server.close(() => resolve())); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    for (const d of [tmpHome, tmpProfile]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

main().catch((err) => {
  console.error(`verify-ouroboros: FAIL — ${err.message}`);
  process.exit(1);
});
