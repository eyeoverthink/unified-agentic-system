// Capture Studio surface: scenes, live recording, probe-verified output — with the honest
// architecture visible: post-capture encoding, no streaming, no audio, measured frame timing.
const ui = {
  data: null,
  output: 'Studio ready. Compose a scene from sources — browser pages, consented desktop regions, images, text — then record. Frames capture live and encode at stop.',
  busy: false,
  recording: null,
  previewTimer: null,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function renderStudioHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#stu-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-stu-busy]').forEach((el) => { el.disabled = busy; });
  }

  async function refresh() {
    ui.data = await api('/api/studio');
    renderScenes();
    renderRecordings();
    renderCaps();
  }

  function renderCaps() {
    const el = container.querySelector('#stu-caps');
    if (!el || !ui.data) return;
    const ff = ui.data.ffmpeg || {};
    el.innerHTML = `
      <span class="sky-pill ${ff.ok ? 'ok' : 'warn'}">ffmpeg ${ff.ok ? escapeHtml(ff.version) : 'NOT FOUND — recording refuses'}</span>
      <span class="sky-pill warn">post-capture encoding — no live stream</span>
      <span class="sky-pill warn">silent video — no audio in v1</span>
      <span class="sky-pill ok">measured per-frame timing</span>
    `;
  }

  function renderScenes() {
    const el = container.querySelector('#stu-scenes');
    if (!el || !ui.data) return;
    const scenes = ui.data.scenes || [];
    const active = new Set(ui.data.active || []);
    el.innerHTML = scenes.length ? scenes.map((s) => {
      const rec = ui.data.recordings.find((r) => r.scene_id === s.id && (r.status === 'recording' || r.status === 'encoding'));
      return `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(s.name)}</strong>
          <span class="at-meta">${s.width}×${s.height} · target ${s.fps}fps · ${s.sources.length} source${s.sources.length === 1 ? '' : 's'}: ${s.sources.map((x) => escapeHtml(x.kind)).join(' + ')}</span>
        </div>
        <div class="at-row-actions">
          ${rec
            ? `<button data-stu-busy data-stop="${escapeHtml(rec.id)}" class="warn">${rec.status === 'encoding' ? 'encoding…' : 'stop + encode'}</button>`
            : `<button data-stu-busy data-record="${escapeHtml(s.id)}" class="at-primary">record</button>`}
          <button data-stu-busy data-delete="${escapeHtml(s.id)}">delete</button>
        </div>
      </div>`;
    }).join('') : '<div class="at-empty">No scenes yet. Compose one below.</div>';

    el.querySelectorAll('[data-record]').forEach((btn) => btn.addEventListener('click', async () => {
      setBusy(true);
      try {
        const res = await api('/api/studio/record', { method: 'POST', body: JSON.stringify({ sceneId: btn.dataset.record }) });
        ui.recording = res.recording.id;
        setOutput({ recording: res.recording.id, note: 'capturing live — frames land on disk now; encoding happens when you stop' });
        startPreviewLoop();
      } catch (e) { setOutput(`Record failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
    el.querySelectorAll('[data-stop]').forEach((btn) => btn.addEventListener('click', async () => {
      setBusy(true);
      stopPreviewLoop();
      try {
        const res = await api('/api/studio/stop', { method: 'POST', body: JSON.stringify({ recordingId: btn.dataset.stop }) });
        ui.recording = null;
        const p = JSON.parse(res.recording.probe_json || '{}');
        setOutput({
          status: res.recording.status, bytes: res.recording.bytes, durationMs: res.recording.duration_ms,
          framesCaptured: res.recording.frames_captured, codec: p.videoCodec, resolution: `${p.width}×${p.height}`,
          outputFrames: p.frames, audio: p.audioHonesty, sha256: res.recording.sha256?.slice(0, 16),
        });
      } catch (e) { setOutput(`Stop/encode failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
    el.querySelectorAll('[data-delete]').forEach((btn) => btn.addEventListener('click', async () => {
      setBusy(true);
      try {
        await api(`/api/studio/scenes/${encodeURIComponent(btn.dataset.delete)}/delete`, { method: 'POST', body: '{}' });
        setOutput({ deleted: btn.dataset.delete });
      } catch (e) { setOutput(`Delete failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
  }

  function renderRecordings() {
    const el = container.querySelector('#stu-recordings');
    if (!el || !ui.data) return;
    const recs = ui.data.recordings || [];
    el.innerHTML = recs.length ? recs.map((r) => {
      const p = (() => { try { return JSON.parse(r.probe_json || '{}'); } catch { return {}; } })();
      return `
      <div class="at-row">
        <div class="at-row-main">
          <span class="sky-pill ${r.status === 'done' ? 'ok' : r.status === 'failed' ? 'warn' : ''}">${escapeHtml(r.status)}</span>
          <strong>${escapeHtml(r.id.slice(0, 16))}</strong>
          ${r.status === 'done' ? `<span class="at-meta">${(r.bytes / 1024).toFixed(0)} KB · ${(r.duration_ms / 1000).toFixed(1)}s · ${escapeHtml(p.videoCodec || '?')} ${p.width || '?'}×${p.height || '?'} · ${r.frames_captured} captured/${p.frames || '?'} output frames · silent by design</span>` : ''}
          ${r.error ? `<span class="at-meta warn-text">${escapeHtml(r.error)}</span>` : ''}
        </div>
        ${r.status === 'done' ? `<div class="at-row-actions"><a class="stu-dl" href="/api/studio/recording-file/${encodeURIComponent(r.id)}" download="${escapeHtml(r.id)}.mp4">download mp4</a></div>` : ''}
      </div>`;
    }).join('') : '<div class="at-empty">No recordings yet.</div>';
  }

  function startPreviewLoop() {
    stopPreviewLoop();
    ui.previewTimer = setInterval(async () => {
      if (!ui.recording) return stopPreviewLoop();
      try {
        const data = await api(`/api/studio/preview/${encodeURIComponent(ui.recording)}`);
        const el = container.querySelector('#stu-live');
        if (el) {
          el.innerHTML = data.sources.map((s) => `
            <div class="stu-src">
              <div class="stu-src-head">
                <span class="sky-pill">${escapeHtml(s.kind)}</span>
                <span class="at-meta">${s.frames} frames${s.framesDropped ? ` · ${s.framesDropped} dropped (dimension mismatch — encode-poison, never content)` : ''}</span>
              </div>
              ${s.lastFile ? `<img class="stu-thumb" src="/api/studio/preview-frame/${encodeURIComponent(ui.recording)}/${s.index}?t=${Date.now()}" alt="live ${escapeHtml(s.kind)} frame">` : '<div class="at-empty">waiting for first frame…</div>'}
            </div>`).join('');
        }
      } catch { /* preview is best-effort; the recording itself is what matters */ }
      refresh().catch(() => {});
    }, 1500);
  }

  function stopPreviewLoop() {
    if (ui.previewTimer) clearInterval(ui.previewTimer);
    ui.previewTimer = null;
    const el = container.querySelector('#stu-live');
    if (el) el.innerHTML = '';
  }

  async function createScene() {
    const name = container.querySelector('#stu-name')?.value?.trim();
    const url = container.querySelector('#stu-url')?.value?.trim();
    const overlay = container.querySelector('#stu-overlay')?.value?.trim();
    if (!name) { setOutput('Name the scene first.'); return; }
    if (!url || !/^https?:\/\//i.test(url)) { setOutput('Browser source URL must be http(s) — capture is real, so the page must exist.'); return; }
    const sources = [{ kind: 'browser', url, x: 0, y: 0, width: 960, height: 540 }];
    if (overlay) sources.push({ kind: 'text', text: overlay, x: 20, y: 490, width: 900, height: 44, fontSize: 30, color: '#ffcc00' });
    setBusy(true);
    try {
      const res = await api('/api/studio/scenes', {
        method: 'POST',
        body: JSON.stringify({ name, width: 960, height: 540, fps: 10, sources }),
      });
      setOutput({ scene: res.scene.id, note: 'scene composed — record it when ready. encoding is post-capture, honest per-frame timing' });
    } catch (e) { setOutput(`Scene failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  function renderShell() {
    container.innerHTML = `
      <div class="sky-shell">
        <section class="sky-panel">
          <h3>Capture Studio <span class="sky-pill warn">post-capture encoding · no streaming · no audio</span></h3>
          <div id="stu-caps" class="sky-caps"></div>
          <p class="at-note">OBS-like composition on real substrate: browser pages capture through CDP screencast, desktop regions through the consented Windows bridge, images and text composite server-side through ffmpeg's real filter engine. Frame timing uses measured per-frame durations — the video shows what actually happened, when it actually happened. Encoding runs at stop, never live; there is no streaming output and v1 records no audio.</p>
          <div id="stu-live" class="stu-live"></div>
        </section>

        <section class="sky-panel">
          <h3>Scenes</h3>
          <div id="stu-scenes"></div>
        </section>

        <section class="sky-panel">
          <h3>New scene</h3>
          <div class="stu-form">
            <label>Name <input id="stu-name" data-stu-busy data-advice="a short unique scene name" placeholder="my-capture"></label>
            <label>Browser source URL <input id="stu-url" data-stu-busy data-advice="the http(s) page this scene captures" placeholder="http://127.0.0.1:8790/"></label>
            <label>Text overlay (optional) <input id="stu-overlay" data-stu-busy data-advice="overlay text composited onto every frame" placeholder="Vaughn IDE live"></label>
            <button id="stu-create" data-stu-busy class="at-primary">compose scene</button>
            <p class="at-note">Quick composer wires a full-canvas browser source plus optional overlay. Screen-region and image sources — and richer layouts — are available through the studio_create_scene tool and API.</p>
          </div>
        </section>

        <section class="sky-panel">
          <h3>Recordings</h3>
          <div id="stu-recordings"></div>
        </section>

        <section class="sky-panel">
          <h3>Output</h3>
          <pre id="stu-output" class="at-output"></pre>
        </section>
      </div>
    `;
    container.querySelector('#stu-create')?.addEventListener('click', createScene);
    setOutput(ui.output);
  }

  renderShell();
  refresh().catch((e) => setOutput(`refresh failed: ${e.message}`));
}
