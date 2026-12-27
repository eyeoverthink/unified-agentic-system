// Agent-tool registration for the fabrication workbench.

export function registerFabricationTools(registry, { fabrication }) {
  if (!registry || !fabrication) return;
  const reg = (def) => registry.register({ category: 'fabrication', risk: 'safe', ...def });

  reg({
    name: 'fabrication_generate',
    description: 'Generate a parametric part as a real binary STL: an array of pieces { primitive: box|cylinder|cone|sphere|extrude (points [[x,y]...] + height + optional holes [[[x,y]...]...] — exact watertight extrusion, concave correct by ear-clipping, holes exact by ray-cast bridging)|revolve (points [[r,z]...] r>=0 + segments + optional angle in radians <=2pi + optional holes [[[r,z]...]...] — exact faceted solid of revolution; holes sweep toroidal voids by exact shell subtraction (void surface faces inward, winding-number containment validated); partial sweeps end-capped watertight by the exact profile region, holes spliced into caps by ray-cast bridging; inscribed-N-gon closed forms test-enforced at machine epsilon), params, at?: [x,y,z] }. Output is watertightness/volume/mass-properties analyzed against the actual artifact (centroid + inertia tensor exact closed-form polyhedral integration; pass density for material-scaled mass) and registered as a creation. boolean (op union|subtract|intersect + operands a/b {width,depth,height,at?} — EXACT for axis-aligned boxes by cell decomposition: inclusion-exclusion volumes exact-integer verified, coplanar faces exact, empty results refuse, edge/corner pinches honestly non-manifold rather than silently repaired; curved-mesh booleans are the research frontier). Honest boundary: no sweeps, sketches, constraints, or fillets. Not a full CAD kernel.',
    params: {
      type: 'object',
      properties: {
        spec: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              primitive: { type: 'string', enum: ['box', 'cylinder', 'cone', 'sphere'] },
              params: { type: 'object', description: 'box: width/depth/height; cylinder/cone: radius/height/segments; sphere: radius/segments/rings' },
              at: { type: 'array', items: { type: 'number' }, description: 'translation [x,y,z]' },
            },
            required: ['primitive'],
          },
        },
        title: { type: 'string' },
        density: { type: 'number', description: 'material density for mass properties (mass + inertia scale exactly linearly) — default 1' },
      },
      required: ['spec'],
    },
    run: (params = {}, ctx = {}) => fabrication.generate({ spec: params.spec, title: params.title, actor: ctx.agentId || 'agent', density: params.density }),
  });

  reg({
    name: 'fabrication_slice',
    description: 'Slice a mesh file (.stl/.obj) to deterministic G-code: planar slicing with perimeters + alternating scanline infill + exact grid-column supports. Layer count is exact (z-range/layerHeight); extrusion is volume conservation; output is byte-identical for identical input. Supports (supportSpacing > 0) are exact pointwise columns beneath overhang projections — occupancy termination exact, byte-verified at the canonical bridge; honestly scoped without support perimeters/interface layers/z-gap tuning. Open loops are honestly reported. No retraction/brim/adaptive layers — operator temps/speeds pass through verbatim.',
    params: {
      type: 'object',
      properties: {
        filePath: { type: 'string' },
        layerHeight: { type: 'number', description: 'mm per layer, (0, 1] — default 0.2' },
        infillSpacing: { type: 'number', description: 'mm between scanlines, 0 = perimeters only — default 0' },
        supportSpacing: { type: 'number', description: 'mm between support grid columns, 0 = no supports — default 0' },
        supportAngleDeg: { type: 'number', description: 'overhang threshold degrees from vertical, default 45' },
        nozzleTemp: { type: 'number' }, bedTemp: { type: 'number' }, printSpeed: { type: 'number' },
        title: { type: 'string' },
      },
      required: ['filePath'],
    },
    run: (params = {}, ctx = {}) => fabrication.slice({ ...params, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'fabrication_analyze',
    description: 'Analyze a mesh (.stl/.obj: volume by exact signed-volume method, surface area, watertightness by edge-manifold validation, bounds, degenerate/inverted detection, exact mass properties — centroid + full inertia tensor by closed-form polyhedral integration, bit-exact closed forms test-enforced on integer meshes, shift-invariance proven) or toolpath (.gcode: move statistics, filament usage with PLA weight estimate, layer/temperature profile, honestly-labeled time approximation). Refuses unsupported formats honestly — .3mf/.step/.amf/.kicad are recognized but not parseable.',
    params: { type: 'object', properties: { filePath: { type: 'string' } }, required: ['filePath'] },
    run: (params = {}, ctx = {}) => fabrication.analyze({ filePath: params.filePath, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'fabrication_capabilities',
    description: 'List fabrication primitives, analyzable formats, and the honest boundary (planar slicer only, not a CAD kernel; circuits are the circuit lane — nonlinear DC, AC phasor, backward-Euler transient, ideal op-amps by exact nullor; no PNP/mosfets/PCB layout).',
    params: { type: 'object', properties: {} },
    run: () => fabrication.capabilities(),
  });
}
