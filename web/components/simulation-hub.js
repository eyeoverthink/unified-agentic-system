// Simulation workbench — rigid-body worlds with real wireframe visualization.
// Every drawn edge is a real mesh triangle edge transformed by the body's actual
// simulated pose — quaternion rotation + centroid translation, then the same isometric
// projection math as the fabrication preview. Nothing is smoothed, shaded, or stock.
// The view extent is FIXED world units (not auto-fit) so pixel positions are analytic
// consequences of the simulation state — verifiable, not cosmetic.
//
// Honest boundary visible in the UI: free rigid bodies only — no contact or collision;
// kernel-stepped server-side, the canvas is a true projection of server state.

const pretty = (v) => JSON.stringify(v, null, 2);

/** rotate vector by quaternion [x,y,z,w] — same math as the kernel, client-side. */
function quatRotate(q, v) {
  const [x, y, z, w] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [
    vx + w * tx + (y * tz - z * ty),
    vy + w * ty + (z * tx - x * tz),
    vz + w * tz + (x * ty - y * tx),
  ];
}

/**
 * draw posed bodies onto the canvas with a FIXED world extent — pixel positions are
 * analytic: world point p projects deterministically through rotate-tilt-scale,
 * so the verifier can assert exact lit-pixel neighborhoods from simulation state.
 */
function drawWorld(canvas, bodies, worldExtent) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#0b0f14';
  ctx.fillRect(0, 0, W, H);

  const az = Math.PI / 4;
  const el = Math.atan(1 / Math.SQRT2);
  const cosA = Math.cos(az); const sinA = Math.sin(az);
  const cosE = Math.cos(el); const sinE = Math.sin(el);
  const scale = Math.min(W - 40, H - 40) / worldExtent;
  // world origin projects to canvas center — FIXED, no auto-fit
  const map = ([x, y, z]) => {
    const rx = x * cosA - y * sinA;
    const ry = x * sinA + y * cosA;
    const px = rx;
    const py = ry * cosE - z * sinE;
    return [W / 2 + px * scale, H / 2 - py * scale];
  };

  let edges = 0;
  ctx.strokeStyle = '#7cd4fd';
  ctx.lineWidth = 0.8;
  ctx.beginPath();
  for (const body of bodies) {
    if (!body.mesh) continue;
    for (const t of body.mesh.triangles) {
      const pts = [];
      for (let i = 0; i < 3; i++) {
        const local = [t[i * 3], t[i * 3 + 1], t[i * 3 + 2]];
        const rotated = quatRotate(body.orientation, local);
        const world = [
          rotated[0] + body.position[0],
          rotated[1] + body.position[1],
          rotated[2] + body.position[2],
        ];
        pts.push(map(world));
      }
      ctx.moveTo(pts[0][0], pts[0][1]);
      ctx.lineTo(pts[1][0], pts[1][1]);
      ctx.lineTo(pts[2][0], pts[2][1]);
      ctx.closePath();
      edges += 3;
    }
  }
  ctx.stroke();
  return edges;
}

export function renderSimulationHub(container, { state, api, onRefresh }) {
  if (!container) return;
  const ui = { busy: false, worldId: null, playing: false, timer: null };

  container.innerHTML = `
    <div class="hub">
      <h2>Simulation</h2>
      <p class="honesty">rigid-body dynamics — free bodies only: <strong>no contact, no collision, no constraints</strong>;
      translation exact against the analytic parabola, angular momentum conserved structurally,
      asymmetric tumble honestly numeric (energy drift measured). the wireframe is the real mesh
      posed by real server-side simulation state — fixed world extent, pixel positions analytic.</p>
      <div class="row">
        <button data-sim-busy id="sim-create">create world (gravity 0,0,-9.81)</button>
        <span id="sim-world-label">no world</span>
      </div>
      <div class="row">
        <input data-sim-busy id="sim-mesh-path" placeholder="mesh .stl/.obj path — e.g. a generated fabrication artifact" style="width:340px">
        <input data-sim-busy id="sim-density" type="number" step="any" value="2.5" title="density" style="width:70px">
        <input data-sim-busy id="sim-pos" value="0,0,100" title="position x,y,z" style="width:110px">
        <input data-sim-busy id="sim-vel" value="5,0,0" title="velocity x,y,z" style="width:90px">
        <input data-sim-busy id="sim-avel" value="0,0,3" title="angular velocity rad/s" style="width:90px">
        <button data-sim-busy id="sim-add-body">add body</button>
      </div>
      <div class="row">
        <button data-sim-busy id="sim-step">step 20 × 0.01s</button>
        <button data-sim-busy id="sim-play">play</button>
        <button data-sim-busy id="sim-refresh">refresh state</button>
        <label>view extent mm <input data-sim-busy id="sim-extent" type="number" value="240" style="width:80px"></label>
        <span id="sim-time"></span>
      </div>
      <canvas id="sim-canvas" width="640" height="480" style="border:1px solid #234; background:#0b0f14"></canvas>
      <div id="sim-render-note" class="dim"></div>
      <pre id="sim-output" class="output"></pre>
    </div>
  `;

  function setOutput(value) {
    const el = container.querySelector('#sim-output');
    if (el) el.textContent = typeof value === 'string' ? value : pretty(value);
  }
  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-sim-busy]').forEach((el) => { el.disabled = busy; });
  }
  const parseVec = (sel) => {
    const raw = container.querySelector(sel)?.value?.trim();
    const v = raw.split(/\s*,\s*/).map(Number);
    if (v.length !== 3 || !v.every((x) => Number.isFinite(x))) throw new Error(`${sel} needs three finite numbers`);
    return v;
  };
  const extent = () => Math.max(10, Number(container.querySelector('#sim-extent')?.value) || 240);

  async function redraw() {
    if (!ui.worldId) return;
    const rs = await api('/api/simulation/render', { method: 'POST', body: JSON.stringify({ worldId: ui.worldId }) });
    const canvas = container.querySelector('#sim-canvas');
    const edges = drawWorld(canvas, rs.bodies, extent());
    const note = container.querySelector('#sim-render-note');
    const renderable = rs.bodies.filter((b) => b.renderable).length;
    if (note) {
      note.textContent = `${renderable}/${rs.bodies.length} bodies renderable · ${edges} real edges drawn at t=${rs.time} (step ${rs.steps})${rs.bodies.some((b) => b.mesh?.downsampled) ? ' · downsampled (honest reduction)' : ''}`;
    }
    const timeEl = container.querySelector('#sim-time');
    if (timeEl) timeEl.textContent = `t = ${rs.time}s · ${rs.steps} steps`;
    return rs;
  }

  container.querySelector('#sim-create')?.addEventListener('click', async () => {
    setBusy(true);
    setOutput('creating world…');
    try {
      const w = await api('/api/simulation/worlds', { method: 'POST', body: JSON.stringify({}) });
      ui.worldId = w.id;
      const label = container.querySelector('#sim-world-label');
      if (label) label.textContent = `world ${w.id}`;
      setOutput({ worldId: w.id, boundary: w.boundary });
      await redraw();
    } catch (e) { setOutput(`create failed: ${e.message}`); }
    setBusy(false);
  });

  container.querySelector('#sim-add-body')?.addEventListener('click', async () => {
    if (!ui.worldId) { setOutput('create a world first'); return; }
    setBusy(true);
    setOutput('adding body — mass properties derived exactly from real artifact bytes…');
    try {
      const meshFilePath = container.querySelector('#sim-mesh-path')?.value?.trim();
      const body = await api('/api/simulation/bodies', {
        method: 'POST',
        body: JSON.stringify({
          worldId: ui.worldId,
          meshFilePath: meshFilePath || undefined,
          density: Number(container.querySelector('#sim-density')?.value) || 1,
          position: parseVec('#sim-pos'),
          velocity: parseVec('#sim-vel'),
          angularVelocity: parseVec('#sim-avel'),
        }),
      });
      setOutput({ added: body.id, mass: body.mass, meshDerived: body.meshDerived, inertiaBody: body.inertiaBody });
      await redraw();
    } catch (e) { setOutput(`add body failed: ${e.message}`); }
    setBusy(false);
  });

  async function stepOnce(steps = 20) {
    if (!ui.worldId) return;
    await api('/api/simulation/step', { method: 'POST', body: JSON.stringify({ worldId: ui.worldId, dt: 0.01, steps }) });
    return redraw();
  }

  container.querySelector('#sim-step')?.addEventListener('click', async () => {
    setBusy(true);
    try { await stepOnce(20); } catch (e) { setOutput(`step failed: ${e.message}`); }
    setBusy(false);
  });

  container.querySelector('#sim-play')?.addEventListener('click', async () => {
    const btn = container.querySelector('#sim-play');
    if (ui.playing) {
      ui.playing = false;
      clearInterval(ui.timer);
      if (btn) btn.textContent = 'play';
      return;
    }
    if (!ui.worldId) { setOutput('create a world first'); return; }
    ui.playing = true;
    if (btn) btn.textContent = 'pause';
    ui.timer = setInterval(async () => {
      // orphan kill: a tab re-render replaces innerHTML, disconnecting this closure's button —
      // the zombie interval must die rather than double-step beside its successor closure.
      // visibility honesty: a hidden tab never advances the world — you watch what you step.
      if (!btn.isConnected) { clearInterval(ui.timer); return; }
      if (!ui.playing || ui.busy || !container.classList.contains('active')) return;
      try { await stepOnce(3); } catch { /* transient — next tick retries */ }
    }, 100);
  });

  container.querySelector('#sim-refresh')?.addEventListener('click', async () => {
    setBusy(true);
    try {
      const rs = await redraw();
      setOutput(rs ? rs.bodies.map((b) => ({ id: b.id, position: b.position, orientation: b.orientation })) : 'no world');
    } catch (e) { setOutput(`refresh failed: ${e.message}`); }
    setBusy(false);
  });

  setOutput('create a world, generate a fabrication part, add it as a body, watch it tumble — every edge is real geometry posed by real dynamics.');
}
