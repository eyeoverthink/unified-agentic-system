// Timeline Editing surface: tracks rendered proportionally from real compile data —
// clip blocks at true positions and widths, gaps visible as black segments, transition
// overlaps marked. Nothing is a mock layout: the visualization IS the compiler output.
const ui = {
  data: null,
  output: 'Create a timeline, add clips (media asset ids or file paths), compile to check the math, render to a real mp4.',
  selected: null,
  compile: null,
  lastRender: null,
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function renderTimelineHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#tl-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-tl-busy]').forEach((el) => { el.disabled = busy; });
  }

  async function refresh() {
    ui.data = await api('/api/timelines');
    renderList();
    renderTrack();
  }

  function selected() {
    return (ui.data?.timelines || []).find((t) => t.id === ui.selected) || null;
  }

  function renderList() {
    const el = container.querySelector('#tl-list');
    if (!el || !ui.data) return;
    const timelines = ui.data.timelines || [];
    el.innerHTML = timelines.length ? timelines.map((t) => `
      <div class="at-row ${t.id === ui.selected ? 'selected' : ''}" data-tl-id="${escapeHtml(t.id)}">
        <div class="at-row-main"><strong>${escapeHtml(t.title)}</strong>
        <span class="at-dim">${t.width}×${t.height}@${t.fps} · ${t.clips.length} clips</span></div>
        <div class="at-row-sub">
          <button class="ghost small" data-action="select" data-mail-busy>open</button>
          <button class="ghost small" data-action="delete" data-tl-busy>delete</button>
        </div>
      </div>`).join('') : '<div class="at-dim">no timelines yet — create one above</div>';
  }

  // The track visualization: proportional blocks derived from the COMPILE plan,
  // so what you see is exactly what the renderer will do — gaps included.
  function renderTrack() {
    const el = container.querySelector('#tl-track');
    if (!el) return;
    const tl = selected();
    if (!tl) { el.innerHTML = '<div class="at-dim">open a timeline to see its tracks</div>'; return; }
    const plan = ui.compile;
    const total = plan?.videoDurationMs || Math.max(1, ...tl.clips.map((c) => c.positionMs + Math.max(0, (c.outMs ?? 2000) - c.inMs)));
    const px = (ms) => `${Math.max(0.5, (ms / total) * 100).toFixed(2)}%`;
    const left = (ms) => `${((ms / total) * 100).toFixed(2)}%`;

    let videoHtml = '';
    if (plan?.segments?.length) {
      let cursor = 0;
      videoHtml = plan.segments.map((s, i) => {
        // account for xfade overlap pulling the start earlier
        const dur = s.durMs;
        const pos = cursor;
        cursor += dur;
        if (s.kind === 'clip' && i > 0 && plan.segments[i - 1].kind === 'clip' && plan.segments[i - 1].transitionMs > 0) {
          cursor -= plan.segments[i - 1].transitionMs;
        }
        if (s.kind === 'gap') {
          return `<div class="tl-seg tl-gap" style="left:${left(pos)};width:${px(dur)}" title="gap filler: black+silence ${dur}ms"></div>`;
        }
        const trans = s.transitionMs > 0 ? `<span class="tl-trans" title="${s.transitionType || 'fade'} xfade ${s.transitionMs}ms into next">${escapeHtml(s.transitionType || 'fade')} ⟶${s.transitionMs}</span>` : '';
        return `<div class="tl-seg tl-clip" style="left:${left(pos)};width:${px(dur)}" title="${escapeHtml(s.title)} — ${dur}ms at ${s.positionMs}ms">${escapeHtml((s.title || '').slice(0, 18))}${trans}</div>`;
      }).join('');
    } else {
      videoHtml = tl.clips.filter((c) => c.track === 'video').map((c) => {
        const dur = Math.max(1, (c.outMs ?? 2000) - c.inMs);
        return `<div class="tl-seg tl-clip" style="left:${left(c.positionMs)};width:${px(dur)}">${escapeHtml(c.assetRef.slice(0, 18))}</div>`;
      }).join('') || '<div class="at-dim">video track empty</div>';
    }

    const audioHtml = (plan?.audioOverlays || tl.clips.filter((c) => c.track === 'audio').map((c) => ({
      title: c.assetRef, durMs: Math.max(1, (c.outMs ?? 2000) - c.inMs), positionMs: c.positionMs, volume: c.volume,
    }))).map((a) => `<div class="tl-seg tl-audio" style="left:${left(a.positionMs)};width:${px(a.durMs)}" title="${escapeHtml(a.title)} vol ${a.volume}">${escapeHtml((a.title || '').slice(0, 16))}</div>`).join('') || '<div class="at-dim">audio track empty</div>';

    el.innerHTML = `
      <div class="tl-ruler"><span>0s</span><span>${(total / 2000).toFixed(1)}s</span><span>${(total / 1000).toFixed(1)}s</span></div>
      <div class="tl-track-row"><span class="tl-label">V</span><div class="tl-track-lane" data-role="video-lane">${videoHtml}</div></div>
      <div class="tl-track-row"><span class="tl-label">A</span><div class="tl-track-lane">${audioHtml}</div></div>
      ${plan ? `<div class="at-dim small">compiled: ${plan.videoDurationMs}ms — the layout above is the compiler output, not a sketch</div>` : '<div class="at-dim small">compile to see exact positions, gaps and duration math</div>'}`;
  }

  function render() {
    // in-flight form input is operator data — a refresh re-render must not destroy it.
    // Snapshot every input/select value by id before replacing the DOM and restore after.
    // (A refresh that wipes half-typed clip parameters is data loss for a real operator,
    // not a test artifact — the matrix caught exactly this as "asset reference required".)
    const inflight = {};
    container.querySelectorAll('input[id], select[id]').forEach((el) => {
      if (el.value) inflight[el.id] = el.value;
    });
    container.innerHTML = `
          <div class="sky-row">
            <input id="tl-title" placeholder="timeline title" />
            <input id="tl-dims" placeholder="WxH@fps (default 1280x720@30)" style="width: 220px" />
            <button class="primary" data-action="create" data-tl-busy>create</button>
          </div>
          <div id="tl-list" class="at-list"></div>
          <h3>add clip</h3>
          <div class="sky-col">
            <input id="tl-clip-ref" placeholder="media asset id or absolute file path" />
            <div class="sky-row">
              <select id="tl-clip-track"><option value="video">video</option><option value="audio">audio</option><option value="overlay">overlay (PiP)</option><option value="title">title</option></select>
              <input id="tl-clip-pos" placeholder="position ms" style="width: 110px" />
              <input id="tl-clip-in" placeholder="in ms (0)" style="width: 90px" />
              <input id="tl-clip-out" placeholder="out ms (end)" style="width: 100px" />
            </div>
            <div class="sky-row">
              <input id="tl-clip-trans" placeholder="xfade ms (video)" style="width: 140px" />
              <select id="tl-clip-trans-type" data-tl-busy>
                <option value="fade">fade</option>
                <option value="wipeleft">wipeleft</option>
                <option value="wiperight">wiperight</option>
                <option value="wipeup">wipeup</option>
                <option value="wipedown">wipedown</option>
                <option value="slideleft">slideleft</option>
                <option value="slideright">slideright</option>
                <option value="slideup">slideup</option>
                <option value="slidedown">slidedown</option>
                <option value="dissolve">dissolve</option>
                <option value="radial">radial</option>
                <option value="pixelize">pixelize</option>
              </select>
              <input id="tl-clip-cbright" placeholder="brightness ±1" style="width: 100px" title="color correction: brightness [-1,1]" />
              <input id="tl-clip-csat" placeholder="saturation 0-4" style="width: 104px" title="color correction: saturation [0,4] — 0 is grayscale" />
              <input id="tl-clip-vol" placeholder="volume (audio, 1.0)" style="width: 150px" />
              <input id="tl-clip-speed" placeholder="speed (video, 1.0)" style="width: 140px" />
            </div>
            <div class="sky-row">
              <input id="tl-clip-ox" placeholder="overlay x px" style="width: 100px" />
              <input id="tl-clip-oy" placeholder="overlay y px" style="width: 100px" />
              <input id="tl-clip-text" placeholder="title text (title track)" style="width: 220px" />
              <button class="primary" data-action="add-clip" data-tl-busy>add clip</button>
            </div>
          </div>
        </div>
        <div class="panel">
          <h3>tracks</h3>
          <div id="tl-track"></div>
          <div class="sky-row">
            <button class="primary" data-action="compile" data-tl-busy>compile</button>
            <button class="primary" data-action="render" data-tl-busy>render mp4</button>
          </div>
          <div id="tl-render-out">${ui.lastRender ? `<div class="credential-once" data-role="render-result"><strong>rendered asset:</strong> ${escapeHtml(ui.lastRender.outputAsset?.id || '?')} — ${(ui.lastRender.probe.bytes / 1024).toFixed(0)} KiB, probe-verified, duration math ${ui.lastRender.durationMath.honest ? 'honest' : 'DISHONEST — investigate'}</div>` : ''}</div>
        </div>
        <div class="panel wide">
          <h3>output</h3>
          <pre class="output" id="tl-output">${escapeHtml(ui.output)}</pre>
          <p class="boundary" data-role="boundary">honest boundary: main video track with per-clip speed ramps, PiP overlay windows, drawtext titles, one audio mix track, typed transitions (xfade subset) and per-clip color correction (brightness/saturation, pixel-proven) — no effects beyond eq grading, no keyframes, no live preview scrubbing, overlay audio does not mix. gaps are auto-filled with black+silence and shown in the layout. every render stores the exact ffmpeg argv and the compiler's duration math next to the probe measurement — the render is judged, not assumed.</p>
        </div>
      </div>`;

    for (const [id, value] of Object.entries(inflight)) {
      const el = container.querySelector(`#${CSS.escape(id)}`);
      if (el && !el.value) el.value = value;
    }

    container.querySelector('[data-action="create"]')?.addEventListener('click', async () => {
      const title = container.querySelector('#tl-title').value.trim();
      if (!title) { setOutput('title required'); return; }
      const dims = container.querySelector('#tl-dims').value.trim();
      let width = 1280, height = 720, fps = 30;
      const m = dims.match(/^(\d+)\s*x\s*(\d+)(?:\s*@\s*(\d+))?/);
      if (m) { width = Number(m[1]); height = Number(m[2]); fps = m[3] ? Number(m[3]) : 30; }
      setBusy(true);
      try {
        const tl = await api('/api/timelines', { method: 'POST', body: JSON.stringify({ title, width, height, fps }) });
        ui.selected = tl.id;
        setOutput(`timeline "${tl.title}" created — ${width}x${height}@${fps}`);
        await refresh();
      } catch (e) { setOutput(`create refused: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('[data-action="add-clip"]')?.addEventListener('click', async () => {
      if (!ui.selected) { setOutput('open a timeline first'); return; }
      const num = (id, fallback) => {
        const v = container.querySelector(id).value.trim();
        if (!v) return fallback;
        const n = Number(v);
        if (!Number.isFinite(n)) throw new Error(`${id} must be a number`);
        return n;
      };
      try {
        const body = {
          track: container.querySelector('#tl-clip-track').value,
          assetRef: container.querySelector('#tl-clip-ref').value.trim(),
          positionMs: num('#tl-clip-pos', 0),
          inMs: num('#tl-clip-in', 0),
          outMs: num('#tl-clip-out', null),
          transitionMs: num('#tl-clip-trans', 0),
          transitionType: container.querySelector('#tl-clip-trans-type')?.value || 'fade',
          color: (() => {
            const b = container.querySelector('#tl-clip-cbright')?.value.trim();
            const s = container.querySelector('#tl-clip-csat')?.value.trim();
            const c = {};
            if (b !== '') c.brightness = Number(b);
            if (s !== '') c.saturation = Number(s);
            return Object.keys(c).length ? c : undefined;
          })(),
          volume: num('#tl-clip-vol', 1.0),
          speed: num('#tl-clip-speed', 1.0),
        };
        const ox = container.querySelector('#tl-clip-ox').value.trim();
        const oy = container.querySelector('#tl-clip-oy').value.trim();
        if (ox !== '') body.overlayX = Number(ox);
        if (oy !== '') body.overlayY = Number(oy);
        const titleText = container.querySelector('#tl-clip-text').value.trim();
        if (titleText) body.titleText = titleText;
        if (body.track !== 'title' && !body.assetRef) { setOutput('asset reference required'); return; }
        setBusy(true);
        await api(`/api/timelines/${ui.selected}/clips`, { method: 'POST', body: JSON.stringify(body) });
        ui.compile = null;
        setOutput('clip added — compile to update the exact layout');
        await refresh();
      } catch (e) { setOutput(`add clip refused: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('[data-action="compile"]')?.addEventListener('click', async () => {
      if (!ui.selected) { setOutput('open a timeline first'); return; }
      setBusy(true);
      try {
        const res = await api(`/api/timelines/${ui.selected}/compile`, { method: 'POST', body: '{}' });
        ui.compile = res;
        setOutput(res);
        renderTrack();
      } catch (e) {
        ui.compile = null;
        setOutput(`compile refused honestly: ${e.message}`);
        renderTrack();
      } finally { setBusy(false); }
    });

    container.querySelector('[data-action="render"]')?.addEventListener('click', async () => {
      if (!ui.selected) { setOutput('open a timeline first'); return; }
      setBusy(true);
      setOutput('rendering — synchronous ffmpeg filter_complex compile+encode, this waits…');
      try {
        const res = await api(`/api/timelines/${ui.selected}/render`, { method: 'POST', body: '{}' });
        ui.lastRender = res;
        const dm = res.durationMath;
        setOutput(`render complete: ${res.probe.durationMs}ms probed vs ${dm.expectedMs}ms compiled (delta ${dm.deltaMs}ms — ${dm.honest ? 'within tolerance, honest' : 'OUTSIDE TOLERANCE'})\n\nargv:\n${res.argv.join(' ')}`);
        render();
        renderList();
        renderTrack();
      } catch (e) { setOutput(`render failed honestly: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('#tl-list')?.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-action]');
      if (!btn) return;
      const row = ev.target.closest('[data-tl-id]');
      if (!row) return;
      if (btn.dataset.action === 'select') {
        ui.selected = row.dataset.tlId;
        ui.compile = null;
        renderList();
        renderTrack();
      } else if (btn.dataset.action === 'delete') {
        setBusy(true);
        try {
          const res = await api(`/api/timelines/${row.dataset.tlId}/delete`, { method: 'POST', body: '{}' });
          if (ui.selected === row.dataset.tlId) { ui.selected = null; ui.compile = null; }
          setOutput(`timeline "${res.deleted}" deleted`);
          await refresh();
        } catch (e) { setOutput(`delete failed: ${e.message}`); } finally { setBusy(false); }
      }
    });
  }

  render();
  renderList();
  renderTrack();
  refresh().catch((e) => setOutput(`load failed: ${e.message}`));
  onRefresh?.(() => refresh().catch(() => {}));
}
