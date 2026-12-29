// Scott OS Unified Web Workbench (`app.js`)
import { renderScottOs } from './components/scott-os.js';
import { renderMcpAppHost } from './components/mcp-app-host.js';
import { renderSwarmBoard } from './components/swarm-board.js';
import { renderWorkflowCanvas } from './components/workflow-canvas.js';
import { renderDevMode } from './components/dev-mode.js';
import { renderPersonalIde } from './components/personal-ide.js';
import { renderSkydive } from './components/skydive.js';
import { renderAbsorb } from './components/absorb.js';
import { renderAgentsTeaching } from './components/agents-teaching.js';
import { renderMediaHub } from './components/media-hub.js';
import { renderWeightsTraining } from './components/weights-training.js';
import { renderModelCenter } from './components/model-center.js';
import { renderFeedsHub } from './components/feeds-hub.js';
import { renderWebviewHub } from './components/webview-hub.js';
import { renderRecordingHub } from './components/recording-hub.js';
import { renderCreationsHub } from './components/creations-hub.js';
import { renderCompanionHub } from './components/companion-hub.js';
import { renderOuroborosHub } from './components/ouroboros-hub.js';
import { renderDeployHub } from './components/deploy-hub.js';
import { renderStudioHub } from './components/studio-hub.js';
import { renderEditingHub } from './components/editing-hub.js';
import { renderHostingHub } from './components/hosting-hub.js';
import { renderFabricationHub } from './components/fabrication-hub.js';
import { renderSimulationHub } from './components/simulation-hub.js';
import { renderMailHub } from './components/mail-hub.js';
import { renderTimelineHub } from './components/timeline-hub.js';
import { renderMusicHub } from './components/music-hub.js';
import { renderTlsHub } from './components/tls-hub.js';
import { renderPocketStudio } from './components/pocket-studio.js';
import { renderCrmMail } from './components/crm-mail.js';
import { renderVoiceDock } from './components/voice-dock.js';
import { renderHud } from './components/hud.js';
import { mountDevinSessionPane } from './components/session-pane.js';
import { mountPlanView } from './components/plan-view.js';
import { mountQuickInputPalette, COMMANDS } from './components/command-palette.js';
import { mountFieldAdvisor, setFieldAdvisorEnabled, fieldAdvisorEnabled } from './components/field-advisor.js';
import { renderReplayPlayer } from './components/replay-player.js';
import { renderFindingsPanel } from './components/findings-panel.js';

const state = {
  token: localStorage.getItem('uas_api_token') || '',
  activeTab: 'scott-os',
  status: null,
  config: null,
  toolsCatalog: [],
  agents: [],
  missions: [],
  models: null,
  drivers: [],
  skills: null,
  ledger: null,
  sovereignty: null,
  mcpApps: null,
  swarmBoard: [],
  swarmMembers: [],
  swarmWorktrees: [],
  workflows: [],
  routines: [],
  devWorktrees: [],
  devTickets: [],
  devFrameworks: [],
  pocketApps: [],
  madeKits: [],
  crmCustomers: [],
  crmProposals: [],
  channels: [],
  emails: [],
  approvals: [],
  watchdogFindings: [],
  factDisputes: [],
  vault: [],
  policy: null,
  mcpServers: [],
  mcpGrants: [],
  sandboxRoots: [],
  events: [],
  acpSessions: [],
  acpSteps: [],
  lastReceipt: null,
  lastSelftest: null,
};

async function api(url, opts = {}) {
  const headers = { 'content-type': 'application/json', ...(opts.headers || {}) };
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  const res = await fetch(url, { ...opts, headers, credentials: 'same-origin' });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
}

function setStatus(msg) {
  const el = document.getElementById('intent-status');
  if (el) el.textContent = msg;
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab-view').forEach((v) => v.classList.toggle('active', v.id === `view-${tab}`));
  renderActiveTab();
  globalThis.scrollTo?.(0, 0);
}

function renderProvidersView(container) {
  const models = state.models || {};
  const drivers = state.drivers || [];
  const vault = state.vault || [];
  const policy = state.policy || {};

  container.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <h3>Local &amp; Cloud Provider Configuration</h3>
        <div style="font-size:12px;color:var(--color-muted);margin-bottom:8px">
          18 OpenBot Drivers + Local Ollama / LM Studio / vLLM / llama.cpp / ACP / Edge
        </div>
        <div style="display:flex;gap:6px;margin-bottom:8px;flex-wrap:wrap">
          <select id="prov-driver">
            ${drivers.map((d) => `<option value="${d.id}">${d.id} (${d.protocol})</option>`).join('')}
          </select>
          <input id="prov-endpoint" placeholder="Endpoint URL (e.g. http://127.0.0.1:1234/v1)" style="flex:1">
          <button id="prov-add-btn" class="btn-primary">Register Driver</button>
          <button id="prov-refresh-btn" class="btn-secondary">Refresh</button>
        </div>
        <pre>${JSON.stringify(models.roles || {}, null, 2)}</pre>
      </div>

      <div class="card" style="grid-column: 1 / -1">
        <h3>Service Connections — sign in once, use everywhere</h3>
        <div style="font-size:12px;color:var(--color-muted);margin-bottom:8px">
          OAuth2+PKCE sign-in with vault-sealed tokens (AES-256-GCM — plaintext never at rest). Real-world providers need your own registered client id — unconfigured means exactly that, honestly. Tokens never appear in this UI.
        </div>
        <div id="conn-rows"></div>
      </div>

      <div class="card">
        <h3>Sealed Credential Vault &amp; Enterprise Policy</h3>
        <div style="display:flex;gap:6px;margin-bottom:8px">
          <input id="vlt-label" placeholder="Label" style="width:110px">
          <input id="vlt-origin" placeholder="Origin URL" style="flex:1">
          <input id="vlt-secret" type="password" placeholder="Secret" style="width:110px">
          <button id="vlt-save-btn" class="btn-primary">Seal</button>
        </div>
        <div style="margin-bottom:8px">
          ${vault.map((v) => `<div class="event-item">${v.label} · ${v.kind} · ${v.origin || '-'} (${v.kdf_algo})</div>`).join('') || '<div class="event-item">Vault empty.</div>'}
        </div>
        <pre>${JSON.stringify(policy, null, 2)}</pre>
      </div>
    </div>
  `;

  container.querySelector('#prov-refresh-btn')?.addEventListener('click', async () => {
    state.models = await api('/api/models/refresh', { method: 'POST', body: '{}' });
    renderProvidersView(container);
  });
  container.querySelector('#prov-add-btn')?.addEventListener('click', async () => {
    const driver = container.querySelector('#prov-driver').value;
    const endpoint = container.querySelector('#prov-endpoint').value.trim();
    await api('/api/models/profiles', { method: 'POST', body: JSON.stringify({ driver, endpoint }) });
    state.models = await api('/api/models');
    renderProvidersView(container);
  });
  container.querySelector('#vlt-save-btn')?.addEventListener('click', async () => {
    const label = container.querySelector('#vlt-label').value.trim() || 'secret';
    const origin = container.querySelector('#vlt-origin').value.trim() || null;
    const secret = container.querySelector('#vlt-secret').value;
    if (!secret) return;
    await api('/api/vault', { method: 'POST', body: JSON.stringify({ label, origin, secret }) });
    state.vault = await api('/api/vault');
    renderProvidersView(container);
  });

  // ---- service connections: the provider sign-in frame surface ----
  const connRows = container.querySelector('#conn-rows');
  const connections = (state.providerConnections?.providers) || [];
  if (connRows) {
    const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    connRows.innerHTML = connections.length ? connections.map((p) => {
      const st = p.status || {};
      const pill = st.state === 'signed-in'
        ? `<span class="sky-pill ok">signed in${st.username ? ` as ${esc(st.username)}` : ''}${st.expiresInSeconds != null ? ` · ${Math.round(st.expiresInSeconds / 60)}min` : ''}</span>`
        : st.state === 'expired'
          ? '<span class="sky-pill warn">expired — sign in again</span>'
          : '<span class="sky-pill">signed out</span>';
      const cfg = p.configured
        ? '<span class="sky-pill ok">configured</span>'
        : `<span class="sky-pill warn" title="${esc(p.disclosure)}">unconfigured — client id needed</span>`;
      return `<div class="event-item" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap" data-conn="${esc(p.id)}">
        <strong style="min-width:150px">${esc(p.name)}</strong>
        ${pill}${cfg}
        <span style="flex:1"></span>
        ${p.configured ? `<button class="btn-primary conn-signin" data-conn-signin="${esc(p.id)}">Sign in</button>` : ''}
        ${!p.configured && !p.selfHosted ? `<input class="conn-clientid" data-conn-cid="${esc(p.id)}" placeholder="client id from provider console" style="width:200px"><button class="btn-secondary conn-configure" data-conn-configure="${esc(p.id)}">Configure</button>` : ''}
        ${st.state === 'signed-in' ? `<button class="btn-secondary conn-signout" data-conn-signout="${esc(p.id)}">Sign out</button>` : ''}
        <div style="width:100%;font-size:11px;color:var(--color-muted)">${esc(p.disclosure)}</div>
        ${p.selfHosted ? `<div style="width:100%;font-size:11px;color:var(--color-muted)">first time? set up the local account: <input class="conn-user" placeholder="username" style="width:110px"> <input class="conn-pass" type="password" placeholder="passphrase" style="width:110px"> (account lives in your IDE only)</div>` : ''}
      </div>`;
    }).join('') : '<div class="event-item">loading provider definitions…</div>';

    connRows.querySelectorAll('[data-conn-signin]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.dataset.connSignin;
      const row = connRows.querySelector(`[data-conn="${id}"]`);
      const body = {};
      if (id === 'uas-local') {
        const user = row?.querySelector('.conn-user')?.value?.trim();
        const pass = row?.querySelector('.conn-pass')?.value;
        if (user && pass) { body.username = user; body.passphrase = pass; }
      }
      btn.disabled = true;
      try {
        const res = await api(`/api/providers/${encodeURIComponent(id)}/signin`, { method: 'POST', body: JSON.stringify(body) });
        if (res?.authorizeUrl) {
          window.open(res.authorizeUrl, '_blank', 'width=560,height=720');
          alert(`sign-in opened in a new window — complete the consent there.

${res.disclosure || ''}

when the outcome page appears, come back and refresh.`);
        }
      } catch (e) {
        alert(`sign-in could not start: ${e.message}`);
      }
      btn.disabled = false;
    }));
    connRows.querySelectorAll('[data-conn-configure]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.dataset.connConfigure;
      const input = connRows.querySelector(`[data-conn-cid="${id}"]`);
      const clientId = input?.value?.trim();
      if (!clientId) { alert('paste the exact client id from the provider console first'); return; }
      try {
        await api(`/api/providers/${encodeURIComponent(id)}/configure`, { method: 'POST', body: JSON.stringify({ clientId }) });
        state.providerConnections = await api('/api/providers');
        renderProvidersView(container);
      } catch (e) { alert(`configure failed: ${e.message}`); }
    }));
    connRows.querySelectorAll('[data-conn-signout]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.dataset.connSignout;
      try {
        await api(`/api/providers/${encodeURIComponent(id)}/signout`, { method: 'POST', body: '{}' });
        state.providerConnections = await api('/api/providers');
        renderProvidersView(container);
      } catch (e) { alert(`sign-out failed: ${e.message}`); }
    }));
  }
}

function renderProofView(container) {
  container.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <h3>Cryptographic Ledger &amp; Selftest</h3>
        <div style="display:flex;gap:8px;margin-bottom:8px">
          <button id="proof-verify-ledger" class="btn-primary">Verify Ledger</button>
          <button id="proof-run-selftest" class="btn-secondary">Run Selftest</button>
          <button id="proof-export-dump" class="btn-secondary">Brain Dump</button>
        </div>
        <pre>${JSON.stringify(state.lastSelftest || state.ledger || {}, null, 2)}</pre>
      </div>

      <div class="card">
        <h3>Mission Receipt Inspector</h3>
        <div style="display:flex;gap:6px;margin-bottom:8px">
          <input id="receipt-mission-id" placeholder="Mission ID (ms_...)" style="flex:1">
          <button id="receipt-issue-btn" class="btn-primary">Issue &amp; Verify</button>
        </div>
        <pre>${JSON.stringify(state.lastReceipt || { note: 'Select a completed mission or enter mission ID.' }, null, 2)}</pre>
      </div>
    </div>
  `;

  container.querySelector('#proof-verify-ledger')?.addEventListener('click', async () => {
    state.ledger = await api('/api/ledger/verify');
    renderProofView(container);
  });
  container.querySelector('#proof-run-selftest')?.addEventListener('click', async () => {
    state.lastSelftest = await api('/api/selftest', { method: 'POST', body: '{}' });
    renderProofView(container);
  });
  container.querySelector('#proof-export-dump')?.addEventListener('click', async () => {
    state.lastSelftest = await api('/api/continuity/export', { method: 'POST', body: '{}' });
    renderProofView(container);
  });
  container.querySelector('#receipt-issue-btn')?.addEventListener('click', async () => {
    const id = container.querySelector('#receipt-mission-id').value.trim();
    if (!id) return;
    const receipt = await api(`/api/missions/${encodeURIComponent(id)}/receipt`);
    const verified = await api('/api/receipts/verify', { method: 'POST', body: JSON.stringify({ receipt }) });
    state.lastReceipt = { verified, statement: receipt.statement };
    renderProofView(container);
  });
}

function renderActiveTab() {
  const map = {
    'scott-os': () => renderScottOs(document.getElementById('view-scott-os'), {
      state,
      api,
      onVerifyReceipt: async (id) => {
        const receipt = await api(`/api/missions/${encodeURIComponent(id)}/receipt`);
        const verified = await api('/api/receipts/verify', { method: 'POST', body: JSON.stringify({ receipt }) });
        state.lastReceipt = { verified, statement: receipt.statement };
        switchTab('proof');
      },
    }),
    sessions: () => {
      const pane = document.getElementById('view-sessions');
      mountDevinSessionPane(pane, { state, api });
      const planMount = pane.querySelector('#plan-view-mount');
      if (planMount) mountPlanView(planMount, { plan: state.activePlan });
    },
    swarm: () => renderSwarmBoard(document.getElementById('view-swarm'), { state, api, onRefresh: refreshAll }),
    workflows: () => renderWorkflowCanvas(document.getElementById('view-workflows'), { state, api, onRefresh: refreshAll }),
    'mcp-apps': () => renderMcpAppHost(document.getElementById('view-mcp-apps'), {
      state,
      api,
      onUiMessage: (p) => setStatus(`MCP App message: ${JSON.stringify(p)}`),
    }),
    ide: () => renderPersonalIde(document.getElementById('view-ide'), { state, api, onRefresh: refreshAll }),
    skydive: () => renderSkydive(document.getElementById('view-skydive'), { state, api, onRefresh: refreshAll }),
    absorb: () => renderAbsorb(document.getElementById('view-absorb'), { state, api, onRefresh: refreshAll }),
    agents: () => renderAgentsTeaching(document.getElementById('view-agents'), { state, api, onRefresh: refreshAll }),
    media: () => renderMediaHub(document.getElementById('view-media'), { state, api, onRefresh: refreshAll }),
    weights: () => renderWeightsTraining(document.getElementById('view-weights'), { state, api, onRefresh: refreshAll }),
    'model-center': () => renderModelCenter(document.getElementById('view-model-center'), { state, api, onRefresh: refreshAll }),
    feeds: () => renderFeedsHub(document.getElementById('view-feeds'), { state, api, onRefresh: refreshAll }),
    webview: () => renderWebviewHub(document.getElementById('view-webview'), { state, api, onRefresh: refreshAll }),
    creations: () => renderCreationsHub(document.getElementById('view-creations'), { state, api, onRefresh: refreshAll }),
    companion: () => renderCompanionHub(document.getElementById('view-companion'), { state, api, onRefresh: refreshAll }),
    ouroboros: () => renderOuroborosHub(document.getElementById('view-ouroboros'), { state, api, onRefresh: refreshAll }),
    deploy: () => renderDeployHub(document.getElementById('view-deploy'), { state, api, onRefresh: refreshAll }),
    studio: () => renderStudioHub(document.getElementById('view-studio'), { state, api, onRefresh: refreshAll }),
    editing: () => renderEditingHub(document.getElementById('view-editing'), { state, api, onRefresh: refreshAll }),
    recording: () => renderRecordingHub(document.getElementById('view-recording'), { state, api, onRefresh: refreshAll }),
    hosting: () => renderHostingHub(document.getElementById('view-hosting'), { state, api, onRefresh: refreshAll }),
    fabrication: () => renderFabricationHub(document.getElementById('view-fabrication'), { state, api, onRefresh: refreshAll }),
    simulation: () => renderSimulationHub(document.getElementById('view-simulation'), { state, api, onRefresh: refreshAll }),
    mail: () => renderMailHub(document.getElementById('view-mail'), { state, api, onRefresh: refreshAll }),
    timeline: () => renderTimelineHub(document.getElementById('view-timeline'), { state, api, onRefresh: refreshAll }),
    music: () => renderMusicHub(document.getElementById('view-music'), { state, api, onRefresh: refreshAll }),
    tls: () => renderTlsHub(document.getElementById('view-tls'), { state, api, onRefresh: refreshAll }),
    'dev-mode': () => renderDevMode(document.getElementById('view-dev-mode'), { state, api, onRefresh: refreshAll }),
    pocket: () => renderPocketStudio(document.getElementById('view-pocket'), { state, api, onRefresh: refreshAll }),
    'crm-mail': () => renderCrmMail(document.getElementById('view-crm-mail'), { state, api, onRefresh: refreshAll }),
    providers: () => renderProvidersView(document.getElementById('view-providers')),
    proof: () => renderProofView(document.getElementById('view-proof')),
  };
  map[state.activeTab]?.();
}

function renderChrome() {
  renderHud(document.getElementById('perch-hud'), {
    state,
    onToggleTheme: () => {
      document.body.dataset.theme = document.body.dataset.theme === 'dark' ? 'light' : 'dark';
    },
    onScreenAsk: () => {
      const input = document.getElementById('intent-input');
      input?.focus();
      setStatus('Screen Ask ready — describe what you see or capture via CUA');
    },
  });
  renderFindingsPanel(document.getElementById('findings-root'), { state, api, onRefresh: refreshAll });
  renderReplayPlayer(document.getElementById('replay-root'), { events: state.events });
}

// Refresh serialization (milestone 29): overlapping refresh cycles could complete out of
// order — an older in-flight cycle finishing last would re-render STALE pre-mutation state
// over the fresh one, and nothing would correct it until the next trigger. Trailing-edge
// semantics: a refresh requested mid-flight runs again after the current one completes.
let refreshing = false;
let refreshQueued = false;
async function refreshAll() {
  if (refreshing) { refreshQueued = true; return; }
  refreshing = true;
  try {
    do {
      refreshQueued = false;
      await refreshAllOnce();
    } while (refreshQueued);
  } finally {
    refreshing = false;
  }
}

async function refreshAllOnce() {
  try {
    const authStatus = await api('/api/auth/status');
    if (!authStatus?.ok) {
      setStatus(state.token
        ? 'Not connected: the app refused this token. Enter the current API token, or open a new kl1.* signin link.'
        : 'Enter API Bearer token or open a kl1.* signin link to authenticate.');
      renderChrome();
      renderActiveTab();
      return;
    }
    const safe = (p, fb) => p.catch(() => fb);
    const [
      status, agents, missions, models, drivers, skills, ledger, sov, mcpApps,
      board, members, wt, workflows, routines, devWt, devTickets, devFw,
      pocketApps, madeKits, crmCust, crmProps, channels, emails, approvals,
      wd, disputes, vault, policy, config, toolsCatalog, mcpServers, mcpGrants, sandboxRoots, providerConnections,
    ] = await Promise.all([
      safe(api('/api/status'), null),
      safe(api('/api/agents'), []),
      safe(api('/api/missions'), []),
      safe(api('/api/models'), null),
      safe(api('/api/models/drivers'), []),
      safe(api('/api/skills'), null),
      safe(api('/api/ledger/verify'), null),
      safe(api('/api/sovereignty'), null),
      safe(api('/api/mcp/apps'), null),
      safe(api('/api/swarm/board'), []),
      safe(api('/api/swarm/members'), []),
      safe(api('/api/swarm/worktrees'), []),
      safe(api('/api/workflows'), []),
      safe(api('/api/routines'), []),
      safe(api('/api/dev/worktrees'), []),
      safe(api('/api/dev/tickets'), []),
      safe(api('/api/dev/stages'), []),
      safe(api('/api/pocket'), []),
      safe(api('/api/pocket/made'), []),
      safe(api('/api/crm/customers'), []),
      safe(api('/api/crm/proposals'), []),
      safe(api('/api/channels'), []),
      safe(api('/api/email/messages'), []),
      safe(api('/api/approvals'), []),
      safe(api('/api/watchdog/findings'), []),
      safe(api('/api/facts/disputes'), []),
      safe(api('/api/vault'), []),
      safe(api('/api/policy'), null),
      safe(api('/api/config'), null),
      safe(api('/api/tools'), []),
      safe(api('/api/mcp/servers'), []),
      safe(api('/api/mcp/grants'), []),
      safe(api('/api/sandbox/roots'), []),
      safe(api('/api/providers'), { providers: [] }),
    ]);
    const normChannels = Array.isArray(channels) ? channels : (channels?.channels || []);
    Object.assign(state, {
      status, agents, missions, models, drivers, skills, ledger, sovereignty: sov, mcpApps,
      swarmBoard: board, swarmMembers: members, swarmWorktrees: wt, workflows, routines,
      devWorktrees: devWt, devTickets, devFrameworks: devFw, pocketApps, madeKits,
      crmCustomers: crmCust, crmProposals: crmProps, channels: normChannels, emails, approvals,
      watchdogFindings: wd, factDisputes: disputes, vault, policy, config, toolsCatalog, mcpServers, mcpGrants, sandboxRoots, providerConnections,
    });

    const sel = document.getElementById('intent-agent');
    if (sel && agents.length) {
      const cur = sel.value;
      sel.innerHTML = `<option value="auto">auto (measured)</option>` + agents.map((a) => `<option value="${a.id}">${a.name} (${a.id})</option>`).join('');
      if (cur) sel.value = cur;
    }
    setStatus(`Connected · ${agents.length} agents · ${status?.tools ?? 0} tools`);
    renderChrome();
    renderActiveTab();
  } catch (e) {
    setStatus(`Disconnected: ${e.message}`);
  }
}

let eventSource = null;
function connectSse() {
  if (eventSource) eventSource.close();
  const q = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
  eventSource = new EventSource(`/api/events${q}`);
  eventSource.onmessage = (msg) => {
    try {
      const evt = JSON.parse(msg.data);
      state.events.push(evt);
      if (state.events.length > 200) state.events.shift();
      const log = document.getElementById('event-log');
      if (log) {
        const div = document.createElement('div');
        div.className = 'event-item';
        div.textContent = `${evt.type || 'event'}: ${JSON.stringify(evt).slice(0, 180)}`;
        log.prepend(div);
        while (log.children.length > 50) log.lastChild.remove();
      }
    } catch { /* ignore */ }
  };
}

async function handleHashAuth() {
  const hash = globalThis.location?.hash || '';
  const klMatch = hash.match(/kwnt_token=([^&]+)/);
  if (klMatch) {
    const klToken = decodeURIComponent(klMatch[1]);
    await api('/api/auth/signin', { method: 'POST', body: JSON.stringify({ token: klToken }) }).catch(() => {});
    history.replaceState(null, '', '/');
    return;
  }
  const tokMatch = hash.match(/token=([^&]+)/);
  if (tokMatch) {
    state.token = decodeURIComponent(tokMatch[1]);
    localStorage.setItem('uas_api_token', state.token);
    history.replaceState(null, '', '/');
  }
}

async function bootUi() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  await handleHashAuth();

  const tokInput = document.getElementById('api-token-input');
  if (tokInput && state.token) tokInput.value = state.token;
  document.getElementById('api-token-save')?.addEventListener('click', () => {
    state.token = tokInput?.value?.trim() || '';
    localStorage.setItem('uas_api_token', state.token);
    connectSse();
    refreshAll();
  });

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  document.querySelectorAll('.aux-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.aux-tab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.aux-panel').forEach((p) => p.classList.toggle('active', p.id === `${btn.dataset.aux}-root`));
    });
  });

  const palette = mountQuickInputPalette(document.getElementById('command-palette-root'), {
    commands: COMMANDS,
    onExecute: (cmd) => {
      setStatus(`Executed command: ${cmd.id}`);
      if (cmd.tab) switchTab(cmd.tab);
      if (cmd.id === 'IdeQuickOpenFile' || cmd.id === 'IdeOpenFile' || cmd.id === 'IdeShowCommands') setTimeout(() => document.getElementById('ide-quick-open')?.click(), 0);
      if (cmd.id === 'IdeSearchText' || cmd.id === 'ToggleWorkspacePanel') setTimeout(() => document.getElementById('ide-search-input')?.focus(), 0);
      if (cmd.id === 'ToggleTerminal') setTimeout(() => document.getElementById('ide-terminal-input')?.focus(), 0);
      if (cmd.id === 'ThemeToggle') document.body.dataset.theme = document.body.dataset.theme === 'dark' ? 'light' : 'dark';
      if (cmd.id === 'SelftestRun') api('/api/selftest', { method: 'POST', body: '{}' }).then((r) => { state.lastSelftest = r; switchTab('proof'); });
    },
  });
  const paletteBtn = document.getElementById('open-palette-btn');
  if (paletteBtn) paletteBtn.textContent = `⌘K Command Palette (${COMMANDS.length})`;
  paletteBtn?.addEventListener('click', () => palette.open());

  // Field advisor: always-on inline recognition+advice for every text field in the workbench.
  mountFieldAdvisor({ api });
  const advisorToggle = document.getElementById('advisor-toggle');
  if (advisorToggle) {
    advisorToggle.addEventListener('click', () => {
      setFieldAdvisorEnabled(!fieldAdvisorEnabled());
      advisorToggle.classList.toggle('active', fieldAdvisorEnabled());
      advisorToggle.textContent = fieldAdvisorEnabled() ? 'Advisor on' : 'Advisor off';
    });
  }
  globalThis.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      palette.toggle();
    }
  });

  renderVoiceDock(document.getElementById('voice-dock-root'), {
    api,
    onTranscript: (text) => {
      const inp = document.getElementById('intent-input');
      if (inp && text) inp.value = text;
    },
  });

  document.getElementById('intent-ask-btn')?.addEventListener('click', async () => {
    const agent = document.getElementById('intent-agent').value || 'auto';
    const privacy = document.getElementById('intent-privacy').value || 'normal';
    const task = document.getElementById('intent-input').value.trim();
    if (!task) return;
    setStatus(`Asking ${agent}...`);
    try {
      const res = await api(`/api/agents/${encodeURIComponent(agent)}/ask`, { method: 'POST', body: JSON.stringify({ task, privacy }) });
      const box = document.getElementById('intent-answer');
      if (box) {
        box.textContent = String(res.final || '');
        box.hidden = !box.textContent;
      }
      await refreshAll();
      setStatus(`Answered by ${res.model || 'skill'}`);
    } catch (e) {
      setStatus(`Error: ${e.message}`);
    }
  });

  document.getElementById('intent-mission-btn')?.addEventListener('click', async () => {
    const goal = document.getElementById('intent-input').value.trim();
    const privacy = document.getElementById('intent-privacy').value || 'normal';
    if (!goal) return;
    setStatus('Launching mission...');
    try {
      const m = await api('/api/missions', { method: 'POST', body: JSON.stringify({ goal, privacy }) });
      setStatus(`Mission ${m.id} started (${m.status})`);
      await refreshAll();
    } catch (e) {
      setStatus(`Error: ${e.message}`);
    }
  });

  connectSse();
  await refreshAll();
}

bootUi();
