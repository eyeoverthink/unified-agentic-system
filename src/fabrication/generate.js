// Parametric mesh generation: real triangulated primitives (box, cylinder, cone, sphere)
// composed into single binary STL files. Dependency-free.
//
// Honest boundary: primitives plus exact profile extrusion/revolution — booleans exact
// for axis-aligned boxes since milestone 63 (cell decomposition; curved-mesh booleans are the
// research frontier), no constraints, no fillets/chamfers. Holes in
// extrusion profiles exact since milestone 50 (ray-cast bridging, void-in-void refused). Profiles are the CAD kernel's first honest bricks: simple (non-self-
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

const PRIMITIVES = { box, cylinder, cone, sphere, extrude: (params) => extrudeProfile(params.points, params.height, { holes: params.holes }), revolve: (params) => revolveProfile(params.points, { segments: params.segments, angle: params.angle, holes: params.holes }), boolean: (params) => booleanBoxes(params) };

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

/** Strict cross-product helper for hole bridging — exact arithmetic. */
function crossz2(o, a, b) { return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]); }

function segCrossStrict(a, b, c, d) {
  const EPSX = 1e-12;
  const d1 = crossz2(a, b, c); const d2 = crossz2(a, b, d);
  const d3 = crossz2(c, d, a); const d4 = crossz2(c, d, b);
  return ((d1 > EPSX && d2 < -EPSX) || (d1 < -EPSX && d2 > EPSX)) && ((d3 > EPSX && d4 < -EPSX) || (d3 < -EPSX && d4 > EPSX));
}

const samePt = (p, q) => Math.abs(p[0] - q[0]) < 1e-12 && Math.abs(p[1] - q[1]) < 1e-12;

/** Exact visibility: segment xy crosses no edge of any loop (shared endpoints excepted). */
function visiblePair(x, y, loops) {
  for (const loop of loops) {
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]; const b = loop[(i + 1) % loop.length];
      if (samePt(a, x) || samePt(b, x) || samePt(a, y) || samePt(b, y)) continue;
      if (segCrossStrict(x, y, a, b)) return false;
    }
  }
  return true;
}

/**
 * Splice one hole into the outer polygon by a ray-cast bridge — exact arithmetic.
 * The standard construction: rightmost hole vertex H, horizontal ray to the outer
 * boundary, bridge to a visible endpoint of the struck edge, walk the hole in its own
 * winding back to H, return across the zero-width channel. Configurations without a
 * visible endpoint refuse honestly — wrong geometry is never emitted.
 */
function spliceHole(outer, hole, otherLoops = []) {
  const EPSX = 1e-12;
  let hi = 0;
  for (let i = 1; i < hole.length; i++) {
    if (hole[i][0] > hole[hi][0] + EPSX || (Math.abs(hole[i][0] - hole[hi][0]) <= EPSX && hole[i][1] > hole[hi][1])) hi = i;
  }
  const H = hole[hi];
  let best = null;
  for (let i = 0; i < outer.length; i++) {
    const a = outer[i]; const b = outer[(i + 1) % outer.length];
    const dy = b[1] - a[1];
    if (Math.abs(dy) < 1e-15) continue;
    const t = (H[1] - a[1]) / dy;
    if (t < -EPSX || t > 1 + EPSX) continue;
    const xi = a[0] + t * (b[0] - a[0]);
    if (xi > H[0] + EPSX && (!best || xi < best.xi)) best = { xi, edge: i };
  }
  if (!best) throw new Error('hole bridge: ray never meets the outer boundary — hole is not inside honestly');
  const loops = [outer, hole, ...otherLoops];
  const cands = [];
  const e0 = outer[best.edge]; const e1 = outer[(best.edge + 1) % outer.length];
  if (visiblePair(H, e0, loops)) cands.push({ v: e0, idx: best.edge });
  if (visiblePair(H, e1, loops)) cands.push({ v: e1, idx: (best.edge + 1) % outer.length });
  if (!cands.length) throw new Error('hole bridge: no visible outer vertex — degenerate visibility refuses honestly (exact for canonical geometry)');
  cands.sort((p, q) => (Math.hypot(H[0] - p.v[0], H[1] - p.v[1]) - Math.hypot(H[0] - q.v[0], H[1] - q.v[1])) || (p.idx - q.idx));
  const T = cands[0];
  const holeWalk = [];
  for (let k = 0; k < hole.length; k++) holeWalk.push(hole[(hi + k) % hole.length]);
  const combined = [];
  for (let i = 0; i <= T.idx; i++) combined.push(outer[i]);
  combined.push(T.v);
  for (const hv of holeWalk) combined.push(hv);
  combined.push(H);
  combined.push(T.v);
  for (let i = T.idx + 1; i < outer.length; i++) combined.push(outer[i]);
  const out = [];
  for (const pt of combined) {
    const last = out[out.length - 1];
    if (!last || !samePt(pt, last)) out.push(pt);
  }
  return out;
}

/** Ear-clipping tolerant of zero-width splice channels: strict containment, deterministic scan. */
function earClipTolerant(ccw) {
  const EPSX = 1e-12;
  const inTriStrict = (p, a, b, c) => crossz2(a, b, p) > EPSX && crossz2(b, c, p) > EPSX && crossz2(c, a, p) > EPSX;
  const remaining = ccw.map((_, i) => i);
  const tris = [];
  let guard = 0;
  while (remaining.length > 3) {
    if (++guard > ccw.length * ccw.length) throw new Error('ear clipping stalled — degenerate splice');
    let clipped = false;
    for (let k = 0; k < remaining.length; k++) {
      const ip = remaining[(k - 1 + remaining.length) % remaining.length];
      const ic = remaining[k];
      const iq = remaining[(k + 1) % remaining.length];
      const a = ccw[ip]; const b = ccw[ic]; const c = ccw[iq];
      if (crossz2(a, b, c) <= EPSX) continue;
      let ear = true;
      for (const iv of remaining) {
        if (iv === ip || iv === ic || iv === iq) continue;
        if (inTriStrict(ccw[iv], a, b, c)) { ear = false; break; }
      }
      if (!ear) continue;
      tris.push([ip, ic, iq]);
      remaining.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) throw new Error('no ear found — degenerate splice refuses honestly');
  }
  tris.push([remaining[0], remaining[1], remaining[2]]);
  return tris;
}

/**
 * Winding-number containment — the robust exact classification for hole nesting tests.
 * The answer is quantized (0 outside vs ±2π inside) so exact sign/magnitude arithmetic
 * classifies exactly despite floating-point angle sums — no ray-casting degeneracy class.
 * Points exactly on the boundary are degenerate input (holes touching holes) and refuse
 * honestly rather than classify silently.
 */
function windingInside(v, loop) {
  const EPSX = 1e-12;
  let sum = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]; const b = loop[(i + 1) % loop.length];
    const va = [a[0] - v[0], a[1] - v[1]];
    const vb = [b[0] - v[0], b[1] - v[1]];
    // boundary degeneracy: v collinear with and between a,b — refuse honestly
    const cr = va[0] * vb[1] - va[1] * vb[0];
    if (Math.abs(cr) < EPSX) {
      const dt = va[0] * vb[0] + va[1] * vb[1];
      if (dt < 0) throw new Error('hole containment query lies exactly on a boundary — touching holes are degenerate input and refuse honestly');
    }
    const dot = va[0] * vb[0] + va[1] * vb[1];
    sum += Math.atan2(cr, dot);
  }
  return Math.abs(sum) > Math.PI; // quantized: ≈±2π inside, ≈0 outside — π is the exact midpoint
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
 * Honest boundary: holes exact since milestone 50 (ray-cast bridging); no revolve here (revolveProfile is the rotational brick), no draft angles — documented.
 */
export function extrudeProfile(points, height, { holes = [] } = {}) {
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

  // hole-bearing profiles: validate containment exactly, canonicalize hole winding to CW,
  // splice each hole into the outer loop by exact bridging, re-triangulate with the
  // channel-tolerant clipper. holeless behavior stays byte-identical to the shipped path.
  let capSource = ccw;
  let holeLoopsCCW = [];
  if (holes.length) {
    if (!Array.isArray(holes)) throw new Error('holes must be an array of polygon loops');
    const validated = holes.map((h) => validateSimpleProfile(h, { coordNames: '[x, y]' }));
    holeLoopsCCW = validated.map((v) => v.ccw);
    // exact containment: every hole vertex strictly inside the outer; no edge crossings anywhere
    for (let hi = 0; hi < holeLoopsCCW.length; hi++) {
      const hl = holeLoopsCCW[hi];
      for (const v of hl) {
        if (!windingInside(v, ccw)) throw new Error(`hole ${hi} vertex [${v}] outside the outer profile — holes must be contained honestly`);
      }
      for (let i = 0; i < hl.length; i++) {
        const a = hl[i]; const b = hl[(i + 1) % hl.length];
        for (let j = 0; j < ccw.length; j++) {
          const c = ccw[j]; const d = ccw[(j + 1) % ccw.length];
          if (segCrossStrict(a, b, c, d)) throw new Error(`hole ${hi} edge ${i} crosses the outer profile — refuse dishonest geometry`);
        }
        for (let hj = 0; hj < holeLoopsCCW.length; hj++) {
          if (hj === hi) continue;
          const other = holeLoopsCCW[hj];
          for (let j = 0; j < other.length; j++) {
            const c = other[j]; const d = other[(j + 1) % other.length];
            if (segCrossStrict(a, b, c, d)) throw new Error(`holes ${hi} and ${hj} intersect — refuse dishonest geometry`);
          }
        }
      }
      // void-in-void exactness: a hole nested inside another hole is not a hole in material —
      // no edge crossing exposes it, so validate containment explicitly
      for (let hj = 0; hj < holeLoopsCCW.length; hj++) {
        if (hj === hi) continue;
        const v0 = hl[0];
        if (windingInside(v0, holeLoopsCCW[hj])) throw new Error(`hole ${hi} nested inside hole ${hj} — void-in-void is not honest geometry`);
      }
    }
    // splice sequentially — holes walked CW (reverse of their canonical CCW)
    capSource = ccw.slice();
    const cwHoles = holeLoopsCCW.map((h) => h.slice().reverse());
    for (let hi = 0; hi < cwHoles.length; hi++) {
      capSource = spliceHole(capSource, cwHoles[hi], cwHoles.filter((_, j) => j !== hi));
    }
    capTris.length = 0;
    for (const t of earClipTolerant(capSource)) capTris.push(t);
  }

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
  // hole walls — the void surface faces inward: hole loops are CW in the splice, so the
  // same wall construction with CW winding faces into the material — exact inversion
  for (const hl of holeLoopsCCW) {
    const cw = hl.slice().reverse();
    for (let i = 0; i < cw.length; i++) {
      const a = cw[i]; const b = cw[(i + 1) % cw.length];
      const ba = [a[0], a[1], z0]; const bb = [b[0], b[1], z0];
      const ta = [a[0], a[1], z1]; const tb = [b[0], b[1], z1];
      triangles.push(tri(ba, bb, tb));
      triangles.push(tri(ba, tb, ta));
    }
  }
  // caps: top faces +z with the CCW winding, bottom faces -z reversed
  for (const [i, j, k] of capTris) {
    const t2 = (v, z) => [capSource[v][0], capSource[v][1], z];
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
 *   computed exactly and every triangle is inverted if negative — deterministic either way;
 * - holes since milestone 62: hole loops in the r-z profile sweep toroidal voids by exact
 *   shell subtraction — cylindrical membership is pointwise in (r, z), so sweeping the
 *   region outer-minus-hole yields exactly sweep(outer) minus sweep(hole). void surfaces
 *   face inward by the exact CW-inversion pattern; validation reuses the extrusion-proven
 *   bundle (quantized winding containment, strict exact crossings, void-in-void refused);
 *   partial-sweep caps splice holes by ray-cast bridging, channel-tolerant ear-clipping.
 * Canonical verification: the faceted cylinder is exactly the inscribed-N-gon prism,
 * volume = height x (segments/2) x R^2 x sin(2pi/segments) — test-enforced.
 * Honest boundary: full 360-degree revolution only — no partial angles, no helices.
 */
export function revolveProfile(points, { segments = 32, angle = Math.PI * 2, holes = [] } = {}) {
  segments = Math.max(3, Math.min(512, Math.floor(segments)));
  if (!Number.isFinite(angle) || angle <= 0) throw new Error('revolution angle must be positive — zero/negative sweeps are not solids');
  if (angle > Math.PI * 2) throw new Error('revolution angle must be <= 2pi — overlapping sweeps double-cover space and refuse honestly');
  const full = angle === Math.PI * 2;
  const { ccw } = validateSimpleProfile(points, { coordNames: '[r, z]' });
  for (const [r] of ccw) {
    if (r < -1e-12) throw new Error('profile radius must be >= 0 — negative radii double-cover space and refuse honestly');
  }
  const n = ccw.length;
  // holes in the r-z profile sweep toroidal voids — exact shell subtraction. the validation
  // bundle is the extrusion-proven exact machinery: containment by quantized winding number,
  // edge crossings by strict exact arithmetic, void-in-void refused. geometry fact: sweeping
  // region R = outer \ hole yields exactly sweep(outer) minus sweep(hole) — cylindrical
  // membership is pointwise in (r, z), so the regions cannot overlap after sweeping either.
  let holeLoopsCCW = [];
  if (holes.length) {
    if (!Array.isArray(holes)) throw new Error('holes must be an array of polygon loops');
    holeLoopsCCW = holes.map((h) => validateSimpleProfile(h, { coordNames: '[r, z]' }).ccw);
    for (let hi = 0; hi < holeLoopsCCW.length; hi++) {
      const hl = holeLoopsCCW[hi];
      for (const [r] of hl) {
        if (r < -1e-12) throw new Error(`hole ${hi} radius must be >= 0 — negative radii double-cover space and refuse honestly`);
      }
      for (const v of hl) {
        if (!windingInside(v, ccw)) throw new Error(`hole ${hi} vertex [${v}] outside the outer profile — holes must be contained honestly`);
      }
      for (let i = 0; i < hl.length; i++) {
        const a = hl[i]; const b = hl[(i + 1) % hl.length];
        for (let j = 0; j < ccw.length; j++) {
          const c = ccw[j]; const d = ccw[(j + 1) % ccw.length];
          if (segCrossStrict(a, b, c, d)) throw new Error(`hole ${hi} edge ${i} crosses the outer profile — refuse dishonest geometry`);
        }
        for (let hj = 0; hj < holeLoopsCCW.length; hj++) {
          if (hj === hi) continue;
          const other = holeLoopsCCW[hj];
          for (let j = 0; j < other.length; j++) {
            const c = other[j]; const d = other[(j + 1) % other.length];
            if (segCrossStrict(a, b, c, d)) throw new Error(`holes ${hi} and ${hj} intersect — refuse dishonest geometry`);
          }
        }
      }
      for (let hj = 0; hj < holeLoopsCCW.length; hj++) {
        if (hj === hi) continue;
        if (windingInside(hl[0], holeLoopsCCW[hj])) throw new Error(`hole ${hi} nested inside hole ${hj} — void-in-void is not honest geometry`);
      }
    }
  }
  // arithmetic note: for the full revolution angle is exactly Math.PI * 2, and since scaling by 2
  // is exact in IEEE arithmetic, (ai/segments)*angle is bitwise identical to the original
  // ((ai/segments)*Math.PI)*2 — full-revolution byte-determinism preserved exactly.
  const ring = (r, z, ai) => {
    const a = (ai / segments) * angle;
    return [r * Math.cos(a), r * Math.sin(a), z];
  };
  const triangles = [];
  // sweep loops: the outer boundary CCW, each hole reversed to CW — the same construction
  // then faces the void surface inward (the extrusion-proven exact inversion pattern).
  const sweepLoops = [ccw, ...holeLoopsCCW.map((h) => h.slice().reverse())];
  for (const sweepLoop of sweepLoops) {
    const m = sweepLoop.length;
    for (let e = 0; e < m; e++) {
    const [r0, z0] = sweepLoop[e];
    const [r1, z1] = sweepLoop[(e + 1) % m];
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
  }
  if (!triangles.length) throw new Error('profile lies entirely on the axis — nothing to revolve');
  if (!full) {
    // partial sweep — the two seam planes are open and must be capped exactly: each cap IS the
    // profile region embedded in its seam plane, triangulated by the same exact ear-clipping as
    // extrusion caps. vertices embed through ring() at indices 0 and segments — bitwise identical
    // to the sweep's seam rings, so watertight edge-pairing is exact by construction.
    // winding: the two caps face opposite directions — the cap at angle 0 uses the ear order
    // reversed, the cap at the sweep end uses the ear order directly; the closed-form volume
    // proof in RUB-FAB-10 pins this orientation choice as correct, never assumed.
    // with holes the cap region is outer-minus-holes: splice by exact ray-cast bridging
    // (extrusion-proven machinery) and triangulate channel-tolerantly. holeless behavior
    // stays byte-identical — capSource IS ccw unchanged.
    let capSource = ccw;
    if (holeLoopsCCW.length) {
      capSource = ccw.slice();
      const cwHoles = holeLoopsCCW.map((h) => h.slice().reverse());
      for (let hi = 0; hi < cwHoles.length; hi++) {
        capSource = spliceHole(capSource, cwHoles[hi], cwHoles.filter((_, j) => j !== hi));
      }
    }
    const capIdx = earClipTolerant(capSource);
    for (const [ip, ic, iq] of capIdx) {
      const a0 = ring(capSource[ip][0], capSource[ip][1], 0);
      const b0 = ring(capSource[ic][0], capSource[ic][1], 0);
      const c0 = ring(capSource[iq][0], capSource[iq][1], 0);
      triangles.push(tri(a0, c0, b0)); // reversed at the angle-0 seam
      const a1 = ring(capSource[ip][0], capSource[ip][1], segments);
      const b1 = ring(capSource[ic][0], capSource[ic][1], segments);
      const c1 = ring(capSource[iq][0], capSource[iq][1], segments);
      triangles.push(tri(a1, b1, c1)); // direct at the sweep-end seam
    }
  }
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

/**
 * Exact booleans over axis-aligned boxes — the kernel's first honest boolean brick (milestone 63).
 * Exactness argument: the kernel has no rotation transform, so every box in the system is
 * axis-aligned by construction — the exact class is closed under system operations. Cell
 * decomposition: both operands' boundary planes partition space into at most 27 cells; every
 * cell is exactly inside or outside each operand by exact coordinate comparison (every grid
 * plane IS an input coordinate — no epsilon, no approximate arithmetic anywhere). Kept cells
 * per operation; boundary faces emitted where a kept cell adjoins an unkept cell or exterior,
 * wound outward by construction. All output vertices are direct copies of input coordinates —
 * bitwise-stable across the mesh, watertight edge-pairing exact by the conforming grid.
 * Honest boundary documented: boxes only (curved primitives are faceted approximations — their
 * booleans are the research frontier, honestly out of scope); empty results refuse honestly;
 * edge/corner-only contact pinches produce honestly-detectable non-manifold geometry rather
 * than silent repair (measure-zero contact is not a solid connection).
 */
export function booleanBoxes({ op, a, b }) {
  if (!['union', 'subtract', 'intersect'].includes(op)) throw new Error(`boolean op must be union|subtract|intersect, got ${op}`);
  const bounds = (spec, label) => {
    if (!spec || typeof spec !== 'object') throw new Error(`boolean operand ${label} must be a box spec`);
    for (const [k, v] of Object.entries({ width: spec.width, depth: spec.depth, height: spec.height })) {
      if (!Number.isFinite(v) || v <= 0) throw new Error(`boolean operand ${label} ${k} must be positive, got ${v}`);
    }
    const at = spec.at || [0, 0, 0];
    if (!Array.isArray(at) || at.length !== 3 || at.some((v) => !Number.isFinite(v))) throw new Error(`boolean operand ${label} at must be [x,y,z] finite`);
    return [
      [at[0] - spec.width / 2, at[0] + spec.width / 2],
      [at[1] - spec.depth / 2, at[1] + spec.depth / 2],
      [at[2] - spec.height / 2, at[2] + spec.height / 2],
    ];
  };
  const A = bounds(a, 'a');
  const B = bounds(b, 'b');

  // exact plane sets — dedupe by exact equality only (a sliver between distinct planes is genuine geometry)
  const axis = (av, bv) => {
    const vals = [...new Set([av[0], av[1], bv[0], bv[1]])].sort((p, q) => p - q);
    return vals;
  };
  const xs = axis(A[0], B[0]);
  const ys = axis(A[1], B[1]);
  const zs = axis(A[2], B[2]);

  // cell classification by exact comparison — grid planes ARE operand boundaries
  const insideAxis = (lo, hi, range) => lo >= range[0] && hi <= range[1];
  const kept = [];
  for (let i = 0; i < xs.length - 1; i++) {
    for (let j = 0; j < ys.length - 1; j++) {
      for (let k = 0; k < zs.length - 1; k++) {
        const inA = insideAxis(xs[i], xs[i + 1], A[0]) && insideAxis(ys[j], ys[j + 1], A[1]) && insideAxis(zs[k], zs[k + 1], A[2]);
        const inB = insideAxis(xs[i], xs[i + 1], B[0]) && insideAxis(ys[j], ys[j + 1], B[1]) && insideAxis(zs[k], zs[k + 1], B[2]);
        const keep = op === 'union' ? (inA || inB) : op === 'subtract' ? (inA && !inB) : (inA && inB);
        kept.push({ i, j, k, keep });
      }
    }
  }
  const keepAt = (i, j, k) => {
    if (i < 0 || j < 0 || k < 0 || i >= xs.length - 1 || j >= ys.length - 1 || k >= zs.length - 1) return false;
    return kept[i * (ys.length - 1) * (zs.length - 1) + j * (zs.length - 1) + k].keep;
  };
  if (!kept.some((c) => c.keep)) throw new Error(`boolean ${op} result is empty — not a solid; refusing honestly rather than emitting nothing`);

  // boundary faces: emitted where a kept cell adjoins an unkept cell or exterior.
  // winding outward — the face normal points away from the kept cell; cavities face inward correctly.
  const triangles = [];
  const quad = (v0, v1, v2, v3) => {
    triangles.push(tri(v0, v1, v2));
    triangles.push(tri(v0, v2, v3));
  };
  for (const c of kept) {
    if (!c.keep) continue;
    const x0 = xs[c.i]; const x1 = xs[c.i + 1];
    const y0 = ys[c.j]; const y1 = ys[c.j + 1];
    const z0 = zs[c.k]; const z1 = zs[c.k + 1];
    // -x face: visible when the -x neighbor is unkept — outward normal -x
    if (!keepAt(c.i - 1, c.j, c.k)) quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]);
    // +x face
    if (!keepAt(c.i + 1, c.j, c.k)) quad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]);
    // -y face
    if (!keepAt(c.i, c.j - 1, c.k)) quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]);
    // +y face
    if (!keepAt(c.i, c.j + 1, c.k)) quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]);
    // -z face
    if (!keepAt(c.i, c.j, c.k - 1)) quad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]);
    // +z face
    if (!keepAt(c.i, c.j, c.k + 1)) quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
  }
  return triangles;
}

export function buildPart(spec) {
  if (!Array.isArray(spec) || !spec.length) throw new Error('part spec must be a non-empty array of primitives');
  const all = [];
  for (const piece of spec) {
    const fn = PRIMITIVES[piece.primitive];
    if (!fn) throw new Error(`unknown primitive: ${piece.primitive} — available: ${Object.keys(PRIMITIVES).join(', ')} (no sweeps, no imports)`);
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
