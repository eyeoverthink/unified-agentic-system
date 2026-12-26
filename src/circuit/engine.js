// Circuit design engine: netlist solving composed with the creations registry.
// Solved circuits are written as real artifact files (SPICE-like netlist + JSON solution +
// KiCad-compatible netlist export) and registered as creations — one registry, one export path.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { solveDc, parseNetlist, CircuitError } from './solver.js';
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

  capabilities() {
    return {
      elements: {
        R: 'resistor — ohms, positive, suffixes k/meg/m/u/n/g',
        V: 'independent voltage source — volts',
        I: 'independent current source — amps, positive flows from first node to second',
      },
      solver: 'Modified Nodal Analysis, linear DC operating point — Gaussian elimination, IEEE-double deterministic',
      export: ['SPICE-like .cir netlist', 'solution JSON (sha256-ledgered)', 'KiCad-compatible .net'],
      boundary: 'linear DC resistive networks ONLY — no AC sweep, no transient analysis, no capacitors/inductors, no nonlinear elements (diodes/transistors/op-amps), no PCB layout, no graphical schematic capture. Netlist is text-authored; floating nodes and singular matrices refuse loudly.',
    };
  }
}

/** Export a KiCad-compatible netlist (subset): components and nets in the (net ...) format.
 *  This is a structural export — reference designators and node names preserved exactly. */
export function exportKicadNetlist(netlistText, title = 'circuit') {
  const { components } = parseNetlist(netlistText);
  const netNames = new Set();
  for (const c of components) for (const n of [c.a, c.b]) netNames.add(n);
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
    const value = c.kind === 'R' ? `${c.value}ohm` : c.kind === 'V' ? `${c.value}V` : `${c.value}A`;
    lines.push(`    (comp (ref ${c.name}) (value ${value}))`);
  }
  lines.push('  )', '  (nets');
  for (const n of ordered) {
    lines.push(`    (net (code ${netCode.get(n)}) (name "${n === '0' ? 'GND' : n}")`);
    for (const c of components) {
      if (c.a === n) lines.push(`      (node (ref ${c.name}) (pin 1))`);
      if (c.b === n) lines.push(`      (node (ref ${c.name}) (pin 2))`);
    }
    lines.push('    )');
  }
  lines.push('  )', ')');
  return `${lines.join('\n')}\n`;
}
