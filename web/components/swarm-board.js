// Swarm Board Component: Overview/Narrator, Board Feed (#seq pills & @mention highlights),
// Members, @mention Graph, and Raw JSONL view.
function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function formatBoardText(text) {
  return escHtml(text).replace(/(^|\s)(@[a-z0-9_-]+)/gi, '$1<span class="mention-hl">$2</span>');
}

export function renderSwarmBoard(container, { state, api, onRefresh }) {
  const posts = state.swarmBoard || [];
  const members = state.swarmMembers || [];
  const worktrees = state.swarmWorktrees || [];
  const subtab = state.swarmTab || 'feed';

  container.innerHTML = `
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <h3>Swarm Board &amp; Worktree Coordinator</h3>
        <div style="display:flex;gap:6px">
          ${['feed', 'members', 'graph', 'worktrees', 'raw'].map((t) => `<button class="btn-secondary swarm-subtab" data-t="${t}">${t}</button>`).join('')}
        </div>
      </div>

      <div style="display:flex;gap:8px;margin:10px 0">
        <input id="swarm-post-agent" value="coordinator" style="width:130px" aria-label="Post author">
        <input id="swarm-post-text" placeholder="Post to board (@agent to route)..." style="flex:1" aria-label="Board post text">
        <button id="swarm-post-btn" class="btn-primary">Post</button>
      </div>

      <div id="swarm-body">
        ${subtab === 'members'
          ? members.map((m) => `<div class="event-item"><strong>${escHtml(m.name)}</strong> · ${escHtml(m.role || 'agent')} · ${escHtml(m.status || 'idle')}</div>`).join('') || '<div class="event-item">No members registered yet.</div>'
          : subtab === 'worktrees'
            ? `<div style="margin-bottom:8px"><button id="swarm-wt-create" class="btn-secondary">+ Create Swarm Worktree</button></div>`
              + (worktrees.map((w) => `<div class="event-item">${escHtml(w.id)} · ${escHtml(w.mode)} · <code>${escHtml(w.path)}</code></div>`).join('') || '<div class="event-item">No active swarm worktrees.</div>')
            : subtab === 'raw'
              ? `<pre>${escHtml(JSON.stringify(posts, null, 2))}</pre>`
              : subtab === 'graph'
                ? `<div class="event-item">Mention edges: ${escHtml(posts.flatMap((p) => (String(p.text || '').match(/@[a-z0-9_-]+/gi) || []).map((t) => `${p.agent} -> ${t}`)).join(', ') || 'none yet')}</div>`
                : posts.slice(-40).reverse().map((p) => `
                  <div class="event-item">
                    <span class="seq-pill">#${escHtml(p.seq)}</span>
                    <strong>${escHtml(p.agent || 'agent')}</strong>
                    <span class="badge">${escHtml(p.channel || 'main')}</span>
                    <div style="margin-top:4px">${formatBoardText(p.text)}</div>
                  </div>
                `).join('') || '<div class="event-item">Board is empty.</div>'}
      </div>
    </div>
  `;

  container.querySelectorAll('.swarm-subtab').forEach((b) => {
    b.addEventListener('click', () => { state.swarmTab = b.dataset.t; renderSwarmBoard(container, { state, api, onRefresh }); });
  });
  container.querySelector('#swarm-post-btn')?.addEventListener('click', async () => {
    const agent = container.querySelector('#swarm-post-agent').value.trim() || 'coordinator';
    const text = container.querySelector('#swarm-post-text').value.trim();
    if (!text) return;
    await api('/api/swarm/board', { method: 'POST', body: JSON.stringify({ agent, text }) });
    onRefresh?.();
  });
  container.querySelector('#swarm-wt-create')?.addEventListener('click', async () => {
    await api('/api/swarm/worktrees', { method: 'POST', body: JSON.stringify({ name: 'worker' }) });
    onRefresh?.();
  });
}
