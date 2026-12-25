// Weights & Training surface: local weight inventory, integrity-verified downloads,
// user-centric datasets, and the training-job orchestration lane.
const ui = {
  caps: null,
  weights: [],
  downloads: [],
  datasets: [],
  jobs: [],
  output: 'Weights & Training ready. Scan Ollama or directories, verify a download, build a dataset from your teachings. Training runs the operator\'s own trainer command — the IDE orchestrates, it never trains.',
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

export function renderWeightsTraining(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#wt-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-wt-busy]').forEach((el) => { el.disabled = busy; });
    const badge = container.querySelector('#wt-busy-badge');
    if (badge) badge.textContent = busy ? 'working…' : 'ready';
  }

  async function refresh() {
    const [caps, weights, downloads, datasets, jobs] = await Promise.all([
      api('/api/weights/capabilities'),
      api('/api/weights?limit=80'),
      api('/api/weights/downloads'),
      api('/api/training/datasets'),
      api('/api/training/jobs'),
    ]);
    ui.caps = caps;
    ui.weights = Array.isArray(weights) ? weights : [];
    ui.downloads = Array.isArray(downloads) ? downloads : [];
    ui.datasets = Array.isArray(datasets) ? datasets : [];
    ui.jobs = Array.isArray(jobs) ? jobs : [];
    renderCaps();
    renderWeights();
    renderDownloads();
    renderDatasets();
    renderJobs();
  }

  function renderCaps() {
    const el = container.querySelector('#wt-caps');
    if (!el) return;
    const inv = ui.caps?.inventory || {};
    el.innerHTML = `
      <span class="sky-pill ok">${inv.total ?? 0} weights · ${fmtBytes(inv.totalBytes ?? 0)}</span>
      <span class="sky-pill">${inv.hashed ?? 0} hashed</span>
      ${inv.duplicates?.length ? `<span class="sky-pill warn">${inv.duplicates.length} duplicate sets</span>` : ''}
      <span class="sky-pill ${ui.caps?.trainerConfigured ? 'ok' : 'warn'}" title="${escapeHtml(ui.caps?.boundary || '')}">trainer command: ${ui.caps?.trainerConfigured ? 'configured' : 'not configured'}</span>
      <span class="sky-pill warn">orchestration only — the IDE never trains</span>
    `;
  }

  function renderWeights() {
    const el = container.querySelector('#wt-weight-rows');
    if (!el) return;
    if (!ui.weights.length) {
      el.innerHTML = '<div class="at-empty">No weights inventoried yet. Scan Ollama or a directory.</div>';
      return;
    }
    el.innerHTML = ui.weights.map((w) => `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(w.ollama_tag || w.filename)}</strong>
          <span class="sky-pill">${escapeHtml(w.format)}</span>
          <span class="sky-pill ${w.present ? 'ok' : 'bad'}">${w.present ? 'present' : 'missing'}</span>
          <span class="sky-pill ${w.hash_state === 'unhashed' ? 'warn' : 'ok'}">${escapeHtml(w.hash_state)}</span>
          <span class="at-meta">${fmtBytes(w.bytes)}${w.arch?.architecture ? ` · ${escapeHtml(w.arch.architecture)}` : ''}${w.arch?.servedQuant ? ` · ${escapeHtml(w.arch.servedQuant)}` : ''}${w.arch?.params ? ` · ${(w.arch.params / 1e9).toFixed(1)}B params` : ''}${w.arch?.tensors ? ` · ${w.arch.tensors} tensors` : ''}</span>
          <span class="at-meta">${escapeHtml(w.source)}${w.sha256 ? ` · sha256 ${escapeHtml(w.sha256.slice(0, 12))}…` : ''}${w.meta?.aliases?.length > 1 ? ` · aliases: ${escapeHtml(w.meta.aliases.join(', '))}` : ''}${w.meta?.trainingJob ? ` · trained by job ${escapeHtml(w.meta.trainingJob.slice(0, 20))}` : ''}</span>
        </div>
        <div class="at-row-actions">
          ${w.hash_state === 'unhashed' && w.present ? `<button data-wt-busy data-hash="${escapeHtml(w.id)}" title="full streaming sha256 — slow on multi-GB files">Hash</button>` : ''}
        </div>
      </div>
    `).join('');
    el.querySelectorAll('[data-hash]').forEach((btn) => btn.addEventListener('click', async () => {
      const ok = globalThis.confirm ? globalThis.confirm('Compute the full sha256 of this file? Multi-GB files take real time and disk I/O.') : false;
      if (!ok) return;
      setBusy(true);
      try {
        const res = await api(`/api/weights/${encodeURIComponent(btn.dataset.hash)}/hash`, { method: 'POST', body: '{}' });
        setOutput({ hashed: res.id, sha256: res.sha256, bytes: res.bytes });
      } catch (e) { setOutput(`Hash failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
  }

  function renderDownloads() {
    const el = container.querySelector('#wt-dl-rows');
    if (!el) return;
    if (!ui.downloads.length) {
      el.innerHTML = '<div class="at-empty">No downloads yet.</div>';
      return;
    }
    el.innerHTML = ui.downloads.map((d) => {
      const pct = d.bytes_total ? Math.round((100 * d.bytes_done) / d.bytes_total) : null;
      return `
      <div class="at-row">
        <div class="at-row-main">
          <code>${escapeHtml(d.id)}</code>
          <span class="sky-pill ${d.status === 'completed' ? 'ok' : d.status === 'failed' ? 'bad' : d.status === 'cancelled' ? 'warn' : 'warn'}">${escapeHtml(d.status)}</span>
          <span class="at-meta">${fmtBytes(d.bytes_done)}${d.bytes_total ? ` / ${fmtBytes(d.bytes_total)}${pct !== null ? ` (${pct}%)` : ''}` : ''} · ${escapeHtml(d.url.slice(0, 90))}</span>
          ${d.sha256_actual ? `<span class="at-meta">sha256 ${escapeHtml(d.sha256_actual.slice(0, 16))}…${d.sha256_expected ? ' (verified against expected)' : ''}</span>` : ''}
          ${d.error ? `<div class="at-purpose">${escapeHtml(d.error)}</div>` : ''}
        </div>
        <div class="at-row-actions">
          ${['queued', 'running'].includes(d.status) ? `<button data-wt-busy data-dl-cancel="${escapeHtml(d.id)}">Cancel</button>` : ''}
        </div>
      </div>`;
    }).join('');
    el.querySelectorAll('[data-dl-cancel]').forEach((btn) => btn.addEventListener('click', async () => {
      setBusy(true);
      try {
        await api(`/api/weights/downloads/${encodeURIComponent(btn.dataset.dlCancel)}/cancel`, { method: 'POST', body: '{}' });
        setOutput({ cancelling: btn.dataset.dlCancel });
      } catch (e) { setOutput(`Cancel failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
  }

  function renderDatasets() {
    const el = container.querySelector('#wt-ds-rows');
    if (!el) return;
    if (!ui.datasets.length) {
      el.innerHTML = '<div class="at-empty">No datasets yet. Build one from your active teachings.</div>';
      return;
    }
    el.innerHTML = ui.datasets.map((d) => `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(d.name)}</strong> <code>${escapeHtml(d.id)}</code>
          <span class="sky-pill ok">${d.example_count} examples</span>
          <span class="at-meta">${escapeHtml(d.source)} · sha256 ${escapeHtml(d.sha256.slice(0, 12))}… · ${escapeHtml(d.created)}</span>
        </div>
      </div>
    `).join('');
  }

  function renderJobs() {
    const el = container.querySelector('#wt-job-rows');
    if (!el) return;
    if (!ui.jobs.length) {
      el.innerHTML = '<div class="at-empty">No training jobs yet.</div>';
      return;
    }
    el.innerHTML = ui.jobs.map((j) => `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(j.name)}</strong> <code>${escapeHtml(j.id)}</code>
          <span class="sky-pill ${j.status === 'completed' ? 'ok' : j.status === 'failed' ? 'bad' : j.status === 'cancelled' ? 'warn' : 'warn'}">${escapeHtml(j.status)}${j.live ? ' (live)' : ''}</span>
          <span class="at-meta">${escapeHtml(j.method)} · base ${escapeHtml(j.base_model)} · rank ${j.spec?.rank ?? '?'} · ${j.spec?.epochs ?? '?'} epochs${j.exit_code !== null && j.exit_code !== undefined ? ` · exit ${j.exit_code}` : ''}</span>
          ${j.output_weight_id ? `<span class="at-meta">output artifact: ${escapeHtml(j.output_weight_id)}</span>` : ''}
          ${j.error ? `<div class="at-purpose">${escapeHtml(j.error)}</div>` : ''}
        </div>
        <div class="at-row-actions">
          <button data-wt-busy data-log="${escapeHtml(j.id)}">Log</button>
          ${['queued', 'running', 'cancelling'].includes(j.status) ? `<button data-wt-busy data-cancel="${escapeHtml(j.id)}">Cancel</button>` : ''}
        </div>
      </div>
    `).join('');
    el.querySelectorAll('[data-log]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/training/jobs/${encodeURIComponent(btn.dataset.log)}/log`);
        setOutput(res.log || '(empty log)');
      } catch (e) { setOutput(`Log failed: ${e.message}`); }
    }));
    el.querySelectorAll('[data-cancel]').forEach((btn) => btn.addEventListener('click', async () => {
      const ok = globalThis.confirm ? globalThis.confirm('Cancel this training job? The trainer process tree will be killed.') : false;
      if (!ok) return;
      setBusy(true);
      try {
        await api(`/api/training/jobs/${encodeURIComponent(btn.dataset.cancel)}/cancel`, { method: 'POST', body: '{}' });
        setOutput({ cancelling: btn.dataset.cancel });
      } catch (e) { setOutput(`Cancel failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
  }

  async function scanOllama() {
    setBusy(true);
    try {
      const res = await api('/api/weights/scan-ollama', { method: 'POST', body: '{}' });
      setOutput({ reachable: res.reachable, served: res.served, onDisk: res.onDisk, errors: res.errors });
    } catch (e) { setOutput(`Ollama scan failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  async function scanDirs() {
    const raw = container.querySelector('#wt-scan-dirs')?.value || '';
    const dirs = raw.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 8);
    if (!dirs.length) { setOutput('enter at least one directory path'); return; }
    setBusy(true);
    try {
      const res = await api('/api/weights/scan', { method: 'POST', body: JSON.stringify({ dirs }) });
      setOutput({ found: res.found, inspected: res.inspected, missing: res.missing, errors: res.errors, bounded: res.bounded });
    } catch (e) { setOutput(`Scan failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  async function startDownload() {
    const url = container.querySelector('#wt-dl-url')?.value?.trim();
    const sha = container.querySelector('#wt-dl-sha')?.value?.trim() || null;
    if (!url) { setOutput('enter a url'); return; }
    const ok = globalThis.confirm ? globalThis.confirm(`Start this download?\n\n${url}\n\nThis is a real network transfer — model files are often gigabytes.`) : false;
    if (!ok) return;
    setBusy(true);
    try {
      const res = await api('/api/weights/downloads', { method: 'POST', body: JSON.stringify({ url, sha256: sha }) });
      setOutput({ started: res.id, dest: res.dest_path });
    } catch (e) { setOutput(`Download failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  async function buildDataset() {
    const name = container.querySelector('#wt-ds-name')?.value?.trim();
    if (!name) { setOutput('enter a dataset name'); return; }
    setBusy(true);
    try {
      const res = await api('/api/training/datasets', { method: 'POST', body: JSON.stringify({ name }) });
      setOutput({ built: res.id, examples: res.example_count, sha256: res.sha256, note: 'rows are real lessons from your active teachings' });
    } catch (e) { setOutput(`Dataset build failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  function readSpec() {
    return {
      method: container.querySelector('#wt-spec-method')?.value || 'lora',
      baseModel: container.querySelector('#wt-spec-base')?.value?.trim() || '',
      rank: Number(container.querySelector('#wt-spec-rank')?.value) || 16,
      learningRate: Number(container.querySelector('#wt-spec-lr')?.value) || 2e-4,
      epochs: Number(container.querySelector('#wt-spec-epochs')?.value) || 1,
      batchSize: Number(container.querySelector('#wt-spec-batch')?.value) || 1,
    };
  }

  async function validateSpec() {
    setBusy(true);
    try {
      const res = await api('/api/training/validate', { method: 'POST', body: JSON.stringify({ spec: readSpec() }) });
      setOutput(res.ok ? { valid: true, normalized: res.normalized } : { valid: false, problems: res.problems });
    } catch (e) { setOutput(`Validation failed: ${e.message}`); }
    setBusy(false);
  }

  async function submitJob() {
    const name = container.querySelector('#wt-job-name')?.value?.trim();
    const datasetId = container.querySelector('#wt-job-dataset')?.value?.trim();
    if (!name || !datasetId) { setOutput('job name and dataset id are required'); return; }
    const spec = readSpec();
    const ok = globalThis.confirm ? globalThis.confirm(
      `Submit training job "${name}"?\n\nThis runs YOUR configured trainer command as a real subprocess with real compute cost.\nThe IDE orchestrates — it does not train. Boundary applies.`) : false;
    if (!ok) return;
    setBusy(true);
    try {
      const res = await api('/api/training/jobs', { method: 'POST', body: JSON.stringify({ name, spec, datasetId }) });
      setOutput({ submitted: res.id, status: res.status, executor: res.executor });
    } catch (e) { setOutput(`Submit failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  function renderShell() {
    container.innerHTML = `
      <div class="wt-shell">
        <header class="sky-head">
          <div>
            <h2>Weights &amp; Training</h2>
            <p>Local weight inventory, integrity-verified downloads, user-centric datasets from your teachings, and training-job orchestration over <em>your own</em> trainer command. The IDE never trains, never manages GPUs, never merges weights.</p>
          </div>
          <span id="wt-busy-badge" class="sky-pill">ready</span>
        </header>
        <div id="wt-caps" class="sky-caps"></div>

        <div class="at-grid">
          <section class="sky-panel">
            <h3>Inventory</h3>
            <div class="at-row-actions" style="margin-bottom:8px">
              <button data-wt-busy id="wt-scan-ollama-btn">Scan Ollama</button>
            </div>
            <label>Directories to scan (one per line) <textarea id="wt-scan-dirs" rows="2" spellcheck="false" data-wt-busy placeholder="V:\\ollama-models\\blobs"></textarea></label>
            <button data-wt-busy id="wt-scan-dirs-btn">Scan directories</button>
            <div id="wt-weight-rows" style="margin-top:10px"></div>
          </section>

          <section class="sky-panel">
            <h3>Downloads</h3>
            <label>URL <input id="wt-dl-url" data-wt-busy placeholder="https://huggingface.co/org/repo/resolve/main/model.safetensors"></label>
            <label>Expected sha256 (optional) <input id="wt-dl-sha" data-wt-busy placeholder="64 hex chars — verified after transfer"></label>
            <button data-wt-busy id="wt-dl-btn">Start download</button>
            <p class="at-note">Downloads stream to disk with progress, verify sha256 when given, and cap at 50 GB. Corrupt bytes never stay on disk.</p>
            <div id="wt-dl-rows"></div>
          </section>
        </div>

        <div class="at-grid">
          <section class="sky-panel">
            <h3>Datasets from your teachings</h3>
            <label>Dataset name <input id="wt-ds-name" data-wt-busy value="vaughn-lessons-v1"></label>
            <button data-wt-busy id="wt-ds-btn">Build dataset</button>
            <p class="at-note">Rows are built only from active teachings you wrote or confirmed — user-centric data, not averaged test-group data. Format: JSONL chat messages.</p>
            <div id="wt-ds-rows"></div>
          </section>

          <section class="sky-panel">
            <h3>Training studio</h3>
            <label>Job name <input id="wt-job-name" data-wt-busy value="vaughn-lora-r16"></label>
            <label>Dataset id <input id="wt-job-dataset" data-wt-busy placeholder="ds-… (copy from datasets panel)"></label>
            <div class="wt-spec-grid">
              <label>Method <select id="wt-spec-method" data-wt-busy><option>lora</option><option>qlora</option><option>full</option></select></label>
              <label>Base model <input id="wt-spec-base" data-wt-busy placeholder="qwen3:8b"></label>
              <label>Rank <input id="wt-spec-rank" type="number" value="16" data-wt-busy></label>
              <label>Learning rate <input id="wt-spec-lr" type="number" step="0.0001" value="0.0002" data-wt-busy></label>
              <label>Epochs <input id="wt-spec-epochs" type="number" value="1" data-wt-busy></label>
              <label>Batch size <input id="wt-spec-batch" type="number" value="1" data-wt-busy></label>
            </div>
            <div class="at-row-actions" style="margin-top:6px">
              <button data-wt-busy id="wt-validate-btn">Validate spec</button>
              <button data-wt-busy id="wt-submit-btn">Submit training job</button>
            </div>
            <p class="at-note">Submission renders the spec into an isolated job directory (manifest + dataset) and runs the trainer command configured in <code>weights.trainerCommand</code>. Without that config, submission refuses honestly.</p>
          </section>
        </div>

        <section class="sky-panel">
          <h3>Training jobs</h3>
          <div id="wt-job-rows"></div>
        </section>

        <section class="sky-panel">
          <h3>Output</h3>
          <pre id="wt-output" class="at-output"></pre>
        </section>
      </div>
    `;
    container.querySelector('#wt-scan-ollama-btn')?.addEventListener('click', scanOllama);
    container.querySelector('#wt-scan-dirs-btn')?.addEventListener('click', scanDirs);
    container.querySelector('#wt-dl-btn')?.addEventListener('click', startDownload);
    container.querySelector('#wt-ds-btn')?.addEventListener('click', buildDataset);
    container.querySelector('#wt-validate-btn')?.addEventListener('click', validateSpec);
    container.querySelector('#wt-submit-btn')?.addEventListener('click', submitJob);
    setOutput(ui.output);
  }

  renderShell();
  refresh().catch((e) => setOutput(`refresh failed: ${e.message}`));
}
