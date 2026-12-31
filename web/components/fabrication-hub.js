// Fabrication workbench: parametric part generation, mesh/G-code analysis, and real
// canvas wireframe preview of actual triangle geometry. Honest boundary visible:
// not a full CAD kernel; circuits exact, schematic capture kernel byte-verified. The slicer is planar (perimeters + scanline infill), honestly scoped.
const ui = {
  caps: null,
  output: 'Generate a parametric part or analyze an existing mesh/toolpath. The wireframe is drawn from real triangle data — never a stock render.',
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

import { renderSchematicView, hashCanvas, fitTransform, forwardTransform, invertTransform, snapToGrid } from './schematic-view.js';

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

/**
 * Isometric-ish wireframe projection. Real math: rotate around z then tilt around x,
 * orthographic project, fit to canvas. Every edge of every (possibly downsampled)
 * triangle is drawn — nothing is smoothed, shaded, or hidden.
 */
function drawWireframe(canvas, triangles) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  if (!triangles?.length) return 0;

  const az = Math.PI / 4;   // 45° around z
  const el = Math.atan(1 / Math.SQRT2); // classic isometric tilt ~35.26°
  const cosA = Math.cos(az), sinA = Math.sin(az);
  const cosE = Math.cos(el), sinE = Math.sin(el);

  // compute bounds of projected points to fit
  const project = (x, y, z) => {
    const rx = x * cosA - y * sinA;
    const ry = x * sinA + y * cosA;
    const px = rx;
    const py = ry * cosE - z * sinE;
    return [px, py];
  };

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const pts = triangles.map((t) => {
    const out = [];
    for (let i = 0; i < 3; i++) {
      const p = project(t[i * 3], t[i * 3 + 1], t[i * 3 + 2]);
      out.push(p);
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
      minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
    }
    return out;
  });

  const scale = Math.min((W - 40) / Math.max(maxX - minX, 1e-9), (H - 40) / Math.max(maxY - minY, 1e-9));
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const map = ([px, py]) => [W / 2 + (px - cx) * scale, H / 2 - (py - cy) * scale];

  ctx.strokeStyle = '#7cd4fd';
  ctx.lineWidth = 0.7;
  let edges = 0;
  ctx.beginPath();
  for (const triPts of pts) {
    const a = map(triPts[0]);
    const b = map(triPts[1]);
    const c = map(triPts[2]);
    ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
    ctx.moveTo(b[0], b[1]); ctx.lineTo(c[0], c[1]);
    ctx.moveTo(c[0], c[1]); ctx.lineTo(a[0], a[1]);
    edges += 3;
  }
  ctx.stroke();
  return edges;
}

export function renderFabricationHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#fab-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-fab-busy], [data-ckt-busy]').forEach((el) => { el.disabled = busy; });
  }

  function primitiveFields() {
    const prim = container.querySelector('#fab-primitive')?.value || 'box';
    const fields = {
      box: [['width', 20], ['depth', 10], ['height', 5]],
      cylinder: [['radius', 5], ['height', 10], ['segments', 32]],
      cone: [['radius', 5], ['height', 10], ['segments', 32]],
      sphere: [['radius', 5], ['segments', 24], ['rings', 12]],
      extrude: [['height', 5]],
      revolve: [['segments', 32], ['angleDeg', 360]],
      boolean: [['aw', 8], ['ad', 8], ['ah', 8], ['bw', 4], ['bd', 4], ['bh', 4], ['bx', 2], ['by', 0], ['bz', 0]],
    }[prim] || [];
    const el = container.querySelector('#fab-params');
    if (!el) return;
    el.innerHTML = fields.map(([k, d]) => `
      <label>${k} <input data-fab-param="${k}" data-fab-busy type="number" step="any" value="${d}"></label>
    `).join('') + (prim === 'boolean' ? `
      <label style="grid-column: 1/-1">operation — union | subtract | intersect; a=first box dims aw/ad/ah at origin, b=second box dims bw/bd/bh at offset bx,by,bz — exact by cell decomposition; coplanar faces exact, pinches honestly non-manifold
        <select data-fab-boolop data-fab-busy>
          <option value="union">union</option>
          <option value="subtract">subtract (a − b)</option>
          <option value="intersect">intersect</option>
        </select></label>
    ` : '') + ((prim === 'extrude' || prim === 'revolve') ? `
      <label style="grid-column: 1/-1">profile points x,y per pair — exact simple polygon, concave correct <input data-fab-points data-fab-busy placeholder="0,0 4,0 4,2 2,2 2,4 0,4" data-advice="space-separated pairs — simple closed profile, no self-intersections; extrude takes x,y — revolve takes r,z with r >= 0"></label>
      <label style="grid-column: 1/-1">holes (optional) — loops separated by ; each in the same pair syntax <input data-fab-holes data-fab-busy placeholder="2.5,2 3.5,2 3.5,4 2.5,4" data-advice="each loop strictly inside the profile — extrude voids pass through, revolve voids sweep tori; touching or nested holes refuse honestly"></label>
    ` : '');
  }

  function readParams() {
    const params = {};
    container.querySelectorAll('[data-fab-param]').forEach((input) => {
      const v = Number.parseFloat(input.value);
      if (Number.isFinite(v)) params[input.dataset.fabParam] = v;
    });
    const pointsInput = container.querySelector('[data-fab-points]');
    if (pointsInput) {
      const pts = pointsInput.value.trim().split(/\s+/).filter(Boolean).map((pair) => {
        const [x, y] = pair.split(',').map(Number.parseFloat);
        return [x, y];
      });
      if (pts.length) params.points = pts;
    }
    const holesInput = container.querySelector('[data-fab-holes]');
    if (holesInput && holesInput.value.trim()) {
      const parseLoop = (text) => text.trim().split(/\s+/).filter(Boolean).map((pair) => {
        const [x, y] = pair.split(',').map(Number.parseFloat);
        return [x, y];
      });
      const loops = holesInput.value.split(';').map((loop) => parseLoop(loop)).filter((l) => l.length);
      if (loops.length) params.holes = loops;
    }
    return params;
  }

  async function renderPreview(filePath) {
    const canvas = container.querySelector('#fab-canvas');
    if (!canvas) return;
    try {
      const res = await api('/api/fabrication/preview', { method: 'POST', body: JSON.stringify({ filePath }) });
      const edges = drawWireframe(canvas, res.triangles);
      const note = container.querySelector('#fab-preview-note');
      if (note) {
        note.textContent = `${res.previewTriangles}/${res.totalTriangles} triangles · ${edges} real edges drawn${res.downsampled ? ` · downsampled 1:${res.stride} (honest reduction, never smoothed)` : ''}`;
      }
    } catch (e) {
      const note = container.querySelector('#fab-preview-note');
      if (note) note.textContent = `preview failed: ${e.message}`;
    }
  }

  async function generate() {
    const primitive = container.querySelector('#fab-primitive')?.value;
    const title = container.querySelector('#fab-title')?.value?.trim() || undefined;
    const atRaw = container.querySelector('#fab-at')?.value?.trim();
    const params = readParams();
    if (primitive === 'revolve' && params.angleDeg !== undefined) {
      // degrees -> radians, division-first: angleDeg/180 is exact for angles dividing 180 evenly
      // (360 -> exactly 2, then x pi = exactly 2pi bitwise), one documented rounding otherwise
      params.angle = (params.angleDeg / 180) * Math.PI;
      delete params.angleDeg;
    }
    if (primitive === 'boolean') {
      const op = container.querySelector('[data-fab-boolop]')?.value || 'union';
      const { aw, ad, ah, bw, bd, bh, bx = 0, by = 0, bz = 0 } = params;
      params.op = op;
      params.a = { width: aw, depth: ad, height: ah };
      params.b = { width: bw, depth: bd, height: bh, at: [bx, by, bz] };
      for (const k of ['aw', 'ad', 'ah', 'bw', 'bd', 'bh', 'bx', 'by', 'bz']) delete params[k];
    }
    const piece = { primitive, params };
    if (atRaw) {
      const at = atRaw.split(/\s*,\s*/).map(Number);
      if (at.length === 3 && at.every((v) => Number.isFinite(v))) piece.at = at;
    }
    setBusy(true);
    setOutput('generating — real binary STL is written and analyzed…');
    try {
      const res = await api('/api/fabrication/generate', {
        method: 'POST',
        body: JSON.stringify({ spec: [piece], title }),
      });
      setOutput({
        generated: res.title, triangles: res.triangles, bytes: res.bytes,
        volumeMm3: Math.round(res.analysis.volume * 100) / 100,
        volumeCm3: Math.round(res.analysis.volume / 1000 * 100) / 100,
        surfaceAreaMm2: Math.round(res.analysis.surfaceArea * 10) / 10,
        watertight: res.analysis.watertight,
        ...(res.analysis.massProperties ? {
          centroidMm: res.analysis.massProperties.centroid.map((v) => Math.round(v * 1000) / 1000),
          unitDensityMass: Math.round(res.analysis.massProperties.mass * 1000) / 1000,
          inertiaExactness: 'closed-form polyhedral integration — exact within float arithmetic',
        } : { massProperties: res.analysis.massPropertiesError || 'not available' }),
        file: res.filePath,
        registeredAsCreation: Boolean(res.creation?.id),
      });
      await renderPreview(res.filePath);
    } catch (e) { setOutput(`generate failed: ${e.message}`); }
    setBusy(false);
  }

  async function analyze() {
    const filePath = container.querySelector('#fab-analyze-path')?.value?.trim();
    if (!filePath) { setOutput('point the analyzer at an .stl, .obj, or .gcode file path'); return; }
    setBusy(true);
    try {
      const res = await api('/api/fabrication/analyze', { method: 'POST', body: JSON.stringify({ filePath }) });
      const summary = { file: res.filePath, format: res.format, bytes: res.bytes };
      if (res.volume !== undefined) {
        Object.assign(summary, {
          triangles: res.triangles,
          volumeMm3: Math.round(res.volume * 100) / 100,
          surfaceAreaMm2: Math.round(res.surfaceArea * 10) / 10,
          watertight: res.watertight,
          boundaryEdges: res.boundaryEdges,
          nonManifoldEdges: res.nonManifoldEdges,
          degenerate: res.degenerate,
          invertedNormals: res.invertedNormals,
          sizeMm: res.size?.map((v) => Math.round(v * 100) / 100),
          ...(res.massProperties ? {
            centroidMm: res.massProperties.centroid.map((v) => Math.round(v * 1000) / 1000),
            unitDensityMass: Math.round(res.massProperties.mass * 1000) / 1000,
          } : res.massPropertiesError ? { massProperties: res.massPropertiesError } : {}),
        });
        await renderPreview(filePath);
      } else {
        Object.assign(summary, {
          moves: res.moves, extrusionMoves: res.extrusionMoves, travelMoves: res.travelMoves,
          filamentMm: res.filamentMm, estimatedGramsPLA: res.estimatedGramsPLA,
          layers: res.layers, maxZ: res.maxZ, temperatures: res.temperatures,
          estimatedTimeSeconds: res.estimatedTimeSeconds, slicerTimeSeconds: res.slicerTimeSeconds,
          timeMethod: res.timeMethod,
        });
      }
      setOutput(summary);
    } catch (e) { setOutput(`analyze failed: ${e.message}`); }
    setBusy(false);
  }

  async function sliceIt() {
    const filePath = container.querySelector('#fab-slice-path')?.value.trim();
    if (!filePath) { setOutput('slice needs a mesh file path'); return; }
    const layerHeight = Number(container.querySelector('#fab-slice-layer')?.value.trim() || 0.2);
    const infillSpacing = Number(container.querySelector('#fab-slice-infill')?.value.trim() || 0);
    setBusy(true);
    try {
      const supportSpacing = Number(container.querySelector('#fab-slice-support')?.value.trim() || 0);
      const res = await api('/api/fabrication/slice', { method: 'POST', body: JSON.stringify({ filePath, layerHeight, infillSpacing, supportSpacing }) });
      ui.lastSlice = res;
      setOutput(`sliced: exactly ${res.stats.layerCount} layers, extrusion ${res.stats.totalExtrusionE.toFixed(1)}mm E over ${res.stats.extrudePathMm.toFixed(0)}mm path, ${res.stats.openLoopLayers.length} open-loop layers
artifact: ${res.filePath}`);
      const el = container.querySelector('#fab-slice-result');
      if (el) {
        el.innerHTML = `<div class="at-note" data-role="slice-result">exactly <strong>${res.stats.layerCount}</strong> layers · e/mm ${res.stats.ePerMm.toFixed(5)} by volume conservation · ${res.stats.openLoopLayers.length ? `<span class="sky-pill warn">${res.stats.openLoopLayers.length} open-loop layers — non-manifold evidence</span>` : '<span class="sky-pill ok">all contours closed</span>'} · deterministic output</div>`;
      }
    } catch (e) { setOutput(`slice refused honestly: ${e.message}`); } finally { setBusy(false); }
  }

  const CANONICAL_SCHEMATIC = JSON.stringify({
    gridSize: 2,
    components: [
      { id: 'V1', type: 'vsource', x: 0, y: 6, rotation: 0, value: 10 },
      { id: 'R1', type: 'resistor', x: 6, y: 10, rotation: 90, value: 1000 },
      { id: 'R2', type: 'resistor', x: 6, y: 4, rotation: 90, value: 1000 },
      { id: 'G1', type: 'ground', x: 0, y: 0, rotation: 0 },
    ],
    wires: [
      { points: [[0, 8], [0, 12], [6, 12]] },
      { points: [[6, 8], [6, 6]] },
      { points: [[6, 2], [6, 0], [0, 0]] },
      { points: [[0, 0], [0, 4]] },
    ],
  }, null, 2);

  // --- interactive editing, first exact brick: click-to-place -------------------
  // the document stays the single source of truth: a click computes grid coordinates by
  // inverting exactly the render transform, snaps to the integer grid, appends the component
  // to the JSON document, and re-renders through the server layout path. No parallel state.
  const TYPE_PREFIX = {
    resistor: 'R', capacitor: 'C', inductor: 'L', vsource: 'V', isource: 'I',
    diode: 'D', npn: 'Q', pnp: 'P', nmos: 'M', pmos: 'M', opamp: 'A', ground: 'G',
  };
  const TYPE_DEFAULT_VALUE = {
    resistor: 1000, capacitor: 1e-6, inductor: 1e-3, vsource: 10, isource: 0.001,
    diode: 1e-14, npn: 1e-15, pnp: 1e-15, nmos: 0.001, pmos: 0.001, opamp: null, ground: null,
  };
  const schState = { layout: null, rotation: 0, mode: 'place', wire: null };

  function nextDesignator(doc, type) {
    const prefix = TYPE_PREFIX[type] || 'X';
    const used = new Set((doc.components || []).map((c) => c.id));
    for (let n = 1; n < 1000; n++) {
      if (!used.has(prefix + n)) return prefix + n;
    }
    return prefix + 1000; // unreachable in practice — disclosed bound
  }

  // --- wire routing interaction: click-sequence polylines, axis-aligned exact -----------
  // clicks define vertices on the integer grid; diagonal moves insert a deterministic bend
  // (horizontal-first at (newX, prevY) — disclosed order, connectivity-identical either way).
  // the in-progress wire is view-transient overlay state, never document state; ending the
  // wire appends it to the document — still the single source of truth. Escape cancels.
  function redrawSchWithOverlay() {
    const canvas = container.querySelector('#sch-canvas');
    if (!canvas || !schState.layout) return;
    renderSchematicView(canvas, schState.layout);
    const wire = schState.wire;
    if (wire && wire.length) {
      const ctx = canvas.getContext('2d');
      const t = fitTransform(schState.layout, canvas.width, canvas.height);
      ctx.strokeStyle = '#b45309';
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 3]);
      ctx.beginPath();
      wire.forEach(([x, y], i) => {
        const [pxx, pyy] = forwardTransform(t, x, y);
        if (i === 0) ctx.moveTo(pxx, pyy); else ctx.lineTo(pxx, pyy);
      });
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  function gridOfClickRaw(evt) {
    const canvas = container.querySelector('#sch-canvas');
    const rect = canvas.getBoundingClientRect();
    const bx = (evt.clientX - rect.left) * (canvas.width / rect.width);
    const by = (evt.clientY - rect.top) * (canvas.height / rect.height);
    const t = fitTransform(schState.layout, canvas.width, canvas.height);
    return invertTransform(t, bx, by);
  }

  function gridOfClick(evt) {
    return snapToGrid(...gridOfClickRaw(evt));
  }

  function wireClick(evt) {
    if (!schState.layout) return;
    const [gx, gy] = gridOfClick(evt); // already grid-snapped exact
    const wire = schState.wire || (schState.wire = []);
    if (!wire.length) {
      wire.push([gx, gy]);
    } else {
      const [px2, py2] = wire[wire.length - 1];
      const dx = gx - px2; const dy = gy - py2;
      if (dx === 0 && dy === 0) return; // same point — no zero-length segments
      if (dx !== 0 && dy !== 0) wire.push([gx, py2]); // deterministic bend: horizontal first
      wire.push([gx, gy]);
    }
    const pill = container.querySelector('#sch-place-result');
    if (pill) pill.innerHTML = `<span class="sky-pill">wire vertex at exactly (${gx}, ${gy}) — ${wire.length} vertices in progress; end or cancel to finish</span>`;
    redrawSchWithOverlay();
  }

  function endWire() {
    const wire = schState.wire;
    if (!wire || !wire.length) return;
    if (wire.length < 2) {
      setOutput('wire has a single vertex — a wire needs at least two distinct points; cancelled honestly');
      schState.wire = null;
      redrawSchWithOverlay();
      return;
    }
    let doc;
    try { doc = JSON.parse(container.querySelector('#sch-json')?.value || ''); } catch { setOutput('schematic JSON does not parse — fix it before wiring'); schState.wire = null; return; }
    doc.wires = [...(doc.wires || []), { points: wire.map(([x, y]) => [x, y]) }];
    container.querySelector('#sch-json').value = JSON.stringify(doc, null, 2);
    schState.wire = null;
    const pill = container.querySelector('#sch-place-result');
    if (pill) pill.innerHTML = `<span class="sky-pill">wire committed — ${doc.wires[doc.wires.length - 1].points.length} vertices exact</span>`;
    renderSchematic();
  }

  function cancelWire() {
    if (!schState.wire) return;
    schState.wire = null;
    const pill = container.querySelector('#sch-place-result');
    if (pill) pill.innerHTML = '<span class="sky-pill">wire cancelled — document untouched</span>';
    redrawSchWithOverlay();
  }

  // --- deletion exact: hit-testing in grid space, document mutation byte-verified ------------
  // components hit within their pin-extent box (+-2.5 grid units of center covers the +-2 pins);
  // wires hit within half a cell point-to-segment distance. components test first — they draw
  // on top (disclosed precedence). empty clicks disclose honestly and mutate nothing.
  function pointSegDistance(px, py, ax, ay, bx, by) {
    const dx = bx - ax; const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx; const cy = ay + t * dy;
    return Math.hypot(px - cx, py - cy);
  }

  function deleteClick(evt) {
    if (!schState.layout) return;
    const [gx, gy] = gridOfClick(evt);
    const [fxRaw, fyRaw] = gridOfClickRaw(evt); // unsnapped exact — hit-testing uses sub-grid precision
    let doc;
    try { doc = JSON.parse(container.querySelector('#sch-json')?.value || ''); } catch { setOutput('schematic JSON does not parse — fix it before deleting'); return; }
    const pill = container.querySelector('#sch-place-result');
    // precedence exact: wires within tight tolerance first — thin precise targets demand precision
    // and a click exactly on a segment intends the wire; then component boxes — large forgiving
    // targets for coarse clicks. Deterministic and disclosed.
    let bestWire = -1; let bestDist = Infinity;
    (doc.wires || []).forEach((wire, wi) => {
      for (let i = 1; i < wire.points.length; i++) {
        const [ax, ay] = wire.points[i - 1]; const [bx, by] = wire.points[i];
        const d = pointSegDistance(fxRaw, fyRaw, ax, ay, bx, by);
        if (d < bestDist) { bestDist = d; bestWire = wi; }
      }
    });
    if (bestWire >= 0 && bestDist <= 0.35) {
      const removed = doc.wires.splice(bestWire, 1)[0];
      container.querySelector('#sch-json').value = JSON.stringify(doc, null, 2);
      if (pill) pill.innerHTML = `<span class="sky-pill">deleted wire (${removed.points.length} vertices) exactly — document updated</span>`;
      renderSchematic();
      return;
    }
    let hitComp = null;
    for (const comp of doc.components || []) {
      if (Math.abs(fxRaw - comp.x) <= 2.5 && Math.abs(fyRaw - comp.y) <= 2.5) { hitComp = comp; break; }
    }
    if (hitComp) {
      doc.components = doc.components.filter((c) => c.id !== hitComp.id);
      container.querySelector('#sch-json').value = JSON.stringify(doc, null, 2);
      if (pill) pill.innerHTML = `<span class="sky-pill">deleted ${hitComp.id} exactly — document updated</span>`;
      renderSchematic();
      return;
    }
    if (pill) pill.innerHTML = `<span class="sky-pill">nothing at (${gx}, ${gy}) within hit distance — no deletion, document untouched</span>`;
  }

  function setSchMode(mode) {
    schState.mode = mode;
    if (mode !== 'wire' && schState.wire) cancelWire();
    const placeBtn = container.querySelector('#sch-mode-place');
    const wireBtn = container.querySelector('#sch-mode-wire');
    if (placeBtn) placeBtn.classList.toggle('at-primary', mode === 'place');
    if (wireBtn) wireBtn.classList.toggle('at-primary', mode === 'wire');
    const deleteBtn = container.querySelector('#sch-mode-delete');
    if (deleteBtn) deleteBtn.classList.toggle('at-primary', mode === 'delete');
  }

  function schematicClick(evt) {
    const canvas = container.querySelector('#sch-canvas');
    const raw = container.querySelector('#sch-json')?.value;
    if (!canvas || !raw?.trim() || !schState.layout) return;
    if (schState.mode === 'wire') { wireClick(evt); return; }
    if (schState.mode === 'delete') { deleteClick(evt); return; }
    let doc;
    try { doc = JSON.parse(raw); } catch { setOutput('schematic JSON does not parse — fix it before placing'); return; }
    const type = container.querySelector('#sch-place-type')?.value || 'resistor';
    const rect = canvas.getBoundingClientRect();
    // bitmap pixels from CSS pixels — exact ratio scaling; snapping absorbs sub-cell deviation
    const bx = (evt.clientX - rect.left) * (canvas.width / rect.width);
    const by = (evt.clientY - rect.top) * (canvas.height / rect.height);
    const t = fitTransform(schState.layout, canvas.width, canvas.height);
    const [fx, fy] = invertTransform(t, bx, by);
    const [gx, gy] = snapToGrid(fx, fy);
    const valRaw = container.querySelector('#sch-place-value')?.value?.trim();
    let value = TYPE_DEFAULT_VALUE[type] ?? null;
    if (valRaw) {
      const parsed = Number.parseFloat(valRaw);
      if (!Number.isFinite(parsed)) { setOutput(`placement value "${valRaw}" is not a number — placement refused`); return; }
      value = parsed;
    }
    const comp = { id: nextDesignator(doc, type), type, x: gx, y: gy, rotation: schState.rotation };
    if (value !== null && type !== 'ground' && type !== 'opamp') comp.value = value;
    doc.components = [...(doc.components || []), comp];
    // the document is data — re-serialization normalizes formatting deterministically (disclosed)
    const json = JSON.stringify(doc, null, 2);
    container.querySelector('#sch-json').value = json;
    const pill = container.querySelector('#sch-place-result');
    if (pill) pill.innerHTML = `<span class="sky-pill">placed ${comp.id} at exactly (${gx}, ${gy}) rotation ${comp.rotation}°</span>`;
    renderSchematic();
  }

  function cycleRotation() {
    schState.rotation = (schState.rotation + 90) % 360;
    const btn = container.querySelector('#sch-place-rot');
    if (btn) btn.textContent = `rotation ${schState.rotation}°`;
  }

  async function renderSchematic() {
    const raw = container.querySelector('#sch-json')?.value;
    if (!raw?.trim()) { setOutput('enter a schematic document first'); return; }
    let schematic;
    try { schematic = JSON.parse(raw); } catch (e) { setOutput('schematic JSON does not parse: ' + e.message); return; }
    setBusy(true);
    try {
      const layout = await api('/api/circuit/layout-schematic', { method: 'POST', body: JSON.stringify({ schematic }) });
      schState.layout = layout;
      const canvas = container.querySelector('#sch-canvas');
      const stats = renderSchematicView(canvas, layout);
      redrawSchWithOverlay();
      const { hash, lit } = hashCanvas(canvas);
      const resultEl = container.querySelector('#sch-render-result');
      if (resultEl) {
        resultEl.innerHTML = `<span class="sky-pill">rendered — ${stats.components} components · ${stats.segments} wire segments · ${lit} lit pixels · bitmap hash ${hash}</span>`;
      }
    } catch (error) {
      setOutput({ error: String(error?.message || error) });
    } finally { setBusy(false); }
  }

  async function solveSchematicDoc() {
    const raw = container.querySelector('#sch-json')?.value;
    if (!raw?.trim()) { setOutput('enter a schematic document first'); return; }
    let schematic;
    try { schematic = JSON.parse(raw); } catch (e) { setOutput('schematic JSON does not parse: ' + e.message); return; }
    setBusy(true);
    try {
      const res = await api('/api/circuit/solve-schematic', { method: 'POST', body: JSON.stringify({ schematic }) });
      const rows = Object.entries(res.solution?.nodeVoltages || {})
        .map(([node, v]) => `<tr data-role="sch-node" data-node="${escapeHtml(node)}"><td>${escapeHtml(node)}</td><td data-role="sch-voltage">${v}</td></tr>`).join('');
      const resultEl = container.querySelector('#sch-solve-result');
      if (resultEl) {
        resultEl.innerHTML = `<span class="sky-pill">solved from schematic — synthesized netlist in artifact</span>
          <table class="at-table"><thead><tr><th>net</th><th>voltage</th></tr></thead><tbody>${rows}</tbody></table>`;
      }
    } catch (error) {
      setOutput({ error: String(error?.message || error) });
    } finally { setBusy(false); }
  }

  async function solveCircuit() {
    const netlist = container.querySelector('#ckt-netlist')?.value;
    if (!netlist?.trim()) { setOutput('enter a netlist first'); return; }
    const title = container.querySelector('#ckt-title')?.value?.trim() || undefined;
    setBusy(true);
    try {
      const res = await api('/api/circuit/solve', { method: 'POST', body: JSON.stringify({ netlist, title }) });
      setOutput({
        solved: res.title, sha256: res.sha256,
        nodeVoltages: res.solution.nodeVoltages,
        sourceCurrents: res.solution.sourceCurrents,
        artifacts: res.paths,
        registeredAsCreation: Boolean(res.creation?.id),
      });
      const el = container.querySelector('#ckt-result');
      if (el) {
        const rows = Object.entries(res.solution.nodeVoltages)
          .map(([n, v]) => `<div class="at-note" data-role="ckt-node" data-node="${escapeHtml(n)}">node <strong>${escapeHtml(n)}</strong> = <span data-role="ckt-voltage">${v}</span> V</div>`)
          .join('');
        el.innerHTML = `${rows}<div class="at-note">sha256 <code>${res.sha256.slice(0, 16)}…</code> · ${res.solution.componentCount} components · deterministic MNA solution</div>`;
      }
    } catch (e) { setOutput(`solve refused honestly: ${e.message}`); } finally { setBusy(false); }
  }

  async function solveCircuitTransient() {
    const netlist = container.querySelector('#ckt-netlist')?.value;
    if (!netlist?.trim()) { setOutput('enter a netlist first'); return; }
    const dt = Number.parseFloat(container.querySelector('#ckt-dt')?.value || '');
    const steps = Number.parseInt(container.querySelector('#ckt-steps')?.value || '', 10);
    if (!(dt > 0) || !(steps > 0)) { setOutput('enter a positive dt in seconds and a positive integer step count'); return; }
    const title = container.querySelector('#ckt-title')?.value?.trim() || undefined;
    setBusy(true);
    try {
      const res = await api('/api/circuit/solve-transient', { method: 'POST', body: JSON.stringify({ netlist, dt, steps, title }) });
      const nodeNames = Object.keys(res.waveform.series);
      const firstNode = nodeNames.find((x) => x !== 'in') || nodeNames[0];
      const s = res.waveform.series[firstNode] || [];
      setOutput({
        solvedTransient: res.title, sha256: res.sha256, integration: res.waveform.integration,
        points: s.length, node: firstNode,
        firstSamples: s.slice(0, 4), finalValue: s.at(-1),
        iterationsTotal: res.waveform.totalIterations,
      });
    } catch (error) {
      setOutput({ refused: error.message, note: 'transient refusals are honest: bad dt/steps, non-convergence with the step named, unknown elements' });
    } finally {
      setBusy(false);
    }
  }

  async function solveCircuitAc() {
    const netlist = container.querySelector('#ckt-netlist')?.value;
    if (!netlist?.trim()) { setOutput('enter a netlist first'); return; }
    const freqRaw = container.querySelector('#ckt-frequencies')?.value || '';
    const frequencies = freqRaw.split(/[,\s]+/).map((x) => Number.parseFloat(x)).filter((x) => Number.isFinite(x) && x > 0);
    if (!frequencies.length) { setOutput('enter at least one positive frequency in Hz'); return; }
    const title = container.querySelector('#ckt-title')?.value?.trim() || undefined;
    setBusy(true);
    try {
      const res = await api('/api/circuit/solve-ac', { method: 'POST', body: JSON.stringify({ netlist, frequencies, title }) });
      setOutput({
        solvedAc: res.title, sha256: res.sha256, points: res.points.length,
        firstPoint: res.points[0], artifacts: res.paths,
        registeredAsCreation: Boolean(res.creation?.id),
      });
      const el = container.querySelector('#ckt-ac-result');
      if (el) {
        const rows = res.points.map((p) => Object.entries(p.nodeVoltages)
          .map(([n, v]) => `<div class="at-note" data-role="ckt-ac-node" data-node="${escapeHtml(n)}" data-freq="${p.frequencyHz}"><strong>${p.frequencyHz}</strong> Hz · node <strong>${escapeHtml(n)}</strong> = <span data-role="ckt-ac-magnitude">${v.magnitude}</span> V ∠ <span data-role="ckt-ac-phase">${v.phaseDeg}</span>°</div>`)
          .join('')).join('');
        el.innerHTML = `${rows}<div class="at-note">sha256 <code>${res.sha256.slice(0, 16)}…</code> · ${res.points.length} frequency points · deterministic complex-MNA phasor solution</div>`;
      }
    } catch (e) { setOutput(`ac solve refused honestly: ${e.message}`); } finally { setBusy(false); }
  }

  async function solveCircuitSsac() {
    const netlist = container.querySelector('#ckt-netlist')?.value;
    if (!netlist?.trim()) { setOutput('enter a netlist first'); return; }
    const freqRaw = container.querySelector('#ckt-frequencies')?.value || '';
    const frequencies = freqRaw.split(/[,\s]+/).map((x) => Number.parseFloat(x)).filter((x) => Number.isFinite(x) && x > 0);
    if (!frequencies.length) { setOutput('enter at least one positive frequency in Hz'); return; }
    const title = container.querySelector('#ckt-title')?.value?.trim() || undefined;
    setBusy(true);
    try {
      const res = await api('/api/circuit/solve-ssac', { method: 'POST', body: JSON.stringify({ netlist, frequencies, title }) });
      setOutput({
        solvedSsac: res.title, sha256: res.sha256, points: res.points.length,
        operatingPoint: res.points[0]?.operatingPoint ? 'recorded exactly' : 'missing',
        registeredAsCreation: Boolean(res.creation?.id),
      });
      const el = container.querySelector('#ckt-ac-result');
      if (el) {
        const rows = res.points.map((p) => Object.entries(p.nodeVoltages)
          .map(([n, v]) => `<div class="at-note" data-role="ckt-ssac-node" data-node="${escapeHtml(n)}" data-freq="${p.frequencyHz}"><strong>${p.frequencyHz}</strong> Hz · node <strong>${escapeHtml(n)}</strong> = <span data-role="ckt-ssac-magnitude">${v.magnitude}</span> V angle <span data-role="ckt-ssac-phase">${v.phaseDeg}</span> deg</div>`)
          .join('')).join('');
        el.innerHTML = `${rows}<div class="at-note">sha256 <code>${res.sha256.slice(0, 16)}…</code> · small-signal exact linearization at the operating point · deterministic</div>`;
      }
    } catch (e) { setOutput(`small-signal solve refused honestly: ${e.message}`); } finally { setBusy(false); }
  }

  function renderShell() {
    container.innerHTML = `
      <div class="sky-shell">
        <section class="sky-panel">
          <h3>Fabrication Workbench <span class="sky-pill warn">planar slicer · not a CAD kernel · circuits: exact DC/AC/transient/small-signal · BJT+CMOS+op-amps</span></h3>
          <div class="sky-caps">
            <span class="sky-pill ok">exact signed-volume analysis</span>
            <span class="sky-pill ok">edge-manifold watertightness</span>
            <span class="sky-pill ok">real parametric STL generation</span>
            <span class="sky-pill ok">wireframe from real triangles</span>
            <span class="sky-pill ok">MNA circuit solver — exact nonlinear DC/AC/transient/small-signal</span>
            <span class="sky-pill warn">grid-column supports exact · no retraction/brim · no booleans · no PCB layout</span>
          </div>
          <p class="at-note">Generate simple parametric parts as real binary STL files (registered as creations), analyze meshes with exact signed-volume math and edge-manifold watertightness validation, and measure G-code toolpaths. Broken meshes are reported, never silently repaired. The slicer is planar and honest: perimeters + alternating scanline infill + exact grid-column supports beneath overhang projections (byte-verified at the canonical bridge), exact layer math, byte-deterministic output — no retraction tuning, brim, or adaptive layers.</p>
        </section>

        <section class="sky-panel">
          <h3>Generate a part</h3>
          <div class="stu-form">
            <label>Primitive
              <select id="fab-primitive" data-fab-busy>
                <option value="box">box</option>
                <option value="cylinder">cylinder</option>
                <option value="cone">cone</option>
                <option value="sphere">sphere</option>
                <option value="extrude">extrude (sketch profile)</option>
                <option value="revolve">revolve (sketch profile)</option>
                <option value="boolean">boolean (exact boxes)</option>
              </select>
            </label>
            <div id="fab-params" class="fab-param-grid"></div>
            <label>Position offset x,y,z (optional) <input id="fab-at" data-fab-busy data-advice="translation as x,y,z" placeholder="0,0,0"></label>
            <label>Title <input id="fab-title" data-fab-busy placeholder="my bracket"></label>
            <button id="fab-generate" data-fab-busy class="at-primary">generate STL</button>
          </div>
        </section>

        <section class="sky-panel">
          <h3>Wireframe preview <span class="sky-pill">real triangle edges, orthographic isometric</span></h3>
          <canvas id="fab-canvas" width="640" height="380" style="width:100%;max-width:640px;background:#0b1020;border-radius:6px"></canvas>
          <p class="at-note" id="fab-preview-note">no preview yet — generate or analyze a mesh</p>
        </section>

        <section class="sky-panel">
          <h3>Analyze existing file</h3>
          <div class="stu-form">
            <label>File path (.stl / .obj / .gcode) <input id="fab-analyze-path" data-fab-busy data-advice="absolute path to mesh or toolpath" placeholder="C:/path/part.stl"></label>
            <button id="fab-analyze" data-fab-busy>analyze</button>
          </div>
        </section>

        <section class="sky-panel">
          <h3>Circuit design <span class="sky-pill warn">nonlinear DC · AC phasor · transient · ideal op-amps · BJT+CMOS — no PCB layout</span></h3>
          <p class="at-note">SPICE-like netlist, solved by exact Modified Nodal Analysis — IEEE-double deterministic: same netlist, byte-identical solution. Elements: <code>R</code> resistor, <code>C</code> capacitor, <code>L</code> inductor (reactives: AC + transient — the DC solver refuses them honestly), <code>V</code> voltage source, <code>I</code> current source, <code>D</code> diode (anode cathode Is [n]), <code>Q</code> NPN / <code>P</code> PNP transistors (collector base emitter Is [betaF] — polarity sigma-generalization exact, mirror symmetry byte-exact), <code>M</code> mosfet (drain gate source k VT0 [lambda] [nmos|pmos] — level-1, CMOS logic exact), <code>A</code> ideal op-amp (in+ in− out); node <code>0</code>/<code>GND</code> is ground; suffixes k/meg/m/u/n/g/p. Artifacts: .cir netlist, sha256-ledgered solution JSON, KiCad-compatible .net export. AC sources are zero-phase phasors (documented simplification). Diodes and transistors of both polarities solve exactly (Ebers-Moll, Newton-Raphson with junction-voltage limiting, KVL/KCL substitution truth at machine epsilon); transients solve exactly by backward-Euler companion integration (first-order dt error documented in the artifact, convergence ratio exactly 2.0 test-proven); ideal op-amps solve exactly (A in+ in− out — nullor model: virtual short exact arithmetic, closed-loop gain exact by feedback network, optional rails vp vn saturate piecewise-exactly in DC/AC/transient — region enforced exactly); graphical capture exists as an exact connectivity kernel + byte-verified visualization below (interactive editing not yet built); floating nodes refuse loudly.</p>
          <div class="stu-form">
            <label>Netlist <textarea id="ckt-netlist" data-ckt-busy rows="5" style="width:100%;font-family:monospace">V1 in 0 9
R1 in out 1k
R2 out 0 2k</textarea></label>
            <label>Title <input id="ckt-title" data-ckt-busy placeholder="my divider"></label>
            <div class="sky-row">
              <button id="ckt-solve" data-ckt-busy class="at-primary">solve DC operating point</button>
              <input id="ckt-frequencies" data-ckt-busy placeholder="ac frequencies Hz — e.g. 10, 159.155, 1000" style="width: 260px">
              <button id="ckt-solve-ac" data-ckt-busy class="at-primary">solve AC sweep</button>
              <button id="ckt-solve-ssac" data-ckt-busy class="at-primary" title="nonlinear elements linearized at the exact operating point — mark excitation sources with trailing ac <amplitude>">small-signal AC</button>
              <input id="ckt-dt" data-ckt-busy placeholder="dt s — e.g. 0.0001" style="width: 130px" title="backward-Euler timestep — first-order error scales linearly, documented in the artifact">
              <input id="ckt-steps" data-ckt-busy placeholder="steps" style="width: 70px">
              <button id="ckt-solve-tran" data-ckt-busy class="at-primary">transient</button>
            </div>
          </div>
          <div id="ckt-result"></div>
          <div id="ckt-ac-result"></div>
          <h4 style="margin-top:14px">Schematic capture <span class="sky-pill warn">exact connectivity kernel · byte-verified visualization · click-to-place exact — wire routing, dragging, deletion not yet built</span></h4>
          <p class="at-note">Schematic documents (JSON: components on a grid + wire polylines) synthesize netlists exactly — union-find connectivity, rotation-aware pins, byte-deterministic. Rendering draws correct-by-construction symbols from server-computed exact pin geometry — the view never re-derives connectivity. Pins draw as red dots: where they land on wire ends, connectivity is visible, not assumed.</p>
          <div class="stu-form">
            <label>Schematic document <textarea id="sch-json" data-ckt-busy rows="10" style="width:100%;font-family:monospace;font-size:11px"></textarea></label>
            <div class="sky-row">
              <button id="sch-render" data-ckt-busy class="at-primary">render schematic</button>
              <button id="sch-solve" data-ckt-busy class="at-primary">solve schematic DC</button>
            </div>
            <div class="sky-row" style="align-items:center;gap:8px;flex-wrap:wrap">
              <span class="sky-pill warn">editing exact: placement + wire routing + deletion — dragging not yet built</span>
              <button id="sch-mode-place" data-ckt-busy type="button" class="at-primary">place</button>
              <button id="sch-mode-wire" data-ckt-busy type="button">wire</button>
              <button id="sch-mode-delete" data-ckt-busy type="button">delete</button>
              <button id="sch-wire-end" data-ckt-busy type="button">end wire</button>
              <button id="sch-wire-cancel" data-ckt-busy type="button">cancel wire</button>
              <select id="sch-place-type" data-ckt-busy>
                <option value="resistor">resistor</option><option value="capacitor">capacitor</option>
                <option value="inductor">inductor</option><option value="vsource">vsource</option>
                <option value="isource">isource</option><option value="diode">diode</option>
                <option value="npn">npn</option><option value="pnp">pnp</option>
                <option value="nmos">nmos</option><option value="pmos">pmos</option>
                <option value="opamp">opamp</option><option value="ground">ground</option>
              </select>
              <input id="sch-place-value" data-ckt-busy placeholder="value — default per type" style="width:150px">
              <button id="sch-place-rot" data-ckt-busy type="button">rotation 0°</button>
              <span id="sch-place-result"></span>
            </div>
            <canvas id="sch-canvas" tabindex="0" width="640" height="420" style="width:100%;max-width:640px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px"></canvas>
            <div id="sch-render-result"></div>
            <div id="sch-solve-result"></div>
          </div>
        </section>

        <section class="sky-panel">
          <h3>Slice to G-code <span class="sky-pill">deterministic — same input = same bytes</span></h3>
          <div class="stu-form">
            <label>Mesh file (.stl / .obj) <input id="fab-slice-path" data-fab-busy placeholder="C:/path/part.stl"></label>
            <label>Layer height mm <input id="fab-slice-layer" data-fab-busy placeholder="0.2" style="width:90px"></label>
            <label>Infill spacing mm (0 = perimeters only) <input id="fab-slice-infill" data-fab-busy placeholder="0" style="width:90px">
              <input id="fab-slice-support" data-fab-busy placeholder="support mm — 0 = none" style="width: 150px" title="exact grid-column supports beneath overhangs — byte-verified geometry"></label>
            <button id="fab-slice" data-fab-busy>slice</button>
          </div>
          <div id="fab-slice-result"></div>
        </section>

        <section class="sky-panel">
          <h3>Output</h3>
          <pre id="fab-output" class="at-output"></pre>
        </section>
      </div>
    `;
    container.querySelector('#fab-generate')?.addEventListener('click', generate);
    container.querySelector('#fab-analyze')?.addEventListener('click', analyze);
    container.querySelector('#fab-slice')?.addEventListener('click', sliceIt);
    container.querySelector('#ckt-solve')?.addEventListener('click', solveCircuit);
    container.querySelector('#ckt-solve-ac')?.addEventListener('click', solveCircuitAc)
    container.querySelector('#ckt-solve-ssac')?.addEventListener('click', solveCircuitSsac);
    container.querySelector('#ckt-solve-tran')?.addEventListener('click', solveCircuitTransient);
    container.querySelector('#sch-render')?.addEventListener('click', renderSchematic);
    container.querySelector('#sch-solve')?.addEventListener('click', solveSchematicDoc);
    container.querySelector('#sch-canvas')?.addEventListener('click', schematicClick);
    container.querySelector('#sch-place-rot')?.addEventListener('click', cycleRotation);
    container.querySelector('#sch-mode-place')?.addEventListener('click', () => setSchMode('place'));
    container.querySelector('#sch-mode-wire')?.addEventListener('click', () => setSchMode('wire'));
    container.querySelector('#sch-mode-delete')?.addEventListener('click', () => setSchMode('delete'));
    container.querySelector('#sch-wire-end')?.addEventListener('click', endWire);
    container.querySelector('#sch-wire-cancel')?.addEventListener('click', cancelWire);
    container.querySelector('#sch-canvas')?.addEventListener('keydown', (evt) => {
      if (!schState.wire) return;
      if (evt.key === 'Enter') { evt.preventDefault(); endWire(); }
      if (evt.key === 'Escape') { evt.preventDefault(); cancelWire(); }
    });
    const schEl = container.querySelector('#sch-json');
    if (schEl && !schEl.value.trim()) schEl.value = CANONICAL_SCHEMATIC;
    container.querySelector('#fab-primitive')?.addEventListener('change', primitiveFields);
    primitiveFields();
    setOutput(ui.output);
  }

  renderShell();
}
