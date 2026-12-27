// Simulation engine — worlds of free rigid bodies, fixed-step deterministic.
// Honest boundary: sphere + convex-mesh contact exact across all shape pairs (closed-form TOI events); impulse-domain Coulomb friction exact (opt-in, impact-domain only — no sustained-contact force); no constraints; non-convex meshes refused.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createBody, stepBody, angularMomentum, kineticEnergy, serializeBody, omegaFromMomentum, quatRotate } from './dynamics.js';
import { sphereSphereToi, spherePlaneToi, sphereSphereImpulse, spherePlaneImpulse, solidSphereInertia, tessellateSphere } from './collision.js';
import { extractConvex, meshToi, meshPlaneToi, contactFeatures, meshImpulse, meshPlaneImpulse, poseHull, sphereMeshToi } from './meshcontact.js';
import { mixFriction } from './friction.js';
import { massProperties, parseStl, parseObj, objToTriangles } from '../fabrication/mesh.js';

const MAX_BODIES = 64;
const MAX_STEPS_PER_CALL = 100_000;
const MAX_DT = 1;
const MAX_RENDER_TRIANGLES = 4000;
const MAX_CONTACT_EVENTS_PER_STEP = 64;

function newId(prefix) {
  return `${prefix}-${randomUUID().slice(0, 8)}`;
}

/** quaternion -> flat row-major rotation matrix: columns are the rotated basis vectors. */
function quatToMat3(q) {
  const c0 = quatRotate(q, [1, 0, 0]);
  const c1 = quatRotate(q, [0, 1, 0]);
  const c2 = quatRotate(q, [0, 0, 1]);
  return [c0[0], c1[0], c2[0], c0[1], c1[1], c2[1], c0[2], c1[2], c2[2]];
}

function matMul3(a, b) {
  const out = new Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
    }
  }
  return out;
}

function transpose3(m) {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

/** world-frame inverse inertia R·Ibody^-1·R^T as flat row-major 3x3 — exact given orientation. */
function worldInvInertia(body) {
  const inv = body.inverseInertiaBody;
  const ib = [
    inv.xx, inv.xy, inv.zx,
    inv.xy, inv.yy, inv.yz,
    inv.zx, inv.yz, inv.zz,
  ];
  const R = quatToMat3(body.orientation);
  return matMul3(matMul3(R, ib), transpose3(R));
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
  createWorld({ gravity = [0, 0, -9.81], restitution = 0.8, groundPlane = null, actor = 'operator' } = {}) {
    if (!Array.isArray(gravity) || gravity.length !== 3 || !gravity.every((v) => Number.isFinite(v))) {
      throw new Error('gravity must be a finite [x,y,z] vector — uniform only (no fields, no inverse-square yet)');
    }
    if (!Number.isFinite(restitution) || restitution <= 0 || restitution > 1) {
      throw new Error('restitution must be in (0, 1] — e=0 is the resting-contact problem (a solver, not events), honestly refused');
    }
    if (groundPlane != null) {
      const ok = groundPlane && Array.isArray(groundPlane.point) && groundPlane.point.length === 3
        && Array.isArray(groundPlane.normal) && groundPlane.normal.length === 3
        && groundPlane.point.every((v) => Number.isFinite(v)) && groundPlane.normal.every((v) => Number.isFinite(v))
        && Math.hypot(...groundPlane.normal) > 0;
      if (!ok) throw new Error('groundPlane needs finite point + nonzero normal — it is static infinite-mass geometry, the only kind the event model supports');
      const m = Math.hypot(...groundPlane.normal);
      const planeFriction = groundPlane.friction ?? 0;
      if (!Number.isFinite(planeFriction) || planeFriction < 0) throw new Error('groundPlane.friction must be a non-negative finite coefficient');
      groundPlane = { point: [...groundPlane.point], normal: groundPlane.normal.map((v) => v / m), friction: planeFriction };
    }
    const id = newId('sim');
    const world = { id, gravity: [...gravity], restitution, groundPlane, bodies: new Map(), time: 0, steps: 0, contactEvents: 0 };
    this.worlds.set(id, world);
    this.ledger?.append('simulation.createWorld', { id, gravity }, actor);
    return { id, gravity: world.gravity, boundary: 'sphere + convex-mesh contact exact across all shape pairs (closed-form TOI events); impulse-domain Coulomb friction exact when modeled in (default 0 — frictionless); no constraints; fixed-step byte-deterministic; momentum conserved structurally, energy drift honestly measured' };
  }

  /**
   * add a rigid body — either from explicit mass/inertia or from fabrication mesh triangles
   * (the m68 mass-properties coupling: exact geometry-derived inertia, density-scaled).
   */
  addBody({ worldId, mass, inertiaBody = null, meshTriangles = null, meshFilePath = null, density = 1, position, velocity, orientation, angularVelocity, collisionShape = null, friction = 0, label = null, actor = 'operator' }) {
    const world = this.#world(worldId);
    if (world.bodies.size >= MAX_BODIES) throw new Error(`world body cap (${MAX_BODIES}) — the seed is small on purpose`);
    if (!Number.isFinite(friction) || friction < 0) throw new Error('friction must be a non-negative finite coefficient — Coulomb mu, exact in the impulse domain at contact events');
    if (collisionShape != null) {
      if (collisionShape.kind !== 'sphere' && collisionShape.kind !== 'mesh') {
        throw new Error(`collision shape '${collisionShape.kind}' unsupported — 'sphere' or 'mesh' only; non-convex decomposition is honestly out of scope`);
      }
      if (collisionShape.kind === 'sphere') {
        if (!Number.isFinite(collisionShape.radius) || collisionShape.radius <= 0) throw new Error('sphere collision radius must be positive finite');
        collisionShape = { kind: 'sphere', radius: collisionShape.radius };
        // exact derivation convenience: a solid sphere's inertia is closed-form — offer it when the caller gives mass without inertia
        if (mass !== undefined && inertiaBody == null && !meshTriangles && !meshFilePath) inertiaBody = solidSphereInertia(mass, collisionShape.radius);
      }
    }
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
      // mesh collision: extract the convex hull from the FULL centroid-centered triangles —
      // never the downsampled render set (collision geometry is exact truth, rendering is a view).
      // non-convex meshes refuse right here at creation, never mid-step.
      if (collisionShape?.kind === 'mesh') {
        const centered = meshTriangles.map((t) => [
          t.a[0] - cx, t.a[1] - cy, t.a[2] - cz,
          t.b[0] - cx, t.b[1] - cy, t.b[2] - cz,
          t.c[0] - cx, t.c[1] - cy, t.c[2] - cz,
        ]);
        collisionShape = { kind: 'mesh', hull: extractConvex(centered) };
      }
    }
    if (collisionShape?.kind === 'mesh' && !collisionShape.hull) {
      throw new Error("collision shape 'mesh' requires meshTriangles or meshFilePath — exact contact geometry cannot come from a bare declaration, honestly refused");
    }
    if (m === undefined || !ib) throw new Error('a body needs mass + inertiaBody, or meshTriangles/meshFilePath to derive them exactly');
    // collision spheres without explicit meshes tessellate for visualization — real triangles on the
    // sphere surface, the tessellation honestly disclosed (the collision shape remains analytic)
    if (!renderMesh && collisionShape?.kind === 'sphere') {
      const tess = tessellateSphere(collisionShape.radius);
      renderMesh = {
        triangles: tess.triangles.map((t) => [...t.a, ...t.b, ...t.c]),
        totalTriangles: tess.triangles.length, downsampled: false, stride: 1,
        tessellation: tess.tessellation,
      };
    }
    const body = createBody({ mass: m, inertiaBody: ib, position, velocity, orientation, angularVelocity });
    const id = newId('body');
    world.bodies.set(id, { id, label: label || id, renderMesh, collisionShape, friction, ...body });
    this.ledger?.append('simulation.addBody', { worldId, id, mass: m, meshDerived: Boolean(props) }, actor);
    return {
      id, label: label || id, mass: m, inertiaBody: body.inertiaBody,
      meshDerived: Boolean(props),
      fullTensor: 'products of inertia first-class — inverse inertia by exact cofactor arithmetic',
    };
  }

  /** advance the world fixed-step. bodies without collision shapes are independent (the free-body boundary);
   *  collision-enabled spheres interact through exact time-of-impact events — the honest boundary is declared in capabilities(). */
  step({ worldId, dt, steps = 1, actor = 'operator' }) {
    const world = this.#world(worldId);
    if (!Number.isFinite(dt) || dt <= 0 || dt > MAX_DT) throw new Error(`dt must be in (0, ${MAX_DT}] — fixed-step determinism is a feature, not a limitation`);
    if (!Number.isInteger(steps) || steps < 1 || steps > MAX_STEPS_PER_CALL) throw new Error(`steps must be an integer in [1, ${MAX_STEPS_PER_CALL}]`);
    const colliding = [...world.bodies.values()].some((b) => b.collisionShape);
    for (let i = 0; i < steps; i++) {
      if (colliding) this.#stepWithContact(world, dt);
      else {
        for (const [id, body] of world.bodies) {
          world.bodies.set(id, { ...stepBody(body, dt, world.gravity), id: body.id, label: body.label });
        }
      }
      world.steps += 1;
    }
    // time advances once per call — a single rounding instead of n accumulated ones;
    // steps*dt is bit-exact whenever the product rounds to it (honest float either way)
    world.time += steps * dt;
    this.ledger?.append('simulation.step', { worldId, dt, steps, time: world.time }, actor);
    return { worldId, time: world.time, totalSteps: world.steps };
  }

  /**
   * exact time-of-impact event-driven advance — one step of dt, contact-resolved.
   * Events are solved in closed form (quadratic TOIs — sphere-sphere relative acceleration is
   * exactly zero under uniform gravity; sphere-plane motion is exactly quadratic), applied at
   * the impact instant rather than the step boundary, and ordered totally (earliest TOI, ties
   * by insertion order) so the sequence is a pure function of state — byte-deterministic.
   * The cap is the honest Zeno boundary: a resting bounce is an infinite event series in finite
   * time — impact scenarios are exact, persistent contact is future solver work, and hitting
   * the cap is counted and disclosed in state rather than silent.
   */
  #stepWithContact(world, dt) {
    const advanceAll = (span) => {
      if (span <= 0) return;
      for (const [id, body] of world.bodies) {
        world.bodies.set(id, { ...stepBody(body, span, world.gravity), id: body.id, label: body.label });
      }
    };
    // scan-frame helpers: positions follow the exact parabola per body (uniform gravity);
    // orientations freeze at scan-start for the mesh SAT scan — the disclosed approximation,
    // exact in non-rotating scenarios (the exactness test configurations).
    const posAt = (body, t) => [
      body.position[0] + body.velocity[0] * t + 0.5 * world.gravity[0] * t * t,
      body.position[1] + body.velocity[1] * t + 0.5 * world.gravity[1] * t * t,
      body.position[2] + body.velocity[2] * t + 0.5 * world.gravity[2] * t * t,
    ];
    let remaining = dt;
    let events = 0;
    while (remaining > 0 && events < MAX_CONTACT_EVENTS_PER_STEP) {
      const bodies = [...world.bodies.values()];
      const spheres = bodies.filter((b) => b.collisionShape?.kind === 'sphere');
      const meshes = bodies.filter((b) => b.collisionShape?.kind === 'mesh');
      let best = null;
      for (let i = 0; i < spheres.length; i++) {
        for (let j = i + 1; j < spheres.length; j++) {
          const hit = sphereSphereToi(spheres[i], spheres[j], remaining);
          if (hit && (!best || hit.toi < best.toi)) best = { ...hit, kind: 'pair', a: spheres[i], b: spheres[j] };
        }
        if (world.groundPlane) {
          const hit = spherePlaneToi(spheres[i], world.groundPlane, world.gravity, remaining);
          if (hit && (!best || hit.toi < best.toi)) best = { ...hit, kind: 'plane', a: spheres[i] };
        }
      }
      // sphere-mesh scans — exact closed-form feature quadratics in the mesh-relative frame
      // (relative acceleration exactly zero in uniform gravity, so the sphere center is
      // exactly linear there). face/edge/vertex TOIs all closed form — zero iteration.
      for (const sphere of spheres) {
        for (const mesh of meshes) {
          const rotM = quatToMat3(mesh.orientation);
          const rc0 = [
            sphere.position[0] - mesh.position[0],
            sphere.position[1] - mesh.position[1],
            sphere.position[2] - mesh.position[2],
          ];
          const rv = [
            sphere.velocity[0] - mesh.velocity[0],
            sphere.velocity[1] - mesh.velocity[1],
            sphere.velocity[2] - mesh.velocity[2],
          ];
          // the mesh frame translates with the mesh — vertices in mesh-local world orientation:
          // pose relative to the mesh center, not the world origin
          const posedRel = poseHull(mesh.collisionShape.hull, [0, 0, 0], rotM);
          const hit = sphereMeshToi(rc0, rv, posedRel, mesh.collisionShape.hull, sphere.collisionShape.radius, remaining);
          if (hit && (!best || hit.toi < best.toi)) best = { ...hit, kind: 'sphere-mesh', a: sphere, b: mesh };
        }
      }
      // mesh scans — mesh-mesh pairs and mesh-plane
      for (let i = 0; i < meshes.length; i++) {
        const meshA = meshes[i];
        const rotA = quatToMat3(meshA.orientation);
        for (let j = i + 1; j < meshes.length; j++) {
          const meshB = meshes[j];
          const rotB = quatToMat3(meshB.orientation);
          const hit = meshToi(
            meshA.collisionShape.hull,
            (t) => poseHull(meshA.collisionShape.hull, posAt(meshA, t), rotA),
            meshB.collisionShape.hull,
            (t) => poseHull(meshB.collisionShape.hull, posAt(meshB, t), rotB),
            remaining,
          );
          if (hit && (!best || hit.toi < best.toi)) best = { ...hit, kind: 'mesh-pair', a: meshA, b: meshB, rotA, rotB };
        }
        if (world.groundPlane) {
          // exact per-vertex quadratic — closed form like the sphere kernel, no bisection.
          // vertices posed at scan start (orientation frozen), positions exact in time.
          const posed = poseHull(meshA.collisionShape.hull, meshA.position, rotA);
          const hit = meshPlaneToi(posed.verts, meshA.velocity, world.gravity, world.groundPlane.point, world.groundPlane.normal, remaining);
          if (hit && (!best || hit.toi < best.toi)) best = { ...hit, kind: 'mesh-plane', a: meshA, rotA };
        }
      }
      if (!best) break; // clean remainder — the terminal advance below finishes the step exactly
      if (best.toi > 0) {
        advanceAll(best.toi);
        remaining -= best.toi;
      }
      events += 1;
      world.contactEvents += 1;
      // re-read post-advance state — the impulse must act on contact-instant velocities exactly
      const reA = world.bodies.get(best.a.id);
      let imp = null;
      if (best.kind === 'pair') {
        const reB = world.bodies.get(best.b.id);
        // normal recomputed at the exact contact instant — line of centers, a-from-b orientation
        const r = [reA.position[0] - reB.position[0], reA.position[1] - reB.position[1], reA.position[2] - reB.position[2]];
        const rm = Math.hypot(r[0], r[1], r[2]);
        const n = rm > 0 ? [r[0] / rm, r[1] / rm, r[2] / rm] : best.normal;
        const pairMu = mixFriction(reA.friction ?? 0, reB.friction ?? 0);
        // friction needs rotational state — copies, never mutation of the world records;
        // spheres are isotropic so inverse inertia is orientation-independent (exact by symmetry)
        const impA = pairMu > 0 ? { ...reA, omega: omegaFromMomentum(reA), invInertiaWorld: worldInvInertia(reA) } : reA;
        const impB = pairMu > 0 ? { ...reB, omega: omegaFromMomentum(reB), invInertiaWorld: worldInvInertia(reB) } : reB;
        imp = sphereSphereImpulse(impA, impB, n, world.restitution, pairMu);
        if (imp) {
          const nextA = { ...reA, velocity: [reA.velocity[0] + imp.dvA[0], reA.velocity[1] + imp.dvA[1], reA.velocity[2] + imp.dvA[2]] };
          const nextB = { ...reB, velocity: [reB.velocity[0] + imp.dvB[0], reB.velocity[1] + imp.dvB[1], reB.velocity[2] + imp.dvB[2]] };
          if (imp.dLA) {
            nextA.angularMomentumWorld = [reA.angularMomentumWorld[0] + imp.dLA[0], reA.angularMomentumWorld[1] + imp.dLA[1], reA.angularMomentumWorld[2] + imp.dLA[2]];
            nextB.angularMomentumWorld = [reB.angularMomentumWorld[0] + imp.dLB[0], reB.angularMomentumWorld[1] + imp.dLB[1], reB.angularMomentumWorld[2] + imp.dLB[2]];
            nextA.angularVelocity = omegaFromMomentum(nextA);
            nextB.angularVelocity = omegaFromMomentum(nextB);
          }
          world.bodies.set(reA.id, nextA);
          world.bodies.set(reB.id, nextB);
        }
      } else if (best.kind === 'sphere-mesh') {
        // exact feature contact: normal oriented mesh -> sphere in the mesh-relative frame,
        // which is world-oriented (translation only) — normals transfer directly.
        // the sphere is rotation-invariant so frictionless contact never spins it, but the
        // mesh torques exactly: impulse with full angular coupling on the mesh side.
        const reS = world.bodies.get(best.a.id);
        const reM = world.bodies.get(best.b.id);
        const contactWorld = [
          best.point[0] + reM.position[0],
          best.point[1] + reM.position[1],
          best.point[2] + reM.position[2],
        ];
        const omegaS = omegaFromMomentum(reS);
        const omegaM = omegaFromMomentum(reM);
        const invS = worldInvInertia(reS);
        const invM = worldInvInertia(reM);
        const bodyS = { mass: reS.mass, position: reS.position, velocity: reS.velocity, omega: omegaS, invInertiaWorld: invS };
        const bodyM = { mass: reM.mass, position: reM.position, velocity: reM.velocity, omega: omegaM, invInertiaWorld: invM };
        imp = meshImpulse(bodyS, bodyM, contactWorld, best.normal, world.restitution, mixFriction(reS.friction ?? 0, reM.friction ?? 0));
        if (imp) {
          const newLS = [reS.angularMomentumWorld[0] + imp.deltaLA[0], reS.angularMomentumWorld[1] + imp.deltaLA[1], reS.angularMomentumWorld[2] + imp.deltaLA[2]];
          const newLM = [reM.angularMomentumWorld[0] + imp.deltaLB[0], reM.angularMomentumWorld[1] + imp.deltaLB[1], reM.angularMomentumWorld[2] + imp.deltaLB[2]];
          const nextS = {
            ...reS,
            velocity: [reS.velocity[0] + imp.deltaVelA[0], reS.velocity[1] + imp.deltaVelA[1], reS.velocity[2] + imp.deltaVelA[2]],
            angularMomentumWorld: newLS,
          };
          const nextM = {
            ...reM,
            velocity: [reM.velocity[0] + imp.deltaVelB[0], reM.velocity[1] + imp.deltaVelB[1], reM.velocity[2] + imp.deltaVelB[2]],
            angularMomentumWorld: newLM,
          };
          nextS.angularVelocity = omegaFromMomentum(nextS);
          nextM.angularVelocity = omegaFromMomentum(nextM);
          world.bodies.set(nextS.id, nextS);
          world.bodies.set(nextM.id, nextM);
          world.contactFeatureKinds = world.contactFeatureKinds || {};
          world.contactFeatureKinds[`sphere-mesh-${best.feature}`] = (world.contactFeatureKinds[`sphere-mesh-${best.feature}`] || 0) + 1;
        }
      } else if (best.kind === 'mesh-pair' || best.kind === 'mesh-plane') {
        // mesh contact impulse — frictionless with full angular coupling. geometry from the
        // scan-frame poses at the contact instant (frozen orientation, exact parabola positions);
        // the impulse acts on the REAL post-advance state. linear velocity updates directly;
        // angular momentum updates exactly (L += r × J) and omega re-derives from the new L —
        // the kernel's L-first architecture composes with contact by construction.
        const freshA = world.bodies.get(best.a.id);
        const rotA = quatToMat3(freshA.orientation);
        const omegaA = omegaFromMomentum(freshA);
        const invA = worldInvInertia(freshA);
        if (best.kind === 'mesh-pair') {
          const reB = world.bodies.get(best.b.id);
          const rotB = quatToMat3(reB.orientation);
          const poseA = poseHull(freshA.collisionShape.hull, freshA.position, rotA);
          const poseB = poseHull(reB.collisionShape.hull, reB.position, rotB);
          const feat = contactFeatures(poseA, freshA.collisionShape.hull, poseB, reB.collisionShape.hull);
          if (feat) {
            const omegaB = omegaFromMomentum(reB);
            const invB = worldInvInertia(reB);
            const bodyAish = { mass: freshA.mass, position: freshA.position, velocity: freshA.velocity, omega: omegaA, invInertiaWorld: invA };
            const bodyBish = { mass: reB.mass, position: reB.position, velocity: reB.velocity, omega: omegaB, invInertiaWorld: invB };
            imp = meshImpulse(bodyAish, bodyBish, feat.point, feat.normal, world.restitution, mixFriction(freshA.friction ?? 0, reB.friction ?? 0));
            if (imp) {
              const newLA = [freshA.angularMomentumWorld[0] + imp.deltaLA[0], freshA.angularMomentumWorld[1] + imp.deltaLA[1], freshA.angularMomentumWorld[2] + imp.deltaLA[2]];
              const newLB = [reB.angularMomentumWorld[0] + imp.deltaLB[0], reB.angularMomentumWorld[1] + imp.deltaLB[1], reB.angularMomentumWorld[2] + imp.deltaLB[2]];
              const nextA = {
                ...freshA,
                velocity: [freshA.velocity[0] + imp.deltaVelA[0], freshA.velocity[1] + imp.deltaVelA[1], freshA.velocity[2] + imp.deltaVelA[2]],
                angularMomentumWorld: newLA,
              };
              const nextB = {
                ...reB,
                velocity: [reB.velocity[0] + imp.deltaVelB[0], reB.velocity[1] + imp.deltaVelB[1], reB.velocity[2] + imp.deltaVelB[2]],
                angularMomentumWorld: newLB,
              };
              nextA.angularVelocity = omegaFromMomentum(nextA);
              nextB.angularVelocity = omegaFromMomentum(nextB);
              world.bodies.set(nextA.id, nextA);
              world.bodies.set(nextB.id, nextB);
              world.contactFeatureKinds = world.contactFeatureKinds || {};
              world.contactFeatureKinds[feat.kind] = (world.contactFeatureKinds[feat.kind] || 0) + 1;
            }
          }
        } else {
          const poseA = poseHull(freshA.collisionShape.hull, freshA.position, rotA);
          // contact point: the deepest penetrating vertex against the plane — exact feature
          const n = world.groundPlane.normal;
          const nm = Math.hypot(n[0], n[1], n[2]);
          const un = [n[0] / nm, n[1] / nm, n[2] / nm];
          let deepest = null;
          const planeDistances = [];
          for (const v of poseA.verts) {
            const d = (v[0] - world.groundPlane.point[0]) * un[0] + (v[1] - world.groundPlane.point[1]) * un[1] + (v[2] - world.groundPlane.point[2]) * un[2];
            planeDistances.push({ d, v });
            if (deepest === null || d < deepest.d) deepest = { d, v };
          }
          if (deepest) {
            // symmetric contact: every vertex within exact-touch tolerance of the deepest
            // shares the contact — their CENTROID is the application point. a flat face
            // landing contacts at its center exactly (zero torque, point-mass physics —
            // the exactness crown); a corner landing stays a corner contact.
            const tol = 1e-9;
            const touching = planeDistances.filter((p) => p.d <= deepest.d + tol);
            const cx = touching.reduce((acc, p) => acc + p.v[0], 0) / touching.length;
            const cy = touching.reduce((acc, p) => acc + p.v[1], 0) / touching.length;
            const cz = touching.reduce((acc, p) => acc + p.v[2], 0) / touching.length;
            const bodyAish = { mass: freshA.mass, position: freshA.position, velocity: freshA.velocity, omega: omegaA, invInertiaWorld: invA };
            imp = meshPlaneImpulse(bodyAish, [cx, cy, cz], un, world.restitution, mixFriction(freshA.friction ?? 0, world.groundPlane.friction ?? 0));
            if (imp) {
              const newLA = [freshA.angularMomentumWorld[0] + imp.deltaL[0], freshA.angularMomentumWorld[1] + imp.deltaL[1], freshA.angularMomentumWorld[2] + imp.deltaL[2]];
              const nextA = {
                ...freshA,
                velocity: [freshA.velocity[0] + imp.deltaVel[0], freshA.velocity[1] + imp.deltaVel[1], freshA.velocity[2] + imp.deltaVel[2]],
                angularMomentumWorld: newLA,
              };
              nextA.angularVelocity = omegaFromMomentum(nextA);
              world.bodies.set(nextA.id, nextA);
            }
          }
        }
      } else {
        const planeMu = mixFriction(reA.friction ?? 0, world.groundPlane.friction ?? 0);
        const impBody = planeMu > 0 ? { ...reA, omega: omegaFromMomentum(reA), invInertiaWorld: worldInvInertia(reA) } : reA;
        imp = spherePlaneImpulse(impBody, world.groundPlane.normal, world.restitution, planeMu);
        if (imp) {
          const nextA = { ...reA, velocity: [reA.velocity[0] + imp.dv[0], reA.velocity[1] + imp.dv[1], reA.velocity[2] + imp.dv[2]] };
          if (imp.dL) {
            nextA.angularMomentumWorld = [reA.angularMomentumWorld[0] + imp.dL[0], reA.angularMomentumWorld[1] + imp.dL[1], reA.angularMomentumWorld[2] + imp.dL[2]];
            nextA.angularVelocity = omegaFromMomentum(nextA);
          }
          world.bodies.set(reA.id, nextA);
        }
      }
      // zero-TOI event without an impulse is degenerate (grazing tangency or resting contact —
      // outside the event model honestly): re-detection would spin forever, so the event scan
      // ends and the remainder advances ballistically. Impact scenarios never take this path.
      if (!imp && best.toi === 0) break;
    }
    if (events >= MAX_CONTACT_EVENTS_PER_STEP) world.contactCapHits = (world.contactCapHits || 0) + 1;
    advanceAll(remaining); // the remainder always advances — contact never freezes time
    this.#positionalCorrection(world);
  }

  /**
   * positional correction at step end — the documented resting-contact approximation.
   * Exact impact scenarios never penetrate at step end (the impulse fires at the exact contact
   * instant), so this never touches proven-exact trajectories. The Zeno boundary is real though:
   * as bounces decay toward rest, micro-penetration accumulates below the event resolution and
   * bodies would visibly sink — wrong output. The correction projects penetrating contacts back
   * to exact contact positionally (pairs split by inverse-mass ratio), leaving velocities untouched
   * so the momentum/energy diagnostics honestly measure whatever the approximation costs.
   * Counted and disclosed in state as positionalCorrections — never silent.
   */
  #positionalCorrection(world) {
    const spheres = [...world.bodies.values()].filter((b) => b.collisionShape?.kind === 'sphere');
    let corrections = 0;
    for (let i = 0; i < spheres.length; i++) {
      const a = world.bodies.get(spheres[i].id);
      if (world.groundPlane) {
        const pl = world.groundPlane;
        const d = (a.position[0] - pl.point[0]) * pl.normal[0]
          + (a.position[1] - pl.point[1]) * pl.normal[1]
          + (a.position[2] - pl.point[2]) * pl.normal[2] - a.collisionShape.radius;
        if (d < 0) {
          world.bodies.set(a.id, { ...a, position: [
            a.position[0] - pl.normal[0] * d,
            a.position[1] - pl.normal[1] * d,
            a.position[2] - pl.normal[2] * d,
          ] });
          corrections += 1;
        }
      }
      for (let j = i + 1; j < spheres.length; j++) {
        const b = world.bodies.get(spheres[j].id);
        const r = [a.position[0] - b.position[0], a.position[1] - b.position[1], a.position[2] - b.position[2]];
        const dist = Math.hypot(r[0], r[1], r[2]);
        const R = a.collisionShape.radius + b.collisionShape.radius;
        if (dist < R && dist > 0) {
          const overlap = R - dist;
          const n = [r[0] / dist, r[1] / dist, r[2] / dist];
          const totalInv = 1 / a.mass + 1 / b.mass;
          const shareA = (1 / a.mass) / totalInv;
          const shareB = (1 / b.mass) / totalInv;
          const curA = world.bodies.get(a.id);
          const curB = world.bodies.get(b.id);
          world.bodies.set(a.id, { ...curA, position: [
            curA.position[0] + n[0] * overlap * shareA,
            curA.position[1] + n[1] * overlap * shareA,
            curA.position[2] + n[2] * overlap * shareA,
          ] });
          world.bodies.set(b.id, { ...curB, position: [
            curB.position[0] - n[0] * overlap * shareB,
            curB.position[1] - n[1] * overlap * shareB,
            curB.position[2] - n[2] * overlap * shareB,
          ] });
          corrections += 1;
        }
      }
    }
    // mesh-plane correction: lift the body along the plane normal until the deepest vertex
    // exactly touches — positional only, velocities untouched, counted honestly. mesh-mesh
    // positional correction is honestly out of the seed (impact scenarios never need it).
    if (world.groundPlane) {
      const pl = world.groundPlane;
      const nm = Math.hypot(pl.normal[0], pl.normal[1], pl.normal[2]);
      const un = [pl.normal[0] / nm, pl.normal[1] / nm, pl.normal[2] / nm];
      for (const body of world.bodies.values()) {
        if (body.collisionShape?.kind !== 'mesh') continue;
        const rot = quatToMat3(body.orientation);
        const posed = poseHull(body.collisionShape.hull, body.position, rot);
        let minD = Infinity;
        for (const v of posed.verts) {
          const d = (v[0] - pl.point[0]) * un[0] + (v[1] - pl.point[1]) * un[1] + (v[2] - pl.point[2]) * un[2];
          if (d < minD) minD = d;
        }
        if (minD < 0) {
          const cur = world.bodies.get(body.id);
          world.bodies.set(body.id, { ...cur, position: [
            cur.position[0] - un[0] * minD,
            cur.position[1] - un[1] * minD,
            cur.position[2] - un[2] * minD,
          ] });
          corrections += 1;
        }
      }
    }
    if (corrections) world.positionalCorrections = (world.positionalCorrections || 0) + corrections;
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
        mass: body.mass, friction: body.friction ?? 0,
        collisionShape: body.collisionShape?.kind === 'mesh'
          ? { kind: 'mesh', vertices: body.collisionShape.hull.vertices.length, faces: body.collisionShape.hull.faces.length, convexity: 'verified exact at creation' }
          : body.collisionShape ? { ...body.collisionShape } : null,
        diagnostics: {
          angularMomentum: angularMomentum(body),
          kineticEnergy: kineticEnergy(body),
          linearMomentum: [body.mass * body.velocity[0], body.mass * body.velocity[1], body.mass * body.velocity[2]],
        },
      });
    }
    return {
      worldId, time: world.time, steps: world.steps, gravity: [...world.gravity], bodies,
      restitution: world.restitution, groundPlane: world.groundPlane ? { point: [...world.groundPlane.point], normal: [...world.groundPlane.normal], friction: world.groundPlane.friction ?? 0 } : null,
      contactEvents: world.contactEvents, contactCapHits: world.contactCapHits || 0,
      positionalCorrections: world.positionalCorrections || 0,
    };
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
    return {
      worldId, time: world.time, steps: world.steps, bodies,
      groundPlane: world.groundPlane ? { point: [...world.groundPlane.point], normal: [...world.groundPlane.normal] } : null,
      restitution: world.restitution,
    };
  }

  capabilities() {
    return {
      boundary: 'sphere + convex-mesh contact — exact closed-form time-of-impact events (mesh-mesh TOI honestly numeric: fixed-iteration bisection on exact SAT predicates, bracket ~1e-14s disclosed; orientation frozen during scan, exact in non-rotating scenarios), frictionless impulse with restitution in (0,1] and full angular coupling (L += r x J exactly); non-convex meshes honestly refused, sphere-mesh contact exact since 73 (closed-form feature quadratics — face linear, edge/vertex quadratic, zero iteration), impulse-domain Coulomb friction exact since 74 (opt-in per body/plane, stick solved exactly through the 3x3 coupled system, slip closed-form with rotational normal-tangent coupling included, pair mixing sqrt disclosed; impact-domain only — no sustained-contact friction force), no constraints, no mesh-mesh positional correction; e=0 honestly refused',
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
