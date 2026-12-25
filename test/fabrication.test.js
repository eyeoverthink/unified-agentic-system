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
import { buildPart, writeBinaryStl } from '../src/fabrication/generate.js';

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
    assert.match(caps.boundary, /NOT a slicer/);
    assert.match(caps.boundary, /NOT a CAD kernel/);
    assert.match(caps.boundary, /NOT a circuit designer/);

    // ledger evidence
    const kinds = new Set(store.all("SELECT kind FROM ledger WHERE kind LIKE 'fabrication.%'").map((r) => r.kind));
    assert.ok(kinds.has('fabrication.analyze'), 'analysis in ledger');
  } finally {
    cleanup();
  }
});
