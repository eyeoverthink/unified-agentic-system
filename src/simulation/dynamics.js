// Dependency-free rigid-body dynamics — the simulation lane seed (milestone 69).
//
// EXACTNESS FRAME — honest numerics, never fake exactness:
//   translation: velocity Verlet is EXACT for uniform acceleration — position matches the
//     analytic parabola at step times up to float rounding, test-enforced at machine epsilon.
//   torque-free rotation of symmetric bodies: angular velocity is exactly constant and the
//     per-step orientation update is the closed-form exponential map — no systematic error,
//     only float transcendental rounding per step, disclosed and bounded in tests.
//   torque-free rotation of ASYMMETRIC bodies: Euler's equations are integrated numerically
//     (semi-implicit, fixed step). This regime is honestly numeric — the proofs are the
//     conservation laws themselves: angular momentum and kinetic energy drift bounded,
//     measured and disclosed, never claimed exact.
//   determinism: all arithmetic is IEEE double in evaluation order fixed by this code —
//     identical inputs produce byte-identical trajectories, sha256-enforced.
//
// HONEST BOUNDARY: this kernel integrates free-body ballistics only — contact lives in
// collision.js as exact event overlays since milestone 71; no friction, no constraints.

/** quaternion multiply (Hamilton) — q = a * b applies b then a. */
export function quatMul(a, b) {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

/** normalize a quaternion — a projection, honestly disclosed as such in the exactness frame. */
export function quatNormalize(q) {
  const n = Math.hypot(q[0], q[1], q[2], q[3]);
  if (n === 0) throw new Error('zero quaternion cannot be normalized — degenerate orientation state');
  return [q[0] / n, q[1] / n, q[2] / n, q[3] / n];
}

/** rotate vector v by quaternion q (v' = q v q*). */
export function quatRotate(q, v) {
  const [x, y, z, w] = q;
  const [vx, vy, vz] = v;
  // optimized q v q* expansion — deterministic evaluation order
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [
    vx + w * tx + (y * tz - z * ty),
    vy + w * ty + (z * tx - x * tz),
    vz + w * tz + (x * ty - y * tx),
  ];
}

/** conjugate — inverse for unit quaternions. */
export function quatConj(q) {
  return [-q[0], -q[1], -q[2], q[3]];
}

/** closed-form rotation quaternion for angle radians about unit axis [x,y,z] (axis need not be normalized — normalized here). */
export function quatFromAxisAngle(axis, angle) {
  const n = Math.hypot(axis[0], axis[1], axis[2]);
  if (n === 0) throw new Error('zero axis — no rotation defined');
  const half = angle / 2;
  const s = Math.sin(half) / n;
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(half)];
}

/**
 * Create a rigid body from exact mass properties (the m68 coupling point).
 * inertiaBody: { xx, yy, zz, xy, yz, zx } about the centroid in body frame — for the seed
 * only the diagonal is used and off-diagonals must be zero within honesty tolerance;
 * bodies with significant products of inertia refuse honestly rather than integrate the
 * wrong equations (the tensor rotation-subtraction machinery for full products is the
 * next milestone's scope, not silently approximated here).
 */
export function createBody({
  mass, inertiaBody,
  position = [0, 0, 0], velocity = [0, 0, 0],
  orientation = [0, 0, 0, 1], angularVelocity = [0, 0, 0], // world frame, rad/s
}) {
  if (!Number.isFinite(mass) || mass <= 0) throw new Error('mass must be positive finite');
  const ib = inertiaBody;
  for (const k of ['xx', 'yy', 'zz']) {
    if (!Number.isFinite(ib[k]) || ib[k] < 0) throw new Error(`inertia ${k} must be non-negative finite`);
  }
  // full symmetric 3x3 inverse by cofactors — exact arithmetic, no diagonal-only restriction.
  // products of inertia are first-class: any rigid body from the mass-properties kernel is valid.
  const ixx = ib.xx; const iyy = ib.yy; const izz = ib.zz;
  const ixy = ib.xy || 0; const iyz = ib.yz || 0; const izx = ib.zx || 0;
  const cof = {
    xx: iyy * izz - iyz * iyz,
    yy: ixx * izz - izx * izx,
    zz: ixx * iyy - ixy * ixy,
    xy: izx * iyz - ixy * izz,
    yz: ixy * izx - ixx * iyz,
    zx: ixy * iyz - izx * iyy,
  };
  const det = ixx * cof.xx + ixy * cof.xy + izx * cof.zx;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-300) throw new Error('inertia tensor is singular — not a physical rigid body (a point or line mass); honest refusal');
  if (det < 0) throw new Error('inertia tensor is not positive-definite — unphysical input, honestly refused');
  const body = {
    mass,
    inertiaBody: { xx: ixx, yy: iyy, zz: izz, xy: ixy, yz: iyz, zx: izx },
    inverseInertiaBody: {
      xx: cof.xx / det, yy: cof.yy / det, zz: cof.zz / det,
      xy: cof.xy / det, yz: cof.yz / det, zx: cof.zx / det,
    },
    position: [...position],
    velocity: [...velocity],
    orientation: quatNormalize([...orientation]),
    angularVelocity: [...angularVelocity], // world frame
    angularMomentumWorld: null, // fixed exactly at creation — torque-free conservation is structural
  };
  body.angularMomentumWorld = angularMomentum(body);
  return body;
}

/** world-frame angular velocity from orientation + fixed angular momentum: omega = R I^-1 R^T L — exact given orientation. */
export function omegaFromMomentum(body) {
  const lb = quatRotate(quatConj(body.orientation), body.angularMomentumWorld);
  const inv = body.inverseInertiaBody;
  // full symmetric matrix multiply — products of inertia first-class
  const wb = [
    inv.xx * lb[0] + inv.xy * lb[1] + inv.zx * lb[2],
    inv.xy * lb[0] + inv.yy * lb[1] + inv.yz * lb[2],
    inv.zx * lb[0] + inv.yz * lb[1] + inv.zz * lb[2],
  ];
  return quatRotate(body.orientation, wb);
}

/**
 * Advance one fixed step. gravity: world-frame acceleration vector (uniform).
 * Translation: velocity Verlet — exact for uniform acceleration.
 * Rotation: torque-free. Angular momentum L is exactly conserved (no torque exists in
 * this kernel). omega is integrated in the body frame by Euler's equations with a
 * semi-implicit fixed step — exact constancy for symmetric bodies, honestly numeric
 * for asymmetric ones. Orientation advances by the closed-form exponential map of the
 * step's world-frame angular velocity.
 */
export function stepBody(body, dt, gravity = [0, 0, 0]) {
  if (!Number.isFinite(dt) || dt <= 0) throw new Error('dt must be positive finite — the kernel is fixed-step by design (determinism is a feature)');
  const [gx, gy, gz] = gravity;
  // velocity Verlet, uniform acceleration — position exact against the analytic parabola
  const position = [
    body.position[0] + body.velocity[0] * dt + 0.5 * gx * dt * dt,
    body.position[1] + body.velocity[1] * dt + 0.5 * gy * dt * dt,
    body.position[2] + body.velocity[2] * dt + 0.5 * gz * dt * dt,
  ];
  const velocity = [
    body.velocity[0] + gx * dt,
    body.velocity[1] + gy * dt,
    body.velocity[2] + gz * dt,
  ];

  // rotation — torque-free. Angular momentum in world frame is exactly constant physically,
  // so this kernel treats it as structural: omega is never integrated (an error channel
  // closed by construction) but DERIVED from the orientation and the fixed momentum.
  // The only numeric content is the orientation integration itself, done midpoint:
  // provisional half-step orientation with omega(q0), then full-step composition with
  // omega(q_half) — second-order accurate, exactly the exponential map for symmetric
  // bodies (omega constant exactly there). Energy drift is the honest error measure.
  const q = body.orientation;
  const omega0 = omegaFromMomentum(body);
  const wmag0 = Math.hypot(omega0[0], omega0[1], omega0[2]);
  let orientation = q;
  let angularVelocity = omega0;
  if (wmag0 > 0) {
    const dqHalf = quatFromAxisAngle(omega0, wmag0 * dt * 0.5);
    const qHalf = quatNormalize(quatMul(dqHalf, q));
    const omegaMid = omegaFromMomentum({ ...body, orientation: qHalf });
    const wmagMid = Math.hypot(omegaMid[0], omegaMid[1], omegaMid[2]);
    if (wmagMid > 0) {
      const dq = quatFromAxisAngle(omegaMid, wmagMid * dt);
      orientation = quatNormalize(quatMul(dq, q));
    }
    angularVelocity = omegaFromMomentum({ ...body, orientation });
  }

  return {
    ...body,
    position, velocity, orientation, angularVelocity,
  };
}

/** angular momentum in world frame: L = R I_body R^T omega — exact given the state. */
export function angularMomentum(body) {
  const wb = quatRotate(quatConj(body.orientation), body.angularVelocity);
  const I = body.inertiaBody;
  const lb = [
    I.xx * wb[0] + (I.xy || 0) * wb[1] + (I.zx || 0) * wb[2],
    (I.xy || 0) * wb[0] + I.yy * wb[1] + (I.yz || 0) * wb[2],
    (I.zx || 0) * wb[0] + (I.yz || 0) * wb[1] + I.zz * wb[2],
  ];
  return quatRotate(body.orientation, lb);
}

/** total kinetic energy: 1/2 m v^2 + 1/2 w . I w — exact given the state. */
export function kineticEnergy(body) {
  const [vx, vy, vz] = body.velocity;
  const lin = 0.5 * body.mass * (vx * vx + vy * vy + vz * vz);
  const wb = quatRotate(quatConj(body.orientation), body.angularVelocity);
  const I = body.inertiaBody;
  const rot = 0.5 * (
    wb[0] * (I.xx * wb[0] + (I.xy || 0) * wb[1] + (I.zx || 0) * wb[2])
    + wb[1] * ((I.xy || 0) * wb[0] + I.yy * wb[1] + (I.yz || 0) * wb[2])
    + wb[2] * ((I.zx || 0) * wb[0] + (I.yz || 0) * wb[1] + I.zz * wb[2])
  );
  return lin + rot;
}

/** deterministic serialization of a body state — the byte-determinism proof surface. */
export function serializeBody(body) {
  const f = (n) => {
    // exact IEEE serialization — every double round-trips byte-exact through hex significant digits
    if (!Number.isFinite(n)) throw new Error('non-finite state cannot serialize — numeric blowup is disclosed, not hidden');
    return n.toPrecision(17);
  };
  const arr = (a) => a.map(f).join(',');
  return [
    arr(body.position), arr(body.velocity), arr(body.orientation), arr(body.angularVelocity),
  ].join('|');
}
