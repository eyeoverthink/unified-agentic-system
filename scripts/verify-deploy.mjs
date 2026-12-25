#!/usr/bin/env node
// Real-browser continuous-deployment smoke: register a real git target through the UI -> deploy
// a green update (kept) -> push a sabotage commit upstream -> deploy -> ROLLED BACK to the exact
// pre-deploy ref, visible in the UI history. Real git repos, real node --test verification,
// production loop/judgment/rollback/UI throughout.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-deploy: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

async function waitFor(cdp, expression, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(200);
  }
  return false;
}

function gitInit(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const opts = { cwd: dir, stdio: 'pipe' };
  execFileSync('git', ['init', '-b', 'main'], opts);
  execFileSync('git', ['config', 'gc.auto', '0'], opts);
  execFileSync('git', ['-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '--allow-empty', '-m', 'init'], opts);
}

function gitCommit(dir, message) {
  const opts = { cwd: dir, stdio: 'pipe' };
  execFileSync('git', ['add', '-A'], opts);
  execFileSync('git', ['-c', 'user.email=test@test', '-c', 'user.name=test', 'commit', '-m', message], opts);
}

function writeProject(dir, broken = false) {
  fs.writeFileSync(path.join(dir, 'calc.js'), broken
    ? 'export function add(a, b) { return a + b + 1; } // sabotage\n'
    : 'export function add(a, b) { return a + b; }\n');
  fs.writeFileSync(path.join(dir, 'calc.test.js'), [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { add } from "./calc.js";',
    'test("add works", () => assert.equal(add(1, 2), 3));',
    '',
  ].join('\n'));
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-dep-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-dep-verify-edge-'));

  // real git fixture: upstream + clone target
  const upstream = path.join(tmpHome, 'upstream');
  gitInit(upstream);
  writeProject(upstream);
  gitCommit(upstream, 'working calc');
  const target = path.join(tmpHome, 'target');
  execFileSync('git', ['clone', upstream, target], { stdio: 'pipe' });
  execFileSync('git', ['config', 'gc.auto', '0'], { cwd: target, stdio: 'pipe' });

  const agency = new Agency({
    home: tmpHome, port: 0,
    edge: { enabled: false }, dream: { enabled: false }, autonomy: { enabled: false },
  });
  await agency.boot({ schedulers: false, resume: false });
  const server = createServer(agency);
  let edge = null;
  let cdp = null;
  const cleanup = async () => {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { await new Promise((resolve) => server.close(() => resolve())); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    for (const d of [tmpHome, tmpProfile]) {
      for (let i = 0; i < 10; i++) {
        try { fs.rmSync(d, { recursive: true, force: true }); break; } catch { await sleep(400); }
      }
    }
  };

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    const uiUrl = `http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`;
    const debugPort = 27622 + Math.floor(Math.random() * 400);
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

    await evaluate(cdp, `window.confirm = () => true; document.querySelector('.nav-btn[data-tab="deploy"]')?.click()`);
    const panelReady = await waitFor(cdp, `!!document.getElementById('dep-targets')`, 8000);
    if (!panelReady) throw new Error('Deploy panel did not render');
    const honesty = await evaluate(cdp, `document.body.innerText.includes('not a remote-server deployer')`);
    if (!honesty) throw new Error('honesty boundary not visible in the UI');

    // 1. Register the git target through the UI.
    await evaluate(cdp, `(() => {
      document.getElementById('dep-path').value = ${JSON.stringify(target)};
      document.getElementById('dep-name').value = 'verify-target';
      document.getElementById('dep-verify').value = 'node --test calc.test.js';
      document.getElementById('dep-kind').value = 'git';
      document.getElementById('dep-ref').value = 'origin/main';
      document.getElementById('dep-register-btn').click();
      return true;
    })()`);
    const registered = await waitFor(cdp, `(document.getElementById('dep-targets')?.innerText || '').includes('verify-target')`, 8000);
    if (!registered) {
      const debug = await evaluate(cdp, `document.getElementById('dep-output')?.textContent`);
      throw new Error(`target not registered through UI: ${debug}`);
    }

    // 2. Green update upstream -> deploy through the UI -> kept.
    fs.writeFileSync(path.join(upstream, 'feature.js'), 'export const version = 2;\n');
    writeProject(upstream);
    gitCommit(upstream, 'add feature');
    await evaluate(cdp, `document.querySelector('[data-deploy]')?.click()`);
    const deployed = await waitFor(cdp, `(document.getElementById('dep-output')?.textContent || '').includes('deployed')`, 20000);
    if (!deployed) {
      const debug = await evaluate(cdp, `document.getElementById('dep-output')?.textContent`);
      throw new Error(`green deploy did not report deployed: ${debug}`);
    }
    if (!fs.existsSync(path.join(target, 'feature.js'))) throw new Error('feature file not actually deployed to target');

    // 3. Sabotage upstream -> deploy -> rolled back to the exact pre-deploy ref.
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: target }).toString().trim();
    writeProject(upstream, true);
    gitCommit(upstream, 'sabotage calc');
    await evaluate(cdp, `document.querySelector('[data-deploy]')?.click()`);
    const rolledBack = await waitFor(cdp, `(document.getElementById('dep-output')?.textContent || '').includes('rolled-back')`, 20000);
    if (!rolledBack) {
      const debug = await evaluate(cdp, `document.getElementById('dep-output')?.textContent`);
      throw new Error(`breaking deploy did not report rolled-back: ${debug}`);
    }
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: target }).toString().trim();
    if (headAfter !== headBefore) throw new Error(`git ref not restored: before ${headBefore.slice(0, 8)} after ${headAfter.slice(0, 8)}`);
    if (fs.readFileSync(path.join(target, 'calc.js'), 'utf8').includes('sabotage')) throw new Error('sabotage content still present after rollback');

    // 4. History in the UI shows both verdicts honestly.
    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="deploy"]')?.click()`);
    await sleep(800);
    const historyOk = await waitFor(cdp, `(document.getElementById('dep-cycles')?.innerText || '').includes('rolled back')`, 8000);
    if (!historyOk) throw new Error('deploy history does not show the rollback honestly');
    const deployedShown = await evaluate(cdp, `(document.getElementById('dep-cycles')?.innerText || '').includes('deployed')`);
    if (!deployedShown) throw new Error('deployed verdict not visible in history');

    // 5. Ledger evidence.
    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'deploy.%'").map((r) => r.kind));
    for (const need of ['deploy.target_registered', 'deploy.cycle']) {
      if (!kinds.has(need)) throw new Error(`ledger missing ${need}`);
    }

    console.log(JSON.stringify({
      ok: true,
      verified: [
        'authenticated workbench',
        'Deploy renders with the honest boundary visible (not a remote-server deployer; restart never automatic)',
        'git target registered through the UI',
        'green update deployed through the UI — feature file actually present, verification green',
        'sabotage update deployed -> rolled back to the EXACT pre-deploy git ref',
        'sabotage content absent after rollback',
        'deploy history in the UI shows deployed + rolled-back verdicts honestly',
        'deploy lifecycle events in the signed ledger',
      ],
      honesty: 'The git fixture is test-owned but every operation is real: git init/clone/fetch/merge/reset, node --test verification subprocesses, production rollback machinery, production UI. Continuous deployment here is measured local delivery with rollback evidence — not a remote-server deployer, not a team release pipeline, and restart is never automatic.',
    }, null, 2));
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  console.error(`verify-deploy: FAIL — ${err.message}`);
  process.exit(1);
});
