// Session / Trajectory Replay Player Component (`ReplayTogglePlay`, `StepBack`, `StepForward`).
export function renderReplayPlayer(container, { events = [] } = {}) {
  let index = Math.max(0, events.length - 1);
  let playing = false;
  let timer = null;

  const draw = () => {
    const cur = events[index] || null;
    container.innerHTML = `
      <div class="card">
        <h3>Replay Player</h3>
        <div style="display:flex;gap:6px;margin-bottom:8px">
          <button id="rep-back" class="btn-secondary">◀ Step</button>
          <button id="rep-play" class="btn-primary">${playing ? 'Pause' : 'Play'}</button>
          <button id="rep-fwd" class="btn-secondary">Step ▶</button>
        </div>
        <div style="font-size:11px;color:var(--color-muted);margin-bottom:6px">
          Event ${events.length ? index + 1 : 0} / ${events.length}
        </div>
        <pre>${cur ? JSON.stringify(cur, null, 2) : 'No recorded events to replay.'}</pre>
      </div>
    `;
    container.querySelector('#rep-back')?.addEventListener('click', () => { index = Math.max(0, index - 1); draw(); });
    container.querySelector('#rep-fwd')?.addEventListener('click', () => { index = Math.min(Math.max(0, events.length - 1), index + 1); draw(); });
    container.querySelector('#rep-play')?.addEventListener('click', () => {
      playing = !playing;
      if (timer) { clearInterval(timer); timer = null; }
      if (playing && events.length > 0) {
        if (index >= events.length - 1) index = 0;
        timer = setInterval(() => {
          if (index < events.length - 1) { index++; draw(); }
          else { playing = false; clearInterval(timer); timer = null; draw(); }
        }, 700);
      }
      draw();
    });
  };
  draw();
}
