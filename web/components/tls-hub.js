// TLS termination surface: local CA, certificate issuance, TLS-terminating reverse proxies.
// Everything display-critical is state-backed; in-flight form input is snapshot+restored
// across re-renders (operator data-loss class fixed fleet-wide).
const ui = {
  data: null,
  output: 'Create the local CA (real openssl x509), issue a service certificate, then start a TLS proxy in front of any loopback backend. Download the CA cert to pin trust in clients.',
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

export function renderTlsHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#tls-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-tls-busy]').forEach((el) => { el.disabled = busy; });
  }

  async function refresh() {
    ui.data = await api('/api/tls');
    renderLists();
  }

  function renderLists() {
    if (!ui.data) return;
    const certEl = container.querySelector('#tls-certs');
    if (certEl) {
      const certs = ui.data.certs || [];
      certEl.innerHTML = certs.length ? certs.map((c) => `
        <div class="at-row"><div class="at-row-main"><strong>${escapeHtml(c.name)}</strong>
        <span class="at-dim">fp ${escapeHtml((c.fingerprint || '').slice(0, 23))}… · expires ${escapeHtml(c.notAfter || '?')}</span></div></div>`).join('')
        : '<div class="at-dim">no service certificates yet</div>';
    }
    const proxyEl = container.querySelector('#tls-proxies');
    if (proxyEl) {
      const proxies = ui.data.proxies || [];
      proxyEl.innerHTML = proxies.length ? proxies.map((p) => `
        <div class="at-row" data-proxy-id="${escapeHtml(p.id)}">
          <div class="at-row-main"><strong>${escapeHtml(p.name)}</strong>
          <span class="at-dim" data-role="proxy-state-${escapeHtml(p.id)}">tls :${p.listen_port} → ${escapeHtml(p.backend_host)}:${p.backend_port} — ${p.live ? `listening, ${p.counters?.accepted ?? 0} TLS connections accepted, ${p.counters?.rejected ?? 0} rejected` : escapeHtml(p.status)}</span></div>
          <div class="at-row-sub">${p.live ? `<button class="ghost small" data-action="stop" data-tls-busy>stop</button>` : ''}</div>
        </div>`).join('')
        : '<div class="at-dim">no proxies yet</div>';
    }
    const caEl = container.querySelector('#tls-ca-state');
    if (caEl) {
      caEl.innerHTML = ui.data.ca
        ? `<strong>CA exists</strong> — fp ${escapeHtml((ui.data.ca.fingerprint || '').slice(0, 31))}… · expires ${escapeHtml(ui.data.ca.notAfter)} · <a href="/api/tls/ca.pem" target="_blank" rel="noopener" data-role="ca-download">download ca.pem to pin trust</a>`
        : 'no CA yet — create one below';
    }
  }

  function render() {
    const inflight = {};
    container.querySelectorAll('input[id], select[id]').forEach((el) => {
      if (el.value) inflight[el.id] = el.value;
    });
    container.innerHTML = `
      <div class="hub-grid">
        <div class="panel">
          <h3>certificate authority</h3>
          <div id="tls-ca-state" class="at-dim"></div>
          <div class="sky-row">
            <input id="tls-ca-cn" placeholder="CA common name" />
            <button class="primary" data-action="create-ca" data-tls-busy>create ca</button>
          </div>
          <h3>issue service certificate</h3>
          <div class="sky-row">
            <input id="tls-cert-name" placeholder="cert name (svc-web)" />
            <input id="tls-cert-sans" placeholder="sans (localhost,127.0.0.1)" style="width: 220px" />
            <button class="primary" data-action="issue" data-tls-busy>issue</button>
          </div>
          <div id="tls-certs" class="at-list"></div>
        </div>
        <div class="panel">
          <h3>tls proxies</h3>
          <div class="sky-row">
            <input id="tls-proxy-cert" placeholder="cert name" />
            <input id="tls-proxy-backend" placeholder="backend port" style="width: 110px" />
            <input id="tls-proxy-listen" placeholder="listen (0=auto)" style="width: 120px" />
            <label style="display:flex;align-items:center;gap:4px;font-size:11px" title="off = loopback only (127.0.0.1); on = the whole LAN can reach this proxy (0.0.0.0)"><input type="checkbox" id="tls-proxy-wide" /> LAN</label>
            <button class="primary" data-action="start" data-tls-busy>start proxy</button>
          </div>
          <div id="tls-proxies" class="at-list"></div>
        </div>
        <div class="panel wide">
          <h3>output</h3>
          <pre class="output" id="tls-output">${escapeHtml(ui.output)}</pre>
          <p class="boundary" data-role="boundary">honest boundary: certificates are real x509 through openssl and termination is real TLS 1.2+ through node:tls — but the CA is self-signed, so clients must explicitly trust ca.pem or pinning fails; there is no public PKI, no Let's Encrypt (needs real domain ownership proof), and no internet exposure path. backend traffic behind the proxy is plaintext on loopback — the proxy terminates TLS, it does not re-encrypt onward.</p>
        </div>
      </div>`;

    for (const [id, value] of Object.entries(inflight)) {
      const el = container.querySelector(`#${CSS.escape(id)}`);
      if (el && !el.value) el.value = value;
    }

    container.querySelector('[data-action="create-ca"]')?.addEventListener('click', async () => {
      setBusy(true);
      try {
        const cn = container.querySelector('#tls-ca-cn').value.trim() || 'Scott OS Local CA';
        const res = await api('/api/tls/ca', { method: 'POST', body: JSON.stringify({ commonName: cn }) });
        setOutput(`CA created — real x509 root\nfingerprint: ${res.fingerprint}\nexpires: ${res.notAfter}`);
        await refresh();
      } catch (e) { setOutput(`CA creation refused honestly: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('[data-action="issue"]')?.addEventListener('click', async () => {
      const name = container.querySelector('#tls-cert-name').value.trim();
      if (!name) { setOutput('cert name required'); return; }
      setBusy(true);
      try {
        const sans = container.querySelector('#tls-cert-sans').value.split(',').map((s) => s.trim()).filter(Boolean);
        const res = await api('/api/tls/certs', { method: 'POST', body: JSON.stringify({ name, sans: sans.length ? sans : undefined }) });
        setOutput(`certificate "${res.name}" issued and chain-verified by openssl before this claim\nissuer: ${res.issuer}\nfingerprint: ${res.fingerprint}\nexpires: ${res.notAfter}`);
        await refresh();
      } catch (e) { setOutput(`issuance refused honestly: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('[data-action="start"]')?.addEventListener('click', async () => {
      const certName = container.querySelector('#tls-proxy-cert').value.trim();
      const backendPort = Number(container.querySelector('#tls-proxy-backend').value.trim());
      const listenPort = Number(container.querySelector('#tls-proxy-listen').value.trim() || 0);
      if (!certName || !backendPort) { setOutput('cert name and backend port required'); return; }
      setBusy(true);
      try {
        const wide = container.querySelector('#tls-proxy-wide').checked;
        const res = await api('/api/tls/proxies', { method: 'POST', body: JSON.stringify({ certName, backendPort, listenPort, listenHost: wide ? '0.0.0.0' : '127.0.0.1' }) });
        const bindTruth = res.listen_host === '0.0.0.0' || res.listen_host === '::' ? `WIDE BIND ${res.listen_host} — the whole LAN can reach this proxy` : `loopback-only (${res.listen_host}) — not reachable from other machines`;
        setOutput(`proxy listening on :${res.listen_port} → 127.0.0.1:${backendPort}\nbind: ${bindTruth}\nTLS 1.2+ terminated here; plaintext to the loopback backend`);
        await refresh();
      } catch (e) { setOutput(`proxy start refused honestly: ${e.message}`); } finally { setBusy(false); }
    });

    container.querySelector('#tls-proxies')?.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-action="stop"]');
      if (!btn) return;
      const row = ev.target.closest('[data-proxy-id]');
      setBusy(true);
      try {
        await api(`/api/tls/proxies/${row.dataset.proxyId}/stop`, { method: 'POST', body: '{}' });
        setOutput(`proxy ${row.dataset.proxyId} stopped — port closed`);
        await refresh();
      } catch (e) { setOutput(`stop failed: ${e.message}`); } finally { setBusy(false); }
    });
  }

  render();
  renderLists();
  refresh().catch((e) => setOutput(`load failed: ${e.message}`));
  onRefresh?.(() => refresh().catch(() => {}));
}
