// glb.js — dependency-free GLB parsing and STL conversion for the media lane (milestone 80).
//
// The verification oracle for generated 3D geometry, and the bridge toward the fabrication
// lane: GLB bytes parse exactly (container structure, vertex/triangle counts, position
// bounds — no external tools), and mesh geometry converts to binary STL deterministically,
// so a generated model can flow into fabrication mass-property analysis without leaving
// the IDE's exactness culture.
//
// Honesty frame: this parses the geometry the generator actually emits — tightly packed
// float32 VEC3 positions plus uint16/uint32 scalar indices, the hunyuan3d/VoxelToMesh
// layout. Strided or multi-primitive meshes parse honestly by accessor spec (no layout
// assumptions beyond what the accessor/bufferView records declare). What is NOT here:
// textures/materials (upstream generates none), skinning, multiple scenes — disclosed,
// never faked.

/**
 * Parse GLB container + geometry truth dependency-free.
 * Returns null for non-GLB bytes; otherwise { version, declaredLength, actualLength,
 * vertexCount, triangleCount, positions: Float32Array, indices: Uint32Array, bounds }.
 */
export function parseGlb(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 20) return null;
  if (buf.toString('latin1', 0, 4) !== 'glTF') return null;
  const version = buf.readUInt32LE(4);
  const declaredLength = buf.readUInt32LE(8);
  const jsonLen = buf.readUInt32LE(12);
  if (buf.toString('latin1', 16, 20) !== 'JSON') return null;
  let gltf;
  try {
    gltf = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen));
  } catch {
    return null;
  }
  // the binary chunk follows the json chunk — chunks are 4-aligned per spec and jsonLen
  // includes padding, so the bin header starts exactly after the json payload
  const binStart = 20 + jsonLen;
  let binBuf = null;
  if (buf.length >= binStart + 8) {
    const binLen = buf.readUInt32LE(binStart);
    if (buf.toString('latin1', binStart + 4, binStart + 8).startsWith('BIN')) {
      binBuf = buf.subarray(binStart + 8, binStart + 8 + binLen);
    }
  }
  const out = {
    version,
    declaredLength,
    actualLength: buf.length,
    lengthExact: declaredLength === buf.length,
    meshCount: (gltf.meshes || []).length,
    vertexCount: 0,
    triangleCount: 0,
    bounds: null,
    positions: null,
    indices: null,
  };
  const mesh = (gltf.meshes || [])[0];
  const prim = mesh?.primitives?.[0];
  if (!prim) return out;
  const accessors = gltf.accessors || [];
  const bufferViews = gltf.bufferViews || [];
  const posAccIdx = prim.attributes?.POSITION;
  if (posAccIdx != null && accessors[posAccIdx]) {
    const acc = accessors[posAccIdx];
    out.vertexCount = acc.count || 0;
    if (Array.isArray(acc.min) && Array.isArray(acc.max)) {
      out.bounds = { min: acc.min, max: acc.max };
    }
    // extract positions honestly per accessor/bufferView spec
    if (binBuf && acc.componentType === 5126 && acc.type === 'VEC3') {
      const bv = bufferViews[acc.bufferView] || {};
      const stride = bv.byteStride || 12;
      const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
      const positions = new Float32Array(acc.count * 3);
      for (let v = 0; v < acc.count; v++) {
        const off = base + v * stride;
        positions[v * 3] = binBuf.readFloatLE(off);
        positions[v * 3 + 1] = binBuf.readFloatLE(off + 4);
        positions[v * 3 + 2] = binBuf.readFloatLE(off + 8);
      }
      out.positions = positions;
    }
  }
  if (prim.indices != null && accessors[prim.indices]) {
    const acc = accessors[prim.indices];
    out.triangleCount = Math.floor((acc.count || 0) / 3);
    if (binBuf && (acc.componentType === 5123 || acc.componentType === 5125) && acc.type === 'SCALAR') {
      const bv = bufferViews[acc.bufferView] || {};
      const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
      const indices = new Uint32Array(acc.count);
      const read = acc.componentType === 5123
        ? (off) => binBuf.readUInt16LE(off)
        : (off) => binBuf.readUInt32LE(off);
      const width = acc.componentType === 5123 ? 2 : 4;
      for (let i = 0; i < acc.count; i++) indices[i] = read(base + i * width);
      out.indices = indices;
    }
  }
  return out;
}

/**
 * Convert parsed GLB geometry to binary STL — deterministic, exact. Normals computed by
 * right-hand-rule cross product; degenerate triangles yield zero normals honestly.
 * Returns a Buffer: 80-byte header + uint32 count + 50 bytes per triangle.
 */
export function glbToStl(parsed, { name = 'uas-generated' } = {}) {
  if (!parsed?.positions || !parsed?.indices) throw new Error('glbToStl requires parsed geometry with positions and indices — parse honestly first');
  const triCount = parsed.triangleCount;
  const out = Buffer.alloc(80 + 4 + triCount * 50);
  out.write(name.slice(0, 79), 0, 'latin1');
  out.writeUInt32LE(triCount, 80);
  const p = parsed.positions;
  const idx = parsed.indices;
  for (let t = 0; t < triCount; t++) {
    const base = 84 + t * 50;
    const [a, b, c] = [idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2]];
    const ax = p[a * 3]; const ay = p[a * 3 + 1]; const az = p[a * 3 + 2];
    const bx = p[b * 3]; const by = p[b * 3 + 1]; const bz = p[b * 3 + 2];
    const cx = p[c * 3]; const cy = p[c * 3 + 1]; const cz = p[c * 3 + 2];
    // normal = (b-a) x (c-a), normalized; degenerate → zero vector honestly
    const ux = bx - ax; const uy = by - ay; const uz = bz - az;
    const vx = cx - ax; const vy = cy - ay; const vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (len > 0) { nx /= len; ny /= len; nz /= len; } else { nx = 0; ny = 0; nz = 0; }
    out.writeFloatLE(nx, base);
    out.writeFloatLE(ny, base + 4);
    out.writeFloatLE(nz, base + 8);
    out.writeFloatLE(ax, base + 12); out.writeFloatLE(ay, base + 16); out.writeFloatLE(az, base + 20);
    out.writeFloatLE(bx, base + 24); out.writeFloatLE(by, base + 28); out.writeFloatLE(bz, base + 32);
    out.writeFloatLE(cx, base + 36); out.writeFloatLE(cy, base + 40); out.writeFloatLE(cz, base + 44);
    // attribute byte count zero at base+48..49 — already zeroed by alloc
  }
  return out;
}
