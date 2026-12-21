// "The Perch" HUD + Dynamic Island + Agent Dock + Screen Ask Bar.
export function renderHud(container, { state, onToggleTheme, onScreenAsk }) {
  const st = state.status || {};
  const counts = st.counts || {};
  const edge = st.edge || {};

  container.innerHTML = `
    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
      <strong>The Perch</strong>
      <span class="badge">${st.name || 'Unified Agentic System'}</span>
      <span>Agents: <strong>${counts.agents ?? 0}</strong></span>
      <span>Missions: <strong>${counts.missions ?? 0}</strong></span>
      <span>Tools: <strong>${st.tools ?? 0}</strong></span>
      <span>Pending Approvals: <strong>${st.pendingApprovals ?? 0}</strong></span>
      <span>Edge Workers: <strong>${(edge.workers || []).length}</strong></span>
    </div>
    <div style="display:flex;align-items:center;gap:8px">
      <button id="hud-screen-ask" class="btn-secondary" style="padding:3px 9px">Screen Ask</button>
      <button id="hud-theme-toggle" class="btn-secondary" style="padding:3px 9px">Theme</button>
    </div>
  `;

  container.querySelector('#hud-theme-toggle')?.addEventListener('click', () => onToggleTheme?.());
  container.querySelector('#hud-screen-ask')?.addEventListener('click', () => onScreenAsk?.());
}
