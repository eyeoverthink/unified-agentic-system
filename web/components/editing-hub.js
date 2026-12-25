// Media Editing surface: clip operations through real ffmpeg — trim, concat, convert,
// extract-audio, extract-frames, probe — with the honest boundary visible: not a timeline
// editor, exact argv stored, outputs probe-verified and provenance-registered.
const ui = {
  data: null,
  output: 'Editing ready. Pick an operation, point it at media asset ids or file paths, and run it. The exact ffmpeg command is stored and shown — nothing is a black box.',
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

const PARAM_HINTS = {
  trim: 'start=1&end=2.5 or duration=1.5 (seconds)',
  concat: 'no params — inputs join in the order given',
  convert: 'format=mp4|webm|mp3|wav|ogg|gif, crf, fps, width',
  'extract-audio': 'format=mp3|wav',
  'extract-frames': 'fps=1&count=10',
  probe: 'no params — first input only',
};

export function renderEditingHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#ed-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-ed-busy]').forEach((el) => { el.disabled = busy; });
  }

  async function refresh() {
    ui.data = await api('/api/editing');
    renderJobs();
  }

  function renderJobs() {
    const el = container.querySelector('#ed-jobs');
    if (!el || !ui.data) return;
    const jobs = ui.data.jobs || [];
    el.innerHTML = jobs.length ? jobs.map((j) => {
      const probe = (() => { try { return JSON.parse(j.probe_json || '{}'); } catch { return {}; } })();
      const cmd = (() => { try { return JSON.parse(j.command_json || '[]'); } catch { return []; } })();
      const inputs = (() => { try { return JSON.parse(j.inputs_json || '[]'); } catch { return []; } })();
      return `
      <div class="at-row" style="align-items:flex-start">
        <div class="at-row-main">
          <span class="sky-pill ${j.status === 'done' ? 'ok' : j.status === 'failed' ? 'warn' : ''}">${escapeHtml(j.status)}</span>
          <strong>${escapeHtml(j.operation)}</strong>
          <span class="at-meta">${inputs.map((i) => escapeHtml(i.title || i.file || '')).join(' + ')}</span>
          ${j.status === 'done' && probe.durationMs ? `<span class="at-meta">${(probe.durationMs / 1000).toFixed(2)}s${probe.video ? ` · ${escapeHtml(probe.video.codec)} ${probe.video.width}×${probe.video.height}` : ''}${probe.audio ? ` · ${escapeHtml(probe.audio.codec)}` : ''} · ${(probe.bytes / 1024).toFixed(0)} KB</span>` : ''}
          ${j.status === 'done' && probe.frameCount ? `<span class="at-meta">${probe.frameCount} frames registered as assets</span>` : ''}
          ${j.error ? `<span class="at-meta warn-text">${escapeHtml(j.error)}</span>` : ''}
          ${cmd.length ? `<details class="ed-cmd"><summary>ffmpeg argv</summary><code>${escapeHtml(cmd.join(' ')).slice(0, 600)}</code></details>` : ''}
        </div>
        ${j.output_asset_id ? `<div class="at-row-actions"><span class="at-meta">asset ${escapeHtml(j.output_asset_id.slice(0, 14))}…</span></div>` : ''}
      </div>`;
    }).join('') : '<div class="at-empty">No edit jobs yet.</div>';
  }

  function parseParams(text) {
    const out = {};
    for (const pair of String(text || '').split('&')) {
      const [k, v] = pair.split('=').map((s) => s.trim());
      if (!k || v == null || v === '') continue;
      const n = Number.parseFloat(v);
      out[k] = Number.isFinite(n) && v === String(n) ? n : v;
    }
    return out;
  }

  async function runJob() {
    const operation = container.querySelector('#ed-op')?.value;
    const inputsRaw = container.querySelector('#ed-inputs')?.value?.trim();
    const paramsRaw = container.querySelector('#ed-params')?.value?.trim();
    if (!inputsRaw) { setOutput('Point the operation at least one input — a media asset id or a file path.'); return; }
    const inputs = inputsRaw.split(/\s*\+\s*|\s*,\s*|\n/).map((s) => s.trim()).filter(Boolean);
    const params = parseParams(paramsRaw);
    setBusy(true);
    setOutput('running — real ffmpeg executes synchronously; large files take real time…');
    try {
      const res = await api('/api/editing/run', {
        method: 'POST',
        body: JSON.stringify({ operation, inputs, params }),
      });
      const probe = JSON.parse(res.job.probe_json || '{}');
      setOutput({
        status: res.job.status, operation,
        durationMs: probe.durationMs, bytes: probe.bytes,
        video: probe.video, audio: probe.audio, frameCount: probe.frameCount,
        outputAsset: res.job.output_asset_id,
        note: 'output registered as an asset with input provenance — find it in the Media Hub',
      });
    } catch (e) { setOutput(`Edit failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  function renderShell() {
    container.innerHTML = `
      <div class="sky-shell">
        <section class="sky-panel">
          <h3>Media Editing <span class="sky-pill warn">clip operations, not a timeline editor</span></h3>
          <div class="sky-caps">
            <span class="sky-pill ok">real ffmpeg execution</span>
            <span class="sky-pill ok">exact argv stored per job</span>
            <span class="sky-pill ok">probe-verified outputs</span>
            <span class="sky-pill warn">no tracks · no transitions · no preview rendering</span>
          </div>
          <p class="at-note">One-shot clip transforms: trim, concat, convert, extract-audio, extract-frames, probe. Inputs are media asset ids or file paths. Outputs register as assets with the input provenance chain — they appear in the Media Hub. Trim re-encodes by default because stream-copy snaps to keyframes and lies about exact times.</p>
        </section>

        <section class="sky-panel">
          <h3>New edit</h3>
          <div class="stu-form">
            <label>Operation
              <select id="ed-op" data-ed-busy>
                <option value="trim">trim — cut a clip to start/end</option>
                <option value="concat">concat — join clips in order</option>
                <option value="convert">convert — transcode format</option>
                <option value="extract-audio">extract-audio — video to audio</option>
                <option value="extract-frames">extract-frames — video to images</option>
                <option value="probe">probe — deep metadata only</option>
              </select>
            </label>
            <label>Inputs (asset ids or file paths — separate multiple with +)
              <input id="ed-inputs" data-ed-busy data-advice="media asset ids or absolute file paths" placeholder="med_… or C:/path/clip.mp4">
            </label>
            <label>Parameters <input id="ed-params" data-ed-busy data-advice="operation parameters as key=value pairs joined with &amp;" placeholder="start=1&end=2.5"></label>
            <p class="at-note" id="ed-hint">${escapeHtml(PARAM_HINTS.trim)}</p>
            <button id="ed-run" data-ed-busy class="at-primary">run edit</button>
          </div>
        </section>

        <section class="sky-panel">
          <h3>Jobs</h3>
          <div id="ed-jobs"></div>
        </section>

        <section class="sky-panel">
          <h3>Output</h3>
          <pre id="ed-output" class="at-output"></pre>
        </section>
      </div>
    `;
    container.querySelector('#ed-run')?.addEventListener('click', runJob);
    container.querySelector('#ed-op')?.addEventListener('change', (ev) => {
      const hint = container.querySelector('#ed-hint');
      if (hint) hint.textContent = PARAM_HINTS[ev.target.value] || '';
    });
    setOutput(ui.output);
  }

  renderShell();
  refresh().catch((e) => setOutput(`refresh failed: ${e.message}`));
}
