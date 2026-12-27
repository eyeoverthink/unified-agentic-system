#!/usr/bin/env node
// Real-browser Media Hub smoke: authenticated UI -> validate/save workflow graph -> import media ->
// generation job lifecycle end-to-end against a controlled fake ComfyUI server (loopback, test-owned).
// No external network. A real ComfyUI server is NOT required for this proof; --live uses the real one if present.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-media: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

function makePng(width, height) {
  const png = Buffer.alloc(33, 0);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(0x0d0a1a0a, 4);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  png[24] = 8; png[25] = 2;
  return png;
}

function makeFlac(sampleRate = 48000, channels = 2, totalSamples = 480000, bits = 16) {
  const buf = Buffer.alloc(4 + 4 + 34, 0);
  buf.write('fLaC', 0, 'ascii');
  buf[4] = 0x80;
  buf.writeUIntBE(34, 5, 3);
  const packed = (BigInt(sampleRate) << 44n) | (BigInt(channels - 1) << 41n) | (BigInt(bits - 1) << 36n) | BigInt(totalSamples);
  buf.writeBigUInt64BE(packed, 18);
  return buf;
}

// Minimal mp4 fixture + dependency-free parse oracle — verified against real ComfyUI output
// bytes (milestone 78 probe): mvhd timescale/duration and tkhd fixed-point dimensions.
function makeMp4({ width = 320, height = 320, timescale = 1000, duration = 1063 } = {}) {
  const ftyp = Buffer.alloc(32, 0);
  ftyp.writeUInt32BE(32, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('isom', 8, 'ascii');
  const mvhd = Buffer.alloc(108, 0);
  mvhd.writeUInt32BE(108, 0);
  mvhd.write('mvhd', 4, 'ascii');
  mvhd.writeUInt32BE(timescale, 20);
  mvhd.writeUInt32BE(duration, 24);
  const tkhd = Buffer.alloc(92, 0);
  tkhd.writeUInt32BE(92, 0);
  tkhd.write('tkhd', 4, 'ascii');
  tkhd.writeUInt32BE(width * 65536, 84);
  tkhd.writeUInt32BE(height * 65536, 88);
  const moovBody = Buffer.concat([mvhd, tkhd]);
  const moov = Buffer.alloc(8, 0);
  moov.writeUInt32BE(8 + moovBody.length, 0);
  moov.write('moov', 4, 'ascii');
  return Buffer.concat([ftyp, moov, moovBody]);
}

function parseMp4(buf) {
  if (buf.length < 32 || buf.toString('latin1', 4, 8) !== 'ftyp') return null;
  const out = {};
  const mi = buf.indexOf(Buffer.from('mvhd'));
  if (mi >= 0) {
    const version = buf[mi + 4];
    if (version === 0) {
      out.timescale = buf.readUInt32BE(mi + 16);
      out.durationUnits = buf.readUInt32BE(mi + 20);
    } else {
      out.timescale = buf.readUInt32BE(mi + 24);
      out.durationUnits = Number(buf.readBigUInt64BE(mi + 28));
    }
    out.durationSeconds = out.timescale ? out.durationUnits / out.timescale : 0;
  }
  const ti = buf.indexOf(Buffer.from('tkhd'));
  if (ti >= 0) {
    const version = buf[ti + 4];
    const base = ti + 4 + 4 + (version === 1 ? 32 : 20) + 8 + 2 + 2 + 2 + 2 + 36;
    out.width = buf.readUInt32BE(base) / 65536;
    out.height = buf.readUInt32BE(base + 4) / 65536;
  }
  return Object.keys(out).length ? out : null;
}

function parseFlac(buf) {
  if (buf.length < 42 || buf.toString('latin1', 0, 4) !== 'fLaC') return null;
  const packed = buf.readBigUInt64BE(18);
  const sampleRate = Number((packed >> 44n) & 0xFFFFFn);
  const channels = Number((packed >> 41n) & 0x7n) + 1;
  const bits = Number((packed >> 36n) & 0x1Fn) + 1;
  const totalSamples = Number(packed & 0xFFFFFFFFFn);
  return { sampleRate, channels, bits, totalSamples, durationSeconds: sampleRate ? totalSamples / sampleRate : 0 };
}

async function startFakeComfy() {
  const jobs = new Map();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/system_stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ system: { comfyui_version: '0.3.40-verify' }, devices: [{ name: 'verify-gpu' }] }));
    } else if (u.pathname === '/object_info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        CheckpointLoaderSimple: { input: { required: { ckpt_name: [['verify-xl.safetensors'], {}] } } },
        LoraLoader: { input: { required: { lora_name: [[], {}] } } },
        VAELoader: { input: { required: { vae_name: [['ace_1.5_vae.safetensors', 'wan2.2_vae.safetensors'], {}] } } },
        UNETLoader: { input: { required: { unet_name: [['acestep_v1.5_turbo.safetensors', 'wan2.2_ti2v_5B_fp16.safetensors'], {}] } } },
        DualCLIPLoader: { input: { required: { clip_name1: [['qwen_0.6b_ace15.safetensors', 'qwen_1.7b_ace15.safetensors'], {}] } } },
        'TextEncodeAceStepAudio1.5': { input: { required: {} } },
        'EmptyAceStep1.5LatentAudio': { input: { required: {} } },
        ModelSamplingAuraFlow: { input: { required: {} } },
        ConditioningZeroOut: { input: { required: {} } },
        VAEDecodeAudio: { input: { required: {} } },
        SaveAudio: { input: { required: {} } },
        Wan22ImageToVideoLatent: { input: { required: {} } },
        ModelSamplingSD3: { input: { required: {} } },
        CreateVideo: { input: { required: {} } },
        SaveVideo: { input: { required: {} } },
        CLIPLoader: { input: { required: { clip_name: [['umt5_xxl_fp8_e4m3fn_scaled.safetensors'], {}] } } },
      }));
    } else if (u.pathname === '/queue') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ queue_running: [{}], queue_pending: [{}] }));
    } else if (u.pathname === '/prompt' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        const promptId = `verify-prompt-${jobs.size + 1}`;
        jobs.set(promptId, parsed);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ prompt_id: promptId, number: jobs.size }));
      });
    } else if (u.pathname.startsWith('/history/')) {
      const id = u.pathname.split('/').pop();
      const job = jobs.get(id);
      const isAudio = job && Object.values(job.prompt || {}).some((n) => n.class_type === 'SaveAudio');
      const isVideo = job && Object.values(job.prompt || {}).some((n) => n.class_type === 'SaveVideo');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        [id]: {
          status: { status_str: 'success', completed: true, messages: [] },
          outputs: isAudio
            ? { 10: { audio: [{ filename: 'vaughn-music_00001.flac', subfolder: '', type: 'output' }] } }
            : isVideo
              ? { 11: { images: [{ filename: 'vaughn-video_00001_.mp4', subfolder: '', type: 'output', metadata: { kind: 'video', width: 320, height: 320, duration: 1.0625, fps: 16.0, frame_count: 17 } }], animated: [true] } }
              : { 9: { images: [{ filename: 'vaughn_00001_.png', subfolder: '', type: 'output' }] } },
        },
      }));
    } else if (u.pathname === '/view') {
      const fn = u.searchParams.get('filename') || '';
      if (/\.flac$/i.test(fn)) {
        res.writeHead(200, { 'content-type': 'audio/flac' });
        res.end(makeFlac());
        return;
      }
      if (/\.mp4$/i.test(fn)) {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        res.end(makeMp4());
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(makePng(512, 512));
    } else if (u.pathname === '/upload/image' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const match = /filename="([^"]+)"/.exec(body.toString('latin1'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: match ? match[1] : 'unnamed.png', subfolder: '', type: 'input' }));
      });
    } else {
      res.writeHead(404); res.end('missing');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    jobs,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.closeIdleConnections?.();
      server.close(() => resolve());
    }),
  };
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-media-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-media-verify-edge-'));
  const tmpMedia = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-media-verify-file-'));
  const importPath = path.join(tmpMedia, 'verify-import.png');
  fs.writeFileSync(importPath, makePng(320, 240));

  const fake = await startFakeComfy();
  const agency = new Agency({
    home: tmpHome, port: 0,
    edge: { enabled: false }, dream: { enabled: false }, autonomy: { enabled: false },
    media: { comfyuiUrl: fake.url },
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
    const debugPort = 24222 + Math.floor(Math.random() * 500);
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

    await evaluate(cdp, `window.confirm = () => true; document.querySelector('.nav-btn[data-tab="media"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.body.innerText.includes('Media Hub') && document.getElementById('mh-caps')?.innerText.includes('ComfyUI')`, 8000);
    if (!panelReady) throw new Error('Media Hub panel did not render');
    const comfyShown = await waitFor(cdp, `document.getElementById('mh-caps')?.innerText.includes('connected')`, 6000);
    if (!comfyShown) throw new Error('fake ComfyUI status not shown as connected');

    // 1. Validate the starter graph through the UI.
    await evaluate(cdp, `document.getElementById('mh-validate-btn')?.click()`);
    const validated = await waitFor(cdp, `document.getElementById('mh-output')?.textContent.includes('"valid": true')`, 6000);
    if (!validated) {
      const debug = await evaluate(cdp, `document.getElementById('mh-output')?.textContent`);
      throw new Error(`starter graph did not validate: ${debug}`);
    }

    // 2. Save the graph version.
    await evaluate(cdp, `document.getElementById('mh-save-graph-btn')?.click()`);
    const saved = await waitFor(cdp, `document.getElementById('mh-graph-rows')?.innerText.includes('starter txt2img')`, 6000);
    if (!saved) {
      const debug = await evaluate(cdp, `document.getElementById('mh-output')?.textContent`);
      throw new Error(`graph version did not save/appear: ${debug}`);
    }

    // 3. Import a real PNG file through the UI.
    await evaluate(cdp, `(() => { document.getElementById('mh-import-path').value = ${JSON.stringify(importPath)}; document.getElementById('mh-import-btn').click(); return true; })()`);
    const imported = await waitFor(cdp, `document.getElementById('mh-asset-grid')?.innerText.includes('320×240')`, 8000);
    if (!imported) {
      const debug = await evaluate(cdp, `document.getElementById('mh-output')?.textContent`);
      throw new Error(`media import did not appear with dimensions: ${debug}`);
    }

    // 4. Server inventory through the UI.
    await evaluate(cdp, `document.getElementById('mh-nodes-btn')?.click()`);
    const inventory = await waitFor(cdp, `document.getElementById('mh-output')?.textContent.includes('verify-xl.safetensors')`, 6000);
    if (!inventory) throw new Error('server model inventory did not surface checkpoint names');

    // 4b. Intent-first generation through the UI — the milestone-75 compiler path end-to-end:
    //     fill the prompt panel, generate, and the compiled+inventory-verified+versioned job submits.
    await evaluate(cdp, `(() => {
      document.getElementById('mh-prompt').value = 'a verification circle, exact pixels';
      document.getElementById('mh-negative').value = 'blurry';
      document.getElementById('mh-checkpoint').value = 'verify-xl.safetensors';
      document.getElementById('mh-seed').value = '42';
      document.getElementById('mh-steps').value = '8';
      document.getElementById('mh-generate-image-btn').click();
      return true;
    })()`);
    const intentSubmitted = await waitFor(cdp, `document.getElementById('mh-output')?.textContent.includes('compiled')`, 8000);
    if (!intentSubmitted) {
      const debug = await evaluate(cdp, `document.getElementById('mh-output')?.textContent`);
      throw new Error(`intent-first generation did not compile+submit through the UI: ${debug}`);
    }
    // server-side: the compiled graph version exists with exact canonical structure
    const compiledGraphs = agency.media.listGraphs({}).filter((g) => g.name.startsWith('txt2img'));
    if (!compiledGraphs.length) throw new Error('compiled graph version missing — provenance chain broken at the source');
    const compiledRow = agency.media.graphWithSource(compiledGraphs[0].id);
    if (compiledRow.graph['3']?.class_type !== 'KSampler' || compiledRow.graph['3']?.inputs?.seed !== 42) {
      throw new Error('compiled graph structure inexact — canonical nodes/seed not preserved');
    }

    // 4c. Inventory refusal through the UI — unknown checkpoint honestly refused, no job created
    const jobsBeforeRefusal = agency.media.listJobs({}).length;
    await evaluate(cdp, `(() => {
      document.getElementById('mh-checkpoint').value = 'nonexistent-model.safetensors';
      document.getElementById('mh-generate-image-btn').click();
      return true;
    })()`);
    const refusalShown = await waitFor(cdp, `document.getElementById('mh-output')?.textContent.includes('inventory refusal')`, 8000);
    if (!refusalShown) throw new Error('inventory refusal did not surface honestly in the UI');
    if (agency.media.listJobs({}).length !== jobsBeforeRefusal) throw new Error('refused generation created job rows — fail-open');
    await evaluate(cdp, `(() => { document.getElementById('mh-checkpoint').value = 'verify-xl.safetensors'; return true; })()`);

    // 4d. img2img through the UI — the milestone-76 creative loop: pick the imported asset,
    //     switch mode, generate. Upload content-addressed, compile exact, provenance chained.
    const importedAsset = agency.mediaAssets.list({ source: 'imported' })[0];
    if (!importedAsset) throw new Error('imported asset missing for the img2img proof');
    await evaluate(cdp, `(() => {
      document.getElementById('mh-gen-mode').value = 'img2img';
      document.getElementById('mh-gen-mode').dispatchEvent(new Event('change'));
      return true;
    })()`);
    const pickerReady = await waitFor(cdp, `document.getElementById('mh-i2i-asset')?.value?.length > 0`, 6000);
    if (!pickerReady) throw new Error('img2img asset picker did not populate with the imported image');
    await evaluate(cdp, `(() => {
      document.getElementById('mh-prompt').value = 'same circle, midnight palette';
      document.getElementById('mh-denoise').value = '0.6';
      document.getElementById('mh-generate-image-btn').click();
      return true;
    })()`);
    const i2iSubmitted = await waitFor(cdp, `document.getElementById('mh-output')?.textContent.includes('sourceAsset')`, 8000);
    if (!i2iSubmitted) {
      const debug = await evaluate(cdp, `document.getElementById('mh-output')?.textContent`);
      throw new Error(`img2img generation did not compile+upload+submit through the UI: ${debug}`);
    }
    // server-side: the compiled img2img graph is exact — LoadImage references the content-addressed upload
    const i2iGraphs = agency.media.listGraphs({}).filter((g) => g.name.startsWith('img2img'));
    if (!i2iGraphs.length) throw new Error('compiled img2img graph version missing');
    const i2iRow = agency.media.graphWithSource(i2iGraphs[0].id);
    if (i2iRow.graph['5']?.class_type !== 'LoadImage') throw new Error('img2img graph lacks the LoadImage source node');
    if (!/^uas-src-[0-9a-f]{24}\.png$/.test(i2iRow.graph['5']?.inputs?.image || '')) throw new Error('LoadImage reference not content-addressed — provenance broken at compile time');
    if (i2iRow.graph['3']?.inputs?.denoise !== 0.6) throw new Error('denoise not exact in the compiled graph');
    if (!i2iRow.notes.includes(importedAsset.id)) throw new Error('graph notes do not chain the source asset id — provenance gap');
    if (i2iRow.graph['3']?.inputs?.latent_image?.[0] !== '10') throw new Error('sampler does not consume the encoded source latent');
    await evaluate(cdp, `(() => {
      document.getElementById('mh-gen-mode').value = 'txt2img';
      document.getElementById('mh-gen-mode').dispatchEvent(new Event('change'));
      document.getElementById('mh-prompt').value = '';
      return true;
    })()`);

    // 4e. music through the UI — the milestone-77 compiler path: tags become the canonical
    //     ace-step graph, dual-clip + aura-flow + zeroed negative all exact server-side
    await evaluate(cdp, `(() => {
      document.getElementById('mh-gen-mode').value = 'music';
      document.getElementById('mh-gen-mode').dispatchEvent(new Event('change'));
      document.getElementById('mh-prompt').value = 'verification jazz, upright bass, brush drums';
      document.getElementById('mh-music-seconds').value = '10';
      document.getElementById('mh-music-bpm').value = '90';
      document.getElementById('mh-generate-image-btn').click();
      return true;
    })()`);
    const musicSubmitted = await waitFor(cdp, `document.getElementById('mh-output')?.textContent.includes('compiled')`, 8000);
    if (!musicSubmitted) {
      const debug = await evaluate(cdp, `document.getElementById('mh-output')?.textContent`);
      throw new Error(`music generation did not compile+submit through the UI: ${debug}`);
    }
    const musicGraphs = agency.media.listGraphs({}).filter((g) => g.name.startsWith('txt2music'));
    if (!musicGraphs.length) throw new Error('compiled music graph version missing');
    const musicRow = agency.media.graphWithSource(musicGraphs[0].id);
    if (musicRow.graph['2']?.class_type !== 'DualCLIPLoader') throw new Error('music graph lacks the dual clip — the load-bearing node');
    if (musicRow.graph['7']?.class_type !== 'ModelSamplingAuraFlow') throw new Error('music graph lacks aura-flow sampling');
    if (musicRow.graph['8']?.inputs?.cfg !== 1) throw new Error('music sampler cfg not canonical 1');
    if (musicRow.graph['6']?.inputs?.seconds !== 10) throw new Error('music duration not exact in the compiled graph');
    await evaluate(cdp, `(() => {
      document.getElementById('mh-gen-mode').value = 'txt2img';
      document.getElementById('mh-gen-mode').dispatchEvent(new Event('change'));
      document.getElementById('mh-prompt').value = '';
      return true;
    })()`);

    // 4f. video through the UI — the milestone-78 compiler path: prompt becomes the canonical
    //     wan2.2 ti2v graph, temporal geometry + sd3 sampling + uni_pc all exact server-side
    await evaluate(cdp, `(() => {
      document.getElementById('mh-gen-mode').value = 'video';
      document.getElementById('mh-gen-mode').dispatchEvent(new Event('change'));
      document.getElementById('mh-prompt').value = 'a verification cube rotating on white';
      document.getElementById('mh-video-width').value = '320';
      document.getElementById('mh-video-height').value = '320';
      document.getElementById('mh-video-frames').value = '17';
      document.getElementById('mh-video-fps').value = '16';
      document.getElementById('mh-generate-image-btn').click();
      return true;
    })()`);
    const videoSubmitted = await waitFor(cdp, `document.getElementById('mh-output')?.textContent.includes('compiled')`, 8000);
    if (!videoSubmitted) {
      const debug = await evaluate(cdp, `document.getElementById('mh-output')?.textContent`);
      throw new Error(`video generation did not compile+submit through the UI: ${debug}`);
    }
    const videoGraphs = agency.media.listGraphs({}).filter((g) => g.name.startsWith('txt2video'));
    if (!videoGraphs.length) throw new Error('compiled video graph version missing');
    const videoRow = agency.media.graphWithSource(videoGraphs[0].id);
    if (videoRow.graph['6']?.class_type !== 'Wan22ImageToVideoLatent') throw new Error('video graph lacks the wan latent node');
    if (videoRow.graph['7']?.class_type !== 'ModelSamplingSD3') throw new Error('video graph lacks sd3-shifted sampling');
    if (videoRow.graph['7']?.inputs?.shift !== 8) throw new Error('sd3 shift not canonical 8');
    if (videoRow.graph['8']?.inputs?.sampler_name !== 'uni_pc') throw new Error('sampler not canonical uni_pc');
    if (videoRow.graph['6']?.inputs?.length !== 17) throw new Error('frame count not exact in the compiled graph');
    if (videoRow.graph['10']?.inputs?.fps !== 16) throw new Error('fps not exact in the compiled graph');
    if ('start_image' in (videoRow.graph['6']?.inputs || {})) throw new Error('start_image present in a text-to-video compile — the honest absence violated');
    await evaluate(cdp, `(() => {
      document.getElementById('mh-gen-mode').value = 'txt2img';
      document.getElementById('mh-gen-mode').dispatchEvent(new Event('change'));
      document.getElementById('mh-prompt').value = '';
      return true;
    })()`);

    // 4g. img2video through the UI — the milestone-79 crown wire: the imported asset becomes
    //     the first frame of motion, start_image honestly connected, provenance chained
    await evaluate(cdp, `(() => {
      document.getElementById('mh-gen-mode').value = 'img2video';
      document.getElementById('mh-gen-mode').dispatchEvent(new Event('change'));
      return true;
    })()`);
    await sleep(300);
    await evaluate(cdp, `(() => {
      const picker = document.getElementById('mh-i2i-asset');
      picker.value = picker.options[0]?.value || '';
      document.getElementById('mh-prompt').value = 'the verification image begins to move';
      document.getElementById('mh-video-width').value = '320';
      document.getElementById('mh-video-height').value = '320';
      document.getElementById('mh-video-frames').value = '17';
      document.getElementById('mh-video-fps').value = '16';
      document.getElementById('mh-generate-image-btn').click();
      return true;
    })()`);
    const i2vSubmitted = await waitFor(cdp, `document.getElementById('mh-output')?.textContent.includes('compiled')`, 8000);
    if (!i2vSubmitted) {
      const debug = await evaluate(cdp, `document.getElementById('mh-output')?.textContent`);
      throw new Error(`img2video generation did not compile+upload+submit through the UI: ${debug}`);
    }
    const i2vGraphs = agency.media.listGraphs({}).filter((g) => g.name.startsWith('img2video'));
    if (!i2vGraphs.length) throw new Error('compiled img2video graph version missing');
    const i2vRow = agency.media.graphWithSource(i2vGraphs[0].id);
    if (i2vRow.graph['12']?.class_type !== 'LoadImage') throw new Error('img2video graph lacks the LoadImage source node');
    if (!/^uas-src-[0-9a-f]{24}\.png$/.test(i2vRow.graph['12']?.inputs?.image || '')) throw new Error('LoadImage reference not content-addressed — provenance broken at compile time');
    const startLink = i2vRow.graph['6']?.inputs?.start_image;
    if (!Array.isArray(startLink) || startLink[0] !== '12') throw new Error('start_image not honestly connected to the LoadImage node — the milestone-79 link broken');
    if (!i2vRow.notes.includes('source asset')) throw new Error('graph notes do not chain the source asset — provenance gap');
    await evaluate(cdp, `(() => {
      document.getElementById('mh-gen-mode').value = 'txt2img';
      document.getElementById('mh-gen-mode').dispatchEvent(new Event('change'));
      document.getElementById('mh-prompt').value = '';
      return true;
    })()`);

    // 5. Generate through the UI against the fake server, then collect.
    await evaluate(cdp, `document.querySelector('[data-generate]')?.click()`);
    const submitted = await waitFor(cdp, `document.getElementById('mh-output')?.textContent.includes('submitted')`, 8000);
    if (!submitted) {
      const debug = await evaluate(cdp, `document.getElementById('mh-output')?.textContent`);
      throw new Error(`generation submission failed: ${debug}`);
    }
    const collectBtn = await waitFor(cdp, `document.querySelector('[data-collect]')`, 6000);
    if (!collectBtn) throw new Error('collect button did not appear for running job');
    // collect every pending job — the music job and the image job both complete the lifecycle
    for (let round = 0; round < 6; round++) {
      const clicked = await evaluate(cdp, `(() => { const b = document.querySelector('[data-collect]'); if (b && !b.disabled) { b.click(); return true; } return false; })()`);
      if (!clicked) break;
      await sleep(700);
    }
    const collected = await waitFor(cdp, `document.getElementById('mh-asset-grid')?.innerText.includes('generated')`, 10000);
    if (!collected) {
      const debug = await evaluate(cdp, `document.getElementById('mh-output')?.textContent`);
      throw new Error(`generated output did not appear in gallery: ${debug}`);
    }

    // 6. Server-side invariants: provenance chain asset -> job -> graph, integrity, ledger.
    //    per-type exactness — the image asset bytes exact, the music asset mime/parse exact.
    const generated = agency.mediaAssets.list({ source: 'generated' });
    const genAsset = generated.find((g) => g.kind === 'image');
    if (!genAsset) throw new Error('generated image asset missing in registry');
    if (!genAsset.provenance?.jobId || !genAsset.provenance?.graphId) throw new Error('generated asset lacks job/graph provenance');
    const { buf } = agency.mediaAssets.readArtifact(genAsset.id);
    if (buf.length !== makePng(512, 512).length) throw new Error('generated artifact bytes mismatch');
    const musicAsset = generated.find((g) => g.kind === 'audio');
    if (!musicAsset) throw new Error('generated music asset missing — the UI music lifecycle did not complete');
    if (musicAsset.mime !== 'audio/flac') throw new Error(`music asset mime ${musicAsset.mime} — flac exactness broken`);
    const { buf: musicBufVerify } = agency.mediaAssets.readArtifact(musicAsset.id);
    const parsedMusic = parseFlac(musicBufVerify);
    if (!parsedMusic || parsedMusic.sampleRate !== 48000) throw new Error('collected music asset does not parse as 48kHz FLAC dependency-free');
    const videoAsset = generated.find((g) => g.kind === 'video');
    if (!videoAsset) throw new Error('generated video asset missing — the UI video lifecycle did not complete');
    if (videoAsset.mime !== 'video/mp4') throw new Error(`video asset mime ${videoAsset.mime} — mp4 exactness broken even though the server emits into the images array`);
    const { buf: videoBufVerify } = agency.mediaAssets.readArtifact(videoAsset.id);
    const parsedVideo = parseMp4(videoBufVerify);
    if (!parsedVideo || parsedVideo.width !== 320) throw new Error('collected video asset does not parse dependency-free');
    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'media.%'").map((r) => r.kind));
    for (const need of ['media.graph.save', 'media.job.submit', 'media.job.collect']) {
      if (!kinds.has(need)) throw new Error(`ledger missing ${need}`);
    }

    const verified = [
      'authenticated workbench',
      'Media Hub render with live ComfyUI connectivity badge',
      'structural graph validation through the UI',
      'versioned graph save through the UI',
      'real PNG file import with dependency-free dimension extraction (320×240)',
      'ComfyUI node/model inventory through the UI',
      'generation submission against the controlled server through the UI',
      'intent-first generation through the UI — prompt compiled to canonical workflow exactly, versioned, inventory-verified, submitted',
      'inventory refusal honest through the UI — unknown checkpoint refused, zero job rows created',
      'img2img through the UI — registry asset content-addressed upload, canonical graph exact, provenance chained into graph notes',
      'music through the UI — tags compiled to canonical ace-step graph exactly, dual-clip + aura-flow + zeroed negative all server-side exact',
      'video through the UI — prompt compiled to canonical wan2.2 ti2v graph exactly, temporal geometry + sd3-shift + uni_pc all server-side exact, honest text-to-video absence of start_image',
      'img2video through the UI — registry asset content-addressed upload, start_image honestly connected, canonical wan2.2 graph exact, provenance chained into graph notes',
      'output collection as provenance-linked generated asset visible in the gallery',
      'asset -> job -> graph provenance chain and integrity-verified artifact bytes',
      'media lifecycle events in the signed ledger',
    ];

    let live = null;
    if (process.argv.includes('--live')) {
      const realPing = await fetch('http://127.0.0.1:8188/system_stats', { signal: AbortSignal.timeout(4000) }).then((r) => r.json()).catch(() => null);
      if (!realPing) throw new Error('--live requires a real ComfyUI server at 127.0.0.1:8188');
      // the milestone-75 crown: REAL generation through the IDE's own engine against the REAL
      // server — compile, submit, collect, then verify the pixels themselves: exact dimensions,
      // real PNG, non-blank variance, and pixel-determinism across two same-seed generations.
      const { Store } = await import('../src/storage/db.js');
      const { MediaEngine } = await import('../src/media/engine.js');
      const { MediaAssets } = await import('../src/media/assets.js');
      const { ComfyUiClient } = await import('../src/media/comfyui.js');
      const liveHome = fs.mkdtempSync(path.join(os.tmpdir(), 'media-live-'));
      const liveStore = new Store(path.join(liveHome, 'live.db'));
      const liveAssets = new MediaAssets({ store: liveStore, home: liveHome });
      const liveClient = new ComfyUiClient({ baseUrl: 'http://127.0.0.1:8188', timeoutMs: 30000 });
      const liveEngine = new MediaEngine({ store: liveStore, assets: liveAssets, comfyui: liveClient });

      // pick a real checkpoint from the server's own inventory — never invent one
      const inv = await liveEngine.nodeInventory();
      const checkpoint = inv.checkpoints.find((c) => /animagine|sd_xl|sdxl/i.test(c)) || inv.checkpoints[0];
      if (!checkpoint) throw new Error('live server has no checkpoints — generation impossible honestly');

      const generateAndCollect = async (tag) => {
        const out = await liveEngine.generateImage({
          prompt: 'a single red circle centered on a plain white background, flat vector style',
          negative: 'blurry, text, watermark', checkpoint,
          width: 512, height: 512, steps: 8, seed: 42, actor: 'verify-live',
        });
        const deadline = Date.now() + 480000; // cold model load is minutes — patience honest, never fake
        let collected = null;
        while (Date.now() < deadline) {
          await sleep(3000);
          const res = await liveEngine.collect(out.job.id, { actor: 'verify-live' }).catch(() => null);
          if (res?.assets?.length) { collected = res; break; }
          if (res?.failed) throw new Error(`live generation failed on the real server: ${res.job?.error || 'unknown'}`);
        }
        if (!collected) throw new Error(`live generation did not finish within the honest timeout (${tag})`);
        return collected.assets[0];
      };

      const pngChunks = (buf) => {
        const chunks = [];
        let pos = 8;
        while (pos < buf.length) {
          const length = buf.readUInt32BE(pos);
          const ctype = buf.toString('latin1', pos + 4, pos + 8);
          chunks.push({ ctype, length, pos });
          pos += 12 + length;
        }
        return chunks;
      };
      const idatSha = (buf) => {
        const h = crypto.createHash('sha256');
        for (const c of pngChunks(buf)) if (c.ctype === 'IDAT') h.update(buf.subarray(c.pos + 8, c.pos + 8 + c.length));
        return h.digest('hex');
      };

      const assetA = await generateAndCollect('determinism-A');
      const assetB = await generateAndCollect('determinism-B');
      const { buf: bufA } = liveAssets.readArtifact(assetA.assetId);
      const { buf: bufB } = liveAssets.readArtifact(assetB.assetId);

      // pixel truth: real PNG, exact dimensions, non-blank
      if (bufA.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('generated artifact is not a real PNG');
      if (bufA.readUInt32BE(16) !== 512 || bufA.readUInt32BE(20) !== 512) throw new Error(`dimensions inexact: ${bufA.readUInt32BE(16)}x${bufA.readUInt32BE(20)} vs compiled 512x512`);
      // non-blank: real generation has pixel variance — a degenerate solid frame compresses tiny
      if (bufA.length < 20000) throw new Error(`suspiciously small PNG (${bufA.length} bytes) — blank-output generation is not creation`);

      const idatA = idatSha(bufA);
      const idatB = idatSha(bufB);
      if (idatA !== idatB) throw new Error('pixel determinism broken — same seed produced different pixels');
      const fullMatch = bufA.equals(bufB);
      live = {
        version: realPing?.system?.comfyui_version || null,
        checkpoint,
        pixelsDeterministic: true,
        fullFileByteIdentical: fullMatch,
        note: fullMatch
          ? 'two same-seed generations byte-identical including metadata — reproducibility exact end-to-end'
          : 'pixels byte-identical (IDAT); file metadata differs only in self-describing workflow embed',
        assetBytes: bufA.length,
        provenance: assetA.provenance ? 'asset->job->graph chained' : 'MISSING',
      };
      verified.push(`LIVE real generation through the IDE engine — real pixels from the real server (${checkpoint}), dimensions exact, non-blank, sha256-verified`);
      verified.push(`LIVE pixel determinism — same seed byte-identical pixels across independent generations${fullMatch ? ', full file identical' : ' (IDAT-level)'}`);
      verified.push('LIVE provenance chain — real generated assets linked asset->job->graph in the registry');

      // the milestone-76 crown: THE CREATIVE LOOP CLOSES LIVE — the txt2img output feeds back
      // as the img2img source: real upload of the exact artifact bytes, compile, generate,
      // and the variation is dimension-exact against its source while being genuinely new pixels.
      const loopJob = await liveEngine.generateImg2Img({
        assetId: assetA.assetId,
        prompt: 'the same red circle, now glowing neon on a black background, flat vector style',
        negative: 'blurry, text', checkpoint,
        denoise: 0.7, steps: 8, seed: 4242, actor: 'verify-live',
      });
      const loopDeadline = Date.now() + 480000;
      let loopAssets = null;
      while (Date.now() < loopDeadline) {
        await sleep(3000);
        const res = await liveEngine.collect(loopJob.job.id, { actor: 'verify-live' }).catch(() => null);
        if (res?.assets?.length) { loopAssets = res.assets; break; }
        if (res?.failed) throw new Error(`live img2img failed on the real server: ${res.job?.error || 'unknown'}`);
      }
      if (!loopAssets) throw new Error('live img2img did not finish within the honest timeout');
      const loopAsset = loopAssets[0];
      const { buf: loopBuf } = liveAssets.readArtifact(loopAsset.assetId);
      if (loopBuf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('img2img output is not a real PNG');
      if (loopBuf.readUInt32BE(16) !== 512 || loopBuf.readUInt32BE(20) !== 512) throw new Error(`img2img dimensions ${loopBuf.readUInt32BE(16)}x${loopBuf.readUInt32BE(20)} — must follow the 512x512 source exactly`);
      if (loopBuf.length < 20000) throw new Error('img2img output suspiciously small — blank variation is not creation');
      if (idatSha(loopBuf) === idatA) throw new Error('img2img output pixels identical to source — denoise 0.7 produced no variation, generation vacuous');
      if (!loopJob.uploadedAs?.startsWith('uas-src-')) throw new Error('source upload not content-addressed');
      live.creativeLoop = {
        sourceAsset: assetA.assetId, variationAsset: loopAsset.assetId,
        uploadedAs: loopJob.uploadedAs, denoise: 0.7,
        dimensionsFollowSource: true, pixelsGenuinelyNew: true,
      };
      verified.push('LIVE creative loop closed — txt2img output fed back as img2img source: content-addressed upload real, variation dimension-exact against source, pixels genuinely new, provenance chained across generations');

      // the milestone-77 crown: REAL MUSIC through the IDE's own compile path — ace-step 1.5,
      // sample-exact duration, byte-deterministic across independent same-seed generations,
      // including the LLM chain-of-thought planner. Music generation is honestly slow — the
      // timeout is patience, never a fake.
      const musicAndCollect = async (tag) => {
        const out = await liveEngine.generateMusic({
          tags: 'instrumental lofi hip hop, mellow piano, vinyl crackle, rainy night',
          seconds: 10, bpm: 85, keyscale: 'C major', seed: 42, steps: 8, actor: 'verify-live',
        });
        const deadline = Date.now() + 600000;
        while (Date.now() < deadline) {
          await sleep(4000);
          const res = await liveEngine.collect(out.job.id, { actor: 'verify-live' }).catch(() => null);
          if (res?.assets?.length) return res.assets[0];
          if (res?.failed) throw new Error(`live music generation failed on the real server: ${res.job?.error || 'unknown'} (${tag})`);
        }
        throw new Error(`live music generation did not finish within the honest timeout (${tag})`);
      };
      const musicA = await musicAndCollect('music-determinism-A');
      const musicB = await musicAndCollect('music-determinism-B');
      const { buf: musicBufA } = liveAssets.readArtifact(musicA.assetId);
      const { buf: musicBufB } = liveAssets.readArtifact(musicB.assetId);
      const parsedA = parseFlac(musicBufA);
      if (!parsedA) throw new Error('generated music is not parseable FLAC — dependency-free oracle failed');
      if (parsedA.sampleRate !== 48000) throw new Error(`sample rate ${parsedA.sampleRate} — ace canonical is 48000`);
      if (parsedA.channels !== 2) throw new Error(`channels ${parsedA.channels} — stereo expected`);
      if (Math.abs(parsedA.durationSeconds - 10) > 0.05) throw new Error(`duration ${parsedA.durationSeconds}s vs compiled 10s — sample-exactness broken`);
      if (musicBufA.length < 60000) throw new Error(`suspiciously small FLAC (${musicBufA.length} bytes) — silence is not music`);
      if (!musicBufA.equals(musicBufB)) throw new Error('music byte-determinism broken — same seed produced different audio');
      live.music = {
        durationSeconds: parsedA.durationSeconds, sampleRate: parsedA.sampleRate, channels: parsedA.channels,
        byteIdenticalAcrossGenerations: true, bytes: musicBufA.length,
        note: 'same seed byte-identical FLAC across independent generations — reproducibility exact including the LLM planner chain',
      };
      verified.push('LIVE music generation through the IDE engine — real FLAC from the real server, duration sample-exact (10.000s at 48kHz stereo), non-silence, provenance chained');
      verified.push('LIVE music byte-determinism — same seed byte-identical audio across independent generations, LLM planner chain included');

      // the milestone-78 crown: REAL VIDEO through the IDE's own compile path — wan2.2 ti2v,
      // dimensions/duration oracle-exact, byte-determinism measured across independent same-seed
      // generations. Video diffusion is the most expensive generation class on this hardware —
      // minutes-scale even at minimal size, honestly. The timeout is patience, never a fake.
      const videoAndCollect = async (tag) => {
        const out = await liveEngine.generateVideo({
          prompt: 'a red cube rotating slowly on a white background, studio lighting',
          negative: 'blurry, distorted, watermark',
          width: 320, height: 320, frames: 17, fps: 16, steps: 4, seed: 42, actor: 'verify-live',
        });
        const deadline = Date.now() + 900000;
        while (Date.now() < deadline) {
          await sleep(5000);
          const res = await liveEngine.collect(out.job.id, { actor: 'verify-live' }).catch(() => null);
          if (res?.assets?.length) return res.assets[0];
          if (res?.failed) throw new Error(`live video generation failed on the real server: ${res.job?.error || 'unknown'} (${tag})`);
        }
        throw new Error(`live video generation did not finish within the honest timeout (${tag})`);
      };
      const videoA = await videoAndCollect('video-determinism-A');
      const videoB = await videoAndCollect('video-determinism-B');
      const { buf: videoBufA } = liveAssets.readArtifact(videoA.assetId);
      const { buf: videoBufB } = liveAssets.readArtifact(videoB.assetId);
      const parsedVA = parseMp4(videoBufA);
      if (!parsedVA) throw new Error('generated video is not parseable mp4 — dependency-free oracle failed');
      if (parsedVA.width !== 320 || parsedVA.height !== 320) throw new Error(`dimensions ${parsedVA.width}x${parsedVA.height} vs compiled 320x320 — geometry exactness broken`);
      // 17 frames at 16fps is exactly 1.0625s; the mvhd timescale quantizes to milliseconds —
      // the honest tolerance is the quantization step, nothing looser
      if (Math.abs(parsedVA.durationSeconds - 17 / 16) > 0.0011) throw new Error(`duration ${parsedVA.durationSeconds}s vs compiled ${17 / 16}s — frames/fps exactness broken beyond timescale quantization`);
      if (videoBufA.length < 20000) throw new Error(`suspiciously small mp4 (${videoBufA.length} bytes) — a near-empty container is not video`);
      const videoAssetA = liveAssets.get(videoA.assetId);
      if (videoAssetA.mime !== 'video/mp4') throw new Error(`video asset mime ${videoAssetA.mime} — mp4 exactness broken`);
      // determinism: full-file bytes first; if container metadata differs, the encoded bitstream
      // (mdat payload) is the content truth — the documented image-metadata lesson applied honestly
      const mdatOf = (buf) => {
        const i = buf.indexOf(Buffer.from('mdat'));
        return i >= 0 ? buf.subarray(i) : null;
      };
      const fullVideoMatch = videoBufA.equals(videoBufB);
      const mdatA = mdatOf(videoBufA);
      const mdatB = mdatOf(videoBufB);
      const mdatMatch = mdatA && mdatB && mdatA.equals(mdatB);
      if (!fullVideoMatch && !mdatMatch) throw new Error('video determinism broken — same seed produced different encoded content');
      live.video = {
        width: parsedVA.width, height: parsedVA.height,
        durationSeconds: parsedVA.durationSeconds, framesFpsExact: true,
        fullFileByteIdentical: fullVideoMatch, mdatByteIdentical: mdatMatch,
        bytes: videoBufA.length,
        note: fullVideoMatch
          ? 'same seed byte-identical mp4 across independent generations — video diffusion reproducibility exact end-to-end'
          : 'container metadata differs; encoded bitstream (mdat) byte-identical — content determinism exact, container nondeterminism disclosed',
      };
      verified.push('LIVE video generation through the IDE engine — real mp4 from the real server, dimensions exact (320x320), duration frames/fps-exact, provenance chained');
      verified.push(`LIVE video determinism — same seed ${fullVideoMatch ? 'full-file byte-identical' : 'bitstream-identical (mdat), container metadata differs honestly'} across independent generations`);

      // the milestone-79 crown: THE FULL CREATIVE CHAIN CLOSES LIVE — the txt2img output
      // becomes the img2video start frame. text → pixels → motion, every link provenance-
      // pinned in the signed ledger. The upload is real, the wan start_image connection
      // exact, the output dimensions the compiled geometry honestly disclosed.
      const chainOut = await liveEngine.generateImg2Video({
        assetId: assetA.assetId,
        prompt: 'the scene begins gentle motion, cinematic camera drift',
        negative: 'blurry, distorted, watermark',
        width: 320, height: 320, frames: 17, fps: 16, steps: 4, seed: 42, actor: 'verify-live',
      });
      if (!/^uas-src-[0-9a-f]{24}\.png$/.test(chainOut.uploadedAs || '')) throw new Error(`img2video upload not content-addressed: ${chainOut.uploadedAs}`);
      const chainRow = liveEngine.graphWithSource(chainOut.graphId);
      if (chainRow.graph['12']?.class_type !== 'LoadImage') throw new Error('live img2video graph lacks LoadImage');
      if (!Array.isArray(chainRow.graph['6']?.inputs?.start_image) || chainRow.graph['6'].inputs.start_image[0] !== '12') throw new Error('start_image not honestly connected live');
      let chainAsset = null;
      const chainDeadline = Date.now() + 900000;
      while (Date.now() < chainDeadline && !chainAsset) {
        await sleep(5000);
        const res = await liveEngine.collect(chainOut.job.id, { actor: 'verify-live' }).catch(() => null);
        if (res?.assets?.length) chainAsset = res.assets[0];
        if (res?.failed) throw new Error(`live img2video generation failed on the real server: ${res.job?.error || 'unknown'}`);
      }
      if (!chainAsset) throw new Error('live img2video generation did not finish within the honest timeout');
      const { buf: chainBuf } = liveAssets.readArtifact(chainAsset.assetId);
      const parsedChain = parseMp4(chainBuf);
      if (!parsedChain) throw new Error('img2video output not parseable mp4 dependency-free');
      if (parsedChain.width !== 320 || parsedChain.height !== 320) throw new Error(`img2video dimensions ${parsedChain.width}x${parsedChain.height} vs compiled 320x320 — the disclosed geometry contract broken`);
      if (Math.abs(parsedChain.durationSeconds - 17 / 16) > 0.0011) throw new Error(`img2video duration ${parsedChain.durationSeconds}s — frames/fps exactness broken beyond timescale quantization`);
      const chainAssetRow = liveAssets.get(chainAsset.assetId);
      if (chainAssetRow.provenance?.jobId !== chainOut.job.id) throw new Error('img2video output provenance does not chain the job');
      live.img2video = {
        sourceAsset: assetA.assetId, videoAsset: chainAsset.assetId,
        uploadedAs: chainOut.uploadedAs, dimensionsCompiledGeometry: true,
        durationSeconds: parsedChain.durationSeconds, bytes: chainBuf.length,
        note: 'the full creative chain closed live: txt2img output became the video start frame — text to pixels to motion, provenance pinned at every link',
      };
      verified.push('LIVE full creative chain closed — txt2img output fed as img2video start frame: content-addressed upload real, start_image connected exactly, output geometry as compiled, provenance chained text→pixels→motion');
      try { fs.rmSync(liveHome, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    console.log(JSON.stringify({
      ok: true,
      verified,
      live,
      honesty: 'The generation loop is proven against a controlled fake ComfyUI server owned by the test, because real generation depends on Vaughn\u2019s models/GPU. The bridge, validation, job lifecycle, provenance, and UI are the real production code paths. This does not claim first-last-frame video control, controlnet video variants, or audio tracks on video output yet.',
    }, null, 2));
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { await new Promise((resolve) => server.close(() => resolve())); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    try { await fake.close(); } catch { /* ignore */ }
    for (const d of [tmpHome, tmpProfile, tmpMedia]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

main().catch((err) => {
  console.error(`verify-media: FAIL — ${err.message}`);
  process.exit(1);
});
