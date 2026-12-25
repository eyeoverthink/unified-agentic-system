// Agents & Teaching surface: bounded agent spawning with lineage, lifecycle management,
// and the user-centric teaching loop (teach, review proposals, measure, build curriculum).
const ui = {
  agents: [],
  teachings: [],
  stats: null,
  mgrStats: null,
  output: 'Agents & Teaching ready. Spawn bounded child agents here; teach lessons Vaughn actually wants — proposals stay inactive until a person confirms them.',
  busy: false,
};

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function pretty(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function short(value, len = 90) {
  const text = String(value || '');
  return text.length > len ? `${text.slice(0, len)}…` : text;
}

export function renderAgentsTeaching(container, { state, api, onRefresh }) {
  if (!container) return;

  function setOutput(value) {
    ui.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#at-output');
    if (el) el.textContent = ui.output;
  }

  function setBusy(busy) {
    ui.busy = busy;
    container.querySelectorAll('[data-at-busy]').forEach((el) => { el.disabled = busy; });
    const badge = container.querySelector('#at-busy-badge');
    if (badge) badge.textContent = busy ? 'working…' : 'ready';
  }

  async function refresh() {
    const [agents, teachings, stats, mgrStats] = await Promise.all([
      api('/api/agent-manager/agents'),
      api('/api/teaching/teachings'),
      api('/api/teaching/stats'),
      api('/api/agent-manager/stats'),
    ]);
    ui.agents = Array.isArray(agents) ? agents : [];
    ui.teachings = Array.isArray(teachings) ? teachings : [];
    ui.stats = stats;
    ui.mgrStats = mgrStats;
    renderAgents();
    renderTeachings();
    renderCaps();
  }

  function renderCaps() {
    const el = container.querySelector('#at-caps');
    if (!el || !ui.mgrStats) return;
    const caps = ui.mgrStats.stats?.caps || {};
    el.innerHTML = `
      <span class="sky-pill ok">spawn depth ≤ ${caps.maxDepth ?? 2}</span>
      <span class="sky-pill ok">${ui.mgrStats.stats?.activeSpawned ?? 0}/${caps.maxActiveSpawned ?? 30} spawned active</span>
      <span class="sky-pill warn">approval-risk tools never auto-granted</span>
      <span class="sky-pill ok">teachings: ${(ui.stats?.stats?.byStatus || []).map((s) => `${s.status}:${s.n}`).join(' ') || 'none yet'}</span>
      <span class="sky-pill warn">context teaching, not weight training</span>
    `;
  }

  function agentOptions(selected = '') {
    const all = (state?.agents || []).map((a) => a.id);
    const managed = ui.agents.map((a) => a.id);
    const ids = [...new Set([...all, ...managed])];
    return ids.map((id) => `<option value="${escapeHtml(id)}" ${id === selected ? 'selected' : ''}>${escapeHtml(id)}</option>`).join('');
  }

  function renderAgents() {
    const el = container.querySelector('#at-agent-rows');
    if (!el) return;
    if (!ui.agents.length) {
      el.innerHTML = '<div class="at-empty">No managed agents yet. Spawn one above — lineage starts recording immediately.</div>';
      return;
    }
    el.innerHTML = ui.agents.map((a) => `
      <div class="at-row ${a.status}">
        <div class="at-row-main">
          <strong>${escapeHtml(a.name)}</strong> <code>${escapeHtml(a.id)}</code>
          <span class="sky-pill ${a.status === 'active' ? 'ok' : a.status === 'paused' ? 'warn' : 'bad'}">${escapeHtml(a.status)}</span>
          <span class="at-meta">gen ${a.generation}${a.parent ? ` · parent ${escapeHtml(a.parent)}` : ''} · ${escapeHtml(a.role)} · ${a.assignments} assignment(s) · ${a.childCount}/${a.maxChildren} children</span>
          ${a.purpose ? `<div class="at-purpose">${escapeHtml(short(a.purpose, 140))}</div>` : ''}
          ${a.retiredReason ? `<div class="at-purpose">retired: ${escapeHtml(short(a.retiredReason, 120))}</div>` : ''}
        </div>
        <div class="at-row-actions">
          <button data-at-busy data-assign="${escapeHtml(a.id)}" ${a.status !== 'active' ? 'disabled' : ''}>Assign</button>
          <button data-at-busy data-lineage="${escapeHtml(a.id)}">Lineage</button>
          ${a.status === 'active' ? `<button data-at-busy data-pause="${escapeHtml(a.id)}">Pause</button>` : ''}
          ${a.status === 'paused' ? `<button data-at-busy data-resume="${escapeHtml(a.id)}">Resume</button>` : ''}
          ${a.status !== 'retired' ? `<button data-at-busy data-retire="${escapeHtml(a.id)}">Retire</button>` : ''}
        </div>
      </div>
    `).join('');

    el.querySelectorAll('[data-assign]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.dataset.assign;
      const task = globalThis.prompt ? globalThis.prompt(`Assignment for ${id}:`) : null;
      if (!task) return;
      setBusy(true);
      try {
        const res = await api(`/api/agent-manager/agents/${encodeURIComponent(id)}/assign`, {
          method: 'POST', body: JSON.stringify({ task, privacy: 'private' }),
        });
        setOutput({ assignment: id, status: res.result?.status, final: res.result?.final, model: res.result?.model });
      } catch (e) { setOutput(`Assignment failed: ${e.message}`); }
      setBusy(false);
      refresh();
    }));

    el.querySelectorAll('[data-lineage]').forEach((btn) => btn.addEventListener('click', async () => {
      const res = await api(`/api/agent-manager/agents/${encodeURIComponent(btn.dataset.lineage)}/lineage`);
      setOutput(res);
    }));

    el.querySelectorAll('[data-pause]').forEach((btn) => btn.addEventListener('click', async () => {
      await api(`/api/agent-manager/agents/${encodeURIComponent(btn.dataset.pause)}/pause`, {
        method: 'POST', body: JSON.stringify({ reason: 'operator pause from Agents & Teaching' }),
      });
      refresh();
    }));

    el.querySelectorAll('[data-resume]').forEach((btn) => btn.addEventListener('click', async () => {
      await api(`/api/agent-manager/agents/${encodeURIComponent(btn.dataset.resume)}/resume`, { method: 'POST', body: '{}' });
      refresh();
    }));

    el.querySelectorAll('[data-retire]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.dataset.retire;
      const reason = globalThis.prompt ? globalThis.prompt(`Retire ${id} — reason (required, recorded in lineage):`) : null;
      if (!reason) return;
      try {
        await api(`/api/agent-manager/agents/${encodeURIComponent(id)}/retire`, { method: 'POST', body: JSON.stringify({ reason }) });
        setOutput(`Retired ${id}: ${reason}`);
      } catch (e) { setOutput(`Retire failed: ${e.message}`); }
      refresh();
    }));
  }

  function renderTeachings() {
    const el = container.querySelector('#at-teaching-rows');
    if (!el) return;
    if (!ui.teachings.length) {
      el.innerHTML = '<div class="at-empty">No teachings yet. Teach a lesson above — operator lessons activate immediately; agent proposals wait for your confirmation.</div>';
      return;
    }
    el.innerHTML = ui.teachings.map((t) => `
      <div class="at-row ${t.status}">
        <div class="at-row-main">
          <span class="sky-pill ${t.status === 'active' ? 'ok' : t.status === 'proposed' ? 'warn' : 'bad'}">${escapeHtml(t.status)}</span>
          <span class="sky-pill">${escapeHtml(t.kind)}</span>
          ${t.agentId ? `<span class="sky-pill">agent: ${escapeHtml(t.agentId)}</span>` : '<span class="sky-pill">global</span>'}
          ${t.allowRemote ? '<span class="sky-pill warn">remote-allowed</span>' : '<span class="sky-pill">private-only</span>'}
          <span class="at-meta">confidence ${(t.confidence * 100).toFixed(0)}% · +${t.feedbackPositive}/−${t.feedbackNegative} · source ${escapeHtml(t.source)}</span>
          <div class="at-purpose">${escapeHtml(short(t.statement, 200))}</div>
        </div>
        <div class="at-row-actions">
          ${t.status === 'proposed' ? `<button data-at-busy data-confirm="${escapeHtml(t.id)}">Confirm</button><button data-at-busy data-reject="${escapeHtml(t.id)}">Reject</button>` : ''}
          ${t.status === 'active' ? `
            <button data-at-busy data-evaluate="${escapeHtml(t.id)}">Measure</button>
            <button data-at-busy data-fbpos="${escapeHtml(t.id)}">+ good</button>
            <button data-at-busy data-fbneg="${escapeHtml(t.id)}">− wrong</button>
            <button data-at-busy data-exam="${escapeHtml(t.id)}">Exam</button>
            <button data-at-busy data-retiret="${escapeHtml(t.id)}">Retire</button>
          ` : ''}
        </div>
      </div>
    `).join('');

    el.querySelectorAll('[data-confirm]').forEach((btn) => btn.addEventListener('click', async () => {
      await api(`/api/teaching/teachings/${encodeURIComponent(btn.dataset.confirm)}/confirm`, { method: 'POST', body: '{}' });
      refresh();
    }));
    el.querySelectorAll('[data-reject]').forEach((btn) => btn.addEventListener('click', async () => {
      await api(`/api/teaching/teachings/${encodeURIComponent(btn.dataset.reject)}/reject`, { method: 'POST', body: JSON.stringify({ reason: 'operator rejection' }) });
      refresh();
    }));
    el.querySelectorAll('[data-fbpos]').forEach((btn) => btn.addEventListener('click', async () => {
      await api(`/api/teaching/teachings/${encodeURIComponent(btn.dataset.fbpos)}/feedback`, { method: 'POST', body: JSON.stringify({ positive: true }) });
      refresh();
    }));
    el.querySelectorAll('[data-fbneg]').forEach((btn) => btn.addEventListener('click', async () => {
      await api(`/api/teaching/teachings/${encodeURIComponent(btn.dataset.fbneg)}/feedback`, { method: 'POST', body: JSON.stringify({ positive: false }) });
      refresh();
    }));
    el.querySelectorAll('[data-retiret]').forEach((btn) => btn.addEventListener('click', async () => {
      await api(`/api/teaching/teachings/${encodeURIComponent(btn.dataset.retiret)}/retire`, { method: 'POST', body: JSON.stringify({ reason: 'operator retired from Teaching Studio' }) });
      refresh();
    }));
    el.querySelectorAll('[data-evaluate]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.dataset.evaluate;
      const task = globalThis.prompt ? globalThis.prompt(`Probe task for teaching ${id} (retrieval measurement):`) : null;
      if (!task) return;
      setBusy(true);
      try {
        const res = await api(`/api/teaching/teachings/${encodeURIComponent(id)}/evaluate`, {
          method: 'POST', body: JSON.stringify({ task, mode: 'retrieval' }),
        });
        setOutput({ evaluation: res.passed ? 'PASS — teaching surfaces for this probe' : 'MISS — teaching does not surface', score: res.score, detail: res.detail });
      } catch (e) { setOutput(`Evaluation failed: ${e.message}`); }
      setBusy(false);
    }));
    el.querySelectorAll('[data-exam]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.dataset.exam;
      const agentId = globalThis.prompt ? globalThis.prompt('Exam for which agent id?') : null;
      if (!agentId) return;
      const task = globalThis.prompt ? globalThis.prompt('Exam question (15+ chars):') : null;
      const answer = globalThis.prompt ? globalThis.prompt('Expected short answer:') : null;
      if (!task || !answer) return;
      try {
        const res = await api(`/api/teaching/teachings/${encodeURIComponent(id)}/exam`, {
          method: 'POST', body: JSON.stringify({ agentId, task, answer, match: 'text' }),
        });
        setOutput({ curriculum: 'exam item created — Evolution now trains and measures against it', ...res });
      } catch (e) { setOutput(`Exam creation failed: ${e.message}`); }
    }));
  }

  async function spawnAgent() {
    const name = container.querySelector('#at-spawn-name')?.value?.trim();
    const role = container.querySelector('#at-spawn-role')?.value?.trim();
    const promptText = container.querySelector('#at-spawn-prompt')?.value?.trim();
    const purpose = container.querySelector('#at-spawn-purpose')?.value?.trim();
    const parentId = container.querySelector('#at-spawn-parent')?.value || null;
    const canSpawn = container.querySelector('#at-spawn-canspawn')?.checked || false;
    if (!name || !role || !promptText) { setOutput('Spawn needs name, role and prompt — a child without instructions is noise.'); return; }
    setBusy(true);
    try {
      const res = await api('/api/agent-manager/spawn', {
        method: 'POST',
        body: JSON.stringify({ name, role, prompt: promptText, purpose, parentId: parentId || null, canSpawn }),
      });
      setOutput({ spawned: res.agent?.id, generation: res.lifecycle?.generation, parent: res.lifecycle?.parent_id, tools: res.agent?.tools });
      onRefresh?.();
    } catch (e) { setOutput(`Spawn failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  async function teachLesson() {
    const statement = container.querySelector('#at-teach-statement')?.value?.trim();
    const kind = container.querySelector('#at-teach-kind')?.value || 'preference';
    const agentId = container.querySelector('#at-teach-agent')?.value || '';
    const context = container.querySelector('#at-teach-context')?.value?.trim() || '';
    const example = container.querySelector('#at-teach-example')?.value?.trim() || '';
    const allowRemote = container.querySelector('#at-teach-remote')?.checked || false;
    if (!statement) { setOutput('Write the lesson first — at least 8 characters.'); return; }
    setBusy(true);
    try {
      const res = await api('/api/teaching/teach', {
        method: 'POST',
        body: JSON.stringify({ statement, kind, agentId: agentId || null, context, examples: example ? [example] : [], allowRemote }),
      });
      setOutput({ taught: res.teaching?.id, status: res.teaching?.status, deduplicated: res.deduplicated });
    } catch (e) { setOutput(`Teach failed: ${e.message}`); }
    setBusy(false);
    refresh();
  }

  function renderShell() {
    container.innerHTML = `
      <div class="at-shell">
        <header class="sky-head">
          <div>
            <h2>Agents &amp; Teaching</h2>
            <p>Spawn bounded child agents with recorded lineage — and teach them what Vaughn actually wants, measurably. Agent-proposed lessons never activate themselves.</p>
          </div>
          <span id="at-busy-badge" class="sky-pill">ready</span>
        </header>
        <div id="at-caps" class="sky-caps"></div>

        <div class="at-grid">
          <section class="sky-panel">
            <h3>Agent nursery — spawn a bounded child</h3>
            <label>Name <input id="at-spawn-name" placeholder="Scout" data-at-busy></label>
            <label>Role <input id="at-spawn-role" placeholder="researcher" data-at-busy></label>
            <label>Parent (optional)
              <select id="at-spawn-parent" data-at-busy>
                <option value="">— no parent (generation 0) —</option>
                ${agentOptions()}
              </select>
            </label>
            <label>Instructions / prompt
              <textarea id="at-spawn-prompt" rows="3" placeholder="You are Scout, a bounded research child. Report only what you verified…" data-at-busy></textarea>
            </label>
            <label>Purpose (recorded in lineage) <input id="at-spawn-purpose" placeholder="why this agent exists" data-at-busy></label>
            <label class="at-check"><input type="checkbox" id="at-spawn-canspawn" data-at-busy> may spawn its own children (depth ≤ 2, still approval-gated)</label>
            <button data-at-busy id="at-spawn-btn" class="at-primary">Spawn agent</button>
            <p class="at-note">Approval-risk tools are never auto-granted. Spawned children inherit only safe tools; spawning powers require this checkbox and stay approval-gated. Depth cap 2, lifetime child cap 3 per parent.</p>
          </section>

          <section class="sky-panel">
            <h3>Teaching studio — user-centric, not test-group averages</h3>
            <label>Lesson
              <textarea id="at-teach-statement" rows="3" placeholder="When writing commit messages, Vaughn wants the why before the what…" data-at-busy></textarea>
            </label>
            <div class="at-split">
              <label>Kind
                <select id="at-teach-kind" data-at-busy>
                  <option value="preference">preference</option>
                  <option value="correction">correction</option>
                  <option value="fact">fact</option>
                  <option value="procedure">procedure</option>
                  <option value="style">style</option>
                  <option value="constraint">constraint</option>
                </select>
              </label>
              <label>Scope to agent (optional)
                <select id="at-teach-agent" data-at-busy>
                  <option value="">— global —</option>
                  ${agentOptions()}
                </select>
              </label>
            </div>
            <label>Context (when this applies) <input id="at-teach-context" placeholder="optional" data-at-busy></label>
            <label>Example <input id="at-teach-example" placeholder="one concrete example" data-at-busy></label>
            <label class="at-check"><input type="checkbox" id="at-teach-remote" data-at-busy> allow injection into cloud-capable runs (default: private runs only)</label>
            <button data-at-busy id="at-teach-btn" class="at-primary">Teach (activates immediately)</button>
            <p class="at-note">Lessons inject into prompts for private/sealed runs. They are user-specific instructions — never universal facts, never safety overrides. Measure them with retrieval or model evaluation; convert proven ones into exam curriculum the Evolution engine trains against.</p>
          </section>
        </div>

        <section class="sky-panel">
          <h3>Managed agents</h3>
          <div id="at-agent-rows"></div>
        </section>

        <section class="sky-panel">
          <h3>Teachings</h3>
          <div id="at-teaching-rows"></div>
        </section>

        <section class="sky-panel">
          <h3>Output</h3>
          <pre id="at-output" class="at-output"></pre>
        </section>
      </div>
    `;
    container.querySelector('#at-spawn-btn')?.addEventListener('click', spawnAgent);
    container.querySelector('#at-teach-btn')?.addEventListener('click', teachLesson);
    setOutput(ui.output);
  }

  renderShell();
  refresh().catch((e) => setOutput(`refresh failed: ${e.message}`));
}
