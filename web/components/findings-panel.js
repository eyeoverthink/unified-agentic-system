// Findings Panel Component: Watchdog anomalies, Approvals, Fact Disputes & Pre-Push findings.
export function renderFindingsPanel(container, { state, api, onRefresh }) {
  const watchdog = state.watchdogFindings || [];
  const approvals = state.approvals || [];
  const disputes = state.factDisputes || [];

  container.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:8px">
      <div class="card">
        <h4>Pending Approvals (${approvals.length})</h4>
        ${approvals.map((ap) => `
          <div class="event-item">
            <div><strong>${ap.tool}</strong> · ${ap.agent_id || 'agent'}</div>
            <div style="color:var(--color-muted)">${ap.reason || ''}</div>
            <div style="display:flex;gap:6px;margin-top:6px">
              <button class="btn-primary ap-dec-btn" data-id="${ap.id}" data-ok="1">Approve</button>
              <button class="btn-secondary ap-dec-btn" data-id="${ap.id}" data-ok="0">Deny</button>
            </div>
          </div>
        `).join('') || '<div style="font-size:12px;color:var(--color-muted)">No pending approvals.</div>'}
      </div>

      <div class="card">
        <h4>Watchdog Findings (${watchdog.length})</h4>
        ${watchdog.slice(0, 10).map((f) => `
          <div class="event-item" style="display:flex;justify-content:space-between;align-items:center;gap:6px">
            <div><strong>${f.rule}</strong> <span class="badge">${f.severity}</span></div>
            ${!f.acknowledged ? `<button class="btn-secondary wd-ack-btn" data-id="${f.id}">Ack</button>` : '<span class="badge">ack</span>'}
          </div>
        `).join('') || '<div style="font-size:12px;color:var(--color-muted)">No watchdog findings.</div>'}
      </div>

      <div class="card">
        <h4>Knowledge Fact Disputes (${disputes.length})</h4>
        ${disputes.map((d) => `<div class="event-item">${d.reason} (${d.status})</div>`).join('') || '<div style="font-size:12px;color:var(--color-muted)">No open disputes.</div>'}
      </div>
    </div>
  `;

  container.querySelectorAll('.ap-dec-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      await api(`/api/approvals/${encodeURIComponent(b.dataset.id)}`, { method: 'POST', body: JSON.stringify({ approve: b.dataset.ok === '1' }) });
      onRefresh?.();
    });
  });
  container.querySelectorAll('.wd-ack-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      await api(`/api/watchdog/findings/${encodeURIComponent(b.dataset.id)}/ack`, { method: 'POST', body: JSON.stringify({}) });
      onRefresh?.();
    });
  });
}
