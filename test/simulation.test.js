import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('RUB-SIM-01: rigid-body dynamics — free fall exact, rotation conservation structural, precession matches analytic truth, byte-deterministic, honest refusals', async () => {
  const { createBody, stepBody, angularMomentum, kineticEnergy, omegaFromMomentum, serializeBody, quatConj, quatRotate } = await import('../src/simulation/dynamics.js');
  const { SimulationEngine } = await import('../src/simulation/engine.js');
  const { booleanBoxes } = await import('../src/fabrication/generate.js');

  // 1. free fall — velocity Verlet is EXACT for uniform acceleration: position and velocity match
  //    the analytic solution at machine epsilon (only float accumulation over steps, disclosed)
  {
    let b = createBody({ mass: 2, inertiaBody: { xx: 1, yy: 1, zz: 1 }, position: [10, -5, 100], velocity: [3, -2, 7] });
    const g = [0, 0, -9.81];
    const dt = 0.01;
    const steps = 500;
    for (let i = 0; i < steps; i++) b = stepBody(b, dt, g);
    const t = steps * dt;
    const exX = 10 + 3 * t;
    const exY = -5 - 2 * t;
    const exZ = 100 + 7 * t - 0.5 * 9.81 * t * t;
    assert.ok(Math.abs(b.position[0] - exX) < 1e-9, `x at machine epsilon of parabola (err ${Math.abs(b.position[0] - exX)})`);
    assert.ok(Math.abs(b.position[1] - exY) < 1e-9, 'y at machine epsilon');
    assert.ok(Math.abs(b.position[2] - exZ) < 1e-9, `z at machine epsilon of parabola (err ${Math.abs(b.position[2] - exZ)})`);
    assert.ok(Math.abs(b.velocity[2] - (7 - 9.81 * t)) < 1e-9, 'velocity exact linear');
  }

  // 2. symmetric spinner — omega bit-exact constant (zero derivatives exactly)
  {
    let s = createBody({ mass: 1, inertiaBody: { xx: 2, yy: 2, zz: 2 }, angularVelocity: [0, 0, 5] });
    for (let i = 0; i < 200; i++) s = stepBody(s, 0.01, [0, 0, 0]);
    assert.strictEqual(s.angularVelocity[2], 5, 'symmetric spin bit-exact constant');
  }

  // 3. principal-axis spin — exact fixed point even for asymmetric inertia
  {
    let p = createBody({ mass: 1, inertiaBody: { xx: 1, yy: 2, zz: 3 }, angularVelocity: [4, 0, 0] });
    for (let i = 0; i < 500; i++) p = stepBody(p, 0.005, [0, 0, 0]);
    assert.strictEqual(p.angularVelocity[0], 4, 'principal spin exactly constant');
    assert.strictEqual(p.angularVelocity[1], 0, 'no precession leakage');
    assert.strictEqual(p.angularVelocity[2], 0, 'no precession leakage');
  }

  // 4. symmetric-top free precession — the strong analytic truth: body-frame omega precesses at
  //    exactly Omega = wz (Izz - Ixx) / Ixx. Measured period matches the analytic period within
  //    zero-crossing time resolution (dt quantization disclosed, never hidden)
  {
    let b = createBody({ mass: 1, inertiaBody: { xx: 2, yy: 2, zz: 3 }, angularVelocity: [0.5, 0, 4] });
    const dt = 0.005;
    const series = [];
    for (let i = 0; i < 4000; i++) {
      b = stepBody(b, dt, [0, 0, 0]);
      const wb = quatRotate(quatConj(b.orientation), b.angularVelocity);
      series.push(wb[0]);
    }
    const crossings = [];
    for (let i = 1; i < series.length; i++) {
      if (series[i - 1] < 0 && series[i] >= 0) crossings.push(i * dt);
    }
    assert.ok(crossings.length >= 4, 'enough precession cycles measured');
    const periods = crossings.slice(1).map((t, i) => t - crossings[i]);
    const avg = periods.reduce((x, y) => x + y, 0) / periods.length;
    const analytic = 2 * Math.PI / (4 * (3 - 2) / 2);
    assert.ok(Math.abs(avg - analytic) / analytic < 1e-3, `precession period ${avg} vs analytic ${analytic} — agreement within crossing resolution`);
  }

  // 5. conservation structure — angular momentum drift structurally zero (never integrated),
  //    energy drift honestly bounded: the disclosed integration error measure for the tumble
  {
    let a = createBody({ mass: 1, inertiaBody: { xx: 1, yy: 2, zz: 3 }, angularVelocity: [4, 0.1, 0.1] });
    const Lfixed0 = [...a.angularMomentumWorld];
    const L0 = Math.hypot(...angularMomentum(a));
    const E0 = kineticEnergy(a);
    for (let i = 0; i < 1000; i++) a = stepBody(a, 0.01, [0, 0, 0]);
    const L1 = Math.hypot(...angularMomentum(a));
    const E1 = kineticEnergy(a);
    // the structural guarantee: the fixed momentum vector is never recomputed — bit-identical forever
    assert.ok(a.angularMomentumWorld.every((v, i) => v === Lfixed0[i]), 'fixed momentum vector bit-identical after 1000 steps — conservation structural, never integrated');
    // the measured roundtrip (omega -> body-frame L -> magnitude) is empirically bit-exact for these
    // inputs — asserted as evidence, honestly a float computation not a structural guarantee
    assert.strictEqual(L1, L0, 'measured angular momentum magnitude bit-exact for these inputs');
    assert.ok(Math.abs(E1 - E0) / E0 < 1e-5, `tumble energy drift ${Math.abs(E1 - E0) / E0} honestly bounded — midpoint integration error disclosed, not claimed exact`);
  }

  // 6. full tensor — products of inertia first-class: inverse roundtrip machine-exact
  {
    const ib = { xx: 2, yy: 3, zz: 4, xy: 0.3, yz: 0.2, zx: 0.1 };
    const b0 = createBody({ mass: 1, inertiaBody: ib, angularVelocity: [1, 2, 3], orientation: [0.1, 0.2, 0.3, 0.9] });
    const rt = omegaFromMomentum(b0);
    const err = Math.max(...rt.map((v, i) => Math.abs(v - b0.angularVelocity[i])));
    assert.ok(err < 1e-12, `inverse-tensor roundtrip machine-exact with products (err ${err})`);
  }

  // 7. byte-determinism — independent engines produce byte-identical trajectory exports
  {
    const mk = (home) => {
      const eng = new SimulationEngine({ home });
      const tris = booleanBoxes({ op: 'union', a: { width: 6, depth: 6, height: 6 }, b: { width: 6, depth: 6, height: 6, at: [9, 0, 0] } });
      const w = eng.createWorld({});
      eng.addBody({ worldId: w.id, meshTriangles: tris, density: 2.5, position: [0, 0, 100], velocity: [5, 0, 0], angularVelocity: [0, 0, 3] });
      return { eng, w };
    };
    const homeA = fs.mkdtempSync(path.join(os.tmpdir(), 'simtest-a-'));
    const homeB = fs.mkdtempSync(path.join(os.tmpdir(), 'simtest-b-'));
    try {
      const A = mk(homeA);
      const B = mk(homeB);
      const eA = A.eng.exportTrajectory({ worldId: A.w.id, dt: 0.01, steps: 300 });
      const eB = B.eng.exportTrajectory({ worldId: B.w.id, dt: 0.01, steps: 300 });
      assert.strictEqual(eA.sha256, eB.sha256, 'byte-identical trajectories across independent engines');
      // mesh coupling exactness — mass/inertia derived exactly from the boolean composite (m68 values)
      const st = A.eng.state({ worldId: A.w.id });
      assert.strictEqual(st.bodies[0].mass, 1080, 'mesh-derived mass exactly density-scaled volume');
      // export file real on disk with correct bytes
      assert.ok(fs.existsSync(eA.filePath), 'trajectory file written');
      const disk = fs.readFileSync(eA.filePath);
      const { createHash } = await import('node:crypto');
      assert.strictEqual(createHash('sha256').update(disk).digest('hex'), eA.sha256, 'file bytes hash to the reported sha256 exactly');
    } finally {
      for (const dir of [homeA, homeB]) {
        for (let i = 0; i < 3; i++) {
          try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { /* retry hygiene */ }
        }
      }
    }
  }

  // 8. honest refusals — bad inputs never silently simulate nonsense
  {
    assert.throws(() => createBody({ mass: 0, inertiaBody: { xx: 1, yy: 1, zz: 1 } }), /positive finite/, 'zero mass refuses');
    assert.throws(() => createBody({ mass: 1, inertiaBody: { xx: 0, yy: 0, zz: 0 } }), /singular/, 'singular inertia refuses — not a rigid body');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simtest-r-'));
    try {
      const eng = new SimulationEngine({ home });
      const w = eng.createWorld({});
      assert.throws(() => eng.step({ worldId: w.id, dt: 0 }), /fixed-step/, 'zero dt refuses');
      assert.throws(() => eng.step({ worldId: w.id, dt: 0.01, steps: 0 }), /steps must be/, 'zero steps refuses');
      assert.throws(() => eng.step({ worldId: 'nonexistent', dt: 0.01 }), /world not found/, 'missing world refuses honestly');
      assert.throws(() => eng.createWorld({ gravity: [0, 0] }), /uniform only/, 'malformed gravity refuses');
      assert.throws(() => eng.addBody({ worldId: w.id }), /mass \+ inertiaBody/, 'bodyless input refuses');
      assert.throws(() => eng.addBody({ worldId: w.id, meshFilePath: '/nonexistent/part.stl' }), /not found/, 'missing mesh file refuses');
    } finally {
      for (let i = 0; i < 3; i++) {
        try { fs.rmSync(home, { recursive: true, force: true }); break; } catch { /* retry hygiene */ }
      }
    }
  }
});

test('RUB-SIM-02: render-state exactness — meshes retained centroid-centered bit-exact, honest stride downsampling, non-mesh bodies disclosed', async () => {
  const { SimulationEngine } = await import('../src/simulation/engine.js');
  const { booleanBoxes } = await import('../src/fabrication/generate.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simtest-rs-'));
  try {
    const eng = new SimulationEngine({ home });

    // 1. centroid-centering bit-exact — box center (10,4,-2) size 6: centroid is exactly (10,4,-2)
    //    by m68 closed-form integration on integer meshes, so centered vertices are exact subtractions
    {
      const tris = booleanBoxes({ op: 'union', a: { width: 6, depth: 6, height: 6, at: [7, 1, -5] }, b: { width: 6, depth: 6, height: 6, at: [13, 7, 1] } });
      // union envelope: x 4..16, y -2..10, z -8..4 — centroid exactly (10,4,-2) by symmetry
      const w = eng.createWorld({});
      eng.addBody({ worldId: w.id, meshTriangles: tris, position: [0, 0, 0], velocity: [0, 0, 0], angularVelocity: [0, 0, 1] });
      const rs = eng.renderState({ worldId: w.id });
      assert.equal(rs.bodies.length, 1);
      const mesh = rs.bodies[0].mesh;
      assert.ok(mesh, 'mesh-derived body is renderable');
      assert.equal(rs.bodies[0].renderable, true);
      assert.equal(mesh.triangles.length, mesh.totalTriangles, 'under cap: no downsampling');
      assert.equal(mesh.downsampled, false, 'honest flag clear');
      assert.equal(mesh.stride, 1);
      let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
      for (const t of mesh.triangles) {
        for (let v = 0; v < 3; v++) {
          for (let k = 0; k < 3; k++) {
            const x = t[v * 3 + k];
            if (x < mn[k]) mn[k] = x;
            if (x > mx[k]) mx[k] = x;
          }
        }
      }
      assert.deepStrictEqual(mn, [-6, -6, -6], 'centered envelope min bit-exact — symmetric about the centroid');
      assert.deepStrictEqual(mx, [6, 6, 6], 'centered envelope max bit-exact');
      // every centered vertex is exactly source-minus-centroid (integer arithmetic in doubles is exact)
      const c = [10, 4, -2];
      const first = mesh.triangles[0];
      const src = tris[0];
      const flat = [...src.a, ...src.b, ...src.c];
      for (let k = 0; k < 9; k++) {
        assert.strictEqual(first[k], flat[k] - c[k % 3], `vertex ${k} exactly source-minus-centroid`);
      }
    }

    // 2. renderState carries the exact pose — position/orientation are the simulation state's own values
    {
      const w = eng.createWorld({ gravity: [0, 0, 0] });
      const tris = booleanBoxes({ op: 'union', a: { width: 2, depth: 2, height: 2 }, b: { width: 2, depth: 2, height: 2, at: [3, 0, 0] } });
      eng.addBody({ worldId: w.id, meshTriangles: tris, position: [1, 2, 3], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] });
      const rs = eng.renderState({ worldId: w.id });
      assert.deepStrictEqual(rs.bodies[0].position, [1, 2, 3], 'posed position exact');
      assert.deepStrictEqual(rs.bodies[0].orientation, [0, 0, 0, 1], 'identity orientation exact');
      assert.equal(rs.time, 0);
      assert.equal(rs.steps, 0);
    }

    // 3. honest stride downsampling — over-cap meshes keep exact stride samples, disclose the stride
    {
      const base = booleanBoxes({ op: 'union', a: { width: 2, depth: 2, height: 2 }, b: { width: 2, depth: 2, height: 2, at: [3, 0, 0] } });
      // 24 triangles per union; tile 176 translated copies = 4224 > 4000 cap
      const tris = [];
      for (let i = 0; i < 176; i++) {
        for (const t of base) {
          const shift = (v) => [v[0] + i * 100, v[1], v[2]];
          tris.push({ a: shift(t.a), b: shift(t.b), c: shift(t.c) });
        }
      }
      assert.equal(tris.length, 4224);
      const w = eng.createWorld({ gravity: [0, 0, 0] });
      eng.addBody({ worldId: w.id, meshTriangles: tris, position: [0, 0, 0], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] });
      const mesh = eng.renderState({ worldId: w.id }).bodies[0].mesh;
      assert.equal(mesh.totalTriangles, 4224, 'true total disclosed');
      assert.equal(mesh.stride, 2, 'stride exactly ceil(4224/4000)');
      assert.equal(mesh.downsampled, true, 'downsampling honestly flagged — never silent smoothing');
      assert.equal(mesh.triangles.length, 2112, 'exactly the stride samples kept');
    }

    // 4. non-mesh bodies honestly non-renderable — no fake geometry invented
    {
      const w = eng.createWorld({ gravity: [0, 0, 0] });
      eng.addBody({ worldId: w.id, mass: 2, inertiaBody: { xx: 1, yy: 1, zz: 1 }, position: [0, 0, 0], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] });
      const b = eng.renderState({ worldId: w.id }).bodies[0];
      assert.equal(b.mesh, null, 'no invented geometry');
      assert.equal(b.renderable, false, 'honestly non-renderable');
    }
  } finally {
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); break; } catch { /* retry hygiene */ }
    }
  }
});
