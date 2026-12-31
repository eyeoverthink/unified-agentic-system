// Model Command Center: local GGUF runtime lifecycle, Tailscale/remote endpoints,
// Hugging Face acquisition, exact model-backed agents, and multi-agent crews.
// The panel's honesty boundary is visible in the UI: file presence is not inference,
// MLX is not executed on this Windows llama.cpp lane, and remote HTTP stays loopback/tailnet-only.
const ui = {
  caps: null,
  weights: [],
  runtimes: [],
  endpoints: [],
  bindings: [],
  downloads: [],
  agents: [],
  hfResults: [],
  hfFiles: {},
  tailscale: null,
  tsProbes: {},
  output: 'Model Command Center ready. Scan local weights, start a GGUF runtime, probe it, then bind an agent to that exact backend.',
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function fmtBytes(n) {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MiB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}

function shortId(id) {
  return String(id || '').length > 18 ? `${String(id).slice(0, 12)}…` : String(id || '');
}

export function renderModelCenter(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#mc-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-mc-busy]').forEach((el) => { el.disabled = busy; });
    const badge = container.querySelector('#mc-busy-badge');
    if (badge) badge.textContent = busy ? 'working…' : 'ready';
  }

  async function refresh() {
    const [caps, weights, runtimes, endpoints, bindings, downloads, agents] = await Promise.all([
      api('/api/model-center/capabilities'),
      api('/api/weights?limit=160'),
      api('/api/model-center/runtimes'),
      api('/api/model-center/endpoints'),
      api('/api/model-center/agents'),
      api('/api/weights/downloads'),
      api('/api/agents'),
    ]);
    ui.caps = caps;
    ui.weights = Array.isArray(weights) ? weights : [];
    ui.runtimes = Array.isArray(runtimes) ? runtimes : [];
    ui.endpoints = Array.isArray(endpoints) ? endpoints : [];
    ui.bindings = Array.isArray(bindings) ? bindings : [];
    ui.downloads = Array.isArray(downloads) ? downloads : [];
    ui.agents = Array.isArray(agents) ? agents : [];
    ui.tailscale = caps?.tailscale || null;
    renderCaps();
    renderInventory();
    renderRuntimes();
    renderHfResults();
    renderDownloads();
    renderTailscale();
    renderEndpoints();
    renderBindings();
    populateBackendSelects();
  }

  async function action(fn) {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setOutput(`Error: ${e.message}`);
    }
    try { await refresh(); } catch (e) { setOutput(`refresh failed: ${e.message}`); }
    setBusy(false);
  }

  function renderCaps() {
    const el = container.querySelector('#mc-caps');
    if (!el) return;
    const llama = ui.caps?.llama || {};
    const inv = ui.caps?.inventory || {};
    const counts = ui.caps?.counts || {};
    const devices = (llama.devices || []).map((d) => `${escapeHtml(d.id)} ${d.freeMiB != null ? `${Math.round(d.freeMiB / 1024)}G free` : ''}`.trim()).join(' · ');
    el.innerHTML = `
      <span class="sky-pill ${llama.available ? 'ok' : 'bad'}" title="${escapeHtml(llama.boundary || '')}">llama.cpp ${llama.available ? 'available' : 'unavailable'}</span>
      <span class="sky-pill">${escapeHtml(devices || llama.acceleration || 'no devices reported')}</span>
      <span class="sky-pill">${inv.total ?? 0} weights · ${fmtBytes(inv.totalBytes ?? 0)}</span>
      <span class="sky-pill ${counts.running ? 'ok' : ''}">${counts.running ?? 0}/${counts.runtimes ?? 0} runtimes live</span>
      <span class="sky-pill">${counts.endpoints ?? 0} endpoints · ${counts.boundAgents ?? 0} bound agents</span>
      <span class="sky-pill warn">API-key protected runtimes</span>
      <span class="sky-pill warn">MLX inventory/download only here — no Windows MLX execution claim</span>
    `;
  }

  function renderInventory() {
    const el = container.querySelector('#mc-weight-rows');
    if (!el) return;
    if (!ui.weights.length) {
      el.innerHTML = '<div class="at-empty">No weights inventoried yet. Scan Ollama or scan a directory containing GGUF files.</div>';
      return;
    }
    el.innerHTML = ui.weights.slice(0, 36).map((w) => {
      const runnable = w.format === 'gguf' && w.present;
      return `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(w.ollama_tag || w.filename)}</strong>
          <span>
            <span class="sky-pill">${escapeHtml(w.format)}</span>
            <span class="sky-pill ${w.present ? 'ok' : 'bad'}">${w.present ? 'present' : 'missing'}</span>
            <span class="sky-pill ${w.hash_state === 'unhashed' ? 'warn' : 'ok'}">${escapeHtml(w.hash_state)}</span>
          </span>
          <span class="at-meta">${fmtBytes(w.bytes)}${w.arch?.architecture ? ` · ${escapeHtml(w.arch.architecture)}` : ''}${w.arch?.name ? ` · ${escapeHtml(w.arch.name)}` : ''}${w.arch?.params ? ` · ${(w.arch.params / 1e9).toFixed(1)}B` : ''}</span>
          <span class="at-meta">${escapeHtml(w.path)}</span>
          ${!runnable ? '<span class="at-note">not directly servable by this llama.cpp lane — inventory/download only unless you register a compatible external endpoint</span>' : ''}
        </div>
        <div class="at-row-actions">
          ${runnable ? `<button data-mc-busy data-start-weight="${escapeHtml(w.id)}" title="Start llama.cpp with the launch settings below">Serve</button>` : ''}
        </div>
      </div>`;
    }).join('');
    el.querySelectorAll('[data-start-weight]').forEach((btn) => btn.addEventListener('click', () => startRuntime(btn.dataset.startWeight)));
  }

  function runtimeStatusPill(r) {
    const cls = r.status === 'running' ? 'ok' : ['failed', 'orphaned'].includes(r.status) ? 'bad' : 'warn';
    return `<span class="sky-pill ${cls}">${escapeHtml(r.status)}${r.live ? ' live' : ''}</span>`;
  }

  function renderRuntimes() {
    const el = container.querySelector('#mc-runtime-rows');
    if (!el) return;
    if (!ui.runtimes.length) {
      el.innerHTML = '<div class="at-empty">No managed runtimes yet. Serve a GGUF from the inventory.</div>';
      return;
    }
    el.innerHTML = ui.runtimes.map((r) => `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(r.alias)}</strong> <code>${escapeHtml(r.id)}</code>
          <span>${runtimeStatusPill(r)}<span class="sky-pill">pid ${escapeHtml(r.pid ?? '—')}</span><span class="sky-pill">${escapeHtml(r.config?.device || 'auto device')}</span><span class="sky-pill">ctx ${escapeHtml(r.config?.ctxSize ?? '')}</span>${r.config?.exposeTailnet ? '<span class="sky-pill warn">tailnet exposed</span>' : '<span class="sky-pill ok">loopback only</span>'}</span>
          <span class="at-meta">${escapeHtml(r.endpoint || '')} · API key required (stored in vault, never shown)</span>
          <span class="at-meta">${escapeHtml(r.model_path || '')}</span>
          ${r.last_error ? `<div class="at-purpose">${escapeHtml(r.last_error)}</div>` : ''}
        </div>
        <div class="at-row-actions">
          ${r.status === 'running' ? `<button data-mc-busy data-smoke="${escapeHtml(r.id)}">Smoke chat</button><button data-mc-busy data-stop="${escapeHtml(r.id)}">Stop</button>` : ''}
          <button data-mc-busy data-log="${escapeHtml(r.id)}">Log</button>
        </div>
      </div>
    `).join('');
    el.querySelectorAll('[data-smoke]').forEach((btn) => btn.addEventListener('click', () => action(async () => {
      const res = await api(`/api/model-center/runtimes/${encodeURIComponent(btn.dataset.smoke)}/smoke`, { method: 'POST', body: '{}' });
      setOutput({ smoke: res, proof: 'a real chat completion returned from the managed endpoint' });
    })));
    el.querySelectorAll('[data-stop]').forEach((btn) => btn.addEventListener('click', () => {
      const ok = globalThis.confirm ? globalThis.confirm('Stop this llama.cpp runtime? The process tree will be terminated and its router profile disabled.') : false;
      if (!ok) return;
      action(async () => {
        const res = await api(`/api/model-center/runtimes/${encodeURIComponent(btn.dataset.stop)}/stop`, { method: 'POST', body: '{}' });
        setOutput({ stopped: res.id, status: res.status });
      });
    }));
    el.querySelectorAll('[data-log]').forEach((btn) => btn.addEventListener('click', () => action(async () => {
      const res = await api(`/api/model-center/runtimes/${encodeURIComponent(btn.dataset.log)}/log`);
      setOutput(res.log || '(empty log)');
    })));
  }

  function renderHfResults() {
    const el = container.querySelector('#mc-hf-results');
    if (!el) return;
    if (!ui.hfResults.length) {
      el.innerHTML = '<div class="at-empty">No Hugging Face search results yet. Search GGUF, MLX, or safetensors repos.</div>';
      return;
    }
    el.innerHTML = ui.hfResults.map((m) => {
      const files = ui.hfFiles[m.id]?.files || [];
      return `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(m.id)}</strong>
          <span><span class="sky-pill">${escapeHtml(m.format || 'unknown')}</span>${m.gated ? '<span class="sky-pill warn">gated</span>' : ''}${m.private ? '<span class="sky-pill warn">private</span>' : ''}<span class="sky-pill">${escapeHtml(m.downloads ?? 0)} downloads</span></span>
          <span class="at-meta">${escapeHtml((m.filesPreview || []).slice(0, 4).join(' · '))}</span>
          ${ui.hfFiles[m.id] ? `<div class="mc-file-list">${files.slice(0, 18).map((f) => `
            <div class="at-row">
              <div class="at-row-main">
                <code>${escapeHtml(f.path)}</code>
                <span class="at-meta">${escapeHtml(f.format)} · ${fmtBytes(f.size)} · ${f.sha256 ? `sha256 pinned ${escapeHtml(f.sha256.slice(0, 12))}…` : 'no HF sha256 published — download is unverified beyond TLS'}</span>
              </div>
              <div class="at-row-actions"><button data-mc-busy data-hf-download="${escapeHtml(m.id)}::${escapeHtml(f.path)}">Download</button></div>
            </div>`).join('')}</div>` : ''}
        </div>
        <div class="at-row-actions"><button data-mc-busy data-hf-files="${escapeHtml(m.id)}">Files</button></div>
      </div>`;
    }).join('');
    el.querySelectorAll('[data-hf-files]').forEach((btn) => btn.addEventListener('click', () => action(async () => {
      const repo = btn.dataset.hfFiles;
      const tokenVaultId = container.querySelector('#mc-hf-token-ref')?.value?.trim() || null;
      const res = await api(`/api/model-center/hf/files?repo=${encodeURIComponent(repo)}${tokenVaultId ? `&tokenVaultId=${encodeURIComponent(tokenVaultId)}` : ''}`);
      ui.hfFiles[repo] = res;
      setOutput({ repo, files: res.count, provenance: res.provenance });
      renderHfResults();
    })));
    el.querySelectorAll('[data-hf-download]').forEach((btn) => btn.addEventListener('click', () => {
      const encoded = btn.dataset.hfDownload;
      const sep = encoded.indexOf('::');
      const repo = encoded.slice(0, sep);
      const file = encoded.slice(sep + 2);
      const meta = (ui.hfFiles[repo]?.files || []).find((f) => f.path === file);
      const ok = globalThis.confirm ? globalThis.confirm(`Download this model artifact?\n\n${repo}/${file}\nSize: ${fmtBytes(meta?.size)}\nsha256 pinned: ${meta?.sha256 ? 'yes' : 'no'}\n\nThis is a real network transfer.`) : false;
      if (!ok) return;
      action(async () => {
        const tokenVaultId = container.querySelector('#mc-hf-token-ref')?.value?.trim() || null;
        const res = await api('/api/model-center/hf/download', { method: 'POST', body: JSON.stringify({ repo, file, tokenVaultId }) });
        setOutput({ started: res.id, file: res.file, expectedBytes: res.expectedBytes, sha256Pinned: res.sha256Pinned });
      });
    }));
  }

  function renderDownloads() {
    const el = container.querySelector('#mc-download-rows');
    if (!el) return;
    if (!ui.downloads.length) {
      el.innerHTML = '<div class="at-empty">No downloads yet.</div>';
      return;
    }
    el.innerHTML = ui.downloads.slice(0, 12).map((d) => {
      const pct = d.bytes_total ? Math.round((100 * d.bytes_done) / d.bytes_total) : null;
      return `
      <div class="at-row">
        <div class="at-row-main">
          <code>${escapeHtml(d.id)}</code>
          <span class="sky-pill ${d.status === 'completed' ? 'ok' : d.status === 'failed' ? 'bad' : 'warn'}">${escapeHtml(d.status)}</span>
          <span class="at-meta">${fmtBytes(d.bytes_done)}${d.bytes_total ? ` / ${fmtBytes(d.bytes_total)}${pct !== null ? ` (${pct}%)` : ''}` : ''}</span>
          ${d.sha256_actual ? `<span class="at-meta">sha256 ${escapeHtml(d.sha256_actual.slice(0, 16))}…${d.sha256_expected ? ' verified' : ''}</span>` : ''}
          ${d.error ? `<div class="at-purpose">${escapeHtml(d.error)}</div>` : ''}
        </div>
      </div>`;
    }).join('');
  }

  function renderTailscale() {
    const el = container.querySelector('#mc-tailscale');
    if (!el) return;
    const ts = ui.tailscale || {};
    if (!ts.available) {
      el.innerHTML = `<div class="at-empty">Tailscale unavailable: ${escapeHtml(ts.error || ts.boundary || 'not detected')}</div>`;
      return;
    }
    const peers = (ts.peers || []).slice(0, 10);
    el.innerHTML = `
      <div class="at-row">
        <div class="at-row-main">
          <strong>this machine</strong>
          <span><span class="sky-pill ${ts.backendState === 'Running' ? 'ok' : 'warn'}">${escapeHtml(ts.backendState)}</span><span class="sky-pill">${escapeHtml(ts.tailnet || ts.magicDNSSuffix || 'tailnet')}</span></span>
          <span class="at-meta">${escapeHtml(ts.self?.hostname || '')} · ${escapeHtml((ts.self?.ips || []).join(', '))}</span>
        </div>
      </div>
      ${peers.map((p) => {
        const probeHost = (p.ips || []).find((ip) => ip.startsWith('100.')) || p.dnsName;
        const probe = probeHost ? ui.tsProbes[probeHost] : null;
        return `
        <div class="at-row">
          <div class="at-row-main">
            <strong>${escapeHtml(p.hostname || p.dnsName || p.id)}</strong>
            <span><span class="sky-pill ${p.online ? 'ok' : 'bad'}">${p.online ? 'online' : 'offline'}</span><span class="sky-pill">${escapeHtml(p.os || 'unknown os')}</span>${p.exitNode ? '<span class="sky-pill warn">exit node</span>' : ''}</span>
            <span class="at-meta">${escapeHtml((p.ips || []).join(', '))}${p.dnsName ? ` · ${escapeHtml(p.dnsName)}` : ''}</span>
            ${probe ? `<div class="mc-file-list">${probe.candidates.length ? probe.candidates.map((c) => `
              <div class="at-row">
                <div class="at-row-main">
                  <code>${escapeHtml(c.url)}</code>
                  <span class="at-meta">${escapeHtml(c.driver)}${c.authRequired ? ' · auth required — shape unproven' : ''} · ${escapeHtml((c.models || []).slice(0, 4).join(', ') || 'no model names returned')}</span>
                  <span class="at-note">${escapeHtml(c.proof || '')}</span>
                </div>
                <div class="at-row-actions"><button data-mc-busy data-ts-use-url="${escapeHtml(c.url)}" data-ts-use-driver="${escapeHtml(c.driver)}" data-ts-use-model="${escapeHtml(c.models?.[0] || '')}" data-ts-use-label="${escapeHtml(p.hostname || probe.host)}">Use endpoint</button></div>
              </div>`).join('') : '<div class="at-note">No Ollama/OpenAI-shaped model service answered on the bounded default ports. Nothing was registered.</div>'}</div>` : ''}
          </div>
          <div class="at-row-actions">
            ${probeHost && p.online ? `<button data-mc-busy data-ts-probe="${escapeHtml(probeHost)}">Probe services</button>` : ''}
          </div>
        </div>`;
      }).join('')}
      <div class="at-note">Service probes are operator-initiated, tailnet-only, and bounded to common model ports 11434/8080/1234. Candidates never auto-register; “Use endpoint” only pre-fills the explicit registration form.</div>
    `;
    el.querySelectorAll('[data-ts-probe]').forEach((btn) => btn.addEventListener('click', () => {
      const host = btn.dataset.tsProbe;
      const ok = globalThis.confirm ? globalThis.confirm(`Probe common model-service ports on tailnet host ${host}?\n\nThis makes a bounded set of real HTTP requests and registers nothing automatically.`) : false;
      if (!ok) return;
      action(async () => {
        const res = await api('/api/model-center/tailscale/probe', { method: 'POST', body: JSON.stringify({ host }) });
        ui.tsProbes[host] = res;
        setOutput({ host, candidates: res.candidates.length, boundary: res.boundary });
        renderTailscale();
      });
    }));
    el.querySelectorAll('[data-ts-use-url]').forEach((btn) => btn.addEventListener('click', () => {
      const label = container.querySelector('#mc-endpoint-label');
      const url = container.querySelector('#mc-endpoint-url');
      const driver = container.querySelector('#mc-endpoint-driver');
      const model = container.querySelector('#mc-endpoint-model');
      if (label) label.value = `${btn.dataset.tsUseLabel || 'tailscale'} endpoint`;
      if (url) url.value = btn.dataset.tsUseUrl || '';
      if (driver) driver.value = btn.dataset.tsUseDriver === 'ollama' ? 'ollama' : 'openai-compat';
      if (model) model.value = btn.dataset.tsUseModel || '';
      url?.focus();
      url?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setOutput('Endpoint candidate pre-filled. Review driver/model/key, then explicitly Register + probe.');
    }));
  }

  function renderEndpoints() {
    const el = container.querySelector('#mc-endpoint-rows');
    if (!el) return;
    if (!ui.endpoints.length) {
      el.innerHTML = '<div class="at-empty">No remote endpoints registered. Add a Tailscale or HTTPS OpenAI/Ollama endpoint.</div>';
      return;
    }
    el.innerHTML = ui.endpoints.map((ep) => `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(ep.label)}</strong> <code>${escapeHtml(ep.id)}</code>
          <span><span class="sky-pill ${ep.status === 'online' ? 'ok' : ep.status === 'error' ? 'bad' : 'warn'}">${escapeHtml(ep.status)}</span><span class="sky-pill">${escapeHtml(ep.driver)}</span><span class="sky-pill ${ep.enabled ? 'ok' : 'bad'}">${ep.enabled ? 'enabled' : 'disabled'}</span><span class="sky-pill">${ep.api_key_ref ? 'vault key' : 'no key'}</span></span>
          <span class="at-meta">${escapeHtml(ep.url)} · models: ${escapeHtml((ep.models || []).slice(0, 6).join(', ') || 'none probed')}</span>
          ${ep.meta?.modelHintMiss ? `<div class="at-note">model '${escapeHtml(ep.meta.modelHintMiss)}' was not found on this server — choose an exact model below. Until then only agents already bound to a model that is still listed here get answers.</div>` : ''}
          ${ep.models?.length ? `<label class="at-note">Exact model <select data-mc-busy data-endpoint-model-select="${escapeHtml(ep.id)}">${ep.models.includes(ep.meta?.selectedModel) ? '' : '<option value="" selected disabled>choose a model…</option>'}${ep.models.map((m) => `<option value="${escapeHtml(m)}" ${m === ep.meta?.selectedModel ? 'selected' : ''}>${escapeHtml(m)}</option>`).join('')}</select></label><div class="at-note">Applies to agents created/re-created after this selection; existing bindings remain pinned to their recorded model.</div>` : ''}
          ${ep.last_error ? `<div class="at-purpose">${escapeHtml(ep.last_error)}</div>` : ''}
        </div>
        <div class="at-row-actions">
          <button data-mc-busy data-probe-endpoint="${escapeHtml(ep.id)}">Probe</button>
          <button data-mc-busy data-toggle-endpoint="${escapeHtml(ep.id)}" data-enabled="${ep.enabled ? '1' : '0'}">${ep.enabled ? 'Disable' : 'Enable'}</button>
          <button data-mc-busy data-delete-endpoint="${escapeHtml(ep.id)}">Delete</button>
        </div>
      </div>
    `).join('');
    el.querySelectorAll('[data-probe-endpoint]').forEach((btn) => btn.addEventListener('click', () => action(async () => {
      const res = await api(`/api/model-center/endpoints/${encodeURIComponent(btn.dataset.probeEndpoint)}/probe`, { method: 'POST', body: '{}' });
      setOutput(res.ok
        ? { probed: res.endpoint.id, models: res.models, latencyMs: res.latencyMs, ...(res.hintMiss ? { warning: `model '${res.hintMiss}' was not found on this server — choose an exact model; until then only agents already bound to a model that is still listed get answers` } : {}) }
        : { probeFailed: res.error });
    })));
    el.querySelectorAll('[data-toggle-endpoint]').forEach((btn) => btn.addEventListener('click', () => action(async () => {
      const enabled = btn.dataset.enabled !== '1';
      const res = await api(`/api/model-center/endpoints/${encodeURIComponent(btn.dataset.toggleEndpoint)}/enabled`, { method: 'POST', body: JSON.stringify({ enabled }) });
      setOutput({ endpoint: res.id, enabled: res.enabled });
    })));
    el.querySelectorAll('[data-delete-endpoint]').forEach((btn) => btn.addEventListener('click', () => {
      const endpoint = ui.endpoints.find((x) => x.id === btn.dataset.deleteEndpoint);
      const ok = globalThis.confirm ? globalThis.confirm(`Delete endpoint registration "${endpoint?.label || btn.dataset.deleteEndpoint}"?\n\nIts router profile will be disabled. A vault key owned by this endpoint will be retired; shared operator vault references are preserved. Existing bound agents will fail honestly rather than fall back.`) : false;
      if (!ok) return;
      action(async () => {
        const res = await api(`/api/model-center/endpoints/${encodeURIComponent(btn.dataset.deleteEndpoint)}`, { method: 'DELETE' });
        setOutput({ deleted: res.id, credentialRetired: res.credentialRetired, sharedCredentialPreserved: res.sharedCredentialPreserved });
      });
    }));
    el.querySelectorAll('[data-endpoint-model-select]').forEach((sel) => sel.addEventListener('change', () => action(async () => {
      const res = await api(`/api/model-center/endpoints/${encodeURIComponent(sel.dataset.endpointModelSelect)}/model`, { method: 'POST', body: JSON.stringify({ model: sel.value }) });
      setOutput({ endpoint: res.id, exactModel: res.meta?.selectedModel, proof: 'future exact-bound agents use this model only' });
    })));
  }

  function agentName(id) {
    return ui.agents.find((a) => a.id === id)?.name || id;
  }

  function renderBindings() {
    const el = container.querySelector('#mc-binding-rows');
    if (!el) return;
    if (!ui.bindings.length) {
      el.innerHTML = '<div class="at-empty">No exact-bound agents yet. Create one after a runtime or endpoint is healthy.</div>';
      return;
    }
    el.innerHTML = ui.bindings.map((b) => `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(agentName(b.agent_id))}</strong> <code>${escapeHtml(b.agent_id)}</code>
          <span><span class="sky-pill ok">exact backend</span><span class="sky-pill">${escapeHtml(b.backend_label)}</span>${b.model ? `<span class="sky-pill">model ${escapeHtml(b.model)}</span>` : ''}</span>
          <span class="at-meta">profile ${escapeHtml(b.profile_id)}${b.runtime_id ? ` · runtime ${escapeHtml(shortId(b.runtime_id))}` : ''}${b.endpoint_id ? ` · endpoint ${escapeHtml(shortId(b.endpoint_id))}` : ''}</span>
        </div>
      </div>
    `).join('');
  }

  function populateBackendSelects() {
    const options = [
      ...ui.runtimes.filter((r) => r.status === 'running').map((r) => ({ value: `runtime:${r.id}`, label: `runtime: ${r.alias}` })),
      ...ui.endpoints.filter((e) => e.status === 'online' && e.enabled).map((e) => ({ value: `endpoint:${e.id}`, label: `endpoint: ${e.label}${e.meta?.selectedModel ? ` (${e.meta.selectedModel})` : ''}` })),
    ];
    for (const sel of [container.querySelector('#mc-agent-backend'), container.querySelector('#mc-crew-backend')]) {
      if (!sel) continue;
      const cur = sel.value;
      sel.innerHTML = options.length
        ? options.map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`).join('')
        : '<option value="">no healthy runtime/endpoint</option>';
      if (cur && options.some((o) => o.value === cur)) sel.value = cur;
    }
    const chatSel = container.querySelector('#mc-chat-agent');
    if (chatSel) {
      const cur = chatSel.value;
      chatSel.innerHTML = ui.bindings.length
        ? ui.bindings.map((b) => `<option value="${escapeHtml(b.agent_id)}">${escapeHtml(agentName(b.agent_id))} — ${escapeHtml(b.backend_label)}</option>`).join('')
        : '<option value="">no bound agents</option>';
      if (cur && ui.bindings.some((b) => b.agent_id === cur)) chatSel.value = cur;
    }
  }

  function readRuntimeOptions() {
    return {
      ctxSize: Number(container.querySelector('#mc-ctx')?.value) || 4096,
      gpuLayers: container.querySelector('#mc-gpu-layers')?.value ?? 'auto',
      device: container.querySelector('#mc-device')?.value || null,
      threads: Number(container.querySelector('#mc-threads')?.value) || null,
      exposeTailnet: Boolean(container.querySelector('#mc-expose-tailnet')?.checked),
      startupTimeoutMs: (Number(container.querySelector('#mc-start-timeout')?.value) || 180) * 1000,
    };
  }

  function startRuntime(weightId) {
    const weight = ui.weights.find((w) => w.id === weightId);
    const opts = readRuntimeOptions();
    const ok = globalThis.confirm ? globalThis.confirm(`Start llama.cpp for this GGUF?\n\n${weight?.ollama_tag || weight?.filename}\n\nThis consumes real CPU/GPU/memory. The endpoint will require a vault-stored API key.`) : false;
    if (!ok) return;
    action(async () => {
      const res = await api('/api/model-center/runtimes', { method: 'POST', body: JSON.stringify({ weightId, ...opts }) });
      setOutput({ started: res.id, endpoint: res.endpoint, status: res.status, profile: res.profile?.id });
    });
  }

  function backendPayload(raw) {
    if (!raw) throw new Error('choose a healthy backend first');
    const sep = String(raw).indexOf(':');
    const kind = sep >= 0 ? String(raw).slice(0, sep) : '';
    const id = sep >= 0 ? String(raw).slice(sep + 1) : '';
    if (kind === 'runtime' && id) return { runtimeId: id };
    if (kind === 'endpoint' && id) return { endpointId: id };
    throw new Error('invalid backend selection');
  }

  async function scanOllama() {
    await action(async () => {
      const res = await api('/api/weights/scan-ollama', { method: 'POST', body: '{}' });
      setOutput({ reachable: res.reachable, served: res.served, onDisk: res.onDisk, errors: res.errors });
    });
  }

  async function scanDirs() {
    const raw = container.querySelector('#mc-scan-dirs')?.value || '';
    const dirs = raw.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 8);
    if (!dirs.length) { setOutput('enter at least one directory path'); return; }
    await action(async () => {
      const res = await api('/api/weights/scan', { method: 'POST', body: JSON.stringify({ dirs }) });
      setOutput({ found: res.found, inspected: res.inspected, missing: res.missing, errors: res.errors, bounded: res.bounded });
    });
  }

  function renderShell() {
    // The app shell re-renders active tabs on every refresh cycle. Preserve operator input
    // before replacing the DOM so a refresh never destroys a half-composed scan/endpoint/agent form.
    const inFlight = {};
    container.querySelectorAll('input[id], textarea[id], select[id]').forEach((el) => {
      inFlight[el.id] = el.type === 'checkbox' ? { checked: el.checked } : { value: el.value };
    });
    const deviceOptions = (ui.caps?.llama?.devices || []).map((d) => `<option value="${escapeHtml(d.id)}">${escapeHtml(d.id)} — ${escapeHtml(d.name)}</option>`).join('');
    container.innerHTML = `
      <div class="mc-shell">
        <header class="sky-head">
          <div>
            <h2>Model Command Center</h2>
            <p>Local GGUF serving, remote/Tailscale endpoints, Hugging Face acquisition, exact model-backed agents, and small multi-agent crews — with API-key-protected runtimes and explicit privacy boundaries.</p>
          </div>
          <span id="mc-busy-badge" class="sky-pill">ready</span>
        </header>
        <div id="mc-caps" class="sky-caps"></div>

        <div class="at-grid">
          <section class="sky-panel">
            <h3>1 · Local model inventory</h3>
            <div class="at-row-actions" style="margin-bottom:8px">
              <button data-mc-busy id="mc-scan-ollama-btn">Scan Ollama</button>
              <button data-mc-busy id="mc-refresh-btn">Refresh</button>
            </div>
            <label>Directories to scan (one per line)<textarea id="mc-scan-dirs" rows="2" data-mc-busy spellcheck="false" placeholder="V:\\models\\gguf"></textarea></label>
            <button data-mc-busy id="mc-scan-dirs-btn">Scan directories</button>
            <h3 style="margin-top:12px">Runtime launch settings</h3>
            <div class="wt-spec-grid">
              <label>Context <input id="mc-ctx" type="number" value="4096" data-mc-busy></label>
              <label>GPU layers <select id="mc-gpu-layers" data-mc-busy><option value="auto">auto</option><option value="all">all</option><option value="0">0 (CPU)</option><option value="20">20</option><option value="40">40</option><option value="80">80</option></select></label>
              <label>Device <select id="mc-device" data-mc-busy><option value="">llama.cpp auto</option>${deviceOptions}</select></label>
              <label>Threads <input id="mc-threads" type="number" placeholder="auto" data-mc-busy></label>
              <label>Startup timeout (sec) <input id="mc-start-timeout" type="number" value="180" data-mc-busy></label>
              <label>Tailnet expose <input id="mc-expose-tailnet" type="checkbox" data-mc-busy style="width:auto"> <span class="at-note">binds only this machine's tailscale IP, still API-key protected</span></label>
            </div>
            <div id="mc-weight-rows" style="margin-top:10px"></div>
          </section>

          <section class="sky-panel">
            <h3>2 · Managed runtimes</h3>
            <p class="at-note">A runtime is real only after llama.cpp answers <code>/v1/models</code>. Smoke chat proves inference separately. Stop disables the router profile so agents do not call dead backends.</p>
            <div id="mc-runtime-rows"></div>
          </section>
        </div>

        <div class="at-grid">
          <section class="sky-panel">
            <h3>3 · Hugging Face acquisition</h3>
            <label>Search <input id="mc-hf-query" data-mc-busy value="llama gguf" spellcheck="false"></label>
            <div class="wt-spec-grid">
              <label>Format <select id="mc-hf-format" data-mc-busy><option value="gguf">GGUF</option><option value="mlx">MLX</option><option value="safetensors">safetensors</option><option value="all">all</option></select></label>
              <label>HF token vault id (optional) <input id="mc-hf-token-ref" data-mc-busy placeholder="vault id for gated repos"></label>
            </div>
            <button data-mc-busy id="mc-hf-search-btn">Search Hugging Face</button>
            <p class="at-note">Files are downloaded only after explicit confirmation. When HF publishes an LFS sha256, the download manager verifies every byte and deletes corrupt output.</p>
            <div id="mc-hf-results" style="margin-top:10px"></div>
          </section>

          <section class="sky-panel">
            <h3>Downloads</h3>
            <div id="mc-download-rows"></div>
          </section>
        </div>

        <div class="at-grid">
          <section class="sky-panel">
            <h3>4 · Tailscale network</h3>
            <div class="at-row-actions" style="margin-bottom:8px"><button data-mc-busy id="mc-tailscale-refresh">Refresh tailnet</button></div>
            <div id="mc-tailscale"></div>
          </section>

          <section class="sky-panel">
            <h3>5 · Remote endpoints</h3>
            <label>Label <input id="mc-endpoint-label" data-mc-busy placeholder="Mac mini MLX server"></label>
            <label>URL <input id="mc-endpoint-url" data-mc-busy spellcheck="false" placeholder="http://100.x.y.z:8080/v1 or https://host.ts.net/v1"></label>
            <div class="wt-spec-grid">
              <label>Driver <select id="mc-endpoint-driver" data-mc-busy><option value="llamacpp">llama.cpp/OpenAI</option><option value="openai-compat">generic OpenAI-compatible</option><option value="ollama">Ollama</option></select></label>
              <label>Model hint <input id="mc-endpoint-model" data-mc-busy placeholder="optional exact model"></label>
            </div>
            <label>API key (optional — stored in encrypted vault only) <input id="mc-endpoint-key" data-mc-busy type="password" autocomplete="off"></label>
            <button data-mc-busy id="mc-endpoint-register">Register + probe endpoint</button>
            <p class="at-note">Plain HTTP is accepted only on loopback or tailnet addresses. Internet/LAN endpoints must use HTTPS. Keys are never accepted in URLs or written to profile rows.</p>
            <div id="mc-endpoint-rows" style="margin-top:10px"></div>
          </section>
        </div>

        <div class="at-grid">
          <section class="sky-panel">
            <h3>6 · Exact model-backed agents</h3>
            <label>Backend <select id="mc-agent-backend" data-mc-busy></select></label>
            <label>Name <input id="mc-agent-name" data-mc-busy placeholder="Local Researcher"></label>
            <label>Role <input id="mc-agent-role" data-mc-busy value="researcher"></label>
            <label>Prompt <textarea id="mc-agent-prompt" data-mc-busy rows="3" placeholder="Optional custom system prompt"></textarea></label>
            <button data-mc-busy id="mc-agent-create">Create exact-bound agent</button>
            <p class="at-note">Exact binding means the agent uses the configured model on the selected runtime/endpoint only. If it dies or that model fails, the agent fails honestly instead of falling back to another provider or model.</p>
            <div id="mc-binding-rows" style="margin-top:10px"></div>
          </section>

          <section class="sky-panel">
            <h3>7 · Multi-agent crew + chat</h3>
            <label>Crew backend <select id="mc-crew-backend" data-mc-busy></select></label>
            <label>Crew name <input id="mc-crew-name" data-mc-busy placeholder="Local review crew"></label>
            <label>Purpose <input id="mc-crew-purpose" data-mc-busy placeholder="review code and research answers before final output"></label>
            <button data-mc-busy id="mc-crew-create">Create 3-agent workflow crew</button>
            <hr>
            <label>Bound agent <select id="mc-chat-agent" data-mc-busy></select></label>
            <label>Privacy <select id="mc-chat-privacy" data-mc-busy><option value="private">private / local-only</option><option value="normal">normal</option><option value="sealed">sealed</option></select></label>
            <label>Task <textarea id="mc-chat-task" data-mc-busy rows="3" placeholder="Ask the exact-bound agent something"></textarea></label>
            <button data-mc-busy id="mc-chat-send">Send to bound agent</button>
          </section>
        </div>

        <section class="sky-panel">
          <h3>Honest boundaries</h3>
          <div class="at-note">${escapeHtml((ui.caps?.boundaries || []).join(' · ') || 'loading capabilities…')}</div>
        </section>

        <section class="sky-panel">
          <h3>Output</h3>
          <pre id="mc-output" class="at-output"></pre>
        </section>
      </div>
    `;

    for (const [id, prior] of Object.entries(inFlight)) {
      const el = container.querySelector(`#${CSS.escape(id)}`);
      if (!el) continue;
      if ('checked' in prior) el.checked = prior.checked;
      else el.value = prior.value;
    }

    container.querySelector('#mc-scan-ollama-btn')?.addEventListener('click', scanOllama);
    container.querySelector('#mc-scan-dirs-btn')?.addEventListener('click', scanDirs);
    container.querySelector('#mc-refresh-btn')?.addEventListener('click', () => action(async () => setOutput('refreshed')));
    container.querySelector('#mc-hf-search-btn')?.addEventListener('click', () => action(async () => {
      const query = container.querySelector('#mc-hf-query')?.value?.trim();
      const format = container.querySelector('#mc-hf-format')?.value || 'gguf';
      const tokenVaultId = container.querySelector('#mc-hf-token-ref')?.value?.trim() || null;
      if (!query) throw new Error('enter a Hugging Face search query');
      const res = await api(`/api/model-center/hf/search?query=${encodeURIComponent(query)}&format=${encodeURIComponent(format)}${tokenVaultId ? `&tokenVaultId=${encodeURIComponent(tokenVaultId)}` : ''}`);
      ui.hfResults = Array.isArray(res) ? res : [];
      ui.hfFiles = {};
      setOutput({ results: ui.hfResults.length, repos: ui.hfResults.slice(0, 8).map((m) => m.id) });
      renderHfResults();
    }));
    container.querySelector('#mc-tailscale-refresh')?.addEventListener('click', () => action(async () => {
      ui.tailscale = await api('/api/model-center/tailscale');
      setOutput({ tailscale: ui.tailscale.backendState, peers: ui.tailscale.peers?.length ?? 0 });
      renderTailscale();
    }));
    container.querySelector('#mc-endpoint-register')?.addEventListener('click', () => {
      const label = container.querySelector('#mc-endpoint-label')?.value?.trim();
      const url = container.querySelector('#mc-endpoint-url')?.value?.trim();
      if (!label || !url) { setOutput('endpoint label and URL are required'); return; }
      const ok = globalThis.confirm ? globalThis.confirm(`Register and probe this model endpoint?\n\n${url}\n\nThe probe is a real network request. Any API key goes into the encrypted vault, not the endpoint row.`) : false;
      if (!ok) return;
      action(async () => {
        const driver = container.querySelector('#mc-endpoint-driver')?.value || 'llamacpp';
        const model = container.querySelector('#mc-endpoint-model')?.value?.trim() || null;
        const apiKey = container.querySelector('#mc-endpoint-key')?.value || null;
        const res = await api('/api/model-center/endpoints', { method: 'POST', body: JSON.stringify({ label, url, driver, model, apiKey }) });
        const keyInput = container.querySelector('#mc-endpoint-key');
        if (keyInput) keyInput.value = '';
        setOutput(res.probe?.ok ? { registered: res.id, models: res.probe.models } : { registered: res.id, probeFailed: res.probe?.error });
      });
    });
    container.querySelector('#mc-agent-create')?.addEventListener('click', () => action(async () => {
      const backend = backendPayload(container.querySelector('#mc-agent-backend')?.value);
      const name = container.querySelector('#mc-agent-name')?.value?.trim();
      const role = container.querySelector('#mc-agent-role')?.value?.trim() || 'agent';
      const prompt = container.querySelector('#mc-agent-prompt')?.value?.trim() || null;
      if (!name) throw new Error('agent name required');
      const res = await api('/api/model-center/agents', { method: 'POST', body: JSON.stringify({ name, role, prompt, ...backend }) });
      setOutput({ createdAgent: res.agent.id, backend: res.binding.backendLabel, profile: res.binding.profileId });
    }));
    container.querySelector('#mc-crew-create')?.addEventListener('click', () => action(async () => {
      const backend = backendPayload(container.querySelector('#mc-crew-backend')?.value);
      const name = container.querySelector('#mc-crew-name')?.value?.trim();
      const purpose = container.querySelector('#mc-crew-purpose')?.value?.trim();
      if (!name || !purpose) throw new Error('crew name and purpose required');
      const res = await api('/api/model-center/crew', { method: 'POST', body: JSON.stringify({ name, purpose, ...backend }) });
      setOutput({ crew: res.crew.workflow.id, agents: res.crew.agents.map((x) => x.agent.id), usage: res.usage });
    }));
    container.querySelector('#mc-chat-send')?.addEventListener('click', () => action(async () => {
      const agentId = container.querySelector('#mc-chat-agent')?.value;
      const privacy = container.querySelector('#mc-chat-privacy')?.value || 'private';
      const task = container.querySelector('#mc-chat-task')?.value?.trim();
      if (!agentId) throw new Error('choose a bound agent');
      if (!task) throw new Error('enter a task');
      const res = await api(`/api/agents/${encodeURIComponent(agentId)}/ask`, { method: 'POST', body: JSON.stringify({ task, privacy }) });
      setOutput({ agent: agentId, model: res.model, final: res.final, usage: res.usage });
    }));
    setOutput(ui.output);
  }

  renderShell();
  refresh().catch((e) => setOutput(`refresh failed: ${e.message}`));
}
