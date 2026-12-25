// Parametric mesh generation: real triangulated primitives (box, cylinder, cone, sphere)
// composed into single binary STL files. Dependency-free.
//
// Honest boundary: primitives only — no boolean operations, no sketches, no constraints,
// no fillets/chamfers. This is not a CAD kernel; it is a parts generator for simple shapes.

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

const PRIMITIVES = { box, cylinder, cone, sphere };

/** Build a part from a spec: array of { primitive, params, at }. */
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
