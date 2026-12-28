#!/usr/bin/env node
// Real-browser Model Command Center smoke: authenticated UI -> GGUF scan -> llama.cpp-style
// runtime lifecycle through a test-owned OpenAI-compatible subprocess -> smoke inference ->
// exact agent binding -> bound chat -> stop/profile disablement -> ledger evidence. Default mode
// uses no external network. Optional flags:
//   --live-hf      read-only public Hugging Face search/tree probe (network dependent)
//   --live-llama   start the machine's real llama-server against the smallest parseable local GGUF
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';
import { LlamaRuntimeManager, runtimeProfileId } from '../src/model-center/llama.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-model-center: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

async function clickWhenReady(cdp, selector, timeoutMs = 12000) {
  const q = JSON.stringify(selector);
  const ready = await waitFor(cdp, `(() => { const el = document.querySelector(${q}); return Boolean(el && el.isConnected && !el.disabled); })()`, timeoutMs);
  if (!ready) throw new Error(`control never became ready: ${selector}`);
  await evaluate(cdp, `document.querySelector(${q})?.click()`);
}

function makeGguf({ arch = 'verifyarch', name = 'model-center-fixture', minBytes = 120 * 1024 } = {}) {
  const parts = [];
  const head = Buffer.alloc(24);
  head.writeUInt32LE(0x46554747, 0);
  head.writeUInt32LE(3, 4);
  head.writeBigUInt64LE(7n, 8);
  head.writeBigUInt64LE(2n, 16);
  parts.push(head);
  const writeKvString = (key, value) => {
    const kb = Buffer.from(key, 'utf8');
    const kh = Buffer.alloc(8);
    kh.writeBigUInt64LE(BigInt(kb.length), 0);
    const type = Buffer.alloc(4);
    type.writeUInt32LE(8, 0);
    const vb = Buffer.from(value, 'utf8');
    const vh = Buffer.alloc(8);
    vh.writeBigUInt64LE(BigInt(vb.length), 0);
    return Buffer.concat([kh, kb, type, vh, vb]);
  };
  parts.push(writeKvString('general.architecture', arch));
  parts.push(writeKvString('general.name', name));
  const body = Buffer.concat(parts);
  return Buffer.concat([body, Buffer.alloc(Math.max(0, minBytes - body.length))]);
}

function writeFakeLlamaServer(dir) {
  const file = path.join(dir, 'verify-fake-llama-server.cjs');
  fs.writeFileSync(file, `
const http = require('http');
const fs = require('fs');
function arg(flag) { const i = process.argv.indexOf(flag); return i >= 0 ? process.argv[i + 1] : null; }
if (process.argv.includes('--version')) { console.log('verify fake llama-server 1.0'); process.exit(0); }
if (process.argv.includes('--list-devices')) {
  console.log('Available devices:\\n  VulkanVerify: Browser Verify GPU (4096 MiB, 4096 MiB free)');
  process.exit(0);
}
const host = arg('--host') || '127.0.0.1';
const port = Number(arg('--port') || 0);
const alias = arg('--alias') || 'verify-model';
const key = fs.readFileSync(arg('--api-key-file'), 'utf8').trim().split(/\\r?\\n/)[0];
const server = http.createServer((req, res) => {
  const send = (code, obj) => {
    const text = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };
  if (req.headers.authorization !== 'Bearer ' + key) return send(401, { error: 'unauthorized' });
  if (req.method === 'GET' && req.url === '/v1/models') return send(200, { object: 'list', data: [{ id: alias, object: 'model' }, { id: 'backup-never-used', object: 'model' }] });
  if (req.method === 'POST' && req.url === '/v1/chat/completions') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      if (body.model !== alias) return send(404, { error: 'wrong model' });
      send(200, {
        id: 'chatcmpl-verify', model: alias,
        choices: [{ index: 0, message: { role: 'assistant', content: '{"thought":"browser verified","final":"runtime-bound-ok","confidence":0.95}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
      });
    });
    return;
  }
  send(404, { error: 'not found' });
});
server.listen(port, host, () => console.log('verify fake llama ready'));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`);
  return file;
}

async function waitRuntime(agency, predicate, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    const rows = agency.llamaRuntimes.list({});
    last = rows.find(predicate);
    if (last) return last;
    await sleep(180);
  }
  return null;
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-model-center-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-model-center-verify-edge-'));
  const modelDir = path.join(tmpHome, 'fixture-models');
  fs.mkdirSync(modelDir, { recursive: true });
  fs.writeFileSync(path.join(modelDir, 'browser-fixture.gguf'), makeGguf());
  const fakeServer = writeFakeLlamaServer(tmpHome);

  const agency = new Agency({
    home: tmpHome,
    port: 0,
    edge: { enabled: false },
    dream: { enabled: false },
    autonomy: { enabled: false },
    modelCenter: { llamaServerPath: process.execPath, llamaServerArgPrefix: [fakeServer], startupTimeoutMs: 10000 },
  });
  await agency.boot({ schedulers: false, resume: false });

  const server = createServer(agency);
  let edge = null;
  let cdp = null;
  let liveLlama = null;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    const uiUrl = `http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`;
    const debugPort = 25722 + Math.floor(Math.random() * 400);
    edge = spawn(BROWSER, [
      '--headless=new', `--remote-debugging-port=${debugPort}`, '--window-size=1440,960', '--disable-gpu',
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
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: uiUrl });

    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 40000);
    if (!connected) throw new Error('workbench did not authenticate/connect');

    await evaluate(cdp, `window.confirm = () => true; document.querySelector('.nav-btn[data-tab="model-center"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.getElementById('mc-caps') && document.body.innerText.includes('Model Command Center')`, 10000);
    if (!panelReady) throw new Error('Model Command Center panel did not render');
    const honestyShown = await waitFor(cdp, `document.getElementById('mc-caps')?.innerText.includes('MLX inventory/download only') && document.getElementById('mc-caps')?.innerText.includes('API-key protected')`, 12000);
    if (!honestyShown) {
      const capsText = await evaluate(cdp, `document.getElementById('mc-caps')?.innerText`);
      throw new Error(`honesty boundaries not visible in the UI: ${capsText}`);
    }

    // Scan the test-owned GGUF directory through the UI.
    await evaluate(cdp, `document.getElementById('mc-scan-dirs').value = ${JSON.stringify(modelDir)}`);
    await clickWhenReady(cdp, '#mc-scan-dirs-btn');
    const rowAppeared = await waitFor(cdp, `Boolean(document.querySelector('[data-start-weight]')) && document.getElementById('mc-weight-rows')?.innerText.includes('browser-fixture.gguf')`, 12000);
    if (!rowAppeared) {
      const debug = await evaluate(cdp, `document.getElementById('mc-output')?.textContent`);
      throw new Error(`GGUF inventory row did not appear after UI scan: ${debug}`);
    }

    // Serve it through the UI. This is a real managed subprocess lifecycle even though the
    // subprocess is the test-owned OpenAI-compatible fixture.
    await evaluate(cdp, `(() => {
      document.getElementById('mc-ctx').value = '1024';
      document.getElementById('mc-gpu-layers').value = '0';
      document.getElementById('mc-start-timeout').value = '10';
      return true;
    })()`);
    await clickWhenReady(cdp, '[data-start-weight]');
    const running = await waitRuntime(agency, (r) => r.alias === 'browser-fixture' && ['running', 'failed'].includes(r.status), 15000);
    if (!running) {
      const debugOutput = await evaluate(cdp, `document.getElementById('mc-output')?.textContent`).catch(() => 'no output');
      const rows = agency.llamaRuntimes.list({});
      throw new Error(`runtime row never appeared server-side; ui=${String(debugOutput).slice(0, 500)}; rows=${JSON.stringify(rows.map((r) => ({ alias: r.alias, status: r.status, error: r.last_error })))}`);
    }
    if (running.status !== 'running') throw new Error(`runtime failed: ${running.last_error}`);
    const runtimeId = running.id;

    const runtimeShown = await waitFor(cdp, `document.getElementById('mc-runtime-rows')?.innerText.includes('running') && document.getElementById('mc-runtime-rows')?.innerText.includes('loopback only')`, 10000);
    if (!runtimeShown) throw new Error('running runtime not shown in the UI');

    // Smoke inference through the UI.
    await clickWhenReady(cdp, '[data-smoke]');
    const smoked = await waitFor(cdp, `(document.getElementById('mc-output')?.textContent || '').includes('runtime-bound-ok')`, 10000);
    if (!smoked) {
      const debug = await evaluate(cdp, `document.getElementById('mc-output')?.textContent`);
      throw new Error(`UI smoke chat did not prove inference: ${debug}`);
    }

    // Register the same loopback runtime as a remote-style endpoint through the UI. The key is
    // taken from the vault only inside the test harness, typed once, and the UI must clear it.
    const runtimeForEndpoint = agency.llamaRuntimes.get(runtimeId);
    const runtimeProfile = agency.router.getProfile(runtimeProfileId(runtimeId));
    const endpointSecret = agency.vault.get(runtimeProfile?.api_key_ref)?.secret;
    if (!endpointSecret) throw new Error('test harness could not resolve runtime key for endpoint proof');
    await evaluate(cdp, `(() => {
      document.getElementById('mc-endpoint-label').value = 'Browser Endpoint Proof';
      document.getElementById('mc-endpoint-url').value = ${JSON.stringify(runtimeForEndpoint.endpoint)};
      document.getElementById('mc-endpoint-driver').value = 'llamacpp';
      document.getElementById('mc-endpoint-model').value = 'browser-fixture';
      document.getElementById('mc-endpoint-key').value = ${JSON.stringify(endpointSecret)};
      return true;
    })()`);
    await clickWhenReady(cdp, '#mc-endpoint-register');
    const endpointShown = await waitFor(cdp, `document.getElementById('mc-endpoint-rows')?.innerText.includes('Browser Endpoint Proof') && document.getElementById('mc-endpoint-rows')?.innerText.includes('online')`, 12000);
    if (!endpointShown) {
      const debug = await evaluate(cdp, `document.getElementById('mc-output')?.textContent`);
      throw new Error(`endpoint registration/probe did not complete through the UI: ${debug}`);
    }
    const endpointRow = agency.store.get("SELECT * FROM model_endpoints WHERE label = 'Browser Endpoint Proof'");
    if (!endpointRow) throw new Error('endpoint row missing server-side after UI registration');
    const endpointProfile = agency.router.getProfile(`mcep_${endpointRow.id}`);
    if (!endpointProfile || endpointProfile.config.model !== 'browser-fixture') throw new Error('endpoint profile did not bind the hinted exact model');
    if (Object.hasOwn(endpointProfile.config || {}, 'apiKey')) throw new Error('plaintext endpoint api key appeared in profile config');
    const endpointKeyStillInDom = await evaluate(cdp, `document.getElementById('mc-endpoint-key')?.value || ''`);
    if (endpointKeyStillInDom) throw new Error('endpoint API key input was not cleared after registration');

    const selectorReady = await waitFor(cdp, `(() => { const s = document.querySelector('[data-endpoint-model-select]'); return s && [...s.options].some((o) => o.value === 'backup-never-used'); })()`, 8000);
    if (!selectorReady) throw new Error('exact endpoint model selector did not expose the probed model list');
    await evaluate(cdp, `(() => { const s = document.querySelector('[data-endpoint-model-select]'); s.value = 'backup-never-used'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    const switched = await waitFor(cdp, 'true', 500);
    for (let i = 0; i < 40; i++) {
      if (agency.router.getProfile(`mcep_${endpointRow.id}`)?.config?.model === 'backup-never-used') break;
      await sleep(150);
    }
    if (agency.router.getProfile(`mcep_${endpointRow.id}`)?.config?.model !== 'backup-never-used') throw new Error('exact endpoint model selection did not update the router profile');
    await evaluate(cdp, `(() => { const s = document.querySelector('[data-endpoint-model-select]'); s.value = 'browser-fixture'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    for (let i = 0; i < 40; i++) {
      if (agency.router.getProfile(`mcep_${endpointRow.id}`)?.config?.model === 'browser-fixture') break;
      await sleep(150);
    }
    if (agency.router.getProfile(`mcep_${endpointRow.id}`)?.config?.model !== 'browser-fixture') throw new Error('exact endpoint model selection did not restore the primary model');

    // Create an exact-bound agent through the UI.
    const backendReady = await waitFor(cdp, `(() => { const s = document.getElementById('mc-agent-backend'); return s && [...s.options].some((o) => o.value.startsWith('runtime:')); })()`, 8000);
    if (!backendReady) throw new Error('runtime backend did not populate the agent backend select');
    await evaluate(cdp, `(() => {
      document.getElementById('mc-agent-backend').value = 'runtime:${runtimeId}';
      document.getElementById('mc-agent-name').value = 'Browser Verify Agent';
      document.getElementById('mc-agent-role').value = 'browser-proof';
      document.getElementById('mc-agent-prompt').value = 'Return concise JSON protocol answers.';
      return true;
    })()`);
    await clickWhenReady(cdp, '#mc-agent-create');
    let binding = null;
    for (let i = 0; i < 50 && !binding; i++) {
      binding = agency.store.get('SELECT * FROM model_agent_bindings WHERE runtime_id = ?', runtimeId);
      if (!binding) await sleep(160);
    }
    if (!binding) throw new Error('exact agent binding missing server-side');
    const boundShown = await waitFor(cdp, `document.getElementById('mc-binding-rows')?.innerText.includes('Browser Verify Agent')`, 8000);
    if (!boundShown) throw new Error('exact-bound agent not shown in the UI');

    // Chat with the exact-bound agent through the UI.
    await evaluate(cdp, `(() => {
      document.getElementById('mc-chat-agent').value = ${JSON.stringify(binding.agent_id)};
      document.getElementById('mc-chat-privacy').value = 'private';
      document.getElementById('mc-chat-task').value = 'zxq-verify-${Date.now()} answer in the required JSON protocol';
      return true;
    })()`);
    await clickWhenReady(cdp, '#mc-chat-send');
    const chatted = await waitFor(cdp, `(document.getElementById('mc-output')?.textContent || '').includes('"final": "runtime-bound-ok"')`, 14000);
    if (!chatted) {
      const debug = await evaluate(cdp, `document.getElementById('mc-output')?.textContent`);
      throw new Error(`exact-bound agent chat did not return through the UI: ${debug}`);
    }

    // Stop through the UI and prove the router profile is disabled, not just the child process.
    await clickWhenReady(cdp, '[data-stop]');
    let stopped = null;
    for (let i = 0; i < 60 && !stopped; i++) {
      const row = agency.llamaRuntimes.get(runtimeId);
      if (row?.status === 'stopped') stopped = row;
      else await sleep(160);
    }
    if (!stopped) throw new Error('runtime did not stop cleanly');
    const profile = agency.router.getProfile(runtimeProfileId(runtimeId));
    if (!profile || profile.enabled !== false) throw new Error('runtime router profile was not disabled after stop');
    if (Object.hasOwn(profile.config || {}, 'apiKey')) throw new Error('plaintext runtime api key appeared in profile config');

    // Runtime log retrieval through the UI is bounded and real.
    await clickWhenReady(cdp, '[data-log]');
    const logShown = await waitFor(cdp, `(() => { const t = document.getElementById('mc-output')?.textContent || ''; return (t.includes('verify fake llama ready') || t.includes('(empty log)')) && !t.includes('"final": "runtime-bound-ok"'); })()`, 5000);
    if (!logShown) throw new Error('log retrieval UI path did not produce post-cycle log output');

    const tailscaleVisible = await evaluate(cdp, `document.getElementById('mc-tailscale')?.innerText.length > 0`);
    if (!tailscaleVisible) throw new Error('tailscale panel did not render honest status');
    const hfVisible = await evaluate(cdp, `document.body.innerText.includes('sha256') && document.body.innerText.includes('Hugging Face acquisition')`);
    if (!hfVisible) throw new Error('Hugging Face acquisition honesty text missing');

    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'modelcenter.%'").map((r) => r.kind));
    for (const need of ['modelcenter.runtime.start', 'modelcenter.runtime.stop']) {
      if (!kinds.has(need)) throw new Error(`ledger missing ${need} (has: ${[...kinds].join(', ')})`);
    }

    let screenshotPath = null;
    if (process.argv.includes('--screenshot')) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1400, deviceScaleFactor: 1, mobile: false });
      await sleep(350);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      screenshotPath = path.resolve('docs/screenshots/15b-model-center.png');
      fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
      fs.writeFileSync(screenshotPath, Buffer.from(shot.data, 'base64'));
    }

    const verified = [
      'authenticated workbench',
      'Model Command Center render with MLX/API-key honesty boundaries visible',
      'test-owned GGUF directory scanned through the UI and parsed as a servable GGUF row',
      'llama.cpp runtime started through the UI as a real managed subprocess with API-key file auth',
      'runtime health probe and smoke chat completed through the UI',
      'remote-style endpoint registered/probed through the UI with vault-only API-key persistence and exact-model selection proof',
      'exact backend-bound agent created through the UI and persisted server-side',
      'bound agent chat returned through the exact runtime profile (no fallback provider)',
      'runtime stopped through the UI and router profile disabled server-side',
      'plaintext runtime API key absent from returned/stored profile config',
      'Tailscale and Hugging Face panels rendered with honest online/trust boundaries',
      'model-center runtime lifecycle events present in the signed ledger',
    ];

    const live = { hf: null, llama: null };
    if (process.argv.includes('--live-hf')) {
      try {
        const results = await agency.modelCenter.searchHf({ query: 'tiny gguf', format: 'gguf', limit: 2 });
        live.hf = { ok: true, count: results.length, first: results[0]?.id || null };
        if (results[0]?.id) {
          const files = await agency.modelCenter.hfFiles({ repo: results[0].id });
          live.hf.files = files.count;
          live.hf.sha256Pinned = files.files.some((f) => f.sha256);
        }
        verified.push('LIVE-HF: public Hugging Face search/tree API probed read-only');
      } catch (e) {
        live.hf = { ok: false, error: e.message };
        verified.push('LIVE-HF: attempted but network/API unavailable in this run — default offline proof remains authoritative');
      }
    }

    if (process.argv.includes('--live-llama')) {
      const scan = await agency.weightInventory.scanOllama({ actor: 'verify-live-llama' });
      const embeddingArches = new Set(['nomic-bert', 'bert', 'roberta']);
      const candidates = agency.weightInventory.list({ format: 'gguf', present: true, limit: 200 })
        .filter((w) => w.bytes > 1024 * 1024 && w.arch?.architecture && !embeddingArches.has(String(w.arch.architecture).toLowerCase()))
        .sort((a, b) => a.bytes - b.bytes);
      if (!candidates.length) {
        live.llama = { ok: false, error: 'no parseable local GGUF blob found' };
      } else {
        liveLlama = new LlamaRuntimeManager({
          store: agency.store,
          ledger: agency.ledger,
          bus: agency.bus,
          home: path.join(tmpHome, 'live-runtime-home'),
          inventory: agency.weightInventory,
          router: agency.router,
          vault: agency.vault,
          tailscale: agency.tailscaleClient,
        });
        const pick = candidates[0];
        const rt = await liveLlama.start({ weightId: pick.id, alias: 'live-smoke-gguf', ctxSize: 1024, startupTimeoutMs: 120000, actor: 'verify-live-llama' });
        const smoke = await liveLlama.smoke(rt.id, { prompt: 'Reply with exactly: ready' });
        const detect = await liveLlama.detect({ force: true });
        await liveLlama.stop(rt.id, { actor: 'verify-live-llama' });
        live.llama = {
          ok: true,
          scanned: scan.onDisk,
          weight: pick.ollama_tag || pick.filename,
          bytes: pick.bytes,
          smokeText: smoke.text,
          devices: detect.devices,
          accelerationBoundary: detect.acceleration,
        };
        verified.push(`LIVE-LLAMA: real llama-server started the smallest parseable local GGUF (${pick.ollama_tag || pick.filename}), returned a real smoke completion, and stopped`);
      }
    }

    console.log(JSON.stringify({
      ok: true,
      verified,
      live,
      screenshot: screenshotPath,
      honesty: 'Default browser proof uses a test-owned OpenAI-compatible subprocess: it proves scan/start/auth/probe/smoke/exact-binding/stop orchestration, not llama.cpp model inference quality. The optional --live-llama row is required for real local model inference evidence. Hardware acceleration remains delegated to llama.cpp; backend device listing is not proof that a particular generation used the GPU.',
    }, null, 2));
  } finally {
    try { if (liveLlama) await liveLlama.shutdown({ timeoutMs: 3000 }); } catch { /* ignore */ }
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try {
      server.closeAllConnections?.();
      server.closeIdleConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    for (const d of [tmpHome, tmpProfile]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

main().catch((err) => {
  console.error(`verify-model-center: FAIL — ${err.message}`);
  process.exit(1);
});
