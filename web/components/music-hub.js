// Music Production surface: songs, tracks, notes, exact compile math, WAV renders.
// The note grid renders real song data — rows are pitch, columns are beats. Playback is
// the rendered WAV artifact itself (the same bytes that were byte-verified), never a
// parallel browser synthesis path. Everything display-critical is state-backed because
// the app shell re-renders: nothing ad-hoc survives.
const ui = {
  data: null,
  output: 'Create a song, add tracks (an oscillator each), add notes in the beat grid, compile to see exact sample math, render to a real WAV you can play here.',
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

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
function midiName(midi) {
  return `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
}

export function renderMusicHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#music-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-music-busy]').forEach((el) => { el.disabled = busy; });
  }

  async function refresh() {
    ui.data = await api('/api/music');
    // the template embeds track options from state — if the data changed the option
    // set, the honest fix is a full re-render (inputs are operator-driven, not a live
    // editing session — the form fields are stateless by design)
    const song = selected();
    const optionCount = container.querySelectorAll('#music-note-track option').length;
    const trackCount = song?.tracks.length || 0;
    if (optionCount !== trackCount) {
      render();
      renderList();
      renderGrid();
      return;
    }
    renderList();
    renderGrid();
  }

  function selected() {
    return (ui.data?.songs || []).find((s) => s.id === ui.selected) || null;
  }

  function renderList() {
    const el = container.querySelector('#music-list');
    if (!el || !ui.data) return;
    const songs = ui.data.songs || [];
    el.innerHTML = songs.length ? songs.map((s) => `
      <div class="at-row ${s.id === ui.selected ? 'selected' : ''}" data-song-id="${escapeHtml(s.id)}">
        <div class="at-row-main"><strong>${escapeHtml(s.title)}</strong>
        <span class="at-dim">${s.bpm} bpm · ${s.tracks.length} tracks · ${s.tracks.reduce((n, t) => n + t.notes.length, 0)} notes</span></div>
        <div class="at-row-sub">
          <button class="ghost small" data-action="select">open</button>
          <button class="ghost small" data-action="delete" data-music-busy>delete</button>
        </div>
      </div>`).join('') : '<div class="at-dim">no songs yet — create one above</div>';
  }

  // The grid: rows are pitch (high to low), columns are beats. Real notes render as
  // blocks spanning their duration. This is the song data itself, not a mock piano roll.
  function gridHtml(song) {
    if (!song || !song.tracks.length) return '<div class="at-dim">add a track to see the note grid</div>';
    const maxBeat = Math.max(8, ...song.tracks.flatMap((t) => t.notes.map((n) => n.atBeat + n.durBeats)));
    const beats = Math.ceil(maxBeat);
    const allMidi = song.tracks.flatMap((t) => t.notes.map((n) => n.midi));
    if (!allMidi.length) return '<div class="at-dim">tracks exist but no notes yet — add some</div>';
    const lo = Math.min(...allMidi) - 1;
    const hi = Math.max(...allMidi) + 1;
    const rows = [];
    for (let midi = hi; midi >= lo; midi--) {
      const cells = [];
      for (let b = 0; b < beats; b++) {
        const notesHere = [];
        for (const track of song.tracks) {
          for (const n of track.notes) {
            if (n.midi === midi && b >= n.atBeat && b < n.atBeat + n.durBeats) {
              notesHere.push({ track, start: b === n.atBeat });
            }
          }
        }
        const cls = notesHere.length ? `music-cell music-note${notesHere[0].start ? ' music-note-start' : ''}` : 'music-cell';
        cells.push(`<div class="${cls}" title="${midiName(midi)} beat ${b}"></div>`);
      }
      rows.push(`<div class="music-row"><span class="music-pitch">${midiName(midi)}</span>${cells.join('')}</div>`);
    }
    return `<div class="music-grid-wrap"><div class="music-beats">${Array.from({ length: beats }, (_, i) => `<span>${i}</span>`).join('')}</div>${rows.join('')}</div>`;
  }

  function renderGrid() {
    const el = container.querySelector('#music-grid');
    if (!el) return;
    const song = selected();
    if (!song) { el.innerHTML = '<div class="at-dim">open a song to see its grid</div>'; return; }
    el.innerHTML = `
      ${song.tracks.map((t) => `<div class="at-dim small">track <strong>${escapeHtml(t.name)}</strong> — ${escapeHtml(t.osc)}, vol ${t.volume}, ${t.notes.length} notes</div>`).join('')}
      ${gridHtml(song)}
      ${ui.compile ? `<div class="at-dim small">compiled: ${ui.compile.totalSec}s = exactly ${ui.compile.totalSamples.toLocaleString()} samples — the grid above is the song data, not a sketch</div>` : '<div class="at-dim small">compile to see exact sample math</div>'}`;
  }

  function renderResultHtml() {
    if (!ui.lastRender) return '';
    const r = ui.lastRender;
    const dm = r.durationMath;
    return `<div class="credential-once" data-role="render-result">
      <strong>rendered:</strong> ${escapeHtml(r.outputAsset?.id || '?')} — exactly ${dm.actualSamples.toLocaleString()} samples (${dm.exact ? 'matches compile exactly' : 'MISMATCH — investigate'}), clip-protection ${dm.clipProtectScaled ? 'scaled (was clipping)' : 'not needed'}
      <audio controls preload="none" src="/api/media/assets/${encodeURIComponent(r.outputAsset?.id || '')}/artifact" data-role="player"></audio>
    </div>`;
  }

  function render() {
    // in-flight form input is operator data — snapshot before re-render, restore after
    // (same data-loss class the matrix caught in the timeline lane)
    const inflight = {};
    container.querySelectorAll('input[id], select[id]').forEach((el) => {
      if (el.value) inflight[el.id] = el.value;
    });
    container.innerHTML = `
      <div class="hub-grid">
        <div class="panel">
          <h3>songs</h3>
          <div class="sky-row">
            <input id="music-title" placeholder="song title" />
            <input id="music-bpm" placeholder="bpm (120)" style="width: 100px" />
            <button class="primary" data-action="create" data-music-busy>create</button>
          </div>
          <div id="music-list" class="at-list"></div>
          <h3>add track</h3>
          <div class="sky-row">
            <input id="music-track-name" placeholder="track name" />
            <select id="music-track-osc"><option>sine</option><option>square</option><option>saw</option><option>triangle</option><option>noise</option></select>
            <input id="music-track-vol" placeholder="vol 0.8" style="width: 80px" />
            <button class="primary" data-action="add-track" data-music-busy>add track</button>
          </div>
          <h3>add note</h3>
          <div class="sky-row">
            <select id="music-note-track">${(selected() ? selected().tracks : []).map((tr) => `<option value="${escapeHtml(tr.id)}">${escapeHtml(tr.name)}</option>`).join('')}</select>
            <input id="music-note-pitch" placeholder="pitch (a4)" style="width: 90px" />
            <input id="music-note-at" placeholder="at beat" style="width: 80px" />
            <input id="music-note-dur" placeholder="beats (1)" style="width: 90px" />
            <button class="primary" data-action="add-note" data-music-busy>add note</button>
          </div>
        </div>
        <div class="panel">
          <h3>note grid</h3>
          <div id="music-grid"></div>
          <div class="sky-row">
            <button class="primary" data-action="compile" data-music-busy>compile</button>
            <button class="primary" data-action="render" data-music-busy>render wav</button>
          </div>
          <div id="music-render-out">${renderResultHtml()}</div>
        </div>
        <div class="panel wide">
          <h3>output</h3>
          <pre class="output" id="music-output">${escapeHtml(ui.output)}</pre>
          <p class="boundary" data-role="boundary">honest boundary: built-in oscillators are the only instruments — no MIDI hardware, no VST/plugins, no sample libraries, no effects rack, no live recording. playback above is the rendered WAV artifact itself — the same bytes whose sample count and frequency content are byte-verified — never a separate browser synthesis that could diverge. mixing is additive; clip-protection scaling engages only when clipping would actually occur and says so.</p>
        </div>
      </div>`;

    for (const [id, value] of Object.entries(inflight)) {
      const el = container.querySelector(`#${CSS.escape(id)}`);
      if (el && !el.value) el.value = value;
    }

    container.querySelector('[data-action="create"]')?.addEventListener('click', async () => {
      const title = container.querySelector('#music-title').value.trim();
      if (!title) { setOutput('title required'); return; }
      const bpm = Number(container.querySelector('#music-bpm').value.trim() || 120);
      setBusy(true);
      try {
        const song = await api('/api/music/songs', { method: 'POST', body: JSON.stringify({ title, bpm }) });
        ui.selected = song.id;
        setOutput(`song "${song.title}" created at ${song.bpm} bpm — a beat is exactly ${(60 / song.bpm).toFixed(3)}s`);
        await refresh();
      } catch (e) { setOutput(`create refused: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('[data-action="add-track"]')?.addEventListener('click', async () => {
      if (!ui.selected) { setOutput('open a song first'); return; }
      setBusy(true);
      try {
        const body = {
          name: container.querySelector('#music-track-name').value.trim() || 'track',
          osc: container.querySelector('#music-track-osc').value,
          volume: Number(container.querySelector('#music-track-vol').value.trim() || 0.8),
        };
        await api(`/api/music/songs/${ui.selected}/tracks`, { method: 'POST', body: JSON.stringify(body) });
        ui.compile = null;
        setOutput(`track "${body.name}" added (${body.osc})`);
        await refresh();
      } catch (e) { setOutput(`add track refused: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('[data-action="add-note"]')?.addEventListener('click', async () => {
      if (!ui.selected) { setOutput('open a song first'); return; }
      const trackId = container.querySelector('#music-note-track').value;
      if (!trackId) { setOutput('add a track first'); return; }
      const pitch = container.querySelector('#music-note-pitch').value.trim();
      if (!pitch) { setOutput('pitch required — e.g. a4, c#5'); return; }
      setBusy(true);
      try {
        const body = {
          pitch,
          atBeat: Number(container.querySelector('#music-note-at').value.trim() || 0),
          durBeats: Number(container.querySelector('#music-note-dur').value.trim() || 1),
        };
        await api(`/api/music/songs/${ui.selected}/tracks/${trackId}/notes`, { method: 'POST', body: JSON.stringify(body) });
        ui.compile = null;
        setOutput(`note ${pitch} added at beat ${body.atBeat} for ${body.durBeats} beat(s)`);
        await refresh();
      } catch (e) { setOutput(`add note refused: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('[data-action="compile"]')?.addEventListener('click', async () => {
      if (!ui.selected) { setOutput('open a song first'); return; }
      setBusy(true);
      try {
        const res = await api(`/api/music/songs/${ui.selected}/compile`, { method: 'POST', body: '{}' });
        ui.compile = res;
        setOutput(res);
        renderGrid();
      } catch (e) {
        ui.compile = null;
        setOutput(`compile refused honestly: ${e.message}`);
        renderGrid();
      } finally { setBusy(false); }
    });

    container.querySelector('[data-action="render"]')?.addEventListener('click', async () => {
      if (!ui.selected) { setOutput('open a song first'); return; }
      setBusy(true);
      setOutput('rendering — exact PCM synthesis, this waits…');
      try {
        const res = await api(`/api/music/songs/${ui.selected}/render`, { method: 'POST', body: '{}' });
        ui.lastRender = res;
        const dm = res.durationMath;
        setOutput(`render complete: exactly ${dm.actualSamples.toLocaleString()} samples (${dm.exact ? 'matches compile exactly' : 'MISMATCH'}), clip-protection ${dm.clipProtectScaled ? 'scaled' : 'not needed'}`);
        render();
        renderList();
        renderGrid();
      } catch (e) { setOutput(`render failed honestly: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('#music-list')?.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-action]');
      if (!btn) return;
      const row = ev.target.closest('[data-song-id]');
      if (!row) return;
      if (btn.dataset.action === 'select') {
        ui.selected = row.dataset.songId;
        ui.compile = null;
        ui.lastRender = null;
        renderList();
        renderGrid();
      } else if (btn.dataset.action === 'delete') {
        setBusy(true);
        try {
          const res = await api(`/api/music/songs/${row.dataset.songId}/delete`, { method: 'POST', body: '{}' });
          if (ui.selected === row.dataset.songId) { ui.selected = null; ui.compile = null; ui.lastRender = null; }
          setOutput(`song "${res.deleted}" deleted`);
          await refresh();
        } catch (e) { setOutput(`delete failed: ${e.message}`); } finally { setBusy(false); }
      }
    });
  }

  render();
  renderList();
  renderGrid();
  refresh().catch((e) => setOutput(`load failed: ${e.message}`));
  onRefresh?.(() => refresh().catch(() => {}));
}
