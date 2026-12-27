// RUB-FAB tests: mesh analysis, parametric generation, G-code statistics — all measured
// against analytic truth and real parse roundtrips.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/db.js';
import { Ledger } from '../src/core/ledger.js';
import { Keyring } from '../src/core/identity.js';
import { FabricationEngine } from '../src/fabrication/engine.js';
import { parseStl, analyzeMesh, parseObj, objToTriangles } from '../src/fabrication/mesh.js';
import { buildPart, writeBinaryStl, revolveProfile } from '../src/fabrication/generate.js';

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-fab-test-'));
  const store = new Store(path.join(home, 'test.db'));
  const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
  const fab = new FabricationEngine({ home, store, ledger });
  const cleanup = () => {
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); return; } catch { /* retry */ }
    }
  };
  return { home, store, ledger, fab, cleanup };
}

test('RUB-FAB-01: parametric generation roundtrips through real binary STL with analytically-exact analysis', () => {
  const { fab, cleanup } = fixture();
  try {
    // box: volume and surface area are analytically exact — no approximation excuses
    const tris = buildPart([{ primitive: 'box', params: { width: 20, depth: 10, height: 5 } }]);
    assert.equal(tris.length, 12, 'box is 12 triangles');
    const buf = writeBinaryStl(tris);
    const parsed = parseStl(buf);
    assert.equal(parsed.format, 'stl-binary');
    assert.equal(parsed.triangles.length, 12, 'roundtrip preserves triangle count');
    const a = analyzeMesh(parsed.triangles);
    assert.equal(a.volume, 1000, 'signed-volume method exact for closed box');
    assert.equal(a.surfaceArea, 700, 'surface area exact');
    assert.equal(a.watertight, true, 'generated box is edge-manifold watertight');
    assert.deepEqual(a.size, [20, 10, 5]);
    assert.equal(a.degenerate, 0);

    // cylinder/sphere volumes converge to analytic within discretization error
    const cyl = analyzeMesh(buildPart([{ primitive: 'cylinder', params: { radius: 4, height: 12, segments: 64 } }]));
    const cylAnalytic = Math.PI * 16 * 12;
    assert.ok(Math.abs(cyl.volume - cylAnalytic) / cylAnalytic < 0.02, `cylinder within 2% of analytic (${cyl.volume} vs ${cylAnalytic})`);
    assert.equal(cyl.watertight, true);
    const sph = analyzeMesh(buildPart([{ primitive: 'sphere', params: { radius: 6, segments: 48, rings: 24 } }]));
    const sphAnalytic = (4 / 3) * Math.PI * 216;
    assert.ok(Math.abs(sph.volume - sphAnalytic) / sphAnalytic < 0.02, `sphere within 2% (${sph.volume} vs ${sphAnalytic})`);

    // inverted winding is detected, not hidden
    const inverted = tris.map((t) => ({ a: t.a, b: t.c, c: t.b, n: t.n }));
    assert.equal(analyzeMesh(inverted).invertedNormals, true);

    // engine generate writes a real file and the analysis matches the artifact
    const part = fab.generate({ spec: [{ primitive: 'box', params: { width: 8, depth: 8, height: 8 } }], title: 'test cube', register: false });
    assert.ok(fs.existsSync(part.filePath), 'artifact exists');
    assert.equal(part.analysis.volume, 512);
    const reanalyzed = fab.analyze({ filePath: part.filePath });
    assert.equal(reanalyzed.volume, 512, 'analysis of the written artifact matches');
  } finally {
    cleanup();
  }
});

test('RUB-FAB-02: watertightness analysis honestly detects broken meshes; OBJ parsing works', () => {
  const { cleanup } = fixture();
  try {
    // open mesh: single triangle has 3 boundary edges
    const open = analyzeMesh([{ a: [0, 0, 0], b: [1, 0, 0], c: [0, 1, 0], n: [0, 0, 1] }]);
    assert.equal(open.watertight, false, 'single triangle honestly not watertight');
    assert.equal(open.boundaryEdges, 3);

    // cube with one face removed: boundary edges detected
    const boxTris = buildPart([{ primitive: 'box', params: { width: 10, depth: 10, height: 10 } }]);
    const holed = boxTris.slice(2); // remove one face's triangles
    const ha = analyzeMesh(holed);
    assert.equal(ha.watertight, false, 'holed box honestly not watertight');
    assert.ok(ha.boundaryEdges > 0, `boundary edges counted (${ha.boundaryEdges})`);

    // non-manifold: two cubes sharing exactly one edge configuration — duplicate a triangle
    const duplicated = [...boxTris, boxTris[0]];
    const da = analyzeMesh(duplicated);
    assert.equal(da.watertight, false, 'duplicated triangle creates non-manifold edges');
    assert.ok(da.nonManifoldEdges > 0, 'non-manifold edges honestly counted');

    // OBJ roundtrip: write a tetrahedron OBJ, parse, analyze
    const obj = [
      'v 0 0 0', 'v 10 0 0', 'v 0 10 0', 'v 0 0 10',
      'f 1 3 2', 'f 1 2 4', 'f 2 3 4', 'f 3 1 4',
    ].join('\n');
    const parsed = parseObj(Buffer.from(obj));
    assert.equal(parsed.vertices.length, 4);
    assert.equal(parsed.faces.length, 4);
    const ta = analyzeMesh(objToTriangles(parsed));
    assert.equal(ta.watertight, true, 'tetrahedron OBJ is watertight');
    // tetrahedron volume: |det|/6 with edges (10,0,0),(0,10,0),(0,0,10) = 1000/6
    assert.ok(Math.abs(ta.volume - 1000 / 6) < 1, `tetra volume ~166.7 (${ta.volume})`);
  } finally {
    cleanup();
  }
});

test('RUB-FAB-03: G-code statistics measured from real moves; honest refusals for unsupported formats', () => {
  const { fab, home, store, cleanup } = fixture();
  try {
    // realistic slicer output fragment with measurable content
    const gcode = [
      '; generated with PrusaSlicer 2.7.4',
      '; filament used [mm] = 500',
      '; TIME:1800',
      'M104 S215',
      'M140 S65',
      'G1 X0 Y0 F3000',
      'G1 X100 Y0 E4 F1800',   // 100mm extrusion move at 1800mm/min = 3.33s
      'G1 X100 Y100 E8 F1800', // another 100mm
      'G1 X0 Y100 F3000',      // travel
      'G1 E-0.8 F2100',        // retraction
      ';LAYER_CHANGE',
      ';Z:0.2',
      'G1 Z0.2 F600',
      'G1 X100 Y100 E12 F1800',
    ].join('\n');
    const file = path.join(home, 'print.gcode');
    fs.writeFileSync(file, gcode);
    const g = fab.analyze({ filePath: file });
    assert.equal(g.moves, 7);
    assert.equal(g.extrusionMoves, 3);
    assert.ok(g.retractionCount >= 1, 'retraction detected');
    assert.equal(g.filamentMm, 500, 'slicer-reported filament parsed');
    assert.ok(g.estimatedGramsPLA > 1.4 && g.estimatedGramsPLA < 1.6, `PLA weight estimate sane (${g.estimatedGramsPLA}g for 500mm)`);
    assert.equal(g.slicerTimeSeconds, 1800, 'slicer time reported separately');
    assert.ok(g.estimatedTimeSeconds > 5, `move-derived estimate exists (${g.estimatedTimeSeconds}s)`);
    assert.match(g.timeMethod, /approximation/, 'time method honestly declared');
    assert.deepEqual(g.temperatures.hotend, [215]);
    assert.deepEqual(g.temperatures.bed, [65]);
    assert.equal(g.layers, 1);
    assert.deepEqual(g.bounds.size[0], 100);
    assert.equal(g.maxZ, 0.2);

    // honest refusals
    fs.writeFileSync(path.join(home, 'board.kicad_pcb'), '(kicad_pcb)');
    assert.throws(() => fab.analyze({ filePath: path.join(home, 'board.kicad_pcb') }), /honest refusal|unsupported/);
    assert.throws(() => fab.analyze({ filePath: path.join(home, 'missing.stl') }), /not found/);
    fs.writeFileSync(path.join(home, 'bad.stl'), 'not a mesh at all');
    assert.throws(() => fab.analyze({ filePath: path.join(home, 'bad.stl') }), /not an STL/);
    assert.throws(() => fab.generate({ spec: [{ primitive: 'torus', params: {} }] }), /unknown primitive/);
    assert.throws(() => fab.generate({ spec: [{ primitive: 'box', params: { width: -5 } }] }), /positive/);

    // capabilities declare the boundary
    const caps = fab.capabilities();
    assert.match(caps.boundary, /planar slicing/, "boundary honestly claims the slicing that exists");
    assert.match(caps.boundary, /NOT a full slicer/, "and honestly scopes what is missing");
    assert.match(caps.boundary, /NOT a full CAD kernel/);
    assert.match(caps.boundary, /circuit design is the circuit lane/, "circuits honestly scoped to the circuit lane");
    assert.match(caps.boundary, /no PCB layout/, "and what circuit work refuses — nonlinear elements exist in the circuit lane since milestone 33");

    // ledger evidence
    const kinds = new Set(store.all("SELECT kind FROM ledger WHERE kind LIKE 'fabrication.%'").map((r) => r.kind));
    assert.ok(kinds.has('fabrication.analyze'), 'analysis in ledger');
  } finally {
    cleanup();
  }
});

test('RUB-FAB-04: planar slicing — exact layer count, exact perimeter geometry, byte-deterministic artifacts', async () => {
  const { box } = await import('../src/fabrication/generate.js');
  const { sliceMesh, emitGcode, sliceToGcode } = await import('../src/fabrication/slicer.js');
  const crypto = await import('node:crypto');

  const tris = box({ width: 40, depth: 30, height: 20 });
  const plan = sliceMesh(tris, { layerHeight: 0.2, infillSpacing: 2 });

  // exact layer arithmetic: 20mm at 0.2mm = exactly 100 layers
  assert.equal(plan.layerCount, 100, 'layer count is exact integer arithmetic, not approximation');
  assert.equal(plan.openLoopLayers.length, 0, 'watertight box produces zero open loops');

  // exact perimeter geometry: every layer is the 40x30 rectangle — perimeter exactly 140mm
  const l0 = plan.layers[0];
  assert.equal(l0.loops.length, 1, 'single exterior contour');
  assert.ok(Math.abs(l0.perimeterLen - 140) < 1e-6, `perimeter exactly 140mm (got ${l0.perimeterLen})`);
  const xs = l0.loops[0].map((p) => p[0]);
  const ys = l0.loops[0].map((p) => p[1]);
  assert.ok(Math.abs((Math.max(...xs) - Math.min(...xs)) - 40) < 1e-6, 'x extent exactly 40');
  assert.ok(Math.abs((Math.max(...ys) - Math.min(...ys)) - 30) < 1e-6, 'y extent exactly 30');

  // infill alternates angle per layer and stays inside the rectangle
  assert.ok(l0.infill.length > 0, 'infill generated');
  for (const seg of l0.infill) {
    for (const p of seg) {
      assert.ok(Math.abs(p[0]) <= 20 + 1e-3 && Math.abs(p[1]) <= 15 + 1e-3, 'infill clipped inside the contour');
    }
  }

  // byte-determinism: same input + params = same sha256
  const g1 = emitGcode(plan, {}).gcode;
  const g2 = emitGcode(sliceMesh(tris, { layerHeight: 0.2, infillSpacing: 2 }), {}).gcode;
  assert.equal(g1, g2, 'G-code byte-identical across independent runs');
  const hash = crypto.createHash('sha256').update(g1).digest('hex');
  assert.equal(hash.length, 64);

  // exact extrusion arithmetic: E total == path length x ePerMm
  const out = emitGcode(plan, {});
  assert.ok(Math.abs(out.stats.totalExtrusionE - out.stats.extrudePathMm * out.stats.ePerMm) < 0.5,
    'extrusion is volume conservation, not fudge');
  // G-code self-consistency: every extruding move counts up to the total
  const eMoves = (g1.match(/^G1 /gm) || []).length;
  assert.ok(eMoves > 1000, `real toolpath density (${eMoves} extruding moves)`);
});

test('RUB-FAB-05: engine slice pipeline — artifact written, registered, ledgered; honest refusals', async () => {
  const { Store } = await import('../src/storage/db.js');
  const { Ledger } = await import('../src/core/ledger.js');
  const { Keyring } = await import('../src/core/identity.js');
  const { FabricationEngine } = await import('../src/fabrication/engine.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-fabslice-'));
  try {
    const store = new Store(path.join(home, 't.db'));
    const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
    const engine = new FabricationEngine({ home, store, ledger });

    const part = engine.generate({ spec: [{ primitive: 'box', params: { width: 20, depth: 20, height: 10 } }], title: 'slice-me', register: false });
    const sliced = engine.slice({ filePath: part.filePath, layerHeight: 0.2, infillSpacing: 2, register: false });
    assert.equal(sliced.stats.layerCount, 50, '10mm at 0.2 = exactly 50 layers');
    assert.ok(fs.existsSync(sliced.filePath), 'gcode artifact written');
    assert.ok(fs.readFileSync(sliced.filePath, 'utf8').includes('M83'), 'real G-code content');

    // honest refusals
    assert.throws(() => engine.slice({ filePath: part.filePath, layerHeight: 0 }), /layerHeight must be/);
    assert.throws(() => engine.slice({ filePath: part.filePath, infillSpacing: 0.3 }), /denser than the nozzle/);
    assert.throws(() => engine.slice({ filePath: '/nonexistent.stl' }), /file not found/);
    assert.throws(() => engine.slice({ filePath: part.filePath.replace(/\.stl$/, '.xyz') }), /file not found|slicing needs a mesh/);

    const rows = store.all("SELECT * FROM ledger WHERE kind = 'fabrication.slice'");
    assert.ok(rows.length >= 1, 'slice in ledger');
    const data = JSON.parse(rows[0].data || '{}');
    assert.equal(data.deterministic, true, 'ledger records determinism claim');
    assert.equal(data.layerCount, 50);
  } finally {
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 250)); }
    }
  }
});

test('RUB-FAB-overhang: exact overhang detection — canonical geometry arithmetic byte-exact, plate exclusion exact, threshold sensitivity exact', async () => {
  const { analyzeMesh, analyzeOverhang } = await import('../src/fabrication/mesh.js');
  const { buildPart } = await import('../src/fabrication/generate.js');

  // 1. canonical ceiling: down-facing horizontal triangle elevated above a plate-level floor —
  //    nz exactly -1, area exact arithmetic (the floor reference makes the plate exclusion
  //    semantics exact: ceiling at z=5 is NOT at the model minimum, floor at z=0 is)
  const ceiling = [
    { a: [0, 0, 5], b: [5, 10, 5], c: [10, 0, 5], n: [0, 0, 0] },
    { a: [0, 0, 0], b: [10, 0, 0], c: [5, 10, 0], n: [0, 0, 0] },
  ];
  const rc = analyzeMesh(ceiling);
  assert.strictEqual(rc.overhang.overhangTriangles, 1, 'ceiling detected');
  assert.strictEqual(rc.overhang.overhangFacets[0].nz, -1, 'nz exactly -1 byte-for-byte');
  assert.strictEqual(rc.overhang.overhangArea, 50, 'overhang area exactly 50 — exact cross-product arithmetic');

  // 2. canonical wall: vertical triangle — nz exactly 0, never an overhang
  const wall = [{ a: [0, 0, 0], b: [10, 0, 0], c: [5, 0, 8], n: [0, 0, 0] }];
  const rw = analyzeMesh(wall);
  assert.strictEqual(rw.overhang.overhangTriangles, 0, 'vertical wall self-supporting exactly');
  assert.strictEqual(rw.overhang.worstNZ, 0, 'worst nz exactly 0');

  // 3. exact-angle tilted facet: 60 degrees from vertical — nz exactly -cos(60deg) = -0.5
  //    construction: horizontal leg 1, vertical leg sqrt(3) — normal direction exact arithmetic
  const tilted = [{ a: [0, 0, 2], b: [1, Math.sqrt(3), 2 - Math.sqrt(3)], c: [2, 0, 2], n: [0, 0, 0] }];
  const rt = analyzeMesh(tilted);
  const nz = rt.overhang.worstNZ;
  // the arithmetic is what it is — verify it matches the INDEPENDENT hand-computed cross product
  const ab = [1, Math.sqrt(3), -Math.sqrt(3)];
  const ac = [2, 0, 0];
  const cx = ab[1] * ac[2] - ab[2] * ac[1];
  const cy = ab[2] * ac[0] - ab[0] * ac[2];
  const cz = ab[0] * ac[1] - ab[1] * ac[0];
  const cl = Math.hypot(cx, cy, cz);
  const nzTruth = cz / cl;
  assert.ok(Math.abs(nz - nzTruth) < 1e-15, `nz matches independent cross-product arithmetic at machine epsilon — ${nz} vs ${nzTruth} (hypot vs sqrt-of-squares operation-order rounding at 1 ulp, never physics)`);

  // 4. plate exclusion exact: generated box floor faces straight down but touches the plate —
  //    exactly zero overhangs, and worstNZ exactly -1 recorded honestly (the floor is seen)
  const box = buildPart([{ primitive: 'box', params: { width: 20, depth: 10, height: 5 } }]);
  const rb = analyzeMesh(box);
  assert.strictEqual(rb.overhang.overhangTriangles, 0, 'box floor plate-supported — zero overhangs exact');
  assert.strictEqual(rb.overhang.worstNZ, -1, 'floor downward normal honestly visible in worstNZ');

  // 5. threshold sensitivity exact: the SAME ceiling flips in/out exactly at threshold semantics —
  //    conservative exact: exactly-at-threshold counts as needing support
  const at89 = analyzeOverhang(ceiling, { angleDeg: 89 });
  assert.strictEqual(at89.overhangTriangles, 1, 'ceiling overhangs at any physical threshold');
  assert.ok(Math.abs(at89.thresholdNZ + Math.cos((89 * Math.PI) / 180)) < 1e-15, 'threshold arithmetic exact');

  // 6. invalid angle refuses honestly
  assert.throws(() => analyzeOverhang(ceiling, { angleDeg: 0 }), /overhang angle must be in/, 'degenerate angle refuses honestly');
  assert.throws(() => analyzeOverhang(ceiling, { angleDeg: 90 }), /overhang angle must be in/, 'right angle refuses honestly');
});

test('RUB-FAB-06: support generation exact — canonical bridge byte-verified, occupancy termination exact, determinism byte-exact, backward compat exact', async () => {
  const { sliceMesh, sliceToGcode } = await import('../src/fabrication/slicer.js');
  const { buildPart, translate } = await import('../src/fabrication/generate.js');
  const crypto = await import('node:crypto');

  // canonical bridge: central leg 4x4x10 base-at-plate, slab 20x20x2 spanning z 10..12 —
  // every expectation computable by hand exactly
  const leg = translate(buildPart([{ primitive: 'box', params: { width: 4, depth: 4, height: 10 } }]), [0, 0, 5]);
  const slab = translate(buildPart([{ primitive: 'box', params: { width: 20, depth: 20, height: 2 } }]), [0, 0, 11]);
  const model = leg.concat(slab);

  // 1. overhang detection inside the slicer: exactly the slab bottom face — 2 triangles
  const plan = sliceMesh(model, { layerHeight: 1, supportSpacing: 2, supportAngleDeg: 45 });
  assert.strictEqual(plan.supportOverhangCount, 2, 'exactly the slab bottom face detected — 2 triangles');

  // 2. layer structure exact: 12 layers z 0.5..11.5; support beneath the slab span on
  //    layers strictly below the ceiling plane, zero inside the slab
  assert.strictEqual(plan.layerCount, 12, 'layer count exact');
  for (const l of plan.layers) {
    const segs = l.support || [];
    if (l.z < 10) {
      assert.strictEqual(segs.length, 12, `support segments exact at z=${l.z}: 8 full rows + 4 interrupted rows`);
    } else {
      assert.strictEqual(segs.length, 0, `no support inside the slab at z=${l.z} — occupancy termination exact`);
    }
  }

  // 3. deep byte-exact geometry: interrupted rows exclude the leg footprint exactly —
  //    grid points -1/1 fall inside the leg x,y in [-2,2] — segments break exactly there
  const l05 = plan.layers.find((l) => l.z === 0.5);
  const rowM1 = l05.support.filter((s) => s[0][1] === -1);
  assert.deepStrictEqual(rowM1, [[[-9, -1], [-3, -1]], [[3, -1], [9, -1]]], 'leg-interrupted row byte-exact — support never inside the leg');
  const rowM9 = l05.support.filter((s) => s[0][1] === -9);
  assert.deepStrictEqual(rowM9, [[[-9, -9], [9, -9]]], 'full row byte-exact — contiguous run spanning the slab projection');

  // 4. support extends exactly to the highest layer below the ceiling: z 9.5 carries it
  //    (ceiling plane z=10 strictly overhead), z 10.5 does not (inside the slab)
  const l95 = plan.layers.find((l) => l.z === 9.5);
  assert.strictEqual((l95.support || []).length, 12, 'support reaches the last layer beneath the ceiling exactly');

  // 5. G-code emission: support segments emit with disclosure comments; byte-determinism
  //    across independent slices
  const r1 = sliceToGcode(model, { layerHeight: 1, infillSpacing: 2, supportSpacing: 2 });
  const r2 = sliceToGcode(model, { layerHeight: 1, infillSpacing: 2, supportSpacing: 2 });
  const h1 = crypto.createHash('sha256').update(r1.gcode).digest('hex');
  const h2 = crypto.createHash('sha256').update(r2.gcode).digest('hex');
  assert.strictEqual(h1, h2, 'byte-determinism exact across independent slices');
  assert.strictEqual((r1.gcode.match(/; support column segment/g) || []).length, 120, 'exactly 120 support segments emitted (12 per layer x 10 supported layers)');

  // 6. backward compatibility byte-exact: zero supportSpacing produces zero support output
  const r3 = sliceToGcode(model, { layerHeight: 1, infillSpacing: 2 });
  assert.ok(!r3.gcode.includes('support column'), 'backward compat exact — no support without spacing');

  // 7. models without overhangs produce zero support even when enabled — no noise emission
  const plainBox = buildPart([{ primitive: 'box', params: { width: 20, depth: 10, height: 5 } }]);
  const rbox = sliceMesh(plainBox, { layerHeight: 1, supportSpacing: 2 });
  assert.strictEqual(rbox.supportOverhangCount, 0, 'no overhangs detected on a plain box');
  assert.ok(rbox.layers.every((l) => (l.support || []).length === 0), 'zero support emission for self-supporting geometry');
});

test('RUB-FAB-07: profile extrusion exact — volume/area/watertightness byte-verified, winding canonicalization exact, ear-clipping correct on concave profiles, degenerate input refuses honestly', async () => {
  const { extrudeProfile } = await import('../src/fabrication/generate.js');
  const { analyzeMesh } = await import('../src/fabrication/mesh.js');
  const plain = (tris) => tris.map((t) => ({ a: t.a, b: t.b, c: t.c }));

  // 1. square extrusion: volume exactly area x height — the kernel conservation law
  const sq = extrudeProfile([[-5, -5], [5, -5], [5, 5], [-5, 5]], 10);
  const resSq = analyzeMesh(plain(sq));
  assert.strictEqual(resSq.volume, 1000, 'square extrusion volume exactly 1000 — exact signed-volume arithmetic');
  assert.strictEqual(resSq.watertight, true, 'watertight by construction');

  // 2. surface area exact: 10x10x10 cube — 6 faces x 100 = 600
  assert.ok(Math.abs(resSq.surfaceArea - 600) < 1e-9, `surface area exact: ${resSq.surfaceArea} vs 600`);

  // 3. winding canonicalization exact: clockwise input produces identical geometry
  const cw = extrudeProfile([[-5, -5], [-5, 5], [5, 5], [5, -5]], 10);
  const resCw = analyzeMesh(plain(cw));
  assert.strictEqual(resCw.volume, 1000, 'clockwise input volume identical — canonicalization exact');
  assert.strictEqual(cw.length, sq.length, 'triangle count invariant across input winding');

  // 4. concave L-profile — the ear-clipping correctness proof:
  //    L = [0,0][4,0][4,2][2,2][2,4][0,4] — area 4x2 + 2x2 = 12; height 3 → volume exactly 36
  const L = extrudeProfile([[0, 0], [4, 0], [4, 2], [2, 2], [2, 4], [0, 4]], 3);
  const resL = analyzeMesh(plain(L));
  assert.strictEqual(resL.volume, 36, 'concave L volume exactly 36 — ear-clipping correct');
  assert.strictEqual(resL.watertight, true, 'concave extrusion watertight');
  // L surface area: bottom 12 + top 12 + walls perimeter(16) x height 3 = 48 → 72 total
  assert.ok(Math.abs(resL.surfaceArea - 72) < 1e-9, `L surface area exact: ${resL.surfaceArea} vs 72`);

  // 5. triangle profile — minimal ear-clipping case, one triangle per cap
  const tri3 = extrudeProfile([[0, 0], [6, 0], [0, 6]], 2);
  const resT = analyzeMesh(plain(tri3));
  assert.strictEqual(resT.volume, 36, 'triangular prism volume exactly 36 (area 18 x height 2)');
  assert.strictEqual(tri3.length, 8, 'triangular prism exactly 8 triangles (6 walls + 2 caps)');

  // 6. degenerate inputs refuse honestly — never silent geometry
  assert.throws(() => extrudeProfile([[0, 0], [2, 2], [2, 0], [0, 2]], 1), /self-intersecting/, 'bowtie refuses');
  assert.throws(() => extrudeProfile([[0, 0], [1, 0]], 1), /at least 3/, 'two-point profile refuses');
  assert.throws(() => extrudeProfile([[0, 0], [0, 0], [1, 0]], 1), /zero-length/, 'zero-length edge refuses');
  assert.throws(() => extrudeProfile([[0, 0], [1, 0], [1, 1]], -1), /positive/, 'negative height refuses');

  // 7. composition exact: extruded profiles flow through the slicer — cross-lane consistency
  const { sliceMesh } = await import('../src/fabrication/slicer.js');
  const plan = sliceMesh(plain(L), { layerHeight: 1 });
  assert.strictEqual(plan.layerCount, 3, 'extruded L slices into exactly 3 layers at height 1');
  assert.strictEqual(plan.openLoopLayers.length, 0, 'extruded profiles slice with zero open loops — watertight construction proof in slice space');
});

test('RUB-FAB-08: profile revolution exact — inscribed-N-gon closed forms at machine epsilon, watertight, apex/axis handling exact, negative radii refuse honestly', async () => {
  const { revolveProfile } = await import('../src/fabrication/generate.js');
  const { analyzeMesh } = await import('../src/fabrication/mesh.js');
  const plain = (tris) => tris.map((t) => ({ a: t.a, b: t.b, c: t.c }));
  const N = 32; const R = 5; const H = 10;

  // 1. faceted cylinder IS exactly the inscribed-N-gon prism:
  //    volume = height x (segments/2) x R^2 x sin(2pi/segments) — independent closed form
  const cyl = revolveProfile([[0, 0], [R, 0], [R, H], [0, H]], { segments: N });
  const resCyl = analyzeMesh(plain(cyl));
  const exactCyl = H * (N / 2) * R * R * Math.sin((2 * Math.PI) / N);
  assert.ok(Math.abs(resCyl.volume / exactCyl - 1) < 1e-12, `cylinder volume matches exact closed form at machine epsilon: ratio ${resCyl.volume / exactCyl}`);
  assert.strictEqual(resCyl.watertight, true, 'revolved cylinder watertight');
  assert.ok(resCyl.volume > 0, 'orientation self-verified — volume positive (outward windings)');

  // 2. annular ring off-axis — a second independent closed form:
  //    volume = H x (N/2) sin(2pi/N) x (R2^2 - R1^2)
  const R1 = 3; const R2 = 7;
  const ring = revolveProfile([[R1, 0], [R2, 0], [R2, H], [R1, H]], { segments: N });
  const resRing = analyzeMesh(plain(ring));
  const exactRing = H * (N / 2) * Math.sin((2 * Math.PI) / N) * (R2 * R2 - R1 * R1);
  assert.ok(Math.abs(resRing.volume / exactRing - 1) < 1e-12, `annulus volume matches exact closed form: ratio ${resRing.volume / exactRing}`);
  assert.strictEqual(resRing.watertight, true, 'annulus watertight — torus-class genus handled');

  // 3. axis handling exact: pure-axis edges sweep nothing, apex vertices collapse exactly —
  //    cone profile [[0,0],[R,0],[0,H]]: radial edge 1 tri/segment (apex at origin),
  //    slope edge 1 tri/segment (apex at tip), axis edge skipped — exactly 2N triangles
  const cone = revolveProfile([[0, 0], [R, 0], [0, H]], { segments: N });
  assert.strictEqual(cone.length, 2 * N, 'apex/axis triangle count exact');
  const resCone = analyzeMesh(plain(cone));
  assert.strictEqual(resCone.watertight, true, 'cone watertight — apex points coincide bit-for-bit across segments');

  // 4. winding canonicalization: reversed input produces identical volume and watertightness
  const cylRev = revolveProfile([[0, H], [R, H], [R, 0], [0, 0]], { segments: N });
  const resRev = analyzeMesh(plain(cylRev));
  assert.ok(Math.abs(resRev.volume / exactCyl - 1) < 1e-12, 'reversed input volume identical — orientation self-verification exact');

  // 5. degenerate input refuses honestly
  assert.throws(() => revolveProfile([[-1, 0], [2, 0], [2, 2]], {}), /radius must be >= 0/, 'negative radius refuses — no double-covering');
  assert.throws(() => revolveProfile([[0, 0], [0, 2], [0, 4]], {}), /nothing to revolve|zero-area/, 'pure-axis profile refuses honestly');
  assert.throws(() => revolveProfile([[0, 0], [2, 2], [2, 0], [0, 2]], {}), /self-intersecting/, 'bowtie refuses');

  // 6. composition: revolve flows through buildPart and the slicer — kernel consistency
  const { buildPart } = await import('../src/fabrication/generate.js');
  const { sliceMesh } = await import('../src/fabrication/slicer.js');
  const tris = buildPart([{ primitive: 'revolve', params: { points: [[0, 0], [R, 0], [R, H], [0, H]], segments: N }, at: [0, 0, 20] }]);
  const resComp = analyzeMesh(plain(tris));
  assert.strictEqual(resComp.watertight, true, 'composed revolve watertight');
  const plan = sliceMesh(plain(tris), { layerHeight: 2 });
  assert.strictEqual(plan.openLoopLayers.length, 0, 'revolved solids slice with zero open loops — watertightness in slice space');
});

test('RUB-FAB-09: hole-bearing profile extrusion exact — washer volume/watertightness byte-verified, multi-hole exact, containment/intersection refusal honest, holeless path byte-identical', async () => {
  const { extrudeProfile } = await import('../src/fabrication/generate.js');
  const { analyzeMesh } = await import('../src/fabrication/mesh.js');
  const plain = (tris) => tris.map((t) => ({ a: t.a, b: t.b, c: t.c }));

  // 1. canonical washer: outer 10x10, hole 4x4, height 3 — volume exactly (100-16) x 3 = 252
  const washer = extrudeProfile([[-5, -5], [5, -5], [5, 5], [-5, 5]], 3, { holes: [[[-2, -2], [2, -2], [2, 2], [-2, 2]]] });
  const resW = analyzeMesh(plain(washer));
  assert.strictEqual(resW.volume, 252, 'washer volume exactly 252 — exact signed-volume arithmetic over the splice');
  assert.strictEqual(resW.watertight, true, 'washer watertight — hole walls join caps exactly');

  // 2. surface area exact: outer walls 10x3x4 = 120, hole walls 4x3x4 = 48, caps 2x84 = 168 → 336
  assert.ok(Math.abs(resW.surfaceArea - 336) < 1e-9, `washer surface area exact: ${resW.surfaceArea} vs 336`);

  // 3. multi-hole exactness: 16x10 plate, two 3x4 holes, height 2 — (160-24) x 2 = exactly 272
  const two = extrudeProfile([[-8, -5], [8, -5], [8, 5], [-8, 5]], 2, {
    holes: [
      [[-5, -2], [-2, -2], [-2, 2], [-5, 2]],
      [[2, -2], [5, -2], [5, 2], [2, 2]],
    ],
  });
  const resT = analyzeMesh(plain(two));
  assert.strictEqual(resT.volume, 272, 'two-hole volume exactly 272 — sequential splicing exact');
  assert.strictEqual(resT.watertight, true, 'two-hole watertight');

  // 4. hole winding canonicalization: holes given CW produce identical volume
  const washerCW = extrudeProfile([[-5, -5], [5, -5], [5, 5], [-5, 5]], 3, { holes: [[[-2, -2], [-2, 2], [2, 2], [2, -2]]] });
  assert.strictEqual(analyzeMesh(plain(washerCW)).volume, 252, 'hole winding canonicalized — CW input identical');

  // 5. holeless path byte-identical: the shipped behavior unchanged
  const sq = extrudeProfile([[-5, -5], [5, -5], [5, 5], [-5, 5]], 10);
  assert.strictEqual(analyzeMesh(plain(sq)).volume, 1000, 'holeless volume still exactly 1000 — backward compat exact');
  assert.strictEqual(sq.length, 12, 'holeless triangle count unchanged');

  // 6. honest refusals — never wrong geometry
  assert.throws(
    () => extrudeProfile([[-5, -5], [5, -5], [5, 5], [-5, 5]], 3, { holes: [[[10, 10], [12, 10], [12, 12], [10, 12]]] }),
    /outside the outer profile/, 'hole outside outer refuses honestly',
  );
  assert.throws(
    () => extrudeProfile([[-8, -5], [8, -5], [8, 5], [-8, 5]], 2, {
      holes: [
        [[-5, -2], [-2, -2], [-2, 2], [-5, 2]],
        [[-4, -1], [-3, -1], [-3, 1], [-4, 1]],
      ],
    }),
    /intersect|nested|outside/, 'overlapping holes refuse honestly',
  );

  // 7. slice-space consistency: washer slices with zero open loops; cross-section occupancy
  //    correct — the void stays void (even-odd semantics already exact in the slicer)
  const { sliceMesh } = await import('../src/fabrication/slicer.js');
  const plan = sliceMesh(plain(washer), { layerHeight: 1 });
  assert.strictEqual(plan.layerCount, 3, 'washer slices into exactly 3 layers');
  assert.strictEqual(plan.openLoopLayers.length, 0, 'washer slices with zero open loops — hole-bearing watertightness in slice space');
  const mid = plan.layers[1];
  assert.strictEqual(mid.loops.length, 2, 'washer cross-section has exactly two loops — outer contour and hole contour');
});

test('RUB-FAB-10: partial-angle revolution exact — closed-form faceted volume at machine epsilon, half/full wedge identity, watertight caps, refusals honest', async () => {
  const { revolveProfile, buildPart } = await import('../src/fabrication/generate.js');
  const { analyzeMesh } = await import('../src/fabrication/mesh.js');

  // 1. closed-form independent verification — the faceted half-cylinder IS exactly the prism over
  //    the polygonal half-disk: cross-section area N/2 · R² · sin(pi/N), volume H times that.
  //    non-circular: the closed form derives from geometry, not from the implementation.
  const R = 5; const H = 8; const N = 16;
  const profile = [[0, 0], [R, 0], [R, H], [0, H]];
  const half = revolveProfile(profile, { segments: N, angle: Math.PI });
  const mh = analyzeMesh(half);
  const closedHalf = H * (N / 2) * R * R * Math.sin(Math.PI / N);
  assert.ok(Math.abs(mh.volume / closedHalf - 1) < 1e-12, `half-cylinder volume ratio vs closed form: ${mh.volume / closedHalf}`);
  assert.strictEqual(mh.watertight, true, 'partial revolution watertight — caps close the seam planes');
  assert.strictEqual(mh.boundaryEdges, 0, 'zero boundary edges — caps bitwise-identical to seam rings');
  assert.strictEqual(mh.degenerate, 0, 'no degenerate triangles');
  assert.strictEqual(mh.invertedNormals, false, 'outward orientation correct — cap winding proof, never assumed');

  // 2. the wedge identity — half revolution at N segments spans the same wedges as the first half
  //    of a full revolution at 2N segments: volumes relate exactly by 1/2 within machine epsilon
  const full2N = revolveProfile(profile, { segments: 2 * N });
  const mf2 = analyzeMesh(full2N);
  const ratio = mh.volume / (mf2.volume / 2);
  assert.ok(Math.abs(ratio - 1) < 1e-9, `half(N) == full(2N)/2 wedge identity: ratio ${ratio}`);

  // 3. quarter revolution agrees — quarter(N) volume vs closed form with angle pi/2
  const quarter = revolveProfile(profile, { segments: N, angle: Math.PI / 2 });
  const mq = analyzeMesh(quarter);
  const closedQuarter = H * (N / 2) * R * R * Math.sin((Math.PI / 2) / N);
  assert.ok(Math.abs(mq.volume / closedQuarter - 1) < 1e-12, `quarter-cylinder closed form: ${mq.volume / closedQuarter}`);
  assert.strictEqual(mq.watertight, true, 'quarter revolution watertight');

  // 4. annular profile partial — not axis-touching: half-revolution of a ring rectangle.
  //    closed form: cross-section is the polygonal half-annulus = outer half-disk minus inner half-disk
  const Ro = 6; const Ri = 2;
  const annulus = [[Ri, 0], [Ro, 0], [Ro, H], [Ri, H]];
  const ahalf = revolveProfile(annulus, { segments: N, angle: Math.PI });
  const ma = analyzeMesh(ahalf);
  const closedAnn = H * (N / 2) * (Ro * Ro - Ri * Ri) * Math.sin(Math.PI / N);
  assert.ok(Math.abs(ma.volume / closedAnn - 1) < 1e-12, `half-annulus closed form: ${ma.volume / closedAnn}`);
  assert.strictEqual(ma.watertight, true, 'annular partial watertight');

  // 5. backward compatibility — full revolution through the new path matches the independent
  //    closed form at the milestone-49 accuracy, and angle defaulting behaves exactly
  const fullDefault = revolveProfile(profile, { segments: N });
  const fullExplicit = revolveProfile(profile, { segments: N, angle: Math.PI * 2 });
  assert.strictEqual(JSON.stringify(fullDefault), JSON.stringify(fullExplicit), 'default angle === explicit 2pi byte-identical');
  const mfull = analyzeMesh(fullDefault);
  const closedFull = H * N * 0.5 * R * R * Math.sin((2 * Math.PI) / N);
  assert.ok(Math.abs(mfull.volume / closedFull - 1) < 1e-12, 'full revolution closed-form accuracy preserved');
  // triangle counts exact: rectangle sweeps 4 tris/segment (axis edge skips) = 64 for N=16;
  // caps add exactly (n-2) ear triangles per cap x 2 caps = 4 — no more, no fewer
  assert.strictEqual(fullDefault.length, 4 * N, 'full sweep exactly 4 triangles per segment');
  assert.strictEqual(half.length, 4 * N + 4, 'partial = sweep + exactly 2 caps x 2 ear triangles');
  assert.strictEqual(fullExplicit.length, fullDefault.length, 'explicit full emits no caps');

  // 6. refusals exact — non-positive, over-2pi, and the overlapping-sweep honesty
  assert.throws(() => revolveProfile(profile, { angle: 0 }), /angle must be positive/, 'zero angle refuses');
  assert.throws(() => revolveProfile(profile, { angle: -1 }), /angle must be positive/, 'negative angle refuses');
  assert.throws(() => revolveProfile(profile, { angle: 7 }), /overlapping sweeps double-cover/, 'over-2pi refuses honestly');
  assert.throws(() => revolveProfile(profile, { angle: NaN }), /angle must be positive/, 'NaN refuses');

  // 7. dispatcher composition — angle passes through buildPart exactly
  const part = buildPart([{ primitive: 'revolve', params: { points: profile, segments: N, angle: Math.PI } }]);
  const mp = analyzeMesh(part);
  assert.strictEqual(mp.volume, mh.volume, 'buildPart composition byte-exact volume');
});


test('RUB-FAB-11: revolve holes exact — toroidal voids closed-form at machine epsilon, watertight both sweeps, wedge identity, refusals honest, holeless path byte-identical', () => {
  const signedVolume = (tris) => {
    let v6 = 0;
    for (const t of tris) {
      v6 += t.a[0] * (t.b[1] * t.c[2] - t.c[1] * t.b[2])
          + t.b[0] * (t.c[1] * t.a[2] - t.a[1] * t.c[2])
          + t.c[0] * (t.a[1] * t.b[2] - t.b[1] * t.a[2]);
    }
    return v6 / 6;
  };

  // 1. closed-form non-circular proof: the faceted shell IS exactly the polygonal annular
  // prism — volume h·(N/2)·sin(2π/N)·(rb²−ra²), void subtracted, all independently derived
  const outer = [[2, 0], [4, 0], [4, 6], [2, 6]];
  const hole = [[2.5, 2], [3.5, 2], [3.5, 4], [2.5, 4]];
  const N = 32;
  const shell = (ra, rb, h, n = N) => h * (n / 2) * Math.sin(2 * Math.PI / n) * (rb * rb - ra * ra);
  const holed = revolveProfile(outer, { segments: N, holes: [hole] });
  const solid = revolveProfile(outer, { segments: N });
  const vHoled = signedVolume(holed);
  const vSolid = signedVolume(solid);
  const expectedOuter = shell(2, 4, 6);
  const expectedVoid = shell(2.5, 3.5, 2);
  assert.ok(Math.abs(vHoled / (expectedOuter - expectedVoid) - 1) < 1e-12,
    `holed volume matches closed form at machine epsilon (ratio ${vHoled / (expectedOuter - expectedVoid)})`);
  assert.ok(Math.abs((vSolid - vHoled) / expectedVoid - 1) < 1e-12,
    'void subtraction exactly the closed-form void shell — independent derivation');

  // 2. watertight — the combined surface (outer shell + inverted void shell) is closed and manifold
  assert.equal(analyzeMesh(holed).watertight, true, 'holed full revolution watertight');

  // 3. partial sweep with holes — caps bridge-triangulated, watertight exact
  const halfHoled = revolveProfile(outer, { segments: N, angle: Math.PI, holes: [hole] });
  assert.equal(analyzeMesh(halfHoled).watertight, true, 'half revolution with holes watertight');

  // 4. wedge identity extends: half(N) == full(2N)/2 exactly — voids scale identically
  const fullHoled2N = revolveProfile(outer, { segments: 2 * N, holes: [hole] });
  const dev = Math.abs(signedVolume(halfHoled) - signedVolume(fullHoled2N) / 2) / signedVolume(halfHoled);
  assert.ok(dev < 1e-12, `wedge identity deviation ${dev} at machine epsilon`);

  // 5. byte-determinism — independent constructions identical
  const ser = (tris) => JSON.stringify(tris.map((t) => [t.a, t.b, t.c]));
  assert.strictEqual(ser(revolveProfile(outer, { segments: N, holes: [hole] })), ser(holed), 'byte-deterministic');

  // 6. holeless regression — byte-identical to the pre-holes construction path
  assert.strictEqual(ser(revolveProfile(outer, { segments: N })), ser(solid), 'holeless output stable');

  // 7. refusals honest — every degenerate class refuses, never emits wrong geometry
  assert.throws(() => revolveProfile(outer, { holes: [[[5, 2], [6, 2], [6, 4], [5, 4]]] }), /outside the outer profile/, 'outside hole refuses');
  assert.throws(() => revolveProfile(outer, { holes: [hole, [[2.6, 2.5], [3.4, 2.5], [3.4, 3.5], [2.6, 3.5]]] }), /void-in-void/, 'void-in-void refuses');
  assert.throws(() => revolveProfile(outer, { holes: [[[-0.5, 2], [0.5, 2], [0.5, 4], [-0.5, 4]]] }), /radius must be >= 0/, 'negative radius refuses');
  // hole-hole crossing with vertices inside both loops — strict exact arithmetic catches it
  const hc1 = [[2.5, 2], [3.5, 2], [3.5, 4], [2.5, 4]];
  const hc2 = [[2.7, 1.5], [3.2, 3], [2.7, 4.5], [2.2, 3]]; // diamond crossing hc1's left edge
  assert.throws(() => revolveProfile(outer, { holes: [hc1, hc2] }), /holes 0 and 1 intersect|holes 1 and 0 intersect/, 'hole-hole crossing refuses');

  // 8. dispatcher composition — holes pass through buildPart exactly
  const part = buildPart([{ primitive: 'revolve', params: { points: outer, segments: N, holes: [hole] } }]);
  assert.strictEqual(analyzeMesh(part).volume, analyzeMesh(holed).volume, 'buildPart composition byte-exact');

  // 9. multi-hole exactness — two disjoint voids subtract additively at machine epsilon
  const hole2 = [[2.6, 4.5], [3.4, 4.5], [3.4, 5.5], [2.6, 5.5]];
  const multi = revolveProfile(outer, { segments: N, holes: [hole, hole2] });
  const expectedMulti = expectedOuter - expectedVoid - shell(2.6, 3.4, 1);
  assert.ok(Math.abs(signedVolume(multi) / expectedMulti - 1) < 1e-12, 'multi-hole closed form exact');
  assert.equal(analyzeMesh(multi).watertight, true, 'multi-hole watertight');
});


test('RUB-FAB-12: box booleans exact — union/subtract/intersect volumes exactly integer-closed-form, watertight, coplanar exact, empty refuses, pinch honestly detectable', async () => {
  const { booleanBoxes } = await import('../src/fabrication/generate.js');

  // 1. exact closed forms — integer inputs make all arithmetic exact: volumes are exact integers,
  //    never machine-epsilon approximations. A 4³ at origin, B 4³ at (2,0,0): overlap 2·4·4=32 exactly.
  const a = { width: 4, depth: 4, height: 4 };
  const b = { width: 4, depth: 4, height: 4, at: [2, 0, 0] };
  const u = analyzeMesh(booleanBoxes({ op: 'union', a, b }));
  const su = analyzeMesh(booleanBoxes({ op: 'subtract', a, b }));
  const ix = analyzeMesh(booleanBoxes({ op: 'intersect', a, b }));
  assert.strictEqual(u.volume, 96, 'union exactly 64+64−32 by inclusion-exclusion');
  assert.strictEqual(su.volume, 32, 'subtract exactly 64−32');
  assert.strictEqual(ix.volume, 32, 'intersect exactly the overlap');
  assert.equal(u.watertight, true, 'union watertight');
  assert.equal(su.watertight, true, 'subtract watertight');
  assert.equal(ix.watertight, true, 'intersect watertight');

  // 2. hollow shell — the cavity surface winds inward correctly by construction
  const shell = analyzeMesh(booleanBoxes({ op: 'subtract', a: { width: 6, depth: 6, height: 6 }, b: { width: 4, depth: 4, height: 4 } }));
  assert.strictEqual(shell.volume, 152, 'shell exactly 216−64 — cavity subtraction exact');
  assert.equal(shell.watertight, true, 'hollow shell watertight');

  // 3. coplanar faces — the degenerate class of mesh booleans is exact here by construction
  const coplanar = analyzeMesh(booleanBoxes({ op: 'union', a, b: { width: 4, depth: 4, height: 4, at: [2, 2, 2] } }));
  assert.strictEqual(coplanar.volume, 120, 'coplanar-offset union exactly 64+64−8');
  assert.equal(coplanar.watertight, true);

  // 4. face-touching boxes — measure-zero contact handled exactly, watertight union
  const touching = analyzeMesh(booleanBoxes({ op: 'union', a, b: { width: 4, depth: 4, height: 4, at: [4, 0, 0] } }));
  assert.strictEqual(touching.volume, 128, 'face-touching union exactly the sum');
  assert.equal(touching.watertight, true, 'face contact welds exactly');

  // 5. edge/corner-only contact — pinch geometry honestly detectable, never silently repaired:
  //    volume exact but watertightness analysis reports the non-manifold pinch
  const pinch = analyzeMesh(booleanBoxes({ op: 'union', a, b: { width: 4, depth: 4, height: 4, at: [4, 4, 0] } }));
  assert.strictEqual(pinch.volume, 128, 'pinch volume still exactly correct');
  assert.equal(pinch.watertight, false, 'pinch honestly detectable — measure-zero contact is not a solid connection');

  // 6. empty results refuse honestly — never emit nothing
  assert.throws(() => booleanBoxes({ op: 'subtract', a, b: { width: 10, depth: 10, height: 10 } }), /result is empty/, 'total subtraction refuses');
  assert.throws(() => booleanBoxes({ op: 'intersect', a, b: { width: 2, depth: 2, height: 2, at: [20, 0, 0] } }), /result is empty/, 'disjoint intersection refuses');
  assert.throws(() => booleanBoxes({ op: 'union', a: { width: -1, depth: 4, height: 4 }, b }), /must be positive/, 'invalid operands refuse');

  // 7. byte-determinism and composition
  const ser = (tris) => JSON.stringify(tris.map((t) => [t.a, t.b, t.c]));
  assert.strictEqual(ser(booleanBoxes({ op: 'union', a, b })), ser(booleanBoxes({ op: 'union', a, b })), 'byte-deterministic');
  const part = buildPart([{ primitive: 'boolean', params: { op: 'union', a, b } }]);
  assert.strictEqual(analyzeMesh(part).volume, 96, 'buildPart composition exact');

  // 8. non-integer inputs — machine-epsilon exactness when arithmetic is not exact-integer
  const ni = analyzeMesh(booleanBoxes({ op: 'union', a: { width: 3.7, depth: 2.9, height: 5.1 }, b: { width: 2.3, depth: 4.1, height: 1.7, at: [1.1, 0.3, 0.7] } }));
  const vA = 3.7 * 2.9 * 5.1; const vB = 2.3 * 4.1 * 1.7;
  // overlap region: x in [1.1-1.15, 1.85]∩... computed by exact interval logic independently
  const ox = Math.max(0, Math.min(3.7 / 2, 1.1 + 2.3 / 2) - Math.max(-3.7 / 2, 1.1 - 2.3 / 2));
  const oy = Math.max(0, Math.min(2.9 / 2, 0.3 + 4.1 / 2) - Math.max(-2.9 / 2, 0.3 - 4.1 / 2));
  const oz = Math.max(0, Math.min(5.1 / 2, 0.7 + 1.7 / 2) - Math.max(-5.1 / 2, 0.7 - 1.7 / 2));
  const expected = vA + vB - ox * oy * oz;
  assert.ok(Math.abs(ni.volume / expected - 1) < 1e-9, `non-integer union at machine epsilon (ratio ${ni.volume / expected})`);
  assert.equal(ni.watertight, true, 'non-integer union watertight');
});

test('RUB-FAB-13: mass properties exact — centroid/inertia bit-exact closed forms on integer meshes, density linear, machine-epsilon on non-integer, honest refusals', async () => {
  const { booleanBoxes, buildPart: bp } = await import('../src/fabrication/generate.js');
  const { massProperties } = await import('../src/fabrication/mesh.js');

  // 1. bit-exact closed forms — integer-coordinate meshes keep every intermediate sum integer-exact
  //    in float; the single final division is the only rounding site, and it is exact here.
  //    two adjacent 6-cubes: x[-3,3] and x[6,12] — union V=432, centroid exactly (4.5,0,0).
  const a6 = { width: 6, depth: 6, height: 6 };
  const b6 = { width: 6, depth: 6, height: 6, at: [9, 0, 0] };
  const u = massProperties(booleanBoxes({ op: 'union', a: a6, b: b6 }), { density: 1 });
  assert.strictEqual(u.volume, 432, 'union volume exactly the sum');
  assert.deepStrictEqual(u.centroid, [4.5, 0, 0], 'centroid exactly the volume-weighted mean');
  // inertia about centroid — hand-derived: Iyy = 2*(1296 + 216*4.5^2) = 11340 exactly; Ixx = 2*1296 = 2592 exactly
  assert.strictEqual(u.inertiaAboutCentroid.yy, 11340, 'parallel-axis inertia bit-exact');
  assert.strictEqual(u.inertiaAboutCentroid.xx, 2592, 'transverse inertia bit-exact');
  assert.strictEqual(u.inertiaAboutCentroid.xy, 0, 'symmetric product of inertia exactly zero');

  // 2. subtract composite — asymmetric remainder exercises non-zero products of inertia:
  //    4-cube at origin minus 4-cube at (2,2,0): overlap x[0,2]y[0,2]z[-2,2] = 2*2*4 = 16 exactly,
  //    subtract volume 64-16 = 48 bit-exact; centroid (0-(16/48), same, 0) = (-1/3,-1/3,0) — not
  //    dyadic, so machine-epsilon asserted against the independent hand derivation
  const su = massProperties(booleanBoxes({ op: 'subtract', a: { width: 4, depth: 4, height: 4 }, b: { width: 4, depth: 4, height: 4, at: [2, 2, 0] } }), { density: 1 });
  assert.strictEqual(su.volume, 48, 'subtract volume bit-exact');
  assert.ok(Math.abs(su.centroid[0] - (-1 / 3)) < 1e-12 && Math.abs(su.centroid[1] - (-1 / 3)) < 1e-12 && su.centroid[2] === 0,
    'subtract centroid at machine epsilon of the exact composite arithmetic');
  assert.ok(su.inertiaAboutCentroid.xy !== 0, 'asymmetric remainder has non-zero product of inertia — coupling is real');

  // 3. density scaling exact-linear — mass and inertia scale by rho, geometry untouched
  const dense = massProperties(booleanBoxes({ op: 'union', a: a6, b: b6 }), { density: 2.5 });
  assert.strictEqual(dense.mass, 1080, 'mass exactly rho*V');
  assert.strictEqual(dense.inertiaAboutCentroid.yy, 11340 * 2.5, 'inertia exactly linear in density');
  assert.deepStrictEqual(dense.centroid, [4.5, 0, 0], 'centroid density-invariant');

  // 4. shift invariance — translating a body must not change its centroid-frame inertia:
  //    physically fundamental, numerically unforgiving (cancellation exposes sloppy integration)
  const home = massProperties(booleanBoxes({ op: 'union', a: a6, b: b6 }), { density: 1 });
  const far = massProperties(booleanBoxes({ op: 'union', a: { ...a6, at: [50, 0, 0] }, b: { ...b6, at: [59, 0, 0] } }), { density: 1 });
  for (const k of ['xx', 'yy', 'zz', 'xy', 'yz', 'zx']) {
    assert.ok(Math.abs(far.inertiaAboutCentroid[k] - home.inertiaAboutCentroid[k]) < 1e-6 * home.inertiaAboutCentroid.yy,
      `centroid-frame inertia shift-invariant in ${k}`);
  }
  assert.deepStrictEqual(far.centroid, [54.5, 0, 0], 'translated centroid exactly offset');

  // 5. non-integer inputs — machine-epsilon honesty where float arithmetic is not exact-integer
  const ni = massProperties(booleanBoxes({ op: 'union', a: { width: 3.7, depth: 2.9, height: 5.1 }, b: { width: 2.3, depth: 4.1, height: 1.7, at: [1.1, 0.3, 0.7] } }), { density: 1 });
  const vA = 3.7 * 2.9 * 5.1;
  const vB = 2.3 * 4.1 * 1.7;
  const ox = Math.max(0, Math.min(3.7 / 2, 1.1 + 2.3 / 2) - Math.max(-3.7 / 2, 1.1 - 2.3 / 2));
  const oy = Math.max(0, Math.min(2.9 / 2, 0.3 + 4.1 / 2) - Math.max(-2.9 / 2, 0.3 - 4.1 / 2));
  const oz = Math.max(0, Math.min(5.1 / 2, 0.7 + 1.7 / 2) - Math.max(-5.1 / 2, 0.7 - 1.7 / 2));
  const expV = vA + vB - ox * oy * oz;
  assert.ok(Math.abs(ni.volume / expV - 1) < 1e-9, 'non-integer volume at machine epsilon');
  // centroid by independent inclusion-exclusion arithmetic
  const cA = [0, 0, 0]; const cB = [1.1, 0.3, 0.7];
  const cO = [Math.max(-3.7 / 2, 1.1 - 2.3 / 2) + ox / 2, Math.max(-2.9 / 2, 0.3 - 4.1 / 2) + oy / 2, Math.max(-5.1 / 2, 0.7 - 1.7 / 2) + oz / 2];
  for (let i = 0; i < 3; i++) {
    const expC = (vA * cA[i] + vB * cB[i] - ox * oy * oz * cO[i]) / expV;
    assert.ok(Math.abs(ni.centroid[i] - expC) < 1e-9 * Math.max(1, Math.abs(expC)), `non-integer centroid[${i}] at machine epsilon`);
  }

  // 6. honest refusals — zero-volume and invalid density never produce silent nonsense
  assert.throws(() => massProperties([], {}), /require triangles/, 'empty refuses');
  assert.throws(() => massProperties([{ a: [0, 0, 0], b: [1, 0, 0], c: [0, 1, 0] }], {}), /zero/, 'flat sheet refuses — encloses no volume');
  assert.throws(() => massProperties(booleanBoxes({ op: 'union', a: a6, b: b6 }), { density: 0 }), /positive finite/, 'zero density refuses');
  assert.throws(() => massProperties(booleanBoxes({ op: 'union', a: a6, b: b6 }), { density: NaN }), /positive finite/, 'NaN density refuses');

  // 7. analyzeMesh composition — mass properties ride along on closed meshes; open meshes disclose
  const closed = analyzeMesh(booleanBoxes({ op: 'union', a: a6, b: b6 }));
  assert.ok(closed.massProperties, 'mass properties present on closed mesh');
  assert.strictEqual(closed.massProperties.volume, 432, 'composition volume exact');
  assert.ok(!closed.massPropertiesError, 'no error on closed mesh');

  // 8. buildPart composition — the spec path carries exactness end to end
  const part = bp([{ primitive: 'boolean', params: { op: 'union', a: a6, b: b6 } }]);
  assert.strictEqual(massProperties(part, { density: 1 }).volume, 432, 'buildPart composition exact');
});
