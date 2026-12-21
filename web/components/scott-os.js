// Scott OS Intent / Canvas / Proof Workspace Component.
export function renderScottOs(container, { state, api, onRunMission, onVerifyReceipt }) {
  const missions = state.missions || [];
  const agents = state.agents || [];
  const ledger = state.ledger || { ok: true, count: 0, merkleRoot: '-' };
  const sov = state.sovereignty || {};

  container.innerHTML = `
    <div class="grid-3">
      <div class="card">
        <h3>1. Intent &amp; Skill-First Preflight</h3>
        <div class="badge">Skill-First Routing</div>
        <p style="font-size:12px;color:var(--color-muted)">
          Active Agents: <strong>${agents.length}</strong> · Crystallized Skills: <strong>${state.skills?.stats?.active ?? 0}</strong><br>
          Zero-call hits: <strong>${state.skills?.stats?.zeroCall ?? 0}</strong>
        </p>
      </div>
      <div class="card">
        <h3>2. Live Execution Canvas</h3>
        <div class="badge">DAG · Swarm · Workflows</div>
        <p style="font-size:12px;color:var(--color-muted)">
          Missions: <strong>${missions.length}</strong> · Active: <strong>${state.status?.activeMissions?.length ?? 0}</strong><br>
          GPU Queue: <strong>${sov.gpu?.active ?? 0} active / ${sov.gpu?.queued ?? 0} queued</strong>
        </p>
      </div>
      <div class="card">
        <h3>3. Cryptographic Proof</h3>
        <div class="badge">${ledger.ok ? 'VERIFIED' : 'CHECK'}</div>
        <p style="font-size:12px;color:var(--color-muted)">
          Ledger Entries: <strong>${ledger.count ?? 0}</strong><br>
          Merkle Root: <code>${String(ledger.merkleRoot || '-').slice(0, 16)}...</code>
        </p>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <h3>Recent Missions</h3>
        <div style="display:flex;flex-direction:column;gap:6px" id="scott-missions">
          ${missions.slice(0, 8).map((m) => `
            <div class="event-item" style="display:flex;justify-content:space-between;align-items:center;gap:8px">
              <div>
                <strong>${escapeHtml(m.goal.slice(0, 72))}</strong>
                <div style="color:var(--color-muted)">${m.id} · ${m.status} · score ${m.score ?? '-'}</div>
              </div>
              <button class="btn-secondary scott-receipt-btn" data-id="${escapeHtml(m.id)}">Receipt</button>
            </div>
          `).join('') || '<div style="color:var(--color-muted);font-size:12px">No missions yet. Enter an intent above to start.</div>'}
        </div>
      </div>

      <div class="card">
        <h3>Sovereignty &amp; Privacy Membrane</h3>
        <pre>${escapeHtml(JSON.stringify(sov, null, 2))}</pre>
      </div>
    </div>
  `;

  container.querySelectorAll('.scott-receipt-btn').forEach((btn) => {
    btn.addEventListener('click', () => onVerifyReceipt?.(btn.dataset.id));
  });
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
