// Recording surface: OBS-like session capture — start a loop on an operator-consented
// desktop session, watch frames land, stop to assemble exact mp4, play back in place.
// Honest boundaries visible: observation only, wall-time approximate, artifact exact.
const ui = {
  sessions: [],
  loops: [],
  caps: null,
  busy: false,
  output: 'Recording ready. Desktop sessions start through the agent approval flow (ask an agent, or desktop_start with bounded consent) — recording then harvests observation frames only, never input.',
  pollTimer: null,
  generation: 0,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function renderRecordingHub(container, { api }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#rc-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-rc-busy]').forEach((el) => { el.disabled = busy; });
    const badge = container.querySelector('#rc-busy-badge');
    if (badge) badge.textContent = busy ? 'working…' : 'ready';
  }

  function renderSessions() {
    const sel = container.querySelector('#rc-session');
    if (!sel) return;
    const running = ui.sessions.filter((s) => s.status === 'running');
    sel.innerHTML = running.length
      ? running.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.id)} — ${escapeHtml(s.screen ? `${s.screen.width}x${s.screen.height}` : 'desktop')}</option>`).join('')
      : '<option value="">— no running desktop sessions —</option>';
    const note = container.querySelector('#rc-session-note');
    if (note) {
      note.textContent = running.length
        ? `${running.length} running session${running.length === 1 ? '' : 's'} — recording harvests observation only`
        : 'no running sessions — desktop control starts only through the bounded agent approval flow (consent discipline); the recorder never starts one';
    }
  }

  function renderLoops() {
    const host = container.querySelector('#rc-loops');
    if (!host) return;
    if (!ui.loops.length) {
      host.innerHTML = '<div class="rc-dim">no capture loops yet</div>';
      return;
    }
    host.innerHTML = ui.loops.slice().reverse().map((loop) => `
      <div class="rc-loop" data-rc-loop="${escapeHtml(loop.id)}">
        <div class="rc-loop-head">
          <strong>${escapeHtml(loop.title || loop.id)}</strong>
          <span class="rc-status rc-status-${escapeHtml(loop.status)}">${escapeHtml(loop.status)}</span>
        </div>
        <div class="rc-meta">
          <span data-rc-frames="${escapeHtml(loop.id)}">${loop.framesWritten}</span> frames ·
          ${loop.fps} fps · every ${loop.intervalMs}ms · max ${loop.maxFrames}
          ${loop.captureErrors ? ` · <span class="rc-err">${loop.captureErrors} capture errors</span>` : ''}
        </div>
        ${loop.status === 'recording' ? `<button data-rc-stop="${escapeHtml(loop.id)}" data-rc-busy>Stop &amp; assemble</button>` : ''}
      </div>
    `).join('');
    host.querySelectorAll('[data-rc-stop]').forEach((btn) => {
      btn.addEventListener('click', () => stopLoop(btn.getAttribute('data-rc-stop')));
    });
  }

  function renderAssemblyVideo(loopId, assetId, frames) {
    const card = container.querySelector(`[data-rc-loop="${loopId}"]`);
    if (!card) return;
    const existing = card.querySelector('video');
    if (existing) return;
    const player = document.createElement('video');
    player.controls = true;
    player.className = 'rc-video';
    player.src = `/api/media/assets/${encodeURIComponent(assetId)}/artifact`;
    player.setAttribute('data-rc-video', loopId);
    const meta = document.createElement('div');
    meta.className = 'rc-meta';
    meta.textContent = `assembled exactly ${frames} frames — probe-verified, provenance-registered`;
    card.appendChild(player);
    card.appendChild(meta);
  }

  async function refresh({ gentle = false } = {}) {
    const generationAtStart = ui.generation;
    const [caps, sessions, loops] = await Promise.all([
      gentle ? Promise.resolve(ui.caps) : api('/api/recording/capabilities'),
      api('/api/desktop/sessions'),
      api('/api/recording/loops'),
    ]);
    if (ui.generation !== generationAtStart) return; // stale-async guard, the milestone-58 lesson
    ui.caps = caps;
    ui.sessions = Array.isArray(sessions) ? sessions : [];
    ui.loops = Array.isArray(loops) ? loops : [];
    const honesty = container.querySelector('#rc-honesty');
    if (honesty && ui.caps) honesty.textContent = ui.caps.captureLoops;
    renderSessions();
    renderLoops();
    // active recording? keep polling gently
    const active = ui.loops.some((l) => l.status === 'recording');
    if (ui.pollTimer) { clearTimeout(ui.pollTimer); ui.pollTimer = null; }
    if (active) {
      ui.pollTimer = setTimeout(() => refresh({ gentle: true }).catch(() => null), 1500);
    }
  }

  async function startLoop() {
    const sel = container.querySelector('#rc-session');
    const sessionId = sel?.value;
    if (!sessionId) { setOutput('no running desktop session selected — sessions start through the bounded agent approval flow'); return; }
    const intervalMs = Number(container.querySelector('#rc-interval')?.value) || 500;
    const fps = Number(container.querySelector('#rc-fps')?.value) || 2;
    const maxFrames = Number(container.querySelector('#rc-maxframes')?.value) || 1200;
    const title = container.querySelector('#rc-title')?.value?.trim() || null;
    setBusy(true);
    try {
      ui.generation += 1;
      const loop = await api('/api/recording/loops/start', {
        method: 'POST',
        body: JSON.stringify({ sessionId, intervalMs, fps, maxFrames, title }),
      });
      setOutput(`recording started: ${loop.id} — every ${loop.intervalMs}ms at ${loop.fps}fps, max ${loop.maxFrames} frames. Observation only — no input injection.`);
      await refresh({ gentle: true });
    } catch (error) {
      setOutput(`start failed: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function stopLoop(id) {
    setBusy(true);
    try {
      ui.generation += 1;
      const result = await api(`/api/recording/loops/${encodeURIComponent(id)}/stop`, { method: 'POST', body: '{}' });
      if (result.assembly) {
        setOutput(`assembled: exactly ${result.assembly.frames} frames at ${result.assembly.fps}fps — counted ${result.assembly.probe.video.countedFrames}, sha256 ${result.assembly.sha256.slice(0, 16)}…`);
        await refresh({ gentle: true });
        renderAssemblyVideo(id, result.assembly.assetId, result.assembly.frames);
      } else {
        setOutput(`stopped: ${result.assemblyError || 'no assembly'}`);
        await refresh({ gentle: true });
      }
    } catch (error) {
      setOutput(`stop failed: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  container.innerHTML = `
    <div class="rc-root">
      <div class="rc-controls">
        <label>desktop session <select id="rc-session" data-rc-busy></select></label>
        <label>interval ms <input id="rc-interval" type="number" value="500" min="100" max="10000" data-rc-busy></label>
        <label>fps <input id="rc-fps" type="number" value="2" min="1" max="30" data-rc-busy></label>
        <label>max frames <input id="rc-maxframes" type="number" value="1200" min="2" max="20000" data-rc-busy></label>
        <label>title <input id="rc-title" type="text" placeholder="session recording" data-rc-busy></label>
        <button id="rc-start" data-rc-busy>Start recording</button>
        <span id="rc-busy-badge" class="rc-dim">ready</span>
      </div>
      <div id="rc-session-note" class="rc-note"></div>
      <div class="rc-honesty" id="rc-honesty"></div>
      <div id="rc-loops" class="rc-loops"></div>
      <pre id="rc-output" class="rc-output"></pre>
    </div>`;

  container.querySelector('#rc-start').addEventListener('click', startLoop);

  setBusy(true);
  refresh().then(() => setBusy(false)).catch((e) => { setOutput(`load failed: ${e.message}`); setBusy(false); });
}
