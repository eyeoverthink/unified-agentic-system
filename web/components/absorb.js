// Vaughn IDE Absorb surface: bounded web capture, quarantined downloads, same-origin crawl,
// and reviewable outside-trust knowledge proposals.
const ui = {
  capabilities: null,
  documents: [],
  jobs: [],
  facts: [],
  disputes: [],
  output: 'Absorb is ready. Capture a page first; knowledge extraction stays proposal-only until you review it.',
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function short(value, len = 72) {
  const text = String(value || '');
  return text.length > len ? `${text.slice(0, len)}…` : text;
}

export function renderAbsorb(container, { state, api }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#absorb-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-absorb-busy]').forEach((el) => { el.disabled = busy; });
    const badge = container.querySelector('#absorb-busy-badge');
    if (badge) badge.textContent = busy ? 'working…' : 'ready';
  }

  async function callTool(name, args = {}) {
    const invoke = (writ = null) => api(`/api/tools/${encodeURIComponent(name)}/call`, {
      method: 'POST',
      body: JSON.stringify({ args, agentId: 'vaughn-absorb', privacy: 'normal', writ }),
    });
    let res = await invoke();
    if (res?.pending && res.approvalId) {
      const detail = `${name}\n\n${JSON.stringify(args, null, 2)}`.slice(0, 3200);
      const allow = globalThis.confirm ? globalThis.confirm(`Approve this Absorb action?\n\n${detail}`) : false;
      if (!allow) return { ...res, output: `${res.output || 'Approval required'} (not approved)` };
      const decision = await api(`/api/approvals/${encodeURIComponent(res.approvalId)}`, {
        method: 'POST',
        body: JSON.stringify({ approve: true }),
      });
      if (!decision?.writ) return { ...res, output: 'Approval did not return a writ.' };
      res = await invoke(decision.writ);
    }
    return res;
  }

  async function refresh({ preserveOutput = true } = {}) {
    const [capabilities, documents, jobs, facts, disputes] = await Promise.all([
      api('/api/absorb/capabilities'),
      api('/api/absorb/documents?limit=40'),
      api('/api/absorb/jobs?limit=30'),
      api('/api/facts?status=proposed'),
      api('/api/facts/disputes?status=open'),
    ]);
    ui.capabilities = capabilities;
    ui.documents = Array.isArray(documents) ? documents : [];
    ui.jobs = Array.isArray(jobs) ? jobs : [];
    ui.facts = Array.isArray(facts) ? facts.filter((fact) => fact.source === 'absorb').slice(0, 40) : [];
    ui.disputes = Array.isArray(disputes) ? disputes : [];
    renderDynamic();
    if (!preserveOutput) setOutput({ capabilities, documents: ui.documents.length, jobs: ui.jobs.length });
  }

  function renderDynamic() {
    const caps = ui.capabilities || {};
    const capsEl = container.querySelector('#absorb-capabilities');
    if (capsEl) {
      capsEl.innerHTML = `
        <span class="sky-pill ok">bounded capture</span>
        <span class="sky-pill ok">quarantined downloads</span>
        <span class="sky-pill ${caps.modelFactExtraction ? 'ok' : 'warn'}">fact extraction: ${caps.modelFactExtraction ? `${caps.localFactExtractionCandidates.length} local candidate(s)` : 'no local candidate'}</span>
        <span class="sky-pill warn">facts are outside-trust proposals</span>
      `;
    }
    renderDocuments();
    renderJobs();
    renderFacts();
  }

  async function exportArtifact(id) {
    try {
      const headers = {};
      if (state?.token) headers.authorization = `Bearer ${state.token}`;
      const response = await fetch(`/api/absorb/documents/${encodeURIComponent(id)}/artifact`, { headers, credentials: 'same-origin' });
      if (!response.ok) throw new Error(`artifact export HTTP ${response.status}`);
      const blob = await response.blob();
      const disposition = response.headers.get('content-disposition') || '';
      const match = disposition.match(/filename="?([^";]+)"?/i);
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = match?.[1] || `absorb-${id}.bin`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      setOutput(`Artifact exported (${blob.size} bytes). It remains quarantined data; nothing was executed.`);
    } catch (error) {
      setOutput(`Artifact export failed: ${error.message}`);
    }
  }

  function attachArtifactExportHandlers() {
    container.querySelectorAll('[data-artifact-export]').forEach((link) => {
      if (link.dataset.bound === '1') return;
      link.dataset.bound = '1';
      link.addEventListener('click', (event) => {
        event.preventDefault();
        exportArtifact(link.dataset.artifactExport);
      });
    });
  }

  function renderDocuments() {
    const root = container.querySelector('#absorb-documents');
    if (!root) return;
    root.innerHTML = ui.documents.map((doc) => `
      <div class="absorb-item">
        <div class="absorb-item-head">
          <strong>${escapeHtml(doc.title || doc.final_url)}</strong>
          <span>${escapeHtml(doc.kind)} · ${escapeHtml(doc.mime)} · ${doc.bytes} bytes</span>
        </div>
        <div class="absorb-item-meta">sha256 ${escapeHtml(String(doc.sha256 || '').slice(0, 20))} · ${escapeHtml(doc.artifact_path)} · <a href="#" data-artifact-export="${escapeHtml(doc.id)}">export artifact</a></div>
        <div class="absorb-item-preview">${escapeHtml(doc.text_preview || 'artifact-only binary capture')}</div>
        <div class="absorb-item-meta">${Array.isArray(doc.links_json) ? doc.links_json.length : 0} crawlable links · ${escapeHtml(doc.final_url)}</div>
      </div>
    `).join('') || '<div class="sky-empty">No captured documents yet.</div>';
    attachArtifactExportHandlers();
  }

  function renderJobs() {
    const root = container.querySelector('#absorb-jobs');
    if (!root) return;
    root.innerHTML = ui.jobs.map((job) => `
      <div class="absorb-item">
        <div class="absorb-item-head">
          <strong>${escapeHtml(job.type)} · ${escapeHtml(job.status)}</strong>
          <span>${job.pages || 0}/${job.max_pages || 1} pages · ${job.documents?.length || 0} docs · ${job.facts?.length || 0} facts</span>
        </div>
        <div class="absorb-item-meta">${escapeHtml(job.url)}</div>
        ${job.error ? `<div class="absorb-error">${escapeHtml(job.error)}</div>` : ''}
      </div>
    `).join('') || '<div class="sky-empty">No jobs yet.</div>';
  }

  function renderFacts() {
    const root = container.querySelector('#absorb-facts');
    if (!root) return;
    const disputes = ui.disputes.length ? `<div class="absorb-error">${ui.disputes.length} open fact dispute(s) need review.</div>` : '';
    root.innerHTML = disputes + (ui.facts.map((fact) => `
      <div class="absorb-item">
        <div class="absorb-item-head">
          <strong>${escapeHtml(fact.subject)} ${escapeHtml(fact.predicate)} ${escapeHtml(short(fact.object, 90))}</strong>
          <span>${escapeHtml(fact.status)} · ${escapeHtml(fact.trust)} · ${(Number(fact.confidence) * 100).toFixed(0)}%</span>
        </div>
        <div class="absorb-item-meta">${escapeHtml(fact.citations?.[0] || fact.provenance?.url || 'no citation')}</div>
        <div class="absorb-item-preview">${escapeHtml(fact.evidence?.[0]?.excerpt || short(fact.object, 180))}</div>
        <div class="sky-row compact">
          <button data-fact-confirm="${escapeHtml(fact.id)}">confirm</button>
          <button data-fact-reject="${escapeHtml(fact.id)}">reject</button>
        </div>
      </div>
    `).join('') || '<div class="sky-empty">No proposed Absorb facts waiting for review.</div>');
    root.querySelectorAll('[data-fact-confirm]').forEach((btn) => btn.addEventListener('click', async () => {
      await api(`/api/facts/${encodeURIComponent(btn.dataset.factConfirm)}/confirm`, { method: 'POST', body: '{}' });
      await refresh();
      setOutput('Fact confirmed. It is now trusted knowledge with its citation retained.');
    }));
    root.querySelectorAll('[data-fact-reject]').forEach((btn) => btn.addEventListener('click', async () => {
      await api(`/api/facts/${encodeURIComponent(btn.dataset.factReject)}/reject`, { method: 'POST', body: '{}' });
      await refresh();
      setOutput('Fact rejected. It remains in the ledger as reviewed evidence, not trusted knowledge.');
    }));
  }

  async function doFetch() {
    const url = container.querySelector('#absorb-url')?.value.trim();
    if (!url) return setOutput('Enter a URL first.');
    setBusy(true);
    try {
      const result = await api('/api/absorb/fetch', { method: 'POST', body: JSON.stringify({ url }) });
      await refresh();
      setOutput({ captured: result.document, textPreview: result.textPreview?.slice(0, 1600), links: result.links });
    } catch (error) {
      setOutput(`Capture failed: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function doTool(name) {
    const url = container.querySelector('#absorb-url')?.value.trim();
    if (!url) return setOutput('Enter a URL first.');
    const maxPages = Math.max(1, Math.min(5, Number(container.querySelector('#absorb-max-pages')?.value) || 3));
    const extractFacts = Boolean(container.querySelector('#absorb-extract-facts')?.checked);
    setBusy(true);
    try {
      const model = String(container.querySelector('#absorb-model')?.value || '').trim();
      const allowRemote = Boolean(container.querySelector('#absorb-allow-remote')?.checked);
      const args = name === 'absorb_crawl' ? { url, maxPages } : name === 'absorb_knowledge' ? { url, extractFacts, maxFacts: 6, allowRemote, ...(model ? { model } : {}) } : { url };
      const result = await callTool(name, args);
      await refresh();
      setOutput(result?.output || result);
    } catch (error) {
      setOutput(`${name} failed: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  container.innerHTML = `
    <div class="absorb-shell">
      <header class="sky-header absorb-header">
        <div>
          <div class="sky-title">Absorb Web &amp; Knowledge</div>
          <div class="sky-subtitle">Vaughn's bounded in-app capture lane · hashed artifacts · quarantined downloads · facts with receipts</div>
        </div>
        <div class="sky-status"><span id="absorb-busy-badge">ready</span><span id="absorb-capabilities"></span></div>
      </header>

      <section class="sky-control card">
        <div class="sky-row">
          <input id="absorb-url" placeholder="https://example.com/page-or-file" aria-label="URL to capture">
          <button id="absorb-fetch" class="btn-primary" data-absorb-busy>Capture Page</button>
          <button id="absorb-download" class="btn-secondary" data-absorb-busy>Download Artifact</button>
          <button id="absorb-crawl" class="btn-secondary" data-absorb-busy>Crawl Same Origin</button>
          <button id="absorb-knowledge" class="btn-primary" data-absorb-busy>Absorb Knowledge</button>
        </div>
        <div class="sky-grid-controls">
          <label>max crawl pages <input id="absorb-max-pages" type="number" value="3" min="1" max="5"></label>
          <label>fact model <input id="absorb-model" value="qwen3:8b" placeholder="auto"></label>
          <label class="sky-check"><input id="absorb-extract-facts" type="checkbox" checked> model fact extraction</label>
          <label class="sky-check"><input id="absorb-allow-remote" type="checkbox"> allow cloud extraction</label>
          <button id="absorb-refresh" class="btn-secondary">Refresh</button>
        </div>
        <div class="sky-note">Captures are real network reads with SSRF protection. Crawls stay same-origin and stop at five pages. Downloads are hashed artifacts only — this subsystem never executes them. Model facts stay <strong>outside-trust proposals</strong> until you confirm or reject them here.</div>
      </section>

      <main class="absorb-grid">
        <section class="sky-panel">
          <h3>Captured documents</h3>
          <div id="absorb-documents" class="absorb-list"></div>
        </section>
        <section class="sky-panel">
          <h3>Jobs</h3>
          <div id="absorb-jobs" class="absorb-list small"></div>
          <h3>Knowledge proposals</h3>
          <div id="absorb-facts" class="absorb-list"></div>
        </section>
      </main>

      <pre id="absorb-output" class="sky-output">${escapeHtml(ui.output)}</pre>
    </div>
  `;

  attachArtifactExportHandlers();

  container.querySelector('#absorb-fetch')?.addEventListener('click', doFetch);
  container.querySelector('#absorb-download')?.addEventListener('click', () => doTool('absorb_download'));
  container.querySelector('#absorb-crawl')?.addEventListener('click', () => doTool('absorb_crawl'));
  container.querySelector('#absorb-knowledge')?.addEventListener('click', () => doTool('absorb_knowledge'));
  container.querySelector('#absorb-refresh')?.addEventListener('click', async () => {
    setBusy(true);
    try { await refresh({ preserveOutput: false }); } catch (error) { setOutput(error.message); } finally { setBusy(false); }
  });

  refresh().catch((error) => setOutput(`Absorb load error: ${error.message}`));
}
