// Circuit design engine: netlist solving composed with the creations registry.
// Solved circuits are written as real artifact files (SPICE-like netlist + JSON solution +
// KiCad-compatible netlist export) and registered as creations — one registry, one export path.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { solveDc, solveAcSweep, solveTransient, parseNetlist, CircuitError , solveSmallSignalAcSweep } from './solver.js';
import { synthesizeNetlist, PIN_LAYOUTS, pinPosition } from './schematic.js';
import { nowIso, newId } from '../core/util.js';

export class CircuitEngine {
  constructor({ home, store = null, creations = null, ledger = null, bus = null } = {}) {
    if (!home) throw new Error('CircuitEngine requires a home');
    this.home = home;
    this.store = store;
    this.creations = creations;
    this.ledger = ledger;
    this.bus = bus;
    this.dir = path.join(home, 'artifacts', 'circuit');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /** Solve a DC operating point for a SPICE-like netlist, write the artifact bundle,
   *  register it, and append signed ledger evidence. The solution voltages/currents are
   *  IEEE-double deterministic — identical netlists produce byte-identical solutions. */
  solve({ netlist, title = null, register = true, actor = 'operator' }) {
    if (!netlist || typeof netlist !== 'string') throw new CircuitError('netlist text is required');
    if (netlist.length > 200_000) throw new CircuitError('netlist too large — 200kB max');
    const solution = solveDc(netlist);
    const id = newId('ckt');
    const safeTitle = (title || `circuit-${id.slice(-6)}`).replace(/[^\w\s.-]+/g, '').slice(0, 80);
    const base = path.join(this.dir, `${safeTitle.replace(/\s+/g, '-')}-${id.slice(-6)}`);

    const netlistPath = `${base}.cir`;
    fs.writeFileSync(netlistPath, netlist.endsWith('\n') ? netlist : `${netlist}\n`);
    const solutionJson = {
      title: safeTitle,
      solved: nowIso(),
      solver: 'mna-dc-linear',
      ...solution,
    };
    const solutionPath = `${base}.solution.json`;
    const solutionBytes = JSON.stringify(solutionJson, null, 2);
    fs.writeFileSync(solutionPath, solutionBytes);
    const kicadPath = `${base}.kicad.net`;
    fs.writeFileSync(kicadPath, exportKicadNetlist(netlist, safeTitle));

    const sha256 = crypto.createHash('sha256').update(solutionBytes, 'utf8').digest('hex');

    let creation = null;
    if (register && this.creations) {
      creation = this.creations.register({
        filePath: solutionPath, title: safeTitle, source: 'circuit', actor,
      });
    }
    this.ledger?.append('circuit.solve', {
      id, title: safeTitle, sha256,
      nodeCount: solution.nodeCount, componentCount: solution.componentCount,
    }, actor);
    this.bus?.publish('circuit.solve', { id, title: safeTitle });

    return {
      id, title: safeTitle, sha256, solution,
      paths: { netlist: netlistPath, solution: solutionPath, kicad: kicadPath },
      creation,
    };
  }

  /** Analyze without writing artifacts — for quick UI probing. */
  analyze({ netlist }) {
    const solution = solveDc(netlist);
    const parsed = parseNetlist(netlist);
    return { solution, components: parsed.components.length, nodes: parsed.nodes.size };
  }

  /** AC small-signal frequency sweep, artifacted and ledgered exactly like DC solves.
   *  frequencies: array of positive Hz values (capped at 1000 by the solver). */
  /** Transient analysis — backward-Euler time stepping, exact companion models for
   *  reactive elements, Newton-Raphson per timestep for nonlinear ones. The waveform
   *  points are byte-deterministic; integration error is first-order and documented,
   *  never hidden — the artifact records dt and the integration method beside the data. */
  /**
   * Exact drawing geometry for a schematic document — pin positions through the kernel,
   * flattened wire segments, grid bounds. The browser renders from this data; geometry
   * never duplicates into the view layer.
   */
  layoutSchematic({ schematic } = {}) {
    if (!schematic || typeof schematic !== 'object') throw new CircuitError('schematic document is required');
    // validation rides the synthesizer — errors are the same honest refusals
    synthesizeNetlist(schematic);
    const pins = [];
    for (const comp of schematic.components) {
      const layout = PIN_LAYOUTS[comp.type] || [];
      pins.push({
        id: comp.id, type: comp.type, x: comp.x, y: comp.y, rotation: comp.rotation || 0, value: comp.value ?? null,
        pins: layout.map(([name]) => ({ name, pos: pinPosition(comp, name) })),
      });
    }
    const segments = [];
    for (const wire of schematic.wires || []) {
      for (let i = 1; i < wire.points.length; i++) {
        segments.push([wire.points[i - 1], wire.points[i]]);
      }
    }
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
    const eat = (x, y) => { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); };
    for (const comp of schematic.components) { eat(comp.x - 3, comp.y - 3); eat(comp.x + 3, comp.y + 3); }
    for (const seg of segments) { eat(seg[0][0], seg[0][1]); eat(seg[1][0], seg[1][1]); }
    if (!schematic.components.length) { minX = maxX = minY = maxY = 0; }
    return { pins, segments, bounds: { minX, maxX, minY, maxY } };
  }

  /**
   * Synthesize a netlist from a schematic document and solve it — exact connectivity,
   * byte-deterministic. The schematic kernel discloses warnings (floating pins, missing
   * ground) alongside the solution; they are evidence, never hidden.
   */
  solveSchematic({ schematic, analysis = 'dc', frequencies = null, dt = null, steps = null, title = null, register = true, actor = 'operator' } = {}) {
    if (!schematic || typeof schematic !== 'object') throw new CircuitError('schematic document is required');
    const syn = synthesizeNetlist(schematic);
    const base = { title, register, actor };
    let out;
    if (analysis === 'dc') out = this.solve({ netlist: syn.netlist, ...base });
    else if (analysis === 'transient') out = this.solveTransient({ netlist: syn.netlist, dt, steps, ...base });
    else if (analysis === 'ac') out = this.solveAc({ netlist: syn.netlist, frequencies, ...base });
    else if (analysis === 'ssac') out = this.solveSmallSignalAc({ netlist: syn.netlist, frequencies, ...base });
    else throw new CircuitError(`unknown analysis "${analysis}" — dc/transient/ac/ssac are the solvable lanes`);
    out.schematic = { warnings: syn.warnings, netlist: syn.netlist };
    return out;
  }

  solveTransient({ netlist, dt, steps, title = null, register = true, actor = 'operator' }) {
    if (!netlist || typeof netlist !== 'string') throw new CircuitError('netlist text is required');
    if (netlist.length > 200_000) throw new CircuitError('netlist too large — 200kB max');
    const waveform = solveTransient(netlist, { dt, steps });
    const id = newId('ckt');
    const safeTitle = (title || `circuit-tran-${id.slice(-6)}`).replace(/[^\w\s.-]+/g, '').slice(0, 80);
    const base = path.join(this.dir, `${safeTitle.replace(/\s+/g, '-')}-${id.slice(-6)}`);

    const netlistPath = `${base}.cir`;
    fs.writeFileSync(netlistPath, netlist.endsWith('\n') ? netlist : `${netlist}\n`);
    const solutionJson = {
      title: safeTitle,
      solved: nowIso(),
      solver: 'transient-backward-euler',
      integrationHonesty: 'first-order implicit integration — timestep error is real, scales linearly with dt (convergence ratio exactly 2.0 proven in tests), and is never hidden. choose dt accordingly.',
      ...waveform,
    };
    const solutionPath = `${base}.tran-solution.json`;
    const solutionBytes = JSON.stringify(solutionJson, null, 2);
    fs.writeFileSync(solutionPath, solutionBytes);
    const kicadPath = `${base}.kicad.net`;
    fs.writeFileSync(kicadPath, exportKicadNetlist(netlist, safeTitle));

    const sha256 = crypto.createHash('sha256').update(solutionBytes, 'utf8').digest('hex');

    let creation = null;
    if (register && this.creations) {
      creation = this.creations.register({
        filePath: solutionPath, title: safeTitle, source: 'circuit', actor,
      });
    }
    this.ledger?.append('circuit.solve-transient', {
      id, title: safeTitle, sha256, dt, steps,
      totalIterations: waveform.totalIterations, componentCount: waveform.componentCount,
    }, actor);
    this.bus?.publish('circuit.solve-transient', { id, title: safeTitle });
    return { id, title: safeTitle, waveform, solutionPath, netlistPath, kicadPath, sha256, creation };
  }

  solveAc({ netlist, frequencies, title = null, register = true, actor = 'operator' }) {
    if (!netlist || typeof netlist !== 'string') throw new CircuitError('netlist text is required');
    if (netlist.length > 200_000) throw new CircuitError('netlist too large — 200kB max');
    const points = solveAcSweep(netlist, frequencies);
    const id = newId('ckt');
    const safeTitle = (title || `circuit-ac-${id.slice(-6)}`).replace(/[^\w\s.-]+/g, '').slice(0, 80);
    const base = path.join(this.dir, `${safeTitle.replace(/\s+/g, '-')}-${id.slice(-6)}`);

    const netlistPath = `${base}.cir`;
    fs.writeFileSync(netlistPath, netlist.endsWith('\n') ? netlist : `${netlist}\n`);
    const solutionJson = {
      title: safeTitle,
      solved: nowIso(),
      solver: 'mna-ac-phasor',
      frequenciesHz: frequencies,
      points,
    };
    const solutionPath = `${base}.ac-solution.json`;
    const solutionBytes = JSON.stringify(solutionJson, null, 2);
    fs.writeFileSync(solutionPath, solutionBytes);
    const kicadPath = `${base}.kicad.net`;
    fs.writeFileSync(kicadPath, exportKicadNetlist(netlist, safeTitle));

    const sha256 = crypto.createHash('sha256').update(solutionBytes, 'utf8').digest('hex');

    let creation = null;
    if (register && this.creations) {
      creation = this.creations.register({
        filePath: solutionPath, title: safeTitle, source: 'circuit', actor,
      });
    }
    this.ledger?.append('circuit.solve-ac', {
      id, title: safeTitle, sha256,
      pointCount: points.length, nodeCount: points[0]?.nodeCount || 0, componentCount: points[0]?.componentCount || 0,
    }, actor);
    this.bus?.publish('circuit.solve-ac', { id, title: safeTitle });

    return {
      id, title: safeTitle, sha256, points,
      paths: { netlist: netlistPath, solution: solutionPath, kicad: kicadPath },
      creation,
    };
  }

  /** AC analysis without artifacts — quick UI probing. */
  analyzeAc({ netlist, frequencies }) {
    const points = solveAcSweep(netlist, frequencies);
    return { points, frequenciesHz: frequencies };
  }

  /** Small-signal AC analysis: nonlinear elements linearized at the exact DC operating
   *  point — the analysis that makes amplifier frequency response real. Artifact bundle,
   *  registration, and signed ledger evidence exactly like the other analyses. */
  solveSmallSignalAc({ netlist, frequencies, title = null, register = true, actor = 'operator' }) {
    if (!netlist || typeof netlist !== 'string') throw new CircuitError('netlist text is required');
    if (netlist.length > 200_000) throw new CircuitError('netlist too large — 200kB max');
    const points = solveSmallSignalAcSweep(netlist, frequencies);
    const id = newId('ckt');
    const safeTitle = (title || `circuit-ssac-${id.slice(-6)}`).replace(/[^\w\s.-]+/g, '').slice(0, 80);
    const base = path.join(this.dir, `${safeTitle.replace(/\s+/g, '-')}-${id.slice(-6)}`);
    const netlistPath = `${base}.cir`;
    fs.writeFileSync(netlistPath, netlist.endsWith('\n') ? netlist : `${netlist}\n`);
    const solutionJson = {
      title: safeTitle,
      solved: nowIso(),
      solver: 'mna-small-signal-ac-phasor',
      frequenciesHz: frequencies,
      operatingPoint: points[0]?.operatingPoint ?? null,
      excitations: points[0]?.excitations ?? {},
      honesty: points[0]?.honesty ?? null,
      points,
    };
    const solutionPath = `${base}.ssac-solution.json`;
    const solutionBytes = JSON.stringify(solutionJson, null, 2);
    fs.writeFileSync(solutionPath, solutionBytes);
    const kicadPath = `${base}.kicad.net`;
    fs.writeFileSync(kicadPath, exportKicadNetlist(netlist, safeTitle));
    const sha256 = crypto.createHash('sha256').update(solutionBytes, 'utf8').digest('hex');
    let creation = null;
    if (register && this.creations) {
      creation = this.creations.register({ filePath: solutionPath, title: safeTitle, source: 'circuit', actor });
    }
    this.ledger?.append('circuit.solve-ssac', {
      id, title: safeTitle, sha256,
      pointCount: points.length,
    }, actor);
    this.bus?.publish('circuit.solve-ssac', { id, title: safeTitle });
    return {
      id, title: safeTitle, sha256, points,
      paths: { netlist: netlistPath, solution: solutionPath, kicad: kicadPath },
      creation,
    };
  }

  analyzeSmallSignalAc({ netlist, frequencies }) {
    return { points: solveSmallSignalAcSweep(netlist, frequencies), frequenciesHz: frequencies };
  }

  analyzeTransient({ netlist, dt, steps }) {
    return { waveform: solveTransient(netlist, { dt, steps }) };
  }

  capabilities() {
    return {
      elements: {
        R: 'resistor — ohms, positive, suffixes k/meg/m/u/n/g/p',
        C: 'capacitor — farads, positive (AC analysis only — the DC solver refuses reactives honestly)',
        L: 'inductor — henrys, positive (AC analysis only — the DC solver refuses reactives honestly)',
        V: 'independent voltage source — volts (AC: zero-phase phasor amplitude)',
        I: 'independent current source — amps, positive flows from first node to second',
      },
      solver: 'Modified Nodal Analysis — linear DC operating point (real arithmetic) and AC small-signal phasor analysis (complex arithmetic), Gaussian elimination, IEEE-double byte-deterministic',
      export: ['SPICE-like .cir netlist', 'solution JSON (sha256-ledgered)', 'KiCad-compatible .net'],
      boundary: 'DC nonlinear solving covers Shockley diodes and BJTs of both polarities exactly (NPN/PNP Ebers-Moll transport, the polarity sigma-generalization exact — mirror symmetry byte-exact, Newton-Raphson, byte-deterministic); ideal op-amps solve exactly in all three analyses by the nullor model (virtual short exact arithmetic, closed-loop gain set by the feedback network at machine epsilon, input impedance infinite exactly — no supply rails/saturation, documented idealization); mosfets solve exactly too — Shichman-Hodges level-1 with channel-length modulation in both regions (continuous at the boundary), reverse operation by exact drain/source role swap, both polarities, deterministic conducting-state initialization documented (never a gmin hack that would perturb the answer); no other semiconductor devices. transient analysis solves exactly by backward-Euler companion integration (first-order error documented, convergence ratio exactly 2.0 test-proven); no PCB layout, no graphical schematic capture. AC sources are zero-phase phasors — documented simplification. Netlist is text-authored; floating nodes and singular matrices refuse loudly.',
    };
  }
}

/** Export a KiCad-compatible netlist (subset): components and nets in the (net ...) format.
 *  This is a structural export — reference designators and node names preserved exactly. */
export function exportKicadNetlist(netlistText, title = 'circuit') {
  const { components } = parseNetlist(netlistText);
  const netNames = new Set();
  for (const c of components) for (const n of [c.a, c.b, c.c, c.out].filter(Boolean)) netNames.add(n);
  const ordered = [...netNames].sort((a, b) => {
    const ga = a === '0' || /^gnd$/i.test(a);
    const gb = b === '0' || /^gnd$/i.test(b);
    if (ga !== gb) return ga ? -1 : 1;
    return a < b ? -1 : 1;
  });
  const netCode = new Map(ordered.map((n, i) => [n, i + 1]));
  const lines = [
    `(export (version D)`,
    `  (design (source "unified-agentic-system") (date "${nowIso()}") (tool "circuit-engine"))`,
    `  (components`,
  ];
  for (const c of components) {
    if (c.kind === 'A') {
      lines.push(`    (comp (ref ${c.name}) (value ideal-opamp-nullor))`);
      continue;
    }
    const unit = { R: 'ohm', V: 'V', I: 'A', C: 'F', L: 'H', D: 'A-Is', Q: 'A-Is', P: 'A-Is', M: 'A/V2-k' }[c.kind];
    lines.push(`    (comp (ref ${c.name}) (value ${c.value}${unit}))`);
  }
  lines.push('  )', '  (nets');
  for (const n of ordered) {
    lines.push(`    (net (code ${netCode.get(n)}) (name "${n === '0' ? 'GND' : n}")`);
    for (const c of components) {
      if (c.a === n) lines.push(`      (node (ref ${c.name}) (pin 1))`);
      if (c.b === n) lines.push(`      (node (ref ${c.name}) (pin 2))`);
      if (c.c === n) lines.push(`      (node (ref ${c.name}) (pin 3))`);
      if (c.out === n) lines.push(`      (node (ref ${c.name}) (pin 3))`);
    }
    lines.push('    )');
  }
  lines.push('  )', ')');
  return `${lines.join('\n')}\n`;
}
