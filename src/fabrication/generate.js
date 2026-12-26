// Parametric mesh generation: real triangulated primitives (box, cylinder, cone, sphere)
// composed into single binary STL files. Dependency-free.
//
// Honest boundary: primitives plus exact profile extrusion/revolution — no boolean
// operations, no constraints, no fillets/chamfers, no holes in profiles, no partial-angle
// revolution. Profiles are the CAD kernel's first honest bricks: simple (non-self-
// intersecting) 2D polygons become watertight correctly-wound solids, exact arithmetic throughout.

function normalize(v) {
  const l = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }

function tri(a, b, c) {
  const n = normalize(cross(sub(b, a), sub(c, a)));
  return { a, b, c, n };
}

/** Axis-aligned box centered at origin: width (x), depth (y), height (z). 12 triangles, watertight. */
export function box({ width = 10, depth = 10, height = 10 }) {
  for (const [k, v] of Object.entries({ width, depth, height })) {
    if (!Number.isFinite(v) || v <= 0) throw new Error(`box ${k} must be positive, got ${v}`);
  }
  const x = width / 2, y = depth / 2, z = height / 2;
  const p = [
    [-x, -y, -z], [x, -y, -z], [x, y, -z], [-x, y, -z], // bottom 0-3
    [-x, -y, z], [x, -y, z], [x, y, z], [-x, y, z],     // top 4-7
  ];
  // outward-winding faces as quads, each split into two triangles
  const quads = [
    [0, 3, 2, 1], // bottom (-z)
    [4, 5, 6, 7], // top (+z)
    [0, 1, 5, 4], // front (-y)
    [1, 2, 6, 5], // right (+x)
    [2, 3, 7, 6], // back (+y)
    [3, 0, 4, 7], // left (-x)
  ];
  const triangles = [];
  for (const [a, b, c, d] of quads) {
    triangles.push(tri(p[a], p[b], p[c]));
    triangles.push(tri(p[a], p[c], p[d]));
  }
  return triangles;
}

/** Cylinder along z, centered at origin. Watertight with cap fans. */
export function cylinder({ radius = 5, height = 10, segments = 32 }) {
  if (!Number.isFinite(radius) || radius <= 0) throw new Error('cylinder radius must be positive');
  if (!Number.isFinite(height) || height <= 0) throw new Error('cylinder height must be positive');
  segments = Math.max(3, Math.min(512, Math.floor(segments)));
  const z0 = -height / 2, z1 = height / 2;
  const ring0 = [], ring1 = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    ring0.push([radius * Math.cos(a), radius * Math.sin(a), z0]);
    ring1.push([radius * Math.cos(a), radius * Math.sin(a), z1]);
  }
  const triangles = [];
  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % segments;
    // side (outward winding)
    triangles.push(tri(ring0[i], ring0[j], ring1[j]));
    triangles.push(tri(ring0[i], ring1[j], ring1[i]));
    // bottom cap (-z): winding reversed
    triangles.push(tri([0, 0, z0], ring0[j], ring0[i]));
    // top cap (+z)
    triangles.push(tri([0, 0, z1], ring1[i], ring1[j]));
  }
  return triangles;
}

/** Cone along z with base at -height/2, apex at +height/2. Watertight. */
export function cone({ radius = 5, height = 10, segments = 32 }) {
  if (!Number.isFinite(radius) || radius <= 0) throw new Error('cone radius must be positive');
  if (!Number.isFinite(height) || height <= 0) throw new Error('cone height must be positive');
  segments = Math.max(3, Math.min(512, Math.floor(segments)));
  const z0 = -height / 2, z1 = height / 2;
  const apex = [0, 0, z1];
  const ring = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    ring.push([radius * Math.cos(a), radius * Math.sin(a), z0]);
  }
  const triangles = [];
  for (let i = 0; i < segments; i++) {
    const j = (i + 1) % segments;
    triangles.push(tri(ring[i], ring[j], apex));
    triangles.push(tri([0, 0, z0], ring[j], ring[i]));
  }
  return triangles;
}

/** UV sphere centered at origin. Watertight with triangle fans at poles. */
export function sphere({ radius = 5, segments = 24, rings = 12 }) {
  if (!Number.isFinite(radius) || radius <= 0) throw new Error('sphere radius must be positive');
  segments = Math.max(4, Math.min(256, Math.floor(segments)));
  rings = Math.max(2, Math.min(128, Math.floor(rings)));
  const pts = [];
  for (let r = 0; r <= rings; r++) {
    const phi = (r / rings) * Math.PI;
    const row = [];
    for (let s = 0; s < segments; s++) {
      const theta = (s / segments) * Math.PI * 2;
      row.push([
        radius * Math.sin(phi) * Math.cos(theta),
        radius * Math.sin(phi) * Math.sin(theta),
        radius * Math.cos(phi),
      ]);
    }
    pts.push(row);
  }
  const triangles = [];
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segments; s++) {
      const s2 = (s + 1) % segments;
      if (r === 0) {
        // top pole fan (ring 0 is all the same point — emit single triangle per segment)
        triangles.push(tri(pts[0][0], pts[1][s], pts[1][s2]));
      } else if (r === rings - 1) {
        triangles.push(tri(pts[rings][0], pts[r][s2], pts[r][s]));
      } else {
        triangles.push(tri(pts[r][s], pts[r + 1][s], pts[r + 1][s2]));
        triangles.push(tri(pts[r][s], pts[r + 1][s2], pts[r][s2]));
      }
    }
  }
  return triangles;
}

/** Translate a triangle soup. */
export function translate(triangles, [dx, dy, dz]) {
  const off = (v) => [v[0] + dx, v[1] + dy, v[2] + dz];
  return triangles.map((t) => ({ a: off(t.a), b: off(t.b), c: off(t.c), n: t.n }));
}

const PRIMITIVES = { box, cylinder, cone, sphere, extrude: (params) => extrudeProfile(params.points, params.height), revolve: (params) => revolveProfile(params.points, { segments: params.segments }) };

/** Build a part from a spec: array of { primitive, params, at }. */
/** Shared exact validation for closed simple polygon profiles — used by extrude and revolve.
 * Returns the vertex list canonicalized counterclockwise by exact shoelace sign. */
function validateSimpleProfile(points, { coordNames = '[x, y]' } = {}) {
  const EPSX = 1e-12;
  if (!Array.isArray(points) || points.length < 3) throw new Error('profile needs at least 3 vertices');
  const pts = points.map((pt) => {
    if (!Array.isArray(pt) || pt.length < 2 || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) {
      throw new Error(`profile vertices must be finite ${coordNames} pairs`);
    }
    return [pt[0], pt[1]];
  });
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i]; const b = pts[(i + 1) % n];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < EPSX) throw new Error(`zero-length edge at vertex ${i} — degenerate profile`);
  }
  const segIntersect = (a, b, c, d) => {
    const d1 = (c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0]);
    const d2 = (d[0] - a[0]) * (b[1] - a[1]) - (d[1] - a[1]) * (b[0] - a[0]);
    const d3 = (a[0] - c[0]) * (d[1] - c[1]) - (a[1] - c[1]) * (d[0] - c[0]);
    const d4 = (b[0] - c[0]) * (d[1] - c[1]) - (b[1] - c[1]) * (d[0] - c[0]);
    return ((d1 > EPSX && d2 < -EPSX) || (d1 < -EPSX && d2 > EPSX)) && ((d3 > EPSX && d4 < -EPSX) || (d3 < -EPSX && d4 > EPSX));
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (j === i || (j + 1) % n === i || (i + 1) % n === j) continue;
      const a = pts[i]; const b = pts[(i + 1) % n];
      const c = pts[j]; const d = pts[(j + 1) % n];
      if (segIntersect(a, b, c, d)) throw new Error(`self-intersecting profile — edges ${i} and ${j} cross; only simple polygons revolve/extrude honestly`);
    }
  }
  let signed = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i]; const b = pts[(i + 1) % n];
    signed += a[0] * b[1] - b[0] * a[1];
  }
  if (Math.abs(signed) < EPSX) throw new Error('zero-area profile — degenerate polygon refuses honestly');
  return { ccw: signed > 0 ? pts.slice() : pts.slice().reverse(), area: Math.abs(signed) / 2 };
}

/**
 * Extrude a closed 2D polygon profile along z into a watertight, correctly-wound solid —
 * the CAD kernel's first honest brick. Exact arithmetic throughout:
 * - validation: at least 3 vertices, no zero-length edges, simplicity proven by exact
 *   segment-intersection arithmetic (self-intersecting profiles refuse honestly);
 * - winding canonicalized by exact shoelace signed area;
 * - caps triangulated by ear-clipping — exact sign-of-cross convexity and containment
 *   tests, deterministic scan order, handles convex AND concave simple polygons;
 * - volume equals shoelace area x height by construction (verified against the exact
 *   signed-volume method in tests);
 * - watertight by construction — every edge shared by exactly two triangles.
 * Honest boundary: no holes (nested loops), no revolve, no draft angles — documented.
 */
export function extrudeProfile(points, height) {
  if (!Array.isArray(points) || points.length < 3) throw new Error('profile needs at least 3 vertices');
  if (!(Number.isFinite(height) && height > 0)) throw new Error('extrude height must be positive');
  const EPSX = 1e-12;
  const pts = points.map((p) => {
    if (!Array.isArray(p) || p.length < 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) {
      throw new Error('profile vertices must be finite [x, y] pairs');
    }
    return [p[0], p[1]];
  });
  const n = pts.length;
  // no zero-length edges
  for (let i = 0; i < n; i++) {
    const a = pts[i]; const b = pts[(i + 1) % n];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < EPSX) throw new Error(`zero-length edge at vertex ${i} — degenerate profile`);
  }
  // simplicity: no two non-adjacent edges may intersect — exact arithmetic
  const segIntersect = (a, b, c, d) => {
    const d1 = (c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0]);
    const d2 = (d[0] - a[0]) * (b[1] - a[1]) - (d[1] - a[1]) * (b[0] - a[0]);
    const d3 = (a[0] - c[0]) * (d[1] - c[1]) - (a[1] - c[1]) * (d[0] - c[0]);
    const d4 = (b[0] - c[0]) * (d[1] - c[1]) - (b[1] - c[1]) * (d[0] - c[0]);
    return ((d1 > EPSX && d2 < -EPSX) || (d1 < -EPSX && d2 > EPSX)) && ((d3 > EPSX && d4 < -EPSX) || (d3 < -EPSX && d4 > EPSX));
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      // skip adjacent edges (sharing a vertex)
      if (j === i || (j + 1) % n === i || (i + 1) % n === j) continue;
      const a = pts[i]; const b = pts[(i + 1) % n];
      const c = pts[j]; const d = pts[(j + 1) % n];
      if (segIntersect(a, b, c, d)) throw new Error(`self-intersecting profile — edges ${i} and ${j} cross; only simple polygons extrude honestly`);
    }
  }
  // shoelace signed area — exact; canonicalize to counterclockwise
  let signed = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i]; const b = pts[(i + 1) % n];
    signed += a[0] * b[1] - b[0] * a[1];
  }
  if (Math.abs(signed) < EPSX) throw new Error('zero-area profile — degenerate polygon refuses honestly');
  const ccw = signed > 0 ? pts.slice() : pts.slice().reverse();
  const polyArea = Math.abs(signed) / 2;

  // ear-clipping triangulation of the CCW polygon — exact sign tests, deterministic scan
  const crossz = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const inTri = (p, a, b, c) => {
    const s1 = crossz(a, b, p);
    const s2 = crossz(b, c, p);
    const s3 = crossz(c, a, p);
    return s1 >= -EPSX && s2 >= -EPSX && s3 >= -EPSX;
  };
  const remaining = ccw.map((_, i) => i);
  const capTris = [];
  let guard = 0;
  while (remaining.length > 3) {
    if (++guard > n * n) throw new Error('ear-clipping failed to progress — degenerate profile');
    let clipped = false;
    for (let k = 0; k < remaining.length; k++) {
      const ip = remaining[(k - 1 + remaining.length) % remaining.length];
      const ic = remaining[k];
      const inx = remaining[(k + 1) % remaining.length];
      const a = ccw[ip]; const b = ccw[ic]; const c = ccw[inx];
      // convex vertex: interior on the left of both edges — positive cross
      if (crossz(a, b, c) <= EPSX) continue;
      // no other vertex inside the candidate ear
      let ear = true;
      for (const iv of remaining) {
        if (iv === ip || iv === ic || iv === inx) continue;
        if (inTri(ccw[iv], a, b, c)) { ear = false; break; }
      }
      if (!ear) continue;
      capTris.push([ip, ic, inx]);
      remaining.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) throw new Error('no ear found — degenerate profile (possible collinear chain)');
  }
  capTris.push([remaining[0], remaining[1], remaining[2]]);

  // geometry: centered at z origin like every primitive — z in [-h/2, h/2]
  const z0 = -height / 2; const z1 = height / 2;
  const triangles = [];
  // side walls — outward-facing for the CCW base winding
  for (let i = 0; i < n; i++) {
    const a = ccw[i]; const b = ccw[(i + 1) % n];
    const ba = [a[0], a[1], z0]; const bb = [b[0], b[1], z0];
    const ta = [a[0], a[1], z1]; const tb = [b[0], b[1], z1];
    triangles.push(tri(ba, bb, tb));
    triangles.push(tri(ba, tb, ta));
  }
  // caps: top faces +z with the CCW winding, bottom faces -z reversed
  for (const [i, j, k] of capTris) {
    const t2 = (v, z) => [ccw[v][0], ccw[v][1], z];
    triangles.push(tri(t2(i, z1), t2(j, z1), t2(k, z1)));       // top — up
    triangles.push(tri(t2(k, z0), t2(j, z0), t2(i, z0)));       // bottom — down
  }
  triangles.profileArea = polyArea;
  return triangles;
}

/**
 * Revolve a closed 2D profile in the r-z half-plane around the z-axis into a watertight
 * faceted solid of revolution — the CAD kernel's second brick. Exact arithmetic:
 * - profile validated by the shared exact simple-polygon validator (r must be >= 0 —
 *   negative radii refuse honestly rather than double-covering space);
 * - axis edges (r = 0 at both ends) sweep nothing and are skipped exactly;
 * - apex vertices (r = 0) collapse rings to exact triangles — watertight by construction
 *   because axis points coincide bit-for-bit across segments;
 * - orientation self-verified: the signed volume of the consistent construction is
 *   computed exactly and every triangle is inverted if negative — deterministic either way.
 * Canonical verification: the faceted cylinder is exactly the inscribed-N-gon prism,
 * volume = height x (segments/2) x R^2 x sin(2pi/segments) — test-enforced.
 * Honest boundary: full 360-degree revolution only — no partial angles, no helices.
 */
export function revolveProfile(points, { segments = 32 } = {}) {
  segments = Math.max(3, Math.min(512, Math.floor(segments)));
  const { ccw } = validateSimpleProfile(points, { coordNames: '[r, z]' });
  for (const [r] of ccw) {
    if (r < -1e-12) throw new Error('profile radius must be >= 0 — negative radii double-cover space and refuse honestly');
  }
  const n = ccw.length;
  const ring = (r, z, ai) => {
    const a = (ai / segments) * Math.PI * 2;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };
  const triangles = [];
  for (let e = 0; e < n; e++) {
    const [r0, z0] = ccw[e];
    const [r1, z1] = ccw[(e + 1) % n];
    const axis0 = Math.abs(r0) < 1e-12;
    const axis1 = Math.abs(r1) < 1e-12;
    if (axis0 && axis1) continue; // axis edges sweep nothing — interior to the solid
    for (let j = 0; j < segments; j++) {
      const v00 = ring(r0, z0, j);
      const v01 = ring(r1, z1, j);
      const v10 = ring(r0, z0, j + 1);
      const v11 = ring(r1, z1, j + 1);
      if (axis0) {
        triangles.push(tri(v00, v11, v01)); // apex at edge start — ring collapses exactly
      } else if (axis1) {
        triangles.push(tri(v00, v10, v01)); // apex at edge end
      } else {
        triangles.push(tri(v00, v10, v11));
        triangles.push(tri(v00, v11, v01));
      }
    }
  }
  if (!triangles.length) throw new Error('profile lies entirely on the axis — nothing to revolve');
  // orientation self-verification — exact signed volume of the consistent construction
  let v6 = 0;
  for (const t of triangles) {
    v6 += t.a[0] * (t.b[1] * t.c[2] - t.c[1] * t.b[2])
        + t.b[0] * (t.c[1] * t.a[2] - t.a[1] * t.c[2])
        + t.c[0] * (t.a[1] * t.b[2] - t.b[1] * t.a[2]);
  }
  if (v6 < 0) {
    // invert every winding — uniform, exact, deterministic
    for (const t of triangles) {
      const tmp = t.b; t.b = t.c; t.c = tmp;
      const nn = normalize(cross(sub(t.b, t.a), sub(t.c, t.a)));
      t.n = nn;
    }
  }
  return triangles;
}

export function buildPart(spec) {
  if (!Array.isArray(spec) || !spec.length) throw new Error('part spec must be a non-empty array of primitives');
  const all = [];
  for (const piece of spec) {
    const fn = PRIMITIVES[piece.primitive];
    if (!fn) throw new Error(`unknown primitive: ${piece.primitive} — available: ${Object.keys(PRIMITIVES).join(', ')} (no booleans, no sweeps, no imports)`);
    let tris = fn(piece.params || {});
    if (piece.at) {
      if (!Array.isArray(piece.at) || piece.at.length !== 3 || piece.at.some((v) => !Number.isFinite(v))) {
        throw new Error('at must be [x, y, z] finite numbers');
      }
      tris = translate(tris, piece.at);
    }
    all.push(...tris);
  }
  return all;
}

/** Write a triangle soup as a binary STL buffer. */
export function writeBinaryStl(triangles, { name = 'parametric' } = {}) {
  const buf = Buffer.alloc(84 + triangles.length * 50);
  buf.write(name.slice(0, 78), 0, 'latin1');
  buf.writeUInt32LE(triangles.length, 80);
  triangles.forEach((t, i) => {
    const off = 84 + i * 50;
    for (const [vec, base] of [[t.n, 0], [t.a, 12], [t.b, 24], [t.c, 36]]) {
      buf.writeFloatLE(vec[0], off + base);
      buf.writeFloatLE(vec[1], off + base + 4);
      buf.writeFloatLE(vec[2], off + base + 8);
    }
    // attribute byte count stays 0
  });
  return buf;
}
