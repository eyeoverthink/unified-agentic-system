// Dependency-free planar slicer: triangles in, deterministic G-code out.
//
// Geometry pipeline: slice planes intersect triangles into segments; segments chain
// into closed loops by endpoint adjacency; loops emit as perimeter toolpaths; scanline
// infill clips against the loops. Extrusion is volume conservation — E per millimeter
// of path = (lineWidth x layerHeight) / filament cross-section — exact arithmetic,
// never tuned fudge factors. Output is byte-deterministic: same mesh + same parameters
// = same sha256, proven in tests.
//
// Honest boundary: manifold meshes only (open loops are reported, not hidden); no
// supports, no retraction tuning, no brim/raft, no adaptive layer heights, no mesh
// repair, single material, no pressure advance. Speeds/temps are operator parameters
// passed through verbatim — the slicer computes geometry, not print wisdom.

const EPS = 1e-4;

function key(x, y) {
  return `${Math.round(x / EPS)},${Math.round(y / EPS)}`;
}

/** Intersect one triangle with plane z; returns a 2D segment [[x1,y1],[x2,y2]] or null. */
export function intersectTriangle(a, b, c, z) {
  const pts = [];
  const edges = [[a, b], [b, c], [c, a]];
  for (const [p, q] of edges) {
    const dz = q[2] - p[2];
    if (Math.abs(dz) < 1e-12) continue; // edge parallel to plane — coplanar triangles contribute nothing
    const t = (z - p[2]) / dz;
    if (t < -1e-9 || t > 1 + 1e-9) continue;
    pts.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]);
  }
  // dedupe (vertex exactly on plane produces duplicate points)
  const unique = [];
  for (const p of pts) {
    if (!unique.some((u) => Math.abs(u[0] - p[0]) < EPS && Math.abs(u[1] - p[1]) < EPS)) unique.push(p);
  }
  if (unique.length === 2) {
    if (Math.abs(unique[0][0] - unique[1][0]) < EPS && Math.abs(unique[0][1] - unique[1][1]) < EPS) return null;
    return [unique[0], unique[1]];
  }
  return null;
}

/** Chain 2D segments into closed loops. Returns { loops, openChains } — open chains are honest evidence of non-manifold slicing. */
export function chainLoops(segments) {
  const remaining = segments.map((s) => [s[0].slice(), s[1].slice()]);
  const loops = [];
  const openChains = [];
  const close = (p, q) => Math.abs(p[0] - q[0]) < EPS && Math.abs(p[1] - q[1]) < EPS;

  while (remaining.length) {
    const chain = remaining.shift();
    let extended = true;
    while (extended) {
      extended = false;
      for (let i = 0; i < remaining.length; i++) {
        const seg = remaining[i];
        const head = chain[0];
        const tail = chain[chain.length - 1];
        if (close(tail, seg[0])) { chain.push(seg[1]); remaining.splice(i, 1); extended = true; break; }
        if (close(tail, seg[1])) { chain.push(seg[0]); remaining.splice(i, 1); extended = true; break; }
        if (close(head, seg[1])) { chain.unshift(seg[0]); remaining.splice(i, 1); extended = true; break; }
        if (close(head, seg[0])) { chain.unshift(seg[1]); remaining.splice(i, 1); extended = true; break; }
      }
    }
    if (close(chain[0], chain[chain.length - 1])) {
      chain.pop(); // closing point duplicates the start
      // drop consecutive coincident points (triangle edges meet exactly at corners)
      const deduped = [];
      for (const p of chain) {
        const last = deduped[deduped.length - 1];
        if (!last || !close(last, p)) deduped.push(p);
      }
      if (deduped.length >= 3) loops.push(deduped);
    } else {
      openChains.push(chain);
    }
  }
  return { loops, openChains };
}

function pathLength(points, closed) {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    len += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  }
  if (closed && points.length > 2) {
    len += Math.hypot(points[0][0] - points[points.length - 1][0], points[0][1] - points[points.length - 1][1]);
  }
  return len;
}

/**
 * Scanline infill for one layer: lines at spacing across the layer's bounding box,
 * clipped against all loops by even-odd ray casting. Angle alternates by layer index.
 * Returns array of 2D segments.
 */
export function scanlineInfill(loops, spacing, angleDeg) {
  if (!loops.length || spacing <= 0) return [];
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // rotate loops into scanline frame, scan along rotated-y, unrotate segments back
  const rot = (p) => [p[0] * cos + p[1] * sin, -p[0] * sin + p[1] * cos];
  const unrot = (p) => [p[0] * cos - p[1] * sin, p[0] * sin + p[1] * cos];
  const rloops = loops.map((loop) => loop.map(rot));
  let minY = Infinity; let maxY = -Infinity;
  for (const loop of rloops) for (const p of loop) { minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]); }
  const segments = [];
  for (let y = minY + spacing / 2; y < maxY; y += spacing) {
    const xs = [];
    for (const loop of rloops) {
      for (let i = 0; i < loop.length; i++) {
        const p = loop[i];
        const q = loop[(i + 1) % loop.length];
        const dy = q[1] - p[1];
        if (Math.abs(dy) < 1e-12) continue;
        const t = (y - p[1]) / dy;
        if (t < 0 || t >= 1) continue;
        xs.push(p[0] + t * (q[0] - p[0]));
      }
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      if (xs[i + 1] - xs[i] > EPS) {
        segments.push([unrot([xs[i], y]), unrot([xs[i + 1], y])]);
      }
    }
  }
  return segments;
}

/**
 * Slice triangles into per-layer toolpaths.
 * Returns { layers: [{ z, loops, infill, perimeterLen, infillLen }], openLoopLayers } —
 * openLoopLayers honestly names layers whose contours did not close.
 */
export function sliceMesh(triangles, { layerHeight = 0.2, infillSpacing = 0, zMin = null, zMax = null } = {}) {
  if (!triangles?.length) throw new Error('no triangles to slice');
  if (!(layerHeight > 0)) throw new Error('layerHeight must be positive');
  let lo = Infinity; let hi = -Infinity;
  for (const t of triangles) for (const v of [t.a, t.b, t.c]) { lo = Math.min(lo, v[2]); hi = Math.max(hi, v[2]); }
  if (zMin != null) lo = zMin;
  if (zMax != null) hi = zMax;
  if (!(hi > lo)) throw new Error('degenerate z range');

  const layers = [];
  const openLoopLayers = [];
  // first layer centered at lo + layerHeight/2 — slicing the middle of each layer band
  for (let z = lo + layerHeight / 2, idx = 0; z < hi; z += layerHeight, idx++) {
    const segments = [];
    for (const t of triangles) {
      const seg = intersectTriangle(t.a, t.b, t.c, z);
      if (seg) segments.push(seg);
    }
    const { loops, openChains } = chainLoops(segments);
    if (openChains.length) openLoopLayers.push({ index: idx, z, chains: openChains.length });
    const angle = idx % 2 === 0 ? 45 : -45;
    const infill = infillSpacing > 0 ? scanlineInfill(loops, infillSpacing, angle) : [];
    layers.push({
      index: idx,
      z,
      loops,
      infill,
      perimeterLen: loops.reduce((n, l) => n + pathLength(l, true), 0),
      infillLen: infill.reduce((n, s) => n + Math.hypot(s[1][0] - s[0][0], s[1][1] - s[0][1]), 0),
    });
  }
  return { layers, openLoopLayers, zMin: lo, zMax: hi, layerCount: layers.length };
}

function fmt(n) {
  // deterministic fixed-precision formatting — byte-identical output across runs
  return Number(n.toFixed(5)).toString();
}

/**
 * Emit deterministic G-code for a slice plan. Extrusion by volume conservation:
 * E_per_mm = (lineWidth * layerHeight) / (pi * (filamentDiameter/2)^2)
 */
export function emitGcode(plan, {
  layerHeight = 0.2,
  lineWidth = 0.45,
  filamentDiameter = 1.75,
  nozzleTemp = 205,
  bedTemp = 60,
  printSpeed = 40,
  travelSpeed = 120,
  infillSpeed = null,
} = {}) {
  const filamentArea = Math.PI * (filamentDiameter / 2) ** 2;
  const ePerMm = (lineWidth * layerHeight) / filamentArea;
  const lines = [];
  lines.push('; sliced by unified-agentic-system planar slicer');
  lines.push(`; layers: ${plan.layerCount}, layerHeight: ${layerHeight}, lineWidth: ${lineWidth}`);
  lines.push(`; ePerMm: ${ePerMm.toFixed(6)} (volume conservation — exact arithmetic)`);
  lines.push('G90 ; absolute positioning');
  lines.push('M83 ; relative extrusion');
  lines.push(`M104 S${nozzleTemp} ; nozzle temp (operator parameter)`);
  lines.push(`M140 S${bedTemp} ; bed temp (operator parameter)`);
  lines.push('G28 ; home');
  let totalE = 0;
  let totalTravel = 0;
  let totalExtrudePath = 0;
  const speed = (s) => Math.round(s * 60); // mm/s -> mm/min

  const move = (p, z, s) => {
    lines.push(`G0 X${fmt(p[0])} Y${fmt(p[1])} Z${fmt(z)} F${speed(s)}`);
    totalTravel++;
  };
  const extrudeTo = (p, z, len, s) => {
    const e = len * ePerMm;
    totalE += e;
    totalExtrudePath += len;
    lines.push(`G1 X${fmt(p[0])} Y${fmt(p[1])} E${fmt(e)} F${speed(s)}`);
  };

  for (const layer of plan.layers) {
    lines.push(`; layer ${layer.index} z=${fmt(layer.z)}`);
    const layerSpeed = printSpeed;
    for (const loop of layer.loops) {
      move(loop[0], layer.z, travelSpeed);
      for (let i = 1; i < loop.length; i++) {
        const len = Math.hypot(loop[i][0] - loop[i - 1][0], loop[i][1] - loop[i - 1][1]);
        extrudeTo(loop[i], layer.z, len, layerSpeed);
      }
      // close the loop back to the start
      const last = loop[loop.length - 1];
      const first = loop[0];
      const closeLen = Math.hypot(first[0] - last[0], first[1] - last[1]);
      if (closeLen > EPS) extrudeTo(first, layer.z, closeLen, layerSpeed);
    }
    for (const seg of layer.infill) {
      move(seg[0], layer.z, travelSpeed);
      const len = Math.hypot(seg[1][0] - seg[0][0], seg[1][1] - seg[0][1]);
      extrudeTo(seg[1], layer.z, len, infillSpeed || layerSpeed);
    }
  }
  lines.push('M104 S0 ; nozzle off');
  lines.push('M140 S0 ; bed off');
  lines.push('; end of deterministic slice — same input + same parameters = same bytes');
  const gcode = lines.join('\n') + '\n';
  return {
    gcode,
    stats: {
      layerCount: plan.layerCount,
      totalExtrusionE: totalE,
      extrudePathMm: totalExtrudePath,
      ePerMm,
      travelMoves: totalTravel,
      openLoopLayers: plan.openLoopLayers,
    },
  };
}

/** Slice triangles to G-code in one call with honest open-loop reporting. */
export function sliceToGcode(triangles, opts = {}) {
  const plan = sliceMesh(triangles, {
    layerHeight: opts.layerHeight,
    infillSpacing: opts.infillSpacing ?? 0,
    zMin: opts.zMin,
    zMax: opts.zMax,
  });
  const out = emitGcode(plan, opts);
  return { ...out, plan };
}
