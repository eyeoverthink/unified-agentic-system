// Companion operator tab: start/stop the LAN companion surface, mint one-time pairing codes,
// see paired devices, revoke sessions. The phone side is the scoped companion web app itself.
const ui = {
  status: null,
  invite: null,
  output: 'Companion ready. Start the LAN surface, open pairing, and enter the one-time code on your phone or tablet browser. Scoped access only — the companion can never reach operator power.',
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function renderCompanionHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#cp-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-cp-busy]').forEach((el) => { el.disabled = busy; });
  }

  async function refresh() {
    ui.status = await api('/api/companion');
    renderStatus();
  }

  function renderStatus() {
    const s = ui.status;
    if (!s) return;
    const el = container.querySelector('#cp-status');
    if (!el) return;
    el.innerHTML = `
      <div class="sky-caps">
        <span class="sky-pill ${s.running ? 'ok' : 'warn'}">${s.running ? `LAN surface live on port ${s.port}` : 'LAN surface stopped'}</span>
        <span class="sky-pill">${s.sessions.filter((x) => x.active).length} paired device${s.sessions.filter((x) => x.active).length === 1 ? '' : 's'}</span>
        <span class="sky-pill">scoped: status · approvals · chat — no operator power</span>
      </div>
      ${s.running && s.urls.length ? `<p class="at-note" style="margin:8px 0">On your phone/tablet browser (same network): <strong style="color:var(--color-accent,#7dc4ff)">${escapeHtml(s.urls[0])}</strong></p>` : ''}
      <div class="at-row-actions" style="margin:10px 0">
        ${s.running
          ? '<button data-cp-busy id="cp-stop-btn">Stop LAN surface</button>'
          : '<button data-cp-busy id="cp-start-btn" class="primary">Start LAN surface</button>'}
        ${s.running ? '<button data-cp-busy id="cp-invite-btn">Open pairing (one-time code)</button>' : ''}
      </div>
      ${ui.invite ? `
        <div class="cp-invite">
          <div class="cp-code">${escapeHtml(ui.invite.code)}</div>
          <p class="at-note">Enter this code on the device within 5 minutes. It works exactly once, then it is dead.</p>
        </div>` : ''}
      <h3 style="margin-top:12px">Paired devices</h3>
      <div id="cp-sessions">
        ${s.sessions.length ? s.sessions.map((x) => `
          <div class="at-row">
            <div class="at-row-main">
              <strong>${escapeHtml(x.label)}</strong>
              <span class="sky-pill ${x.active ? 'ok' : ''}">${x.active ? 'active' : 'revoked'}</span>
              <span class="at-meta">paired ${escapeHtml(x.created.slice(0, 16).replace('T', ' '))}${x.last_seen ? ` · last seen ${escapeHtml(x.last_seen.slice(0, 16).replace('T', ' '))}` : ''}</span>
            </div>
            ${x.active ? `<div class="at-row-actions"><button data-cp-busy data-revoke="${escapeHtml(x.id)}">Revoke</button></div>` : ''}
          </div>
        `).join('') : '<div class="at-empty">No devices paired yet.</div>'}
      </div>
    `;
    el.querySelector('#cp-start-btn')?.addEventListener('click', start);
    el.querySelector('#cp-stop-btn')?.addEventListener('click', stop);
    el.querySelector('#cp-invite-btn')?.addEventListener('click', invite);
    el.querySelectorAll('[data-revoke]').forEach((btn) => btn.addEventListener('click', async () => {
      setBusy(true);
      try {
        await api(`/api/companion/sessions/${encodeURIComponent(btn.dataset.revoke)}/revoke`, { method: 'POST', body: '{}' });
        setOutput({ revoked: btn.dataset.revoke, note: 'the device loses access immediately — its next request is refused' });
      } catch (e) { setOutput(`Revoke failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
  }

  async function start() {
    setBusy(true);
    try {
      const res = await api('/api/companion/start', { method: 'POST', body: '{}' });
      setOutput({ started: true, port: res.port, urls: res.urls, warning: 'this exposes the SCOPED companion surface on your local network — operator tokens are rejected there by design' });
    } catch (e) { setOutput(`Start failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  async function stop() {
    setBusy(true);
    try {
      await api('/api/companion/stop', { method: 'POST', body: '{}' });
      ui.invite = null;
      setOutput({ stopped: true });
    } catch (e) { setOutput(`Stop failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  async function invite() {
    setBusy(true);
    try {
      ui.invite = await api('/api/companion/invite', { method: 'POST', body: '{}' });
      setOutput({ pairingOpen: true, expiresAt: ui.invite.expiresAt, note: 'code shown above — one-time, five minutes' });
    } catch (e) { setOutput(`Invite failed: ${e.message}`); }
    setBusy(false);
    renderStatus();
  }

  function renderShell() {
    container.innerHTML = `
      <div class="cp-shell">
        <header class="sky-head">
          <div>
            <h2>Companion</h2>
            <p>Your phone or tablet as a scoped companion: watch the system, approve or deny agent actions from the couch, chat with agents. Pairing is explicit, codes are one-time, sessions are revocable — and companion tokens can never become operator tokens.</p>
          </div>
        </header>
        <section class="sky-panel" id="cp-status"></section>
        <section class="sky-panel">
          <h3>Output</h3>
          <pre id="cp-output" class="at-output"></pre>
        </section>
      </div>
    `;
    setOutput(ui.output);
  }

  renderShell();
  refresh().catch((e) => setOutput(`refresh failed: ${e.message}`));
}
