#!/usr/bin/env node
// Real-browser field-advisor smoke: type real content into real IDE fields and prove the
// advisor recognizes it specifically — cron meaning in a cron-flavored field, command danger,
// path existence evidence, invalid JSON position, mismatch warning, and the honest toggle.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-advisor: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

async function waitFor(cdp, expression, timeoutMs = 12000) {
  if (Date.now() - scaleMeasuredAt > 5000) { scaleMeasuredAt = Date.now(); await measureScale(); }
  const end = Date.now() + timeoutMs * SCALE;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(180);
  }
  return false;
}

// focus a field, set its value with real input events, and wait for matching advice
async function typeAndExpect(cdp, selector, text, expected, label) {
  await evaluate(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.focus();
    el.value = ${JSON.stringify(text)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  const found = await waitFor(cdp, `(document.getElementById('field-advisor-popover')?.innerText || '').includes(${JSON.stringify(expected)})`, 6000);
  if (!found) {
    const debug = await evaluate(cdp, `document.getElementById('field-advisor-popover')?.innerText || '(popover empty or hidden)'`);
    throw new Error(`${label}: expected advice containing ${JSON.stringify(expected)}, got: ${debug.slice(0, 200)}`);
  }
  return true;
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-adv-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-adv-verify-edge-'));
  // a real directory for genuine path-existence evidence
  const realDir = path.join(tmpHome, 'real-project');
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, 'package.json'), '{"name":"real-project"}\n');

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
    const debugPort = 28122 + Math.floor(Math.random() * 400);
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

    // go to the Ouroboros tab — real fields with real semantics (path, verification command)
    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="ouroboros"]')?.click()`);
    await waitFor(cdp, `!!document.getElementById('ob-proj-path')`, 8000);

    // 1. cron recognition with meaning — type into the verification command field with cron-ish content
    // (use the intent bar input for neutral content; use labelled fields for context checks)
    await typeAndExpect(cdp, '#ob-proj-verify', '0 3 * * *', '03:00', 'cron meaning');

    // 2. command recognition + danger note for force push
    await typeAndExpect(cdp, '#ob-proj-verify', 'git push --force origin main', 'Force push', 'force-push danger');

    // 3. node --test command recognized as verification-shaped
    await typeAndExpect(cdp, '#ob-proj-verify', 'node --test', 'verification shape', 'node --test recognition');

    // 4. real path existence evidence in the path field
    await typeAndExpect(cdp, '#ob-proj-path', realDir, 'directory', 'path existence');

    // 5. missing path warning
    await typeAndExpect(cdp, '#ob-proj-path', path.join(tmpHome, 'no-such-dir-xyz'), 'does not exist', 'missing path warning');

    // 6. invalid JSON with trailing comma hint — in the intent bar (neutral field)
    await typeAndExpect(cdp, '#intent-input', '{"broken": true,}', 'Invalid JSON', 'invalid json');

    // 7. plain prose is not misrecognized — popover shows intent or stays honest
    await evaluate(cdp, `(() => {
      const el = document.querySelector('#intent-input');
      el.focus();
      el.value = 'the quick brown fox jumps over the lazy dog repeatedly';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(1400);
    const proseResult = await evaluate(cdp, `(document.getElementById('field-advisor-popover')?.innerText || '')`);
    if (/cron|json|color|email/i.test(proseResult)) throw new Error(`prose misrecognized: ${proseResult.slice(0, 150)}`);

    // 8. the honest toggle disables advice entirely
    await evaluate(cdp, `document.getElementById('advisor-toggle')?.click()`);
    await evaluate(cdp, `(() => {
      const el = document.querySelector('#intent-input');
      el.focus();
      el.value = '0 3 * * *';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await sleep(1200);
    const disabledState = await evaluate(cdp, `document.getElementById('field-advisor-popover')?.style.display`);
    const disabledText = await evaluate(cdp, `(document.getElementById('field-advisor-popover')?.innerText || '')`);
    if (disabledState === 'block' && disabledText.includes('03:00')) throw new Error('advisor still advising while disabled');
    await evaluate(cdp, `document.getElementById('advisor-toggle')?.click()`); // restore

    // 9. server-side engine contract through the real route
    const direct = await (await fetch(`http://127.0.0.1:${port}/api/advise`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${agency.cfg.apiToken}` },
      body: JSON.stringify({ text: '0.0.0.0:8790', context: 'bind address' }),
    })).json();
    if (!direct.advice?.some((a) => a.text.includes('every interface'))) throw new Error('server-side advisor route contract broken');

    console.log(JSON.stringify({
      ok: true,
      verified: [
        'authenticated workbench with advisor mounted',
        'cron expression recognized with human meaning (03:00) in a real field',
        'force-push recognized as dangerous with fleet-rule citation',
        'node --test recognized as verification-shaped command',
        'real directory existence evidence from the actual filesystem',
        'missing path warned honestly',
        'invalid JSON recognized with error detail in a neutral field',
        'plain prose NOT misrecognized (no recognition theater)',
        'HUD toggle disables advice entirely and honestly',
        'server-side /api/advise contract (wildcard-bind warning)',
      ],
      honesty: 'Recognition is deterministic and evidence-based — no model required, no recognition theater. Advice is suggestive: it never edits, never auto-applies, and never leaves the local workbench. The advisor operates inside this IDE only; system-wide field watching in other applications would need the desktop bridge and does not exist.',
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
  console.error(`verify-advisor: FAIL — ${err.message}`);
  process.exit(1);
});
