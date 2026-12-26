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
  return {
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
