// CRM depth surface (milestone 29): pipeline board with real statuses and deterministic
// lead scores, customer detail with activity timeline and payments, CSV import/export
// prospecting automation with exact byte reporting, follow-up surfacing, approval-gated
// proposals, plus the channels/mailbox panel. Nothing is a mock: scores are the documented
// arithmetic, import counts are exact, export bytes are sha256-reported.
const ui = {
  output: 'Create customers, import leads from CSV, score and follow up. Scores are deterministic arithmetic — reproducible, never model inference.',
  detail: null,
  attention: null,
  attentionDays: 14,
  exportInfo: '',
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function dollars(cents) {
  return `$${((cents || 0) / 100).toFixed(2)}`;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function renderCrmMail(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#crm-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-crm-busy]').forEach((el) => { el.disabled = busy; });
  }

  async function loadDetail(customerId) {
    ui.detail = await api(`/api/crm/customers/${encodeURIComponent(customerId)}`);
    renderDetail();
  }

  async function loadAttention() {
    ui.attention = await api(`/api/crm/needs-attention?days=${encodeURIComponent(ui.attentionDays)}`);
    renderAttention();
  }

  function scoreClass(score) {
    if (score >= 60) return 'crm-score-high';
    if (score >= 30) return 'crm-score-mid';
    return 'crm-score-low';
  }

  function renderDetail() {
    const el = container.querySelector('#crm-detail');
    if (!el) return;
    const d = ui.detail;
    if (!d) { el.innerHTML = '<div class="event-item">Select a customer card to see the full record.</div>'; return; }
    el.innerHTML = `
      <div class="sky-col">
        <div><strong>${escapeHtml(d.name)}</strong> · <span class="dim">${escapeHtml(d.email || 'no email')}</span> · status <strong>${escapeHtml(d.status)}</strong>${d.plan ? ` · plan ${escapeHtml(d.plan)}` : ''} · LTV ${dollars(d.ltv_cents)}</div>
        <div>score <strong id="crm-detail-score">…</strong> <span class="dim" id="crm-detail-score-inputs"></span></div>
        ${(d.tags || []).length ? `<div class="dim">tags: ${d.tags.map(escapeHtml).join(', ')}</div>` : ''}
        <h4>activity</h4>
        ${(d.activity || []).slice(0, 10).map((a) => `<div class="event-item"><span class="dim">${escapeHtml((a.ts || '').slice(0, 19))}</span> ${escapeHtml(a.kind)} — ${escapeHtml(a.summary)}</div>`).join('') || '<div class="event-item">No activity yet.</div>'}
        <h4>payments</h4>
        ${(d.payments || []).slice(0, 8).map((p) => `<div class="event-item">${dollars(p.amount_cents)} ${escapeHtml(p.currency)} · <span class="dim">${escapeHtml((p.ts || '').slice(0, 10))}</span></div>`).join('') || '<div class="event-item">No payments.</div>'}
      </div>
    `;
    api(`/api/crm/score/${encodeURIComponent(d.id)}`).then((s) => {
      const scoreEl = container.querySelector('#crm-detail-score');
      const inputsEl = container.querySelector('#crm-detail-score-inputs');
      if (scoreEl && s && typeof s.score === 'number') {
        scoreEl.textContent = String(s.score);
        if (inputsEl) inputsEl.textContent = `(from ${s.inputs.activitiesLast90Days} activities/90d, ${dollars(s.inputs.paidCents)} paid, status ${s.inputs.status})`;
      }
    }).catch(() => {});
  }

  function renderAttention() {
    const el = container.querySelector('#crm-attention-list');
    if (!el) return;
    if (!ui.attention) { el.innerHTML = '<div class="event-item">Load the follow-up list to see silent customers.</div>'; return; }
    el.innerHTML = ui.attention.length === 0
      ? '<div class="event-item">Nobody is overdue — every outreach customer has fresh activity.</div>'
      : ui.attention.map((r) => `<div class="event-item"><strong>${escapeHtml(r.name)}</strong> · ${escapeHtml(r.status)} · ${r.daysSilent === null ? 'never contacted' : `${r.daysSilent}d silent`}</div>`).join('');
  }

  function render() {
    const inflight = {};
    container.querySelectorAll('input[id], select[id], textarea[id]').forEach((el) => {
      if (el.value) inflight[el.id] = el.value;
    });

    const customers = Array.isArray(state.crmCustomers) ? state.crmCustomers : [];
    const proposals = Array.isArray(state.crmProposals) ? state.crmProposals : [];
    const channels = Array.isArray(state.channels) ? state.channels : (state.channels?.channels || []);
    const emails = Array.isArray(state.emails) ? state.emails : [];

    // Pipeline: group by the statuses present in the data, ordered by the canonical funnel order.
    const funnelOrder = ['lead', 'trial', 'active', 'past_due', 'churned'];
    const statusIds = [...new Set(customers.map((c) => c.status))];
    const orderedStatuses = [...funnelOrder.filter((s) => statusIds.includes(s)), ...statusIds.filter((s) => !funnelOrder.includes(s))];
    const byStatus = {};
    for (const c of customers) (byStatus[c.status] ||= []).push(c);

    container.innerHTML = `
      <div class="sky-panel-head">
        <h2>crm · pipeline &amp; prospecting</h2>
        <span class="dim">deterministic scoring · exact import/export bytes · approval-gated mutations — no scraping, nothing sends itself</span>
      </div>
      <div class="sky-row" style="align-items:flex-start">
        <input id="crm-new-name" placeholder="name" data-crm-busy />
        <input id="crm-new-email" placeholder="email" data-crm-busy />
        <select id="crm-new-status" data-crm-busy>
          <option value="lead">lead</option><option value="trial">trial</option><option value="active">active</option>
          <option value="past_due">past_due</option><option value="churned">churned</option>
        </select>
        <input id="crm-new-tags" placeholder="tags (comma sep)" data-crm-busy />
        <button class="primary" data-action="create-customer" data-crm-busy>add customer</button>
      </div>

      <h3>pipeline</h3>
      <div class="crm-board">
        ${orderedStatuses.length === 0 ? '<div class="event-item">No customers yet — add one above or import CSV below.</div>' : ''}
        ${orderedStatuses.map((s) => `
          <div class="crm-col">
            <div class="crm-col-head">${escapeHtml(s)} <span class="dim">${(byStatus[s] || []).length}</span></div>
            ${(byStatus[s] || []).map((c) => `
              <div class="crm-card" data-action="select-customer" data-id="${escapeHtml(c.id)}" role="button" tabindex="0">
                <div><strong>${escapeHtml(c.name)}</strong></div>
                <div class="dim">${escapeHtml(c.email || '')}</div>
                <div>LTV ${dollars(c.ltv_cents)}${typeof c.score === 'number' ? ` · score <span class="${scoreClass(c.score)}">${c.score}</span>` : ''}</div>
              </div>
            `).join('')}
          </div>
        `).join('')}
      </div>

      <h3>customer detail</h3>
      <div id="crm-detail" class="sky-panel-inner"></div>

      <h3>prospecting automation</h3>
      <div class="sky-row" style="align-items:flex-start">
        <textarea id="crm-csv-input" rows="4" style="flex:1;min-width:340px" placeholder="name,email,status,tags,plan,ltv_cents&#10;Jane Lead,jane@example.com,trial,vip;beta,pro,0" data-crm-busy></textarea>
        <div class="sky-col">
          <button class="primary" data-action="import-csv" data-crm-busy>import csv</button>
          <button data-action="export-csv" data-crm-busy>export csv</button>
          <div class="sky-row">
            <input id="crm-attention-days" type="number" min="1" value="${ui.attentionDays}" style="width:70px" data-crm-busy />
            <button data-action="load-attention" data-crm-busy>follow-up list</button>
          </div>
        </div>
      </div>
      <div id="crm-export-info" class="dim">${escapeHtml(ui.exportInfo)}</div>
      <div id="crm-attention-list" class="sky-panel-inner"></div>

      <h3>output</h3>
      <pre id="crm-output" class="output-block">${escapeHtml(ui.output)}</pre>

      <h3>approval proposals</h3>
      ${proposals.map((p) => `
        <div class="event-item" style="display:flex;justify-content:space-between;align-items:center">
          <span>Proposal ${escapeHtml(p.id)} (${escapeHtml(p.status)})</span>
          ${p.status === 'pending' ? `<button class="btn-primary crm-app-btn" data-action="approve-proposal" data-id="${escapeHtml(p.id)}" data-crm-busy>Approve</button>` : ''}
        </div>
      `).join('') || '<div class="event-item">No proposals pending.</div>'}

      <h3>channels &amp; mailboxes</h3>
      <div class="grid-2">
        <div class="card">
          ${channels.map((c) => `<div class="event-item"><strong>${escapeHtml(c.name || c.id)}</strong> (${escapeHtml(c.kind)})</div>`).join('') || '<div class="event-item">No channels yet.</div>'}
        </div>
        <div class="card">
          ${emails.slice(0, 8).map((e) => `<div class="event-item"><strong>${escapeHtml(e.subject)}</strong> · ${escapeHtml(e.sender)} -&gt; ${escapeHtml(e.recipient)} (${escapeHtml(e.status)})</div>`).join('') || '<div class="event-item">Inbox empty.</div>'}
        </div>
      </div>
    `;

    for (const [id, value] of Object.entries(inflight)) {
      const el = container.querySelector(`#${id}`);
      if (el && !el.value) el.value = value;
    }
    renderDetail();
    renderAttention();
  }

  container.onclick = async (ev) => {
    const btn = ev.target.closest('[data-action]');
    if (!btn || ui.busy) return;
    const action = btn.dataset.action;
    try {
      if (action === 'create-customer') {
        const name = container.querySelector('#crm-new-name')?.value?.trim();
        if (!name) { setOutput('name is required'); return; }
        setBusy(true);
        const body = {
          name,
          email: container.querySelector('#crm-new-email')?.value?.trim() || null,
          status: container.querySelector('#crm-new-status')?.value || 'lead',
          tags: (container.querySelector('#crm-new-tags')?.value || '').split(',').map((t) => t.trim()).filter(Boolean),
        };
        const created = await api('/api/crm/customers', { method: 'POST', body: JSON.stringify(body) });
        setOutput({ customerCreated: created?.id, name: created?.name, status: created?.status });
        // refresh this lane's slice immediately — the board must not wait on the full shell cycle
        state.crmCustomers = await api('/api/crm/customers').catch(() => state.crmCustomers);
        render();
        onRefresh?.();
      } else if (action === 'select-customer') {
        await loadDetail(btn.dataset.id);
      } else if (action === 'import-csv') {
        const csv = container.querySelector('#crm-csv-input')?.value || '';
        if (!csv.trim()) { setOutput('paste CSV text first'); return; }
        setBusy(true);
        const report = await api('/api/crm/import', { method: 'POST', body: JSON.stringify({ csv }) });
        setOutput({ importReport: report });
        state.crmCustomers = await api('/api/crm/customers').catch(() => state.crmCustomers);
        render();
        onRefresh?.();
      } else if (action === 'export-csv') {
        setBusy(true);
        const res = await api('/api/crm/export');
        const csv = res?.csv || '';
        const hex = await sha256Hex(csv);
        ui.exportInfo = `export: ${csv.length} bytes · sha256 ${hex.slice(0, 16)}… · ${csv.trim().split('\n').length - 1} customers`;
        setOutput({ exportBytes: csv.length, exportSha256: hex, head: csv.split('\n').slice(0, 3) });
        render();
      } else if (action === 'load-attention') {
        ui.attentionDays = Math.max(1, parseInt(container.querySelector('#crm-attention-days')?.value, 10) || 14);
        setBusy(true);
        await loadAttention();
        setOutput({ followUpDays: ui.attentionDays, overdue: ui.attention?.length ?? 0 });
      } else if (action === 'approve-proposal') {
        setBusy(true);
        await api(`/api/crm/proposals/${encodeURIComponent(btn.dataset.id)}`, { method: 'POST', body: JSON.stringify({ approve: true }) });
        onRefresh?.();
      }
    } catch (e) {
      setOutput(`error: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  container.onkeydown = (ev) => {
    if (ev.key === 'Enter' && ev.target.matches('.crm-card')) {
      ev.target.click();
    }
  };

  render();
}
