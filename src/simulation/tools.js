// Agent-tool registration for the simulation lane.
export function registerSimulationTools(registry, { simulation }) {
  if (!registry || !simulation) return;
  const reg = (def) => registry.register({ category: 'simulation', risk: 'safe', ...def });

  reg({
    name: 'simulation_create_world',
    description: 'Create a rigid-body simulation world with uniform gravity (default earth-standard [0,0,-9.81]). Contact: all shape pairs collide exactly — closed-form time-of-impact events (spheres zero-iteration, mesh-mesh SAT bisection honestly numeric), restitution in (0,1]; e=0 honestly refused (resting contact is solver work). Friction: exact impulse-domain Coulomb when modeled in (friction on bodies/plane, default 0) — stick solved exactly, slip closed-form; impact-domain only, no sustained-contact force. Honest boundary: non-convex meshes refused, no constraints, Zeno cap on resting bounces; fixed-step byte-deterministic; angular momentum conserved structurally (never integrated), energy drift honestly measured; worlds are in-memory for the seed.',
    params: {
      type: 'object',
      properties: {
        gravity: { type: 'array', items: { type: 'number' }, description: 'uniform acceleration [x,y,z] — default [0,0,-9.81]' },
        restitution: { type: 'number', description: 'Newton restitution in (0,1] — default 0.8; 1 is perfectly elastic' },
        groundPlane: { type: 'object', description: 'optional static infinite-mass plane {point:[x,y,z], normal:[x,y,z]} — spheres bounce off it exactly' },
      },
    },
    run: (params = {}, ctx = {}) => simulation.createWorld({ gravity: params.gravity, restitution: params.restitution ?? 0.8, groundPlane: params.groundPlane ?? null, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'simulation_add_body',
    description: 'Add a rigid body to a world: either explicit mass + inertiaBody {xx,yy,zz,xy?,yz?,zx?} or meshFilePath/meshTriangles (fabrication mesh — mass properties derived exactly by closed-form polyhedral integration, density-scaled). Full symmetric inertia tensor — products of inertia are first-class (inverse by exact cofactor arithmetic). Position/velocity world-frame; orientation quaternion [x,y,z,w]; angularVelocity world-frame rad/s.',
    params: {
      type: 'object',
      properties: {
        worldId: { type: 'string' },
        mass: { type: 'number' },
        inertiaBody: { type: 'object' },
        meshFilePath: { type: 'string', description: '.stl/.obj artifact — mass properties derived exactly from the real file bytes' },
        density: { type: 'number', description: 'for mesh-derived bodies — default 1' },
        position: { type: 'array', items: { type: 'number' } },
        velocity: { type: 'array', items: { type: 'number' } },
        orientation: { type: 'array', items: { type: 'number' } },
        friction: { type: 'number', description: 'Coulomb coefficient — exact impulse-domain friction at contact events (default 0 frictionless); pair mixing is sqrt, disclosed' },
        angularVelocity: { type: 'array', items: { type: 'number' } },
        collisionShape: { type: 'object', description: "optional {kind:'sphere', radius} or {kind:'mesh'} (requires meshTriangles/meshFilePath; convex hull verified exact, non-convex honestly refused; sphere-mesh contact exact (closed-form feature quadratics)). Solid-sphere inertia derived exact when mass given without inertiaBody" },
        label: { type: 'string' },
      },
      required: ['worldId'],
    },
    run: (params = {}, ctx = {}) => simulation.addBody({ ...params, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'simulation_step',
    description: 'Advance a world fixed-step: dt in (0,1], steps integer. Translation is velocity Verlet — exact against the analytic parabola for uniform gravity at machine epsilon. Rotation is torque-free midpoint orientation integration — exact exponential composition for symmetric bodies, second-order honest numerics for asymmetric ones.',
    params: {
      type: 'object',
      properties: { worldId: { type: 'string' }, dt: { type: 'number' }, steps: { type: 'number' } },
      required: ['worldId', 'dt'],
    },
    run: (params = {}, ctx = {}) => simulation.step({ worldId: params.worldId, dt: params.dt, steps: params.steps, actor: ctx.agentId || 'agent' }),
  });

  reg({
    name: 'simulation_state',
    description: 'Observe world state: positions, velocities, orientations, angular velocities, plus honest diagnostics (angular momentum, kinetic energy per body) — the conservation-drift measurement surface.',
    params: { type: 'object', properties: { worldId: { type: 'string' } }, required: ['worldId'] },
    run: (params = {}) => simulation.state({ worldId: params.worldId }),
  });

  reg({
    name: 'simulation_render_state',
    description: 'Observe the posed render surface: positions + orientations + centroid-centered meshes per body, with honest downsampling disclosure (stride, true total) — the same surface the workbench wireframe consumes. Non-mesh bodies report renderable:false rather than inventing geometry.',
    params: { type: 'object', properties: { worldId: { type: 'string' } }, required: ['worldId'] },
    run: (params = {}) => simulation.renderState({ worldId: params.worldId }),
  });

  reg({
    name: 'simulation_export_trajectory',
    description: 'Step while serializing every state to disk — byte-deterministic export with sha256. Identical inputs produce byte-identical files across independent engines (IEEE evaluation order fixed by kernel code; random ids excluded — bodies serialize in deterministic insertion order). The determinism proof surface.',
    params: {
      type: 'object',
      properties: { worldId: { type: 'string' }, dt: { type: 'number' }, steps: { type: 'number' } },
      required: ['worldId', 'dt', 'steps'],
    },
    run: (params = {}, ctx = {}) => simulation.exportTrajectory({ ...params, actor: ctx.agentId || 'agent' }),
  });
}
