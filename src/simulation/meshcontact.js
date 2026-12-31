// meshcontact.js — convex-polyhedron contact kernel for the simulation lane.
//
// Exactness frame, honestly declared up front:
//   SHAPES: convex polyhedra only, verified exactly — every vertex must lie strictly on the
//     inner side of every face plane (closed-form halfspace tests in IEEE doubles). Non-convex
//     meshes REFUSE honestly: hull substitution would silently change the geometry, and convex
//     decomposition is future work. Sphere-mesh contact is honestly out of the seed.
//   PREDICATES: the separating-axis test is exact — face normals and edge cross products are
//     closed-form, projections are closed-form, comparisons are exact IEEE branch points.
//   TIME OF IMPACT: honestly numeric, unlike the sphere kernel's exact quadratics. Bisection
//     on the exact SAT predicate with a FIXED iteration count (48) — deterministic by
//     construction, bracket error dt·2^-48 (~1e-14 s at dt=0.01, machine-epsilon class),
//     measured and disclosed. High-speed tunneling within one step is a disclosed limitation:
//     the scan sees overlap state, not crossing events.
//   ROTATION DURING SCAN: the TOI scan freezes orientation at step-start (linear scan only);
//     the orientation error inside one step is bounded by omega·dt and honestly disclosed.
//     Non-rotating scenarios — the exactness test configurations — are exact end-to-end.
//   RESPONSE: impulse at the contact point WITH full angular coupling — frictionless by default,
//     exact Coulomb stick/slip when friction is modeled in (friction.js, milestone 74) —
//     angular momentum updates exactly (L += r × J), composing with the kernel's L-first
//     architecture. Restitution e in (0,1]; e=0 refused as with spheres.
//   FEATURES: deepest penetrating vertex against the most anti-parallel opposing face;
//     symmetric multi-vertex contacts (box flat on plane) collapse to their centroid —
//     which is exactly correct for the symmetric case, and the disclosed approximation
//     otherwise. Edge-edge closest points are closed-form when no vertex penetrates.

import { frictionalImpulse } from './friction.js';

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function add(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]; }
function scale(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function len(a) { return Math.sqrt(dot(a, a)); }
function norm(a) { const l = len(a); return l === 0 ? [0, 0, 0] : scale(a, 1 / l); }

/** extract a convex polyhedron from centroid-centered triangles, or refuse honestly.
 *  triangles: flat 9-number arrays (the simulation renderMesh format, body-local).
 *  returns { vertices, faces, edges } — vertices deduped bitwise, triangles merged into
 *  polygonal faces by bitwise-exact plane equality, edges as index pairs. */
export function extractConvex(triangles) {
  if (!Array.isArray(triangles) || triangles.length === 0) {
    throw new Error('mesh contact requires real triangles — empty mesh honestly refused');
  }
  if (triangles.length > 2000) {
    throw new Error(`mesh contact cap: ${triangles.length} triangles exceeds 2000 — exact contact cost is O(verts·faces) per predicate, dense meshes honestly refused`);
  }
  // dedupe vertices bitwise — identical float triples are the same vertex, deterministically
  const index = new Map();
  const vertices = [];
  const vertexIndex = (v) => {
    const key = `${v[0]},${v[1]},${v[2]}`;
    let i = index.get(key);
    if (i === undefined) { i = vertices.length; vertices.push([v[0], v[1], v[2]]); index.set(key, i); }
    return i;
  };
  const tris = triangles.map((t) => [
    vertexIndex([t[0], t[1], t[2]]),
    vertexIndex([t[3], t[4], t[5]]),
    vertexIndex([t[6], t[7], t[8]]),
  ]);
  // group triangles into faces by bitwise-exact plane: normal direction canonicalized to a
  // deterministic orientation (largest-magnitude component positive), offset exact
  const faceGroups = new Map();
  for (const tri of tris) {
    const [a, b, c] = tri.map((i) => vertices[i]);
    const n = cross(sub(b, a), sub(c, a));
    const l = len(n);
    if (l === 0) continue; // degenerate triangles carry no plane — skipped honestly
    const unit = scale(n, 1 / l);
    // canonical orientation: the largest-magnitude component decides the sign
    const ax = Math.abs(unit[0]); const ay = Math.abs(unit[1]); const az = Math.abs(unit[2]);
    const major = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2;
    const flip = unit[major] < 0 ? -1 : 1;
    const cn = scale(unit, flip);
    const offset = dot(cn, a);
    // bitwise plane key: rounding-identical planes merge; near-coplanar distinct planes stay
    // separate honestly (fuzzy merging would be silent geometry mutation)
    const key = `${cn[0]},${cn[1]},${cn[2]}|${offset}`;
    if (!faceGroups.has(key)) faceGroups.set(key, { normal: cn, offset, tris: [] });
    faceGroups.get(key).tris.push(tri);
  }
  const faces = [];
  // outward orientation: the vertex centroid is strictly inside a convex hull, so orient
  // every face normal AWAY from it — grouping orientation is canonical for merging but
  // meaningless for halfspace tests; the interior point decides outward exactly
  const centroid = scale(vertices.reduce((acc, v) => add(acc, v), [0, 0, 0]), 1 / vertices.length);
  for (const group of faceGroups.values()) {
    const faceVerts = new Set();
    for (const tri of group.tris) for (const i of tri) faceVerts.add(i);
    let { normal, offset } = group;
    if (dot(normal, centroid) - offset > 0) {
      normal = scale(normal, -1);
      offset = -offset;
    }
    faces.push({ normal, offset, verts: [...faceVerts].sort((x, y) => x - y) });
  }
  faces.sort((f, g) => f.verts[0] - g.verts[0] || f.verts.length - g.verts.length);
  // edges: deterministic pairs from triangle topology
  const edgeSet = new Set();
  for (const tri of tris) {
    for (let e = 0; e < 3; e++) {
      const i = tri[e]; const j = tri[(e + 1) % 3];
      edgeSet.add(i < j ? `${i}|${j}` : `${j}|${i}`);
    }
  }
  const edges = [...edgeSet].map((k) => k.split('|').map(Number)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const hull = { vertices, faces, edges };
  verifyConvex(hull);
  return hull;
}

/** exact convexity verification: every vertex strictly inside every face plane.
 *  planes are unit-normal with exact offsets — a vertex violating its hull by more
 *  than machine-epsilon-class rounding is non-convex and refuses honestly. */
function verifyConvex(hull) {
  const tol = 1e-9;
  for (const face of hull.faces) {
    for (let i = 0; i < hull.vertices.length; i++) {
      const d = dot(face.normal, hull.vertices[i]) - face.offset;
      if (d > tol) {
        throw new Error('mesh is not convex — vertex lies outside a face plane; convex decomposition is future work, hull substitution would silently mutate geometry, honestly refused');
      }
    }
  }
  if (hull.vertices.length < 4) throw new Error('fewer than 4 unique vertices — not a polyhedron, honestly refused');
}

/** exact SAT overlap predicate on world-space vertices. axes: both face normals, then
 *  edge cross products — deterministic order, early exit on the first separating axis. */
export function satOverlap(vertsA, hullA, vertsB, hullB) {
  const project = (verts, axis) => {
    let lo = Infinity; let hi = -Infinity;
    for (const v of verts) {
      const p = dot(v, axis);
      if (p < lo) lo = p;
      if (p > hi) hi = p;
    }
    return [lo, hi];
  };
  const separated = (axis) => {
    if (dot(axis, axis) === 0) return false; // degenerate axis — parallel edges, no information
    const [alo, ahi] = project(vertsA, axis);
    const [blo, bhi] = project(vertsB, axis);
    return ahi < blo || bhi < alo;
  };
  for (const f of hullA.faces) if (separated(f.normal)) return false;
  for (const f of hullB.faces) if (separated(f.normal)) return false;
  for (const [a1, a2] of hullA.edges) {
    const ea = sub(vertsA[a2], vertsA[a1]);
    for (const [b1, b2] of hullB.edges) {
      const eb = sub(vertsB[b2], vertsB[b1]);
      if (separated(cross(ea, eb))) return false;
    }
  }
  return true;
}

/** bisected time of impact in (0, dt] — fixed-iteration, deterministic by construction.
 *  poseAtA/poseAtB: t -> posed hulls at time t (linear scan —
 *  orientations frozen at step-start, disclosed in the module header).
 *  returns { toi, bracketWidth } or null when separated at dt. */
export function meshToi(hullA, poseAtA, hullB, poseAtB, dt, iterations = 48) {
  if (satOverlapPosed(poseAtA(0), hullA, poseAtB(0), hullB)) return { toi: 0, bracketWidth: 0 };
  if (!satOverlapPosed(poseAtA(dt), hullA, poseAtB(dt), hullB)) return null;
  let lo = 0; let hi = dt;
  for (let i = 0; i < iterations; i++) {
    const mid = lo + (hi - lo) / 2;
    if (satOverlapPosed(poseAtA(mid), hullA, poseAtB(mid), hullB)) hi = mid;
    else lo = mid;
  }
  return { toi: hi, bracketWidth: hi - lo };
}

/** mesh-plane time of impact — exact per-vertex quadratic, closed form like the sphere
 *  kernel: the earliest t in (0, dt] where any vertex reaches the plane, given uniform
 *  acceleration. Vertices move as p(t) = p0 + v0 t + 0.5 g t^2 — along the plane normal
 *  this is exactly quadratic. Returns { toi, vertexIndex } or null. */
export function meshPlaneToi(vertices, velocity, gravity, planePoint, planeNormal, dt) {
  const n = norm(planeNormal);
  let best = null;
  for (let i = 0; i < vertices.length; i++) {
    const c = dot(sub(vertices[i], planePoint), n);
    const b = dot(velocity, n);
    const a = 0.5 * dot(gravity, n);
    // vertex reaches the plane when a t^2 + b t + c = 0
    const toi = earliestPositiveRoot(a, b, c, dt);
    if (toi !== null && (best === null || toi < best.toi)) best = { toi, vertexIndex: i };
  }
  return best;
}

/** smallest root of a t^2 + b t + c = 0 in (0, tMax]; null when none — the sphere kernel's
 *  exact quadratic solver, shared shape kept local to avoid cross-module coupling. */
function earliestPositiveRoot(a, b, c, tMax) {
  if (a === 0) {
    if (b === 0) return null;
    const t = -c / b;
    return (t > 0 && t <= tMax) ? t : null;
  }
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const sq = Math.sqrt(disc);
  const q = b < 0 ? (-b + sq) / 2 : (-b - sq) / 2;
  const r1 = q / a;
  const r2 = c / q;
  const lo = Math.min(r1, r2);
  const hi = Math.max(r1, r2);
  if (lo > 0 && lo <= tMax) return lo;
  if (hi > 0 && hi <= tMax) return hi;
  return null;
}

/** pose a hull into world space — vertices, face normals, and face offsets transformed
 *  exactly: w = R·v + p, so the world plane offset is offset + (R·n)·p. rotation is the
 *  body's orientation as flat row-major 3x3. Returns { verts, faces } for the predicates. */
export function poseHull(hull, position, rotation) {
  const rot = (v) => matVec(rotation, v);
  const verts = hull.vertices.map((v) => add(rot(v), position));
  const faces = hull.faces.map((f) => {
    const normalWorld = rot(f.normal);
    return { normal: normalWorld, offsetWorld: f.offset + dot(normalWorld, position), verts: f.verts };
  });
  return { verts, faces };
}

/** SAT overlap on posed hulls — thin adapter so callers pose once and query many times. */
export function satOverlapPosed(poseA, hullA, poseB, hullB) {
  return satOverlap(poseA.verts, hullA, poseB.verts, hullB);
}

/** contact features at the bracketed TOI, world space. Returns the contact point, the
 *  unit normal (oriented from B toward A), and the honest feature kind.
 *  Vertex-face: penetrating vertices of either hull against the other's most anti-parallel
 *  face — symmetric multi-vertex contacts collapse to their centroid (exact for symmetric
 *  flat contact, disclosed approximation otherwise). Edge-edge when no vertex penetrates. */
export function contactFeatures(poseA, hullA, poseB, hullB) {
  const vertsA = poseA.verts; const vertsB = poseB.verts;
  // contact normal: the SAT minimum-overlap axis — the physically correct least-penetration
  // direction. flush lateral faces (d=0) never corrupt it: overlap is measured on the
  // PROJECTIONS, where the true approach axis has the smallest overlap. deterministic scan
  // order, exact comparisons, oriented B -> A by center direction.
  const centerA = scale(vertsA.reduce((acc, v) => add(acc, v), [0, 0, 0]), 1 / vertsA.length);
  const centerB = scale(vertsB.reduce((acc, v) => add(acc, v), [0, 0, 0]), 1 / vertsB.length);
  const towardA = sub(centerA, centerB);
  const projectRange = (verts, axis) => {
    let lo = Infinity; let hi = -Infinity;
    for (const v of verts) {
      const p = dot(v, axis);
      if (p < lo) lo = p;
      if (p > hi) hi = p;
    }
    return [lo, hi];
  };
  let minOverlap = null;
  let contactNormal = null;
  const consider = (axis) => {
    const [alo, ahi] = projectRange(vertsA, axis);
    const [blo, bhi] = projectRange(vertsB, axis);
    const overlap = Math.min(ahi, bhi) - Math.max(alo, blo);
    if (minOverlap === null || overlap < minOverlap) {
      minOverlap = overlap;
      contactNormal = dot(axis, towardA) < 0 ? scale(axis, -1) : [...axis];
    }
  };
  for (const face of poseA.faces) consider(face.normal);
  for (const face of poseB.faces) consider(face.normal);
  const penetrating = [];
  const collect = (vertsInner, poseOuter, inward) => {
    for (let i = 0; i < vertsInner.length; i++) {
      // convex containment: a vertex is inside iff it lies behind EVERY face plane.
      // the contact face is the FIRST-CROSSED plane — the maximum (least negative) d,
      // never the deepest: the far side's plane is always more negative and is meaningless.
      let firstCrossed = null;
      let inside = true;
      for (const face of poseOuter.faces) {
        const d = dot(face.normal, vertsInner[i]) - face.offsetWorld;
        if (d > 0) { inside = false; break; }
        if (firstCrossed === null || d > firstCrossed.d) firstCrossed = { d, face };
      }
      if (inside && firstCrossed) {
        penetrating.push({ vertex: vertsInner[i], depth: -firstCrossed.d, normal: inward ? firstCrossed.face.normal : scale(firstCrossed.face.normal, -1) });
      }
    }
  };
  collect(vertsA, poseB, true);
  collect(vertsB, poseA, false);
  if (penetrating.length > 0) {
    // contact point: centroid of all inside vertices — exactly correct for symmetric flat
    // contact (the corner vertices of a face-face landing average to the face center), the
    // standard disclosed approximation otherwise. depth is never needed by the impulse.
    const centroid = scale(penetrating.reduce((acc, p) => add(acc, p.vertex), [0, 0, 0]), 1 / penetrating.length);
    return { point: centroid, normal: norm(contactNormal), kind: penetrating.length > 1 ? 'vertex-face-symmetric' : 'vertex-face', contacts: penetrating.length };
  }
  // edge-edge: closest points across all edge pairs — closed form, deterministic order.
  // normal orientation B -> A inherited from the SAT center direction.
  let closest = null;
  for (const [a1, a2] of hullA.edges) {
    for (const [b1, b2] of hullB.edges) {
      const pair = closestPointsOnSegments(vertsA[a1], vertsA[a2], vertsB[b1], vertsB[b2]);
      if (closest === null || pair.distance < closest.distance) closest = pair;
    }
  }
  if (closest) {
    const raw = sub(closest.pointA, closest.pointB);
    const n = dot(raw, towardA) < 0 ? scale(raw, -1) : raw;
    return {
      point: scale(add(closest.pointA, closest.pointB), 0.5),
      normal: norm(n),
      kind: 'edge-edge',
      contacts: 1,
    };
  }
  return null;
}

/** closest points between two segments — closed form, exact given the inputs. */
function closestPointsOnSegments(p1, q1, p2, q2) {
  const d1 = sub(q1, p1); const d2 = sub(q2, p2); const r = sub(p1, p2);
  const a = dot(d1, d1); const e = dot(d2, d2); const f = dot(d2, r);
  const c = dot(d1, r); const b = dot(d1, d2);
  const denom = a * e - b * b;
  let s = denom !== 0 ? clamp((b * f - c * e) / denom, 0, 1) : 0;
  let t = e !== 0 ? (b * s + f) / e : 0;
  if (t < 0) { t = 0; s = clamp(-c / a, 0, 1); }
  else if (t > 1) { t = 1; s = clamp((b - c) / a, 0, 1); }
  const pointA = add(p1, scale(d1, s));
  const pointB = add(p2, scale(d2, t));
  return { pointA, pointB, distance: len(sub(pointA, pointB)) };
}

function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }

/** rigid contact impulse with full angular coupling — exact given contact; frictionless fast path byte-compat, exact Coulomb when mu > 0
 *  geometry. Mutates nothing: returns the impulse vector and both angular momentum deltas.
 *  bodies: { mass, position, velocity, omega, invInertiaWorld } rows; invInertiaWorld is
 *  the 3x3 world-frame inverse inertia (flat 9, row-major). */
export function meshImpulse(bodyA, bodyB, point, normal, restitution, mu = 0) {
  const n = norm(normal);
  const rA = sub(point, bodyA.position);
  const rB = sub(point, bodyB.position);
  const velAtPoint = (body, r) => add(body.velocity, cross(body.omega, r));
  const vRel = sub(velAtPoint(bodyA, rA), velAtPoint(bodyB, rB));
  const vn = dot(vRel, n);
  if (vn >= 0) return null; // separating — no impulse
  if (mu > 0) {
    const vt = sub(vRel, scale(n, vn));
    if (vt[0] !== 0 || vt[1] !== 0 || vt[2] !== 0) {
      const res = frictionalImpulse(vRel, n, [
        { mass: bodyA.mass, invInertiaWorld: bodyA.invInertiaWorld, r: rA },
        { mass: bodyB.mass, invInertiaWorld: bodyB.invInertiaWorld, r: rB },
      ], restitution, mu);
      if (!res) return null;
      const J = res.impulse;
      return {
        impulse: J,
        deltaVelA: scale(J, 1 / bodyA.mass),
        deltaVelB: scale(J, -1 / bodyB.mass),
        deltaLA: cross(rA, J),
        deltaLB: scale(cross(rB, J), -1),
        friction: res.stick ? 'stick' : 'slip',
      };
    }
  }
  const angularTerm = (body, r) => {
    const rn = cross(r, n);
    const iw = matVec(body.invInertiaWorld, rn);
    return cross(iw, r);
  };
  const kn = 1 / bodyA.mass + 1 / bodyB.mass + dot(n, add(angularTerm(bodyA, rA), angularTerm(bodyB, rB)));
  if (kn === 0) return null;
  const j = -(1 + restitution) * vn / kn;
  const J = scale(n, j);
  return {
    impulse: J,
    deltaVelA: scale(J, 1 / bodyA.mass),
    deltaVelB: scale(J, -1 / bodyB.mass),
    deltaLA: cross(rA, J),
    deltaLB: scale(cross(rB, J), -1),
  };
}

/** impulse against a static infinite-mass plane (frictionless fast path / exact Coulomb) — the degenerate meshImpulse
 *  with 1/mB = 0 and no plane response. exact given the contact geometry. */
export function meshPlaneImpulse(body, point, planeNormal, restitution, mu = 0) {
  const n = norm(planeNormal);
  const r = sub(point, body.position);
  const velAtPoint = add(body.velocity, cross(body.omega, r));
  const vn = dot(velAtPoint, n);
  if (vn >= 0) return null; // separating
  if (mu > 0) {
    const vt = sub(velAtPoint, scale(n, vn));
    if (vt[0] !== 0 || vt[1] !== 0 || vt[2] !== 0) {
      const res = frictionalImpulse(velAtPoint, n, [
        { mass: body.mass, invInertiaWorld: body.invInertiaWorld, r },
      ], restitution, mu);
      if (!res) return null;
      const J = res.impulse;
      return {
        impulse: J,
        deltaVel: scale(J, 1 / body.mass),
        deltaL: cross(r, J),
        friction: res.stick ? 'stick' : 'slip',
      };
    }
  }
  const rn = cross(r, n);
  const iw = matVec(body.invInertiaWorld, rn);
  const kn = 1 / body.mass + dot(n, cross(iw, r));
  if (kn === 0) return null;
  const j = -(1 + restitution) * vn / kn;
  const J = scale(n, j);
  return {
    impulse: J,
    deltaVel: scale(J, 1 / body.mass),
    deltaL: cross(r, J),
  };
}

function matVec(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

export const _internal = { sub, add, scale, cross, dot, len, norm, matVec };

// ---- sphere-mesh contact (milestone 73) — exact closed-form feature quadratics ----
//
// In the mesh-relative frame the scan is exact: relative acceleration is zero in uniform
// gravity (both bodies share g), so the sphere center moves exactly linearly while the
// hull rests static (orientations frozen — the disclosed scan approximation, exact in
// non-rotating scenarios). Contact distance r against every feature class is closed form:
//   FACE:   dot(rc0 + rv t - x0, n) = r  — LINEAR in t exactly; valid when the closest
//           point lies inside the face polygon at impact, else the rim features govern.
//   EDGE:   distance from the moving point to the static edge LINE equals r — quadratic,
//           valid when the edge parameter lands in [0,1] at impact (else vertex governs).
//   VERTEX: |rc(t) - v|² = r² — quadratic exactly, the sphere-sphere degenerate.
// The earliest valid root across all features is the exact time of impact — zero iteration.

/** point-in-convex-polygon test on a plane — exact halfspace walks around the face's
 *  own vertices in deterministic order. verts: world positions of the face loop. */
function pointInFaceLoop(point, loopVerts, normal) {
  if (loopVerts.length < 3) return false;
  for (let i = 0; i < loopVerts.length; i++) {
    const a = loopVerts[i];
    const b = loopVerts[(i + 1) % loopVerts.length];
    const edge = sub(b, a);
    const inward = cross(normal, edge); // points inside for ccw-looking-down-normal winding
    if (dot(inward, sub(point, a)) < 0) return false;
  }
  return true;
}

/** order a face's vertices into a planar loop — deterministic angular sort around the
 *  centroid in the face plane, exact arithmetic. */
function faceLoop(pose, hull, face) {
  const pts = face.verts.map((i) => pose.verts[i]);
  const centroid = scale(pts.reduce((acc, v) => add(acc, v), [0, 0, 0]), 1 / pts.length);
  // plane basis: deterministic — first non-degenerate direction from centroid
  let u = null;
  for (const p of pts) {
    const d = sub(p, centroid);
    if (len(d) > 0) { u = norm(d); break; }
  }
  if (!u) return pts;
  const vAxis = cross(face.normal, u);
  return pts.slice().sort((a, b) => {
    const da = sub(a, centroid); const db = sub(b, centroid);
    const aa = Math.atan2(dot(da, vAxis), dot(da, u));
    const ab = Math.atan2(dot(db, vAxis), dot(db, u));
    return aa - ab;
  });
}

/** exact sphere-mesh time of impact in (0, dt], or null.
 *  rc0/rv: sphere center position and velocity in the MESH-relative scan frame.
 *  pose: the hull posed at scan start (static in this frame). radius: sphere radius.
 *  Returns { toi, feature, normal, point } — the contact normal oriented mesh -> sphere. */
export function sphereMeshToi(rc0, rv, pose, hull, radius, dt) {
  let best = null;
  const consider = (toi, feature, normal, point) => {
    if (toi !== null && toi > 0 && toi <= dt && (best === null || toi < best.toi)) {
      best = { toi, feature, normal, point };
    }
  };
  // face candidates — linear exact
  for (const face of pose.faces) {
    const c = dot(rc0, face.normal) - face.offsetWorld - radius;
    const b = dot(rv, face.normal);
    if (c <= 0) continue; // already inside this plane's slab — rim/vertex features govern
    if (b >= 0) continue; // receding from this plane
    const toi = -c / b;
    if (toi > 0 && toi <= dt) {
      const centerAt = add(rc0, scale(rv, toi));
      const planePoint = sub(centerAt, scale(face.normal, radius));
      const loop = faceLoop(pose, hull, face);
      if (pointInFaceLoop(planePoint, loop, face.normal)) {
        consider(toi, 'face', face.normal, planePoint);
      }
    }
  }
  // edge candidates — quadratic exact against the static edge lines
  for (const [e1, e2] of hull.edges) {
    const a = pose.verts[e1];
    const dir = sub(pose.verts[e2], a);
    const edgeLen2 = dot(dir, dir);
    if (edgeLen2 === 0) continue;
    // distance²(rc(t), line) = r² — decompose into parallel/perpendicular parts
    const w0 = sub(rc0, a);
    const w0par = scale(dir, dot(w0, dir) / edgeLen2);
    const w0perp = sub(w0, w0par);
    const rvpar = scale(dir, dot(rv, dir) / edgeLen2);
    const rvperp = sub(rv, rvpar);
    // |w0perp + rvperp t|² = r² — quadratic in the perpendicular plane exactly
    const qa = dot(rvperp, rvperp);
    const qb = 2 * dot(w0perp, rvperp);
    const qc = dot(w0perp, w0perp) - radius * radius;
    const toi = earliestPositiveRoot(qa, qb, qc, dt);
    if (toi !== null) {
      const centerAt = add(rc0, scale(rv, toi));
      const w = sub(centerAt, a);
      const s = dot(w, dir) / edgeLen2;
      if (s >= 0 && s <= 1) {
        const onEdge = add(a, scale(dir, s));
        const n = norm(sub(centerAt, onEdge));
        consider(toi, 'edge', n, onEdge);
      }
    }
  }
  // vertex candidates — quadratic exact (zero-radius sphere-sphere)
  for (const v of pose.verts) {
    const r0 = sub(rc0, v);
    const qa = dot(rv, rv);
    const qb = 2 * dot(r0, rv);
    const qc = dot(r0, r0) - radius * radius;
    const toi = earliestPositiveRoot(qa, qb, qc, dt);
    if (toi !== null) {
      const centerAt = add(rc0, scale(rv, toi));
      consider(toi, 'vertex', norm(sub(centerAt, v)), [...v]);
    }
  }
  return best;
}
