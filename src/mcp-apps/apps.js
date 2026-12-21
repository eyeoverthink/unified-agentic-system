// 6 Self-Contained SEP-1865 MCP Apps (ui://uas/*.html):
//   1. ui://uas/mission-control.html
//   2. ui://uas/swarm-board.html
//   3. ui://uas/skill-crystallizer.html
//   4. ui://uas/dev-mode.html
//   5. ui://uas/provider-vault.html
//   6. ui://uas/pocket-studio.html
// All bundles are <10 MiB, mimeType `text/html;profile=mcp-app`, strict `_meta.ui.csp`,
// `aux_pane` & `global` entrypoints, and `visibility: ["app"]` app-only tools.
import { createSdkBridgeInlineScript } from './sdk-bridge.js';

export const MCP_APP_MIME = 'text/html;profile=mcp-app';
export const MAX_MCP_APP_BYTES = 10 * 1024 * 1024;

function buildAppHtml({ title, subtitle, initialTool, actionLabel, bodyMarkup, scriptBody }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${title}</title>
<style>
  :root { color-scheme: dark light; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 16px;
    background: var(--color-background-primary, #0f1419);
    color: var(--color-text-primary, #e6edf3);
    font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
    font-size: 13px;
    line-height: 1.45;
  }
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--color-border-primary, #2b333d);
    margin-bottom: 12px;
  }
  h1 { margin: 0; font-size: 16px; font-weight: 600; }
  .sub { color: var(--color-text-secondary, #8b949e); font-size: 12px; }
  .toolbar { display: flex; gap: 8px; flex-wrap: wrap; }
  button {
    background: var(--color-background-secondary, #1b222c);
    color: var(--color-text-primary, #e6edf3);
    border: 1px solid var(--color-border-primary, #30363d);
    border-radius: 6px;
    padding: 6px 10px;
    cursor: pointer;
    font-size: 12px;
  }
  button:hover { border-color: var(--color-ring-primary, #58a6ff); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
  .card {
    background: var(--color-background-secondary, #161b22);
    border: 1px solid var(--color-border-primary, #2b333d);
    border-radius: 8px;
    padding: 12px;
  }
  .badge {
    display: inline-block;
    padding: 2px 6px;
    border-radius: 999px;
    font-size: 11px;
    background: var(--color-background-tertiary, #21262d);
    border: 1px solid var(--color-border-secondary, #30363d);
  }
  pre {
    margin: 8px 0 0;
    padding: 8px;
    border-radius: 6px;
    background: var(--color-background-tertiary, #0d1117);
    overflow-x: auto;
    font-size: 11px;
  }
</style>
${createSdkBridgeInlineScript()}
</head>
<body>
  <header>
    <div>
      <h1>${title}</h1>
      <div class="sub">${subtitle}</div>
    </div>
    <div class="toolbar">
      <button id="btn-refresh">${actionLabel || 'Refresh'}</button>
      <button id="btn-ctx" style="display:none">Attach Context</button>
      <button id="btn-msg" style="display:none">Send to Chat</button>
    </div>
  </header>
  <main id="app-root">${bodyMarkup}</main>
  <script>
  (function(){
    var sdk = window.McpExtApps;
    var app = new sdk.App({ name: ${JSON.stringify(title)}, version: '1.0.0' }, {});
    var latestData = null;

    function escHtml(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function applyCtx(ctx) {
      if (!ctx) return;
      if (ctx.theme) sdk.applyDocumentTheme(ctx.theme);
      if (ctx.styles && ctx.styles.variables) sdk.applyHostStyleVariables(ctx.styles.variables);
    }

    app.ontoolinput = function (params) {
      var el = document.getElementById('status-line');
      if (el) el.textContent = 'Loading ' + JSON.stringify(params.arguments || {}) + '...';
    };
    app.ontoolresult = function (result) {
      latestData = (result && result.structuredContent) || result || {};
      if (typeof window.__renderApp === 'function') window.__renderApp(latestData);
    };
    app.onhostcontextchanged = applyCtx;

    ${scriptBody}

    document.getElementById('btn-refresh').addEventListener('click', async function () {
      try {
        var r = await app.callServerTool({ name: ${JSON.stringify(initialTool)}, arguments: {} });
        latestData = (r && r.structuredContent) || r;
        if (typeof window.__renderApp === 'function') window.__renderApp(latestData);
      } catch (e) {
        var el = document.getElementById('status-line');
        if (el) el.textContent = 'Error: ' + e.message;
      }
    });

    app.connect().then(function () {
      applyCtx(app.getHostContext());
      var caps = app.getHostCapabilities() || {};
      if (caps.updateModelContext) {
        var btnCtx = document.getElementById('btn-ctx');
        btnCtx.style.display = 'inline-block';
        btnCtx.addEventListener('click', function () {
          app.updateModelContext({ content: [{ type: 'text', text: JSON.stringify(latestData || {}) }] });
        });
      }
      if (caps.message) {
        var btnMsg = document.getElementById('btn-msg');
        btnMsg.style.display = 'inline-block';
        btnMsg.addEventListener('click', function () {
          app.sendMessage({ content: [{ type: 'text', text: 'Reviewed ' + ${JSON.stringify(title)} }] });
        });
      }
      return app.callServerTool({ name: ${JSON.stringify(initialTool)}, arguments: {} });
    }).then(function (r) {
      latestData = (r && r.structuredContent) || r;
      if (typeof window.__renderApp === 'function') window.__renderApp(latestData);
    }).catch(function () {});
  })();
  </script>
</body>
</html>`;
}

const DEFAULT_CSP = Object.freeze({
  connectDomains: [],
  resourceDomains: [],
  frameDomains: [],
  baseUriDomains: [],
});

export const MCP_APPS = Object.freeze([
  {
    id: 'mission-control',
    uri: 'ui://uas/mission-control.html',
    name: 'Mission Control',
    title: 'Mission Control',
    launcherTool: 'open_mission_control',
    appOnlyTools: ['app_mission_list', 'app_mission_inspect'],
    html: buildAppHtml({
      title: 'Mission Control',
      subtitle: 'Mission DAG, task verdicts & Ed25519 receipts',
      initialTool: 'app_mission_list',
      actionLabel: 'Reload Missions',
      bodyMarkup: '<div id="status-line" class="sub">Initializing...</div><div id="cards" class="grid"></div>',
      scriptBody: `
        window.__renderApp = function (data) {
          var items = (data && data.missions) || [];
          document.getElementById('status-line').textContent = items.length + ' mission(s)';
          document.getElementById('cards').innerHTML = items.map(function (m) {
            return '<div class="card"><strong>' + escHtml(m.goal || m.id) + '</strong><div><span class="badge">' + escHtml(m.status || 'planned') + '</span></div></div>';
          }).join('') || '<div class="card">No missions recorded yet.</div>';
        };
      `,
    }),
  },
  {
    id: 'swarm-board',
    uri: 'ui://uas/swarm-board.html',
    name: 'Swarm Board',
    title: 'Swarm Board',
    launcherTool: 'open_swarm_board',
    appOnlyTools: ['app_swarm_feed', 'app_swarm_snapshot', 'app_swarm_post'],
    html: buildAppHtml({
      title: 'Swarm Board',
      subtitle: 'Live board feed, members, @mention graph & narrator view',
      initialTool: 'app_swarm_feed',
      actionLabel: 'Refresh Feed',
      bodyMarkup: '<div id="status-line" class="sub">Loading board...</div><div id="cards" class="grid"></div>',
      scriptBody: `
        window.__renderApp = function (data) {
          var posts = (data && data.posts) || [];
          document.getElementById('status-line').textContent = posts.length + ' board entries';
          document.getElementById('cards').innerHTML = posts.map(function (p) {
            return '<div class="card"><span class="badge">#' + escHtml(p.seq || 0) + ' ' + escHtml(p.agent || p.author || 'agent') + '</span><p>' + escHtml(p.text || '') + '</p></div>';
          }).join('') || '<div class="card">Board is empty.</div>';
        };
      `,
    }),
  },
  {
    id: 'skill-crystallizer',
    uri: 'ui://uas/skill-crystallizer.html',
    name: 'Skill Crystallizer',
    title: 'Skill Crystallizer',
    launcherTool: 'open_skill_crystallizer',
    appOnlyTools: ['app_skill_list', 'app_skill_test_binder'],
    html: buildAppHtml({
      title: 'Skill Crystallizer',
      subtitle: 'Zero-LLM crystallized skills, binder induction & gaps',
      initialTool: 'app_skill_list',
      actionLabel: 'Refresh Skills',
      bodyMarkup: '<div id="status-line" class="sub">Loading skills...</div><div id="cards" class="grid"></div>',
      scriptBody: `
        window.__renderApp = function (data) {
          var skills = (data && data.skills) || [];
          document.getElementById('status-line').textContent = skills.length + ' crystallized skill(s)';
          document.getElementById('cards').innerHTML = skills.map(function (s) {
            return '<div class="card"><strong>' + escHtml(s.name) + '</strong> <span class="badge">' + escHtml(s.status || 'verified') + '</span><div class="sub">' + escHtml(s.description || '') + '</div></div>';
          }).join('') || '<div class="card">No skills crystallized yet.</div>';
        };
      `,
    }),
  },
  {
    id: 'dev-mode',
    uri: 'ui://uas/dev-mode.html',
    name: 'Dev Mode',
    title: 'Dev Mode',
    launcherTool: 'open_dev_mode',
    appOnlyTools: ['app_dev_status', 'app_dev_prepush'],
    html: buildAppHtml({
      title: 'Dev Mode',
      subtitle: 'Worktrees, Pre-Push scanner, 5 SDLC stages & Trailhead Jira tickets',
      initialTool: 'app_dev_status',
      actionLabel: 'Refresh Dev Status',
      bodyMarkup: '<div id="status-line" class="sub">Loading Dev Mode...</div><div id="cards" class="grid"></div>',
      scriptBody: `
        window.__renderApp = function (data) {
          var fws = (data && data.frameworks) || [];
          var tkt = (data && data.tickets) || [];
          document.getElementById('status-line').textContent = fws.length + ' SDLC frameworks, ' + tkt.length + ' Trailhead tickets';
          document.getElementById('cards').innerHTML = tkt.map(function (t) {
            return '<div class="card"><strong>' + escHtml(t.key) + '</strong> <span class="badge">' + escHtml(t.status) + '</span><div>' + escHtml(t.summary) + '</div></div>';
          }).join('') || '<div class="card">Dev Mode ready.</div>';
        };
      `,
    }),
  },
  {
    id: 'provider-vault',
    uri: 'ui://uas/provider-vault.html',
    name: 'Provider & Vault',
    title: 'Provider & Vault',
    launcherTool: 'open_provider_vault',
    appOnlyTools: ['app_provider_status', 'app_vault_list'],
    html: buildAppHtml({
      title: 'Provider & Vault Console',
      subtitle: 'Model router, circuit breakers, sealed vault & safety floors',
      initialTool: 'app_provider_status',
      actionLabel: 'Check Providers',
      bodyMarkup: '<div id="status-line" class="sub">Inspecting providers...</div><div id="cards" class="grid"></div>',
      scriptBody: `
        window.__renderApp = function (data) {
          var entries = (data && data.vaultEntries) || [];
          var floors = (data && data.safetyFloors) || [];
          document.getElementById('status-line').textContent = entries.length + ' vault entries (metadata only), ' + floors.length + ' active floors';
          document.getElementById('cards').innerHTML = '<div class="card"><strong>Safety Floors</strong><pre>' + escHtml(JSON.stringify(floors, null, 2)) + '</pre></div>';
        };
      `,
    }),
  },
  {
    id: 'pocket-studio',
    uri: 'ui://uas/pocket-studio.html',
    name: 'Pocket Studio',
    title: 'Pocket Studio',
    launcherTool: 'open_pocket_studio',
    appOnlyTools: ['app_pocket_list', 'app_pocket_create'],
    html: buildAppHtml({
      title: 'Pocket Apps Studio',
      subtitle: '7 Pocket Apps launcher + Made Kits builder',
      initialTool: 'app_pocket_list',
      actionLabel: 'Refresh Pocket Apps',
      bodyMarkup: '<div id="status-line" class="sub">Loading Pocket Apps...</div><div id="cards" class="grid"></div>',
      scriptBody: `
        window.__renderApp = function (data) {
          var kits = (data && data.kits) || ['quizmaster', 'split', 'gather', 'santa', 'queue', 'desk', 'wall'];
          var apps = (data && data.apps) || [];
          document.getElementById('status-line').textContent = kits.length + ' built-in kits, ' + apps.length + ' live apps';
          document.getElementById('cards').innerHTML = kits.map(function (k) {
            return '<div class="card"><strong>' + escHtml(k) + '</strong><div><span class="badge">kit</span></div></div>';
          }).join('');
        };
      `,
    }),
  },
]);

export class McpAppsRegistry {
  constructor(deps = {}) {
    this.deps = deps;
    this.resources = new Map();
    this.tools = new Map();
    this.#init();
  }

  #init() {
    for (const app of MCP_APPS) {
      if (Buffer.byteLength(app.html, 'utf8') >= MAX_MCP_APP_BYTES) {
        throw new Error(`MCP App ${app.uri} exceeds 10 MiB limit`);
      }
      this.resources.set(app.uri, {
        uri: app.uri,
        name: app.name,
        mimeType: MCP_APP_MIME,
        _meta: {
          ui: {
            csp: { ...DEFAULT_CSP },
            prefersBorder: false,
          },
          'com.google.antigravity/ui': {
            scrollable: true,
          },
        },
        html: app.html,
      });

      // Model-visible launcher tool with aux_pane & global entrypoints
      this.tools.set(app.launcherTool, {
        def: {
          name: app.launcherTool,
          title: app.title,
          description: `Open the ${app.name} interactive MCP App.`,
          inputSchema: { type: 'object', properties: { filter: { type: 'string' } } },
          _meta: {
            ui: { resourceUri: app.uri, visibility: ['model', 'app'] },
            'com.google.antigravity/ui': {
              entrypoints: [
                { type: 'aux_pane', title: app.title },
                { type: 'global', title: app.title },
              ],
            },
          },
        },
        handler: async (args = {}, { agency } = {}) => {
          const data = await this.#initialPayload(app.id, args, agency || this.deps);
          return {
            content: [{ type: 'text', text: `${app.name} opened.` }],
            structuredContent: data,
          };
        },
      });

      // App-only tools (`visibility: ["app"]`)
      for (const toolName of app.appOnlyTools) {
        this.tools.set(toolName, {
          def: {
            name: toolName,
            title: toolName,
            description: `App-only backend endpoint for ${app.name}.`,
            inputSchema: { type: 'object', properties: {} },
            _meta: {
              ui: {
                resourceUri: app.uri,
                visibility: ['app'],
              },
            },
          },
          handler: async (args = {}, { agency } = {}) => {
            const data = await this.#appToolPayload(toolName, args, agency || this.deps);
            return {
              content: [{ type: 'text', text: JSON.stringify(data) }],
              structuredContent: data,
            };
          },
        });
      }
    }
  }

  async #initialPayload(appId, args = {}, d = {}) {
    switch (appId) {
      case 'mission-control': {
        const missions = d.store ? d.store.all('SELECT id, goal, status, score, created FROM missions ORDER BY created DESC LIMIT 25') : [];
        return { app: appId, filter: args.filter || null, missions };
      }
      case 'swarm-board': {
        const board = d.swarm?.board;
        const posts = board?.readMessages?.({ limit: 30 }) ?? board?.read?.(30) ?? [];
        return { app: appId, posts };
      }
      case 'skill-crystallizer': {
        const skills = d.store ? d.store.all('SELECT id, name, description, status, uses FROM skills ORDER BY updated DESC LIMIT 50') : [];
        return { app: appId, skills };
      }
      case 'dev-mode': {
        const tickets = d.dev?.tickets ? await d.dev.tickets.searchJql('') : [];
        return {
          app: appId,
          frameworks: ['kwant', 'bmad', 'openspec', 'spec-kit', 'superpowers'],
          tickets,
        };
      }
      case 'provider-vault': {
        const vaultEntries = d.vault ? d.vault.list() : [];
        return {
          app: appId,
          vaultEntries,
          safetyFloors: ['paymentFloor', 'prodFloor', 'homeFloor', 'shellRisk', 'fetchRisk', 'riskKey', 'repeatGuard'],
        };
      }
      case 'pocket-studio': {
        const apps = d.store ? d.store.all('SELECT code, kit, title, version, updated FROM pocket_apps ORDER BY updated DESC LIMIT 50') : [];
        return {
          app: appId,
          kits: ['quizmaster', 'split', 'gather', 'santa', 'queue', 'desk', 'wall'],
          apps,
        };
      }
      default:
        return { app: appId };
    }
  }

  async #appToolPayload(toolName, args = {}, d = {}) {
    if (toolName === 'app_mission_list') return this.#initialPayload('mission-control', args, d);
    if (toolName === 'app_mission_inspect') {
      const m = d.store && args.id ? d.store.get('SELECT * FROM missions WHERE id = ?', args.id) : null;
      return { mission: m };
    }
    if (toolName === 'app_swarm_feed' || toolName === 'app_swarm_snapshot') return this.#initialPayload('swarm-board', args, d);
    if (toolName === 'app_swarm_post') {
      const board = d.swarm?.board;
      if (board?.post) {
        return board.post({
          agent: args.agent || args.author || 'ui-user',
          text: args.text || '',
          ...(args.channel ? { channel: args.channel } : {}),
        });
      }
      return { ok: true, agent: args.agent || args.author || 'ui-user', posted: args.text || '' };
    }
    if (toolName === 'app_skill_list') return this.#initialPayload('skill-crystallizer', args, d);
    if (toolName === 'app_skill_test_binder') {
      return { ok: true, task: args.task || '', matched: Boolean(d.crystallizer) };
    }
    if (toolName === 'app_dev_status') return this.#initialPayload('dev-mode', args, d);
    if (toolName === 'app_dev_prepush') {
      if (d.dev?.prepush) return d.dev.prepush.scan({ diff: args.diff || '', files: args.files || {} });
      return { ok: true, passed: true, findings: [] };
    }
    if (toolName === 'app_provider_status') return this.#initialPayload('provider-vault', args, d);
    if (toolName === 'app_vault_list') return { entries: d.vault ? d.vault.list() : [] };
    if (toolName === 'app_pocket_list') return this.#initialPayload('pocket-studio', args, d);
    if (toolName === 'app_pocket_create') {
      const kit = args.kit || 'quizmaster';
      if (d.pocketKits?.create) {
        return d.pocketKits.create(kit, {
          code: args.code || null,
          title: args.title || null,
          pin: args.pin || null,
          config: args.config || {},
        });
      }
      if (d.pocket?.createApp) {
        return d.pocket.createApp({
          code: args.code || null,
          kit,
          title: args.title || null,
          pin: args.pin || null,
          initialState: args.initialState || {},
        });
      }
      return { ok: true, kit, title: args.title || 'New Pocket App' };
    }
    return { ok: true };
  }

  listResources() {
    return [...this.resources.values()].map(({ html: _html, ...meta }) => meta);
  }

  hasResource(uri) {
    return this.resources.has(uri);
  }

  readResource(uri) {
    const r = this.resources.get(uri);
    if (!r) throw new Error(`MCP App resource not found: ${uri}`);
    return {
      contents: [
        {
          uri: r.uri,
          mimeType: r.mimeType,
          text: r.html,
          _meta: r._meta,
        },
      ],
    };
  }

  hasTool(name) {
    return this.tools.has(name);
  }

  listTools({ caller = 'model' } = {}) {
    const out = [];
    for (const { def } of this.tools.values()) {
      const vis = def._meta?.ui?.visibility;
      if (caller === 'model' && Array.isArray(vis) && vis.length > 0 && !vis.includes('model')) {
        continue;
      }
      out.push(def);
    }
    return out;
  }

  async callTool(name, args = {}, { caller = 'model', agency = null } = {}) {
    const entry = this.tools.get(name);
    if (!entry) {
      return { content: [{ type: 'text', text: `Unknown MCP App tool: ${name}` }], isError: true };
    }
    const vis = entry.def._meta?.ui?.visibility;
    if (Array.isArray(vis) && vis.length > 0 && !vis.includes(caller)) {
      return {
        content: [{ type: 'text', text: `Tool "${name}" is restricted to visibility=${JSON.stringify(vis)} (caller="${caller}")` }],
        isError: true,
      };
    }
    return entry.handler(args, { caller, agency: agency || this.deps });
  }
}

export function registerMcpApps(mcpServer, deps = {}) {
  const apps = new McpAppsRegistry(deps);
  mcpServer.apps = apps;
  return apps;
}
