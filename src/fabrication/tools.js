// Agent-tool registration for the fabrication workbench.

export function registerFabricationTools(registry, { fabrication }) {
  if (!registry || !fabrication) return;
  const reg = (def) => registry.register({ category: 'fabrication', risk: 'safe', ...def });

  reg({
    name: 'fabrication_generate',
    description: 'Generate a parametric part as a real binary STL: an array of pieces { primitive: box|cylinder|cone|sphere, params, at?: [x,y,z] }. Output is watertightness/volume analyzed against the actual artifact and registered as a creation. Honest boundary: primitives only — no booleans, sweeps, sketches, constraints, or fillets. Not a CAD kernel.',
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
      },
      required: ['spec'],
    },
    run: (params = {}, ctx = {}) => fabrication.generate({ spec: params.spec, title: params.title, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'fabrication_analyze',
    description: 'Analyze a mesh (.stl/.obj: volume by exact signed-volume method, surface area, watertightness by edge-manifold validation, bounds, degenerate/inverted detection) or toolpath (.gcode: move statistics, filament usage with PLA weight estimate, layer/temperature profile, honestly-labeled time approximation). Refuses unsupported formats honestly — .3mf/.step/.amf/.kicad are recognized but not parseable.',
    params: { type: 'object', properties: { filePath: { type: 'string' } }, required: ['filePath'] },
    run: (params = {}, ctx = {}) => fabrication.analyze({ filePath: params.filePath, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'fabrication_capabilities',
    description: 'List fabrication primitives, analyzable formats, and the honest boundary (not a slicer, not a CAD kernel, not a circuit designer).',
    params: { type: 'object', properties: {} },
    run: () => fabrication.capabilities(),
  });
}
