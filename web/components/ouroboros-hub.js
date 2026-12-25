// Ouroboros surface: the measured-change loop. Managed projects, cycle history with verdicts,
// before/after metrics — and the honest frame visible: the loop judges, it does not invent.
const ui = {
  data: null,
  cycles: [],
  output: 'Ouroboros ready. Register a project with its verification command; the loop measures before and after every mutation, keeps what does not regress, rolls back what does — byte-for-byte.',
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function verdictPill(v) {
  const cls = v === 'improved' || v === 'kept' ? 'ok' : v === 'regressed' ? 'warn' : '';
  return `<span class="sky-pill ${cls}">${escapeHtml(v)}</span>`;
}

function metricsLine(m) {
  if (!m) return '';
  const parts = [];
  if (m.pass !== null && m.pass !== undefined) parts.push(`${m.pass} pass`);
  if (m.fail !== null && m.fail !== undefined) parts.push(`${m.fail} fail`);
  parts.push(`exit ${m.exitCode}`);
  if (m.durationMs) parts.push(`${(m.durationMs / 1000).toFixed(1)}s`);
  return parts.join(' · ');
}

export function renderOuroborosHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#ob-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-ob-busy]').forEach((el) => { el.disabled = busy; });
    const badge = container.querySelector('#ob-busy-badge');
    if (badge) badge.textContent = busy ? 'measuring…' : 'ready';
  }

  async function refresh() {
    ui.data = await api('/api/ouroboros');
    ui.cycles = await api('/api/ouroboros/cycles');
    renderProjects();
    renderCycles();
  }

  function renderProjects() {
    const el = container.querySelector('#ob-projects');
    if (!el || !ui.data) return;
    const projects = ui.data.projects || [];
    el.innerHTML = `
      <div class="sky-caps">
        <span class="sky-pill ok">${ui.data.stats.projects} projects · ${ui.data.stats.cycles} cycles</span>
        ${ui.data.stats.rolledBack ? `<span class="sky-pill warn">${ui.data.stats.rolledBack} rolled back</span>` : ''}
        ${Object.entries(ui.data.stats.byVerdict || {}).map(([v, n]) => `<span class="sky-pill">${escapeHtml(v)}: ${n}</span>`).join('')}
      </div>
      ${projects.length ? projects.map((p) => `
        <div class="at-row">
          <div class="at-row-main">
            <strong>${escapeHtml(p.name)}</strong>
            ${p.lastCycle ? verdictPill(p.lastCycle.verdict) : '<span class="sky-pill">never measured</span>'}
            <span class="at-meta">${escapeHtml(p.path)} · ${p.cycles} cycles · <code>${escapeHtml(p.verify_command)}</code></span>
          </div>
          <div class="at-row-actions">
            <button data-ob-busy data-measure="${escapeHtml(p.id)}">Measure now</button>
            <button data-ob-busy data-unreg="${escapeHtml(p.id)}">Unregister</button>
          </div>
        </div>
      `).join('') : '<div class="at-empty">No managed projects. Register one below — its own verification command is the judge.</div>'}
    `;
    el.querySelectorAll('[data-measure]').forEach((btn) => btn.addEventListener('click', async () => {
      setBusy(true);
      try {
        const res = await api('/api/ouroboros/cycle', { method: 'POST', body: JSON.stringify({ projectId: btn.dataset.measure }) });
        setOutput({ verdict: res.verdict, baseline: metricsLine(res.baseline), after: metricsLine(res.after), reason: res.reason });
      } catch (e) { setOutput(`Measurement failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
    el.querySelectorAll('[data-unreg]').forEach((btn) => btn.addEventListener('click', async () => {
      const ok = globalThis.confirm ? globalThis.confirm('Unregister? Cycle history stays in the ledger.') : false;
      if (!ok) return;
      setBusy(true);
      try {
        await api(`/api/ouroboros/projects/${encodeURIComponent(btn.dataset.unreg)}/unregister`, { method: 'POST', body: '{}' });
        setOutput({ unregistered: btn.dataset.unreg });
      } catch (e) { setOutput(`Unregister failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
  }

  function renderCycles() {
    const el = container.querySelector('#ob-cycles');
    if (!el) return;
    if (!ui.cycles.length) {
      el.innerHTML = '<div class="at-empty">No cycles yet.</div>';
      return;
    }
    el.innerHTML = ui.cycles.map((c) => `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(c.mutation_label || (c.files.length ? 'mutation' : 'measurement'))}</strong>
          ${verdictPill(c.verdict)}
          ${c.rolled_back ? '<span class="sky-pill warn">rolled back</span>' : ''}
          <span class="at-meta">${escapeHtml(c.started.slice(0, 19).replace('T', ' '))}${c.files.length ? ` · ${c.files.length} file${c.files.length === 1 ? '' : 's'}` : ''}</span>
          <div class="at-meta">before: ${escapeHtml(metricsLine(c.baseline))} → after: ${escapeHtml(metricsLine(c.after))}</div>
          ${c.reason ? `<div class="at-purpose">${escapeHtml(c.reason)}</div>` : ''}
        </div>
      </div>
    `).join('');
  }

  async function register() {
    const path = container.querySelector('#ob-proj-path')?.value?.trim();
    const verifyCommand = container.querySelector('#ob-proj-verify')?.value?.trim();
    const name = container.querySelector('#ob-proj-name')?.value?.trim();
    if (!path || !verifyCommand) { setOutput('path and verification command are both required — the loop judges by measurement'); return; }
    setBusy(true);
    try {
      const res = await api('/api/ouroboros/projects', { method: 'POST', body: JSON.stringify({ path, verifyCommand, name: name || null }) });
      setOutput({ registered: res.id, path: res.path, verifyCommand: res.verify_command });
    } catch (e) { setOutput(`Register failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  function renderShell() {
    container.innerHTML = `
      <div class="ob-shell">
        <header class="sky-head">
          <div>
            <h2>Ouroboros</h2>
            <p>The measured-change loop. Mutations — yours or an agent's — are applied to a managed project, its own verification runs before AND after, and only non-regressing change survives. The loop does not invent improvements; it judges them, with evidence, and rolls failures back byte-for-byte.</p>
          </div>
          <span id="ob-busy-badge" class="sky-pill">ready</span>
        </header>

        <div class="at-grid">
          <section class="sky-panel">
            <h3>Register a project</h3>
            <label>Directory <input id="ob-proj-path" data-ob-busy placeholder="C:\\path\\to\\project"></label>
            <label>Name (optional) <input id="ob-proj-name" data-ob-busy placeholder="my project"></label>
            <label>Verification command <input id="ob-proj-verify" data-ob-busy placeholder="node --test"></label>
            <button data-ob-busy id="ob-register-btn">Register</button>
            <p class="at-note">The verification command is the judge. It runs in the project directory with a 10-minute cap; pass/fail counts are parsed from its output (<code>pass N</code> / <code>fail N</code> node-style, or custom patterns via the API). Exit code 0 with zero failures = green. Mutation cycles run through agent tools with approval.</p>
          </section>

          <section class="sky-panel">
            <h3>Managed projects</h3>
            <div id="ob-projects"></div>
          </section>
        </div>

        <section class="sky-panel">
          <h3>Cycle history</h3>
          <div id="ob-cycles"></div>
        </section>

        <section class="sky-panel">
          <h3>Output</h3>
          <pre id="ob-output" class="at-output"></pre>
        </section>
      </div>
    `;
    container.querySelector('#ob-register-btn')?.addEventListener('click', register);
    setOutput(ui.output);
  }

  renderShell();
  refresh().catch((e) => setOutput(`refresh failed: ${e.message}`));
}
