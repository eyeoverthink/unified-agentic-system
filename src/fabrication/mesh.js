// Dependency-free mesh parsing and analysis: binary+ASCII STL and OBJ, with real
// geometric analysis — signed volume, surface area, bounding box, watertightness
// (edge-manifold validation), degenerate triangle detection.
//
// Honest boundary: this is mesh inspection, not mesh repair. Non-manifold geometry is
// reported, not fixed.

/** Parse a binary or ASCII STL buffer into triangles [{a,b,c,n}]. */
export function parseStl(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 15) throw new Error('not an STL: too small');
  // binary STL: 80-byte header, uint32 count at offset 80, 50 bytes per triangle.
  // ASCII STL starts with 'solid' — but binary headers may also contain 'solid',
  // so binary detection by exact size match takes precedence.
  if (buf.length >= 84) {
    const triCount = buf.readUInt32LE(80);
    const binarySize = 84 + triCount * 50;
    if (binarySize === buf.length) {
    const triangles = [];
    for (let i = 0; i < triCount; i++) {
      const off = 84 + i * 50;
      const n = [buf.readFloatLE(off), buf.readFloatLE(off + 4), buf.readFloatLE(off + 8)];
      const a = [buf.readFloatLE(off + 12), buf.readFloatLE(off + 16), buf.readFloatLE(off + 20)];
      const b = [buf.readFloatLE(off + 24), buf.readFloatLE(off + 28), buf.readFloatLE(off + 32)];
      const c = [buf.readFloatLE(off + 36), buf.readFloatLE(off + 40), buf.readFloatLE(off + 44)];
      triangles.push({ a, b, c, n });
    }
    return { format: 'stl-binary', triangles };
    }
  }
  const head = buf.subarray(0, Math.min(buf.length, 512)).toString('latin1').trimStart();
  if (!head.startsWith('solid')) throw new Error('not an STL: neither valid binary nor ASCII');
  const text = buf.toString('latin1');
  const triangles = [];
  const facetRe = /facet\s+normal\s+([^\n]+)\s+outer\s+loop\s+vertex\s+([^\n]+)\s+vertex\s+([^\n]+)\s+vertex\s+([^\n]+)\s+endloop\s+endfacet/gi;
  let m;
  const vec = (s) => {
    const parts = s.trim().split(/\s+/).map(Number);
    if (parts.length < 3 || parts.slice(0, 3).some((v) => !Number.isFinite(v))) throw new Error(`malformed vertex: ${s}`);
    return parts.slice(0, 3);
  };
  while ((m = facetRe.exec(text)) !== null) {
    triangles.push({ n: vec(m[1]), a: vec(m[2]), b: vec(m[3]), c: vec(m[4]) });
  }
  if (!triangles.length) throw new Error('ASCII STL contained no parseable facets');
  return { format: 'stl-ascii', triangles };
}

/** Parse an OBJ buffer into vertices and triangular+polygonal faces (faces kept as index lists). */
export function parseObj(buf) {
  const text = buf.toString('latin1');
  const vertices = [];
  const faces = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('v ')) {
      const [, ...rest] = t.split(/\s+/);
      const v = rest.slice(0, 3).map(Number);
      if (v.length === 3 && v.every((x) => Number.isFinite(x))) vertices.push(v);
    } else if (t.startsWith('f ')) {
      const [, ...rest] = t.split(/\s+/);
      const idx = rest.map((tok) => {
        const i = Number.parseInt(tok.split('/')[0], 10);
        // OBJ is 1-indexed; negative indices count back from the end
        return i < 0 ? vertices.length + i : i - 1;
      }).filter((i) => Number.isInteger(i) && i >= 0 && i < vertices.length);
      if (idx.length >= 3) faces.push(idx);
    }
  }
  if (!vertices.length || !faces.length) throw new Error('OBJ contained no parseable geometry');
  return { format: 'obj', vertices, faces };
}

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function len(a) { return Math.sqrt(dot(a, a)); }

/** Quantize a vertex for edge matching — float noise tolerant at 1e-5. */
function vkey(v) {
  return `${Math.round(v[0] * 1e5)},${Math.round(v[1] * 1e5)},${Math.round(v[2] * 1e5)}`;
}

/**
 * Real geometric analysis of a triangle soup.
 * Returns volume (signed-volume method — exact for closed meshes), surface area,
 * bounding box, watertightness (every edge shared by exactly 2 triangles),
 * degenerate triangle count, and manifold-edge statistics.
 */
/** Exact overhang analysis for support generation — the prerequisite measurement.
 * Build direction +Z. A facet needs support when its normal tilts past the threshold
 * angle from vertical: exact arithmetic — n.z < -cos(angleRad), IEEE-double deterministic,
 * boundary-inclusive semantics documented (exactly at the threshold counts as NEEDING
 * support — conservative exact, the safe side of the measure-zero boundary).
 * Honest scope: this is detection, not generation — support geometry itself is not built. */
export function analyzeOverhang(triangles, { angleDeg = 45 } = {}) {
  if (!(angleDeg > 0 && angleDeg < 90)) throw new Error(`overhang angle must be in (0, 90) degrees from vertical, got ${angleDeg}`);
  const thresholdNZ = -Math.cos((angleDeg * Math.PI) / 180);
  // build-plate exclusion, exact arithmetic: the plate supports whatever touches it —
  // a facet whose vertices all sit exactly at the model's minimum z is plate-supported,
  // never an overhang. exact double equality is correct here: mesh vertices are exact
  // doubles and plate-contact facets share the model minimum bit-for-bit by construction.
  let minZ = Infinity;
  for (const t of triangles) for (const v of [t.a, t.b, t.c]) minZ = Math.min(minZ, v[2]);
  let overhangTriangles = 0;
  let overhangArea = 0;
  let worstNZ = 0;
  const overhangFacets = [];
  triangles.forEach((t, idx) => {
    const ab = sub(t.b, t.a);
    const ac = sub(t.c, t.a);
    const cn = cross(ab, ac);
    const cl = len(cn);
    if (cl < 1e-12) return; // degenerate — no meaningful normal, reported by analyzeMesh already
    const nz = cn[2] / cl;
    worstNZ = Math.min(worstNZ, nz);
    const onPlate = t.a[2] === minZ && t.b[2] === minZ && t.c[2] === minZ;
    if (!onPlate && nz <= thresholdNZ) {
      overhangTriangles++;
      const a = cl / 2;
      overhangArea += a;
      overhangFacets.push({ index: idx, nz, area: a });
    }
  });
  return {
    angleDeg,
    buildDirection: '+Z',
    thresholdNZ,
    overhangTriangles,
    overhangArea,
    worstNZ,
    overhangFacets,
    honestScope: 'detection only — support geometry generation not built',
  };
}

/**
 * Exact mass properties of a closed polyhedral mesh by divergence-theorem decomposition
 * into origin-apex tetrahedra. The per-tetrahedron volume integrals are closed form, so for
 * a polyhedron the results are exact within float arithmetic — no sampling, no quadrature
 * order, no convergence parameter anywhere. Per-tet formulas (verified against direct
 * integration): for tet (0,a,b,c) with signed volume V,
 *   int x  dV = V (ax+bx+cx) / 4
 *   int x2 dV = V (ax^2+bx^2+cx^2+axbx+axcx+bxcx) / 10
 *   int xy dV = V (axay+bxby+cxcy)/10 + V (axby+aybx+axcy+aycx+bxcy+bycx)/20
 * Open or inverted meshes are not repaired — watertightness is the caller's to know;
 * signed volume arithmetic is correct for closed orientable meshes regardless of convexity
 * or genus, exactly like the signed-volume method itself.
 */
export function massProperties(triangles, { density = 1 } = {}) {
  if (!Array.isArray(triangles) || triangles.length === 0) throw new Error('mass properties require triangles');
  const rho = Number(density);
  if (!Number.isFinite(rho) || rho <= 0) throw new Error('density must be a positive finite number');
  // exactness structure, matching analyzeMesh's signed-volume trick: accumulate v6-weighted
  // numerator sums — exact integers for integer-coordinate meshes below 2^53 — and divide ONCE
  // at the end. per-tet divisions would round every term; single final division rounds at most once.
  let v6sum = 0;
  let nx = 0; let ny = 0; let nz = 0;
  let nxx = 0; let nyy = 0; let nzz = 0;
  let nxy = 0; let nyz = 0; let nzx = 0;
  for (const t of triangles) {
    const [ax, ay, az] = t.a;
    const [bx, by, bz] = t.b;
    const [cx, cy, cz] = t.c;
    // signed tet volume times six: dot(a, cross(b, c))
    const crx = by * cz - bz * cy;
    const cry = bz * cx - bx * cz;
    const crz = bx * cy - by * cx;
    const v6 = ax * crx + ay * cry + az * crz;
    v6sum += v6;
    // first moments: int x dV = v6 (ax+bx+cx) / 24 summed, single division by 24 at the end
    nx += v6 * (ax + bx + cx);
    ny += v6 * (ay + by + cy);
    nz += v6 * (az + bz + cz);
    // second moments: int x2 dV = v6 (sum) / 60 summed, single division by 60 at the end
    nxx += v6 * (ax * ax + bx * bx + cx * cx + ax * bx + ax * cx + bx * cx);
    nyy += v6 * (ay * ay + by * by + cy * cy + ay * by + ay * cy + by * cy);
    nzz += v6 * (az * az + bz * bz + cz * cz + az * bz + az * cz + bz * cz);
    // product moments: int xy dV = v6 (2 pure + cross) / 120 summed, single division by 120 at the end
    nxy += v6 * (2 * (ax * ay + bx * by + cx * cy) + (ax * by + ay * bx + ax * cy + ay * cx + bx * cy + by * cx));
    nyz += v6 * (2 * (ay * az + by * bz + cy * cz) + (ay * bz + az * by + ay * cz + az * cy + by * cz + bz * cy));
    nzx += v6 * (2 * (az * ax + bz * bx + cz * cx) + (az * bx + ax * bz + az * cx + ax * cz + bz * cx + bx * cz));
  }
  const V = v6sum / 6;
  if (Math.abs(V) < 1e-15) throw new Error('mass properties refuse: signed volume is zero — the mesh encloses no volume (degenerate, open, or self-canceling)');
  const mx = nx / 24;
  const my = ny / 24;
  const mz = nz / 24;
  const mxx = nxx / 60;
  const myy = nyy / 60;
  const mzz = nzz / 60;
  const mxy = nxy / 120;
  const myz = nyz / 120;
  const mzx = nzx / 120;
  const volume = Math.abs(V);
  const mass = rho * volume;
  const centroid = [mx / V, my / V, mz / V];
  // inertia about the origin, uniform density — tensor convention: negative off-diagonals
  const ixxO = rho * (myy + mzz);
  const iyyO = rho * (mxx + mzz);
  const izzO = rho * (mxx + myy);
  const ixyO = -rho * mxy;
  const iyzO = -rho * myz;
  const izxO = -rho * mzx;
  // parallel axis shift to the centroid — exact arithmetic, same density
  const [cxv, cyv, czv] = centroid;
  const inertiaAboutCentroid = {
    xx: ixxO - mass * (cyv * cyv + czv * czv),
    yy: iyyO - mass * (cxv * cxv + czv * czv),
    zz: izzO - mass * (cxv * cxv + cyv * cyv),
    xy: ixyO + mass * cxv * cyv,
    yz: iyzO + mass * cyv * czv,
    zx: izxO + mass * czv * cxv,
  };
  return {
    volume,
    signedVolume: V,
    mass,
    density: rho,
    centroid,
    inertiaAboutOrigin: { xx: ixxO, yy: iyyO, zz: izzO, xy: ixyO, yz: iyzO, zx: izxO },
    inertiaAboutCentroid,
    exactness: 'closed-form polyhedral integration — exact within float arithmetic for closed meshes; curved solids are exact for their faceted polyhedron, approximation of the curved ideal is the mesh’s own boundary',
  };
}

export function analyzeMesh(triangles) {
  let volume6 = 0;
  let area = 0;
  let degenerate = 0;
  const bounds = {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  };
  const edgeUse = new Map();

  for (const t of triangles) {
    for (const v of [t.a, t.b, t.c]) {
      for (let i = 0; i < 3; i++) {
        bounds.min[i] = Math.min(bounds.min[i], v[i]);
        bounds.max[i] = Math.max(bounds.max[i], v[i]);
      }
    }
    // signed volume contribution: dot(a, cross(b, c))
    volume6 += dot(t.a, cross(t.b, t.c));
    const ab = sub(t.b, t.a);
    const ac = sub(t.c, t.a);
    const crossLen = len(cross(ab, ac));
    area += crossLen / 2;
    if (crossLen < 1e-12) degenerate++;
    const keys = [vkey(t.a), vkey(t.b), vkey(t.c)];
    for (const [i, j] of [[0, 1], [1, 2], [2, 0]]) {
      const edge = keys[i] < keys[j] ? `${keys[i]}|${keys[j]}` : `${keys[j]}|${keys[i]}`;
      edgeUse.set(edge, (edgeUse.get(edge) || 0) + 1);
    }
  }

  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  for (const count of edgeUse.values()) {
    if (count === 1) boundaryEdges++;
    else if (count > 2) nonManifoldEdges++;
  }

  const size = bounds.max.map((v, i) => v - bounds.min[i]);
  const result = {
    triangles: triangles.length,
    volume: Math.abs(volume6) / 6,
    signedVolume: volume6 / 6,
    surfaceArea: area,
    bounds,
    size,
    degenerate,
    edges: edgeUse.size,
    boundaryEdges,
    nonManifoldEdges,
    // watertight means closed and manifold: no boundary edges, no non-manifold edges.
    // volume sign negative means inverted normals — reported, not hidden.
    watertight: boundaryEdges === 0 && nonManifoldEdges === 0 && triangles.length > 0,
    invertedNormals: volume6 < 0,
    overhang: analyzeOverhang(triangles),
  };
  // mass properties ride along when the mesh encloses volume; failure is disclosed not fatal —
  // analysis of an open sheet must not die because volume integrals are undefined for it
  try {
    result.massProperties = massProperties(triangles, { density: 1 });
  } catch (error) {
    result.massPropertiesError = error.message;
  }
  return result;
}

/** Convert OBJ parse output to a triangle soup (fan triangulation of polygons). */
export function objToTriangles(parsed) {
  const triangles = [];
  for (const face of parsed.faces) {
    for (let i = 1; i < face.length - 1; i++) {
      triangles.push({
        a: parsed.vertices[face[0]],
        b: parsed.vertices[face[i]],
        c: parsed.vertices[face[i + 1]],
        n: [0, 0, 0],
      });
    }
  }
  return triangles;
}

/** Analyze any supported mesh buffer by extension. */
export function analyzeMeshBuffer(buf, ext) {
  const e = String(ext || '').toLowerCase();
  if (e === '.stl') {
    const parsed = parseStl(buf);
    return { format: parsed.format, ...analyzeMesh(parsed.triangles) };
  }
  if (e === '.obj') {
    const parsed = parseObj(buf);
    return { format: 'obj', ...analyzeMesh(objToTriangles(parsed)) };
  }
  throw new Error(`unsupported mesh format: ${ext} — .stl and .obj are parseable; .3mf/.step/.amf are not (honest refusal, not silent garbage)`);
}
