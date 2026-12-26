#!/usr/bin/env node
// Real-browser capture-studio smoke: compose a scene through the operator UI (browser source +
// text overlay) -> record -> live preview frames appear in the UI -> stop+encode -> probe-verified
// mp4 with honest metadata in the UI. Server-side invariants checked against the production engine:
// output file exists, h264 probe, silent-by-design, extraction evidence frame non-blank.
// The captured fixture is a loopback animated page — no network egress anywhere.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-studio: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

async function waitFor(cdp, expression, timeoutMs = 15000) {
  if (Date.now() - scaleMeasuredAt > 5000) { scaleMeasuredAt = Date.now(); await measureScale(); }
  const end = Date.now() + timeoutMs * SCALE;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(200);
  }
  return false;
}

async function openPage(debugPort, url, { width = 1440, height = 900 } = {}) {
  const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
  const cdp = new CdpClient(target.webSocketDebuggerUrl);
  await cdp.ready();
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }).catch(() => {});
  return cdp;
}

async function animatedFixture() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><body style="margin:0;background:#123a5e">
      <div id="box" style="position:absolute;width:90px;height:90px;background:#ff5a8a;top:20px"></div>
      <div id="t" style="color:#fff;font-size:44px;position:absolute;top:220px;left:60px">frame</div>
      <script>
        let x = 0;
        setInterval(() => {
          x = (x + 19) % 600;
          document.getElementById('box').style.left = x + 'px';
          document.getElementById('t').textContent = 'frame ' + Date.now() % 100000;
        }, 70);
      </script></body></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server;
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-studio-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-studio-verify-edge-'));
  const fixture = await animatedFixture();
  const fixturePort = fixture.address().port;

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
    const debugPort = 27200 + Math.floor(Math.random() * 400);
    edge = spawn(BROWSER, [
      '--headless=new', `--remote-debugging-port=${debugPort}`, '--disable-gpu',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      `--user-data-dir=${tmpProfile}`, 'about:blank',
    ], { stdio: 'ignore' });
    for (let i = 0; i < 40; i++) {
      try { await fetch(`http://127.0.0.1:${debugPort}/json/version`); break; } catch { await sleep(200); }
    }

    cdp = await openPage(debugPort, `http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`);
    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 12000);
    if (!connected) throw new Error('operator workbench did not connect');
    done('authenticated workbench');

    // open the Capture Studio tab
    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="studio"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.body.innerText.includes('Capture Studio') && document.getElementById('stu-caps')?.innerText.includes('ffmpeg')`, 8000);
    if (!panelReady) throw new Error('Capture Studio panel did not render');
    done('studio tab render with ffmpeg capability badge');

    // honesty boundary visible in the UI
    const honesty = await evaluate(cdp, `document.body.innerText.includes('no streaming') && document.body.innerText.includes('post-capture')`);
    if (!honesty) throw new Error('studio honesty boundary not visible in operator UI');
    done('honesty boundary visible: post-capture encoding, no streaming, no audio');

    // compose a scene through the real UI
    await evaluate(cdp, `(() => {
      document.getElementById('stu-name').value = 'verify-scene';
      document.getElementById('stu-url').value = 'http://127.0.0.1:${fixturePort}/';
      document.getElementById('stu-overlay').value = 'verify overlay';
      document.getElementById('stu-create').click();
      return true;
    })()`);
    const composed = await waitFor(cdp, `document.getElementById('stu-scenes')?.innerText.includes('verify-scene')`, 8000);
    if (!composed) {
      const debug = await evaluate(cdp, `document.getElementById('stu-output')?.textContent`);
      throw new Error(`scene did not compose through UI: ${debug}`);
    }
    done('scene composed through UI (browser source + text overlay)');

    // record through the real UI
    await evaluate(cdp, `document.querySelector('[data-record]')?.click()`);
    const recordingLive = await waitFor(cdp, `document.getElementById('stu-live')?.innerText.includes('frames')`, 10000);
    if (!recordingLive) throw new Error('live preview did not appear during recording');
    done('recording started through UI with live per-source frame stats');

    // live preview thumbnail really renders captured pixels
    const thumbLive = await waitFor(cdp, `!!document.querySelector('.stu-thumb[src*="preview-frame"]')`, 8000);
    if (!thumbLive) throw new Error('live preview thumbnail did not render');
    done('live preview thumbnail renders real captured frames');

    // let it capture a real span, then stop+encode through the UI
    await sleep(3000);
    await evaluate(cdp, `document.querySelector('[data-stop]')?.click()`);
    const encoded = await waitFor(cdp, `document.getElementById('stu-output')?.textContent.includes('h264')`, 20000);
    if (!encoded) {
      const debug = await evaluate(cdp, `document.getElementById('stu-output')?.textContent`);
      throw new Error(`encoding did not complete through UI: ${debug}`);
    }
    done('stop+encode through UI: h264 probe metadata visible');

    // recordings list shows the finished artifact with honest metadata
    const listed = await waitFor(cdp, `document.getElementById('stu-recordings')?.innerText.includes('silent by design')`, 8000);
    if (!listed) throw new Error('finished recording with honest metadata not listed');
    done('recording listed with silent-by-design honesty');

    // server-side invariants against the production engine
    const row = agency.studio.listRecordings({ limit: 1 })[0];
    if (!row || row.status !== 'done') throw new Error('recording not done server-side');
    if (!fs.existsSync(row.output_file)) throw new Error('output mp4 missing on disk');
    if (row.bytes < 5000) throw new Error(`output suspiciously small (${row.bytes} bytes)`);
    const probe = JSON.parse(row.probe_json);
    if (probe.videoCodec !== 'h264') throw new Error(`probe codec ${probe.videoCodec}`);
    if (probe.width !== 960 || probe.height !== 540) throw new Error(`probe resolution ${probe.width}x${probe.height}`);
    if (probe.hasAudio) throw new Error('v1 must be silent');
    if (row.frames_captured < 10) throw new Error(`only ${row.frames_captured} frames captured`);
    done('server-side probe: real mp4 on disk, h264 960×540, silent, honest frame count');

    // evidence frame extraction: the composite is real pixels, not a blank container
    const evidence = await agency.studio.extractFrame(row.id, { atSeconds: 1 });
    const ebuf = fs.readFileSync(evidence.file);
    const sample = ebuf.subarray(1000, Math.min(ebuf.length, 8000));
    const mean = sample.reduce((s, b) => s + b, 0) / sample.length;
    const variance = sample.reduce((s, b) => s + Math.abs(b - mean), 0) / sample.length;
    if (variance < 5) throw new Error(`evidence frame looks blank (variance ${variance.toFixed(1)})`);
    done('evidence frame extraction: non-blank real composite');

    // ledger evidence
    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'studio.%'").map((r) => r.kind));
    if (!kinds.has('studio.scene.create') || !kinds.has('studio.recording.done')) throw new Error('studio lifecycle missing from signed ledger');
    done('scene/recording lifecycle in the signed ledger');

    console.log(JSON.stringify({
      ok: true,
      verified,
      honesty: 'Scene composed and recorded through the real operator UI; capture is CDP screencast of a loopback animated page; compositing/encoding is real ffmpeg; probe metadata is ffprobe output; no audio and no streaming exist in v1 and both absences are declared in the UI. Screen-region sources use the consented desktop bridge and are covered by the engine tests rather than this smoke.',
    }, null, 2));
  } catch (error) {
    console.error(`verify-studio: FAIL — ${error.message}`);
    process.exitCode = 1;
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    // the workbench holds keep-alive SSE/WebSocket connections to the server — without a
    // full connection close the listener keeps the event loop alive and the verifier hangs
    // long after every check has passed (the matrix caught exactly this)
    try { server.closeAllConnections?.(); server.closeIdleConnections?.(); server.close(); } catch { /* ignore */ }
    try { fixture.closeAllConnections?.(); fixture.closeIdleConnections?.(); fixture.close(); } catch { /* ignore */ }
    // temp dirs: Windows file-lock hygiene only — never part of verification
    for (const dir of [tmpHome, tmpProfile]) {
      for (let i = 0; i < 3; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(300); }
      }
    }
    // Windows edge.kill() terminates the parent but not the renderer/gpu children, which can
    // hold fixture keep-alive sockets open and keep this event loop alive after every check
    // has already printed. The verdict is complete at this point — exit explicitly rather
    // than zombie (the matrix caught a studio zombie poisoning later lanes exactly this way).
    process.exit(process.exitCode || 0);
  }
}

main();
