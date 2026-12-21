// Dev Mode Component: Worktrees, Pre-Push Scanner, Fresh Eyes PR Review, 5 SDLC Frameworks, Trailhead Tickets, Sloplint.
export function renderDevMode(container, { state, api, onRefresh }) {
  const worktrees = state.devWorktrees || [];
  const tickets = state.devTickets || [];
  const frameworks = state.devFrameworks || [];

  container.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <h3>Git Worktrees &amp; 5 SDLC Frameworks</h3>
        <div style="margin-bottom:8px;display:flex;gap:6px;flex-wrap:wrap">
          ${frameworks.map((f) => `<span class="badge">${f.id || f.name} (${(f.stages || []).length} stages)</span>`).join('')}
        </div>
        <button id="dev-wt-add" class="btn-secondary">+ Create Dev Worktree</button>
        <div style="margin-top:8px;display:flex;flex-direction:column;gap:6px">
          ${worktrees.map((w) => `<div class="event-item">${w.id} · ${w.branch} · ${w.status}</div>`).join('') || '<div class="event-item">No active dev worktrees.</div>'}
        </div>
      </div>

      <div class="card">
        <h3>Trailhead Outfitters Mock Jira</h3>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${tickets.map((t) => `<div class="event-item"><strong>${t.key}</strong> · ${t.summary || t.title} <span class="badge">${t.status}</span></div>`).join('') || '<div class="event-item">No tickets loaded.</div>'}
        </div>
      </div>
    </div>

    <div class="card">
      <h3>Pre-Push Security &amp; Sloplint Gate</h3>
      <textarea id="dev-scan-input" rows="4" style="width:100%" placeholder="Paste unified diff or markdown draft to scan..."></textarea>
      <div style="display:flex;gap:8px;margin-top:8px">
        <button id="dev-prepush-btn" class="btn-primary">Run Pre-Push Scan</button>
        <button id="dev-sloplint-btn" class="btn-secondary">Run Sloplint</button>
      </div>
      <pre id="dev-scan-out" style="margin-top:8px"></pre>
    </div>
  `;

  container.querySelector('#dev-wt-add')?.addEventListener('click', async () => {
    await api('/api/dev/worktrees', { method: 'POST', body: JSON.stringify({}) });
    onRefresh?.();
  });
  container.querySelector('#dev-prepush-btn')?.addEventListener('click', async () => {
    const diff = container.querySelector('#dev-scan-input').value;
    const res = await api('/api/dev/prepush', { method: 'POST', body: JSON.stringify({ diff }) });
    container.querySelector('#dev-scan-out').textContent = JSON.stringify(res, null, 2);
  });
  container.querySelector('#dev-sloplint-btn')?.addEventListener('click', async () => {
    const text = container.querySelector('#dev-scan-input').value;
    const res = await api('/api/dev/sloplint', { method: 'POST', body: JSON.stringify({ text }) });
    container.querySelector('#dev-scan-out').textContent = JSON.stringify(res, null, 2);
  });
}
