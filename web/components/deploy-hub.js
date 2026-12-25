// Continuous deployment surface: targets, measured deploy cycles, verdicts, rollback evidence —
// and the honest boundary visible: restart is never automatic, this is not a remote deployer.
const ui = {
  data: null,
  cycles: [],
  output: 'Deploy ready. Register a target: a directory, its own verification command, and an update source (git ref or file tree). Every deploy measures — green keeps, red rolls back.',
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
  const cls = v === 'deployed' ? 'ok' : v === 'rolled-back' || v === 'rollback-failed' || v === 'failed' ? 'warn' : '';
  return `<span class="sky-pill ${cls}">${escapeHtml(v)}</span>`;
}

export function renderDeployHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#dep-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-dep-busy]').forEach((el) => { el.disabled = busy; });
    const badge = container.querySelector('#dep-busy-badge');
    if (badge) badge.textContent = busy ? 'deploying…' : 'ready';
  }

  async function refresh() {
    ui.data = await api('/api/deploy');
    ui.cycles = await api('/api/deploy/cycles');
    renderTargets();
    renderCycles();
  }

  function renderTargets() {
    const el = container.querySelector('#dep-targets');
    if (!el || !ui.data) return;
    const targets = ui.data.targets || [];
    el.innerHTML = `
      <div class="sky-caps">
        <span class="sky-pill ok">${ui.data.stats.targets} targets · ${ui.data.stats.cycles} deploys</span>
        ${ui.data.stats.rolledBack ? `<span class="sky-pill warn">${ui.data.stats.rolledBack} rolled back</span>` : ''}
        ${Object.entries(ui.data.stats.byVerdict || {}).map(([v, n]) => `<span class="sky-pill">${escapeHtml(v)}: ${n}</span>`).join('')}
      </div>
      ${targets.length ? targets.map((t) => `
        <div class="at-row">
          <div class="at-row-main">
            <strong>${escapeHtml(t.name)}</strong>
            <span class="sky-pill">${escapeHtml(t.sourceKind)}${t.sourceRef ? `: ${escapeHtml(t.sourceRef)}` : ''}</span>
            ${t.lastCycle ? verdictPill(t.lastCycle.verdict) : '<span class="sky-pill">never deployed</span>'}
            ${t.restartCommand ? '<span class="sky-pill">restart registered</span>' : ''}
            <span class="at-meta">${escapeHtml(t.path)} · ${t.cycles} deploys · <code>${escapeHtml(t.verifyCommand)}</code></span>
          </div>
          <div class="at-row-actions">
            <button data-dep-busy data-deploy="${escapeHtml(t.id)}">Deploy now</button>
            <button data-dep-busy data-unreg="${escapeHtml(t.id)}">Unregister</button>
          </div>
        </div>
      `).join('') : '<div class="at-empty">No deployment targets. Register one — its own verification command decides whether the update lives or rolls back.</div>'}
    `;
    el.querySelectorAll('[data-deploy]').forEach((btn) => btn.addEventListener('click', async () => {
      setBusy(true);
      try {
        const res = await api('/api/deploy/cycle', { method: 'POST', body: JSON.stringify({ targetId: btn.dataset.deploy }) });
        setOutput({ verdict: res.verdict, reason: res.reason, rolledBack: res.rolledBack, metrics: { pass: res.metrics?.pass, fail: res.metrics?.fail, exitCode: res.metrics?.exitCode }, restart: res.restart });
      } catch (e) { setOutput(`Deploy failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
    el.querySelectorAll('[data-unreg]').forEach((btn) => btn.addEventListener('click', async () => {
      const ok = globalThis.confirm ? globalThis.confirm('Unregister this target? Cycle history stays in the ledger.') : false;
      if (!ok) return;
      setBusy(true);
      try {
        await api(`/api/deploy/targets/${encodeURIComponent(btn.dataset.unreg)}/unregister`, { method: 'POST', body: '{}' });
        setOutput({ unregistered: btn.dataset.unreg });
      } catch (e) { setOutput(`Unregister failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));
  }

  function renderCycles() {
    const el = container.querySelector('#dep-cycles');
    if (!el) return;
    if (!ui.cycles.length) {
      el.innerHTML = '<div class="at-empty">No deploy cycles yet.</div>';
      return;
    }
    el.innerHTML = ui.cycles.map((c) => `
      <div class="at-row">
        <div class="at-row-main">
          <strong>${escapeHtml(c.preState ? c.preState.slice(0, 20) : 'deploy')}${c.postState && c.postState !== c.preState ? ` → ${escapeHtml(c.postState.slice(0, 12))}` : ''}</strong>
          ${verdictPill(c.verdict)}
          ${c.rolled_back || c.rolledBack ? '<span class="sky-pill warn">rolled back</span>' : ''}
          ${c.restart === 'pending-operator' ? '<span class="sky-pill">restart pending operator</span>' : ''}
          <span class="at-meta">${escapeHtml(c.started.slice(0, 19).replace('T', ' '))} · exit ${c.metrics.exitCode ?? '?'}${c.metrics.pass !== null && c.metrics.pass !== undefined ? ` · ${c.metrics.pass} pass` : ''}${c.metrics.fail ? ` · ${c.metrics.fail} fail` : ''}</span>
          ${c.reason ? `<div class="at-purpose">${escapeHtml(c.reason)}</div>` : ''}
        </div>
      </div>
    `).join('');
  }

  async function register() {
    const path = container.querySelector('#dep-path')?.value?.trim();
    const verifyCommand = container.querySelector('#dep-verify')?.value?.trim();
    const sourceKind = container.querySelector('#dep-kind')?.value;
    const sourceRef = container.querySelector('#dep-ref')?.value?.trim();
    const name = container.querySelector('#dep-name')?.value?.trim();
    if (!path || !verifyCommand) { setOutput('path and verification command are both required — deployment without measurement is not deployment, it is hope'); return; }
    setBusy(true);
    try {
      const res = await api('/api/deploy/targets', { method: 'POST', body: JSON.stringify({ path, verifyCommand, sourceKind, sourceRef, name: name || null }) });
      setOutput({ registered: res.id, path: res.path, source: `${res.source_kind}:${res.source_ref}` });
    } catch (e) { setOutput(`Register failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  function renderShell() {
    container.innerHTML = `
      <div class="dep-shell">
        <header class="sky-head">
          <div>
            <h2>Continuous Deployment</h2>
            <p>Measured, rollback-verified delivery. A deploy applies the update source — a git ref or a file tree — then runs the target's own verification. Green keeps; red rolls back (git reset to the exact pre-deploy ref, or byte-for-byte tree restoration). Restart is never automatic. This is not a remote-server deployer and never modifies this runtime itself without operator approval.</p>
          </div>
          <span id="dep-busy-badge" class="sky-pill">ready</span>
        </header>

        <div class="at-grid">
          <section class="sky-panel">
            <h3>Register a target</h3>
            <label>Directory <input id="dep-path" data-dep-busy placeholder="C:\\path\\to\\project"></label>
            <label>Name (optional) <input id="dep-name" data-dep-busy placeholder="my service"></label>
            <label>Verification command <input id="dep-verify" data-dep-busy placeholder="node --test"></label>
            <label>Source kind
              <select id="dep-kind" data-dep-busy>
                <option value="git">git — merge a ref (fast-forward only)</option>
                <option value="files">files — overlay a source directory</option>
              </select>
            </label>
            <label>Source ref / directory <input id="dep-ref" data-dep-busy placeholder="origin/main  or  C:\\path\\to\\release-tree"></label>
            <button data-dep-busy id="dep-register-btn">Register</button>
            <p class="at-note">Git targets refuse to deploy over uncommitted work. File targets are byte-captured before overlay and restored sha256-verified on failure; trees over 256 MiB are refused honestly rather than deployed without rollback. A registered restart command only ever runs through the explicit approval-backed <code>deploy_restart</code> action.</p>
          </section>

          <section class="sky-panel">
            <h3>Targets</h3>
            <div id="dep-targets"></div>
          </section>
        </div>

        <section class="sky-panel">
          <h3>Deploy history</h3>
          <div id="dep-cycles"></div>
        </section>

        <section class="sky-panel">
          <h3>Output</h3>
          <pre id="dep-output" class="at-output"></pre>
        </section>
      </div>
    `;
    container.querySelector('#dep-register-btn')?.addEventListener('click', register);
    setOutput(ui.output);
  }

  renderShell();
  refresh().catch((e) => setOutput(`refresh failed: ${e.message}`));
}
