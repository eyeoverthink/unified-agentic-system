const ui = {
  capabilities: null,
  sessions: [],
  activeId: null,
  semantic: null,
  screenshot: null,
  output: 'Skydive is ready. Start a visible browser session, approve once, then watch every action here.',
  live: true,
  busy: false,
  desktopCapabilities: null,
  desktopSessions: [],
  desktopActiveId: null,
  desktopScreenshot: null,
  desktopInspection: null,
  timer: null,
  lastSessionPoll: 0,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function activeSession() {
  return ui.sessions.find((s) => s.id === ui.activeId) || ui.sessions.find((s) => s.status === 'running') || ui.sessions[0] || null;
}

export function renderSkydive(container, { api, onRefresh = null } = {}) {
  if (!container) return;

  async function callTool(name, args = {}, { askApproval = true, privacy = 'normal' } = {}) {
    const invoke = (writ = null) => api(`/api/tools/${encodeURIComponent(name)}/call`, {
      method: 'POST',
      body: JSON.stringify({ args, agentId: 'vaughn-skydive', privacy, writ }),
    });
    let res = await invoke();
    if (res?.pending && res.approvalId && askApproval) {
      const detail = `${name}\n\n${JSON.stringify(args, null, 2)}`.slice(0, 3200);
      const allow = globalThis.confirm ? globalThis.confirm(`Approve this visible operator action?\n\n${detail}`) : false;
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

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#sky-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-sky-busy]').forEach((el) => { el.disabled = busy; });
    const badge = container.querySelector('#sky-busy-badge');
    if (badge) badge.textContent = busy ? 'working…' : 'ready';
  }

  async function refreshSessions({ preserveOutput = true } = {}) {
    const [capabilities, sessions] = await Promise.all([
      api('/api/skydive/capabilities'),
      api('/api/skydive/sessions'),
    ]);
    ui.capabilities = capabilities;
    ui.sessions = Array.isArray(sessions) ? sessions : [];
    const current = activeSession();
    ui.activeId = current?.id || null;
    renderDynamic();
    if (!preserveOutput) setOutput({ capabilities, sessions: ui.sessions });
  }

  async function capture() {
    const session = activeSession();
    if (!session || session.status !== 'running') return null;
    const shot = await api(`/api/skydive/sessions/${encodeURIComponent(session.id)}/screenshot`, { method: 'POST', body: '{}' });
    ui.screenshot = shot;
    paintScreenshot();
    return shot;
  }

  async function extract() {
    const session = activeSession();
    if (!session || session.status !== 'running') return null;
    ui.semantic = await api(`/api/skydive/sessions/${encodeURIComponent(session.id)}/extract`, { method: 'POST', body: '{}' });
    renderElements();
    return ui.semantic;
  }

  async function refreshVisual() {
    if (!activeSession()) return;
    await capture();
    await extract();
  }

  function activeDesktopSession() {
    return ui.desktopSessions.find((s) => s.id === ui.desktopActiveId) || ui.desktopSessions.find((s) => s.status === 'running') || ui.desktopSessions[0] || null;
  }

  async function refreshDesktop() {
    const [capabilities, sessions] = await Promise.all([
      api('/api/desktop/capabilities'),
      api('/api/desktop/sessions'),
    ]);
    ui.desktopCapabilities = capabilities;
    ui.desktopSessions = Array.isArray(sessions) ? sessions : [];
    ui.desktopActiveId = activeDesktopSession()?.id || null;
    renderDesktop();
  }

  function renderDesktop() {
    const capsEl = container.querySelector('#desk-capabilities');
    if (capsEl) {
      const caps = ui.desktopCapabilities || {};
      capsEl.innerHTML = `
        <span class="sky-pill ${caps.available ? 'ok' : 'warn'}">${caps.available ? 'real OS pixels/input' : 'OS control unavailable'}</span>
        <span class="sky-pill">${escapeHtml(caps.platform || 'platform')}</span>
      `;
    }
    const session = activeDesktopSession();
    const meta = container.querySelector('#desk-session-meta');
    if (meta) {
      meta.innerHTML = session ? `
        <div><strong>${escapeHtml(session.id)}</strong> · ${escapeHtml(session.status)} · consent actions ${session.interactionUsed || 0}/${session.interactionBudget || 0}</div>
        <div>virtual screen x${session.screen?.x} y${session.screen?.y} · ${session.screen?.width}×${session.screen?.height}</div>
      ` : '<div>No real desktop session. Start one to control the visible OS cursor.</div>';
    }
    const actions = container.querySelector('#desk-actions');
    if (actions) {
      actions.innerHTML = (session?.actions || []).slice(-18).reverse().map((entry) => `
        <div class="sky-action"><span>#${entry.seq}</span><strong>${escapeHtml(entry.action)}</strong><em>${escapeHtml(entry.actor)}</em><code>${escapeHtml(pretty(entry.detail).slice(0, 160))}</code></div>
      `).join('') || '<div class="sky-empty">No desktop actions yet.</div>';
    }
    const runs = container.querySelector('#desk-runs');
    if (runs) {
      runs.innerHTML = (session?.runs || []).slice(-6).reverse().map((run) => `
        <div class="sky-run ${escapeHtml(run.status)}"><strong>${escapeHtml(run.status)}</strong> · ${escapeHtml(run.task)}<span>${run.steps?.length || 0} steps · ${escapeHtml(run.summary || '')}</span></div>
      `).join('') || '<div class="sky-empty">No autonomous desktop runs yet.</div>';
    }
    const inspectionEl = container.querySelector('#desk-elements');
    if (inspectionEl) {
      inspectionEl.innerHTML = (ui.desktopInspection?.elements || []).map((el) => `
        <div class="sky-element ${el.sensitive ? 'sensitive' : ''}">
          <button type="button" class="sky-ref" data-desk-ref="${escapeHtml(el.ref)}" data-desk-x="${el.center.x}" data-desk-y="${el.center.y}" title="select ${escapeHtml(el.ref)} at ${el.center.x},${el.center.y}">${escapeHtml(el.ref)}</button>
          <div class="sky-element-main">
            <strong>${escapeHtml(el.name || '(unnamed)')}</strong>
            <span>${escapeHtml(el.semanticKind || el.controlType)} · ${escapeHtml(el.controlType)} · ${el.center.x},${el.center.y}</span>
          </div>
          ${el.sensitive ? '<em>redacted</em>' : ''}
        </div>
      `).join('') || '<div class="sky-empty">No desktop semantic controls inspected yet.</div>';
    }
    paintDesktopScreenshot();
  }

  function paintDesktopScreenshot() {
    const img = container.querySelector('#desk-screen');
    const empty = container.querySelector('#desk-screen-empty');
    if (!img) return;
    if (ui.desktopScreenshot?.dataBase64) {
      img.src = `data:image/png;base64,${ui.desktopScreenshot.dataBase64}`;
      img.style.display = 'block';
      if (empty) empty.style.display = 'none';
      const meta = container.querySelector('#desk-frame-meta');
      if (meta) meta.textContent = `${ui.desktopScreenshot.width}×${ui.desktopScreenshot.height} at ${ui.desktopScreenshot.x},${ui.desktopScreenshot.y} · ${ui.desktopScreenshot.bytes} bytes · sha256 ${String(ui.desktopScreenshot.sha256 || '').slice(0, 16)}`;
    } else {
      img.removeAttribute('src');
      img.style.display = 'none';
      if (empty) empty.style.display = 'grid';
    }
  }

  async function captureDesktop() {
    const session = activeDesktopSession();
    if (!session || session.status !== 'running') return null;
    ui.desktopScreenshot = await api(`/api/desktop/sessions/${encodeURIComponent(session.id)}/capture`, { method: 'POST', body: '{}' });
    paintDesktopScreenshot();
    return ui.desktopScreenshot;
  }

  async function inspectDesktop() {
    const session = activeDesktopSession();
    if (!session || session.status !== 'running') return null;
    const inspection = await api(`/api/desktop/sessions/${encodeURIComponent(session.id)}/inspect`, { method: 'POST', body: '{}' });
    ui.desktopInspection = inspection;
    renderDesktop();
    return inspection;
  }

  async function startDesktop() {
    setBusy(true);
    setOutput('Waiting for explicit real-desktop approval…');
    try {
      const bx = Number(container.querySelector('#desk-bounds-x')?.value);
      const by = Number(container.querySelector('#desk-bounds-y')?.value);
      const bw = Number(container.querySelector('#desk-bounds-w')?.value);
      const bh = Number(container.querySelector('#desk-bounds-h')?.value);
      const hasBounds = [bx, by, bw, bh].every(Number.isFinite) && bw > 0 && bh > 0;
      const res = await callTool('desktop_start', {
        consentMinutes: 20,
        actionBudget: 80,
        ...(hasBounds ? { inputBounds: { x: bx, y: by, width: bw, height: bh } } : {}),
      });
      setOutput(res?.data || res);
      if (res?.ok && res.data?.id) {
        ui.desktopActiveId = res.data.id;
        await refreshDesktop();
      }
    } catch (error) {
      setOutput(`Desktop start error: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function desktopAction(kind, args = {}) {
    const session = activeDesktopSession();
    if (!session) return setOutput('Start a desktop session first.');
    setBusy(true);
    try {
      const result = await api(`/api/desktop/sessions/${encodeURIComponent(session.id)}/${kind}`, {
        method: 'POST', body: JSON.stringify(args),
      });
      setOutput(result);
      if (result?.dataBase64) ui.desktopScreenshot = result;
      await refreshDesktop();
      await captureDesktop().catch(() => null);
      return result;
    } catch (error) {
      setOutput(`Desktop ${kind} error: ${error.message}`);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function runDesktopTask() {
    const session = activeDesktopSession();
    if (!session) return setOutput('Start a desktop session first.');
    const task = container.querySelector('#desk-task')?.value.trim();
    if (!task) return setOutput('Describe the desktop task first.');
    const maxSteps = Number(container.querySelector('#desk-max-steps')?.value) || 8;
    const vision = container.querySelector('#desk-vision')?.checked !== false;
    const plannerModel = container.querySelector('#desk-model')?.value.trim() || null;
    const visionModel = container.querySelector('#desk-vision-model')?.value.trim() || null;
    setBusy(true);
    setOutput('Desktop visual agent is observing real OS pixels and acting inside the bounded consent budget. Watch the actual cursor and the evidence stream.');
    try {
      const result = await api(`/api/desktop/sessions/${encodeURIComponent(session.id)}/run`, {
        method: 'POST', body: JSON.stringify({ task, maxSteps, vision, ...(plannerModel ? { model: plannerModel } : {}), ...(visionModel ? { visionModel } : {}) }),
      });
      setOutput(result);
      await refreshDesktop();
      await captureDesktop().catch(() => null);
    } catch (error) {
      setOutput(`Desktop visual run error: ${error.message}`);
      await refreshDesktop().catch(() => null);
    } finally {
      setBusy(false);
    }
  }

  function renderDynamic() {
    const caps = ui.capabilities || {};
    const capsEl = container.querySelector('#sky-capabilities');
    if (capsEl) {
      capsEl.innerHTML = `
        <span class="sky-pill ${caps.browserAvailable ? 'ok' : 'bad'}">${caps.browserAvailable ? 'real browser pixels' : 'no browser found'}</span>
        <span class="sky-pill ${caps.visibleDesktopControl ? 'ok' : 'warn'}">OS desktop control: ${caps.visibleDesktopControl ? 'available' : 'not yet'}</span>
        <span class="sky-pill">${escapeHtml(caps.browserPath || 'Edge/Chrome missing')}</span>
      `;
    }
    const select = container.querySelector('#sky-session-select');
    if (select) {
      const old = select.value;
      select.innerHTML = ui.sessions.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.id)} · ${escapeHtml(s.status)} · ${escapeHtml(s.title || s.url || '')}</option>`).join('') || '<option value="">no sessions</option>';
      select.value = ui.activeId || old;
    }
    const session = activeSession();
    const meta = container.querySelector('#sky-session-meta');
    if (meta) {
      meta.innerHTML = session ? `
        <div><strong>${escapeHtml(session.id)}</strong> · ${escapeHtml(session.status)} · ${session.headless ? 'headless' : 'visible window'}</div>
        <div>${escapeHtml(session.title || 'untitled')} · ${escapeHtml(session.url || 'about:blank')}</div>
        <div>${session.elementCount || 0} semantic refs · ${session.frames?.length || 0} frames · consent ${session.interactionConsent ? 'on' : 'off'} · actions ${session.interactionUsed || 0}/${session.interactionBudget || 0}</div>
      ` : '<div>No active visual session.</div>';
    }
    renderActions();
    renderRuns();
    renderHumanSteps();
  }

  function paintScreenshot() {
    const img = container.querySelector('#sky-screen');
    const empty = container.querySelector('#sky-screen-empty');
    if (!img) return;
    if (ui.screenshot?.dataBase64) {
      img.src = `data:image/png;base64,${ui.screenshot.dataBase64}`;
      img.style.display = 'block';
      if (empty) empty.style.display = 'none';
      const meta = container.querySelector('#sky-frame-meta');
      if (meta) meta.textContent = `${ui.screenshot.bytes || 0} bytes · sha256 ${String(ui.screenshot.sha256 || '').slice(0, 16)} · ${ui.screenshot.url || ''}`;
    } else {
      img.removeAttribute('src');
      img.style.display = 'none';
      if (empty) empty.style.display = 'grid';
    }
  }

  function renderElements() {
    const root = container.querySelector('#sky-elements');
    if (!root) return;
    const elements = ui.semantic?.elements || [];
    root.innerHTML = elements.slice(0, 80).map((el) => `
      <div class="sky-element ${el.sensitive ? 'sensitive' : ''}" data-ref="${escapeHtml(el.ref)}">
        <button class="sky-ref" data-click-ref="${escapeHtml(el.ref)}" title="click ${escapeHtml(el.ref)}">${escapeHtml(el.ref)}</button>
        <div class="sky-element-main">
          <strong>${escapeHtml(el.name || el.text || el.role || el.tag)}</strong>
          <span>${escapeHtml(el.role)} · ${escapeHtml(el.tag)}${el.type ? ` · ${escapeHtml(el.type)}` : ''} · x${el.rect?.x} y${el.rect?.y}</span>
        </div>
        ${el.sensitive ? '<em>human only</em>' : ''}
      </div>
    `).join('') || '<div class="sky-empty">No semantic elements extracted yet.</div>';
    root.querySelectorAll('[data-click-ref]').forEach((btn) => btn.addEventListener('click', async () => {
      await doAction('click', { ref: btn.dataset.clickRef });
    }));
  }

  function renderActions() {
    const root = container.querySelector('#sky-actions');
    if (!root) return;
    const session = activeSession();
    const actions = (session?.actions || []).slice(-28).reverse();
    root.innerHTML = actions.map((entry) => `
      <div class="sky-action ${entry.ok === false ? 'bad' : ''}">
        <span>#${entry.seq}</span><strong>${escapeHtml(entry.action)}</strong><em>${escapeHtml(entry.actor || 'operator')}</em>
        <code>${escapeHtml(pretty(entry.detail).slice(0, 180))}</code>
      </div>
    `).join('') || '<div class="sky-empty">No actions yet.</div>';
  }

  function renderRuns() {
    const root = container.querySelector('#sky-runs');
    if (!root) return;
    const session = activeSession();
    const runs = (session?.runs || []).slice(-6).reverse();
    root.innerHTML = runs.map((run) => `
      <div class="sky-run ${escapeHtml(run.status)}">
        <strong>${escapeHtml(run.status)}</strong> · ${escapeHtml(run.task)}
        <span>${run.steps?.length || 0} steps · ${escapeHtml(run.summary || '')}</span>
      </div>
    `).join('') || '<div class="sky-empty">No autonomous visual runs yet.</div>';
  }

  function renderHumanSteps() {
    const root = container.querySelector('#sky-human-steps');
    if (!root) return;
    const session = activeSession();
    const steps = (session?.humanSteps || []).slice(-8).reverse();
    root.innerHTML = steps.map((step) => `
      <div class="sky-human">
        <strong>${escapeHtml(step.kind)}</strong> · ${escapeHtml(step.reason)}
        <span>${escapeHtml(step.status)}</span>
        ${step.status === 'needs_you' ? `<button class="btn-secondary" data-resolve-human="${escapeHtml(step.id)}">I handled it</button>` : ''}
      </div>
    `).join('') || '<div class="sky-empty">No human interventions requested. Sensitive fields and payments stop here.</div>';
    root.querySelectorAll('[data-resolve-human]').forEach((btn) => btn.addEventListener('click', async () => {
      const session = activeSession();
      if (!session) return;
      await api(`/api/skydive/sessions/${encodeURIComponent(session.id)}/human-steps/${encodeURIComponent(btn.dataset.resolveHuman)}/resolve`, {
        method: 'POST', body: JSON.stringify({ resolution: 'completed' }),
      });
      await refreshSessions();
    }));
  }

  async function doAction(kind, args = {}) {
    const session = activeSession();
    if (!session) {
      setOutput('Start a Skydive session first.');
      return null;
    }
    setBusy(true);
    try {
      const result = await api(`/api/skydive/sessions/${encodeURIComponent(session.id)}/${kind}`, {
        method: 'POST',
        body: JSON.stringify(args),
      });
      if (result?.dataBase64) ui.screenshot = result;
      setOutput(result);
      await refreshSessions();
      await refreshVisual().catch(() => null);
      return result;
    } catch (error) {
      setOutput(`Error: ${error.message}`);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function startSession() {
    const url = container.querySelector('#sky-url')?.value.trim() || 'about:blank';
    const headless = container.querySelector('#sky-headless')?.checked === true;
    const isolated = container.querySelector('#sky-isolated')?.checked === true;
    const width = Number(container.querySelector('#sky-width')?.value) || 1440;
    const height = Number(container.querySelector('#sky-height')?.value) || 900;
    setBusy(true);
    setOutput('Waiting for the single session approval…');
    try {
      const res = await callTool('skydive_start', {
        url,
        headless,
        isolated,
        width,
        height,
        profileKey: 'vaughn',
        allowInteraction: true,
        consentMinutes: 45,
        actionBudget: 250,
      });
      setOutput(res?.data || res);
      if (res?.ok && res.data?.id) {
        ui.activeId = res.data.id;
        await refreshSessions();
        await refreshVisual().catch(() => null);
      }
    } catch (error) {
      setOutput(`Error: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function runTask() {
    const session = activeSession();
    if (!session) return setOutput('Start a Skydive session first.');
    const task = container.querySelector('#sky-task')?.value.trim();
    if (!task) return setOutput('Describe the visual task first.');
    const maxSteps = Number(container.querySelector('#sky-max-steps')?.value) || 8;
    const useVision = container.querySelector('#sky-vision')?.checked !== false;
    const model = container.querySelector('#sky-model')?.value.trim() || null;
    setBusy(true);
    setOutput('Visual agent is observing, choosing, and acting. Watch the action stream and the real browser window.');
    try {
      const result = await api(`/api/skydive/sessions/${encodeURIComponent(session.id)}/run`, {
        method: 'POST',
        body: JSON.stringify({ task, maxSteps, vision: useVision, ...(model ? { model } : {}) }),
      });
      setOutput(result);
      await refreshSessions();
      await refreshVisual().catch(() => null);
    } catch (error) {
      setOutput(`Visual run error: ${error.message}`);
      await refreshSessions().catch(() => null);
    } finally {
      setBusy(false);
    }
  }

  function installLiveTimer() {
    if (ui.timer) clearInterval(ui.timer);
    ui.timer = setInterval(async () => {
      if (!ui.live || ui.busy || globalThis.document?.hidden) return;
      const session = activeSession();
      if (!session || session.status !== 'running') return;
      try {
        await capture();
        if (Date.now() - ui.lastSessionPoll > 5000) {
          ui.lastSessionPoll = Date.now();
          await extract().catch(() => null);
          await refreshSessions().catch(() => null);
        }
      } catch { /* transient capture errors are expected while navigating */ }
    }, 2200);
    ui.timer.unref?.();
  }

  container.innerHTML = `
    <div class="sky-shell">
      <header class="sky-header">
        <div>
          <div class="sky-title">Skydive Visual Operator</div>
          <div class="sky-subtitle">Vaughn's visible real-time browser actor · pixel frames · semantic refs · signed action evidence</div>
        </div>
        <div class="sky-status"><span id="sky-busy-badge">ready</span><span id="sky-capabilities"></span></div>
      </header>

      <section class="sky-control card">
        <div class="sky-row">
          <input id="sky-url" value="about:blank" aria-label="Start URL" placeholder="https://… or about:blank">
          <button id="sky-start" class="btn-primary" data-sky-busy>Start Visible Session</button>
          <button id="sky-refresh" class="btn-secondary" data-sky-busy>Refresh</button>
        </div>
        <div class="sky-grid-controls">
          <label class="sky-check"><input id="sky-headless" type="checkbox"> headless test mode</label>
          <label class="sky-check"><input id="sky-isolated" type="checkbox"> isolated profile</label>
          <label>width <input id="sky-width" type="number" value="1440"></label>
          <label>height <input id="sky-height" type="number" value="900"></label>
          <label class="sky-check"><input id="sky-live" type="checkbox" checked> live pixel polling</label>
        </div>
        <div class="sky-note">One approval starts a bounded session. Low-risk clicks, typing, keys, and scrolls then run without repeated approval. Passwords, payment/checkout, card fields, one-time codes, and other sensitive fields stop for you.</div>
      </section>

      <main class="sky-main">
        <section class="sky-left">
          <div class="sky-sessionbar">
            <select id="sky-session-select" aria-label="Visual session"></select>
            <button id="sky-renew" class="btn-secondary" data-sky-busy>Renew Consent</button>
            <button id="sky-stop" class="btn-secondary">Stop</button>
            <button id="sky-export" class="btn-secondary" data-sky-busy>Export Evidence</button>
          </div>
          <div id="sky-session-meta" class="sky-meta"></div>
          <div class="sky-viewport" id="sky-viewport">
            <div id="sky-screen-empty" class="sky-screen-empty">No pixels captured yet</div>
            <img id="sky-screen" alt="Live managed browser pixels">
          </div>
          <div id="sky-frame-meta" class="sky-frame-meta"></div>
          <div class="sky-manual card">
            <h3>Participate directly</h3>
            <div class="sky-row compact">
              <input id="sky-ref" placeholder="ref v1" style="width:72px">
              <button id="sky-click-ref" data-sky-busy>click ref</button>
              <input id="sky-x" placeholder="x" type="number" style="width:70px">
              <input id="sky-y" placeholder="y" type="number" style="width:70px">
              <button id="sky-click-xy" data-sky-busy>click pixel</button>
            </div>
            <div class="sky-row compact">
              <input id="sky-type-text" placeholder="text to type" style="flex:1">
              <button id="sky-type" data-sky-busy>type into ref</button>
              <input id="sky-key" placeholder="Enter" style="width:80px">
              <button id="sky-key-btn" data-sky-busy>key</button>
              <button id="sky-scroll" data-sky-busy>scroll</button>
            </div>
            <div class="sky-note">Clicking the screenshot sends real pixel coordinates to the managed browser.</div>
          </div>
        </section>

        <aside class="sky-right">
          <section class="sky-panel">
            <h3>Ask the visual agent</h3>
            <textarea id="sky-task" rows="4" placeholder="Example: open the local workbench, find the Vaughn IDE navigation button, click it, and report what is visible."></textarea>
            <div class="sky-row compact">
              <label>steps <input id="sky-max-steps" type="number" value="8" min="1" max="16"></label>
              <label class="sky-check"><input id="sky-vision" type="checkbox"> vision pixels</label>
              <input id="sky-model" value="qwen3:8b" title="planner model" style="width:112px">
              <button id="sky-run" class="btn-primary" data-sky-busy>Run Visible Task</button>
            </div>
            <div id="sky-runs" class="sky-list"></div>
          </section>
          <section class="sky-panel">
            <h3>Semantic page map</h3>
            <div class="sky-row compact"><button id="sky-extract" data-sky-busy>extract refs</button><button id="sky-shot" data-sky-busy>capture pixels</button></div>
            <div id="sky-elements" class="sky-elements"></div>
          </section>
          <section class="sky-panel">
            <h3>Needs Vaughn</h3>
            <div id="sky-human-steps" class="sky-list"></div>
          </section>
          <section class="sky-panel">
            <h3>Visible action stream</h3>
            <div id="sky-actions" class="sky-actions"></div>
          </section>
        </aside>
      </main>

      <section class="desk-shell">
        <header class="sky-header desk-header">
          <div>
            <div class="sky-title">Real Desktop Control</div>
            <div class="sky-subtitle">Visible OS cursor, clicks, keys, scrolls, and full virtual-screen pixels · Windows v1 · bounded consent</div>
          </div>
          <div id="desk-capabilities" class="sky-status"></div>
        </header>
        <div class="sky-row">
          <button id="desk-start" class="btn-primary" data-sky-busy>Start Desktop Control</button>
          <button id="desk-capture" class="btn-secondary" data-sky-busy>Capture Desktop</button>
          <button id="desk-inspect" class="btn-secondary" data-sky-busy>Inspect Controls</button>
          <button id="desk-renew" class="btn-secondary" data-sky-busy>Renew Consent</button>
          <button id="desk-stop" class="btn-secondary">Stop</button>
          <button id="desk-export" class="btn-secondary" data-sky-busy>Export Evidence</button>
        </div>
        <div class="sky-row compact">
          <span class="sky-note">optional approved input rectangle</span>
          <input id="desk-bounds-x" type="number" placeholder="x" style="width:76px">
          <input id="desk-bounds-y" type="number" placeholder="y" style="width:76px">
          <input id="desk-bounds-w" type="number" placeholder="width" style="width:86px">
          <input id="desk-bounds-h" type="number" placeholder="height" style="width:86px">
        </div>
        <div id="desk-session-meta" class="sky-meta"></div>
        <div class="desk-grid">
          <div>
            <div class="sky-viewport desk-viewport">
              <div id="desk-screen-empty" class="sky-screen-empty">No desktop pixels captured yet</div>
              <img id="desk-screen" alt="Real desktop pixels">
            </div>
            <div id="desk-frame-meta" class="sky-frame-meta"></div>
          </div>
          <div class="sky-panel">
            <h3>Desktop semantic map</h3>
            <div class="sky-row compact"><button id="desk-inspect-side" data-sky-busy>inspect controls</button></div>
            <div id="desk-elements" class="sky-elements"></div>
            <h3>OS input</h3>
            <div class="sky-row compact">
              <input id="desk-x" type="number" placeholder="x" style="width:82px">
              <input id="desk-y" type="number" placeholder="y" style="width:82px">
              <input id="desk-ref" placeholder="ref" title="semantic control ref, such as d2" style="width:54px">
              <button id="desk-move">move</button>
              <button id="desk-click">click</button>
              <button id="desk-double">double</button>
            </div>
            <div class="sky-row compact">
              <input id="desk-text" placeholder="text to type at current OS focus" style="flex:1">
              <button id="desk-type">type</button>
              <input id="desk-key" placeholder="ctrl+a" style="width:82px">
              <button id="desk-key-btn">key</button>
              <button id="desk-scroll">scroll</button>
            </div>
            <div class="sky-note">Shift+click the desktop image to click that real pixel. Windows UI Automation supplies semantic control names and coordinates for many native applications, but custom/canvas apps may expose little or nothing. Sensitive-looking control values are redacted; image-only payment or credential prompts still require Vaughn. Input remains limited to 20 minutes / 80 actions per approval.</div>
            <h3>Ask the desktop agent</h3>
            <textarea id="desk-task" rows="3" placeholder="Example: move through the visible windows, open the file you can see, and stop before any password or payment prompt."></textarea>
            <div class="sky-row compact">
              <label>steps <input id="desk-max-steps" type="number" value="8" min="1" max="12"></label>
              <label class="sky-check"><input id="desk-vision" type="checkbox"> experimental vision pixels</label>
              <input id="desk-model" value="qwen3:8b" title="semantic planner model" style="width:92px">
              <input id="desk-vision-model" value="gemma3:latest" title="experimental vision model" style="width:104px">
              <button id="desk-run" class="btn-primary" data-sky-busy>Run Desktop Task</button>
            </div>
            <div id="desk-runs" class="sky-list"></div>
            <h3>Desktop action stream</h3>
            <div id="desk-actions" class="sky-actions"></div>
          </div>
        </div>
      </section>

      <pre id="sky-output" class="sky-output">${escapeHtml(ui.output)}</pre>
    </div>
  `;

  paintScreenshot();
  renderElements();
  renderDynamic();
  renderDesktop();

  container.querySelector('#sky-start')?.addEventListener('click', startSession);
  container.querySelector('#sky-refresh')?.addEventListener('click', async () => {
    setBusy(true);
    try { await refreshSessions(); await refreshVisual().catch(() => null); setOutput('Refreshed visual session.'); }
    catch (e) { setOutput(`Error: ${e.message}`); }
    finally { setBusy(false); }
  });
  container.querySelector('#sky-session-select')?.addEventListener('change', async (event) => {
    ui.activeId = event.target.value;
    ui.screenshot = null;
    ui.semantic = null;
    paintScreenshot();
    renderElements();
    renderDynamic();
    await refreshVisual().catch(() => null);
  });
  container.querySelector('#sky-renew')?.addEventListener('click', async () => {
    const session = activeSession();
    if (!session) return;
    setBusy(true);
    try {
      const res = await callTool('skydive_renew_consent', { sessionId: session.id, minutes: 45, actionBudget: 250 });
      setOutput(res?.data || res);
      await refreshSessions();
    } catch (e) { setOutput(`Consent renewal error: ${e.message}`); }
    finally { setBusy(false); }
  });
  container.querySelector('#sky-stop')?.addEventListener('click', async () => {
    const session = activeSession();
    if (!session) return;
    setBusy(true);
    try {
      const result = await api(`/api/skydive/sessions/${encodeURIComponent(session.id)}/stop`, { method: 'POST', body: '{}' });
      setOutput(result);
      await refreshSessions();
    } catch (e) { setOutput(`Error: ${e.message}`); }
    finally { setBusy(false); }
  });
  container.querySelector('#sky-export')?.addEventListener('click', async () => {
    const session = activeSession();
    if (!session) return setOutput('No session to export.');
    setBusy(true);
    try {
      const result = await api(`/api/skydive/sessions/${encodeURIComponent(session.id)}/export`);
      const blob = new Blob([Uint8Array.from(atob(result.zipBase64), (c) => c.charCodeAt(0))], { type: 'application/zip' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `${session.id}-evidence.zip`;
      link.click();
      URL.revokeObjectURL(link.href);
      setOutput({ exported: true, bytes: result.bytes, sha256: result.sha256, frames: result.manifest.frames.length });
    } catch (e) { setOutput(`Export error: ${e.message}`); }
    finally { setBusy(false); }
  });
  container.querySelector('#sky-shot')?.addEventListener('click', async () => { await capture(); setOutput('Captured fresh pixels.'); });
  container.querySelector('#sky-extract')?.addEventListener('click', async () => { const s = await extract(); setOutput(s || 'No session'); });
  container.querySelector('#sky-click-ref')?.addEventListener('click', async () => {
    const ref = container.querySelector('#sky-ref')?.value.trim();
    if (ref) await doAction('click', { ref });
  });
  container.querySelector('#sky-click-xy')?.addEventListener('click', async () => {
    const x = Number(container.querySelector('#sky-x')?.value);
    const y = Number(container.querySelector('#sky-y')?.value);
    if (Number.isFinite(x) && Number.isFinite(y)) await doAction('click', { x, y });
  });
  container.querySelector('#sky-type')?.addEventListener('click', async () => {
    const ref = container.querySelector('#sky-ref')?.value.trim();
    const text = container.querySelector('#sky-type-text')?.value || '';
    if (ref && text) await doAction('type', { ref, text });
  });
  container.querySelector('#sky-key-btn')?.addEventListener('click', async () => {
    const key = container.querySelector('#sky-key')?.value.trim() || 'Enter';
    await doAction('key', { key });
  });
  container.querySelector('#sky-scroll')?.addEventListener('click', async () => {
    await doAction('scroll', { dy: 520 });
  });
  container.querySelector('#sky-run')?.addEventListener('click', runTask);
  container.querySelector('#sky-live')?.addEventListener('change', (event) => { ui.live = event.target.checked; });
  container.querySelector('#sky-screen')?.addEventListener('click', async (event) => {
    const img = event.currentTarget;
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height || !activeSession()) return;
    const session = activeSession();
    const x = ((event.clientX - rect.left) / rect.width) * (session.width || 1440);
    const y = ((event.clientY - rect.top) / rect.height) * (session.height || 900);
    const xEl = container.querySelector('#sky-x');
    const yEl = container.querySelector('#sky-y');
    if (xEl) xEl.value = Math.round(x);
    if (yEl) yEl.value = Math.round(y);
    if (event.shiftKey) await doAction('click', { x, y });
    else setOutput(`Pixel selected: ${Math.round(x)}, ${Math.round(y)} — Shift+click the image to act immediately.`);
  });

  container.querySelector('#desk-start')?.addEventListener('click', startDesktop);
  container.querySelector('#desk-capture')?.addEventListener('click', async () => {
    setBusy(true);
    try {
      const shot = await captureDesktop();
      setOutput(shot ? { captured: true, bytes: shot.bytes, sha256: shot.sha256 } : 'No desktop session');
      await refreshDesktop();
    } catch (e) { setOutput(`Desktop capture error: ${e.message}`); }
    finally { setBusy(false); }
  });
  container.querySelector('#desk-inspect')?.addEventListener('click', async () => {
    setBusy(true);
    try {
      const inspection = await inspectDesktop();
      setOutput(inspection ? { inspected: true, root: inspection.rootName, elements: inspection.elements.length } : 'No desktop session');
    } catch (e) { setOutput(`Desktop inspect error: ${e.message}`); }
    finally { setBusy(false); }
  });
  container.querySelector('#desk-inspect-side')?.addEventListener('click', async () => {
    setBusy(true);
    try {
      const inspection = await inspectDesktop();
      setOutput(inspection ? { inspected: true, root: inspection.rootName, elements: inspection.elements.length } : 'No desktop session');
    } catch (e) { setOutput(`Desktop inspect error: ${e.message}`); }
    finally { setBusy(false); }
  });
  container.querySelector('#desk-elements')?.addEventListener('click', (event) => {
    const target = event.target.closest('[data-desk-ref]');
    if (!target) return;
    const refEl = container.querySelector('#desk-ref');
    const xEl = container.querySelector('#desk-x');
    const yEl = container.querySelector('#desk-y');
    if (refEl) refEl.value = target.dataset.deskRef || '';
    if (xEl) xEl.value = target.dataset.deskX || '';
    if (yEl) yEl.value = target.dataset.deskY || '';
    setOutput(`Desktop semantic target selected: ${target.dataset.deskRef} at ${target.dataset.deskX},${target.dataset.deskY}. Click, double-click, or type into it.`);
  });
  container.querySelector('#desk-renew')?.addEventListener('click', async () => {
    const session = activeDesktopSession();
    if (!session) return;
    setBusy(true);
    try {
      const res = await callTool('desktop_renew_consent', { sessionId: session.id, minutes: 20, actionBudget: 80 });
      setOutput(res?.data || res);
      await refreshDesktop();
    } catch (e) { setOutput(`Desktop consent renewal error: ${e.message}`); }
    finally { setBusy(false); }
  });
  container.querySelector('#desk-stop')?.addEventListener('click', async () => {
    const session = activeDesktopSession();
    if (!session) return;
    setBusy(true);
    try {
      const result = await api(`/api/desktop/sessions/${encodeURIComponent(session.id)}/stop`, { method: 'POST', body: '{}' });
      ui.desktopScreenshot = null;
      setOutput(result);
      await refreshDesktop();
    } catch (e) { setOutput(`Desktop stop error: ${e.message}`); }
    finally { setBusy(false); }
  });
  container.querySelector('#desk-export')?.addEventListener('click', async () => {
    const session = activeDesktopSession();
    if (!session) return setOutput('No desktop session to export.');
    setBusy(true);
    try {
      const result = await api(`/api/desktop/sessions/${encodeURIComponent(session.id)}/export`);
      const blob = new Blob([Uint8Array.from(atob(result.zipBase64), (c) => c.charCodeAt(0))], { type: 'application/zip' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `${session.id}-desktop-evidence.zip`;
      link.click();
      URL.revokeObjectURL(link.href);
      setOutput({ exported: true, bytes: result.bytes, sha256: result.sha256, frames: result.manifest.frames.length });
    } catch (e) { setOutput(`Desktop export error: ${e.message}`); }
    finally { setBusy(false); }
  });
  container.querySelector('#desk-move')?.addEventListener('click', async () => {
    await desktopAction('move', { x: Number(container.querySelector('#desk-x')?.value), y: Number(container.querySelector('#desk-y')?.value) });
  });
  container.querySelector('#desk-click')?.addEventListener('click', async () => {
    await desktopAction('click', { x: Number(container.querySelector('#desk-x')?.value), y: Number(container.querySelector('#desk-y')?.value), ref: container.querySelector('#desk-ref')?.value.trim() || undefined });
  });
  container.querySelector('#desk-double')?.addEventListener('click', async () => {
    await desktopAction('click', { x: Number(container.querySelector('#desk-x')?.value), y: Number(container.querySelector('#desk-y')?.value), ref: container.querySelector('#desk-ref')?.value.trim() || undefined, double: true });
  });
  container.querySelector('#desk-type')?.addEventListener('click', async () => {
    const text = container.querySelector('#desk-text')?.value || '';
    if (text) await desktopAction('type', { text, ref: container.querySelector('#desk-ref')?.value.trim() || undefined });
  });
  container.querySelector('#desk-key-btn')?.addEventListener('click', async () => {
    await desktopAction('key', { key: container.querySelector('#desk-key')?.value.trim() || 'enter' });
  });
  container.querySelector('#desk-scroll')?.addEventListener('click', async () => {
    const rawX = container.querySelector('#desk-x')?.value.trim();
    const rawY = container.querySelector('#desk-y')?.value.trim();
    const payload = { dy: 420 };
    if (rawX !== '' && rawY !== '') {
      payload.x = Number(rawX);
      payload.y = Number(rawY);
    }
    await desktopAction('scroll', payload);
  });
  container.querySelector('#desk-run')?.addEventListener('click', runDesktopTask);
  container.querySelector('#desk-screen')?.addEventListener('click', async (event) => {
    const img = event.currentTarget;
    const rect = img.getBoundingClientRect();
    const shot = ui.desktopScreenshot;
    if (!rect.width || !rect.height || !shot) return;
    const x = Math.round(shot.x + ((event.clientX - rect.left) / rect.width) * shot.width);
    const y = Math.round(shot.y + ((event.clientY - rect.top) / rect.height) * shot.height);
    const xEl = container.querySelector('#desk-x');
    const yEl = container.querySelector('#desk-y');
    if (xEl) xEl.value = x;
    if (yEl) yEl.value = y;
    const refEl = container.querySelector('#desk-ref');
    if (refEl) refEl.value = '';
    if (event.shiftKey) await desktopAction('click', { x, y });
    else setOutput(`Desktop pixel selected: ${x}, ${y} — Shift+click the image to act immediately.`);
  });

  installLiveTimer();
  setBusy(false);
  refreshSessions().catch((e) => setOutput(`Error: ${e.message}`));
  refreshDesktop().catch(() => null);
  return { refresh: refreshSessions, onRefresh };
}
