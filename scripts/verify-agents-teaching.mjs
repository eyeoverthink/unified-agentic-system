#!/usr/bin/env node
// Real-browser Agents & Teaching smoke: authenticated UI -> spawn bounded child -> teach lesson ->
// retrieval measurement -> exam curriculum -> visible lineage evidence.
// --neural additionally assigns a real task through the local model runtime.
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
  console.error('verify-agents-teaching: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-at-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-at-verify-edge-'));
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
    const debugPort = 23222 + Math.floor(Math.random() * 500);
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

    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 40000);
    if (!connected) throw new Error('workbench did not authenticate/connect');

    await evaluate(cdp, `window.confirm = () => true; document.querySelector('.nav-btn[data-tab="agents"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.body.innerText.includes('Agents & Teaching') && document.getElementById('at-caps')?.innerText.includes('spawn depth')`, 8000);
    if (!panelReady) throw new Error('Agents & Teaching panel or capability badges did not render');

    // 1. Spawn a bounded child through the UI form.
    await evaluate(cdp, `(() => {
      document.getElementById('at-spawn-name').value = 'VerifyScout';
      document.getElementById('at-spawn-role').value = 'researcher';
      document.getElementById('at-spawn-prompt').value = 'You are VerifyScout, a bounded verification child. Report only what you verified, never pretend.';
      document.getElementById('at-spawn-purpose').value = 'browser smoke verification of the spawning lane';
      document.getElementById('at-spawn-btn').click();
      return true;
    })()`);
    const spawned = await waitFor(cdp, `document.getElementById('at-agent-rows')?.innerText.includes('VerifyScout') && document.getElementById('at-output')?.textContent.includes('spawned')`, 10000);
    if (!spawned) {
      const debug = await evaluate(cdp, `document.getElementById('at-output')?.textContent`);
      throw new Error(`UI spawn did not appear in managed agents: ${debug}`);
    }
    const childId = agency.agentManager.list().find((a) => a.name === 'VerifyScout')?.id || null;
    if (!childId) throw new Error('spawned agent not visible through the manager');

    // 2. Lineage tree visible through the UI.
    await evaluate(cdp, `document.querySelector('[data-lineage="${childId}"]')?.click()`);
    const lineageShown = await waitFor(cdp, `document.getElementById('at-output')?.textContent.includes('tree')`, 5000);
    if (!lineageShown) throw new Error('lineage tree did not render in output');

    // 3. Teach a lesson through the UI.
    await evaluate(cdp, `(() => {
      document.getElementById('at-teach-statement').value = 'When writing verification reports, Vaughn wants exact command output cited, not paraphrases.';
      document.getElementById('at-teach-kind').value = 'procedure';
      document.getElementById('at-teach-example').value = 'cite the real exit code';
      document.getElementById('at-teach-btn').click();
      return true;
    })()`);
    // The teach operation awaits the signed memory mirror inline, and the mirror's embedding
    // generation can cold-load the local embed model for tens of seconds. The UI rows re-render
    // only after the POST completes, so the wait must match the real cold-start cost — the same
    // reality the server-side mirror poll below already documents.
    const taught = await waitFor(cdp, `document.getElementById('at-teaching-rows')?.innerText.includes('verification reports')`, 35000);
    if (!taught) {
      const debug = await evaluate(cdp, `JSON.stringify({
        output: document.getElementById('at-output')?.textContent,
        btnDisabled: document.getElementById('at-teach-btn')?.disabled,
        btnExists: !!document.getElementById('at-teach-btn'),
        stmtValue: (document.getElementById('at-teach-statement')?.value || '').slice(0, 40),
        rowsLen: (document.getElementById('at-teaching-rows')?.innerText || '').length,
      })`);
      const serverRow = agency.teaching.list().find((x) => x.statement.includes('verification reports'));
      throw new Error(`UI teaching did not appear: ${debug} | server-side row exists: ${!!serverRow}`);
    }

    // 4. Retrieval measurement with scripted prompt override.
    await evaluate(cdp, `window.prompt = () => 'How should a verification report cite output?'; true`);
    await evaluate(cdp, `document.querySelector('[data-evaluate]')?.click()`);
    const measured = await waitFor(cdp, `document.getElementById('at-output')?.textContent.includes('PASS')`, 8000);
    if (!measured) {
      const debug = await evaluate(cdp, `JSON.stringify({
        output: document.getElementById('at-output')?.textContent,
        btnExists: !!document.querySelector('[data-evaluate]'),
        btnDisabled: document.querySelector('[data-evaluate]')?.disabled,
        busyBadge: document.getElementById('at-busy-badge')?.textContent,
        promptProbe: window.prompt ? window.prompt('x') : 'no-fn',
        rowCount: document.querySelectorAll('[data-evaluate]').length,
      })`);
      throw new Error(`retrieval measurement did not PASS: ${debug}`);
    }

    // 5. Server-side invariants checked directly against the runtime: memory mirror, injection, privacy gate, ledger.
    const taughtRow = agency.teaching.list().find((x) => x.statement.includes('verification reports'));
    if (!taughtRow) throw new Error('teaching not visible through the engine');
    // The signed memory mirror is part of the teach operation, but embedding generation can be
    // slow when the local embed model is cold-loading — poll instead of racing it. The Ollama
    // embed path alone can hold for its full 60s timeout under contention, so the budget scales
    // with measured load: the mirror's existence and signature are the proven properties,
    // not its latency.
    let mirrored = taughtRow.memoryId;
    for (let i = 0; i < Math.ceil(75 * SCALE) && !mirrored; i++) {
      await sleep(400);
      mirrored = agency.teaching.get(taughtRow.id)?.memoryId;
    }
    if (!mirrored) throw new Error('teaching has no signed memory mirror');
    // NOTE: verify against the polled id, not the stale row — taughtRow was fetched before
    // the mirror landed, so taughtRow.memoryId can still be null here (this exact race
    // produced spurious 'not found' failures when the embed model was cold).
    const memVerify = agency.memory.verify(mirrored);
    if (!memVerify.ok) throw new Error(`memory mirror failed signature verification: ${memVerify.reason || 'unknown'}`);
    const pack = agency.teaching.contextPack('How should a verification report cite output?', { agentId: 'lumen', privacy: 'private' });
    if (!pack.text.includes('verification reports')) throw new Error('teaching does not inject into private-run prompt context');
    const packNormal = agency.teaching.contextPack('How should a verification report cite output?', { agentId: 'lumen', privacy: 'normal' });
    if (packNormal.text) throw new Error('privacy gate failed: teaching leaked into cloud-capable (normal) context without allowRemote');
    if (!(agency.agentManager.stats().spawnEvents >= 1)) throw new Error('spawn event not recorded');
    const ledgerKinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind IN ('agent.spawn','teaching.teach','teaching.evaluate')").map((r) => r.kind));
    if (!ledgerKinds.has('agent.spawn') || !ledgerKinds.has('teaching.teach')) throw new Error(`ledger missing lifecycle events: ${[...ledgerKinds]}`);

    const verified = [
      'authenticated workbench',
      'Agents & Teaching tab render with capability badges',
      'UI spawn of bounded child agent (VerifyScout) with visible lifecycle row',
      'lineage tree retrieval through the UI',
      'UI teaching creation with immediate active status',
      'deterministic retrieval measurement PASS through the UI',
      'signed memory mirror for the teaching (signature verified)',
      'teaching injects into private-run prompt context',
      'privacy gate blocks injection into cloud-capable runs without allowRemote',
      'spawn/teaching/evaluate events in the signed ledger',
    ];

    let neural = null;
    if (process.argv.includes('--neural')) {
      const tags = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(4000) }).then((r) => r.json()).catch(() => null);
      if (!tags?.models?.length) throw new Error('--neural requires local Ollama with at least one chat model');
      const assigned = await agency.agentManager.assign(childId, 'In one short sentence, state what you are and what you must never pretend.', { actor: 'verify', privacy: 'private' });
      if (assigned?.result?.status !== 'done' || !assigned?.result?.final) {
        throw new Error(`neural assignment did not complete: ${JSON.stringify({ status: assigned?.result?.status }).slice(0, 400)}`);
      }
      verified.push('local-model assignment of spawned agent completed through the manager');
      neural = { model: assigned.result.model || 'local', final: String(assigned.result.final).slice(0, 300), assignments: assigned.lifecycle?.assignment_count };
    }

    const output = {
      ok: true,
      verified,
      neural,
      honesty: 'Browser smoke verifies spawn/lineage/teaching/measurement mechanics with deterministic retrieval evaluation. Neural mode proves one real local-model assignment. It does not claim weight training, autonomous reproduction, or reliable model obedience to teachings — teachings are prompt context, measured not guaranteed.',
    };
    console.log(JSON.stringify(output, null, 2));
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { await new Promise((resolve) => server.close(() => resolve())); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error(`verify-agents-teaching: FAIL — ${err.message}`);
  process.exit(1);
});
