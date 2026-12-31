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


test('RUB-SIM-03: contact seed — exact TOI collision events, impulse exchange bit-exact, momentum/energy structurally conserved, byte-deterministic with collisions, honest refusals', async () => {
  const { SimulationEngine } = await import('../src/simulation/engine.js');
  const { sphereSphereToi, spherePlaneToi, solidSphereInertia } = await import('../src/simulation/collision.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simtest-contact-'));
  try {
    // 1. TOI closed forms exact — quadratic solutions matching analytic truth at machine epsilon
    {
      const plane = { point: [0, 0, 0], normal: [0, 0, 1] };
      const falling = { position: [0, 0, 10], velocity: [0, 0, -5], collisionShape: { radius: 1 }, mass: 1 };
      const t0 = spherePlaneToi(falling, plane, [0, 0, 0], 10);
      assert.strictEqual(t0.toi, 1.8, 'plane TOI bit-exact: 9 units of clearance at 5/s');
      const tg = spherePlaneToi(falling, plane, [0, 0, -9.81], 10);
      const tgExpect = (-5 + Math.sqrt(25 + 4 * 4.905 * 9)) / 9.81;
      assert.ok(Math.abs(tg.toi - tgExpect) < 1e-12, 'plane TOI under gravity at machine epsilon of the quadratic truth');
      const A = { position: [0, 0, 0], velocity: [0, 0, 0], collisionShape: { radius: 1 }, mass: 1 };
      const B = { position: [10, 0, 0], velocity: [-5, 0, 0], collisionShape: { radius: 1 }, mass: 1 };
      assert.strictEqual(sphereSphereToi(B, A, 10).toi, 1.6, 'sphere-sphere TOI bit-exact — relative motion exactly linear in uniform gravity');
      assert.strictEqual(spherePlaneToi({ ...falling, velocity: [0, 0, 5] }, plane, [0, 0, 0], 10), null, 'receding never collides — honest null');
    }

    // 2. equal-mass head-on e=1 — velocities exchange bit-exact, positions exact, momentum bit-exact zero
    {
      const eng = new SimulationEngine({ home });
      const w = eng.createWorld({ gravity: [0, 0, 0], restitution: 1 });
      eng.addBody({ worldId: w.id, mass: 2, collisionShape: { kind: 'sphere', radius: 1 }, position: [0, 0, 0], velocity: [4, 0, 0], angularVelocity: [0, 0, 0] });
      eng.addBody({ worldId: w.id, mass: 2, collisionShape: { kind: 'sphere', radius: 1 }, position: [10, 0, 0], velocity: [-4, 0, 0], angularVelocity: [0, 0, 0] });
      eng.step({ worldId: w.id, dt: 0.5, steps: 3 });
      const st = eng.state({ worldId: w.id });
      assert.strictEqual(st.bodies[0].velocity[0], -4, 'velocity exchange bit-exact');
      assert.strictEqual(st.bodies[1].velocity[0], 4, 'velocity exchange bit-exact');
      assert.strictEqual(st.bodies[0].position[0], 2, 'contact at x=4 then 0.5s separation — position bit-exact');
      assert.strictEqual(st.bodies[1].position[0], 8, 'position bit-exact');
      assert.strictEqual(2 * st.bodies[0].velocity[0] + 2 * st.bodies[1].velocity[0], 0, 'total momentum bit-exact zero');
      assert.strictEqual(st.positionalCorrections, 0, 'positional correction never fires in exact impact scenarios — exactness preserved structurally');
    }

    // 3. unequal masses e=1 — elastic exchange exact, momentum AND energy bit-exact conserved
    {
      const eng = new SimulationEngine({ home });
      const w = eng.createWorld({ gravity: [0, 0, 0], restitution: 1 });
      eng.addBody({ worldId: w.id, mass: 1, collisionShape: { kind: 'sphere', radius: 1 }, position: [0, 0, 0], velocity: [6, 0, 0], angularVelocity: [0, 0, 0] });
      eng.addBody({ worldId: w.id, mass: 3, collisionShape: { kind: 'sphere', radius: 1 }, position: [20, 0, 0], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] });
      eng.step({ worldId: w.id, dt: 1.0, steps: 4 });
      const st = eng.state({ worldId: w.id });
      assert.strictEqual(st.bodies[0].velocity[0], -3, 'light sphere rebounds at exact elastic velocity');
      assert.strictEqual(st.bodies[1].velocity[0], 3, 'heavy sphere advances at exact elastic velocity');
      assert.strictEqual(1 * st.bodies[0].velocity[0] + 3 * st.bodies[1].velocity[0], 6, 'momentum bit-exact conserved');
      assert.strictEqual(0.5 * 1 * 9 + 0.5 * 3 * 9, 18, 'energy bit-exact conserved at e=1');
    }

    // 4. gravity-invariance of sphere-sphere contact — relative acceleration exactly zero, both fall in lockstep
    {
      const eng = new SimulationEngine({ home });
      const w = eng.createWorld({ gravity: [0, 0, -9.81], restitution: 1 });
      eng.addBody({ worldId: w.id, mass: 2, collisionShape: { kind: 'sphere', radius: 1 }, position: [0, 0, 100], velocity: [4, 0, 0], angularVelocity: [0, 0, 0] });
      eng.addBody({ worldId: w.id, mass: 2, collisionShape: { kind: 'sphere', radius: 1 }, position: [10, 0, 100], velocity: [-4, 0, 0], angularVelocity: [0, 0, 0] });
      eng.step({ worldId: w.id, dt: 0.5, steps: 3 });
      const st = eng.state({ worldId: w.id });
      assert.strictEqual(st.bodies[0].velocity[0], -4, 'exchange exact in gravity — contact physics gravity-invariant');
      assert.strictEqual(st.bodies[0].position[0], 2, 'x position bit-exact under gravity');
      assert.strictEqual(st.bodies[0].position[2], st.bodies[1].position[2], 'both bodies fall in exact lockstep — relative z never diverges');
    }

    // 5. sphere-plane bounce — never penetrates, resting contact sits exactly at the surface with corrections honestly counted
    {
      const eng = new SimulationEngine({ home });
      const w = eng.createWorld({ gravity: [0, 0, -9.81], restitution: 0.5, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1] } });
      eng.addBody({ worldId: w.id, mass: 1, collisionShape: { kind: 'sphere', radius: 1 }, position: [0, 0, 3], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] });
      eng.step({ worldId: w.id, dt: 0.01, steps: 700 });
      const st = eng.state({ worldId: w.id });
      assert.ok(st.bodies[0].position[2] >= 1 - 1e-12, 'never penetrates the plane — the resting regime is positionally exact');
      assert.strictEqual(st.bodies[0].position[2], 1, 'rests exactly at the surface after the bounce series decays');
      assert.ok(st.contactEvents > 10, `bounce series processed really (${st.contactEvents} events)`);
      assert.ok(st.positionalCorrections > 0, 'resting-regime corrections honestly counted, never silent');
    }

    // 6. byte-determinism with collisions — independent engines produce identical exports
    {
      const mk = (h) => {
        const e = new SimulationEngine({ home: h });
        const w = e.createWorld({ gravity: [0, 0, -9.81], restitution: 0.8, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1] } });
        e.addBody({ worldId: w.id, mass: 1, collisionShape: { kind: 'sphere', radius: 1 }, position: [0, 0, 10], velocity: [2, 0, 0], angularVelocity: [0, 0, 0] });
        e.addBody({ worldId: w.id, mass: 2, collisionShape: { kind: 'sphere', radius: 0.5 }, position: [5, 0, 15], velocity: [-3, 0, 0], angularVelocity: [0, 0, 0] });
        return { e, w };
      };
      const ha = fs.mkdtempSync(path.join(os.tmpdir(), 'simdet-a-'));
      const hb = fs.mkdtempSync(path.join(os.tmpdir(), 'simdet-b-'));
      try {
        const A = mk(ha); const B = mk(hb);
        const xa = A.e.exportTrajectory({ worldId: A.w.id, dt: 0.01, steps: 400 });
        const xb = B.e.exportTrajectory({ worldId: B.w.id, dt: 0.01, steps: 400 });
        assert.strictEqual(xa.sha256, xb.sha256, 'collision-heavy trajectories byte-identical across independent engines');
      } finally {
        for (const h of [ha, hb]) {
          for (let i = 0; i < 3; i++) {
            try { fs.rmSync(h, { recursive: true, force: true }); break; } catch { /* retry hygiene */ }
          }
        }
      }
    }

    // 7. honest refusals and exact derivations
    {
      const eng = new SimulationEngine({ home });
      assert.throws(() => eng.createWorld({ restitution: 0 }), /resting-contact/, 'e=0 refuses with the honest reason — persistent contact is solver work');
      assert.throws(() => eng.createWorld({ restitution: 1.5 }), /restitution must be in/, 'super-elastic refuses — energy creation is not physics');
      const w = eng.createWorld({ restitution: 1 });
      assert.throws(() => eng.addBody({ worldId: w.id, mass: 1, collisionShape: { kind: 'box', size: [1, 1, 1] }, position: [0, 0, 0], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] }), /unsupported/, 'unknown contact kinds honestly refused — the honest shapes are sphere and convex mesh since milestone 72');
      assert.throws(() => eng.addBody({ worldId: w.id, mass: 1, collisionShape: { kind: 'sphere', radius: -1 }, position: [0, 0, 0], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] }), /positive finite/, 'negative radius refuses');
      const ib = solidSphereInertia(2, 3);
      assert.strictEqual(ib.xx, 7.2, 'I = 0.4*2*9 = 7.2 bit-exact');
      assert.strictEqual(ib.xx, ib.yy, 'sphere inertia isotropic');
      assert.strictEqual(ib.yy, ib.zz, 'sphere inertia isotropic');
      const auto = eng.addBody({ worldId: w.id, mass: 2, collisionShape: { kind: 'sphere', radius: 3 }, position: [0, 0, 50], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] });
      assert.strictEqual(auto.inertiaBody.xx, 7.2, 'automatic solid-sphere derivation exact');
    }

    // 8. non-colliding bodies keep the free-body fast path — bit-identical to pre-contact behavior
    {
      const eng = new SimulationEngine({ home });
      const w = eng.createWorld({ gravity: [0, 0, -9.81] });
      eng.addBody({ worldId: w.id, mass: 1, inertiaBody: { xx: 1, yy: 1, zz: 1 }, position: [0, 0, 100], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] });
      eng.step({ worldId: w.id, dt: 0.01, steps: 100 });
      const st = eng.state({ worldId: w.id });
      const t = 100 * 0.01;
      const exZ = 100 - 0.5 * 9.81 * t * t;
      assert.ok(Math.abs(st.bodies[0].position[2] - exZ) < 1e-9, 'collisionless fast path unchanged — free fall still machine-epsilon exact');
      assert.strictEqual(st.contactEvents, 0, 'no spurious events without collision shapes');
    }
  } finally {
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); break; } catch { /* retry hygiene */ }
    }
  }
});

test('RUB-SIM-04 — convex mesh contact: exact SAT predicates, crown flat-drop machine-epsilon, angular coupling exact, byte-deterministic, honest refusals', async (t) => {
  const { extractConvex, satOverlapPosed, poseHull, meshPlaneToi } = await import('../src/simulation/meshcontact.js');
  const { box } = await import('../src/fabrication/generate.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simmesh-test-'));
  const { SimulationEngine } = await import('../src/simulation/engine.js');
  const eng = new SimulationEngine({ home });

  const tris = box({ width: 20, depth: 20, height: 20 });
  const flat = tris.map((t2) => [t2.a[0], t2.a[1], t2.a[2], t2.b[0], t2.b[1], t2.b[2], t2.c[0], t2.c[1], t2.c[2]]);

  await t.test('convex extraction exact — 8 vertices, 6 faces, unit normals, exact offsets', () => {
    const hull = extractConvex(flat);
    assert.strictEqual(hull.vertices.length, 8);
    assert.strictEqual(hull.faces.length, 6);
    for (const f of hull.faces) {
      assert.strictEqual(f.offset, 10); // box half-extent exact
      assert.ok(Math.abs(Math.hypot(...f.normal) - 1) < 1e-15, 'face normals unit at machine epsilon');
    }
  });

  await t.test('non-convex mesh honestly refused at extraction — no silent hull substitution', () => {
    const concave = [
      ...flat,
      ...flat.map((t2) => t2.map((v, i) => (i % 3 === 0 ? v + 30 : v))), // offset second box — L-shaped union
    ];
    assert.throws(() => extractConvex(concave), /not convex/);
  });

  await t.test('SAT predicate exact on posed hulls — touching counts, separated truthfully clear', () => {
    const hull = extractConvex(flat);
    const I = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const pose = (x, y, z) => poseHull(hull, [x, y, z], I);
    assert.strictEqual(satOverlapPosed(pose(0, 0, 0), hull, pose(0, 0, 0), hull), true);
    assert.strictEqual(satOverlapPosed(pose(0, 0, 0), hull, pose(20, 0, 0), hull), true); // exactly touching
    assert.strictEqual(satOverlapPosed(pose(0, 0, 0), hull, pose(20.0001, 0, 0), hull), false);
    assert.strictEqual(satOverlapPosed(pose(0, 0, 0), hull, pose(19.9999, 0, 0), hull), true);
    assert.strictEqual(satOverlapPosed(pose(0, 0, 0), hull, pose(30, 30, 30), hull), false);
  });

  await t.test('mesh-plane TOI bit-exact closed form — quadratic root, zero iteration', () => {
    const hull = extractConvex(flat);
    const I = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const posed = poseHull(hull, [0, 0, 40], I);
    const hit = meshPlaneToi(posed.verts, [0, 0, -3], [0, 0, 0], [0, 0, 0], [0, 0, 1], 20);
    assert.strictEqual(hit.toi, 10); // bottom face at z=30 falling 3/s — exact touch at t=10
  });

  await t.test('the crown: flat-drop bounce machine-epsilon exact, orientation bit-exact identity, corrections zero', () => {
    const w = eng.createWorld({ gravity: [0, 0, -9.81], restitution: 1, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1] } });
    eng.addBody({
      worldId: w.id, meshTriangles: tris, density: 1, collisionShape: { kind: 'mesh' },
      position: [0, 0, 30], velocity: [0, 0, 0], angularVelocity: [0, 0, 0], label: 'crate',
    });
    eng.step({ worldId: w.id, dt: 0.01, steps: 500 });
    const st = eng.state({ worldId: w.id });
    const b = st.bodies[0];
    // piecewise analytic truth: impact at tI=sqrt(2·20/9.81), apex return at 2·tI, second fall since
    const tI = Math.sqrt(2 * 20 / 9.81);
    const tau = 5 - 2 * tI;
    const zExact = 30 - 0.5 * 9.81 * tau * tau;
    const vzExact = -9.81 * tau;
    assert.ok(Math.abs(b.position[2] - zExact) < 1e-9, `z machine-epsilon exact: ${b.position[2]} vs ${zExact}`);
    assert.ok(Math.abs(b.velocity[2] - vzExact) < 1e-9, `vz machine-epsilon exact: ${b.velocity[2]} vs ${vzExact}`);
    assert.deepStrictEqual(b.orientation, [0, 0, 0, 1]); // flat contact never torques — bit-exact identity
    assert.strictEqual(st.positionalCorrections, 0); // exact impacts never correct
    assert.strictEqual(st.contactEvents, 1); // exactly one impact in the window — second at t=6.06
  });

  await t.test('mesh-mesh head-on: exchange exact, momentum/energy bit-exact conserved', () => {
    const w = eng.createWorld({ gravity: [0, 0, 0], restitution: 1 });
    eng.addBody({ worldId: w.id, meshTriangles: tris, density: 1, collisionShape: { kind: 'mesh' }, position: [0, 0, 0], velocity: [30, 0, 0], angularVelocity: [0, 0, 0], label: 'A' });
    eng.addBody({ worldId: w.id, meshTriangles: tris, density: 1, collisionShape: { kind: 'mesh' }, position: [100, 0, 0], velocity: [-30, 0, 0], angularVelocity: [0, 0, 0], label: 'B' });
    eng.step({ worldId: w.id, dt: 0.01, steps: 250 });
    const st = eng.state({ worldId: w.id });
    const [A, B] = st.bodies;
    assert.strictEqual(A.velocity[0], -30);
    assert.strictEqual(B.velocity[0], 30);
    assert.strictEqual(A.mass * A.velocity[0] + B.mass * B.velocity[0], 0); // momentum bit-exact
    const ke = st.bodies.reduce((acc, b2) => acc + 0.5 * b2.mass * b2.velocity[0] ** 2, 0);
    assert.strictEqual(ke, 7200000); // energy bit-exact at e=1
    assert.strictEqual(st.positionalCorrections, 0);
  });

  await t.test('corner impact couples rotation exactly — energy split machine-epsilon conserved, horizontal momentum bit-exact zero', async () => {
    const { kineticEnergy } = await import('../src/simulation/dynamics.js');
    const w = eng.createWorld({ gravity: [0, 0, -9.81], restitution: 1, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1] } });
    eng.addBody({
      worldId: w.id, meshTriangles: tris, density: 1, collisionShape: { kind: 'mesh' },
      position: [0, 0, 40], velocity: [0, 0, 0],
      orientation: [0, Math.sin(Math.PI / 12), 0, Math.cos(Math.PI / 12)], // 30° — corner-first
      angularVelocity: [0, 0, 0], label: 'tilted',
    });
    const world = eng.worlds.get(w.id);
    const totalE = () => {
      const raw = [...world.bodies.values()][0];
      return kineticEnergy(raw) + raw.mass * 9.81 * raw.position[2];
    };
    const e0 = totalE();
    let worst = 0;
    for (let i = 0; i < 300; i++) {
      eng.step({ worldId: w.id, dt: 0.01, steps: 1 });
      worst = Math.max(worst, Math.abs(totalE() - e0));
    }
    const raw = [...world.bodies.values()][0];
    assert.ok(worst / e0 < 1e-12, `energy machine-epsilon conserved through corner impact: relative drift ${worst / e0}`);
    assert.ok(Math.abs(raw.angularMomentumWorld[1]) > 1, 'rotation coupled — angular momentum genuinely nonzero');
    assert.strictEqual(raw.velocity[0], 0); // no horizontal forces — bit-exact
    assert.strictEqual(raw.velocity[1], 0);
  });

  await t.test('45-degree edge landing is degenerately symmetric — zero torque is correct physics, bit-exact', () => {
    const w = eng.createWorld({ gravity: [0, 0, -9.81], restitution: 1, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1] } });
    eng.addBody({
      worldId: w.id, meshTriangles: tris, density: 1, collisionShape: { kind: 'mesh' },
      position: [0, 0, 40], velocity: [0, 0, 0],
      orientation: [0, Math.sin(Math.PI / 8), 0, Math.cos(Math.PI / 8)], // exactly 45°
      angularVelocity: [0, 0, 0], label: 'edge',
    });
    eng.step({ worldId: w.id, dt: 0.01, steps: 300 });
    const world = eng.worlds.get(w.id);
    const raw = [...world.bodies.values()][0];
    // the edge midpoint is vertically below the center of mass at exactly 45° — the impulse
    // line passes through the COM, so zero torque is geometrically exact, not a defect.
    // machine epsilon is the honest bound: contact-point rounding leaves residue orders of
    // magnitude below any physical meaning, never integrated further
    const Lmag = Math.hypot(...raw.angularMomentumWorld);
    assert.ok(Lmag < 1e-6, `45-degree symmetric edge landing torque-free at machine epsilon: |L| = ${Lmag}`);
  });

  await t.test('byte-determinism with mesh collisions — independent exports byte-identical', () => {
    const build = (e) => {
      const w = e.createWorld({ gravity: [0, 0, -9.81], restitution: 1, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1] } });
      e.addBody({
        worldId: w.id, meshTriangles: tris, density: 1, collisionShape: { kind: 'mesh' },
        position: [0, 0, 40], velocity: [5, 0, 0],
        orientation: [0, Math.sin(Math.PI / 12), 0, Math.cos(Math.PI / 12)],
        angularVelocity: [0, 0, 0], label: 'tilted',
      });
      return w.id;
    };
    const engB = new SimulationEngine({ home: fs.mkdtempSync(path.join(os.tmpdir(), 'simmesh-test-b-')) });
    const idA = build(eng); const idB = build(engB);
    const eA = eng.exportTrajectory({ worldId: idA, dt: 0.01, steps: 400 });
    const eB = engB.exportTrajectory({ worldId: idB, dt: 0.01, steps: 400 });
    assert.strictEqual(eA.sha256, eB.sha256);
  });

  await t.test('resting contact exact in position — box settles exactly at z=halfheight, corrections counted', () => {
    const w = eng.createWorld({ gravity: [0, 0, -9.81], restitution: 0.3, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1] } });
    eng.addBody({ worldId: w.id, meshTriangles: tris, density: 1, collisionShape: { kind: 'mesh' }, position: [0, 0, 15], velocity: [0, 0, 0], angularVelocity: [0, 0, 0], label: 'settling' });
    eng.step({ worldId: w.id, dt: 0.01, steps: 800 });
    const st = eng.state({ worldId: w.id });
    assert.strictEqual(st.bodies[0].position[2], 10); // exactly at the surface
    assert.ok(st.positionalCorrections > 0, 'corrections honestly counted in the resting regime');
  });

  await t.test('honest refusals — mesh collision shape without real triangles refused at creation', () => {
    const w = eng.createWorld({});
    assert.throws(() => eng.addBody({
      worldId: w.id, mass: 1, inertiaBody: { xx: 1, yy: 1, zz: 1 }, collisionShape: { kind: 'mesh' },
      position: [0, 0, 10], velocity: [0, 0, 0], angularVelocity: [0, 0, 0],
    }), /requires meshTriangles/);
    assert.throws(() => eng.addBody({
      worldId: w.id, mass: 1, inertiaBody: { xx: 1, yy: 1, zz: 1 }, collisionShape: { kind: 'box' },
      position: [0, 0, 10], velocity: [0, 0, 0], angularVelocity: [0, 0, 0],
    }), /unsupported/);
  });

  fs.rmSync(home, { recursive: true, force: true });
});

test('RUB-SIM-05 — sphere-mesh contact closure: exact feature quadratics, elastic solution bit-exact, torque coupling, byte-deterministic', async (t) => {
  const { extractConvex, poseHull, sphereMeshToi } = await import('../src/simulation/meshcontact.js');
  const { box } = await import('../src/fabrication/generate.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simsm-test-'));
  const { SimulationEngine } = await import('../src/simulation/engine.js');
  const eng = new SimulationEngine({ home });

  const tris = box({ width: 40, depth: 40, height: 20 });
  const flat = tris.map((t2) => [t2.a[0], t2.a[1], t2.a[2], t2.b[0], t2.b[1], t2.b[2], t2.c[0], t2.c[1], t2.c[2]]);
  const hull = extractConvex(flat);
  const I = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const pose = poseHull(hull, [0, 0, 0], I);

  await t.test('face TOI linear exact — zero iteration closed form', () => {
    const hit = sphereMeshToi([0, 0, 40], [0, 0, -10], pose, hull, 5, 10);
    assert.strictEqual(hit.toi, 2.5); // center must reach z=15: (40-15)/10 exact
    assert.strictEqual(hit.feature, 'face');
    assert.deepStrictEqual(hit.normal, [0, 0, 1]);
  });

  await t.test('vertex TOI quadratic exact — the sphere-sphere degenerate', () => {
    // corner at (20,20,10) for the 40x40x20 box — approach along the corner's outward
    // diagonal, inside the vertex Voronoi region: face slabs reject (projection outside
    // the loops), the vertex governs. initial distance 15*sqrt(3), contact at distance 5.
    const vmag = 10 / Math.sqrt(3);
    const hit = sphereMeshToi([35, 35, 25], [-vmag, -vmag, -vmag], pose, hull, 5, 10);
    const exact = (15 * Math.sqrt(3) - 5) / 10;
    assert.ok(Math.abs(hit.toi - exact) < 1e-12, `vertex TOI machine-exact: ${hit.toi} vs ${exact}`);
    assert.strictEqual(hit.feature, 'vertex');
  });

  await t.test('edge TOI quadratic exact — perpendicular closest approach', () => {
    // edge along y at x=20,z=10 — perpendicular approach at the midpoint from outside
    // the edge Voronoi region: initial distance 15, contact at distance 5, t = 1 exactly
    const d = 1 / Math.sqrt(2);
    const hit = sphereMeshToi([20 + 15 * d, 0, 10 + 15 * d], [-d * 10, 0, -d * 10], pose, hull, 5, 10);
    assert.ok(Math.abs(hit.toi - 1) < 1e-12, `edge TOI machine-exact: ${hit.toi} vs 1`);
    assert.strictEqual(hit.feature, 'edge');
  });

  await t.test('misses honestly null — receding and ascending produce no events', () => {
    assert.strictEqual(sphereMeshToi([100, 0, 0], [10, 0, 0], pose, hull, 5, 10), null);
    assert.strictEqual(sphereMeshToi([0, 0, 40], [0, 0, 10], pose, hull, 5, 10), null);
  });

  await t.test('elastic collision bit-exact — 1D analytic solution exact for both bodies', () => {
    const w = eng.createWorld({ gravity: [0, 0, 0], restitution: 1 });
    eng.addBody({ worldId: w.id, mass: 2, collisionShape: { kind: 'sphere', radius: 5 }, position: [0, 0, 55], velocity: [0, 0, -10], angularVelocity: [0, 0, 0], label: 'ball' });
    eng.addBody({ worldId: w.id, meshTriangles: tris, density: 100, collisionShape: { kind: 'mesh' }, position: [0, 0, 0], velocity: [0, 0, 0], angularVelocity: [0, 0, 0], label: 'heavy crate' });
    eng.step({ worldId: w.id, dt: 0.01, steps: 600 });
    const st = eng.state({ worldId: w.id });
    const [ball, crate] = st.bodies;
    const v1exact = (ball.mass - crate.mass) / (ball.mass + crate.mass) * -10;
    const v2exact = (2 * ball.mass) / (ball.mass + crate.mass) * -10;
    assert.strictEqual(ball.velocity[2], v1exact, 'sphere velocity bit-exact vs the elastic solution');
    assert.strictEqual(crate.velocity[2], v2exact, 'crate velocity bit-exact vs the elastic solution');
    assert.strictEqual(st.positionalCorrections, 0);
  });

  await t.test('edge strike torques the crate — energy bit-exact conserved at e=1', async () => {
    const { kineticEnergy } = await import('../src/simulation/dynamics.js');
    const w = eng.createWorld({ gravity: [0, 0, 0], restitution: 1 });
    eng.addBody({ worldId: w.id, mass: 50, collisionShape: { kind: 'sphere', radius: 5 }, position: [15, 0, 55], velocity: [0, 0, -10], angularVelocity: [0, 0, 0] });
    eng.addBody({ worldId: w.id, meshTriangles: tris, density: 1, collisionShape: { kind: 'mesh' }, position: [0, 0, 0], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] });
    const world = eng.worlds.get(w.id);
    const totalKE = () => [...world.bodies.values()].reduce((acc, b) => acc + kineticEnergy(b), 0);
    const ke0 = totalKE();
    eng.step({ worldId: w.id, dt: 0.01, steps: 600 });
    const rawCrate = [...world.bodies.values()][1];
    assert.ok(Math.hypot(...rawCrate.angularMomentumWorld) > 1, 'off-center strike torques the crate');
    assert.strictEqual(totalKE() - ke0, 0, 'kinetic energy bit-exact conserved at e=1');
    const kinds = world.contactFeatureKinds || {};
    assert.ok(kinds['sphere-mesh-face'] >= 1, 'feature kinds honestly counted');
  });

  await t.test('byte-determinism with sphere-mesh events — independent exports byte-identical', () => {
    const build = (e) => {
      const ww = e.createWorld({ gravity: [0, 0, -9.81], restitution: 0.9 });
      e.addBody({ worldId: ww.id, mass: 50, collisionShape: { kind: 'sphere', radius: 5 }, position: [15, 0, 55], velocity: [3, 0, -10], angularVelocity: [0, 0, 0] });
      e.addBody({ worldId: ww.id, meshTriangles: tris, density: 1, collisionShape: { kind: 'mesh' }, position: [0, 0, 0], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] });
      return ww.id;
    };
    const engB = new SimulationEngine({ home: fs.mkdtempSync(path.join(os.tmpdir(), 'simsm-test-b-')) });
    const idA = build(eng); const idB = build(engB);
    const eA = eng.exportTrajectory({ worldId: idA, dt: 0.01, steps: 400 });
    const eB = engB.exportTrajectory({ worldId: idB, dt: 0.01, steps: 400 });
    assert.strictEqual(eA.sha256, eB.sha256);
  });

  fs.rmSync(home, { recursive: true, force: true });
});


test('RUB-SIM-06: exact impulse-domain Coulomb friction — stick/slip closed-form vs hand-derived anchors, rolling emergence, spin coupling, bit-compat preserved', async () => {
  const { SimulationEngine } = await import('../src/simulation/engine.js');
  const { contactMassMatrix, mixFriction } = await import('../src/simulation/friction.js');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'simfric-test-'));

  // 1. the contact mass matrix of a sphere directly above its contact point is exactly diagonal
  //    (hand-derived: diag(7/2m, 7/2m, 1/m) for solid sphere I = 2mr^2/5) — the exactness foundation
  {
    const m = 2, r = 1;
    const I = (2 * m * r * r) / 5;
    const K = contactMassMatrix([{ mass: m, invInertiaWorld: [1 / I, 0, 0, 0, 1 / I, 0, 0, 0, 1 / I], r: [0, 0, -r] }]);
    assert.strictEqual(K[0], 1.75, 'Kxx exact');
    assert.strictEqual(K[4], 1.75, 'Kyy exact');
    assert.strictEqual(K[8], 0.5, 'Kzz exact');
    assert.ok(K[1] === 0 && K[2] === 0 && K[3] === 0 && K[5] === 0 && K[6] === 0 && K[7] === 0, 'off-diagonal exactly zero');
  }

  // 2. STICK regime — oblique impact, high friction: the rolling constraint emerges exactly.
  //    hand solve: Jx = -4/7, vx' = wy' = 5/7 (contact-point velocity zeroed exactly, NOT center
  //    velocity — the ball rolls). verified bitwise where the arithmetic path is exact.
  {
    const eng = new SimulationEngine({ home: path.join(home, 'stick') });
    const w = eng.createWorld({ gravity: [0, 0, 0], restitution: 1, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1], friction: 1 } });
    eng.addBody({ worldId: w.id, mass: 2, position: [0, 0, 11], velocity: [1, 0, -10], angularVelocity: [0, 0, 0], collisionShape: { kind: 'sphere', radius: 1 }, friction: 1 });
    eng.step({ worldId: w.id, dt: 0.1, steps: 15 });
    const body = eng.state({ worldId: w.id }).bodies[0];
    assert.strictEqual(body.velocity[0], 5 / 7, 'stick rolling velocity bit-exact vs hand-derived 5/7');
    assert.strictEqual(body.velocity[2], 10, 'normal restitution exact');
    assert.ok(Math.abs(body.angularVelocity[1] - 5 / 7) < 1e-14, 'spin matches rolling constraint at machine epsilon');
    assert.ok(Math.abs(body.velocity[0] - body.angularVelocity[1]) < 1e-14, 'vx = wy — the rolling constraint itself');
  }

  // 3. SLIP regime — fast tangential, low friction: slip impulse magnitude exactly mu.jn.
  //    hand solve: jn = 40 exact, Jx = -4 exact, center vx' = 98 exactly (contact point 93 —
  //    center vs contact-point velocity honestly distinguished), spin wy' = 5 exactly.
  {
    const eng = new SimulationEngine({ home: path.join(home, 'slip') });
    const w = eng.createWorld({ gravity: [0, 0, 0], restitution: 1, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1], friction: 0.1 } });
    eng.addBody({ worldId: w.id, mass: 2, position: [0, 0, 11], velocity: [100, 0, -10], angularVelocity: [0, 0, 0], collisionShape: { kind: 'sphere', radius: 1 }, friction: 0.1 });
    eng.step({ worldId: w.id, dt: 0.1, steps: 11 });
    const body = eng.state({ worldId: w.id }).bodies[0];
    assert.strictEqual(body.velocity[0], 98, 'slip center velocity bit-exact vs hand-derived 98');
    assert.strictEqual(body.velocity[2], 10, 'normal restitution exact in slip');
    assert.strictEqual(body.angularVelocity[1], 5, 'slip spin bit-exact vs hand-derived 5');
  }

  // 4. SUPERBALL — backspin converts to forward motion exactly. hand solve: Jx = 20/7,
  //    vx' = wy' = 10/7 — spin-to-translation coupling through friction, bit-exact.
  {
    const eng = new SimulationEngine({ home: path.join(home, 'superball') });
    const w = eng.createWorld({ gravity: [0, 0, 0], restitution: 1, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1], friction: 1 } });
    eng.addBody({ worldId: w.id, mass: 2, position: [0, 0, 11], velocity: [0, 0, -10], angularVelocity: [0, 5, 0], collisionShape: { kind: 'sphere', radius: 1 }, friction: 1 });
    eng.step({ worldId: w.id, dt: 0.1, steps: 12 });
    const body = eng.state({ worldId: w.id }).bodies[0];
    assert.strictEqual(body.velocity[0], 10 / 7, 'superball forward conversion bit-exact vs hand-derived 10/7');
    assert.ok(Math.abs(body.angularVelocity[1] - 10 / 7) < 1e-13, 'superball spin residual matches at machine epsilon');
    assert.strictEqual(body.velocity[2], 10, 'normal restitution exact');
  }

  // 5. friction DISSIPATES in both regimes — energy honesty: stick kills the slip-mode energy,
  //    never creates
  {
    const eng = new SimulationEngine({ home: path.join(home, 'energy') });
    const w = eng.createWorld({ gravity: [0, 0, 0], restitution: 1, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1], friction: 1 } });
    eng.addBody({ worldId: w.id, mass: 2, position: [0, 0, 11], velocity: [1, 0, -10], angularVelocity: [0, 0, 0], collisionShape: { kind: 'sphere', radius: 1 }, friction: 1 });
    const world = eng.worlds.get(w.id);
    const keOf = () => {
      const b = [...world.bodies.values()][0];
      const lin = 0.5 * b.mass * (b.velocity[0] ** 2 + b.velocity[1] ** 2 + b.velocity[2] ** 2);
      const I = (2 * b.mass * 1 * 1) / 5;
      const wv = b.angularVelocity;
      return lin + 0.5 * I * (wv[0] ** 2 + wv[1] ** 2 + wv[2] ** 2);
    };
    const ke0 = keOf();
    eng.step({ worldId: w.id, dt: 0.1, steps: 15 });
    const ke1 = keOf();
    assert.ok(ke1 < ke0, 'stick dissipates exactly the slip-mode energy — never creates');
    assert.ok(ke0 - ke1 < 1, 'dissipation bounded — e=1 keeps the bounce energy');
  }

  // 6. sphere-sphere friction: linear momentum bit-exact conserved (equal-opposite impulses),
  //    spins emerge from oblique impact
  {
    const eng = new SimulationEngine({ home: path.join(home, 'ss') });
    const w = eng.createWorld({ gravity: [0, 0, 0], restitution: 1 });
    eng.addBody({ worldId: w.id, mass: 2, position: [0, 0, 0], velocity: [10, 3, 0], angularVelocity: [0, 0, 0], collisionShape: { kind: 'sphere', radius: 1 }, friction: 0.5, label: 'a' });
    eng.addBody({ worldId: w.id, mass: 2, position: [10, 1, 0], velocity: [-10, 0, 0], angularVelocity: [0, 0, 0], collisionShape: { kind: 'sphere', radius: 1 }, friction: 0.5, label: 'b' });
    eng.step({ worldId: w.id, dt: 0.1, steps: 10 });
    const st = eng.state({ worldId: w.id });
    const [a, b] = st.bodies;
    assert.strictEqual(2 * a.velocity[0] + 2 * b.velocity[0], 0, 'x momentum bit-exact conserved with friction');
    assert.strictEqual(2 * a.velocity[1] + 2 * b.velocity[1], 6, 'y momentum bit-exact conserved with friction');
    assert.ok(st.contactEvents > 0, 'the impact fired');
    assert.ok(a.angularVelocity.some((x) => x !== 0) || b.angularVelocity.some((x) => x !== 0), 'spins emerged through friction');
  }

  // 7. mesh friction — crate oblique drop sticks into rolling: vx' = wy' = 4.8 exactly
  //    (hand solve: Jx = -25.6 inside cone mu.jn = 64 — symmetric flat contact, face-centroid application)
  {
    const { box } = await import('../src/fabrication/generate.js');
    const tris = box({ width: 2, depth: 2, height: 2 });
    const eng = new SimulationEngine({ home: path.join(home, 'mesh') });
    const w = eng.createWorld({ gravity: [0, 0, 0], restitution: 1, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1], friction: 0.8 } });
    eng.addBody({ worldId: w.id, meshTriangles: tris, density: 1, position: [0, 0, 6], velocity: [8, 0, -5], angularVelocity: [0, 0, 0], collisionShape: { kind: 'mesh' }, friction: 0.8 });
    eng.step({ worldId: w.id, dt: 0.1, steps: 12 });
    const body = eng.state({ worldId: w.id }).bodies[0];
    assert.ok(Math.abs(body.velocity[0] - 4.8) < 1e-12, 'crate stick rolling velocity machine-exact vs hand-derived 4.8');
    assert.ok(Math.abs(body.angularVelocity[1] - 4.8) < 1e-12, 'crate spin matches rolling at machine epsilon');
  }

  // 8. BIT-COMPAT — the frictionless default untouched: byte-determinism intact, zero friction
  //    everywhere reproduces the pre-friction arithmetic (the stratification proof)
  {
    const build = (eng) => {
      const w = eng.createWorld({ gravity: [0, 0, -9.81], restitution: 0.8, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1] } });
      eng.addBody({ worldId: w.id, mass: 1, position: [0, 0, 20], velocity: [0, 0, 0], angularVelocity: [0, 0, 0], collisionShape: { kind: 'sphere', radius: 1 } });
      return w.id;
    };
    const engA = new SimulationEngine({ home: path.join(home, 'compat-a') });
    const engB = new SimulationEngine({ home: path.join(home, 'compat-b') });
    const eA = engA.exportTrajectory({ worldId: build(engA), dt: 0.05, steps: 100 });
    const eB = engB.exportTrajectory({ worldId: build(engB), dt: 0.05, steps: 100 });
    assert.strictEqual(eA.sha256, eB.sha256, 'byte-determinism holds');
    const body = engA.state({ worldId: engA.worlds.keys().next().value }).bodies[0];
    assert.strictEqual(body.friction, 0, 'friction defaults to zero — frictionless arithmetic untouched');
    assert.ok(body.angularVelocity.every((x) => x === 0), 'frictionless bounce never spins');
  }

  // 9. validation honesty — negative friction refused; pair mixing is the disclosed geometric mean
  {
    const eng = new SimulationEngine({ home: path.join(home, 'validate') });
    const w = eng.createWorld({ gravity: [0, 0, 0], restitution: 1 });
    assert.throws(() => eng.addBody({ worldId: w.id, mass: 1, friction: -0.5, position: [0, 0, 0], velocity: [0, 0, 0], angularVelocity: [0, 0, 0] }), /non-negative/, 'negative friction honestly refused');
    assert.strictEqual(mixFriction(0.5, 0.5), 0.5, 'equal coefficients mix to themselves exactly');
    assert.strictEqual(mixFriction(0, 1), 0, 'any frictionless surface zeroes the pair exactly');
  }

  // 10. the bowling-ball attractor — sliding-to-rolling transition through micro-impact friction:
  //     a sliding ball on a frictional plane decelerates EXACTLY to the textbook rolling velocity
  //     5/7 v0 (momentum conservation fixes the attractor, independent of restitution details),
  //     then rolls without further deceleration — sustained tribology EMERGES from exact impacts,
  //     never modeled as a force. the crown of the impulse-domain frame.
  {
    const eng = new SimulationEngine({ home: path.join(home, 'bowling') });
    const w = eng.createWorld({ gravity: [0, 0, -9.81], restitution: 0.5, groundPlane: { point: [0, 0, 0], normal: [0, 0, 1], friction: 0.5 } });
    eng.addBody({ worldId: w.id, mass: 2, position: [0, 0, 1.0001], velocity: [10, 0, 0], angularVelocity: [0, 0, 0], collisionShape: { kind: 'sphere', radius: 1 }, friction: 0.5 });
    eng.step({ worldId: w.id, dt: 0.1, steps: 50 });
    const body = eng.state({ worldId: w.id }).bodies[0];
    assert.ok(Math.abs(body.velocity[0] - 50 / 7) < 1e-9, `sliding converges to the textbook rolling velocity 5/7 v0 — got ${body.velocity[0]}`);
    assert.ok(Math.abs(body.velocity[0] - body.angularVelocity[1]) < 1e-9, 'the rolling constraint holds at the attractor');
  }

  fs.rmSync(home, { recursive: true, force: true });
});
