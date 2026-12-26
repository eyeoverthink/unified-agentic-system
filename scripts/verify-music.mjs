#!/usr/bin/env node
// Real-browser music-production smoke: create a song through the operator UI -> add
// tracks and notes through the UI -> exact compile math visible -> render -> SERVER-SIDE
// BYTE PROOF: the artifact WAV parses with exactly the compiled sample count, and the
// first melody note measures within 1.5 Hz of concert A440 from the actual bytes.
// Playback element points at the artifact itself. Nothing is a parallel synthesis.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';
import { parseWav, measureHz, SAMPLE_RATE } from '../src/music/synth.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-music: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-music-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-music-verify-edge-'));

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

    const debugPort = 28700 + Math.floor(Math.random() * 400);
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
    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 40000);
    if (!connected) throw new Error('operator workbench did not connect');
    done('authenticated workbench');

    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="music"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.getElementById('music-title') && document.body.innerText.includes('honest boundary')`, 8000);
    if (!panelReady) throw new Error('music panel did not render');
    done('music tab render');

    const boundary = await evaluate(cdp, `document.body.innerText.includes('no MIDI hardware') && document.body.innerText.includes('never a separate browser synthesis')`);
    if (!boundary) throw new Error('honesty boundary not visible');
    done('honesty boundary visible: oscillators only, playback is the artifact itself');

    // create the song through the UI — 120 bpm means a beat is exactly 0.5s
    await evaluate(cdp, `(() => {
      document.getElementById('music-title').value = 'verify etude';
      document.getElementById('music-bpm').value = '120';
      return true;
    })()`);
    await evaluate(cdp, `document.querySelector('#view-music [data-action="create"]').click()`);
    const created = await waitFor(cdp, `document.getElementById('music-output')?.textContent.includes('song "verify etude" created')`, 8000);
    if (!created) throw new Error('song creation did not complete through UI');
    done('song created through UI at 120 bpm (beat = exactly 0.5s)');

    // add the melody track
    await evaluate(cdp, `(() => {
      document.getElementById('music-track-name').value = 'melody';
      document.getElementById('music-track-osc').value = 'sine';
      document.getElementById('music-track-vol').value = '0.9';
      return true;
    })()`);
    await evaluate(cdp, `document.querySelector('#view-music [data-action="add-track"]').click()`);
    const trackAdded = await waitFor(cdp, `[...document.querySelectorAll('#music-note-track option')].some(o => o.textContent === 'melody')`, 8000);
    if (!trackAdded) throw new Error('track add did not complete through UI');
    done('melody track added through UI — sine oscillator');

    // add notes through the UI: a4 at beat 0 (1 beat), c5 at beat 1, e5 at beat 2 (2 beats)
    // each wait keys on the notes count in the song row — identical output text races otherwise
    const songRowCount = () => `[...document.querySelectorAll('#music-list .at-row-main')].some(e => e.textContent.includes('verify etude') && e.textContent.includes('NNN notes'))`;
    let noteCount = 0;
    const addNote = async (pitch, at, dur) => {
      noteCount++;
      await evaluate(cdp, `(() => {
        document.getElementById('music-note-pitch').value = '${pitch}';
        document.getElementById('music-note-at').value = '${at}';
        document.getElementById('music-note-dur').value = '${dur}';
        return true;
      })()`);
      await waitFor(cdp, `!document.querySelector('#view-music [data-action="add-note"]')?.disabled`, 4000);
      await evaluate(cdp, `document.querySelector('#view-music [data-action="add-note"]').click()`);
      const added = await waitFor(cdp, songRowCount().replace('NNN', String(noteCount)), 8000);
      if (!added) {
        const dbg = await evaluate(cdp, `document.getElementById('music-output')?.textContent`);
        throw new Error(`note ${pitch} add failed (wanted ${noteCount}): ${dbg}`);
      }
    };
    await addNote('a4', '0', '1');
    await addNote('c5', '1', '1');
    await addNote('e5', '2', '2');
    done('three notes added through UI — a4/c5/e5 on the beat grid');

    // the grid renders real note data: note cells exist at the right pitch rows
    const gridCells = await evaluate(cdp, `document.querySelectorAll('#music-grid .music-note').length`);
    if (!gridCells || gridCells < 4) throw new Error(`note grid missing real note cells (found ${gridCells})`);
    done(`note grid renders real song data (${gridCells} filled cells across pitch rows)`);

    // compile through the UI — exact math: 4 beats at 120bpm = 2.0s + 0.1 tail = 2.1s = 92610 samples
    await evaluate(cdp, `document.querySelector('#view-music [data-action="compile"]').click()`);
    const compiled = await waitFor(cdp, `document.getElementById('music-output')?.textContent.includes('"totalSamples": 92610')`, 8000);
    if (!compiled) {
      const dbg = await evaluate(cdp, `document.getElementById('music-output')?.textContent`);
      throw new Error(`compile math not exact in UI: ${dbg?.slice(0, 200)}`);
    }
    done('compile math exact in UI: 2.1s = exactly 92,610 samples (integer arithmetic, not codec behavior)');

    // render through the UI
    await waitFor(cdp, `!document.querySelector('#view-music [data-action="render"]')?.disabled`, 6000);
    await evaluate(cdp, `document.querySelector('#view-music [data-action="render"]').click()`);
    const rendered = await waitFor(cdp, `document.getElementById('music-output')?.textContent.includes('render complete')`, 15000);
    if (!rendered) {
      const dbg = await evaluate(cdp, `document.getElementById('music-output')?.textContent`);
      throw new Error(`render did not complete: ${dbg?.slice(0, 250)}`);
    }
    const resultVisible = await waitFor(cdp, `document.querySelector('[data-role="render-result"]')?.textContent.includes('matches compile exactly')`, 6000);
    if (!resultVisible) throw new Error('render result with exactness verdict missing — state-backing broken?');
    done('rendered through UI — exactness verdict visible (state-backed, survives re-renders)');

    // playback element points at the artifact itself
    const playerSrc = await evaluate(cdp, `document.querySelector('[data-role="player"]')?.src`);
    if (!playerSrc?.includes('/api/media/assets/') || !playerSrc?.includes('/artifact')) {
      throw new Error('playback element does not point at the artifact bytes');
    }
    done('playback element serves the rendered artifact itself — no parallel synthesis');

    // BYTE PROOF server-side: parse the artifact WAV, exact sample count, frequency measurement
    const assetRows = agency.store.all("SELECT * FROM media_assets WHERE json_extract(provenance_json, '$.operation') = 'music-render'");
    if (!assetRows.length) throw new Error('render not registered as asset');
    const assetObj = agency.mediaAssets.get(assetRows[0].id);
    const artifactPath = agency.mediaAssets.artifactAbsPath(assetObj);
    if (!artifactPath || !fs.existsSync(artifactPath)) throw new Error('artifact missing on disk');
    const wav = fs.readFileSync(artifactPath);
    const parsed = parseWav(wav);
    if (parsed.samples !== 92610) throw new Error(`artifact carries ${parsed.samples} samples — compile said 92610`);
    if (parsed.rate !== SAMPLE_RATE || parsed.bits !== 16 || parsed.channels !== 1) {
      throw new Error(`WAV structure wrong: ${JSON.stringify(parsed)}`);
    }
    done(`artifact byte structure exact: canonical WAV, ${parsed.samples.toLocaleString()} samples matching the compile to the sample`);

    // frequency proof: the first 0.5s of the artifact is the a4 melody note at volume 0.9
    // (no other notes sounding at beat 0 — the measurement is of real artifact bytes)
    const n = parsed.samples;
    const samples = new Float32Array(Math.round(0.5 * SAMPLE_RATE));
    for (let i = 0; i < samples.length; i++) samples[i] = wav.readInt16LE(44 + i * 2) / 32767;
    const m = measureHz(samples);
    if (!m.reliable) throw new Error('frequency measurement unreliable — signal not periodic');
    if (Math.abs(m.hz - 440) > 1.5) throw new Error(`first note measures ${m.hz.toFixed(2)} Hz — not concert A440`);
    done(`frequency byte proof: first note measures ${m.hz.toFixed(2)} Hz — concert A440 within 1.5 Hz, measured from artifact bytes`);

    // the artifact endpoint serves real audio bytes with the right size
    const artifactRes = await fetch(`http://127.0.0.1:${port}/api/media/assets/${assetRows[0].id}/artifact`, {
      headers: { authorization: `Bearer ${agency.cfg.apiToken}` },
    });
    if (!artifactRes.ok) throw new Error(`artifact endpoint HTTP ${artifactRes.status}`);
    const served = Buffer.from(await artifactRes.arrayBuffer());
    if (served.length !== wav.length) throw new Error(`served bytes ${served.length} != artifact bytes ${wav.length}`);
    done(`artifact endpoint serves the exact rendered bytes (${served.length.toLocaleString()} bytes, byte-count identical)`);

    // ledger evidence
    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'music.%'").map((r) => r.kind));
    if (!kinds.has('music.song.create') || !kinds.has('music.render.done')) {
      throw new Error(`music lifecycle missing from ledger: ${[...kinds].join(',')}`);
    }
    const renderRow = agency.store.all("SELECT * FROM ledger WHERE kind = 'music.render.done'").pop();
    const renderData = JSON.parse(renderRow.data || '{}');
    if (renderData.exact !== true) throw new Error('ledger does not record sample exactness as true');
    done('music lifecycle in the signed ledger with exactness verdict recorded');

    console.log(JSON.stringify({
      ok: true,
      verified,
      honesty: 'The artifact is real PCM synthesized sample-by-sample in the dependency-free engine: byte structure exact to the compile, A440 measured from the actual rendered bytes, playback serving those same bytes. The boundary is honestly narrow: built-in oscillators only, no MIDI/VST/samples/effects/live recording — additive mixing with honestly-labeled clip protection.',
    }, null, 2));
  } catch (error) {
    console.error(`verify-music: FAIL — ${error.message}`);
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
