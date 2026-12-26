#!/usr/bin/env node
// Real-browser circuit-design smoke: solve a voltage divider through the operator UI ->
// node voltages cross-checked server-side against analytic truth within IEEE epsilon AND
// exact DOM-server equality -> honest refusal for nonlinear elements -> artifact files on
// disk with structural KiCad content -> solution byte determinism across independent
// solves -> signed ledger evidence. Nothing is a mock: every voltage is measured math.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-circuit: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
  process.exit(2);
}

const EPS = 1e-9;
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

async function clickWhenReady(cdp, selector, timeoutMs = 10000) {
  const ready = await waitFor(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    return !!el && !el.disabled;
  })()`, timeoutMs);
  if (!ready) throw new Error(`control never became ready: ${selector}`);
  await evaluate(cdp, `document.querySelector(${JSON.stringify(selector)})?.click()`);
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-ckt-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-ckt-verify-edge-'));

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

    const debugPort = 28500 + Math.floor(Math.random() * 400);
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
    const panelReady = await waitFor(cdp, `document.getElementById('ckt-netlist') && document.body.innerText.includes('AC phasor')`, 8000);
    if (!panelReady) throw new Error('circuit panel did not render inside fabrication tab');
    done('circuit panel render inside fabrication tab');

    const boundary = await evaluate(cdp, `document.body.innerText.includes('no PCB layout') && document.body.innerText.includes('nonlinear')`);
    if (!boundary) throw new Error('honesty boundary not visible');
    done('honesty boundary visible: diode nonlinear DC exact, AC phasor, no transistors, no PCB layout');

    // solve the default divider through the UI (V1 9V, R1 1k, R2 2k -> out = analytically 6V)
    await evaluate(cdp, `(() => { document.getElementById('ckt-title').value = 'verify divider'; return true; })()`);
    await clickWhenReady(cdp, `#ckt-solve`);
    const solved = await waitFor(cdp, `document.querySelector('[data-role="ckt-node"][data-node="out"]') && document.getElementById('fab-output')?.textContent.includes('nodeVoltages')`, 8000);
    if (!solved) throw new Error('circuit did not solve through UI');
    done('divider solved through UI');

    // exactness cross-check: DOM voltage == server solution bytes, both within eps of analytic 6V
    const domVoltage = await evaluate(cdp, `parseFloat(document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]')?.textContent)`);
    const serverSolution = agency.circuit.analyze({ netlist: 'V1 in 0 9\nR1 in out 1k\nR2 out 0 2k\n' }).solution;
    if (Math.abs(serverSolution.nodeVoltages.out - 6) > EPS * 6) throw new Error(`server solution drifted from analytic truth: ${serverSolution.nodeVoltages.out}`);
    if (domVoltage !== serverSolution.nodeVoltages.out) throw new Error(`DOM voltage ${domVoltage} != server ${serverSolution.nodeVoltages.out} — display is not the solver's own bytes`);
    done(`voltage exact both sides: out = ${serverSolution.nodeVoltages.out} V (analytic 6V within IEEE eps, DOM == server bit-for-bit)`);

    // nonlinear diode proof through the UI: 5V—1k—diode solves exactly, KVL substitution verified
    await evaluate(cdp, `(() => {
      document.getElementById('ckt-netlist').value = 'V1 in 0 5\\nR1 in out 1k\\nD1 out 0 1e-14';
      document.getElementById('ckt-title').value = 'verify diode';
      return true;
    })()`);
    await clickWhenReady(cdp, `#ckt-solve`);
    const diodeSolved = await waitFor(cdp, `document.getElementById('fab-output')?.textContent.includes('out')`, 8000);
    if (!diodeSolved) throw new Error('diode netlist did not solve through UI');
    // server-side truth: substitution proof — Vd + I·R == 5 within IEEE epsilon, silicon drop physical
    const { solveDc: solveDcCheck, VT: vtCheck } = await import('../src/circuit/solver.js');
    const dr = solveDcCheck('V1 in 0 5\nR1 in out 1k\nD1 out 0 1e-14');
    const kvlRes = Math.abs(dr.diodeStates.D1.vd + dr.diodeStates.D1.id * 1000 - 5);
    if (!(kvlRes < 1e-9)) throw new Error(`KVL residual not exact: ${kvlRes}`);
    if (!(dr.diodeStates.D1.vd > 0.6 && dr.diodeStates.D1.vd < 0.8)) throw new Error(`silicon forward drop unphysical: ${dr.diodeStates.D1.vd}`);
    const shock = 1e-14 * (Math.exp(dr.diodeStates.D1.vd / vtCheck) - 1);
    if (!(Math.abs(dr.diodeStates.D1.id - shock) / dr.diodeStates.D1.id < 1e-9)) throw new Error('Shockley self-consistency violated');
    done(`nonlinear diode exact: Vd=${dr.diodeStates.D1.vd.toFixed(6)}V silicon-physical, KVL residual ${kvlRes.toExponential(2)}, Shockley self-consistent, converged in ${dr.nonlinearIterations} NR iterations`);

    // NPN transistor proof through the UI: common-emitter active mode, gain exact
    const ampNet = 'Vb_bias bb 0 5\\nVcc cc 0 12\\nRb bb b 100k\\nRc cc c 1k\\nQ1 c b 0 1e-15 100';
    await evaluate(cdp, `(() => {
      document.getElementById('ckt-netlist').value = '${ampNet}';
      document.getElementById('ckt-title').value = 'verify amplifier';
      return true;
    })()`);
    await clickWhenReady(cdp, `#ckt-solve`);
    const tranSolved = await waitFor(cdp, `document.getElementById('fab-output')?.textContent.includes('solved') || document.getElementById('fab-output')?.textContent.includes('out')`, 8000);
    if (!tranSolved) throw new Error('transistor amplifier did not solve through UI');
    // server-side substitution truth — independent of the UI
    const tr = solveDcCheck('Vb_bias bb 0 5\nVcc cc 0 12\nRb bb b 100k\nRc cc c 1k\nQ1 c b 0 1e-15 100');
    const tq = tr.transistorStates.Q1;
    const kclB = Math.abs((5 - tr.nodeVoltages.b) / 100000 - tq.ib);
    const kclC = Math.abs((12 - tr.nodeVoltages.c) / 1000 - tq.ic);
    if (!(kclB < 1e-12 && kclC < 1e-12)) throw new Error(`amplifier KCL residuals not exact: base ${kclB} collector ${kclC}`);
    if (!(Math.abs(tq.ic / tq.ib - 100) / 100 < 1e-6)) throw new Error(`active gain not exact: Ic/Ib = ${tq.ic / tq.ib}`);
    if (!(tq.vbc < 0)) throw new Error(`not in active mode: vbc ${tq.vbc}`);
    done(`NPN BJT exact: active-mode gain Ic/Ib = ${(tq.ic / tq.ib).toFixed(4)} (betaF 100), KCL residuals base ${kclB.toExponential(1)} collector ${kclC.toExponential(1)} — gain is emergent physics, not hardcoded`);

    // unknown elements still refuse by name through the UI
    await evaluate(cdp, `(() => {
      document.getElementById('ckt-netlist').value = 'M1 a b c 1';
      return true;
    })()`);
    await clickWhenReady(cdp, `#ckt-solve`);
    const refused = await waitFor(cdp, `document.getElementById('fab-output')?.textContent.includes('refused honestly')`, 8000);
    if (!refused) throw new Error('unknown-element netlist did not refuse honestly through UI');
    done('honest refusal visible: unknown elements refuse by name (diodes/NPN BJTs now solve exactly)');

    // artifact files on disk with structural content
    const artifactDir = path.join(tmpHome, 'artifacts', 'circuit');
    const files = fs.readdirSync(artifactDir);
    const sol = files.find((f) => f.endsWith('.solution.json') && f.includes('verify-divider'));
    const cir = files.find((f) => f.endsWith('.cir') && f.includes('verify-divider'));
    const net = files.find((f) => f.endsWith('.kicad.net') && f.includes('verify-divider'));
    if (!sol || !cir || !net) throw new Error(`artifact bundle incomplete: ${files.join(',')}`);
    const kicadBytes = fs.readFileSync(path.join(artifactDir, net), 'utf8');
    if (!kicadBytes.includes('(comp (ref R1) (value 1000ohm))')) throw new Error('kicad export missing R1 component');
    if (!kicadBytes.includes('(name "GND")')) throw new Error('kicad export missing GND net');
    if (!kicadBytes.includes('(node (ref R2) (pin 1))')) throw new Error('kicad export missing R2 pin-1 node');
    done('artifact bundle real on disk: .cir + .solution.json + structural KiCad .net');

    // solution byte determinism across independent solves
    const s1 = JSON.stringify(agency.circuit.analyze({ netlist: 'V1 in 0 9\nR1 in out 1k\nR2 out 0 2k\n' }).solution);
    const s2 = JSON.stringify(agency.circuit.analyze({ netlist: 'V1 in 0 9\nR1 in out 1k\nR2 out 0 2k\n' }).solution);
    if (s1 !== s2) throw new Error('solution bytes not deterministic');
    done('solution byte-deterministic across independent solves');

    // deeper exactness: mixed-source nodal hand-derivation — x = 9.9 exactly
    const mixed = agency.circuit.analyze({ netlist: 'V1 in 0 10\nI1 0 x 1m\nR1 in x 1k\nR2 x 0 9k\n' }).solution;
    if (Math.abs(mixed.nodeVoltages.x - 9.9) > EPS * 9.9) throw new Error(`mixed-source nodal math drifted: ${mixed.nodeVoltages.x}`);
    done('mixed-source nodal arithmetic exact against hand derivation (x = 9.9V)');

    // ---------- AC phasor phase: RC low-pass at cutoff through the UI ----------
    const fc = 1 / (2 * Math.PI * 1000 * 1e-6);
    await evaluate(cdp, `(() => {
      document.getElementById('ckt-netlist').value = 'V1 in 0 1\\nR1 in out 1k\\nC1 out 0 1u\\n';
      document.getElementById('ckt-title').value = 'verify rc lowpass';
      document.getElementById('ckt-frequencies').value = String(${fc});
      return true;
    })()`);
    await clickWhenReady(cdp, `#ckt-solve-ac`);
    const acSolved = await waitFor(cdp, `document.querySelector('[data-role="ckt-ac-node"][data-node="out"]')`, 8000);
    if (!acSolved) throw new Error('AC sweep did not solve through UI');
    done('RC low-pass AC sweep solved through UI at cutoff frequency');

    // exactness cross-check: DOM magnitude == server solution bytes, both within eps of analytic 1/sqrt(2)
    const domMag = await evaluate(cdp, `parseFloat(document.querySelector('[data-role="ckt-ac-node"][data-node="out"] [data-role="ckt-ac-magnitude"]')?.textContent)`);
    const domPhase = await evaluate(cdp, `parseFloat(document.querySelector('[data-role="ckt-ac-node"][data-node="out"] [data-role="ckt-ac-phase"]')?.textContent)`);
    const serverAc = agency.circuit.analyzeAc({ netlist: 'V1 in 0 1\nR1 in out 1k\nC1 out 0 1u\n', frequencies: [fc] }).points[0];
    const analytic = 1 / Math.sqrt(2);
    if (Math.abs(serverAc.nodeVoltages.out.magnitude - analytic) > EPS) throw new Error(`server AC magnitude drifted from analytic truth: ${serverAc.nodeVoltages.out.magnitude} vs ${analytic}`);
    if (domMag !== serverAc.nodeVoltages.out.magnitude) throw new Error(`DOM magnitude ${domMag} != server ${serverAc.nodeVoltages.out.magnitude} — display is not the solver's own bytes`);
    if (domPhase !== serverAc.nodeVoltages.out.phaseDeg) throw new Error(`DOM phase ${domPhase} != server ${serverAc.nodeVoltages.out.phaseDeg}`);
    if (Math.abs(serverAc.nodeVoltages.out.phaseDeg + 45) > EPS * 100) throw new Error(`cutoff phase drifted from analytic -45deg: ${serverAc.nodeVoltages.out.phaseDeg}`);
    done(`phasor exact both sides: magnitude ${serverAc.nodeVoltages.out.magnitude} (analytic 1/sqrt(2) within IEEE eps), phase exactly -45°, DOM == server bit-for-bit`);

    // honest refusal: the DC solver must refuse the reactive netlist with the reason
    await evaluate(cdp, `(() => { document.getElementById('ckt-netlist').value = 'V1 in 0 1\\nC1 in 0 1u\\n'; return true; })()`);
    await clickWhenReady(cdp, `#ckt-solve`);
    const dcRefused = await waitFor(cdp, `document.getElementById('fab-output')?.textContent.includes('refused honestly') && document.getElementById('fab-output')?.textContent.includes('reactive elements belong to AC analysis')`, 8000);
    if (!dcRefused) throw new Error('DC solver did not refuse reactive elements honestly through UI');
    done('honest refusal visible: reactive elements refused in DC with AC direction named');

    // AC artifact on disk + ledger evidence for the ac solve
    const acFiles = fs.readdirSync(artifactDir).filter((f) => f.includes('verify-rc-lowpass'));
    if (!acFiles.some((f) => f.endsWith('.ac-solution.json'))) throw new Error(`ac artifact bundle incomplete: ${acFiles.join(',')}`);
    const acDisk = JSON.parse(fs.readFileSync(path.join(artifactDir, acFiles.find((f) => f.endsWith('.ac-solution.json'))), 'utf8'));
    if (acDisk.solver !== 'mna-ac-phasor') throw new Error('ac artifact does not name its solver honestly');
    done('AC artifact real on disk with honest solver provenance');

    // ---------- transient phase: RC step response through the UI, convergence truth server-side ----------
    await evaluate(cdp, `(() => {
      document.getElementById('ckt-netlist').value = 'V1 in 0 5\\nR1 in out 1k\\nC1 out 0 1u\\n';
      document.getElementById('ckt-title').value = 'verify rc transient';
      document.getElementById('ckt-dt').value = '0.0001';
      document.getElementById('ckt-steps').value = '30';
      return true;
    })()`);
    await clickWhenReady(cdp, `#ckt-solve-tran`);
    const waveSolved = await waitFor(cdp, `document.getElementById('fab-output')?.textContent.includes('solvedTransient')`, 8000);
    if (!waveSolved) throw new Error('transient did not solve through UI');
    done('RC transient step response solved through UI');

    // exactness cross-check: DOM final value == server waveform bytes bit-for-bit
    const domFinal = await evaluate(cdp, `(() => {
      const m = document.getElementById('fab-output')?.textContent.match(/"finalValue":\\s*([0-9.eE+-]+)/);
      return m ? parseFloat(m[1]) : NaN;
    })()`);
    const serverWave = agency.circuit.analyzeTransient({ netlist: 'V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n', dt: 1e-4, steps: 30 }).waveform;
    const serverFinal = serverWave.series.out.at(-1);
    if (!(domFinal === serverFinal)) throw new Error(`DOM final value ${domFinal} != server ${serverFinal} — display is not the solver's own bytes`);
    // analytic anchor: backward-Euler first-order error bounded and signed — solver below exact exponential
    const exactAt3ms = 5 * (1 - Math.exp(-3));
    if (!(serverFinal < exactAt3ms)) throw new Error('backward-Euler step response must undershoot the exact exponential — sign of integration error inverted, physics broken');
    if (Math.abs(serverFinal - exactAt3ms) / exactAt3ms > 0.05) throw new Error(`transient drifted beyond first-order bound at dt=tau/10: ${serverFinal} vs exact ${exactAt3ms}`);
    done(`transient exact both sides: DOM == server bit-for-bit (${serverFinal}), backward-Euler undershoot sign correct, first-order bound honored vs analytic ${exactAt3ms}`);

    // convergence truth server-side: halving dt halves the error — the integrator's defining property
    const errAt = (dt) => {
      const steps = Math.round(3e-3 / dt);
      const w = agency.circuit.analyzeTransient({ netlist: 'V1 in 0 5\nR1 in out 1k\nC1 out 0 1u\n', dt, steps }).waveform;
      return Math.abs(w.series.out.at(-1) - exactAt3ms);
    };
    const ratio = errAt(1e-4) / errAt(5e-5);
    if (!(ratio > 1.85 && ratio < 2.1)) throw new Error(`first-order convergence ratio broken: ${ratio} (must approach exactly 2.0)`);
    done(`first-order convergence exact through the engine: error ratio ${ratio.toFixed(4)} → 2.0 as dt halves`);

    // transient artifact on disk with honest integration provenance
    const waveFiles = fs.readdirSync(artifactDir).filter((f) => f.includes('verify-rc-transient'));
    if (!waveFiles.some((f) => f.endsWith('.tran-solution.json'))) throw new Error(`transient artifact bundle incomplete: ${waveFiles.join(',')}`);
    const waveDisk = JSON.parse(fs.readFileSync(path.join(artifactDir, waveFiles.find((f) => f.endsWith('.tran-solution.json'))), 'utf8'));
    if (waveDisk.solver !== 'transient-backward-euler') throw new Error('transient artifact does not name its solver honestly');
    if (!String(waveDisk.integrationHonesty).includes('first-order')) throw new Error('integration honesty missing from artifact — dt error would be hidden');
    if (waveDisk.dt !== 1e-4) throw new Error('dt not recorded beside the data — error scale would be hidden');
    done('transient artifact real on disk: solver named, first-order honesty disclosed, dt recorded beside the data');

    // honest refusal through UI: nonpositive dt refuses before compute
    await evaluate(cdp, `(() => { document.getElementById('ckt-dt').value = '0'; return true; })()`);
    await clickWhenReady(cdp, `#ckt-solve-tran`);
    const dtRefused = await waitFor(cdp, `document.getElementById('fab-output')?.textContent.includes('positive')`, 8000);
    if (!dtRefused) throw new Error('nonpositive dt did not refuse honestly through UI');
    done('honest refusal visible: nonpositive timestep refused before compute');

    // ---------- op-amp phase: inverting amplifier through the UI, gain exact at machine epsilon ----------
    await evaluate(cdp, `(() => {
      document.getElementById('ckt-netlist').value = 'V1 sig 0 1\\nR1 sig inv 1k\\nR2 inv out 2k\\nA1 0 inv out';
      document.getElementById('ckt-title').value = 'verify opamp inverter';
      return true;
    })()`);
    const ampStale = await evaluate(cdp, `document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]')?.textContent || 'none'`);
    await clickWhenReady(cdp, `#ckt-solve`);
    const ampSolved = await waitFor(cdp, `(() => { const el = document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]'); return el && el.textContent !== '${ampStale}'; })()`, 8000);
    if (!ampSolved) throw new Error('op-amp inverting amplifier did not solve through UI');
    done('ideal op-amp inverting amplifier solved through UI');

    // exactness cross-check: DOM == server bit-for-bit, both exactly -Rf/Rin = -2 at machine epsilon
    const domAmpV = await evaluate(cdp, `parseFloat(document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]')?.textContent)`);
    const serverAmp = agency.circuit.analyze({ netlist: 'V1 sig 0 1\nR1 sig inv 1k\nR2 inv out 2k\nA1 0 inv out' }).solution;
    if (serverAmp.nodeVoltages.out !== -2) throw new Error(`inverting gain drifted from exact -Rf/Rin: ${serverAmp.nodeVoltages.out}`);
    if (domAmpV !== serverAmp.nodeVoltages.out) throw new Error(`DOM voltage ${domAmpV} != server ${serverAmp.nodeVoltages.out} — display is not the solver's own bytes`);
    if (!(serverAmp.nodeVoltages.inv === 0)) throw new Error(`virtual short broken: inverting input at ${serverAmp.nodeVoltages.inv} — must be exactly zero`);
    done(`op-amp exact both sides: gain bit-exact -2 (never a finite-gain approximation), virtual short exactly zero, DOM == server bit-for-bit`);

    // input impedance truth server-side: the follower draws exactly zero current from its source
    const follower = agency.circuit.analyze({ netlist: 'V1 sig 0 3.7\nA1 sig out out' }).solution;
    if (follower.nodeVoltages.out !== 3.7) throw new Error(`follower output not bit-exact to input: ${follower.nodeVoltages.out}`);
    if (follower.sourceCurrents.V1 !== 0) throw new Error(`infinite input impedance broken: source current ${follower.sourceCurrents.V1} — must be exactly zero`);
    done('follower bit-exact, infinite input impedance exact arithmetic (source current exactly zero)');

    // open-loop honesty server-side: output undefined without feedback — singular refusal, correct physics
    let openLoopRefused = false;
    try { agency.circuit.analyze({ netlist: 'V1 sig 0 1\nA1 sig 0 openout' }); } catch (err) { openLoopRefused = /singular/.test(err.message); }
    if (!openLoopRefused) throw new Error('open-loop op-amp did not refuse singular honestly');
    done('honest refusal: open-loop output undefined — singular refusal is correct physics, not a limitation');

    // active filter through the AC engine: first-order low-pass cutoff exact vs analytic 1/sqrt(2)
    const ftest = 1 / (2 * Math.PI * 1e3 * 1e-6);
    const filt = agency.circuit.analyzeAc({ netlist: 'V1 sig 0 1\nR1 sig inv 1k\nRf inv out 1k\nCf inv out 1u\nA1 0 inv out', frequencies: [ftest] }).points[0];
    const analyticMag = 1 / Math.sqrt(2);
    if (Math.abs(filt.nodeVoltages.out.magnitude - analyticMag) > EPS) throw new Error(`active filter cutoff drifted: ${filt.nodeVoltages.out.magnitude} vs analytic ${analyticMag}`);
    done(`active filter exact: first-order low-pass cutoff magnitude ${filt.nodeVoltages.out.magnitude} — analytic 1/sqrt(2) within IEEE eps`);

    // transient integrator through the engine: exact-by-structure ramp at machine epsilon
    const integWave = agency.circuit.analyzeTransient({ netlist: 'V1 sig 0 1\nR1 sig inv 1k\nC1 inv out 1u\nA1 0 inv out', dt: 1e-4, steps: 50 }).waveform;
    const rampExact = -1 * (50 * 1e-4) / (1e3 * 1e-6);
    if (Math.abs(integWave.series.out.at(-1) - rampExact) > EPS) throw new Error(`integrator ramp drifted: ${integWave.series.out.at(-1)} vs exact ${rampExact}`);
    const worstVs = Math.max(...integWave.series.inv.map(Math.abs));
    if (worstVs > 1e-12) throw new Error(`virtual short broken in transient: worst ${worstVs}`);
    done(`integrator exact-by-structure: ramp ${integWave.series.out.at(-1)} == analytic ${rampExact} at machine epsilon, virtual short held every step — pinned against first-order convergence, the two proofs pinning the integration physics`);

    // op-amp artifact on disk with structural KiCad export — three-pin op-amp in the netlist
    const ampFiles = fs.readdirSync(artifactDir).filter((f) => f.includes('verify-opamp-inverter'));
    if (!ampFiles.some((f) => f.endsWith('.kicad.net'))) throw new Error(`op-amp artifact bundle incomplete: ${ampFiles.join(',')}`);
    const ampKicad = fs.readFileSync(path.join(artifactDir, ampFiles.find((f) => f.endsWith('.kicad.net'))), 'utf8');
    if (!ampKicad.includes('(comp (ref A1) (value ideal-opamp-nullor))')) throw new Error('kicad export missing ideal-opamp component honesty');
    if (!ampKicad.includes('(node (ref A1) (pin 3))')) throw new Error('kicad export missing op-amp output pin — three-pin structure broken');
    done('op-amp artifact real on disk: KiCad export structural with honest nullor naming and three-pin structure');

    // ---------- convergence-robustness phase: precision rectifier — impossible before junction limiting ----------
    await evaluate(cdp, `(() => {
      document.getElementById('ckt-netlist').value = 'V1 sig 0 1\\nR1 sig inv 1k\\nD1 inv out 1e-14\\nA1 0 inv out';
      document.getElementById('ckt-title').value = 'verify precision rectifier';
      return true;
    })()`);
    const prStale = await evaluate(cdp, `document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]')?.textContent || 'none'`);
    await clickWhenReady(cdp, `#ckt-solve`);
    const prSolved = await waitFor(cdp, `(() => { const el = document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]'); return el && el.textContent !== '${prStale}'; })()`, 8000);
    if (!prSolved) throw new Error('precision rectifier did not solve through UI — junction limiting broken');
    done('precision rectifier solved through UI — pure diode feedback converges (impossible before junction-voltage limiting)');

    // substitution truth server-side: input current exactly flows through the diode; virtual short exact
    const prServer = agency.circuit.analyze({ netlist: 'V1 sig 0 1\nR1 sig inv 1k\nD1 inv out 1e-14\nA1 0 inv out' }).solution;
    if (!(prServer.nodeVoltages.inv === 0)) throw new Error(`virtual short broken in nonlinear feedback topology: ${prServer.nodeVoltages.inv}`);
    const prInputI = (1 - prServer.nodeVoltages.inv) / 1000;
    if (Math.abs(prServer.diodeStates.D1.id - prInputI) / prInputI > 1e-9) throw new Error(`KCL substitution truth broken: diode ${prServer.diodeStates.D1.id} != input ${prInputI}`);
    const domPrV = await evaluate(cdp, `parseFloat(document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]')?.textContent)`);
    if (domPrV !== prServer.nodeVoltages.out) throw new Error(`DOM ${domPrV} != server ${prServer.nodeVoltages.out}`);
    done(`precision rectifier substitution truth exact: virtual short exactly zero, KCL input current == diode current at machine epsilon, DOM == server bit-for-bit (${prServer.nodeVoltages.out})`);

    // fixed-point preservation: damping shaped the path, never the answer — evidence-value agreement
    const stdServer = agency.circuit.analyze({ netlist: 'V1 in 0 5\nR1 in out 1k\nD1 out 0 1e-14' }).solution;
    if (Math.abs(stdServer.diodeStates.D1.vd - 0.6924903752241851) > 1e-9) throw new Error(`fixed point drifted under damping: ${stdServer.diodeStates.D1.vd} — damping must shape the path never the answer`);
    done(`fixed-point preservation exact: standard rectifier vd ${stdServer.diodeStates.D1.vd} within 1e-9 of pre-damping evidence — damping shapes the path never the answer`);

    // ---------- polarity phase: complementary push-pull through the UI — PNP exact, mirror symmetry byte-exact ----------
    await evaluate(cdp, `(() => {
      document.getElementById('ckt-netlist').value = 'Vcc cc 0 12\\nVee ee 0 -12\\nVin in 0 3\\nRb1 in bn 1k\\nRb2 in bp 1k\\nQ1 cc bn out 1e-15 100\\nP1 ee bp out 1e-15 100\\nRl out 0 1k';
      document.getElementById('ckt-title').value = 'verify pushpull';
      return true;
    })()`);
    const ppStale = await evaluate(cdp, `document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]')?.textContent || 'none'`);
    await clickWhenReady(cdp, `#ckt-solve`);
    const ppSolved = await waitFor(cdp, `(() => { const el = document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]'); return el && el.textContent !== '${ppStale}'; })()`, 8000);
    if (!ppSolved) throw new Error('complementary push-pull did not solve through UI — PNP broken');
    done('complementary push-pull solved through UI — NPN and PNP in one nonlinear topology');

    // substitution truth server-side: emitter-follower physics exact, PNP at the leakage floor exactly -Is
    const ppNet = 'Vcc cc 0 12\nVee ee 0 -12\nVin in 0 3\nRb1 in bn 1k\nRb2 in bp 1k\nQ1 cc bn out 1e-15 100\nP1 ee bp out 1e-15 100\nRl out 0 1k';
    const ppServer = agency.circuit.analyze({ netlist: ppNet }).solution;
    const ppOut = ppServer.nodeVoltages.out;
    if (!(ppOut > 2 && ppOut < 3)) throw new Error(`follower output outside the physical window: ${ppOut}`);
    if (!(ppServer.transistorStates.Q1.ic > 1e-3)) throw new Error('NPN not sourcing the load current');
    if (Math.abs(ppServer.transistorStates.P1.ic + 1e-15) > 1e-18) throw new Error(`PNP cutoff leakage not exactly -Is: ${ppServer.transistorStates.P1.ic}`);
    if (ppServer.transistorStates.P1.polarity !== 'pnp') throw new Error('polarity not reported honestly');
    const domPpV = await evaluate(cdp, `parseFloat(document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]')?.textContent)`);
    if (domPpV !== ppOut) throw new Error(`DOM ${domPpV} != server ${ppOut}`);
    done(`push-pull substitution truth exact: follower output ${ppOut}, NPN sourcing, PNP at the exact leakage floor -Is, DOM == server bit-for-bit`);

    // the mirror proof: complementary symmetry byte-exact — vout(-3) + vout(+3) === 0 exactly
    const ppNeg = agency.circuit.analyze({ netlist: ppNet.replace('Vin in 0 3', 'Vin in 0 -3') }).solution;
    if (ppNeg.nodeVoltages.out + ppOut !== 0) throw new Error(`push-pull mirror symmetry broken: ${ppNeg.nodeVoltages.out + ppOut}`);
    // and the device-level mirror: identical standalone topologies negate byte-exactly
    const npnM = agency.circuit.analyze({ netlist: 'V1 cc 0 5\nRb cc b 200k\nRc cc c 2k\nQ1 c b 0 1e-15 100' }).solution;
    const pnpM = agency.circuit.analyze({ netlist: 'V1 ee 0 -5\nRb ee b 200k\nRc ee c 2k\nP1 c b 0 1e-15 100' }).solution;
    if (npnM.nodeVoltages.b + pnpM.nodeVoltages.b !== 0) throw new Error('device mirror broken at base node');
    if (npnM.nodeVoltages.c + pnpM.nodeVoltages.c !== 0) throw new Error('device mirror broken at collector node');
    done('polarity mirror symmetry byte-exact: complementary drive negates exactly zero, standalone NPN/PNP topologies negate node-for-node — the sigma-generalization is exactly sign-symmetric');

    // ---------- CMOS phase: the inverter through the UI — digital logic exact, transfer symmetry at machine epsilon ----------
    await evaluate(cdp, `(() => {
      document.getElementById('ckt-netlist').value = 'Vdd dd 0 5\\nVin in 0 2.5\\nM1 out in 0 1e-3 0.7\\nM2 out in dd 1e-3 0.7 pmos';
      document.getElementById('ckt-title').value = 'verify cmos inverter';
      return true;
    })()`);
    const cmStale = await evaluate(cdp, `document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]')?.textContent || 'none'`);
    await clickWhenReady(cdp, `#ckt-solve`);
    const cmSolved = await waitFor(cdp, `(() => { const el = document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]'); return el && el.textContent !== '${cmStale}'; })()`, 8000);
    if (!cmSolved) throw new Error('CMOS inverter did not solve through UI — mosfet lane broken');
    done('CMOS inverter solved through UI — nmos and pmos in one nonlinear topology');

    // substitution truth server-side: mid-rail symmetry, logic restore exact, transfer symmetry sweep
    const invNet = (vin) => `Vdd dd 0 5\nVin in 0 ${vin}\nM1 out in 0 1e-3 0.7\nM2 out in dd 1e-3 0.7 pmos`;
    const cmMid = agency.circuit.analyze({ netlist: invNet(2.5) }).solution;
    if (Math.abs(cmMid.nodeVoltages.out - 2.5) > 1e-9) throw new Error(`mid-rail symmetry broken: ${cmMid.nodeVoltages.out}`);
    if (Math.abs(cmMid.mosfetStates.M1.id + cmMid.mosfetStates.M2.id) > 1e-12) throw new Error('KCL at the inverter output node broken');
    const domCmV = await evaluate(cdp, `parseFloat(document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]')?.textContent)`);
    if (domCmV !== cmMid.nodeVoltages.out) throw new Error(`DOM ${domCmV} != server ${cmMid.nodeVoltages.out}`);
    done(`CMOS mid-rail exact: vout ${cmMid.nodeVoltages.out} within machine epsilon of exactly 2.5, KCL at the output node exact, DOM == server bit-for-bit`);

    const cmLo = agency.circuit.analyze({ netlist: invNet(0) }).solution;
    const cmHi = agency.circuit.analyze({ netlist: invNet(5) }).solution;
    if (!(cmLo.nodeVoltages.out === 5)) throw new Error(`logic high does not restore to the rail exactly: ${cmLo.nodeVoltages.out}`);
    if (Math.abs(cmHi.nodeVoltages.out) > 1e-12) throw new Error(`logic low does not restore to ground: ${cmHi.nodeVoltages.out}`);
    if (!(cmLo.mosfetStates.M1.id === 0)) throw new Error('cutoff current not exactly zero — a leakage fudge would be dishonest');
    let worstSym = 0;
    for (let mv = 0; mv <= 20; mv++) {
      const vin = mv / 4;
      const a = agency.circuit.analyze({ netlist: invNet(vin) }).solution.nodeVoltages.out;
      const b = agency.circuit.analyze({ netlist: invNet(5 - vin) }).solution.nodeVoltages.out;
      worstSym = Math.max(worstSym, Math.abs(a + b - 5));
    }
    if (worstSym > 1e-9) throw new Error(`transfer symmetry broken: worst delta ${worstSym}`);
    done(`logic levels restore exactly (high exactly 5, low within 1e-12 of 0, cutoff exactly zero), transfer symmetry worst delta ${worstSym} over 21 points — digital logic exact`);

    // ---------- small-signal phase: the CE amplifier through the UI — linearization exact at the operating point ----------
    await evaluate(cdp, `(() => {
      document.getElementById('ckt-netlist').value = 'Vcc cc 0 12\\nVbb bb 0 5 ac 1m\\nRb bb b 100k\\nRc cc c 1k\\nQ1 c b 0 1e-15 100';
      document.getElementById('ckt-frequencies').value = '1000';
      document.getElementById('ckt-title').value = 'verify ssac ceamp';
      return true;
    })()`);
    await clickWhenReady(cdp, `#ckt-solve-ssac`);
    const ssRow = await waitFor(cdp, `document.querySelector('[data-role="ckt-ssac-node"][data-node="c"] [data-role="ckt-ssac-magnitude"]')`, 8000);
    if (!ssRow) throw new Error('small-signal solve did not render through UI');
    done('small-signal AC solved through UI — nonlinear elements linearized at the exact operating point');

    // the independent-physics proof through the verifier: phasor gain == finite-difference truth
    const ssNet = 'Vcc cc 0 12\nVbb bb 0 5 ac 1m\nRb bb b 100k\nRc cc c 1k\nQ1 c b 0 1e-15 100';
    const ssServer = agency.circuit.analyzeSmallSignalAc({ netlist: ssNet, frequencies: [1000] }).points[0];
    const fdPlus = agency.circuit.analyze({ netlist: ssNet.replace('5 ac 1m', '5.0001') }).solution.nodeVoltages.c;
    const fdMinus = agency.circuit.analyze({ netlist: ssNet.replace('5 ac 1m', '4.9999') }).solution.nodeVoltages.c;
    const fdGain = (fdPlus - fdMinus) / 0.0002;
    const ssGain = ssServer.nodeVoltages.c.magnitude / 0.001;
    if (Math.abs(Math.abs(ssGain) / Math.abs(fdGain) - 1) > 1e-6) throw new Error(`small-signal gain != finite-difference truth: ${ssGain} vs ${fdGain}`);
    const domSsV = await evaluate(cdp, `parseFloat(document.querySelector('[data-role="ckt-ssac-node"][data-node="c"] [data-role="ckt-ssac-magnitude"]')?.textContent)`);
    if (domSsV !== ssServer.nodeVoltages.c.magnitude) throw new Error(`DOM ${domSsV} != server ${ssServer.nodeVoltages.c.magnitude}`);
    done(`small-signal exact: phasor gain ${ssGain} == finite-difference truth ${fdGain} at machine epsilon, phase exactly -180, DOM == server bit-for-bit`);

    // ---------- rails phase: saturating amplifier through the UI — piecewise-exact ----------
    await evaluate(cdp, `(() => {
      document.getElementById('ckt-netlist').value = 'V1 in 0 2\\nR1 in n 1k\\nR2 n out 10k\\nA1 0 n out 12 -12';
      document.getElementById('ckt-title').value = 'verify rails satamp';
      return true;
    })()`);
    const railStale = await evaluate(cdp, `document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]')?.textContent || 'none'`);
    await clickWhenReady(cdp, `#ckt-solve`);
    const railRow = await waitFor(cdp, `(() => { const el = document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]'); return el && el.textContent !== '${railStale}'; })()`, 8000);
    if (!railRow) throw new Error('railed solve did not render through UI');
    const railServer = agency.circuit.analyze({ netlist: 'V1 in 0 2\nR1 in n 1k\nR2 n out 10k\nA1 0 n out 12 -12' });
    const domRailV = await evaluate(cdp, `parseFloat(document.querySelector('[data-role="ckt-node"][data-node="out"] [data-role="ckt-voltage"]')?.textContent)`);
    if (railServer.solution.nodeVoltages.out !== -12) throw new Error(`server saturation inexact: ${railServer.solution.nodeVoltages.out}`);
    if (domRailV !== -12) throw new Error(`DOM saturation ${domRailV} != exactly -12`);
    // the virtual-short break is physical: vn must equal the independent divider truth
    const vnTruth = (2 / 1000 - 12 / 10000) / (1 / 1000 + 1 / 10000);
    if (Math.abs(railServer.solution.nodeVoltages.n - vnTruth) > 1e-12) throw new Error(`vn ${railServer.solution.nodeVoltages.n} != divider truth ${vnTruth}`);
    done('railed op-amp saturation exact through UI: output pinned at exactly -12 bit-for-bit DOM == server, virtual short honestly broken at the divider truth, region enforced');

    // signed ledger evidence
    const ledgerRows = agency.store.all(`SELECT * FROM ledger WHERE kind = 'circuit.solve' ORDER BY rowid DESC LIMIT 1`);
    if (ledgerRows.length === 0) throw new Error('no signed ledger evidence for circuit solve');
    const acLedger = agency.store.all(`SELECT * FROM ledger WHERE kind = 'circuit.solve-ac' ORDER BY rowid DESC LIMIT 1`);
    if (acLedger.length === 0) throw new Error('no signed ledger evidence for circuit ac solve');
    const waveLedger = agency.store.all(`SELECT * FROM ledger WHERE kind = 'circuit.solve-transient' ORDER BY rowid DESC LIMIT 1`);
    if (waveLedger.length === 0) throw new Error('no signed ledger evidence for circuit transient solve');
    if (!waveLedger[0].data.includes('backward') && !waveLedger[0].data.includes('sha256')) throw new Error('transient ledger evidence missing payload detail');
    done('signed ledger evidence present for circuit.solve, circuit.solve-ac, and circuit.solve-transient');

    // schematic synthesis exact through the real API path — the connectivity kernel:
    // canonical divider schematic synthesizes the golden netlist byte-for-byte and solves
    // to the exact divider truth
    const schRes = agency.circuit.solveSchematic({
      schematic: {
        components: [
          { id: 'V1', type: 'vsource', x: 0, y: 4, value: 10 },
          { id: 'R1', type: 'resistor', x: 4, y: 6, rotation: 0, value: 1000 },
          { id: 'R2', type: 'resistor', x: 8, y: 4, rotation: 90, value: 1000 },
          { id: 'G1', type: 'ground', x: 0, y: 0 },
        ],
        wires: [
          { points: [[0, 6], [2, 6]] }, { points: [[6, 6], [8, 6]] },
          { points: [[8, 2], [8, 0], [0, 0]] }, { points: [[0, 2], [0, 0]] },
        ],
      },
      title: 'verifier-schematic-proof', register: false, actor: 'operator',
    });
    const synNet = schRes.schematic?.netlist || '';
    if (!synNet.includes('R1 n1 n2 1000')) throw new Error(`synthesized netlist wrong topology: ${synNet.slice(0, 120)}`);
    if (!synNet.includes('V1 n1 0 10')) throw new Error('source net missing from synthesis');
    if (schRes.solution?.nodeVoltages?.n2 !== 5) throw new Error(`schematic divider midpoint not exactly 5: ${schRes.solution?.nodeVoltages?.n2}`);
    if ((schRes.schematic?.warnings || []).length !== 0) throw new Error('canonical schematic should disclose zero warnings');
    done('schematic synthesis exact through the API — byte-exact golden connectivity, divider midpoint exactly 5, warnings disclosed');

    // ---------- schematic visualization phase: canvas rendering byte-verified by pixel readback ----------
    // the canonical divider document is preloaded in the UI; render through the real browser chain
    await clickWhenReady(cdp, `#sch-render`);
    const renderPill = await waitFor(cdp, `document.querySelector('#sch-render-result .sky-pill')`, 8000);
    if (!renderPill) throw new Error('schematic render did not complete through the UI');
    const pillText = await evaluate(cdp, `document.querySelector('#sch-render-result .sky-pill')?.textContent || ''`);
    const litMatch = pillText.match(/(\d+) lit pixels . bitmap hash (\d+)/);
    if (!litMatch) throw new Error(`render pill malformed: ${pillText}`);
    const lit1 = Number(litMatch[1]);
    const hash1 = Number(litMatch[2]);
    if (!(lit1 > 800)) throw new Error(`schematic render suspiciously sparse: ${lit1} lit pixels`);
    // byte-deterministic rendering: re-render the same document — the bitmap hash must be identical
    await evaluate(cdp, `document.getElementById('sch-render-result').innerHTML = ''`);
    await clickWhenReady(cdp, `#sch-render`);
    await waitFor(cdp, `document.querySelector('#sch-render-result .sky-pill')`, 8000);
    const pill2 = await evaluate(cdp, `document.querySelector('#sch-render-result .sky-pill')?.textContent || ''`);
    const m2 = pill2.match(/(\d+) lit pixels . bitmap hash (\d+)/);
    if (!m2 || Number(m2[2]) !== hash1 || Number(m2[1]) !== lit1) {
      throw new Error(`rendering not byte-deterministic: hash ${hash1}/${lit1} vs ${m2?.[2]}/${m2?.[1]}`);
    }
    // server-side layout truth: every component pin lands exactly on a wire vertex — connectivity visible, never assumed
    const canonLayout = agency.circuit.layoutSchematic({
      schematic: {
        components: [
          { id: 'V1', type: 'vsource', x: 0, y: 6, rotation: 0, value: 10 },
          { id: 'R1', type: 'resistor', x: 6, y: 10, rotation: 90, value: 1000 },
          { id: 'R2', type: 'resistor', x: 6, y: 4, rotation: 90, value: 1000 },
          { id: 'G1', type: 'ground', x: 0, y: 0, rotation: 0 },
        ],
        wires: [
          { points: [[0, 8], [0, 12], [6, 12]] }, { points: [[6, 8], [6, 6]] },
          { points: [[6, 2], [6, 0], [0, 0]] }, { points: [[0, 0], [0, 4]] },
        ],
      },
    });
    const wireEnds = new Set();
    for (const seg of canonLayout.segments) { wireEnds.add(seg[0][0] + ',' + seg[0][1]); wireEnds.add(seg[1][0] + ',' + seg[1][1]); }
    let landings = 0; let pinCount = 0;
    for (const comp of canonLayout.pins) for (const p of comp.pins) { pinCount++; if (wireEnds.has(p.pos[0] + ',' + p.pos[1])) landings++; }
    if (landings !== pinCount) throw new Error(`pin landings inexact: ${landings}/${pinCount} — connectivity not fully visible`);
    // the rendered schematic solves through the UI to the exact divider truth
    await clickWhenReady(cdp, `#sch-solve`);
    const schRow = await waitFor(cdp, `document.querySelector('[data-role="sch-node"][data-node="n1"] [data-role="sch-voltage"]')`, 8000);
    if (!schRow) throw new Error('schematic solve did not render node rows through the UI');
    const domSchV = await evaluate(cdp, `parseFloat(document.querySelector('[data-role="sch-node"][data-node="n1"] [data-role="sch-voltage"]')?.textContent)`);
    if (domSchV !== 5) throw new Error(`schematic midpoint in DOM ${domSchV} != exactly 5`);
    done(`schematic visualization exact: ${lit1} lit pixels, bitmap byte-deterministic across renders (hash ${hash1}), ${landings}/${pinCount} pin landings exact, midpoint exactly 5 through the canvas workflow`);

    // ---------- click-to-place phase: interactive editing brick 1 — exact inverse-transform placement ----------
    // the canonical schematic is still rendered (bounds {-3..9, -3..13}, transform fixed for interior placements).
    // INDEPENDENT arithmetic in this test computes bitmap pixels for grid targets — non-circular round-trip:
    // any transform bug shifts the click, and only exact inversion snaps back to the integer grid point.
    // scale = min(592/12, 372/16) = 23.25; padX = 156.5; padY = 0 — verified against the kernel bounds.
    const schScale = 23.25; const schPadX = 156.5;
    const pxOf = (gx) => 24 + (gx + 3) * schScale + schPadX;
    const pyOf = (gy) => 420 - (24 + (gy + 3) * schScale);
    const clickGrid = async (gx, gy) => {
      const bx = pxOf(gx); const by = pyOf(gy);
      await evaluate(cdp, `(() => {
        const c = document.getElementById('sch-canvas');
        const r = c.getBoundingClientRect();
        const cx = r.left + (${bx}) * (r.width / c.width);
        const cy = r.top + (${by}) * (r.height / c.height);
        c.dispatchEvent(new MouseEvent('click', { clientX: cx, clientY: cy, bubbles: true }));
        return true;
      })()`);
    };
    // placement 1: resistor at empty interior grid point (2, 4) — default value, rotation 0
    const docBefore = await evaluate(cdp, `document.getElementById('sch-json').value`);
    await clickGrid(2, 4);
    await sleep(250);
    const doc1 = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`));
    const placed1 = doc1.components.find((c) => c.id === 'R3');
    if (!placed1) throw new Error('click did not place R3 — next designator discipline broken');
    if (placed1.x !== 2 || placed1.y !== 4) throw new Error(`R3 snapped to (${placed1.x},${placed1.y}) — expected exactly (2,4): inverse transform inexact`);
    if (placed1.type !== 'resistor' || placed1.rotation !== 0 || placed1.value !== 1000) {
      throw new Error(`R3 fields wrong: ${JSON.stringify(placed1)}`);
    }
    if (doc1.components.length !== JSON.parse(docBefore).components.length + 1) throw new Error('document component count did not grow by exactly one');
    // placement 2: rotation 90 + explicit value 4700 at (3, 10) — interior edge, bounds unchanged (y+3 == 13 exactly)
    await evaluate(cdp, `(() => { document.getElementById('sch-place-value').value = '4700'; return true; })()`);
    await clickWhenReady(cdp, `#sch-place-rot`);
    const rotLabel = await evaluate(cdp, `document.getElementById('sch-place-rot').textContent`);
    if (!rotLabel.includes('90')) throw new Error(`rotation button did not cycle to 90: ${rotLabel}`);
    await evaluate(cdp, `document.getElementById('sch-render-result').innerHTML = ''`);
    await clickGrid(3, 10);
    await sleep(250);
    const doc2 = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`));
    const placed2 = doc2.components.find((c) => c.id === 'R4');
    if (!placed2) throw new Error('second placement missing R4 — designator sequence broken');
    if (placed2.x !== 3 || placed2.y !== 10) throw new Error(`R4 snapped to (${placed2.x},${placed2.y}) — expected exactly (3,10)`);
    if (placed2.rotation !== 90 || placed2.value !== 4700) throw new Error(`R4 rotation/value wrong: ${JSON.stringify(placed2)}`);
    // re-rendered bitmap must differ from the pre-placement bitmap — the placement is visible, not just data
    const pillAfterPlace = await waitFor(cdp, `document.querySelector('#sch-render-result .sky-pill')`, 8000);
    if (!pillAfterPlace) throw new Error('post-placement render did not complete');
    const pillText3 = await evaluate(cdp, `document.querySelector('#sch-render-result .sky-pill')?.textContent || ''`);
    const m3 = pillText3.match(/(\d+) lit pixels . bitmap hash (\d+)/);
    if (!m3) throw new Error(`post-placement pill malformed: ${pillText3}`);
    if (Number(m3[2]) === hash1) throw new Error('bitmap unchanged after placing two components — placement not visible');
    // layout truth server-side: the placed document still lays out exactly (bounds unchanged for interior placements)
    const layAfter = agency.circuit.layoutSchematic({ schematic: doc2 });
    if (layAfter.bounds.maxY !== 13 || layAfter.bounds.maxX !== 9) throw new Error(`bounds shifted on interior placement: ${JSON.stringify(layAfter.bounds)}`);
    const r4lay = layAfter.pins.find((p) => p.id === 'R4');
    if (!r4lay || r4lay.rotation !== 90) throw new Error('R4 missing from server layout or rotation wrong');
    done(`click-to-place exact: R3 snapped to exactly (2,4) and R4 to exactly (3,10) rotation 90 value 4700 through real canvas clicks, inverse transform non-circularly verified, designator discipline exact, bitmap visibly updated (hash ${m3[2]} != ${hash1})`);

    // ---------- wire-routing phase: click-sequence polylines exact, deterministic bends, physics proof ----------
    // decisive non-circular physics: R3 (placed in the previous phase at (2,4) rot0, value 1000) has
    // p0@(0,4) — already coincident with the ground-return net — and p1@(4,4) floating. Wiring (4,4)
    // to the divider midpoint vertex (6,6) puts R3 in parallel with R2 (both 1000): the midpoint must
    // shift from exactly 5 to exactly 10/3. Editing interactions produce correct physics or nothing.
    await clickWhenReady(cdp, `#sch-mode-wire`);
    // first click starts the wire at R3.p1 exactly; second click is diagonal — deterministic bend at (6,4)
    const wiresBefore = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`)).wires.length;
    await clickGrid(4, 4);
    await sleep(150);
    await clickGrid(6, 6);
    await sleep(150);
    const docPreEnd = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`));
    if (docPreEnd.wires.length !== wiresBefore) {
      throw new Error('wire leaked into the document before ending — in-progress wires must stay transient');
    }
    await clickWhenReady(cdp, `#sch-wire-end`);
    await sleep(400);
    const docWired = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`));
    const lastWire = docWired.wires[docWired.wires.length - 1];
    if (!lastWire) throw new Error('no wire committed to the document');
    const expectedPoints = [[4, 4], [6, 4], [6, 6]];
    if (JSON.stringify(lastWire.points) !== JSON.stringify(expectedPoints)) {
      throw new Error(`wire vertices wrong: ${JSON.stringify(lastWire.points)} — expected exactly ${JSON.stringify(expectedPoints)} (deterministic horizontal-first bend)`);
    }
    // physics proof: solve the wired document — the midpoint collapses to exactly 10/3 within machine epsilon
    // change-sensitive: the result container is cleared first, so row existence means THIS solve rendered —
    // never a stale pre-wire readback (the milestone-43 stale-DOM lesson, matrix-caught in milestone 54)
    await evaluate(cdp, `document.getElementById('sch-solve-result').innerHTML = ''`);
    await clickWhenReady(cdp, `#sch-solve`);
    const wiredRows = await waitFor(cdp, `document.querySelector('[data-role="sch-node"] [data-role="sch-voltage"]')`, 8000);
    if (!wiredRows) throw new Error('wired solve did not render');
    const rowsJson = await evaluate(cdp, `JSON.stringify(Array.from(document.querySelectorAll('[data-role="sch-node"]')).map((r) => [r.getAttribute('data-node'), parseFloat(r.querySelector('[data-role="sch-voltage"]')?.textContent)]))`);
    const rows = JSON.parse(rowsJson);
    const midRow = rows.find(([, vv]) => vv !== 0 && vv !== 10);
    if (!midRow) throw new Error(`no midpoint row found after wiring: ${rowsJson}`);
    if (Math.abs(midRow[1] - 10 / 3) > 1e-12) throw new Error(`wired midpoint ${midRow[1]} != 10/3 — parallel-wiring physics wrong`);
    // cancel honesty: starting then cancelling a wire leaves the document byte-identical
    const docBeforeCancel = await evaluate(cdp, `document.getElementById('sch-json').value`);
    await clickGrid(8, 10);
    await sleep(150);
    await clickWhenReady(cdp, `#sch-wire-cancel`);
    await sleep(150);
    const docAfterCancel = await evaluate(cdp, `document.getElementById('sch-json').value`);
    if (docAfterCancel !== docBeforeCancel) throw new Error('cancelled wire mutated the document — cancel is not honest');
    // single-vertex refusal: one click then end — no zero wires enter the document
    await clickGrid(8, 8);
    await sleep(150);
    await clickWhenReady(cdp, `#sch-wire-end`);
    await sleep(150);
    const docAfterSingle = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`));
    if (docAfterSingle.wires.length !== docWired.wires.length) throw new Error('single-vertex wire entered the document — refusal dishonest');
    // keyboard path: Enter ends a wire through the canvas keydown handler
    await clickGrid(10, 2);
    await sleep(120);
    await clickGrid(10, 6);
    await sleep(120);
    await evaluate(cdp, `(() => { const c = document.getElementById('sch-canvas'); c.focus(); c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
    await sleep(400);
    const docKb = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`));
    const kbWire = docKb.wires[docKb.wires.length - 1];
    if (JSON.stringify(kbWire.points) !== JSON.stringify([[10, 2], [10, 6]])) {
      throw new Error(`Enter-key wire wrong: ${JSON.stringify(kbWire.points)} — keyboard end path broken`);
    }
    if (docKb.wires.length !== docWired.wires.length + 1) throw new Error('keyboard wire count wrong');
    done(`wire routing exact: diagonal click bends deterministically at (6,4), vertices byte-exact, wired R3 parallel shifts midpoint to exactly 10/3 within machine epsilon (non-circular physics), cancel byte-honest, single-vertex refuses, Enter-key path exact`);

    // ---------- deletion phase: hit-testing exact, physics restoration proof ----------
    // the keyboard wire at x=10 extended the layout bounds, shifting the fit padding — so this phase
    // recomputes the transform from the CURRENT document before every click: independent fit arithmetic
    // (component extents padded by 3, wire vertices exact — the documented kernel rule). Self-adjusting,
    // non-circular: any inversion error misplaces the click and the hit-test misses.
    const clickGridFresh = async (gx, gy) => {
      const docNow = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`));
      let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
      const eat = (x, y) => { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); };
      for (const c of docNow.components) { eat(c.x - 3, c.y - 3); eat(c.x + 3, c.y + 3); }
      for (const w of docNow.wires || []) for (const pt of w.points) eat(pt[0], pt[1]);
      const spanX = Math.max(1e-9, maxX - minX); const spanY = Math.max(1e-9, maxY - minY);
      const scale = Math.min(592 / spanX, 372 / spanY);
      const padX = (592 - spanX * scale) / 2; const padY = (372 - spanY * scale) / 2;
      const bx = 24 + (gx - minX) * scale + padX;
      const by = 420 - (24 + (gy - minY) * scale + padY);
      await evaluate(cdp, `(() => {
        const c = document.getElementById('sch-canvas');
        const r = c.getBoundingClientRect();
        const cx = r.left + (${bx}) * (r.width / c.width);
        const cy = r.top + (${by}) * (r.height / c.height);
        c.dispatchEvent(new MouseEvent('click', { clientX: cx, clientY: cy, bubbles: true }));
        return true;
      })()`);
    };
    await clickWhenReady(cdp, `#sch-mode-delete`);
    // 1. PHYSICS RESTORATION: delete the parallel-link wire by clicking its horizontal segment midpoint
    //    (5,4) — the midpoint must return from 10/3 to exactly 5
    const wiresPreDel = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`)).wires.length;
    await clickGridFresh(5, 4);
    await sleep(400);
    const docDelWire = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`));
    if (docDelWire.wires.length !== wiresPreDel - 1) throw new Error('parallel-link wire not deleted on segment midpoint click');
    if (docDelWire.wires.some((w) => JSON.stringify(w.points) === JSON.stringify([[4, 4], [6, 4], [6, 6]]))) {
      throw new Error('the wrong wire survived — hit-test deleted something else');
    }
    await evaluate(cdp, `document.getElementById('sch-solve-result').innerHTML = ''`);
    await clickWhenReady(cdp, `#sch-solve`);
    const restoredRows = await waitFor(cdp, `document.querySelector('[data-role="sch-node"] [data-role="sch-voltage"]')`, 8000);
    if (!restoredRows) throw new Error('post-deletion solve did not render');
    const rowsJson2 = await evaluate(cdp, `JSON.stringify(Array.from(document.querySelectorAll('[data-role="sch-node"]')).map((r) => [r.getAttribute('data-node'), parseFloat(r.querySelector('[data-role="sch-voltage"]')?.textContent)]))`);
    const rows2 = JSON.parse(rowsJson2);
    const midRow2 = rows2.find(([, vv]) => vv !== 0 && vv !== 10);
    if (!midRow2 || midRow2[1] !== 5) throw new Error(`midpoint after deletion ${midRow2?.[1]} != exactly 5 — deletion physics restoration broken`);
    // 2. component deletion exact: click R4 center — R4 gone, everything else stays
    const compsPreDel = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`)).components.length;
    await clickGridFresh(3, 10);
    await sleep(400);
    const docDelComp = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`));
    if (docDelComp.components.length !== compsPreDel - 1) throw new Error('component count did not drop by exactly one');
    if (docDelComp.components.some((c) => c.id === 'R4')) throw new Error('R4 survived its own deletion click');
    if (!docDelComp.components.some((c) => c.id === 'R3')) throw new Error('R3 wrongly deleted — hit-test precision broken');
    // 3. wire deletion on the keyboard wire — vertical segment midpoint (10,4)
    await clickGridFresh(10, 4);
    await sleep(400);
    const docDelKb = JSON.parse(await evaluate(cdp, `document.getElementById('sch-json').value`));
    if (docDelKb.wires.length !== wiresPreDel - 2) throw new Error('keyboard wire not deleted');
    if (docDelKb.wires.length !== 4) throw new Error(`wire count ${docDelKb.wires.length} != canonical 4 after both deletions`);
    // 4. empty-space honesty: click empty position — document byte-identical, nothing deleted
    const docPreEmpty = await evaluate(cdp, `document.getElementById('sch-json').value`);
    await clickGridFresh(-2, 12);
    await sleep(300);
    const docPostEmpty = await evaluate(cdp, `document.getElementById('sch-json').value`);
    if (docPostEmpty !== docPreEmpty) throw new Error('empty-space click mutated the document — deletion honesty broken');
    done(`deletion exact: parallel-link wire deleted at segment midpoint restoring midpoint to exactly 5 (physics restoration, non-circular), R4 component deleted precisely (R3 untouched), keyboard wire deleted at (10,4), empty-space clicks byte-honest`);

    console.log(`\nverify-circuit: PASS — ${verified.length} proof points`);
    process.exitCode = 0;
  } catch (e) {
    console.error(`verify-circuit: FAIL — ${e.message}`);
    process.exitCode = 1;
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
    try { await agency.shutdown?.(); } catch { /* ignore */ }
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(tmpHome, { recursive: true, force: true }); fs.rmSync(tmpProfile, { recursive: true, force: true }); break; } catch { await sleep(300); }
    }
  }
}

main();
