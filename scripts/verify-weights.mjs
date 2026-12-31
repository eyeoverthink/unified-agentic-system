#!/usr/bin/env node
// Real-browser Weights & Training smoke: authenticated UI -> Ollama scan -> spec validation ->
// dataset build from seeded real teachings -> training job lifecycle through a test-owned stub
// trainer (real subprocess) -> output artifact registered in the inventory. Optional --live
// additionally probes the machine's real Ollama server read-only. No external network.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-weights: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-weights-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-weights-verify-edge-'));

  // Test-owned stub trainer: a real subprocess that reads the rendered manifest/dataset and
  // writes a real safetensors artifact — proving the orchestration contract, not training math.
  const stubTrainer = path.join(tmpHome, 'verify-stub-trainer.js');
  fs.writeFileSync(stubTrainer, `
    const fs = require('fs');
    const path = require('path');
    const outDir = process.argv[2];
    const jobDir = path.dirname(outDir);
    const manifest = JSON.parse(fs.readFileSync(path.join(jobDir, 'manifest.json'), 'utf8'));
    const examples = fs.readFileSync(path.join(jobDir, 'dataset.jsonl'), 'utf8').trim().split('\\n').length;
    console.log('verify-trainer method=' + manifest.spec.method + ' base=' + manifest.spec.baseModel + ' examples=' + examples);
    const header = { 'adapter.lora_a.weight': { dtype: 'F16', shape: [16, 64], data_offsets: [0, 2048] }, __metadata__: { architecture: 'lora-adapter', base: manifest.spec.baseModel } };
    const hj = Buffer.from(JSON.stringify(header), 'utf8');
    const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(hj.length), 0);
    const body = Buffer.concat([len, hj]);
    fs.writeFileSync(path.join(outDir, 'adapter.safetensors'), Buffer.concat([body, Buffer.alloc(120 * 1024 - body.length)]));
    console.log('verify-trainer artifact written');
  `);

  const agency = new Agency({
    home: tmpHome, port: 0,
    edge: { enabled: false }, dream: { enabled: false }, autonomy: { enabled: false },
    weights: { trainerCommand: `node "${stubTrainer}" {output}` },
  });
  await agency.boot({ schedulers: false, resume: false });

  // Seed real teachings so the dataset lane has genuine rows to build from.
  const now = new Date().toISOString();
  agency.store.run(
    `INSERT INTO teachings (id, kind, statement, context, agent_id, memory_id, examples_json, counterexamples_json, source, status, importance, confidence, allow_remote, feedback_positive, feedback_negative, created_by, created, updated)
     VALUES ('t-verify-1', 'constraint', 'Never claim verification you did not execute.', '', NULL, NULL, ?, '[]', 'operator', 'active', 0.9, 0.9, 0, 2, 0, 'operator', ?, ?)`,
    JSON.stringify([{ input: 'did tests pass?', output: 'Not run yet — running now before answering.' }]), now, now);
  agency.store.run(
    `INSERT INTO teachings (id, kind, statement, context, agent_id, memory_id, examples_json, counterexamples_json, source, status, importance, confidence, allow_remote, feedback_positive, feedback_negative, created_by, created, updated)
     VALUES ('t-verify-2', 'preference', 'Vaughn prefers concise direct answers.', '', NULL, NULL, ?, '[]', 'operator', 'active', 0.8, 0.8, 0, 1, 0, 'operator', ?, ?)`,
    JSON.stringify([{ input: 'explain the diff', output: 'Three files changed; the parser fix is the behavioral one.' }]), now, now);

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
    const debugPort = 24722 + Math.floor(Math.random() * 400);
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

    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 40000);
    if (!connected) throw new Error('workbench did not authenticate/connect');

    await evaluate(cdp, `window.confirm = () => true; document.querySelector('.nav-btn[data-tab="weights"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.body.innerText.includes('Weights') && document.getElementById('wt-caps')`, 8000);
    if (!panelReady) throw new Error('Weights & Training panel did not render');
    const honestyShown = await evaluate(cdp, `document.body.innerText.includes('orchestration only') || document.body.innerText.includes('never trains')`);
    if (!honestyShown) throw new Error('orchestration-only honesty boundary not visible in the UI');

    // 1. Scan Ollama through the UI (loopback read-only; degrades honestly if no server).
    await evaluate(cdp, `document.getElementById('wt-scan-ollama-btn')?.click()`);
    const scanned = await waitFor(cdp, `(document.getElementById('wt-output')?.textContent || '').includes('onDisk')`, 15000);
    if (!scanned) throw new Error('ollama scan did not report through the UI');

    // 2. Validate a training spec through the UI.
    await evaluate(cdp, `(() => {
      document.getElementById('wt-spec-base').value = 'qwen3:8b';
      document.getElementById('wt-validate-btn').click();
      return true;
    })()`);
    const validated = await waitFor(cdp, `(document.getElementById('wt-output')?.textContent || '').includes('"valid": true')`, 6000);
    if (!validated) {
      const debug = await evaluate(cdp, `document.getElementById('wt-output')?.textContent`);
      throw new Error(`spec did not validate: ${debug}`);
    }

    // 3. Build a dataset from the seeded teachings through the UI.
    await evaluate(cdp, `document.getElementById('wt-ds-btn')?.click()`);
    const dsBuilt = await waitFor(cdp, `document.getElementById('wt-ds-rows')?.innerText.includes('vaughn-lessons-v1')`, 8000);
    if (!dsBuilt) {
      const debug = await evaluate(cdp, `document.getElementById('wt-output')?.textContent`);
      throw new Error(`dataset did not build: ${debug}`);
    }
    const dsId = agency.training.listDatasets({})[0]?.id;
    if (!dsId) throw new Error('dataset missing server-side');

    // 4. Submit a training job through the UI (stub trainer is the configured operator command).
    await evaluate(cdp, `(() => {
      document.getElementById('wt-job-dataset').value = ${JSON.stringify(dsId)};
      document.getElementById('wt-submit-btn').click();
      return true;
    })()`);
    const submitted = await waitFor(cdp, `(document.getElementById('wt-output')?.textContent || '').includes('submitted')`, 8000);
    if (!submitted) {
      const debug = await evaluate(cdp, `document.getElementById('wt-output')?.textContent`);
      throw new Error(`training job did not submit: ${debug}`);
    }

    // 5. Wait for completion and artifact registration — the real subprocess contract.
    let completedJob = null;
    for (let i = 0; i < 75 && !completedJob; i++) {
      const jobs = agency.training.listJobs({});
      const j = jobs.find((x) => x.name === 'vaughn-lora-r16');
      if (j && ['completed', 'failed'].includes(j.status)) completedJob = j;
      else await sleep(200);
    }
    if (!completedJob) throw new Error('training job never finished');
    if (completedJob.status !== 'completed') throw new Error(`training job failed: ${completedJob.error}`);
    if (!completedJob.output_weight_id) throw new Error('no output artifact linked');

    // 6. Artifact is real: in the inventory with parseable architecture + training provenance.
    const artifact = agency.weightInventory.list({ source: 'training' }).find((w) => w.id === completedJob.output_weight_id);
    if (!artifact) throw new Error('artifact missing from inventory');
    if (artifact.arch?.architecture !== 'lora-adapter') throw new Error(`artifact architecture wrong: ${artifact.arch?.architecture}`);
    if (artifact.meta?.trainingJob !== completedJob.id) throw new Error('artifact provenance mismatch');

    // 7. Log is real and visible through the API the UI uses.
    const log = agency.training.logTail(completedJob.id);
    if (!log.log.includes('verify-trainer method=lora base=qwen3:8b examples=2')) {
      throw new Error(`trainer log missing expected content: ${log.log.slice(0, 200)}`);
    }

    // 8. UI eventually shows the completed job.
    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="weights"]')?.click()`);
    await sleep(600);
    const jobShown = await waitFor(cdp, `document.getElementById('wt-job-rows')?.innerText.includes('completed')`, 8000);
    if (!jobShown) throw new Error('completed job not shown in the UI');

    // 9. Ledger evidence.
    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'training.%' OR kind LIKE 'weights.%'").map((r) => r.kind));
    for (const need of ['training.dataset.build', 'training.submit', 'training.start', 'training.complete']) {
      if (!kinds.has(need)) throw new Error(`ledger missing ${need} (has: ${[...kinds].join(', ')})`);
    }

    const verified = [
      'authenticated workbench',
      'Weights & Training render with orchestration-only honesty boundary visible',
      'Ollama scan through the UI (read-only, degrades honestly without a server)',
      'training spec validation through the UI',
      'dataset built from seeded real teachings through the UI (2 JSONL rows)',
      'training job submitted through the UI against the configured operator trainer command',
      'real subprocess trainer lifecycle: manifest + dataset rendered, process ran, exit captured',
      'output artifact registered in the weight inventory with parseable lora-adapter header and job provenance',
      'trainer log tail real and API-visible',
      'completed job visible in the browser UI',
      'training lifecycle events in the signed ledger',
    ];

    let live = null;
    if (process.argv.includes('--live')) {
      const inv = await agency.weightInventory.scanOllama({ actor: 'verify-live' });
      live = {
        reachable: inv.reachable, served: inv.served, onDisk: inv.onDisk,
        apiResolved: inv.apiResolved, treeResolved: inv.treeResolved,
        missingTags: inv.missingTags || [], tags: (inv.tags || []).slice(0, 24),
      };
      if (inv.reachable) verified.push(`LIVE: real Ollama server probed read-only — ${inv.served} served tags, ${inv.onDisk} weight blobs resolved on disk, ${(inv.missingTags || []).length} unresolved served tags`);
    }

    console.log(JSON.stringify({
      ok: true,
      verified,
      live,
      honesty: 'The trainer in this proof is a test-owned stub subprocess: it proves the orchestration contract (manifest rendering, dataset handoff, process lifecycle, log capture, artifact registration), NOT training math. Actual learning requires the operator\u2019s own trainer (Unsloth, torchtune, llama.cpp) configured as weights.trainerCommand. The IDE never trains, never manages GPUs, never merges weights.',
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
  console.error(`verify-weights: FAIL — ${err.message}`);
  process.exit(1);
});
