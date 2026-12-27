// Simulation engine — worlds of free rigid bodies, fixed-step deterministic.
// The lane seed's honest boundary: no contact, no collision, no constraints.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createBody, stepBody, angularMomentum, kineticEnergy, serializeBody } from './dynamics.js';
import { massProperties, parseStl, parseObj, objToTriangles } from '../fabrication/mesh.js';

const MAX_BODIES = 64;
const MAX_STEPS_PER_CALL = 100_000;
const MAX_DT = 1;
const MAX_RENDER_TRIANGLES = 4000;

function newId(prefix) {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

export class SimulationEngine {
  constructor({ home, store = null, ledger = null, bus = null } = {}) {
    if (!home) throw new Error('SimulationEngine requires a home');
    this.home = home;
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.dir = path.join(home, 'artifacts', 'simulation');
    fs.mkdirSync(this.dir, { recursive: true });
    this.worlds = new Map();
  }

  /** create an empty world with uniform gravity (default earth-standard, honestly constant). */
  createWorld({ gravity = [0, 0, -9.81], actor = 'operator' } = {}) {
    if (!Array.isArray(gravity) || gravity.length !== 3 || !gravity.every((v) => Number.isFinite(v))) {
      throw new Error('gravity must be a finite [x,y,z] vector — uniform only (no fields, no inverse-square yet)');
    }
    const id = newId('sim');
    const world = { id, gravity: [...gravity], bodies: new Map(), time: 0, steps: 0 };
    this.worlds.set(id, world);
    this.ledger?.append('simulation.createWorld', { id, gravity }, actor);
    return { id, gravity: world.gravity, boundary: 'free rigid bodies only — no contact, collision, or constraints; fixed-step byte-deterministic; momentum conserved structurally, energy drift honestly measured' };
  }

  /**
   * add a rigid body — either from explicit mass/inertia or from fabrication mesh triangles
   * (the m68 mass-properties coupling: exact geometry-derived inertia, density-scaled).
   */
  addBody({ worldId, mass, inertiaBody = null, meshTriangles = null, meshFilePath = null, density = 1, position, velocity, orientation, angularVelocity, label = null, actor = 'operator' }) {
    const world = this.#world(worldId);
    if (world.bodies.size >= MAX_BODIES) throw new Error(`world body cap (${MAX_BODIES}) — the seed is small on purpose`);
    let m = mass; let ib = inertiaBody; let props = null;
    if (meshFilePath && !meshTriangles) {
      // the realistic agent workflow: generate a fabrication part, then simulate it — exact
      // mass properties derived from the actual artifact bytes, never from the spec
      const abs = path.resolve(meshFilePath);
      if (!fs.existsSync(abs)) throw new Error(`mesh file not found: ${meshFilePath}`);
      const buf = fs.readFileSync(abs);
      const ext = path.extname(abs).toLowerCase();
      if (ext === '.stl') meshTriangles = parseStl(buf).triangles;
      else if (ext === '.obj') meshTriangles = objToTriangles(parseObj(buf));
      else throw new Error(`unsupported mesh format ${ext || '(none)'} — .stl/.obj only (honest refusal, same boundary as fabrication)`);
    }
    let renderMesh = null;
    if (meshTriangles) {
      props = massProperties(meshTriangles, { density });
      if (m === undefined) m = props.mass;
      if (!ib) ib = props.inertiaAboutCentroid;
      // retain the render mesh centered on the centroid — the body frame origin IS the centroid
      // (inertia is about it, position tracks it), so visual geometry must be centered there too.
      // capped with honest stride downsampling, never smoothed — same disclosure as fabrication preview
      const [cx, cy, cz] = props.centroid;
      const total = meshTriangles.length;
      const stride = Math.max(1, Math.ceil(total / MAX_RENDER_TRIANGLES));
      const kept = [];
      for (let i = 0; i < total; i += stride) {
        const t = meshTriangles[i];
        kept.push([
          t.a[0] - cx, t.a[1] - cy, t.a[2] - cz,
          t.b[0] - cx, t.b[1] - cy, t.b[2] - cz,
          t.c[0] - cx, t.c[1] - cy, t.c[2] - cz,
        ]);
      }
      renderMesh = { triangles: kept, totalTriangles: total, downsampled: stride > 1, stride };
    }
    if (m === undefined || !ib) throw new Error('a body needs mass + inertiaBody, or meshTriangles/meshFilePath to derive them exactly');
    const body = createBody({ mass: m, inertiaBody: ib, position, velocity, orientation, angularVelocity });
    const id = newId('body');
    world.bodies.set(id, { id, label: label || id, renderMesh, ...body });
    this.ledger?.append('simulation.addBody', { worldId, id, mass: m, meshDerived: Boolean(props) }, actor);
    return {
      id, label: label || id, mass: m, inertiaBody: body.inertiaBody,
      meshDerived: Boolean(props),
      fullTensor: 'products of inertia first-class — inverse inertia by exact cofactor arithmetic',
    };
  }

  /** advance the world fixed-step. every body independent (no interaction — honest boundary). */
  step({ worldId, dt, steps = 1, actor = 'operator' }) {
    const world = this.#world(worldId);
    if (!Number.isFinite(dt) || dt <= 0 || dt > MAX_DT) throw new Error(`dt must be in (0, ${MAX_DT}] — fixed-step determinism is a feature, not a limitation`);
    if (!Number.isInteger(steps) || steps < 1 || steps > MAX_STEPS_PER_CALL) throw new Error(`steps must be an integer in [1, ${MAX_STEPS_PER_CALL}]`);
    for (let i = 0; i < steps; i++) {
      for (const [id, body] of world.bodies) {
        world.bodies.set(id, { ...stepBody(body, dt, world.gravity), id: body.id, label: body.label });
      }
      world.steps += 1;
    }
    // time advances once per call — a single rounding instead of n accumulated ones;
    // steps*dt is bit-exact whenever the product rounds to it (honest float either way)
    world.time += steps * dt;
    this.ledger?.append('simulation.step', { worldId, dt, steps, time: world.time }, actor);
    return { worldId, time: world.time, totalSteps: world.steps };
  }

  /** observe the world state — measurement surfaces included honestly (energy/momentum diagnostics). */
  state({ worldId }) {
    const world = this.#world(worldId);
    const bodies = [];
    for (const body of world.bodies.values()) {
      bodies.push({
        id: body.id, label: body.label,
        position: [...body.position], velocity: [...body.velocity],
        orientation: [...body.orientation], angularVelocity: [...body.angularVelocity],
        mass: body.mass,
        diagnostics: {
          angularMomentum: angularMomentum(body),
          kineticEnergy: kineticEnergy(body),
        },
      });
    }
    return { worldId, time: world.time, steps: world.steps, gravity: [...world.gravity], bodies };
  }

  /**
   * export a trajectory byte-deterministically: step the world while serializing every state,
   * write the bytes to disk, return the sha256. the determinism proof surface — identical
   * exports of identical worlds are byte-identical, verifiable across independent runs.
   */
  exportTrajectory({ worldId, dt, steps, actor = 'operator' }) {
    const world = this.#world(worldId);
    if (!Number.isInteger(steps) || steps < 1) throw new Error('steps must be a positive integer');
    // the byte-determinism proof surface must be a pure function of physical state —
    // random world/body ids are excluded; bodies serialize in insertion order (deterministic
    // within a world's construction) by positional index, never by random identifier
    const lines = [`simulation-trajectory dt=${dt} gravity=${world.gravity.join(',')}`];
    const snap = () => {
      let idx = 0;
      for (const body of world.bodies.values()) {
        lines.push(`${world.steps} body${idx} ${serializeBody(body)}`);
        idx += 1;
      }
    };
    snap();
    for (let i = 0; i < steps; i++) {
      for (const [id, body] of world.bodies) {
        world.bodies.set(id, { ...stepBody(body, dt, world.gravity), id: body.id, label: body.label });
      }
      world.steps += 1;
      snap();
    }
    world.time += steps * dt;
    const buf = Buffer.from(lines.join('\n') + '\n', 'utf8');
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const filePath = path.join(this.dir, `${worldId}-trajectory-${sha256.slice(0, 12)}.txt`);
    fs.writeFileSync(filePath, buf);
    this.ledger?.append('simulation.exportTrajectory', { worldId, dt, steps, sha256, bytes: buf.length }, actor);
    return { worldId, filePath, bytes: buf.length, sha256, steps, time: world.time, determinism: 'identical inputs produce byte-identical exports — IEEE-double evaluation order is fixed by the kernel code' };
  }

  /** posed render state: positions + orientations + centered meshes — the visualization surface. */
  renderState({ worldId }) {
    const world = this.#world(worldId);
    const bodies = [];
    for (const body of world.bodies.values()) {
      bodies.push({
        id: body.id, label: body.label,
        position: [...body.position], orientation: [...body.orientation],
        mesh: body.renderMesh ? {
          triangles: body.renderMesh.triangles,
          totalTriangles: body.renderMesh.totalTriangles,
          downsampled: body.renderMesh.downsampled,
          stride: body.renderMesh.stride,
        } : null,
        renderable: Boolean(body.renderMesh),
      });
    }
    return { worldId, time: world.time, steps: world.steps, bodies };
  }

  capabilities() {
    return {
      boundary: 'free rigid bodies only — no contact, collision, constraints, or friction; bodies fall and tumble forever (contact is the next frontier)',
      exactness: 'velocity Verlet translation exact vs the analytic parabola at machine epsilon; angular momentum conserved structurally (never integrated); symmetric-body rotation exact by closed-form exponential composition; asymmetric tumble honestly numeric with energy drift measured and disclosed',
      determinism: 'fixed-step IEEE-double in code-fixed evaluation order — byte-identical trajectories sha256-enforced across independent engines',
      massPropertiesCoupling: 'bodies derive exact inertia from fabrication mesh artifacts (milestone 68 closed-form polyhedral integration), full symmetric tensor with products of inertia first-class',
      persistence: 'in-memory worlds — persistence is a later milestone, honestly disclosed',
      visualization: 'wireframe render-state surface — meshes retained centroid-centered, honestly downsampled over cap; the workbench projects fixed-extent so pixel positions are analytic',
      caps: { bodies: MAX_BODIES, stepsPerCall: MAX_STEPS_PER_CALL, maxDt: MAX_DT },
    };
  }

  #world(worldId) {
    const world = this.worlds.get(worldId);
    if (!world) throw new Error(`world not found: ${worldId} — worlds are in-memory for the seed (persistence is a later milestone, honestly disclosed)`);
    return world;
  }
}
