// Visual 12-Node Workflow Canvas Component (OpenBot 12 card types + Agency DAG nodes).
export const WORKFLOW_NODE_KINDS = [
  'trigger', 'agent', 'llm', 'condition', 'approval', 'output',
  'prompt', 'image', 'asset', 'note', 'shape', 'text',
];

export function renderWorkflowCanvas(container, { state, api, onRefresh }) {
  const workflows = state.workflows || [];
  const routines = state.routines || [];

  container.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <h3>Visual 12-Node Workflows</h3>
        <div style="margin-bottom:8px;display:flex;gap:4px;flex-wrap:wrap">
          ${WORKFLOW_NODE_KINDS.map((k) => `<span class="badge">${k}</span>`).join('')}
        </div>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${workflows.map((w) => `
            <div class="event-item" style="display:flex;justify-content:space-between;align-items:center">
              <div>
                <strong>${w.name}</strong> (${w.id})
                <div style="color:var(--color-muted)">${w.node_count ?? (w.def?.nodes || []).length} nodes · ${w.description || ''}</div>
              </div>
              <button class="btn-primary wf-run-btn" data-id="${w.id}">Run</button>
            </div>
          `).join('') || '<div class="event-item">No workflows found.</div>'}
        </div>
      </div>

      <div class="card">
        <h3>Scheduled Routines (CRON_TZ + Sidecars)</h3>
        <div style="display:flex;gap:6px;margin-bottom:8px">
          <input id="rt-name" placeholder="Routine name" style="flex:1">
          <input id="rt-cron" value="0 9 * * *" style="width:110px">
          <button id="rt-create-btn" class="btn-secondary">+ Add (Disabled)</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${routines.map((r) => `
            <div class="event-item" style="display:flex;justify-content:space-between;align-items:center">
              <div>
                <strong>${r.name}</strong> <code>${r.cron}</code> (${r.tz})
                <span class="badge">${r.enabled ? 'enabled' : 'disabled'}</span>
              </div>
              <button class="btn-secondary rt-run-btn" data-id="${r.id}">Run Now</button>
            </div>
          `).join('') || '<div class="event-item">No routines configured.</div>'}
        </div>
      </div>
    </div>
  `;

  container.querySelectorAll('.wf-run-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      const out = await api(`/api/workflows/${encodeURIComponent(b.dataset.id)}/run`, { method: 'POST', body: JSON.stringify({ input: { topic: 'status check' } }) });
      state.lastOutput = out;
      onRefresh?.();
    });
  });
  container.querySelector('#rt-create-btn')?.addEventListener('click', async () => {
    const name = container.querySelector('#rt-name').value.trim() || 'daily-check';
    const cron = container.querySelector('#rt-cron').value.trim() || '0 9 * * *';
    await api('/api/routines', { method: 'POST', body: JSON.stringify({ name, cron, prompt: 'Run health check', enabled: false }) });
    onRefresh?.();
  });
  container.querySelectorAll('.rt-run-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      await api(`/api/routines/${encodeURIComponent(b.dataset.id)}/run`, { method: 'POST', body: JSON.stringify({}) });
      onRefresh?.();
    });
  });
}
