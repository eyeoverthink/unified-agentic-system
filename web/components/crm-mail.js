// Channels, CRM & Email Integration Component.
function escHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function renderCrmMail(container, { state, api, onRefresh }) {
  const customers = state.crmCustomers || [];
  const proposals = state.crmProposals || [];
  const channels = Array.isArray(state.channels) ? state.channels : (state.channels?.channels || []);
  const emails = state.emails || [];

  container.innerHTML = `
    <div class="grid-3">
      <div class="card">
        <h3>Messaging Channels</h3>
        ${channels.map((c) => `<div class="event-item"><strong>${escHtml(c.name || c.id)}</strong> (${escHtml(c.kind)})</div>`).join('') || '<div class="event-item">No channels yet.</div>'}
      </div>

      <div class="card">
        <h3>CRM &amp; Approval Proposals</h3>
        ${customers.slice(0, 8).map((c) => `<div class="event-item"><strong>${escHtml(c.name)}</strong> · ${escHtml(c.status)} · LTV $${((c.ltv_cents || 0) / 100).toFixed(2)}</div>`).join('') || '<div class="event-item">No CRM customers yet.</div>'}
        ${proposals.map((p) => `
          <div class="event-item" style="display:flex;justify-content:space-between;align-items:center">
            <span>Proposal ${escHtml(p.id)} (${escHtml(p.status)})</span>
            ${p.status === 'pending' ? `<button class="btn-primary crm-app-btn" data-id="${escHtml(p.id)}">Approve</button>` : ''}
          </div>
        `).join('')}
      </div>

      <div class="card">
        <h3>Bot Email &amp; Mailboxes</h3>
        ${emails.slice(0, 8).map((e) => `<div class="event-item"><strong>${escHtml(e.subject)}</strong> · ${escHtml(e.sender)} -&gt; ${escHtml(e.recipient)} (${escHtml(e.status)})</div>`).join('') || '<div class="event-item">Inbox empty.</div>'}
      </div>
    </div>
  `;

  container.querySelectorAll('.crm-app-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      await api(`/api/crm/proposals/${encodeURIComponent(b.dataset.id)}`, { method: 'POST', body: JSON.stringify({ approve: true }) });
      onRefresh?.();
    });
  });
}
