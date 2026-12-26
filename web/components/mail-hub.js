// Mail Hosting surface: local SMTP/IMAP servers serving hosted mailboxes.
// The honesty boundary is part of the surface: plaintext loopback/LAN, no TLS,
// no internet MX reception, no relaying of any kind — the servers accept mail
// ONLY for hosted mailboxes, making open relay impossible by construction.
const ui = {
  data: null,
  output: 'Create a mailbox, start the servers, and point any SMTP/IMAP client at the printed ports. The credential is shown exactly once.',
  credentialOnce: null,
  openMessage: null,
  credentialOnce: null, // survives re-renders: shown exactly once, never re-fetched
  expanded: {}, // mailboxId -> messages[] — state-backed so refresh re-renders don't wipe the view
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function renderMailHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#mail-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-mail-busy]').forEach((el) => { el.disabled = busy; });
  }

  async function refresh() {
    ui.data = await api('/api/mail');
    renderServers();
    renderMailboxes();
  }

  function renderServers() {
    const el = container.querySelector('#mail-servers');
    if (!el || !ui.data) return;
    const r = ui.data.running || {};
    const note = (x) => (x?.tls ? ' — implicit TLS' : x?.starttls ? ' — STARTTLS upgrade' : ' — plaintext');
    const smtp = r.smtp ? `<span class="sky-pill ok" data-role="smtp-state">smtp on ${escapeHtml(r.smtp.host)}:${r.smtp.port}${note(r.smtp)}</span>` : '<span class="sky-pill" data-role="smtp-state">smtp stopped</span>';
    const imap = r.imap ? `<span class="sky-pill ok" data-role="imap-state">imap on ${escapeHtml(r.imap.host)}:${r.imap.port}${note(r.imap)}</span>` : '<span class="sky-pill" data-role="imap-state">imap stopped</span>';
    el.innerHTML = `${smtp} ${imap}`;
  }

  function renderMailboxes() {
    const el = container.querySelector('#mail-mailboxes');
    if (!el || !ui.data) return;
    const boxes = ui.data.mailboxes || [];
    el.innerHTML = boxes.length ? boxes.map((mb) => `
      <div class="at-row" data-mailbox-id="${escapeHtml(mb.id)}">
        <div class="at-row-main">
          <strong>${escapeHtml(mb.address)}</strong>
          ${mb.displayName ? `<span class="at-dim">${escapeHtml(mb.displayName)}</span>` : ''}
        </div>
        <div class="at-row-sub">
          <span data-role="count">${mb.messages}</span> message(s) ·
          ${(mb.usedBytes / 1024).toFixed(1)} / ${(mb.quotaBytes / 1048576).toFixed(0)} MiB
          <button class="ghost small" data-action="browse" data-mail-busy>browse</button>
          <button class="ghost small" data-action="delete" data-mail-busy>delete</button>
        </div>
        <div class="mail-messages" data-role="messages">${renderMessages(mb.id)}</div>
      </div>`).join('') : '<div class="at-dim">no mailboxes yet — create one above</div>';
    bindMessageClicks();
  }

  function renderMessages(id) {
    const msgs = ui.expanded[id];
    if (!msgs) return '';
    if (!msgs.length) return '<div class="at-dim">INBOX empty — deliver mail through the SMTP port</div>';
    return msgs.map((m) => `
      <div class="mail-msg" data-mailbox-id="${escapeHtml(id)}" data-uid="${m.uid}">
        <span class="at-dim">uid ${m.uid}</span>
        <strong>${escapeHtml(m.subject || '(no subject)')}</strong>
        <span class="at-dim">from ${escapeHtml(m.from)} · ${m.size} bytes${m.flags.length ? ` · ${escapeHtml(m.flags.join(' '))}` : ''}</span>
      </div>`).join('');
  }

  function bindMessageClicks() {
    container.querySelectorAll('.mail-msg').forEach((el) => {
      el.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        const msg = await api(`/api/mail/mailboxes/${el.dataset.mailboxId}/messages/${el.dataset.uid}`);
        ui.openMessage = msg;
        renderOpenMessage();
      });
    });
  }

  async function browseMailbox(row) {
    const id = row.dataset.mailboxId;
    const data = await api(`/api/mail/mailboxes/${id}/messages`);
    ui.expanded[id] = data.messages;
    renderMailboxes();
  }

  function renderOpenMessage() {
    const el = container.querySelector('#mail-open');
    if (!el) return;
    if (!ui.openMessage) { el.innerHTML = ''; return; }
    const m = ui.openMessage;
    el.innerHTML = `
      <div class="panel-head"><strong>uid ${m.uid} — ${escapeHtml(m.subject || '(no subject)')}</strong>
      <button class="ghost small" data-action="close-msg">close</button></div>
      <pre class="mail-raw" data-role="raw">${escapeHtml(m.raw)}</pre>`;
    el.querySelector('[data-action="close-msg"]')?.addEventListener('click', () => {
      ui.openMessage = null;
      renderOpenMessage();
    });
  }

  function render() {
    // in-flight form input is operator data — snapshot before re-render, restore after
    const inflight = {};
    container.querySelectorAll('input[id], select[id]').forEach((el) => {
      if (el.value) inflight[el.id] = el.value;
    });
    container.innerHTML = `
      <div class="hub-grid">
        <div class="panel">
          <h3>servers</h3>
          <div class="sky-row" id="mail-servers"></div>
          <div class="sky-row">
            <input id="mail-tls-cert" placeholder="tls cert name (empty = plaintext)" style="width: 210px" />
            <select id="mail-tls-mode" data-mail-busy>
              <option value="implicit">implicit tls</option>
              <option value="starttls">starttls upgrade</option>
            </select>
            <button class="primary" data-action="start" data-mail-busy>start servers</button>
            <button class="ghost" data-action="stop" data-mail-busy>stop servers</button>
          </div>
          <p class="at-dim small">loopback listeners, operator-started, stop with the agency. ports are printed above after start.</p>
          <h3>create mailbox</h3>
          <div class="sky-row">
            <input id="mail-address" placeholder="address — e.g. vaughn@local" />
            <input id="mail-display" placeholder="display name (optional)" />
            <button class="primary" data-action="create" data-mail-busy>create</button>
          </div>
          <div id="mail-credential">${ui.credentialOnce ? `<div class="credential-once" data-role="credential"><strong>credential (shown once — copy now):</strong> <code>${escapeHtml(ui.credentialOnce)}</code></div>` : ''}</div>
        </div>
        <div class="panel">
          <h3>mailboxes</h3>
          <div id="mail-mailboxes" class="at-list"></div>
          <div id="mail-open"></div>
        </div>
        <div class="panel wide">
          <h3>output</h3>
          <pre class="output" id="mail-output">${escapeHtml(ui.output)}</pre>
          <p class="boundary" data-role="boundary">honest boundary: loopback/LAN SMTP+IMAP subsets — TLS in two real modes with local-CA certs (implicit SMTPS/IMAPS or STARTTLS mid-session upgrade, RFC 3207/2595), no internet MX reception (needs DNS/port 25/static IP — owner infrastructure), no relaying of any kind: mail is accepted ONLY for hosted mailboxes, so open relay is impossible by construction, not configuration. protocol subsets are documented — no IDLE, no PIPELINING, INBOX only.</p>
        </div>
      </div>`;

    for (const [id, value] of Object.entries(inflight)) {
      const el = container.querySelector(`#${CSS.escape(id)}`);
      if (el && !el.value) el.value = value;
    }

    container.querySelector('[data-action="start"]')?.addEventListener('click', async () => {
      setBusy(true);
      try {
        const tlsCertName = container.querySelector('#mail-tls-cert')?.value.trim() || null;
        const tlsMode = container.querySelector('#mail-tls-mode')?.value || 'implicit';
        const res = await api('/api/mail/start', { method: 'POST', body: JSON.stringify(tlsCertName ? { tlsCertName, tlsMode } : {}) });
        setOutput(`servers started — smtp ${res.smtp.host}:${res.smtp.port}, imap ${res.imap.host}:${res.imap.port}\npoint any client at these; mail is accepted ONLY for hosted mailboxes`);
        await refresh();
      } catch (e) { setOutput(`start refused: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('[data-action="stop"]')?.addEventListener('click', async () => {
      setBusy(true);
      try {
        await api('/api/mail/stop', { method: 'POST', body: '{}' });
        setOutput('servers stopped — sockets closed, no listeners remain');
        await refresh();
      } catch (e) { setOutput(`stop failed: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('[data-action="create"]')?.addEventListener('click', async () => {
      const address = container.querySelector('#mail-address').value.trim();
      const displayName = container.querySelector('#mail-display').value.trim() || null;
      if (!address) { setOutput('address required'); return; }
      setBusy(true);
      try {
        const res = await api('/api/mail/mailboxes', { method: 'POST', body: JSON.stringify({ address, displayName }) });
        ui.credentialOnce = res.credential;
        setOutput(`mailbox ${res.mailbox.address} created. the credential above is the only copy — only its hash persists. use it for IMAP LOGIN as: ${res.mailbox.address} / <credential>`);
        render();
        await refresh();
      } catch (e) { setOutput(`create refused: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('#mail-mailboxes')?.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-action]');
      if (!btn) return;
      const row = ev.target.closest('[data-mailbox-id]');
      if (!row) return;
      if (btn.dataset.action === 'browse') {
        try { await browseMailbox(row); } catch (e) { setOutput(`browse failed: ${e.message}`); }
      } else if (btn.dataset.action === 'delete') {
        setBusy(true);
        try {
          const res = await api(`/api/mail/mailboxes/${row.dataset.mailboxId}/delete`, { method: 'POST', body: '{}' });
          setOutput(`mailbox ${res.deleted} and all its messages deleted`);
          await refresh();
        } catch (e) { setOutput(`delete failed: ${e.message}`); } finally { setBusy(false); }
      }
    });
  }

  render();
  renderOpenMessage();
  refresh().catch((e) => setOutput(`load failed: ${e.message}`));
  onRefresh?.(() => refresh().catch(() => {}));
}
