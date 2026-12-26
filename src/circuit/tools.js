// Agent-tool registration for the circuit design lane (milestone 30).

export function registerCircuitTools(registry, { circuit }) {
  if (!registry || !circuit) return;
  const reg = (def) => registry.register({ category: 'circuit', risk: 'safe', ...def });

  reg({
    name: 'circuit_solve',
    description: 'Solve the DC operating point of a SPICE-like netlist by Modified Nodal Analysis: R (resistor), V (voltage source), I (current source) elements, node 0/GND is ground, value suffixes k/meg/m/u/n/g. Returns exact node voltages and source currents — IEEE-double deterministic, byte-identical for identical input — and writes artifact files (.cir netlist, .solution.json sha256-ledgered, KiCad-compatible .net) registered as creations. Honest boundary: linear elements plus Shockley diodes (D<name> <anode> <cathode> <Is> [n]) and NPN BJTs (Q<name> <collector> <base> <emitter> <Is> [betaF] — simplified Ebers-Moll transport, gain exact in active mode, saturation/cutoff emerge from the physics; Newton-Raphson, KVL-residual verified); capacitors/inductors refuse honestly here and belong to circuit_solve_ac; no op-amps/PNP, no transients, no PCB layout. Floating nodes and singular matrices refuse loudly.',
    params: {
      type: 'object',
      properties: {
        netlist: { type: 'string', description: 'e.g. "V1 in 0 9\nR1 in out 1k\nR2 out 0 2k"' },
        title: { type: 'string' },
      },
      required: ['netlist'],
    },
    run: (params = {}, ctx = {}) => circuit.solve({ netlist: params.netlist, title: params.title, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'circuit_analyze',
    description: 'Solve a netlist without writing artifacts — quick probing of node voltages and source currents. Same solver, same honesty boundary as circuit_solve.',
    params: {
      type: 'object',
      properties: { netlist: { type: 'string' } },
      required: ['netlist'],
    },
    run: (params = {}) => circuit.analyze({ netlist: params.netlist }),
  });

  reg({
    name: 'circuit_solve_ac',
    description: 'AC small-signal phasor sweep of a SPICE-like netlist by complex Modified Nodal Analysis: R/L/C/V/I elements, frequencies in Hz (positive, max 1000 points). Returns per-frequency node voltage and source current phasors (re/im/magnitude/phaseDeg) — exact complex arithmetic, IEEE-double byte-deterministic — and writes artifact files registered as creations. Sources are zero-phase phasors (documented simplification). Honest boundary: linear elements only in AC — diodes/transistors belong to the nonlinear DC solver, no transient analysis. Ideal for filter characterization: RC/RLC cutoff and resonance are exact.',
    params: {
      type: 'object',
      properties: {
        netlist: { type: 'string', description: 'e.g. "V1 in 0 1\nR1 in out 1k\nC1 out 0 1u"' },
        frequencies: { type: 'array', items: { type: 'number' }, description: 'Hz values, positive' },
        title: { type: 'string' },
      },
      required: ['netlist', 'frequencies'],
    },
    run: (params = {}, ctx = {}) => circuit.solveAc({ netlist: params.netlist, frequencies: params.frequencies, title: params.title, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'circuit_capabilities',
    description: 'List solvable element types, export formats, and the honest boundary (diodes+NPN BJTs exact in DC, no PNP/op-amps, no transient analysis, no PCB layout).',
    params: { type: 'object', properties: {} },
    run: () => circuit.capabilities(),
  });
}
