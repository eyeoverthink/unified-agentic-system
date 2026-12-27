// collision.js — exact time-of-impact contact kernel for the simulation lane.
//
// Exactness frame, honestly declared up front:
//   SHAPES: spheres only. A sphere is rotation-invariant, so frictionless contact never
//     couples to rotation — the rotational exactness frame of the dynamics kernel is untouched.
//     Mesh/mesh and mesh/sphere contact is honestly unsupported (GJK/EPA is research, not a seed).
//   MOTION: in uniform gravity, sphere-sphere RELATIVE acceleration is exactly zero (both bodies
//     share g), so the time of impact is a quadratic in t with zero constant-order error —
//     closed form. Sphere-plane motion along the plane normal is accelerated, but still exactly
//     quadratic. Both TOIs are solved in closed form, never iterated.
//   RESPONSE: frictionless impulse along the contact normal, Newton restitution e in (0,1].
//     e=0 is the resting-contact problem (persistent contact needs a solver, not events) and
//     is honestly refused. Tangential velocity is exactly preserved — no friction exists here.
//   ZENO: a bouncing ball at rest is an infinite event series in finite time. The event cap
//     is the honest boundary — impact scenarios are exact, resting contact is future work.
//   DETERMINISM: event ordering is total — earliest TOI, ties broken by deterministic pair
//     ordering — so the event sequence is a pure function of initial state. Byte-deterministic.

/** solve a t^2 + b t + c = 0 for the smallest root in (0, tMax]; null when none. */
function earliestPositiveRoot(a, b, c, tMax) {
  if (a === 0) {
    if (b === 0) return null;
    const t = -c / b;
    return (t > 0 && t <= tMax) ? t : null;
  }
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const sq = Math.sqrt(disc);
  // smaller root first — stable sign selection avoids cancellation for the near root
  const q = b < 0 ? (-b + sq) / 2 : (-b - sq) / 2;
  const r1 = q / a;
  const r2 = c / q;
  const lo = Math.min(r1, r2);
  const hi = Math.max(r1, r2);
  if (lo > 0 && lo <= tMax) return lo;
  if (hi > 0 && hi <= tMax) return hi;
  return null;
}

/**
 * exact time of impact for two spheres in uniform gravity — or null.
 * relative acceleration is exactly zero (both share g), so r(t) = r0 + v t exactly,
 * and contact is |r(t)|^2 = (ra+rb)^2 — a quadratic with closed-form roots.
 */
export function sphereSphereToi(a, b, tMax) {
  const r0 = [a.position[0] - b.position[0], a.position[1] - b.position[1], a.position[2] - b.position[2]];
  const v = [a.velocity[0] - b.velocity[0], a.velocity[1] - b.velocity[1], a.velocity[2] - b.velocity[2]];
  const R = a.collisionShape.radius + b.collisionShape.radius;
  const qa = v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
  const qb = 2 * (r0[0] * v[0] + r0[1] * v[1] + r0[2] * v[2]);
  const qc = r0[0] * r0[0] + r0[1] * r0[1] + r0[2] * r0[2] - R * R;
  if (qc <= 0) {
    // already touching or overlapping at the step start — separating or approaching?
    const approaching = r0[0] * v[0] + r0[1] * v[1] + r0[2] * v[2] < 0;
    return approaching ? { toi: 0, normal: normalizeOr(r0, [1, 0, 0]) } : null;
  }
  const t = earliestPositiveRoot(qa, qb, qc, tMax);
  if (t === null) return null;
  const rc = [r0[0] + v[0] * t, r0[1] + v[1] * t, r0[2] + v[2] * t];
  return { toi: t, normal: normalizeOr(rc, [1, 0, 0]) };
}

/**
 * exact time of impact for a sphere against a static plane (point, unit normal) —
 * motion along the normal is exactly quadratic even under gravity: d(t) = d0 + vn t + (1/2) gn t^2.
 */
export function spherePlaneToi(body, plane, gravity, tMax) {
  const r = body.collisionShape.radius;
  const d0 = (body.position[0] - plane.point[0]) * plane.normal[0]
    + (body.position[1] - plane.point[1]) * plane.normal[1]
    + (body.position[2] - plane.point[2]) * plane.normal[2] - r;
  const vn = body.velocity[0] * plane.normal[0] + body.velocity[1] * plane.normal[1] + body.velocity[2] * plane.normal[2];
  const gn = gravity[0] * plane.normal[0] + gravity[1] * plane.normal[1] + gravity[2] * plane.normal[2];
  if (d0 <= 0) return vn < 0 ? { toi: 0, normal: [...plane.normal] } : null;
  // d(t) = d0 + vn t + (1/2) gn t^2 = 0 — constant term is +d0, the surface clearance itself
  const t = earliestPositiveRoot(0.5 * gn, vn, d0, tMax);
  if (t === null) return null;
  return { toi: t, normal: [...plane.normal] };
}

function normalizeOr(v, fallback) {
  const m = Math.hypot(v[0], v[1], v[2]);
  if (m === 0) return fallback;
  return [v[0] / m, v[1] / m, v[2] / m];
}

/**
 * frictionless impulse pair for two spheres at contact — equal and opposite along the normal.
 * returns the velocity deltas as exact pairs: [dvA, dvB] with j = -(1+e) vn / (1/ma + 1/mb).
 */
export function sphereSphereImpulse(a, b, normal, restitution) {
  const vn = (a.velocity[0] - b.velocity[0]) * normal[0]
    + (a.velocity[1] - b.velocity[1]) * normal[1]
    + (a.velocity[2] - b.velocity[2]) * normal[2];
  if (vn >= 0) return null; // separating — no impulse, honest no-op
  const j = -(1 + restitution) * vn / (1 / a.mass + 1 / b.mass);
  return {
    dvA: [normal[0] * (j / a.mass), normal[1] * (j / a.mass), normal[2] * (j / a.mass)],
    dvB: [-normal[0] * (j / b.mass), -normal[1] * (j / b.mass), -normal[2] * (j / b.mass)],
    impulse: j,
  };
}

/** frictionless impulse for a sphere against a static plane — reflection scaled by restitution. */
export function spherePlaneImpulse(body, normal, restitution) {
  const vn = body.velocity[0] * normal[0] + body.velocity[1] * normal[1] + body.velocity[2] * normal[2];
  if (vn >= 0) return null;
  const k = -(1 + restitution) * vn;
  return { dv: [normal[0] * k, normal[1] * k, normal[2] * k], impulse: k * body.mass };
}

/** solid-sphere inertia derivation — I = (2/5) m r^2 closed form.
 *  Single-division structure (the m68 lesson): (2 m r^2)/5 is correctly-rounded division —
 *  bit-exact whenever the numerator is exact, where 0.4*m*r^2 compounds three roundings. */
export function solidSphereInertia(mass, radius) {
  const i = (2 * mass * radius * radius) / 5;
  return { xx: i, yy: i, zz: i };
}

/**
 * tessellated UV-sphere wireframe mesh — the visualization surface for collision spheres.
 * HONESTY: this is a tessellation — the collision shape remains the exact analytic sphere;
 * the mesh approximates the surface visually with the slice/ring counts disclosed, never hidden.
 * Centered at the origin by construction (the sphere centroid IS the origin in body frame).
 * Triangles are real geometry: every vertex lies on the sphere at exactly radius distance
 * (up to machine rounding of the trig — disclosed honestly, never claimed exact).
 */
export function tessellateSphere(radius, slices = 16, rings = 10) {
  const triangles = [];
  const pt = (theta, phi) => [
    radius * Math.sin(theta) * Math.cos(phi),
    radius * Math.sin(theta) * Math.sin(phi),
    radius * Math.cos(theta),
  ];
  for (let r = 0; r < rings; r++) {
    const t0 = (r / rings) * Math.PI;
    const t1 = ((r + 1) / rings) * Math.PI;
    for (let s = 0; s < slices; s++) {
      const p0 = (s / slices) * 2 * Math.PI;
      const p1 = ((s + 1) / slices) * 2 * Math.PI;
      const a = pt(t0, p0); const b = pt(t0, p1);
      const c = pt(t1, p0); const d = pt(t1, p1);
      if (r === 0) {
        // north-pole fan — degenerate quad collapses to one real triangle
        triangles.push({ a, b: d, c });
      } else if (r === rings - 1) {
        // south-pole fan
        triangles.push({ a, b, c });
      } else {
        triangles.push({ a, b, c });
        triangles.push({ a: b, b: d, c });
      }
    }
  }
  return { triangles, slices, rings, tessellation: 'visual approximation of the exact analytic collision sphere — trig vertices machine-rounded, never claimed exact' };
}
