// Service Hosting surface: supervised long-running child processes with the honest
// boundary visible — unsandboxed, lifecycle convenience not a security boundary.
const ui = {
  data: null,
  output: 'Register a service: a command, its working directory, an optional declared port. The system supervises it — health probes, bounded logs, honest restart policy.',
  logsFor: null,
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

const STATE_PILL = {
  registered: '', starting: 'warn', healthy: 'ok', unhealthy: 'warn',
  exited: '', stopped: '', failed: 'warn',
};

export function renderHostingHub(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#host-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-host-busy]').forEach((el) => { el.disabled = busy; });
  }

  async function refresh() {
    ui.data = await api('/api/hosting');
    renderServices();
  }

  function renderServices() {
    const el = container.querySelector('#host-services');
    if (!el || !ui.data) return;
    const services = ui.data.services || [];
    el.innerHTML = services.length ? services.map((s) => `
      <div class="at-row" data-service-id="${escapeHtml(s.id)}">
        <div class="at-row-main">
          <span class="sky-pill ${STATE_PILL[s.state] || ''}" data-role="state">${escapeHtml(s.state)}</span>
          <strong>${escapeHtml(s.name)}</strong>
          <span class="at-meta">${escapeHtml(s.command)} ${escapeHtml((s.args || []).join(' ')).slice(0, 80)}</span>
          <span class="at-meta">${s.port ? `port ${s.port}` : 'no declared port'}${s.pid ? ` · pid ${s.pid}` : ''}${s.restartCount ? ` · restarts ${s.restartCount}` : ''} · restart: ${escapeHtml(s.restartPolicy)}</span>
          ${s.exitCode != null ? `<span class="at-meta">last exit code ${s.exitCode}${s.exitSignal ? ` signal ${escapeHtml(s.exitSignal)}` : ''}</span>` : ''}
        </div>
        <div class="at-row-actions">
          ${['registered', 'stopped', 'exited', 'failed'].includes(s.state) ? `<button data-act="start" data-id="${escapeHtml(s.id)}">start</button>` : ''}
          ${['healthy', 'unhealthy', 'starting'].includes(s.state) ? `<button data-act="stop" data-id="${escapeHtml(s.id)}">stop</button><button data-act="restart" data-id="${escapeHtml(s.id)}">restart</button>` : ''}
          <button data-act="logs" data-id="${escapeHtml(s.id)}">logs</button>
          ${['registered', 'stopped', 'exited', 'failed'].includes(s.state) ? `<button data-act="unregister" data-id="${escapeHtml(s.id)}">unregister</button>` : ''}
        </div>
      </div>`).join('') : '<div class="at-empty">No hosted services registered.</div>';

    el.querySelectorAll('button[data-act]').forEach((btn) => {
      btn.addEventListener('click', () => action(btn.dataset.act, btn.dataset.id));
    });
  }

  async function action(act, id) {
    setBusy(true);
    try {
      if (act === 'logs') {
        const res = await api(`/api/hosting/${encodeURIComponent(id)}/logs`);
        ui.logsFor = res.name;
        setOutput({ service: res.name, running: res.running, note: res.running ? 'live bounded tail' : 'service not running — in-memory logs are honestly gone', tail: res.tail || '(empty)' });
      } else {
        const res = await api(`/api/hosting/${encodeURIComponent(id)}/${act}`, { method: 'POST', body: '{}' });
        setOutput({ action: act, result: res });
      }
    } catch (e) { setOutput(`${act} failed: ${e.message}`); }
    setBusy(false);
    setTimeout(() => refresh().catch(() => {}), 600);
  }

  async function register(ev) {
    ev.preventDefault();
    const val = (id) => container.querySelector(id)?.value?.trim();
    const portRaw = val('#host-port');
    setBusy(true);
    try {
      const res = await api('/api/hosting/register', {
        method: 'POST',
        body: JSON.stringify({
          name: val('#host-name'),
          command: val('#host-command'),
          args: (val('#host-args') || '').split(/\s+/).filter(Boolean),
          cwd: val('#host-cwd'),
          port: portRaw ? Number(portRaw) : null,
          restartPolicy: val('#host-restart') || 'never',
        }),
      });
      setOutput({ registered: res.name, state: res.state, note: 'start it to spawn the supervised child process' });
    } catch (e) { setOutput(`register failed: ${e.message}`); }
    setBusy(false);
    refresh().catch(() => {});
  }

  function renderShell() {
    container.innerHTML = `
      <div class="sky-shell">
        <section class="sky-panel">
          <h3>Service Hosting <span class="sky-pill warn">unsandboxed supervision — not a security boundary</span></h3>
          <div class="sky-caps">
            <span class="sky-pill ok">real child processes</span>
            <span class="sky-pill ok">health probes on declared ports</span>
            <span class="sky-pill ok">bounded live logs</span>
            <span class="sky-pill ok">honest restart policy + crash-loop detection</span>
            <span class="sky-pill warn">no sandbox · no TLS · no internet exposure · no boot resurrection</span>
          </div>
          <p class="at-note">Hosted services run as the operator user with full system access — this supervises lifecycle (start/stop/restart/probe/logs); it does not isolate anything. Services stop when the agency stops. Static site hosting is a different lane (Sites publisher); this lane is for long-running dynamic services.</p>
        </section>

        <section class="sky-panel">
          <h3>Register a service</h3>
          <form id="host-form" class="stu-form">
            <label>Name <input id="host-name" data-host-busy data-advice="lowercase alphanumeric with dashes" placeholder="my-service"></label>
            <label>Command <input id="host-command" data-host-busy data-advice="executable path or name — runs unsandboxed as you" placeholder="node"></label>
            <label>Arguments <input id="host-args" data-host-busy data-advice="space-separated arguments" placeholder="server.js"></label>
            <label>Working directory <input id="host-cwd" data-host-busy data-advice="absolute path" placeholder="C:/path/to/service"></label>
            <label>Declared port (optional) <input id="host-port" data-host-busy data-advice="port the service will listen on — probed for health, conflicts refuse" placeholder="8400"></label>
            <label>Restart policy
              <select id="host-restart" data-host-busy>
                <option value="never">never — exits stay exited</option>
                <option value="on-failure">on-failure — respawn crashes with backoff, crash loops cap honestly</option>
              </select>
            </label>
            <button type="submit" data-host-busy class="at-primary">register</button>
          </form>
        </section>

        <section class="sky-panel">
          <h3>Services</h3>
          <div id="host-services"></div>
        </section>

        <section class="sky-panel">
          <h3>Output</h3>
          <pre id="host-output" class="at-output"></pre>
        </section>
      </div>
    `;
    container.querySelector('#host-form')?.addEventListener('submit', register);
    setOutput(ui.output);
  }

  renderShell();
  refresh().catch((e) => setOutput(`refresh failed: ${e.message}`));
}
