// Devin Session Pane Component (`mountDevinSessionPane`) with ACP session tree, revert & fork controls.
export function mountDevinSessionPane(container, { state = {}, api, onSelectTab } = {}) {
  const sessions = state.acpSessions || [];
  const active = state.activeAcpSession || null;
  const steps = state.acpSteps || [];

  container.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <h3>Devin Session Pane (ACP v2)</h3>
          <button id="acp-new-sess-btn" class="btn-primary">+ New Session</button>
        </div>
        <div style="display:flex;gap:6px;margin:8px 0">
          <select id="acp-location">
            <option value="local">local</option>
            <option value="ssh-remote+dev">ssh-remote+</option>
            <option value="wsl+Ubuntu">wsl+</option>
            <option value="devin-cloud+main">devin-cloud+</option>
          </select>
          <input id="acp-prompt-input" placeholder="Send prompt to active ACP session..." style="flex:1">
          <button id="acp-prompt-btn" class="btn-secondary">Send</button>
        </div>
        <div style="font-size:12px;color:var(--color-muted);margin-bottom:6px">
          Active: <code>${active || 'none'}</code> · Known sessions: ${sessions.length}
        </div>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${steps.map((s) => `
            <div class="event-item" style="display:flex;justify-content:space-between;align-items:center;gap:8px">
              <div><span class="seq-pill">#${s.stepIndex}</span> <strong>${s.role}</strong>: ${String(s.preview || '')}</div>
              <button class="btn-secondary acp-fork-btn" data-node="${s.nodeId}">Fork</button>
            </div>
          `).join('') || '<div class="event-item">Create a session and send a prompt to inspect branching message nodes.</div>'}
        </div>
      </div>

      <div id="plan-view-mount"></div>
    </div>
  `;

  container.querySelector('#acp-new-sess-btn')?.addEventListener('click', async () => {
    const loc = container.querySelector('#acp-location').value;
    const res = await api('/api/acp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { location: loc } }),
    });
    const sid = res?.result?.sessionId;
    if (sid) {
      state.activeAcpSession = sid;
      sessions.push(sid);
      state.acpSessions = sessions;
    }
    mountDevinSessionPane(container, { state, api, onSelectTab });
  });

  container.querySelector('#acp-prompt-btn')?.addEventListener('click', async () => {
    if (!state.activeAcpSession) return;
    const text = container.querySelector('#acp-prompt-input').value.trim();
    if (!text) return;
    await api('/api/acp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: state.activeAcpSession, prompt: text } }),
    });
    const listRes = await api('/api/acp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'cognition.ai/revert/listSteps', params: { sessionId: state.activeAcpSession } }),
    });
    state.acpSteps = listRes?.result?.steps || [];
    mountDevinSessionPane(container, { state, api, onSelectTab });
  });

  container.querySelectorAll('.acp-fork-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      await api('/api/acp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'cognition.ai/revert/forkFromStep', params: { sessionId: state.activeAcpSession, nodeId: b.dataset.node, prompt: 'Branched from UI' } }),
      });
      const listRes = await api('/api/acp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'cognition.ai/revert/listSteps', params: { sessionId: state.activeAcpSession } }),
      });
      state.acpSteps = listRes?.result?.steps || [];
      mountDevinSessionPane(container, { state, api, onSelectTab });
    });
  });

  return container;
}
