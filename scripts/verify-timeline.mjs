#!/usr/bin/env node
// Real-browser timeline smoke: create a timeline through the operator UI -> add real
// colored clips through the UI -> compile math visible -> render through the UI ->
// probe-verified duration against compiler math -> SERVER-SIDE byte proof: frames
// extracted from the rendered mp4 show the right colors at mathematically-exact
// timeline positions, including the purple xfade midpoint. Nothing is a stock render.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-timeline: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

function grabCenterPixel(file, t, W, H, tmpDir) {
  const f = path.join(tmpDir, `px-${String(t).replace('.', '_')}.raw`);
  execFileSync('ffmpeg', ['-y', '-ss', String(t), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', f], { stdio: 'pipe' });
  const buf = fs.readFileSync(f);
  const off = (Math.floor(H / 2) * W + Math.floor(W / 2)) * 3;
  return { r: buf[off], g: buf[off + 1], b: buf[off + 2] };
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-tl-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-tl-verify-edge-'));

  // real colored fixtures generated with the same ffmpeg the lane uses
  const fx = (name, args) => {
    const f = path.join(tmpHome, name);
    execFileSync('ffmpeg', ['-y', ...args, f], { stdio: 'pipe' });
    return f;
  };
  const red = fx('red.mp4', ['-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=30:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']).replace(/\\/g, '/');
  const blue = fx('blue.mp4', ['-f', 'lavfi', '-i', 'color=c=blue:s=320x240:r=30:d=2', '-f', 'lavfi', '-i', 'sine=frequency=550:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']).replace(/\\/g, '/');
  const green = fx('green.mp4', ['-f', 'lavfi', '-i', 'color=c=green:s=320x240:r=30:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p']).replace(/\\/g, '/');
  const tone = fx('tone.wav', ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=3']).replace(/\\/g, '/');

  const agency = new Agency({ home: tmpHome });
  await agency.boot();
  const server = createServer(agency);
  let edge = null;
  let cdp = null;
  const verified = [];
  const t0 = Date.now();

  function done(item) {
    verified.push(item);
    console.log(`  ok ${item} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();

    const debugPort = 28300 + Math.floor(Math.random() * 400);
    edge = spawn(BROWSER, [
      '--headless=new', `--remote-debugging-port=${debugPort}`, '--disable-gpu',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      `--user-data-dir=${tmpProfile}`, 'about:blank',
    ], { stdio: 'ignore' });
    for (let i = 0; i < 40; i++) {
      try { await fetch(`http://127.0.0.1:${debugPort}/json/version`); break; } catch { await sleep(200); }
    }

    const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(`http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`)}`, { method: 'PUT' })).json();
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.ready();
    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 12000);
    if (!connected) throw new Error('operator workbench did not connect');
    done('authenticated workbench');

    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="timeline"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.getElementById('tl-title') && document.body.innerText.includes('honest boundary')`, 8000);
    if (!panelReady) throw new Error('timeline panel did not render');
    done('timeline tab render');

    const boundary = await evaluate(cdp, `document.body.innerText.includes('no keyframes') && document.body.innerText.includes('judged, not assumed')`);
    if (!boundary) throw new Error('honesty boundary not visible');
    done('honesty boundary visible: no effects/keyframes/overlays/scrubbing, render judged not assumed');

    // create the timeline through the UI
    await evaluate(cdp, `(() => {
      document.getElementById('tl-title').value = 'verify cut';
      document.getElementById('tl-dims').value = '320x240@30';
      return true;
    })()`);
    await evaluate(cdp, `document.querySelector('#view-timeline [data-action="create"]').click()`);
    const created = await waitFor(cdp, `document.getElementById('tl-output')?.textContent.includes('timeline "verify cut" created')`, 8000);
    if (!created) throw new Error('timeline creation did not complete through UI');
    done('timeline created through UI at 320x240@30');

    // add clips through the UI — red 2s with 0.5s xfade, blue 2s contiguous, green 1s hard cut.
    // Each add produces identical output text, so the wait is on the clip COUNT in the row —
    // otherwise the next click lands on a button still disabled by the in-flight add.
    let clipCount = 0;
    const addClip = async ({ track, ref, pos, trans = '', vol = '' }) => {
      const before = clipCount;
      clipCount++;
      await evaluate(cdp, `(() => {
        document.getElementById('tl-clip-track').value = '${track}';
        document.getElementById('tl-clip-ref').value = ${JSON.stringify(ref)};
        document.getElementById('tl-clip-pos').value = '${pos}';
        document.getElementById('tl-clip-in').value = '';
        document.getElementById('tl-clip-out').value = '';
        document.getElementById('tl-clip-trans').value = '${trans}';
        document.getElementById('tl-clip-vol').value = '${vol}';
        return true;
      })()`);
      await evaluate(cdp, `document.querySelector('#view-timeline [data-action="add-clip"]').click()`);
      const added = await waitFor(cdp, `[...document.querySelectorAll('#tl-list .at-row-main')].some(e => e.textContent.includes('${clipCount} clips'))`, 8000);
      if (!added) {
        const dbg = await evaluate(cdp, `document.getElementById('tl-output')?.textContent`);
        throw new Error(`clip add failed (wanted ${clipCount} clips in row): ${dbg}`);
      }
      // and the button must be re-enabled before the next click
      await waitFor(cdp, `!document.querySelector('#view-timeline [data-action="add-clip"]')?.disabled`, 4000);
    };
    await addClip({ track: 'video', ref: red, pos: 0, trans: 500 });
    await addClip({ track: 'video', ref: blue, pos: 2000 });
    await addClip({ track: 'video', ref: green, pos: 4000 });
    await addClip({ track: 'audio', ref: tone, pos: 1000, vol: '0.5' });
    done('four clips added through UI (3 video + 1 audio overlay with volume)');

    // compile through the UI — exact math must be visible
    await evaluate(cdp, `document.querySelector('#view-timeline [data-action="compile"]').click()`);
    const compiled = await waitFor(cdp, `document.getElementById('tl-output')?.textContent.includes('"videoDurationMs": 4500')`, 8000);
    if (!compiled) {
      const dbg = await evaluate(cdp, `document.getElementById('tl-output')?.textContent`);
      throw new Error(`compile did not produce exact math: ${dbg?.slice(0, 200)}`);
    }
    done('compile math exact in UI: 4500ms (2+2+1s minus 0.5s xfade)');

    // track visualization is real compiler output — clip blocks at proportional positions
    const segs = await evaluate(cdp, `document.querySelectorAll('#tl-track .tl-clip').length`);
    if (segs < 3) throw new Error(`track visualization missing clip blocks (found ${segs})`);
    const gapless = await evaluate(cdp, `document.querySelectorAll('#tl-track .tl-gap').length`);
    done(`track visualization renders real compiler output (${segs} clip blocks, ${gapless} gaps — contiguous timeline)`);

    // render through the UI — synchronous ffmpeg, probe-verified. The compile handler's
    // setBusy(false) lands a tick after its output write, so wait for the button to be
    // enabled rather than racing the disabled window.
    await waitFor(cdp, `!document.querySelector('#view-timeline [data-action="render"]')?.disabled`, 6000);
    await evaluate(cdp, `document.querySelector('#view-timeline [data-action="render"]').click()`);
    const rendered = await waitFor(cdp, `document.getElementById('tl-output')?.textContent.includes('render complete')`, 30000);
    if (!rendered) {
      const dbg = await evaluate(cdp, `document.getElementById('tl-output')?.textContent`);
      throw new Error(`render did not complete: ${dbg?.slice(0, 250)}`);
    }
    const honestBadge = await evaluate(cdp, `document.querySelector('[data-role="render-result"]')?.textContent.includes('honest')`);
    if (!honestBadge) throw new Error('duration-honesty verdict missing from render result');
    done('rendered through UI — probe vs compiler math verdict visible and honest');

    // exact argv visible in the output
    const argvVisible = await evaluate(cdp, `document.getElementById('tl-output')?.textContent.includes('xfade=transition=fade')`);
    if (!argvVisible) throw new Error('exact ffmpeg argv with xfade graph not visible');
    done('exact ffmpeg argv inspectable in the UI output');

    // server-side: the render artifact exists and is registered
    const tlRow = agency.store.get('SELECT * FROM timelines WHERE title = ?', 'verify cut');
    if (!tlRow) throw new Error('timeline row missing');
    const assetRows = agency.store.all("SELECT * FROM media_assets WHERE json_extract(provenance_json, '$.operation') = 'timeline-render'");
    if (!assetRows.length) throw new Error('render output not registered as asset');
    done('render registered as media asset with timeline provenance');

    // BYTE PROOF: frame colors at mathematically-exact positions in the real rendered mp4.
    // Resolve the artifact through the registry the way production code does.
    const assetObj = agency.mediaAssets.get(assetRows[0].id);
    const renderPath = agency.mediaAssets.artifactAbsPath(assetObj);
    if (!renderPath || !fs.existsSync(renderPath)) throw new Error('rendered mp4 not found on disk');

    const pre = grabCenterPixel(renderPath, 1.4, 320, 240, tmpHome);
    if (!(pre.r > 200 && pre.b < 60)) throw new Error(`pre-transition not pure red: ${JSON.stringify(pre)}`);
    const mid = grabCenterPixel(renderPath, 1.75, 320, 240, tmpHome);
    if (!(mid.r > 60 && mid.b > 60)) throw new Error(`mid-xfade not a blend — crossfade compositing unproven: ${JSON.stringify(mid)}`);
    const post = grabCenterPixel(renderPath, 2.2, 320, 240, tmpHome);
    if (!(post.b > 200 && post.r < 60)) throw new Error(`post-transition not pure blue: ${JSON.stringify(post)}`);
    const tail = grabCenterPixel(renderPath, 4.2, 320, 240, tmpHome);
    if (!(tail.g > 80 && tail.r < 60)) throw new Error(`green segment missing: ${JSON.stringify(tail)}`);
    done(`byte proof: red@1.4s (${pre.r},${pre.g},${pre.b}) purple-blend@1.75s (${mid.r},${mid.g},${mid.b}) blue@2.2s (${post.r},${post.g},${post.b}) green@4.2s (${tail.r},${tail.g},${tail.b})`);

    // duration byte-proof independent of the UI: ffprobe the artifact directly
    const probeOut = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-print_format', 'json', renderPath], { encoding: 'utf8' });
    const probedMs = Math.round(Number.parseFloat(JSON.parse(probeOut).format.duration) * 1000);
    if (Math.abs(probedMs - 4500) > 100) throw new Error(`independent ffprobe duration ${probedMs}ms deviates from compiler math 4500ms`);
    done(`independent ffprobe confirms duration math: ${probedMs}ms vs compiled 4500ms`);

    // honest refusal visible: overlapping video positions
    await addClip({ track: 'video', ref: red, pos: 500 });
    await evaluate(cdp, `document.querySelector('#view-timeline [data-action="compile"]').click()`);
    const refusal = await waitFor(cdp, `document.getElementById('tl-output')?.textContent.includes('overlap')`, 8000);
    if (!refusal) throw new Error('overlap refusal not visible in UI');
    done('honest refusal visible in UI: overlapping video positions rejected with the reason');

    // ledger evidence
    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'media.timeline%'").map((r) => r.kind));
    if (!kinds.has('media.timeline.create') || !kinds.has('media.timeline.render.done')) {
      throw new Error(`timeline lifecycle missing from ledger: ${[...kinds].join(',')}`);
    }
    done('timeline lifecycle in the signed ledger');

    console.log(JSON.stringify({
      ok: true,
      verified,
      honesty: 'The render is real ffmpeg filter_complex compilation: frame colors byte-verified at mathematically exact positions including the purple crossfade midpoint, and the duration probe matches the compiler math independently. The lane is honestly not a full NLE — no effects, keyframes, overlays, or scrubbing — and overlapping video is refused with the reason rather than mis-rendered.',
    }, null, 2));
  } catch (error) {
    console.error(`verify-timeline: FAIL — ${error.message}`);
    process.exitCode = 1;
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    try { server.closeAllConnections?.(); server.closeIdleConnections?.(); server.close(); } catch { /* ignore */ }
    for (const dir of [tmpHome, tmpProfile]) {
      for (let i = 0; i < 3; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(300); }
      }
    }
  }
}

main();
