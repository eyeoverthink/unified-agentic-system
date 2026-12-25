// Creations & Export surface: the unified registry of things Vaughn and his agents make,
// workspace snapshots with integrity manifests, and verified tar.gz export.
// Honest boundary visible in the UI: catalogs and exports bytes — no slicing, printing, simulation.
const ui = {
  caps: null,
  creations: [],
  snapshots: [],
  kindFilter: '',
  output: 'Creations ready. Scan the workspace to catalog what exists, capture a snapshot to freeze a verifiable moment, export to a real tar.gz with an integrity manifest.',
  busy: false,
  lastExports: [],
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function fmtBytes(n) {
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function metaSummary(c) {
  const m = c.metadata;
  if (!m) return '';
  if (m.triangles !== undefined) return `${m.triangles} tris${m.valid === false ? ' (invalid!)' : ''}`;
  if (m.layers !== undefined || m.boundsMm) return `${m.layers ?? '?'} layers${m.boundsMm ? ` · ${m.boundsMm.x}×${m.boundsMm.y}×${m.boundsMm.z}mm` : ''}${m.filamentMm ? ` · ${Math.round(m.filamentMm)}mm filament` : ''}`;
  if (m.width) return `${m.width}×${m.height}`;
  if (m.modules !== undefined) return `${m.modules} modules`;
  if (m.format) return m.format;
  return '';
}

export function renderCreationsHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#cr-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-cr-busy]').forEach((el) => { el.disabled = busy; });
    const badge = container.querySelector('#cr-busy-badge');
    if (badge) badge.textContent = busy ? 'working…' : 'ready';
  }

  async function refresh() {
    const [caps, creations, snapshots] = await Promise.all([
      api('/api/creations/capabilities'),
      api(`/api/creations${ui.kindFilter ? `?kind=${encodeURIComponent(ui.kindFilter)}` : ''}`),
      api('/api/snapshots'),
    ]);
    ui.caps = caps;
    ui.creations = Array.isArray(creations) ? creations : [];
    ui.snapshots = Array.isArray(snapshots) ? snapshots : [];
    renderCaps();
    renderCreations();
    renderSnapshots();
  }

  function renderCaps() {
    const el = container.querySelector('#cr-caps');
    if (!el || !ui.caps) return;
    const kinds = Object.entries(ui.caps.byKind || {}).map(([k, v]) => `<span class="sky-pill">${escapeHtml(k)}: ${v.count}</span>`).join('');
    el.innerHTML = `
      <span class="sky-pill ok">${ui.caps.total} creations · ${fmtBytes(ui.caps.bytes || 0)}</span>
      ${kinds}
      <span class="sky-pill">catalog &amp; export — no slicing, printing, or simulation</span>
    `;
  }

  function renderCreations() {
    const el = container.querySelector('#cr-rows');
    if (!el) return;
    if (!ui.creations.length) {
      el.innerHTML = '<div class="at-empty">Nothing registered yet. Scan the workspace or register a file.</div>';
      return;
    }
    el.innerHTML = ui.creations.map((c) => `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(c.title)}</strong>
          <span class="sky-pill cr-kind-${escapeHtml(c.kind)}">${escapeHtml(c.kind)}</span>
          <span class="at-meta">${escapeHtml(c.path)} · ${fmtBytes(c.size)} · v${c.version}${metaSummary(c) ? ` · ${escapeHtml(metaSummary(c))}` : ''}</span>
        </div>
        <div class="at-row-actions">
          <button data-cr-busy data-verify="${escapeHtml(c.id)}">Verify</button>
        </div>
      </div>
    `).join('');
    el.querySelectorAll('[data-verify]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/creations/${encodeURIComponent(btn.dataset.verify)}/verify`);
        setOutput({ verify: res });
      } catch (e) { setOutput(`Verify failed: ${e.message}`); }
    }));
  }

  function renderSnapshots() {
    const el = container.querySelector('#cr-snap-rows');
    if (!el) return;
    if (!ui.snapshots.length) {
      el.innerHTML = '<div class="at-empty">No snapshots yet.</div>';
      return;
    }
    el.innerHTML = ui.snapshots.map((s) => `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(s.label)}</strong>
          <span class="at-meta">${s.file_count} files · ${fmtBytes(s.total_bytes)} · ${escapeHtml(s.created.slice(0, 16).replace('T', ' '))} · manifest ${escapeHtml(s.manifest_sha256.slice(0, 12))}…</span>
          ${s.export_path ? `<div class="at-meta">exported: <a href="/api/exports/${escapeHtml(s.export_path.split(/[\\/]/).pop())}">${escapeHtml(s.export_path.split(/[\\/]/).pop())}</a></div>` : ''}
        </div>
        <div class="at-row-actions">
          <button data-cr-busy data-snap-verify="${escapeHtml(s.id)}">Verify disk</button>
          <button data-cr-busy data-snap-export="${escapeHtml(s.id)}">Export tar.gz</button>
          ${ui.snapshots.indexOf(s) < ui.snapshots.length - 1 ? `<button data-cr-busy data-snap-diff="${escapeHtml(s.id)}" data-prev="${escapeHtml(ui.snapshots[ui.snapshots.indexOf(s) + 1].id)}">Diff older</button>` : ''}
        </div>
      </div>
    `).join('');
    el.querySelectorAll('[data-snap-verify]').forEach((btn) => btn.addEventListener('click', async () => {
      setBusy(true);
      try { setOutput(await api(`/api/snapshots/${encodeURIComponent(btn.dataset.snapVerify)}/verify`)); }
      catch (e) { setOutput(`Verify failed: ${e.message}`); }
      setBusy(false);
    }));
    el.querySelectorAll('[data-snap-export]').forEach((btn) => btn.addEventListener('click', async () => {
      setBusy(true);
      try {
        const res = await api(`/api/snapshots/${encodeURIComponent(btn.dataset.snapExport)}/export`, { method: 'POST', body: '{}' });
        ui.lastExports.push(res);
        setOutput({ exported: res.file, files: res.files, bytes: res.bytes, sha256: res.sha256, verifiedRoundTrip: res.verified, download: `/api/exports/${res.file}` });
      } catch (e) { setOutput(`Export failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
    el.querySelectorAll('[data-snap-diff]').forEach((btn) => btn.addEventListener('click', async () => {
      setBusy(true);
      try {
        const res = await api(`/api/snapshots/diff?a=${encodeURIComponent(btn.dataset.prev)}&b=${encodeURIComponent(btn.dataset.snapDiff)}`);
        setOutput({ diff: { added: res.added, removed: res.removed, changed: res.changed, unchanged: res.unchanged } });
      } catch (e) { setOutput(`Diff failed: ${e.message}`); }
      setBusy(false);
    }));
  }

  async function scan() {
    setBusy(true);
    try {
      const res = await api('/api/creations/scan', { method: 'POST', body: JSON.stringify({ dir: '' }) });
      setOutput({ scan: res });
    } catch (e) { setOutput(`Scan failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  async function capture() {
    const label = container.querySelector('#cr-snap-label')?.value?.trim() || '';
    setBusy(true);
    try {
      const res = await api('/api/snapshots', { method: 'POST', body: JSON.stringify({ label }) });
      setOutput({ snapshot: res.id, files: res.file_count, bytes: res.total_bytes, manifest: res.manifest_sha256 });
    } catch (e) { setOutput(`Capture failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  async function exportKind() {
    const kind = container.querySelector('#cr-export-kind')?.value || '';
    setBusy(true);
    try {
      const res = await api('/api/creations/export', { method: 'POST', body: JSON.stringify({ kind: kind || null }) });
      setOutput({ exported: res.file, files: res.files, bytes: res.bytes, sha256: res.sha256, download: `/api/exports/${res.file}` });
    } catch (e) { setOutput(`Export failed: ${e.message}`); }
    setBusy(false);
  }

  function renderShell() {
    container.innerHTML = `
      <div class="cr-shell">
        <header class="sky-head">
          <div>
            <h2>Creations &amp; Export</h2>
            <p>Every file you and your agents make — cataloged by kind with real format metadata, frozen into hash-verified snapshots, exported as tar.gz archives with integrity manifests. This catalogs and verifies bytes: it does not slice, print, simulate, or render.</p>
          </div>
          <span id="cr-busy-badge" class="sky-pill">ready</span>
        </header>
        <div id="cr-caps" class="sky-caps"></div>

        <div class="at-grid">
          <section class="sky-panel">
            <h3>Actions</h3>
            <button data-cr-busy id="cr-scan-btn">Scan workspace</button>
            <label style="margin-top:10px">Snapshot label <input id="cr-snap-label" data-cr-busy placeholder="a moment can be a business"></label>
            <button data-cr-busy id="cr-capture-btn">Capture snapshot</button>
            <label style="margin-top:10px">Export creations of kind
              <select id="cr-export-kind" data-cr-busy>
                <option value="">all kinds</option>
                <option>code</option><option>web</option><option>media</option>
                <option>circuit</option><option>fabrication</option><option>document</option><option>data</option>
              </select>
            </label>
            <button data-cr-busy id="cr-export-kind-btn">Export tar.gz</button>
            <p class="at-note">Snapshots hash every workspace file into a signed manifest. Export ships only files still matching their snapshot hashes — drifted files are honestly excluded, never silently shipped.</p>
            <label style="margin-top:10px">Filter registry
              <select id="cr-kind-filter" data-cr-busy>
                <option value="">all kinds</option>
                <option>code</option><option>web</option><option>media</option>
                <option>circuit</option><option>fabrication</option><option>document</option><option>data</option><option>archive</option><option>other</option>
              </select>
            </label>
          </section>

          <section class="sky-panel">
            <h3>Registry</h3>
            <div id="cr-rows"></div>
          </section>
        </div>

        <section class="sky-panel">
          <h3>Snapshots</h3>
          <div id="cr-snap-rows"></div>
        </section>

        <section class="sky-panel">
          <h3>Output</h3>
          <pre id="cr-output" class="at-output"></pre>
        </section>
      </div>
    `;
    container.querySelector('#cr-scan-btn')?.addEventListener('click', scan);
    container.querySelector('#cr-capture-btn')?.addEventListener('click', capture);
    container.querySelector('#cr-export-kind-btn')?.addEventListener('click', exportKind);
    container.querySelector('#cr-kind-filter')?.addEventListener('change', (e) => {
      ui.kindFilter = e.target.value;
      refresh();
    });
    setOutput(ui.output);
  }

  renderShell();
  refresh().catch((e) => setOutput(`refresh failed: ${e.message}`));
}
