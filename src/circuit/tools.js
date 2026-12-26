// Agent-tool registration for the circuit design lane (milestone 30).

export function registerCircuitTools(registry, { circuit }) {
  if (!registry || !circuit) return;
  const reg = (def) => registry.register({ category: 'circuit', risk: 'safe', ...def });

  reg({
    name: 'circuit_solve',
    description: 'Solve the DC operating point of a SPICE-like netlist by Modified Nodal Analysis: R (resistor), V (voltage source), I (current source) elements, node 0/GND is ground, value suffixes k/meg/m/u/n/g. Returns exact node voltages and source currents — IEEE-double deterministic, byte-identical for identical input — and writes artifact files (.cir netlist, .solution.json sha256-ledgered, KiCad-compatible .net) registered as creations. Honest boundary: linear DC resistive networks ONLY — no AC, transients, capacitors/inductors, diodes/transistors, or PCB layout. Floating nodes and singular matrices refuse loudly.',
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
    name: 'circuit_capabilities',
    description: 'List solvable element types, export formats, and the honest boundary (linear DC only — no nonlinear elements, no AC/transient, no PCB layout).',
    params: { type: 'object', properties: {} },
    run: () => circuit.capabilities(),
  });
}
