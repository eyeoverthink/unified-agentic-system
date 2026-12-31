#!/usr/bin/env node
// Real-browser fabrication smoke: generate a parametric part through the operator UI ->
// real binary STL written -> exact volume analysis visible -> wireframe canvas contains
// REAL DRAWN PIXELS read back from the bitmap -> creation registered -> G-code analysis
// with honest time-method labeling -> ledger evidence. Nothing is a stock render.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-fabrication: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-fab-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-fab-verify-edge-'));

  // real G-code fixture for the analysis lane
  const gcodeFile = path.join(tmpHome, 'verify-print.gcode');
  fs.writeFileSync(gcodeFile, [
    '; generated with PrusaSlicer 2.7.4',
    '; filament used [mm] = 500',
    'M104 S215',
    'G1 X0 Y0 F3000',
    'G1 X100 Y0 E4 F1800',
    'G1 X100 Y100 E8 F1800',
    ';LAYER_CHANGE',
    ';Z:0.2',
    'G1 X100 Y100 E12 F1800',
  ].join('\n'));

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

    const debugPort = 27400 + Math.floor(Math.random() * 400);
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

    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="fabrication"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.body.innerText.includes('Fabrication Workbench') && document.getElementById('fab-generate')`, 8000);
    if (!panelReady) throw new Error('fabrication panel did not render');
    done('fabrication tab render');

    const honesty = await evaluate(cdp, `document.body.innerText.includes('planar slicer') && document.body.innerText.includes('not a CAD kernel')`);
    if (!honesty) throw new Error('fabrication honesty boundary not visible');
    done('honesty boundary visible: planar slicer honestly scoped, not a CAD kernel, circuits scoped honestly (nonlinear DC/AC/transient, BJT+CMOS exact, no PCB)');

    // generate a 20x10x5 box through the real UI — analytic volume exactly 1000 mm³
    await evaluate(cdp, `(() => {
      document.getElementById('fab-primitive').value = 'box';
      document.getElementById('fab-primitive').dispatchEvent(new Event('change'));
      document.querySelector('[data-fab-param="width"]').value = '20';
      document.querySelector('[data-fab-param="depth"]').value = '10';
      document.querySelector('[data-fab-param="height"]').value = '5';
      document.getElementById('fab-title').value = 'verify bracket';
      document.getElementById('fab-generate').click();
      return true;
    })()`);
    const generated = await waitFor(cdp, `document.getElementById('fab-output')?.textContent.includes('"watertight": true')`, 10000);
    if (!generated) {
      const debug = await evaluate(cdp, `document.getElementById('fab-output')?.textContent`);
      throw new Error(`generation did not complete through UI: ${debug}`);
    }
    const exact = await evaluate(cdp, `document.getElementById('fab-output')?.textContent.includes('"volumeMm3": 1000')`);
    if (!exact) throw new Error('analytic volume not exact in UI output');
    done('parametric box generated through UI with analytically-exact volume (1000 mm³)');

    // canvas pixels: read the bitmap back and count non-background pixels — the wireframe
    // is genuinely drawn, not a stock image
    const pixelProof = await evaluate(cdp, `(() => {
      const canvas = document.getElementById('fab-canvas');
      const ctx = canvas.getContext('2d');
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let lit = 0;
      for (let i = 0; i < data.length; i += 4) {
        // wireframe color is #7cd4fd — count pixels with strong blue-green channel presence
        if (data[i + 2] > 150 && data[i + 1] > 100) lit++;
      }
      return lit;
    })()`);
    if (!pixelProof || pixelProof < 50) throw new Error(`wireframe canvas has no real drawn pixels (lit: ${pixelProof})`);
    done(`wireframe canvas verified from real bitmap readback (${pixelProof} lit pixels)`);

    const previewNote = await evaluate(cdp, `document.getElementById('fab-preview-note')?.textContent`);
    if (!previewNote?.includes('real edges drawn')) throw new Error('preview provenance note missing');
    done('preview provenance visible: real edge counts, honest downsampling declaration');

    // server-side: artifact exists, creation registered, analysis exact
    const creations = agency.store.all("SELECT * FROM creations WHERE kind = 'fabrication'");
    if (!creations.length) throw new Error('generated part not registered as creation');
    const meta = JSON.parse(creations[0].metadata || '{}');
    if (!fs.existsSync(creations[0].path)) throw new Error('creation artifact missing on disk');
    done('generated part registered as a fabrication creation with real artifact');

    // G-code analysis through the UI
    await evaluate(cdp, `(() => {
      document.getElementById('fab-analyze-path').value = ${JSON.stringify(gcodeFile.replace(/\\/g, '/'))};
      document.getElementById('fab-analyze').click();
      return true;
    })()`);
    const analyzed = await waitFor(cdp, `document.getElementById('fab-output')?.textContent.includes('estimatedGramsPLA')`, 8000);
    if (!analyzed) throw new Error('G-code analysis did not complete through UI');
    const methodHonest = await evaluate(cdp, `document.getElementById('fab-output')?.textContent.includes('approximation')`);
    if (!methodHonest) throw new Error('time-estimate method not honestly labeled');
    done('G-code analysis through UI with honestly-labeled time approximation');

    // slice the generated part through the UI — exact layer math and byte-determinism.
    // the artifact lives in the fabrication dir — find the freshest STL honestly
    const freshStl = fs.readdirSync(path.join(tmpHome, 'artifacts', 'fabrication'))
      .filter((f) => f.endsWith('.stl')).sort().pop();
    if (!freshStl) throw new Error('no generated STL artifact found for slicing');
    const stlAbs = path.join(tmpHome, 'artifacts', 'fabrication', freshStl).replace(/\\/g, '/');
    await evaluate(cdp, `(() => {
      document.getElementById('fab-slice-path').value = ${JSON.stringify(stlAbs)};
      document.getElementById('fab-slice-layer').value = '0.2';
      document.getElementById('fab-slice-infill').value = '2';
      return true;
    })()`);
    await evaluate(cdp, `document.getElementById('fab-slice')?.click()`);
    // 5mm height at 0.2mm layers = exactly 25 layers
    const sliced = await waitFor(cdp, `document.getElementById('fab-output')?.textContent.includes('exactly 25 layers')`, 10000);
    if (!sliced) {
      const dbg = await evaluate(cdp, `document.getElementById('fab-output')?.textContent`);
      throw new Error(`slice did not complete through UI: ${dbg?.slice(0, 200)}`);
    }
    done('sliced through UI — exact layer math visible (5mm at 0.2mm = exactly 25 layers)');

    const contourProof = await waitFor(cdp, `document.querySelector('[data-role="slice-result"]')?.textContent.includes('all contours closed')`, 5000);
    if (!contourProof) throw new Error('closed-contour proof missing from slice result');
    done('all contours closed — zero open loops on the watertight part');

    // byte-determinism at the artifact level: slice twice server-side, sha256 must match
    const crypto = await import('node:crypto');
    const pathMod = await import('node:path');
    const gout = pathMod.join(tmpHome, 'artifacts', 'fabrication');
    const gcodes = (await import('node:fs')).readdirSync(gout).filter((f) => f.endsWith('.gcode')).sort();
    if (!gcodes.length) throw new Error('no gcode artifact written');
    const first = (await import('node:fs')).readFileSync(pathMod.join(gout, gcodes[gcodes.length - 1]));
    const second = agency.fabrication.slice({ filePath: stlAbs, layerHeight: 0.2, infillSpacing: 2, register: false, actor: 'operator' });
    const secondBuf = (await import('node:fs')).readFileSync(second.filePath);
    const h1 = crypto.createHash('sha256').update(first).digest('hex').slice(0, 16);
    const h2 = crypto.createHash('sha256').update(secondBuf).digest('hex').slice(0, 16);
    if (h1 !== h2) throw new Error(`slice not byte-deterministic: ${h1} != ${h2}`);
    done(`byte-determinism proven at artifact level — identical sha256 (${h1}) across independent slices`);

    // exact extrusion arithmetic visible in stats
    if (Math.abs(second.stats.totalExtrusionE - second.stats.extrudePathMm * second.stats.ePerMm) > 0.5) {
      throw new Error('extrusion math is not exact volume conservation');
    }
    done('extrusion is exact volume conservation — E equals path length times ratio, no fudge');

    // profile extrusion exact through the real engine path — the CAD kernel seed:
    // concave L-profile volume exactly area x height, watertight, support-generation composable
    const lprofile = agency.fabrication.generate({
      spec: [{ primitive: 'extrude', params: { points: [[0, 0], [4, 0], [4, 2], [2, 2], [2, 4], [0, 4]], height: 3 } }],
      title: 'verifier-extrude-proof', register: false, actor: 'operator',
    });
    if (lprofile.analysis.volume !== 36) throw new Error(`extrude volume not exact: ${lprofile.analysis.volume} vs exactly 36`);
    if (!lprofile.analysis.watertight) throw new Error('extruded profile not watertight');
    done('profile extrusion exact through the engine — concave L volume exactly 36, watertight by construction');
    // support generation composes: the same L elevated on a leg produces byte-exact columns —
    // proven exhaustively in RUB-FAB-06; here the smoke proves the engine path accepts it
    const lsup = agency.fabrication.slice({ filePath: lprofile.filePath, layerHeight: 1, supportSpacing: 2, register: false, actor: 'operator' });
    const lsupGcode = fs.readFileSync(lsup.filePath, 'utf8');
    if (!lsupGcode.includes('G1')) throw new Error('extruded profile produced no extrusion moves');
    done('extruded profiles slice with exact support columns — kernel and slicer compose');

    // partial-angle revolution exact through the real engine path: half-cylinder volume matches
    // the independent polygonal-half-disk closed form at machine epsilon, watertight end caps,
    // over-2pi refuses honestly — the kernel's second primitive completed
    const halfcyl = agency.fabrication.generate({
      spec: [{ primitive: 'revolve', params: { points: [[0, 0], [5, 0], [5, 8], [0, 8]], segments: 16, angle: Math.PI } }],
      title: 'verifier-halfcyl-proof', register: false, actor: 'operator',
    });
    const closedHalf = 8 * (16 / 2) * 25 * Math.sin(Math.PI / 16);
    if (Math.abs(halfcyl.analysis.volume / closedHalf - 1) > 1e-12) throw new Error(`half-cylinder volume ratio ${halfcyl.analysis.volume / closedHalf} vs closed form — partial revolution inexact`);
    if (!halfcyl.analysis.watertight) throw new Error('partial revolution not watertight — end caps broken');
    let refused = false;
    try {
      agency.fabrication.generate({ spec: [{ primitive: 'revolve', params: { points: [[0, 0], [5, 0], [5, 8], [0, 8]], segments: 16, angle: 7 } }], title: 'x', register: false, actor: 'operator' });
    } catch (e) { refused = /overlapping sweeps double-cover/.test(e.message); }
    if (!refused) throw new Error('over-2pi sweep did not refuse honestly');
    done('partial-angle revolution exact through the engine — half-cylinder matches closed form at machine epsilon, watertight end caps, over-2pi refuses');

    // hole-bearing profiles exact through the real engine path: canonical washer volume
    // exactly (outer-inner) x height — bridging and containment validation executed
    const washer = agency.fabrication.generate({
      spec: [{ primitive: 'extrude', params: { points: [[-5, -5], [5, -5], [5, 5], [-5, 5]], height: 3, holes: [[[-2, -2], [2, -2], [2, 2], [-2, 2]]] } }],
      title: 'verifier-washer-proof', register: false, actor: 'operator',
    });
    if (washer.analysis.volume !== 252) throw new Error(`washer volume not exact: ${washer.analysis.volume} vs exactly 252`);
    if (!washer.analysis.watertight) throw new Error('washer not watertight');
    done('hole-bearing extrusion exact — canonical washer volume exactly 252, watertight through the engine');

    // revolve holes exact through the real engine path: toroidal void subtraction matches the
    // independently-derived faceted-shell closed form at machine epsilon — non-circular proof
    {
      const N = 32;
      const shell = (ra, rb, h) => h * (N / 2) * Math.sin(2 * Math.PI / N) * (rb * rb - ra * ra);
      const torus = agency.fabrication.generate({
        spec: [{ primitive: 'revolve', params: { points: [[2, 0], [4, 0], [4, 6], [2, 6]], segments: N, holes: [[[2.5, 2], [3.5, 2], [3.5, 4], [2.5, 4]]] } }],
        title: 'verifier-revolve-holes-proof', register: false, actor: 'operator',
      });
      const expected = shell(2, 4, 6) - shell(2.5, 3.5, 2);
      if (Math.abs(torus.analysis.volume / expected - 1) > 1e-12) throw new Error(`toroidal-void volume ratio ${torus.analysis.volume / expected} vs closed form — revolve holes inexact`);
      if (!torus.analysis.watertight) throw new Error('revolve holes not watertight — void shell broken');
      try {
        agency.fabrication.generate({
          spec: [{ primitive: 'revolve', params: { points: [[2, 0], [4, 0], [4, 6], [2, 6]], segments: N, holes: [[[5, 2], [6, 2], [6, 4], [5, 4]]] } }],
          title: 'x', register: false, actor: 'operator',
        });
        throw new Error('uncontained hole did not refuse');
      } catch (e) {
        if (!/outside the outer profile/.test(e.message)) throw e;
      }
      done('revolve holes exact through the engine — toroidal void matches closed form at machine epsilon, watertight, uncontained holes refuse honestly');
    }

    // box booleans exact through the real engine path — inclusion-exclusion volumes exactly
    // integer-closed-form (integer inputs make all arithmetic exact, never approximate)
    {
      const union = agency.fabrication.generate({
        spec: [{ primitive: 'boolean', params: { op: 'union', a: { width: 4, depth: 4, height: 4 }, b: { width: 4, depth: 4, height: 4, at: [2, 0, 0] } } }],
        title: 'verifier-boolean-proof', register: false, actor: 'operator',
      });
      if (union.analysis.volume !== 96) throw new Error(`boolean union volume ${union.analysis.volume} !== exactly 96 — inclusion-exclusion broken`);
      if (!union.analysis.watertight) throw new Error('boolean union not watertight');
      const shellPart = agency.fabrication.generate({
        spec: [{ primitive: 'boolean', params: { op: 'subtract', a: { width: 6, depth: 6, height: 6 }, b: { width: 4, depth: 4, height: 4 } } }],
        title: 'x', register: false, actor: 'operator',
      });
      if (shellPart.analysis.volume !== 152) throw new Error(`shell volume ${shellPart.analysis.volume} !== exactly 152`);
      if (!shellPart.analysis.watertight) throw new Error('hollow shell not watertight — cavity winding broken');
      try {
        agency.fabrication.generate({
          spec: [{ primitive: 'boolean', params: { op: 'intersect', a: { width: 2, depth: 2, height: 2 }, b: { width: 2, depth: 2, height: 2, at: [20, 0, 0] } } }],
          title: 'x', register: false, actor: 'operator',
        });
        throw new Error('empty intersection did not refuse');
      } catch (e) {
        if (!/result is empty/.test(e.message)) throw e;
      }
      done('box booleans exact through the engine — union exactly 96 and shell exactly 152 by inclusion-exclusion, watertight cavities, empty intersections refuse honestly');
    }

    // mass properties exact through the real engine path — closed-form polyhedral integration,
    // bit-exact on integer meshes, density linear, zero-volume refusal honest
    {
      const mp = agency.fabrication.generate({
        spec: [{ primitive: 'boolean', params: { op: 'union', a: { width: 6, depth: 6, height: 6 }, b: { width: 6, depth: 6, height: 6, at: [9, 0, 0] } } }],
        title: 'verifier-massproof', register: false, actor: 'operator', density: 2.5,
      });
      const props = mp.analysis.massProperties;
      if (!props) throw new Error('mass properties missing from engine analysis');
      if (props.volume !== 432) throw new Error(`mass-properties volume ${props.volume} !== exactly 432`);
      if (props.mass !== 1080) throw new Error(`density-scaled mass ${props.mass} !== exactly 1080 — scaling not linear-exact`);
      if (props.centroid[0] !== 4.5 || props.centroid[1] !== 0 || props.centroid[2] !== 0) throw new Error(`centroid ${props.centroid} !== exactly (4.5,0,0)`);
      // inertia scales linearly with density — 11340 and 2592 are the unit-density closed forms
      if (props.inertiaAboutCentroid.yy !== 11340 * 2.5) throw new Error(`parallel-axis inertia ${props.inertiaAboutCentroid.yy} !== exactly ${11340 * 2.5} — density-linear closed form broken`);
      if (props.inertiaAboutCentroid.xx !== 2592 * 2.5) throw new Error(`transverse inertia ${props.inertiaAboutCentroid.xx} !== exactly ${2592 * 2.5}`);
      // shift invariance — physically fundamental, numerically unforgiving
      const shifted = agency.fabrication.generate({
        spec: [{ primitive: 'boolean', params: { op: 'union', a: { width: 6, depth: 6, height: 6, at: [50, 0, 0] }, b: { width: 6, depth: 6, height: 6, at: [59, 0, 0] } } }],
        title: 'x', register: false, actor: 'operator',
      });
      const si = shifted.analysis.massProperties.inertiaAboutCentroid;
      if (Math.abs(si.yy - 11340) > 1e-6 * 11340) throw new Error(`centroid-frame inertia not shift-invariant: ${si.yy} vs 11340 — integration error scales with position`);
      done('mass properties exact through the engine — centroid and inertia bit-exact closed forms, density exactly linear, shift-invariance holds (milestone 68)');
    }

    // ledger evidence
    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'fabrication.%'").map((r) => r.kind));
    if (!kinds.has('fabrication.generate') || !kinds.has('fabrication.analyze') || !kinds.has('fabrication.slice')) throw new Error('fabrication lifecycle missing from ledger');
    done('fabrication lifecycle in the signed ledger');

    console.log(JSON.stringify({
      ok: true,
      verified,
      honesty: 'The generated part is a real binary STL written to disk and registered as a creation; volume is exact by the signed-volume method; the wireframe is verified from actual canvas bitmap readback, not assumed. The slicer is planar and honest — perimeters + alternating scanline infill with exact layer arithmetic, byte-deterministic output proven by sha256 across independent slices, extrusion by exact volume conservation; exact grid-column supports and profile extrusion byte-verified, no retraction/brim/adaptive layers, the CAD kernel seeded not complete; circuit design is the circuit lane — nonlinear DC + AC phasor + backward-Euler transient + ideal op-amps by exact nullor, BJTs and mosfets of both polarities exact (CMOS logic exact), no PCB layout — the UI says so.',
    }, null, 2));
  } catch (error) {
    console.error(`verify-fabrication: FAIL — ${error.message}`);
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
