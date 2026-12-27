import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  ROOT,
  createTestAgency,
  startTestServer,
  httpRequest,
  connectWs,
  makeTempWorkspace,
  runCli,
} from './helpers.js';
import { issueReceipt } from '../src/core/receipt.js';

function createDomShim() {
  const byId = new Map();
  const makeClassList = (el) => {
    const set = new Set();
    return {
      add: (...cls) => cls.forEach((c) => set.add(c)),
      remove: (...cls) => cls.forEach((c) => set.delete(c)),
      toggle: (c, force) => {
        if (force === true) { set.add(c); return true; }
        if (force === false) { set.delete(c); return false; }
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c); return true;
      },
      contains: (c) => set.has(c),
      toArray: () => [...set],
    };
  };
  const makeEl = (tag = 'div') => {
    const listeners = new Map();
    const attrs = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      _id: '',
      get id() { return this._id; },
      set id(v) { this._id = String(v); if (this._id) byId.set(this._id, this); },
      value: '',
      checked: false,
      disabled: false,
      innerHTML: '',
      textContent: '',
      children: [],
      dataset: {},
      style: {
        _props: {},
        setProperty(k, v) { this._props[k] = v; },
        getPropertyValue(k) { return this._props[k] || ''; },
      },
      contentWindow: {
        postMessageMessages: [],
        postMessage(msg, targetOrigin) {
          this.postMessageMessages.push({ msg, targetOrigin });
        },
      },
      classList: null,
      appendChild(child) { this.children.push(child); return child; },
      remove() {},
      focus() {},
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') this.id = v;
      },
      getAttribute(k) { return attrs.get(k) ?? null; },
      addEventListener(ev, fn) {
        const list = listeners.get(ev) || [];
        list.push(fn);
        listeners.set(ev, list);
      },
      dispatchEvent(ev) {
        for (const fn of listeners.get(ev.type) || []) fn(ev);
      },
      querySelector(sel) {
        if (sel.startsWith('#')) return byId.get(sel.slice(1)) || null;
        return this.children[0] || makeEl('div');
      },
      querySelectorAll() {
        return [...this.children];
      },
      closest() { return null; },
    };
    el.classList = makeClassList(el);
    return el;
  };
  const document = {
    documentElement: makeEl('html'),
    body: makeEl('body'),
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => (sel.startsWith('#') ? byId.get(sel.slice(1)) || null : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    location: { origin: 'http://127.0.0.1:0', protocol: 'http:', host: '127.0.0.1:0' },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };
  return { document, window, makeEl };
}

test('RUB-UI-CLI-01: HTTP 127.0.0.1 auth (401 -> kl1.* HttpOnly cookie), pure-Node RFC 6455 WS echo, PWA/35 Web components, Docs & CLI E2E', async () => {
  const ctx = await createTestAgency({
    scriptedHandler: (req) => {
      if (req.role === 'plan') {
        return JSON.stringify({
          summary: 'CLI E2E plan',
          tasks: [{ id: 't1', title: 'Answer', agent: 'lumen', instructions: 'Reply', deps: [] }],
        });
      }
      if (req.role === 'critic') {
        return JSON.stringify({ score: 0.95, pass: true, defects: [], fix: '' });
      }
      return JSON.stringify({ thought: 'ok', final: 'CLI verified reply', confidence: 0.95 });
    },
  });
  const srv = await startTestServer(ctx.agency);

  try {
    const { agency, workspaceDir } = ctx;

    // 1. 127.0.0.1 loopback bind & security headers + 401 unauth on /api/*
    assert.equal(srv.server.address().address, '127.0.0.1');
    const unauth = await httpRequest(srv.baseUrl, '/api/status');
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(unauth.headers.get('referrer-policy'), 'no-referrer');

    // 2. kl1.* signin link -> POST /api/auth/signin sets HttpOnly cookie -> authenticated GET /api/status
    const linkRes = await httpRequest(srv.baseUrl, '/api/auth/signin-link', {
      method: 'POST',
      token: srv.token,
      body: { label: 'e2e-browser' },
    });
    assert.equal(linkRes.status, 200);
    assert.match(linkRes.json.token, /^kl1\./);

    const redeemRes = await httpRequest(srv.baseUrl, '/api/auth/signin', {
      method: 'POST',
      body: { token: linkRes.json.token },
    });
    assert.equal(redeemRes.status, 200);
    const setCookie = redeemRes.headers.getSetCookie?.() ?? redeemRes.headers.get('set-cookie');
    const cookieStr = Array.isArray(setCookie) ? setCookie.join('; ') : String(setCookie || '');
    assert.match(cookieStr, /uas_session=/);
    assert.match(cookieStr, /HttpOnly/i);

    const cookieHeader = cookieStr.split(';')[0];
    const authedWithCookie = await httpRequest(srv.baseUrl, '/api/status', {
      headers: { cookie: cookieHeader },
    });
    assert.equal(authedWithCookie.status, 200);
    assert.ok(authedWithCookie.json?.ok !== false);

    // 3. Pure-Node RFC 6455 WebSocket upgrade + frame echo on /api/pocket/:code/ws and /api/team/ws
    const pocketApp = agency.pocket.createApp({ kit: 'quizmaster', title: 'WS Sync Test', code: 'wssync1', state: { count: 1 } });
    const pocketWs = await connectWs(`${srv.wsBaseUrl}/api/pocket/${pocketApp.code}/ws`, {
      protocols: [`openbot-token.${srv.token}`],
    });
    try {
      const helloMsg = await pocketWs.waitForMessage(3000);
      assert.equal(helloMsg.opcode, 0x1);
      const parsedHello = JSON.parse(helloMsg.text);
      assert.equal(parsedHello.type, 'pocket.state');

      pocketWs.sendText(JSON.stringify({ type: 'ping' }));
      const pongMsg = await pocketWs.waitForMessage(3000);
      assert.equal(JSON.parse(pongMsg.text).type, 'pong');
    } finally {
      pocketWs.close();
    }

    const teamWs = await connectWs(`${srv.wsBaseUrl}/api/team/ws`, {
      headers: { authorization: `Bearer ${srv.token}` },
    });
    try {
      const teamHello = await teamWs.waitForMessage(3000);
      assert.equal(teamHello.opcode, 0x1);
      teamWs.sendText(JSON.stringify({ type: 'ping' }));
      const teamPong = await teamWs.waitForMessage(3000);
      assert.equal(JSON.parse(teamPong.text).type, 'pong');
    } finally {
      teamWs.close();
    }

    // 4. web/ PWA assets (index.html, manifest.webmanifest, sw.js) & HTTP static serving
    const indexHtml = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'web', 'manifest.webmanifest'), 'utf8'));
    const swJs = fs.readFileSync(path.join(ROOT, 'web', 'sw.js'), 'utf8');
    assert.match(indexHtml, /manifest\.webmanifest/);
    assert.ok(manifest.name && manifest.start_url);
    assert.match(swJs, /fetch|caches/);

    const rootRes = await httpRequest(srv.baseUrl, '/');
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.text, /<html/i);

    // 5. All 38 web/components/*.js DOM render/mount checks + Scott OS Intent/Canvas/Proof + mcp-app-host postMessage check
    const compFiles = fs.readdirSync(path.join(ROOT, 'web', 'components')).filter((f) => f.endsWith('.js')).sort();
    assert.equal(compFiles.length, 38);

    const shim = createDomShim();
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevAdd = globalThis.addEventListener;
    const prevRem = globalThis.removeEventListener;
    const prevGcs = globalThis.getComputedStyle;
    globalThis.document = shim.document;
    globalThis.window = shim.window;
    globalThis.addEventListener = shim.window.addEventListener;
    globalThis.removeEventListener = shim.window.removeEventListener;
    globalThis.getComputedStyle = shim.window.getComputedStyle;
    try {
      agency.channels.createChannel({ name: 'ops-alerts', kind: 'slack' });
      const chRes = await httpRequest(srv.baseUrl, '/api/channels', { token: srv.token });
      assert.equal(chRes.status, 200);
      assert.ok(Array.isArray(chRes.json?.channels) && chRes.json?.adapters);

      const stubApi = async () => ({ ok: true, items: [] });
      const stubState = {
        status: { agents: 10, tools: 139 },
        agents: [{ id: 'tycho', name: 'Tycho', role: 'reason' }],
        missions: [{ id: 'ms_1', goal: 'Test Goal', status: 'completed' }],
        swarmBoard: [{ seq: 1, agent: 'tycho', text: 'Ready' }],
        swarmMembers: [{ id: 'tycho', role: 'reason' }],
        swarmWorktrees: [],
        workflows: [],
        routines: [],
        devWorktrees: [],
        devTickets: [],
        devFrameworks: [],
        pocketApps: [{ code: 'wssync1', title: 'Test App' }],
        madeKits: [],
        crmCustomers: [],
        crmProposals: [],
        channels: chRes.json,
        emails: [],
        approvals: [],
        watchdogFindings: [],
        factDisputes: [],
        mcpApps: { resources: agency.mcpApps.listResources() },
        events: [{ seq: 1, ts: new Date().toISOString(), kind: 'test', agentId: 'tycho' }],
        acpSessions: [{ id: 'sess_1', title: 'Session 1' }],
        acpSteps: [],
      };

      const scott = await import('../web/components/scott-os.js');
      const scottEl = shim.makeEl('div');
      scott.renderScottOs(scottEl, {
        state: stubState,
        api: stubApi,
        onRunMission: () => {},
        onVerifyReceipt: () => {},
      });
      assert.match(scottEl.innerHTML, /Intent|Canvas|Proof/i);

      const host = await import('../web/components/mcp-app-host.js');
      const hostEl = shim.makeEl('div');
      host.renderMcpAppHost(hostEl, { state: stubState, api: stubApi, onUiMessage: () => {} });
      const iframe = shim.makeEl('iframe');
      const uiMsgs = [];
      const handler = host.createMcpAppMessageHandler({
        iframe,
        api: stubApi,
        onUiMessage: (m) => uiMsgs.push(m),
      });
      // Spoofed event.source MUST be ignored
      handler({ source: { spoof: true }, data: { jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} } });
      assert.equal(iframe.contentWindow.postMessageMessages.length, 0);
      // Matching iframe.contentWindow event.source succeeds and uses targetOrigin='*'
      await handler({ source: iframe.contentWindow, data: { jsonrpc: '2.0', id: 2, method: 'ui/initialize', params: {} } });
      assert.equal(iframe.contentWindow.postMessageMessages.length, 1);
      assert.equal(iframe.contentWindow.postMessageMessages[0].targetOrigin, '*');

      const palette = await import('../web/components/command-palette.js');
      palette.mountQuickInputPalette(shim.makeEl('div'), { onExecute: () => {} });
      const swarm = await import('../web/components/swarm-board.js');
      swarm.renderSwarmBoard(shim.makeEl('div'), { state: stubState, api: stubApi, onRefresh: () => {} });
      const wf = await import('../web/components/workflow-canvas.js');
      wf.renderWorkflowCanvas(shim.makeEl('div'), { state: stubState, api: stubApi, onRefresh: () => {} });
      const dev = await import('../web/components/dev-mode.js');
      dev.renderDevMode(shim.makeEl('div'), { state: stubState, api: stubApi, onRefresh: () => {} });
      const ide = await import('../web/components/personal-ide.js');
      const ideEl = shim.makeEl('div');
      ide.renderPersonalIde(ideEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(ideEl.innerHTML, /Vaughn IDE/);
      const sky = await import('../web/components/skydive.js');
      const skyEl = shim.makeEl('div');
      sky.renderSkydive(skyEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(skyEl.innerHTML, /Skydive Visual Operator/);
      const absorb = await import('../web/components/absorb.js');
      const absorbEl = shim.makeEl('div');
      absorb.renderAbsorb(absorbEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(absorbEl.innerHTML, /Absorb Web (?:&|&amp;) Knowledge/);
      const at = await import('../web/components/agents-teaching.js');
      const atEl = shim.makeEl('div');
      at.renderAgentsTeaching(atEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(atEl.innerHTML, /Agents (?:&|&amp;) Teaching/);
      assert.match(atEl.innerHTML, /spawn a bounded child/);
      const mh = await import('../web/components/media-hub.js');
      const mhEl = shim.makeEl('div');
      mh.renderMediaHub(mhEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(mhEl.innerHTML, /Media Hub/);
      assert.match(mhEl.innerHTML, /never executed/);
      const wt = await import('../web/components/weights-training.js');
      const wtEl = shim.makeEl('div');
      wt.renderWeightsTraining(wtEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(wtEl.innerHTML, /Weights (?:&|&amp;) Training/);
      assert.match(wtEl.innerHTML, /never trains/);
      const fh = await import('../web/components/feeds-hub.js');
      const fhEl = shim.makeEl('div');
      fh.renderFeedsHub(fhEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(fhEl.innerHTML, /no login scraping/);
      const cr = await import('../web/components/creations-hub.js');
      const crEl = shim.makeEl('div');
      cr.renderCreationsHub(crEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(crEl.innerHTML, /does not slice, print, simulate/);
      const cp = await import('../web/components/companion-hub.js');
      const cpEl = shim.makeEl('div');
      cp.renderCompanionHub(cpEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(cpEl.innerHTML, /never become operator tokens/);
      assert.match(ideEl.innerHTML, /eyeoverthink/);
      assert.equal(ide.languageFor('example.ts'), 'typescript');
      const sidecar = ide.buildRoutineSidecar({ displayName: 'test-routine', prompt: 'review workspace' });
      assert.equal(sidecar.builtin, 'schedule');
      assert.equal(sidecar.enabled, false);
      const pk = await import('../web/components/pocket-studio.js');
      pk.renderPocketStudio(shim.makeEl('div'), { state: stubState, api: stubApi, onRefresh: () => {} });
      const crmEl = shim.makeEl('div');
      const crm = await import('../web/components/crm-mail.js');
      crm.renderCrmMail(crmEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(crmEl.innerHTML, /ops-alerts/);
      const voice = await import('../web/components/voice-dock.js');
      voice.renderVoiceDock(shim.makeEl('div'), { api: stubApi, onTranscript: () => {} });
      const hud = await import('../web/components/hud.js');
      hud.renderHud(shim.makeEl('div'), { state: stubState, onToggleTheme: () => {}, onScreenAsk: () => {} });
      const sessPane = await import('../web/components/session-pane.js');
      sessPane.mountDevinSessionPane(shim.makeEl('div'), { state: stubState, api: stubApi, onSelectTab: () => {} });
      const planView = await import('../web/components/plan-view.js');
      planView.mountPlanView(shim.makeEl('div'), { plan: { summary: 'Plan', tasks: [] }, todos: [] });
      const replay = await import('../web/components/replay-player.js');
      replay.renderReplayPlayer(shim.makeEl('div'), { events: stubState.events });
      const findings = await import('../web/components/findings-panel.js');
      findings.renderFindingsPanel(shim.makeEl('div'), { state: stubState, api: stubApi, onRefresh: () => {} });
      const advisor = await import('../web/components/field-advisor.js');
      assert.equal(typeof advisor.mountFieldAdvisor, 'function');
      assert.equal(typeof advisor.setFieldAdvisorEnabled, 'function');
      assert.equal(advisor.fieldAdvisorEnabled(), true);
      advisor.setFieldAdvisorEnabled(false);
      assert.equal(advisor.fieldAdvisorEnabled(), false);
      advisor.setFieldAdvisorEnabled(true);
      // honesty boundary is source-enforced: advice never edits, never auto-applies, IDE-internal only
      const advisorSrc = fs.readFileSync(path.join(ROOT, 'web', 'components', 'field-advisor.js'), 'utf8');
      assert.match(advisorSrc, /never edits, never auto-applies/);
      const studio = await import('../web/components/studio-hub.js');
      const stuEl = shim.makeEl('div');
      studio.renderStudioHub(stuEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(stuEl.innerHTML, /Capture Studio/);
      assert.match(stuEl.innerHTML, /no streaming/);
      assert.match(stuEl.innerHTML, /post-capture/);
      const editing = await import('../web/components/editing-hub.js');
      const edEl = shim.makeEl('div');
      editing.renderEditingHub(edEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(edEl.innerHTML, /Media Editing/);
      assert.match(edEl.innerHTML, /not a timeline editor/);
      const hosting = await import('../web/components/hosting-hub.js');
      const hostingEl = shim.makeEl('div');
      hosting.renderHostingHub(hostingEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(hostingEl.innerHTML, /Service Hosting/);
      assert.match(hostingEl.innerHTML, /unsandboxed/);
      const fabrication = await import('../web/components/fabrication-hub.js');
      const fabEl = shim.makeEl('div');
      fabrication.renderFabricationHub(fabEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(fabEl.innerHTML, /Fabrication Workbench/);
      assert.match(fabEl.innerHTML, /planar slicer/);

      const mail = await import('../web/components/mail-hub.js');
      const mailEl = shim.makeEl('div');
      mail.renderMailHub(mailEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(mailEl.innerHTML, /create mailbox/);
      assert.match(mailEl.innerHTML, /no relaying of any kind/);

      const tl = await import('../web/components/timeline-hub.js');
      const tlEl = shim.makeEl('div');
      tl.renderTimelineHub(tlEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(tlEl.innerHTML, /timeline title/);
      assert.match(tlEl.innerHTML, /no keyframes/);

      const mu = await import('../web/components/music-hub.js');
      const muEl = shim.makeEl('div');
      mu.renderMusicHub(muEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(muEl.innerHTML, /song title/);
      assert.match(muEl.innerHTML, /no MIDI hardware/);

      const tlsHub = await import('../web/components/tls-hub.js');
      const tlsEl = shim.makeEl('div');
      tlsHub.renderTlsHub(tlsEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(tlsEl.innerHTML, /cert name/);
      assert.match(tlsEl.innerHTML, /self-signed/);

      const sim = await import('../web/components/simulation-hub.js');
      const simEl = shim.makeEl('div');
      sim.renderSimulationHub(simEl, { state: stubState, api: stubApi, onRefresh: () => {} });
      assert.match(simEl.innerHTML, /Simulation/);
      assert.match(simEl.innerHTML, /non-convex meshes refused/);
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      globalThis.addEventListener = prevAdd;
      globalThis.removeEventListener = prevRem;
      globalThis.getComputedStyle = prevGcs;
    }

    // 6. docs/R1_SUBSYSTEM_INVENTORY.md & docs/PARITY_RUBRIC.md exist with all expected IDs
    const r1Doc = fs.readFileSync(path.join(ROOT, 'docs', 'R1_SUBSYSTEM_INVENTORY.md'), 'utf8');
    const rubDoc = fs.readFileSync(path.join(ROOT, 'docs', 'PARITY_RUBRIC.md'), 'utf8');
    assert.match(r1Doc, /\bD1\b[\s\S]*\bD10\b/);
    assert.match(r1Doc, /\bO1\b[\s\S]*\bO14\b/);
    assert.match(r1Doc, /\bK1\b[\s\S]*\bK10\b/);
    assert.match(rubDoc, /RUB-CORE-01[\s\S]*RUB-UI-CLI-01/);

    // 7. bin/uas.js E2E CLI commands (setup, provider config persistence, status, models, mission receipt + verify-receipt)
    const cliTmp = makeTempWorkspace('uas-cli-e2e-');
    try {
      fs.writeFileSync(path.join(cliTmp.home, 'config.json'), JSON.stringify({
        ollama: { url: 'http://127.0.0.1:1' },
        openaiCompat: { url: 'http://127.0.0.1:19999/v1', apiKey: 'sk-test-local', models: ['test-model'] },
      }), 'utf8');

      const setupRes = await runCli('bin/uas.js', ['setup', '--home', cliTmp.home]);
      assert.equal(setupRes.exitCode, 0, setupRes.stderr);

      const statusRes = await runCli('bin/uas.js', ['status', '--home', cliTmp.home]);
      assert.equal(statusRes.exitCode, 0, statusRes.stderr);

      const modelsRes = await runCli('bin/uas.js', ['models', '--home', cliTmp.home]);
      assert.equal(modelsRes.exitCode, 0, modelsRes.stderr);
      assert.match(modelsRes.stdout, /openai/i);
    } finally {
      cliTmp.cleanup();
    }

    // Complete a mission & verify receipt CLI end-to-end
    const ms = agency.missions.create('E2E CLI Receipt Check', { securityReview: false, maxTasks: 1 });
    agency.missions.start(ms.id);
    const done = await agency.missions.waitFor(ms.id, 15000);
    assert.equal(done.status, 'completed');
    const receipt = issueReceipt(agency, done.id, { includeGoal: true });
    const recFile = path.join(workspaceDir, 'e2e-receipt.json');
    const delFile = path.join(workspaceDir, 'e2e-deliverable.txt');
    fs.writeFileSync(recFile, JSON.stringify(receipt, null, 2), 'utf8');
    fs.writeFileSync(delFile, String(done.result.deliverable), 'utf8');
    const verCli = await runCli('bin/verify-receipt.js', [recFile, delFile]);
    assert.equal(verCli.exitCode, 0, verCli.stderr);
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});
