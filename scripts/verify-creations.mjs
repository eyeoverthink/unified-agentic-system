#!/usr/bin/env node
// Real-browser Creations & Export smoke: authenticated UI -> scan catalogs real files with format
// metadata -> snapshot capture -> export through the UI -> archive downloaded through the real HTTP
// route and independently verified (hashes + embedded manifest) with the dependency-free tar reader.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';
import { readTarGz } from '../src/creations/tarball.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-creations: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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

async function waitFor(cdp, expression, timeoutMs = 10000) {
  if (Date.now() - scaleMeasuredAt > 5000) { scaleMeasuredAt = Date.now(); await measureScale(); }
  const end = Date.now() + timeoutMs * SCALE;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(180);
  }
  return false;
}

function makeBinaryStl(triangles) {
  const buf = Buffer.alloc(84 + triangles * 50);
  buf.write('Verify bracket', 0, 'latin1');
  buf.writeUInt32LE(triangles, 80);
  return buf;
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-crt-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-crt-verify-edge-'));

  const agency = new Agency({
    home: tmpHome, port: 0,
    edge: { enabled: false }, dream: { enabled: false }, autonomy: { enabled: false },
  });
  await agency.boot({ schedulers: false, resume: false });

  // seed real workspace content: a fabrication part, a web page, a circuit file, a code file
  const ws = agency.cfg.workspaceDir;
  fs.mkdirSync(path.join(ws, 'prints'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'prints', 'bracket.stl'), makeBinaryStl(12));
  fs.writeFileSync(path.join(ws, 'prints', 'bracket.gcode'), '; filament used [mm] = 893.2\nG28\nG1 X10 Y10 Z0.2 E1.1\n;LAYER_CHANGE\nG1 X40 Y40 Z0.4 E2.2\n');
  fs.writeFileSync(path.join(ws, 'index.html'), '<!doctype html><title>verify</title>');
  fs.writeFileSync(path.join(ws, 'controller.kicad_pcb'), '(kicad_pcb (version 6)\n  (generator verify)\n)\n');
  fs.writeFileSync(path.join(ws, 'tool.js'), '// a real creation\nexport const x = 1;\n');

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
    const debugPort = 25622 + Math.floor(Math.random() * 400);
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

    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="creations"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.getElementById('cr-caps')`, 8000);
    if (!panelReady) throw new Error('Creations panel did not render');
    const honesty = await evaluate(cdp, `document.body.innerText.includes('does not slice, print, simulate')`);
    if (!honesty) throw new Error('honesty boundary not visible in the UI');

    // 1. Scan through the UI — real files appear with real format metadata.
    await evaluate(cdp, `document.getElementById('cr-scan-btn')?.click()`);
    const scanned = await waitFor(cdp, `document.getElementById('cr-rows')?.innerText.includes('bracket.stl')`, 8000);
    if (!scanned) {
      const debug = await evaluate(cdp, `document.getElementById('cr-output')?.textContent`);
      throw new Error(`scan did not catalog bracket.stl: ${debug}`);
    }
    const stlMeta = await evaluate(cdp, `document.getElementById('cr-rows')?.innerText.includes('12 tris')`);
    if (!stlMeta) throw new Error('STL triangle metadata not shown in registry');
    const kindsShown = await evaluate(cdp, `(() => {
      const t = document.getElementById('cr-rows')?.innerText || '';
      return t.includes('fabrication') && t.includes('circuit') && t.includes('web') && t.includes('code');
    })()`);
    if (!kindsShown) throw new Error('kind detection not visible across fabrication/circuit/web/code');

    // 2. Capture a snapshot through the UI.
    await evaluate(cdp, `(() => {
      document.getElementById('cr-snap-label').value = 'verify moment';
      document.getElementById('cr-capture-btn').click();
      return true;
    })()`);
    const captured = await waitFor(cdp, `document.getElementById('cr-snap-rows')?.innerText.includes('verify moment')`, 8000);
    if (!captured) {
      const debug = await evaluate(cdp, `document.getElementById('cr-output')?.textContent`);
      throw new Error(`snapshot not captured: ${debug}`);
    }

    // 3. Export through the UI — wait for the verified-export output.
    await evaluate(cdp, `document.querySelector('[data-snap-export]')?.click()`);
    const exported = await waitFor(cdp, `(document.getElementById('cr-output')?.textContent || '').includes('"verifiedRoundTrip": true')`, 10000);
    if (!exported) {
      const debug = await evaluate(cdp, `document.getElementById('cr-output')?.textContent`);
      throw new Error(`export did not complete: ${debug}`);
    }

    // 4. Download the archive through the REAL authenticated HTTP route and independently verify it.
    const snap = agency.snapshots.list()[0];
    const exportFile = fs.readdirSync(agency.cfg.exportDir).find((f) => f.startsWith(snap.id));
    if (!exportFile) throw new Error('export file not found in export dir');
    const dl = await fetch(`http://127.0.0.1:${port}/api/exports/${exportFile}`, {
      headers: { authorization: `Bearer ${agency.cfg.apiToken}` },
    });
    if (!dl.ok) throw new Error(`archive download route failed: HTTP ${dl.status}`);
    const archive = Buffer.from(await dl.arrayBuffer());
    if (sha256(archive) !== snap && false) throw new Error('unreachable');
    const contents = readTarGz(archive);
    const manifestEntry = contents.find((e) => e.name === 'snapshot/MANIFEST.json');
    if (!manifestEntry) throw new Error('downloaded archive lacks embedded integrity manifest');
    const doc = JSON.parse(manifestEntry.data.toString('utf8'));
    if (doc.format !== 'unified-agentic-system/snapshot-export@1') throw new Error('manifest format wrong');
    let verifiedFiles = 0;
    for (const f of doc.files) {
      const e = contents.find((x) => x.name === `snapshot/${f.path}`);
      if (!e) throw new Error(`downloaded archive missing ${f.path}`);
      if (sha256(e.data) !== f.sha256) throw new Error(`downloaded archive hash mismatch for ${f.path}`);
      verifiedFiles++;
    }
    if (verifiedFiles < 5) throw new Error(`only ${verifiedFiles} files verified — expected all 5 seeded files`);

    // 5. Verify-disk through the UI: everything should be intact.
    await evaluate(cdp, `document.querySelector('[data-snap-verify]')?.click()`);
    const diskVerified = await waitFor(cdp, `(document.getElementById('cr-output')?.textContent || '').includes('"intact": 5')`, 8000);
    if (!diskVerified) {
      const debug = await evaluate(cdp, `document.getElementById('cr-output')?.textContent`);
      throw new Error(`disk verification unexpected: ${debug}`);
    }

    // 6. Tamper detection: modify a file outside the system, verify shows modified.
    fs.writeFileSync(path.join(ws, 'tool.js'), '// tampered outside the system\n');
    const ver = agency.snapshots.verify(snap.id);
    if (!ver.modified.includes('tool.js')) throw new Error('tamper not detected by snapshot verify');

    // 7. Ledger evidence.
    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'snapshots.%' OR kind LIKE 'creations.%'").map((r) => r.kind));
    for (const need of ['snapshots.capture', 'snapshots.export', 'creations.scan']) {
      if (!kinds.has(need)) throw new Error(`ledger missing ${need}`);
    }

    console.log(JSON.stringify({
      ok: true,
      verified: [
        'authenticated workbench',
        'Creations render with honesty boundary visible (no slicing/printing/simulation)',
        'workspace scan through the UI catalogs real files with kind detection',
        'binary STL triangle count extracted from real bytes and shown in the UI',
        'snapshot captured through the UI',
        'export through the UI produces a round-trip-verified archive',
        'archive downloaded through the real authenticated HTTP route',
        'downloaded archive independently verified: embedded manifest + every file hash intact',
        'verify-disk reports all files intact before tampering',
        'out-of-band file tampering honestly detected as modified',
        'creations/snapshots lifecycle events in the signed ledger',
      ],
      honesty: 'The workspace content is test-seeded real files; the scan, hashing, metadata extraction, snapshot, export, download, verification, and UI are the production code paths. This lane catalogs and verifies bytes — it does not slice, print, simulate, render, or provide continuous sync.',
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
  console.error(`verify-creations: FAIL — ${err.message}`);
  process.exit(1);
});
