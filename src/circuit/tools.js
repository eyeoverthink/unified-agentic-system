// Agent-tool registration for the circuit design lane (milestone 30).

export function registerCircuitTools(registry, { circuit }) {
  if (!registry || !circuit) return;
  const reg = (def) => registry.register({ category: 'circuit', risk: 'safe', ...def });

  reg({
    name: 'circuit_solve',
    description: 'Solve the DC operating point of a SPICE-like netlist by Modified Nodal Analysis: R (resistor), V (voltage source), I (current source) elements, node 0/GND is ground, value suffixes k/meg/m/u/n/g. Returns exact node voltages and source currents — IEEE-double deterministic, byte-identical for identical input — and writes artifact files (.cir netlist, .solution.json sha256-ledgered, KiCad-compatible .net) registered as creations. Honest boundary: linear elements plus Shockley diodes (D<name> <anode> <cathode> <Is> [n]) and BJTs of both polarities (Q<name>/<P<name> <collector> <base> <emitter> <Is> [betaF] — NPN/PNP simplified Ebers-Moll transport, the polarity sigma-generalization exact — mirror symmetry byte-exact, gain exact in active mode, saturation/cutoff emerge from the physics; Newton-Raphson with junction-voltage limiting — mixed nonlinear+op-amp feedback topologies converge exactly, damping shapes the path never the fixed point, KVL-residual verified); capacitors/inductors refuse honestly here and belong to circuit_solve_ac or circuit_solve_transient; ideal op-amps (A<name> <in+> <in-> <out> — nullor exact, virtual short exact arithmetic, optional rails vp vn — piecewise-exact saturation, region consistency enforced exactly in all three analyses including transient; mosfets (M<name> <drain> <gate> <source> <k> <VT0> [lambda] [nmos|pmos] — Shichman-Hodges level-1, channel-length modulation continuous at region boundaries, reverse operation exact by role swap — CMOS logic exact: inverter transfer symmetry at machine epsilon, logic levels restore to the rails exactly) solve in DC and transient; no PCB layout. Floating nodes and singular matrices refuse loudly.',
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
    description: 'AC small-signal phasor sweep of a SPICE-like netlist by complex Modified Nodal Analysis: R/L/C/V/I elements, frequencies in Hz (positive, max 1000 points). Returns per-frequency node voltage and source current phasors (re/im/magnitude/phaseDeg) — exact complex arithmetic, IEEE-double byte-deterministic — and writes artifact files registered as creations. Sources are zero-phase phasors (documented simplification). Honest boundary: LINEAR elements only here — for nonlinear devices use circuit_solve_ssac (small-signal linearization at the exact operating point); large-signal time behavior belongs to circuit_solve_transient. Ideal for filter characterization: RC/RLC cutoff and resonance are exact.',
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
    name: 'circuit_solve_transient',
    description: 'Transient time-domain analysis of a SPICE-like netlist: backward-Euler integration with exact companion models for C/L, Newton-Raphson per timestep for diodes/BJTs/mosfets. dt in seconds, steps integer. Sources step on at t=0 (step response); capacitors/inductors accept exact initial conditions via ic=<value> (milestone 46 — seeded history state, backward-Euler recurrence byte-exact); absent ic means zero exactly. Returns per-step node voltage waveforms and diode device series, byte-deterministic. INTEGRATION HONESTY: backward Euler is first-order — error scales linearly with dt (convergence ratio exactly 2.0, test-proven); the artifact records dt and method beside the data. RC/RL step responses match analytic exponentials to first-order exactness; nonlinear rectifier transients satisfy KCL exactly per step. Non-convergence refuses with the step named.',
    params: {
      type: 'object',
      properties: {
        netlist: { type: 'string', description: 'e.g. "V1 in 0 5\\nR1 in out 1k\\nC1 out 0 1u"' },
        dt: { type: 'number', description: 'timestep seconds, positive' },
        steps: { type: 'number', description: 'step count, positive integer, max 100000' },
        title: { type: 'string' },
      },
      required: ['netlist', 'dt', 'steps'],
    },
    run: (params = {}, ctx = {}) => circuit.solveTransient({ netlist: params.netlist, dt: params.dt, steps: params.steps, title: params.title, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'circuit_solve_ssac',
    description: 'Small-signal AC analysis: nonlinear elements (diodes/BJTs/mosfets) linearized at the exact DC operating point — the small-signal parameters ARE the converged Newton companion coefficients, exact arithmetic never an approximation. Excitation convention: sources are pure DC bias unless they carry trailing "ac <amplitude>" tokens — the amplitude is the zero-phase phasor excitation. Returns per-frequency node voltage phasors plus the operating point, byte-deterministic, artifacts + signed ledger evidence exactly like the other analyses. THE verification: small-signal gain equals large-signal finite-difference gain at machine epsilon — independent physics. Honest boundary: valid while the excursion keeps the linearization honest — large-signal truth belongs to circuit_solve_transient. Amplifier gain/bandwidth characterization is exact.',
    params: {
      type: 'object',
      properties: {
        netlist: { type: 'string', description: 'e.g. "V1 in 0 5 ac 1m\nR1 in d 1k\nD1 d 0 1e-14" — ac token marks excitation sources' },
        frequencies: { type: 'array', items: { type: 'number' }, description: 'Hz values, positive, max 1000' },
        title: { type: 'string' },
      },
      required: ['netlist', 'frequencies'],
    },
    run: (params = {}, ctx = {}) => circuit.solveSmallSignalAc({ netlist: params.netlist, frequencies: params.frequencies, title: params.title, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'circuit_capabilities',
    description: 'List solvable element types, export formats, and the honest boundary (diodes+BJTs of both polarities+mosfets exact in DC/transient, ideal op-amps exact by nullor in all analyses, transient exact by backward-Euler (first-order, documented), no PCB layout).',
    params: { type: 'object', properties: {} },
    run: () => circuit.capabilities(),
  });

  reg({
    name: 'circuit_solve_schematic',
    description: 'Synthesize a byte-deterministic netlist from a schematic document and solve it — exact connectivity by union-find over coincident grid points (T-junctions exact, mid-wire crossings honestly non-connecting, rotation in exact 90-degree steps, reference designators are element names). Components: resistor/capacitor/inductor/vsource/isource/diode/npn/pnp/nmos/pmos/opamp/ground, pins on exact grid layouts. Returns the analysis result plus disclosed warnings (floating pins/missing ground reported, never hidden) and the synthesized netlist. Byte-verified at the CE stage: same-element-order handwritten netlists produce byte-identical operating points. The byte-verified canvas visualization renders these documents in the fabrication workbench (server-computed exact pin geometry, deterministic bitmap); click-to-place exact since milestone 53, wire routing exact since 54 (deterministic bends, physics-verified at exactly 10/3); dragging/deletion are the remaining gaps — this is the exact connectivity kernel beneath them.',
    params: {
      type: 'object',
      properties: {
        schematic: { type: 'object', description: '{ components: [{ id, type, x, y, rotation?, value, params? }], wires: [{ points: [[x,y]...] }] } — axis-aligned polylines' },
        analysis: { type: 'string', description: 'dc (default) | transient | ac | ssac' },
        frequencies: { type: 'array', items: { type: 'number' }, description: 'Hz values for ac/ssac' },
        dt: { type: 'number', description: 'timestep seconds for transient' },
        steps: { type: 'number', description: 'step count for transient' },
        title: { type: 'string' },
      },
      required: ['schematic'],
    },
    run: (p) => circuit.solveSchematic({ ...p, actor: 'agent' }),
  });

  registry.register({
    name: 'circuit_layout_schematic',
    description: 'Exact drawing geometry for a schematic document — pin positions computed by the connectivity kernel (rotation-aware, byte-exact), wires flattened to segments, grid bounds. The canvas renderer consumes exactly this data: geometry never re-derives in the view layer, so what is drawn IS what solves. Validation refusals pass through identically to synthesis. Byte-deterministic.',
    params: {
      type: 'object',
      properties: {
        schematic: { type: 'object', description: '{ components: [{ id, type, x, y, rotation?, value, params? }], wires: [{ points: [[x,y]...] }] }' },
      },
      required: ['schematic'],
    },
    run: (p) => circuit.layoutSchematic({ schematic: p.schematic }),
  });
}
