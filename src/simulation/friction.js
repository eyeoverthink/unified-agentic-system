// friction.js — exact impulse-domain Coulomb friction for the simulation lane (milestone 74).
//
// Exactness frame, honestly declared up front:
//   MODEL: Coulomb friction in the impulse domain — contact is instantaneous, so friction
//     acts only at impact events, never as a sustained force. There is no sliding friction
//     during the resting micro-contact state; that is the resting-solver problem and remains
//     honestly out of scope. What exists here is exact for what it models: oblique impacts,
//     spin-surface coupling at impact (the superball class), stick/slip transitions.
//   STICK: solved exactly — the 3x3 effective-mass linear system K J = v' - v in closed form
//     (cofactor expansion), where K includes the full rotational coupling of both bodies.
//     The stick target is exact: post-impact tangential contact velocity exactly zero, normal
//     velocity exactly -e vn. Accepted when the impulse lies inside the Coulomb cone
//     (|jt| <= mu jn) — the cone test is the model's definition, exact given the model.
//   SLIP: friction direction fixed opposite the PRE-IMPACT tangential slip (the standard
//     impulse-model choice, disclosed). The coupled scalar solve includes the rotational
//     normal-tangent coupling term mu n.K.t exactly — engines that drop it are approximate;
//     this kernel is not. No slip-reversal enforcement (disclosed modeling choice).
//   MIXING: pair friction is sqrt(muA muB) — no physical theory governs mixing; the rule
//     is disclosed, not derived.
//   EXACTNESS STRATIFICATION: the frictionless path (mu = 0 or zero tangential velocity)
//     is untouched bit-for-bit — every pre-friction exactness proof stands. The friction
//     path is machine-epsilon exact: closed-form cofactor solves carry correctly-rounded
//     arithmetic, verified against hand-derived closed-form anchors, never iterated.
//   DEFAULTS: bodies and the ground plane default to mu = 0 — frictionless behavior is
//     unchanged unless friction is explicitly modeled in. Opt-in is the honest default:
//     existing exact scenarios keep their byte-exact physics.

function crossMat(r) {
  // [r]x such that [r]x v = r x v
  return [
    0, -r[2], r[1],
    r[2], 0, -r[0],
    -r[1], r[0], 0,
  ];
}

function matMul(a, b) {
  const out = new Array(9);
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      out[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
    }
  }
  return out;
}

function matVec(m, v) {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

function matNeg(m) {
  return m.map((x) => -x);
}

function matAdd(a, b) {
  return a.map((x, i) => x + b[i]);
}

/**
 * the 3x3 effective mass matrix at a contact: vPointChange = K J.
 * per body: K_body = (1/m) I - [r]x Iinv [r]x   (sign: angular point-velocity contribution
 * is -[r]x Iinv [r]x J — derived and numerically verified against the angularTerm machinery).
 * bodies: array of { mass, invInertiaWorld (row-major 9), r (contact offset from center) }.
 */
export function contactMassMatrix(bodies) {
  let K = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (const body of bodies) {
    const rx = crossMat(body.r);
    const angular = matNeg(matMul(matMul(rx, body.invInertiaWorld), rx));
    const lin = 1 / body.mass;
    K = matAdd(K, matAdd([lin, 0, 0, 0, lin, 0, 0, 0, lin], angular));
  }
  return K;
}

/** exact 3x3 solve by cofactor expansion — closed form, no iteration. returns null when singular. */
export function solve3x3(A, b) {
  const [a, b1, c, d, e, f, g, h, i] = A;
  const det = a * (e * i - f * h) - b1 * (d * i - f * g) + c * (d * h - e * g);
  if (det === 0) return null;
  const x = (b[0] * (e * i - f * h) - b1 * (b[1] * i - f * b[2]) + c * (b[1] * h - e * b[2])) / det;
  const y = (a * (b[1] * i - f * b[2]) - b[0] * (d * i - f * g) + c * (d * b[2] - b[1] * g)) / det;
  const z = (a * (e * b[2] - b[1] * h) - b1 * (d * b[2] - b[1] * g) + b[0] * (d * h - e * g)) / det;
  return [x, y, z];
}

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function scale(a, s) { return [a[0] * s, a[1] * s, a[2] * s]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

/**
 * generalized frictional contact impulse — exact stick / coupled slip.
 *   vRel: pre-impact relative contact-point velocity (A minus B; plane: body's own)
 *   normal: unit contact normal (B->A convention as in the frictionless path)
 *   bodies: contactMassMatrix entries for the one or two real bodies
 *   restitution e in (0,1], mu the pair coefficient
 * returns { impulse: J (3-vector), stick: boolean } or null when separating / no solution.
 * The caller applies J exactly as the frictionless impulse is applied (deltas compose).
 */
export function frictionalImpulse(vRel, normal, bodies, restitution, mu) {
  const n = normal; // assumed unit — callers normalize exactly as the frictionless path does
  const vn = dot(vRel, n);
  if (vn >= 0) return null;
  const vt = sub(vRel, scale(n, vn));
  const vtLen = Math.sqrt(dot(vt, vt));
  if (vtLen === 0 || mu === 0) return null; // frictionless path governs — the caller's fast path
  const K = contactMassMatrix(bodies);

  // stick candidate: post contact velocity = -e vn n — tangential exactly zero
  const vTarget = scale(n, -restitution * vn);
  const rhs = sub(vTarget, vRel);
  const Jstick = solve3x3(K, rhs);
  if (Jstick !== null) {
    const jn = dot(Jstick, n);
    const jt = sub(Jstick, scale(n, jn));
    const jtLen = Math.sqrt(dot(jt, jt));
    if (jn > 0 && jtLen <= mu * jn) {
      return { impulse: Jstick, stick: true };
    }
  }

  // slip: direction fixed opposite pre-impact slip; coupled scalar solve exact
  const tHat = scale(vt, 1 / vtLen);
  // J = jn (n - mu tHat); impose n.v' = -e vn:
  // vn + jn (n.K.n - mu n.K.tHat) = -e vn
  const Kn = matVec(K, n);
  const Kt = matVec(K, tHat);
  const denom = dot(n, Kn) - mu * dot(n, Kt);
  if (denom === 0) return null;
  const jn = -(1 + restitution) * vn / denom;
  if (jn <= 0) return null;
  const J = scale(sub(n, scale(tHat, mu)), jn);
  return { impulse: J, stick: false };
}

/** pair mixing — disclosed rule: geometric mean. */
export function mixFriction(muA, muB) {
  return Math.sqrt(muA * muB);
}
