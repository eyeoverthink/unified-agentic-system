export const IDE_BRAND = Object.freeze({
  name: 'Vaughn IDE',
  owner: 'Vaughn D. Scott',
  company: 'eyeoverthink® Productions LLC',
  mark: 'V',
  tagline: 'Personal sovereign creation environment',
});

export function languageFor(filePath = '') {
  const ext = String(filePath).split('.').pop().toLowerCase();
  const map = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', json: 'json', html: 'html', xml: 'xml',
    css: 'css', md: 'markdown', py: 'python', rs: 'rust', java: 'java',
    go: 'go', sh: 'shell', ps1: 'powershell', yaml: 'yaml', yml: 'yaml', svg: 'xml',
  };
  return map[ext] || 'text';
}

export function buildRoutineSidecar({ displayName, agentId = 'lumen', cron = '0 9 * * *', tz = 'America/Los_Angeles', prompt, grants = [] } = {}) {
  if (!displayName || !String(displayName).trim()) throw new Error('displayName required');
  if (!prompt || !String(prompt).trim()) throw new Error('prompt required');
  return {
    builtin: 'schedule',
    restart_policy: 'never',
    display_name: String(displayName).trim(),
    args: [`CRON_TZ=${tz} ${cron}`, 'agentapi', 'new-conversation', '--', String(prompt)],
    agent_permissions: { access_grants: grants },
    enabled: false,
    agentId,
  };
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const EDITOR_LINE_PX = 18; // 12px at 1.5, as .ide-highlight and .ide-editor-input have it
const LONG_FILE_LINES = 2000;

function highlightCode(source, language) {
  const src = String(source ?? '');
  const renderTokens = (re, classify) => {
    let out = '';
    let last = 0;
    for (const match of src.matchAll(re)) {
      const token = match[0];
      const index = match.index ?? 0;
      out += escapeHtml(src.slice(last, index));
      const cls = classify(token);
      out += cls ? `<span class="${cls}">${escapeHtml(token)}</span>` : escapeHtml(token);
      last = index + token.length;
    }
    return out + escapeHtml(src.slice(last));
  };

  if (['javascript', 'typescript', 'java', 'css', 'json'].includes(language)) {
    const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|"[^"\n]*"|'[^'\n]*'|`[^`\n]*`|\b(?:const|let|var|function|return|if|else|for|while|class|import|export|from|async|await|new|try|catch|throw|switch|case|break|continue|true|false|null|undefined|this)\b|\b\d+(?:\.\d+)?\b)/g;
    return renderTokens(re, (token) => (
      token.startsWith('//') || token.startsWith('/*') ? 'tok-comment'
        : token.startsWith('"') || token.startsWith("'") || token.startsWith('`') ? 'tok-string'
        : /^\d/.test(token) ? 'tok-number'
        : 'tok-keyword'
    ));
  }
  if (language === 'python' || language === 'shell' || language === 'yaml') {
    const re = /(#[^\n]*|"[^"\n]*"|'[^'\n]*'|\b\d+(?:\.\d+)?\b)/g;
    return renderTokens(re, (token) => (
      token.startsWith('#') ? 'tok-comment' : token.startsWith('"') || token.startsWith("'") ? 'tok-string' : 'tok-number'
    ));
  }
  if (language === 'markdown') {
    const re = /(^#{1,6}[^\n]*$|\*\*[^*\n]+\*\*|`[^`\n]+`)/gm;
    return renderTokens(re, (token) => (token.startsWith('#') ? 'tok-keyword' : 'tok-string'));
  }
  return escapeHtml(src);
}

function pretty(value) {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

function sampleArgsFor(tool) {
  const out = {};
  const props = tool?.params?.properties || {};
  const required = new Set(tool?.params?.required || Object.keys(props).slice(0, 1));
  for (const [key, spec] of Object.entries(props)) {
    if (!required.has(key)) continue;
    if (spec.enum?.length) out[key] = spec.enum[0];
    else if (spec.type === 'integer' || spec.type === 'number') out[key] = 1;
    else if (spec.type === 'boolean') out[key] = true;
    else if (spec.type === 'array') out[key] = [];
    else if (spec.type === 'object') out[key] = {};
    else if (/command/i.test(key)) out[key] = 'node --version';
    else if (/path|file|dir/i.test(key)) out[key] = 'README.md';
    else if (/pattern|query/i.test(key)) out[key] = 'Vaughn';
    else out[key] = '';
  }
  return out;
}

const ideSession = {
  currentPath: null,
  currentText: '',
  savedText: '',
  dirty: false,
  openFiles: new Map(),
  activeRoot: '.',
  tree: new Map(),
  expanded: new Set(['.']),
  output: 'Vaughn IDE ready. Open a file, ask an agent, configure MCP, or create a sidecar routine.',
  agentOutput: '',
  searchResults: [],
  activePanel: 'agent',
  sidecarPreview: '',
  consentGrants: [],
  consentStatus: '',
};

export function renderPersonalIde(container, { state, api, onRefresh } = {}) {
  const local = ideSession;
  const renderId = (local.renders = (local.renders || 0) + 1);
  let coloredFrom = 0; // first line the coloured layer holds

  const workspace = state.config?.workspace || state.config?.workspaceDir || 'sandbox workspace';
  const agents = state.agents || [];
  const tools = state.toolsCatalog || [];
  const mcpServers = state.mcpServers || [];
  const mcpGrants = state.mcpGrants || [];
  const routines = state.routines || [];
  const sandboxRoots = Array.isArray(state.sandboxRoots) && state.sandboxRoots.length ? state.sandboxRoots : ['.'];

  async function callTool(name, args = {}, { askApproval = true, privacy = 'normal' } = {}) {
    const invoke = (writ = null) => api(`/api/tools/${encodeURIComponent(name)}/call`, {
      method: 'POST',
      body: JSON.stringify({ args, agentId: 'vaughn-ide', privacy, writ }),
    });
    let res = await invoke();
    if (res?.pending && res.approvalId && askApproval) {
      const detail = `${name}\n\n${JSON.stringify(args, null, 2)}`.slice(0, 3200);
      const allow = globalThis.confirm ? globalThis.confirm(`Approve this Vaughn IDE action?\n\n${detail}`) : false;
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

  function renderPanelBody() {
    const body = container.querySelector('#ide-panel-body');
    if (body) body.innerHTML = panelHtml();
    attachPanelHandlers();
    if (local.activePanel === 'sidecar') updateSidecarPreview();
    if (local.activePanel === 'tools') updateToolArgs();
  }

  async function refreshConsentGrants() {
    try {
      local.consentGrants = await api('/api/consent-grants?includeInactive=1&limit=100');
      local.consentStatus = `${local.consentGrants.filter((g) => g.status === 'active').length} active consent grant(s)`;
    } catch (error) {
      local.consentStatus = `Consent load error: ${error.message}`;
    }
    if (local.activePanel === 'consent') renderPanelBody();
  }

  function consentPayloadFromInputs(scope) {
    const maxUses = Number(container.querySelector('#ide-consent-max')?.value) || 20;
    const ttlMinutes = Number(container.querySelector('#ide-consent-ttl')?.value) || 60;
    const reason = container.querySelector('#ide-consent-reason')?.value || 'Vaughn IDE bounded operator consent';
    if (scope === 'workspace-write') {
      const prefixes = String(container.querySelector('#ide-consent-paths')?.value || '').split(',').map((x) => x.trim()).filter(Boolean);
      return { scope, constraints: { pathPrefixes: prefixes }, maxUses, ttlMinutes, reason };
    }
    if (scope === 'exec') {
      const prefixes = String(container.querySelector('#ide-consent-commands')?.value || '').split('\n').map((x) => x.trim()).filter(Boolean);
      return { scope, constraints: { commandPrefixes: prefixes }, maxUses, ttlMinutes, reason };
    }
    const tool = String(container.querySelector('#ide-consent-tool')?.value || '').trim();
    return { scope: 'tool', tool, constraints: {}, maxUses, ttlMinutes, reason };
  }

  async function createConsentGrant(scope) {
    try {
      const payload = consentPayloadFromInputs(scope);
      const res = await api('/api/consent-grants', { method: 'POST', body: JSON.stringify(payload) });
      local.consentStatus = `Granted ${res.scope}${res.tool ? `:${res.tool}` : ''} · ${res.remainingUses} use(s) until ${res.expiresAt}`;
      setOutput({ consentGranted: res });
      await refreshConsentGrants();
    } catch (error) {
      local.consentStatus = `Consent grant error: ${error.message}`;
      setOutput(local.consentStatus);
      if (local.activePanel === 'consent') renderPanelBody();
    }
  }

  async function revokeConsentGrant(id) {
    try {
      const res = await api(`/api/consent-grants/${encodeURIComponent(id)}/revoke`, { method: 'POST', body: '{}' });
      local.consentStatus = `Revoked ${res.id}`;
      setOutput({ consentRevoked: res });
      await refreshConsentGrants();
    } catch (error) {
      local.consentStatus = `Consent revoke error: ${error.message}`;
      setOutput(local.consentStatus);
    }
  }

  function setOutput(value, target = 'ide-output') {
    local.output = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector(`#${target}`);
    if (el) el.textContent = local.output;
  }

  function setAgentOutput(value) {
    local.agentOutput = typeof value === 'string' ? value : pretty(value);
    const el = container.querySelector('#ide-agent-output');
    if (el) el.textContent = local.agentOutput;
  }

  function language() { return languageFor(local.currentPath || ''); }

  function lineCount(text = local.currentText) {
    if (!text) return 1;
    return text.split('\n').length;
  }

  function rememberCurrent() {
    if (!local.currentPath) return;
    const ta = container.querySelector('#ide-editor-input');
    const text = ta ? ta.value : local.currentText;
    const entry = local.openFiles.get(local.currentPath) || { text, savedText: local.savedText };
    entry.text = text;
    local.openFiles.set(local.currentPath, entry);
    local.currentText = text;
    local.savedText = entry.savedText;
    local.dirty = entry.text !== entry.savedText;
  }

  function setEditorFile(filePath, text, savedText = text) {
    local.currentPath = filePath;
    local.currentText = text;
    local.savedText = savedText;
    local.dirty = text !== savedText;
    const ta = container.querySelector('#ide-editor-input');
    if (ta) {
      ta.value = text;
      ta.disabled = !filePath;
    }
    syncEditorChrome();
    container.querySelectorAll('.ide-file-row').forEach((r) => r.classList.toggle('active', r.dataset.path === filePath));
  }

  function switchOpenFile(filePath) {
    if (!local.openFiles.has(filePath) || filePath === local.currentPath) return;
    rememberCurrent();
    const entry = local.openFiles.get(filePath);
    setEditorFile(filePath, entry.text, entry.savedText);
  }

  function closeOpenFile(filePath) {
    const entry = local.openFiles.get(filePath);
    if (!entry) return;
    if (entry.text !== entry.savedText) {
      const allow = globalThis.confirm ? globalThis.confirm(`Close ${filePath} without saving?`) : false;
      if (!allow) return;
    }
    local.openFiles.delete(filePath);
    if (filePath === local.currentPath) {
      const next = [...local.openFiles.keys()].at(-1) || null;
      if (next) {
        const nextEntry = local.openFiles.get(next);
        local.currentPath = null;
        setEditorFile(next, nextEntry.text, nextEntry.savedText);
      } else {
        local.currentPath = null;
        local.currentText = '';
        local.savedText = '';
        local.dirty = false;
        setEditorFile(null, '', '');
      }
    }
    renderTabs();
  }

  function renderTabs() {
    const tabs = container.querySelector('#ide-tabs');
    if (!tabs) return;
    tabs.innerHTML = [...local.openFiles.entries()].map(([filePath, entry]) => {
      const dirty = entry.text !== entry.savedText;
      return `<div class="ide-tab ${filePath === local.currentPath ? 'active' : ''}" title="${escapeHtml(filePath)}"><button class="ide-tab-open" data-path="${escapeHtml(filePath)}">${escapeHtml(filePath.split('/').pop())}${dirty ? ' •' : ''}</button><button class="ide-tab-close" data-close="${escapeHtml(filePath)}" aria-label="Close ${escapeHtml(filePath)}">×</button></div>`;
    }).join('');
    tabs.querySelectorAll('.ide-tab-open').forEach((btn) => btn.addEventListener('click', () => switchOpenFile(btn.dataset.path)));
    tabs.querySelectorAll('.ide-tab-close').forEach((btn) => btn.addEventListener('click', () => closeOpenFile(btn.dataset.close)));
  }

  // The editor's own text is transparent; what you see is the coloured layer behind it, so
  // the two must move together, sideways too. A long file is coloured only around what is in
  // view: colouring all of it on every key took over a second at 20,000 lines.
  function alignEditorLayers(repaint = false) {
    const ta = container.querySelector('#ide-editor-input');
    const hl = container.querySelector('#ide-highlight');
    const nums = container.querySelector('#ide-line-numbers');
    if (!ta) return;
    const top = ta.scrollTop || 0;
    const long = lineCount() > LONG_FILE_LINES;
    if (hl && (repaint || long)) {
      let text = local.currentText;
      coloredFrom = 0;
      if (long) {
        coloredFrom = Math.max(0, Math.floor(top / EDITOR_LINE_PX) - 20);
        const inView = Math.ceil(Math.max(ta.clientHeight || 0, globalThis.innerHeight || 900) / EDITOR_LINE_PX);
        text = text.split('\n').slice(coloredFrom, coloredFrom + inView + 40).join('\n');
      }
      hl.innerHTML = `<div class="ide-highlight-text">${highlightCode(text + '\n', language())}</div>`;
    }
    const layer = hl?.firstElementChild;
    if (layer?.style) layer.style.transform = `translate(${-(ta.scrollLeft || 0)}px, ${coloredFrom * EDITOR_LINE_PX - top}px)`;
    if (nums) nums.scrollTop = top;
  }

  function syncEditorChrome() {
    const ta = container.querySelector('#ide-editor-input');
    const nums = container.querySelector('#ide-line-numbers');
    const status = container.querySelector('#ide-editor-status');
    const pathEl = container.querySelector('#ide-current-path');
    if (!ta) return;
    local.currentText = ta.value;
    if (local.currentPath && local.openFiles.has(local.currentPath)) {
      const entry = local.openFiles.get(local.currentPath);
      entry.text = local.currentText;
      local.savedText = entry.savedText;
    }
    local.dirty = local.currentText !== local.savedText;
    const count = lineCount();
    if (nums && local.lineNumbersFor !== `${renderId}:${count}`) {
      // the spare lines at the end leave room to scroll as far as the editor does
      nums.textContent = `${Array.from({ length: count }, (_, i) => i + 1).join('\n')}\n\n`;
      local.lineNumbersFor = `${renderId}:${count}`;
    }
    alignEditorLayers(true);
    if (status) {
      status.textContent = `${local.dirty ? 'modified' : 'saved'} · ${count} lines · ${local.currentText.length} chars · ${language()}`;
    }
    if (pathEl) pathEl.textContent = local.currentPath ? `${local.currentPath}${local.dirty ? ' · modified' : ''}` : 'No file open';
    renderTabs();
  }

  function isAbsolutePath(p) {
    const s = String(p || '');
    return s.startsWith('/') || s.startsWith('\\\\') || Boolean(s.length > 2 && /[A-Za-z]/.test(s[0]) && s[1] === ':' && (s[2] === '/' || s[2] === '\\'));
  }

  function trimTrailingSlashes(value) {
    let out = String(value || '');
    while (out.endsWith('/') || out.endsWith('\\')) out = out.slice(0, -1);
    return out;
  }

  function joinWorkspacePath(base, name) {
    if (base === '.') return name;
    return `${trimTrailingSlashes(base)}/${name}`;
  }

  function rootLabel(root) {
    if (root === '.') return 'sandbox';
    const clean = trimTrailingSlashes(root);
    const parts = clean.split('/').flatMap((part) => part.split('\\'));
    return parts.filter(Boolean).pop() || clean;
  }

  function renderRoots() {
    const el = container.querySelector('#ide-root-list');
    if (!el) return;
    const fetchedRoots = Array.isArray(state.sandboxRoots) && state.sandboxRoots.length ? state.sandboxRoots : sandboxRoots;
    const roots = ['.', ...fetchedRoots.slice(1)];
    el.innerHTML = roots.map((root) => `<button class="ide-root-btn ${root === local.activeRoot ? 'active' : ''}" data-root="${escapeHtml(root)}" title="${escapeHtml(root)}">${escapeHtml(rootLabel(root))}</button>`).join('');
    el.querySelectorAll('.ide-root-btn').forEach((btn) => btn.addEventListener('click', () => switchRoot(btn.dataset.root)));
  }

  async function switchRoot(root) {
    if (!root || root === local.activeRoot) return;
    rememberCurrent();
    local.activeRoot = root;
    local.expanded = new Set([root]);
    renderRoots();
    const tree = container.querySelector('#ide-file-tree');
    if (tree) tree.innerHTML = '<div class="ide-empty">Loading workspace…</div>';
    try {
      await loadDir(root);
      renderTree();
    } catch (e) {
      if (tree) tree.innerHTML = `<div class="ide-empty">${escapeHtml(e.message)}</div>`;
    }
  }

  async function loadDir(dir = local.activeRoot) {
    const res = await callTool('ls', { dir }, { askApproval: false });
    if (!res?.ok) throw new Error(res?.output || `Could not list ${dir}`);
    local.tree.set(dir, Array.isArray(res.data) ? res.data : []);
    return local.tree.get(dir);
  }

  function fileRows(dir = local.activeRoot, depth = 0) {
    const rows = [];
    const items = local.tree.get(dir) || [];
    for (const item of items) {
      const childPath = joinWorkspacePath(dir, item.name);
      const isOpen = local.expanded.has(childPath);
      rows.push(`
        <div class="ide-file-row ${item.type} ${childPath === local.currentPath ? 'active' : ''}" data-path="${escapeHtml(childPath)}" data-type="${item.type}" style="padding-left:${8 + depth * 14}px">
          <span class="ide-file-icon">${item.type === 'dir' ? (isOpen ? '▾' : '▸') : '·'}</span>
          <span>${escapeHtml(item.name)}</span>
        </div>
      `);
      if (item.type === 'dir' && isOpen && local.tree.has(childPath)) rows.push(...fileRows(childPath, depth + 1));
    }
    return rows;
  }

  function renderTree() {
    const root = container.querySelector('#ide-file-tree');
    if (!root) return;
    const rows = fileRows(local.activeRoot);
    root.innerHTML = rows.join('') || `<div class="ide-empty">${local.tree.has(local.activeRoot) ? 'This folder is empty. New file starts one.' : 'Loading workspace…'}</div>`;
    root.querySelectorAll('.ide-file-row').forEach((row) => {
      row.addEventListener('click', async () => {
        const p = row.dataset.path;
        if (row.dataset.type === 'dir') {
          if (local.expanded.has(p)) local.expanded.delete(p);
          else {
            local.expanded.add(p);
            if (!local.tree.has(p)) await loadDir(p).catch((e) => setOutput(e.message));
          }
          renderTree();
        } else {
          openFile(p);
        }
      });
    });
  }

  async function openFile(filePath) {
    rememberCurrent();
    if (local.openFiles.has(filePath)) {
      switchOpenFile(filePath);
      return;
    }
    const res = await callTool('read', { path: filePath, withMeta: true }, { askApproval: false });
    if (!res?.ok) {
      setOutput(res?.output || `Could not read ${filePath}`);
      return;
    }
    const raw = res.data && typeof res.data === 'object' && typeof res.data.text === 'string' ? res.data.text : (typeof res.data === 'string' ? res.data : String(res.output || ''));
    const sha256 = res.data && typeof res.data === 'object' ? res.data.sha256 || null : null;
    // a textarea only holds \n: edit in that form, remember the file's own line
    // ending, and put it back on save so a save never rewrites every line
    const crlf = (raw.match(/\r\n/g) || []).length;
    const eol = crlf > (raw.match(/\n/g) || []).length / 2 ? '\r\n' : '\n';
    const text = raw.replace(/\r\n?/g, '\n');
    local.openFiles.set(filePath, { text, savedText: text, sha256, eol });
    setEditorFile(filePath, text, text);
  }

  async function writeWithBase(content, base) {
    const eol = local.openFiles.get(local.currentPath)?.eol || '\n';
    const args = { path: local.currentPath, content: eol === '\n' ? content : content.replace(/\n/g, eol) };
    if (base) args.baseSha256 = base;
    return callTool('write', args);
  }

  async function saveFile() {
    const ta = container.querySelector('#ide-editor-input');
    if (!local.currentPath || !ta) return;
    const content = ta.value;
    const entry = local.openFiles.get(local.currentPath);
    const res = await writeWithBase(content, entry?.sha256);
    const conflicted = !res?.ok && typeof (res?.output || '') === 'string' && res.output.includes('CONFLICT:');
    if (conflicted) {
      // someone else's work landed on disk since this tab read the file — the
      // write was refused rather than silently overwriting it (duet review).
      // the three honest actions, no silent path: reload theirs, overwrite
      // deliberately, or keep editing and decide later.
      const reload = globalThis.confirm
        ? globalThis.confirm(`${local.currentPath} changed on disk since you opened it — your save was NOT written.\n\nOK: reload the disk version (your unsaved edits are replaced)\nCancel: choose overwrite or keep editing`)
        : false;
      if (reload) {
        // forget the tab before reopening: openFile() starts by remembering the current
        // one, which would put the old text back without its sha256
        const again = local.currentPath;
        local.openFiles.delete(again);
        local.currentPath = null;
        await openFile(again);
        return;
      }
      const overwrite = globalThis.confirm
        ? globalThis.confirm(`Overwrite the disk version of ${local.currentPath} with your edits instead?\n\nOK: overwrite deliberately\nCancel: keep editing, save later`)
        : false;
      if (!overwrite) {
        setOutput(`save refused — ${local.currentPath} changed on disk; your edits are still in the editor, unsaved`);
        return;
      }
      const forced = await writeWithBase(content, null);
      setOutput(forced?.output || forced?.data || forced);
      if (!forced?.ok) return;
      const newHash = forced.data && typeof forced.data === 'object' ? forced.data.sha256 || null : null;
      local.currentText = content;
      local.savedText = content;
      local.dirty = false;
      if (local.openFiles.has(local.currentPath)) {
        local.openFiles.set(local.currentPath, { ...local.openFiles.get(local.currentPath), text: content, savedText: content, sha256: newHash });
      }
      syncEditorChrome();
      return;
    }
    setOutput(res?.output || res?.data || res);
    if (res?.ok) {
      const newHash = res.data && typeof res.data === 'object' ? res.data.sha256 || null : null;
      local.currentText = content;
      local.savedText = content;
      local.dirty = false;
      if (local.openFiles.has(local.currentPath)) {
        local.openFiles.set(local.currentPath, { ...local.openFiles.get(local.currentPath), text: content, savedText: content, sha256: newHash });
      }
      syncEditorChrome();
      onRefresh?.();
    }
  }

  async function createFile() {
    const input = globalThis.prompt ? globalThis.prompt('New file path inside the Vaughn IDE workspace', 'notes/new-file.md') : null;
    if (!input) return;
    const targetPath = local.activeRoot !== '.' && !isAbsolutePath(input) ? joinWorkspacePath(local.activeRoot, input) : input;
    const res = await callTool('write', { path: targetPath, content: '' });
    setOutput(res?.output || res?.data || res);
    if (res?.ok) {
      const parent = targetPath.includes('/') ? targetPath.split('/').slice(0, -1).join('/') : local.activeRoot;
      local.tree.delete(parent);
      await loadDir(parent).catch(() => {});
      renderTree();
      openFile(targetPath);
    }
  }

  async function mountDirectory(preselectedDir = null) {
    const fallback = state.config?.projectRoot || '';
    const dir = preselectedDir || (globalThis.prompt ? globalThis.prompt('Absolute directory to mount into the sandbox', fallback) : null);
    if (!dir) return;
    const res = await callTool('add_workspace_directory', { dir });
    setOutput(res?.output || res?.data || res);
    if (res?.ok) {
      const roots = await api('/api/sandbox/roots').catch(() => null);
      if (Array.isArray(roots)) state.sandboxRoots = roots;
      const added = res.data?.added || dir;
      local.activeRoot = added;
      local.expanded = new Set([added]);
      renderRoots();
      await loadDir(added).then(renderTree).catch(() => {});
    }
  }

  async function quickOpen() {
    const p = globalThis.prompt ? globalThis.prompt('Open file path', local.currentPath || 'README.md') : null;
    if (!p) return;
    openFile(local.activeRoot !== '.' && !isAbsolutePath(p) ? joinWorkspacePath(local.activeRoot, p) : p);
  }

  async function searchWorkspace() {
    const input = container.querySelector('#ide-search-input');
    const pattern = input?.value?.trim();
    if (!pattern) return;
    const res = await callTool('rg', { pattern, path: local.activeRoot, maxResults: 100 }, { askApproval: false });
    if (!res?.ok) {
      setOutput(res?.output || 'Search failed');
      return;
    }
    local.searchResults = Array.isArray(res.data) ? res.data : [];
    const out = container.querySelector('#ide-search-results');
    if (out) {
      out.innerHTML = local.searchResults.map((hit) => `
        <button class="ide-search-hit" data-path="${escapeHtml(hit.file)}" title="${escapeHtml(hit.text)}">
          <strong>${escapeHtml(hit.file)}:${hit.line}</strong> ${escapeHtml(hit.text)}
        </button>
      `).join('') || '<div class="ide-empty">No matches.</div>';
      out.querySelectorAll('.ide-search-hit').forEach((el) => el.addEventListener('click', () => openFile(el.dataset.path)));
    }
    setOutput(`${local.searchResults.length} search result(s) for ${pattern}`);
  }

  async function runCommand(background = false) {
    const input = container.querySelector('#ide-terminal-input');
    const command = input?.value?.trim();
    if (!command) return;
    const res = await callTool('exec', { command, background, timeoutMs: 60000, ...(local.activeRoot !== '.' ? { cwd: local.activeRoot } : {}) });
    const data = res?.data || res?.output || res;
    setOutput(pretty(data), 'ide-terminal-output');
    if (res?.ok && background && data?.shellId) {
      setTimeout(() => pollShell(data.shellId), 900);
    }
  }

  async function pollShell(shellId) {
    const res = await callTool('exec_output', { shellId, waitMs: 500 }, { askApproval: false });
    const data = res?.data || res;
    setOutput(pretty(data), 'ide-terminal-output');
    if (data?.running) setTimeout(() => pollShell(shellId), 1200);
  }

  async function runIdeTool() {
    const name = container.querySelector('#ide-tool-select')?.value;
    const rawArgs = container.querySelector('#ide-tool-args')?.value || '{}';
    if (!name) return;
    let args;
    try {
      args = JSON.parse(rawArgs);
    } catch (e) {
      setOutput(`Invalid tool JSON arguments: ${e.message}`);
      return;
    }
    setOutput(`Running ${name}…`);
    const res = await callTool(name, args);
    setOutput(res?.data !== undefined ? res.data : (res?.output || res));
  }

  function updateToolArgs() {
    const name = container.querySelector('#ide-tool-select')?.value;
    const tool = tools.find((t) => t.name === name);
    const area = container.querySelector('#ide-tool-args');
    if (tool && area) area.value = JSON.stringify(sampleArgsFor(tool), null, 2);
  }

  async function askAgent() {
    const agent = container.querySelector('#ide-agent-select')?.value || 'auto';
    const promptInput = container.querySelector('#ide-agent-prompt');
    const includeFile = container.querySelector('#ide-include-file')?.checked;
    let task = promptInput?.value?.trim() || '';
    if (!task) return;
    if (includeFile && local.currentPath) {
      task += `\n\nCurrent file: ${local.currentPath}\n\n${local.currentText.slice(0, 12000)}`;
    }
    setAgentOutput(`Asking ${agent}…`);
    try {
      const res = await api(`/api/agents/${encodeURIComponent(agent)}/ask`, {
        method: 'POST',
        body: JSON.stringify({ task, privacy: 'normal' }),
      });
      setAgentOutput(res.final || res.output || res);
    } catch (e) {
      setAgentOutput(`Agent error: ${e.message}`);
    }
  }

  async function launchMission() {
    const promptInput = container.querySelector('#ide-agent-prompt');
    const includeFile = container.querySelector('#ide-include-file')?.checked;
    let goal = promptInput?.value?.trim() || '';
    if (!goal) return;
    if (includeFile && local.currentPath) goal += `\n\nWork on ${local.currentPath}. Current content follows:\n${local.currentText.slice(0, 8000)}`;
    const res = await api('/api/missions', { method: 'POST', body: JSON.stringify({ goal, privacy: 'normal' }) });
    setAgentOutput(res);
    onRefresh?.();
  }

  async function forgeAgent() {
    const description = container.querySelector('#ide-forge-description')?.value?.trim();
    if (!description) return;
    setAgentOutput('Forging agent…');
    try {
      const res = await api('/api/forge', { method: 'POST', body: JSON.stringify({ description }) });
      setAgentOutput(res);
      onRefresh?.();
    } catch (e) {
      setAgentOutput(`Forge error: ${e.message}`);
    }
  }

  async function forgeRoster(commit = false) {
    const business = container.querySelector('#ide-roster-business')?.value?.trim() || 'Vaughn personal studio';
    const goal = container.querySelector('#ide-roster-goal')?.value?.trim() || 'Build useful local-first creations';
    const count = Number(container.querySelector('#ide-roster-count')?.value || 4);
    const res = await api('/api/forge/roster', { method: 'POST', body: JSON.stringify({ business, goal, count, model: 'Personal IDE creation team', commit }) });
    setAgentOutput(res);
    if (commit) onRefresh?.();
  }

  async function saveMcpServer() {
    const name = container.querySelector('#ide-mcp-name')?.value?.trim();
    const transport = container.querySelector('#ide-mcp-transport')?.value || 'http';
    const url = container.querySelector('#ide-mcp-url')?.value?.trim();
    const command = container.querySelector('#ide-mcp-command')?.value?.trim();
    const argsText = container.querySelector('#ide-mcp-args')?.value || '';
    if (!name) return;
    const body = {
      name,
      transport,
      url: url || undefined,
      command: command || undefined,
      args: argsText.trim() ? argsText.trim().split(/\s+/) : [],
      enabled: true,
    };
    const res = await api('/api/mcp/servers', { method: 'POST', body: JSON.stringify(body) });
    setOutput(res);
    onRefresh?.();
  }

  async function testMcpServer(name = null) {
    const serverName = name || container.querySelector('#ide-mcp-name')?.value?.trim();
    if (!serverName) return;
    const res = await callTool('test_mcp_server', { name: serverName }, { askApproval: false });
    setOutput(res?.data || res?.output || res);
  }

  async function createMcpGrant() {
    const name = container.querySelector('#ide-grant-name')?.value?.trim() || 'vaughn-ide-client';
    const agentsText = container.querySelector('#ide-grant-agents')?.value?.trim() || '*';
    const res = await api('/api/mcp/grants', {
      method: 'POST',
      body: JSON.stringify({
        name,
        agentIds: agentsText === '*' ? ['*'] : agentsText.split(',').map((x) => x.trim()).filter(Boolean),
        maxConcurrent: 4,
      }),
    });
    setOutput({
      warning: 'This is the only time the grant bearer token is shown. Store it in the sealed vault or your client configuration, not in a repository.',
      grant: res,
    });
    onRefresh?.();
  }

  function updateSidecarPreview() {
    const displayName = container.querySelector('#ide-sidecar-name')?.value || 'vaughn-daily-review';
    const agentId = container.querySelector('#ide-sidecar-agent')?.value || 'lumen';
    const cron = container.querySelector('#ide-sidecar-cron')?.value || '0 9 * * *';
    const tz = container.querySelector('#ide-sidecar-tz')?.value || 'America/Los_Angeles';
    const prompt = container.querySelector('#ide-sidecar-prompt')?.value || 'Review the current workspace and report the safest next action.';
    const grants = (container.querySelector('#ide-sidecar-grants')?.value || 'read_file(README.md)').split('\n').map((x) => x.trim()).filter(Boolean);
    try {
      local.sidecarPreview = JSON.stringify(buildRoutineSidecar({ displayName, agentId, cron, tz, prompt, grants }), null, 2);
    } catch (e) {
      local.sidecarPreview = e.message;
    }
    const pre = container.querySelector('#ide-sidecar-preview');
    if (pre) pre.textContent = local.sidecarPreview;
  }

  async function importSidecar() {
    updateSidecarPreview();
    let sidecar;
    try {
      const parsed = JSON.parse(local.sidecarPreview);
      sidecar = { ...parsed };
      delete sidecar.agentId;
    } catch (e) {
      setOutput(`Invalid sidecar JSON: ${e.message}`);
      return;
    }
    const res = await api('/api/routines/import-sidecar', {
      method: 'POST',
      body: JSON.stringify({ sidecar, agentId: container.querySelector('#ide-sidecar-agent')?.value || 'lumen' }),
    });
    setOutput({ note: 'Import succeeded. The server forced enabled:false by design.', result: res });
    onRefresh?.();
  }

  async function writeSidecarFile() {
    updateSidecarPreview();
    const name = (container.querySelector('#ide-sidecar-name')?.value || 'vaughn-daily-review').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'routine';
    const res = await callTool('write', { path: `sidecars/${name}.json`, content: local.sidecarPreview + '\n' });
    setOutput(res?.output || res?.data || res);
  }

  function panelHtml() {
    if (local.activePanel === 'tools') {
      return `
        <h4>Tool console</h4>
        <div class="ide-note">Every registered Scott OS tool is available here. Approval-class tools still require a signed writ before execution.</div>
        <div class="ide-field"><label>Tool (${tools.length})</label><select id="ide-tool-select">${tools.map((t) => `<option value="${escapeHtml(t.name)}">${escapeHtml(t.name)} · ${escapeHtml(t.category || 'general')}${t.risk === 'approval' ? ' · approval' : ''}</option>`).join('')}</select></div>
        <div class="ide-field"><label>JSON arguments</label><textarea id="ide-tool-args" rows="7">{}</textarea></div>
        <button id="ide-tool-run" class="btn-primary">Run tool</button>
        <h4>Catalog</h4>
        <div class="ide-list ide-tool-catalog">${tools.map((t) => `<div class="ide-list-item"><strong>${escapeHtml(t.name)}</strong><span>${escapeHtml(t.category || 'general')} · ${escapeHtml(t.risk || 'safe')} · ${escapeHtml(t.description || '')}</span></div>`).join('') || '<div class="ide-empty">Tool catalog is not loaded.</div>'}</div>
      `;
    }
    if (local.activePanel === 'mcp') {
      return `
        <h4>MCP control</h4>
        <div class="ide-field"><label>Name</label><input id="ide-mcp-name" value="uas-local"></div>
        <div class="ide-field"><label>Transport</label><select id="ide-mcp-transport"><option value="http">http</option><option value="sse">sse</option><option value="stdio">stdio</option></select></div>
        <div class="ide-field"><label>URL</label><input id="ide-mcp-url" placeholder="http://127.0.0.1:8790/mcp"></div>
        <div class="ide-field"><label>stdio command</label><input id="ide-mcp-command" placeholder="node"></div>
        <div class="ide-field"><label>stdio args</label><input id="ide-mcp-args" placeholder="server.js --flag"></div>
        <div class="ide-button-row">
          <button id="ide-mcp-save" class="btn-primary">Save server</button>
          <button id="ide-mcp-test" class="btn-secondary">Test</button>
        </div>
        <div class="ide-list">
          ${mcpServers.map((s) => `<div class="ide-list-item"><strong>${escapeHtml(s.name)}</strong><span>${escapeHtml(s.transport)} · ${escapeHtml(s.url || s.command || '')}</span><button class="btn-secondary ide-inline-test" data-name="${escapeHtml(s.name)}">Test</button></div>`).join('') || '<div class="ide-empty">No external MCP servers saved.</div>'}
        </div>
        <h4>Scoped grants</h4>
        <div class="ide-field"><label>Grant name</label><input id="ide-grant-name" value="vaughn-ide-client"></div>
        <div class="ide-field"><label>Agent ids</label><input id="ide-grant-agents" value="*"></div>
        <button id="ide-grant-create" class="btn-primary">Create grant</button>
        <div class="ide-list">${mcpGrants.map((g) => `<div class="ide-list-item"><strong>${escapeHtml(g.name)}</strong><span>${escapeHtml(g.id)} · ${g.revoked ? 'revoked' : 'active'}</span></div>`).join('') || '<div class="ide-empty">No grants yet.</div>'}</div>
      `;
    }
    if (local.activePanel === 'consent') {
      const rows = local.consentGrants || [];
      return `
        <h4>Approval tiers</h4>
        <div class="ide-note">Grant bounded consent once instead of approving every small write or test command. Payments, destructive/production actions, credential paths, IoT actuation, unsafe shell composition, and repeat loops still require exact approval or stop.</div>
        <div class="ide-field"><label>Uses</label><input id="ide-consent-max" type="number" min="1" max="500" value="20"></div>
        <div class="ide-field"><label>Minutes</label><input id="ide-consent-ttl" type="number" min="1" max="480" value="60"></div>
        <div class="ide-field"><label>Reason</label><input id="ide-consent-reason" value="workspace creation and verification"></div>
        <h4>Workspace writes</h4>
        <div class="ide-field"><label>Path prefixes, comma-separated; blank means sandbox-wide writes</label><input id="ide-consent-paths" placeholder="src, docs, test"></div>
        <button id="ide-consent-write" class="btn-primary">Grant bounded write consent</button>
        <h4>Verification commands</h4>
        <div class="ide-field"><label>Conservative command prefixes, one per line</label><textarea id="ide-consent-commands" rows="4">node --test
npm test
npm run verify:ide
npm run verify:skydive
npm run selftest
npm run rubric</textarea></div>
        <button id="ide-consent-exec" class="btn-primary">Grant bounded command consent</button>
        <h4>Exact tool</h4>
        <div class="ide-note">Exact-tool consent is broad for that tool. Prefer the path- or command-constrained grants above unless the tool truly needs unconstrained repeated use.</div>
        <div class="ide-field"><label>Tool name</label><input id="ide-consent-tool" placeholder="write"></div>
        <button id="ide-consent-tool-grant" class="btn-secondary">Grant exact tool consent</button>
        <h4>Active and recent grants</h4>
        <div class="ide-proof-note">${escapeHtml(local.consentStatus || 'Loading consent grants…')}</div>
        <div class="ide-list">
          ${rows.map((g) => `<div class="ide-list-item"><strong>${escapeHtml(g.scope)}${g.tool ? `:${escapeHtml(g.tool)}` : ''}</strong><span>${g.uses}/${g.maxUses} used · ${escapeHtml(g.status)} · expires ${escapeHtml(g.expiresAt)}</span><span>${escapeHtml(pretty(g.constraints))}</span><span>signature ${escapeHtml(g.signaturePrefix)} · ${g.signatureValid ? 'valid' : 'INVALID'}</span>${g.status === 'active' ? `<button class="btn-secondary ide-consent-revoke" data-id="${escapeHtml(g.id)}">Revoke</button>` : ''}</div>`).join('') || '<div class="ide-empty">No consent grants yet.</div>'}
        </div>
      `;
    }
    if (local.activePanel === 'create') {
      return `
        <h4>Agent creation</h4>
        <div class="ide-field"><label>Forge one agent from intent</label><textarea id="ide-forge-description" rows="3" placeholder="Example: a careful code reviewer who inspects patches and reports exact evidence"></textarea></div>
        <button id="ide-forge-agent" class="btn-primary">Forge agent</button>
        <h4>Roster creation</h4>
        <div class="ide-field"><label>Business / world</label><input id="ide-roster-business" value="Vaughn personal studio"></div>
        <div class="ide-field"><label>Goal</label><textarea id="ide-roster-goal" rows="2">Build useful local-first creations with proof.</textarea></div>
        <div class="ide-field"><label>Count</label><input id="ide-roster-count" type="number" min="2" max="8" value="4"></div>
        <div class="ide-button-row"><button id="ide-roster-preview" class="btn-secondary">Preview roster</button><button id="ide-roster-commit" class="btn-primary">Forge roster</button></div>
        <h4>Current agents</h4>
        <div class="ide-list">${agents.map((a) => `<div class="ide-list-item"><strong>${escapeHtml(a.name)}</strong><span>${escapeHtml(a.id)} · ${escapeHtml(a.role || '')}</span></div>`).join('') || '<div class="ide-empty">No agents loaded.</div>'}</div>
      `;
    }
    if (local.activePanel === 'sidecar') {
      return `
        <h4>Automation sidecar</h4>
        <div class="ide-note">sidecar.json import is real. The server forces <code>enabled:false</code> so Vaughn must enable a routine after review.</div>
        <div class="ide-field"><label>Name</label><input id="ide-sidecar-name" value="vaughn-daily-review"></div>
        <div class="ide-field"><label>Agent</label><select id="ide-sidecar-agent">${agents.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join('')}</select></div>
        <div class="ide-field"><label>Cron</label><input id="ide-sidecar-cron" value="0 9 * * *"></div>
        <div class="ide-field"><label>Timezone</label><input id="ide-sidecar-tz" value="America/Los_Angeles"></div>
        <div class="ide-field"><label>Prompt</label><textarea id="ide-sidecar-prompt" rows="3">Review the current workspace and report the safest next action.</textarea></div>
        <div class="ide-field"><label>Access grants, one per line</label><textarea id="ide-sidecar-grants" rows="3">read_file(README.md)</textarea></div>
        <div class="ide-button-row"><button id="ide-sidecar-render" class="btn-secondary">Render</button><button id="ide-sidecar-write" class="btn-secondary">Write file</button><button id="ide-sidecar-import" class="btn-primary">Import disabled</button></div>
        <pre id="ide-sidecar-preview" class="ide-preview">${escapeHtml(local.sidecarPreview)}</pre>
        <h4>Imported routines</h4>
        <div class="ide-list">${routines.map((r) => `<div class="ide-list-item"><strong>${escapeHtml(r.name || r.id)}</strong><span>${escapeHtml(r.cron || '')} · ${r.enabled ? 'enabled' : 'disabled'}</span></div>`).join('') || '<div class="ide-empty">No routines yet.</div>'}</div>
      `;
    }
    return `
      <h4>Agent sidecar</h4>
      <div class="ide-field"><label>Agent</label><select id="ide-agent-select"><option value="auto">auto (measured)</option>${agents.map((a) => `<option value="${escapeHtml(a.id)}">${escapeHtml(a.name)}</option>`).join('')}</select></div>
      <div class="ide-field"><label>Task</label><textarea id="ide-agent-prompt" rows="5" placeholder="Ask for a review, implementation plan, explanation, refactor, or creation."></textarea></div>
      <label class="ide-check"><input id="ide-include-file" type="checkbox" checked> Include current file</label>
      <div class="ide-button-row"><button id="ide-agent-ask" class="btn-primary">Ask agent</button><button id="ide-agent-mission" class="btn-secondary">Launch mission</button></div>
      <h4>Agent output</h4>
      <pre id="ide-agent-output" class="ide-output">${escapeHtml(local.agentOutput || 'No agent run yet.')}</pre>
    `;
  }

  // a refresh draws this screen again (every save asks for one): note where the cursor was,
  // so typing goes on where it stopped
  const oldEditor = container.querySelector('#ide-editor-input');
  const caret = oldEditor && local.currentPath && !oldEditor.disabled ? {
    focused: globalThis.document?.activeElement === oldEditor,
    start: oldEditor.selectionStart, end: oldEditor.selectionEnd, direction: oldEditor.selectionDirection,
    top: oldEditor.scrollTop, left: oldEditor.scrollLeft,
  } : null;

  container.innerHTML = `
    <div class="ide-shell">
      <div class="ide-topbar">
        <div class="ide-brand">
          <div class="ide-mark">${IDE_BRAND.mark}</div>
          <div>
            <div class="ide-title">${IDE_BRAND.name}</div>
            <div class="ide-subtitle">${IDE_BRAND.owner} · ${IDE_BRAND.company}</div>
          </div>
        </div>
        <div class="ide-workspace" title="${escapeHtml(workspace)}">${escapeHtml(workspace)}</div>
        <div class="ide-actions">
          <button id="ide-quick-open" class="btn-secondary">Quick open</button>
          <button id="ide-new-file" class="btn-secondary">New file</button>
          <button id="ide-save-file" class="btn-primary">Save</button>
          <button id="ide-mount-dir" class="btn-secondary">Mount folder</button>
          <button id="ide-mount-repo" class="btn-secondary">Mount repo</button>
        </div>
      </div>

      <div class="ide-main">
        <aside class="ide-files-pane">
          <div class="ide-pane-title">Workspace</div>
          <div class="ide-search-row">
            <input id="ide-search-input" placeholder="Search text">
            <button id="ide-search-btn" class="btn-secondary">Search</button>
          </div>
          <div id="ide-root-list" class="ide-root-list"></div>
          <div id="ide-search-results" class="ide-search-results"></div>
          <div id="ide-file-tree" class="ide-file-tree"><div class="ide-empty">Loading workspace…</div></div>
        </aside>

        <section class="ide-editor-pane">
          <div id="ide-tabs" class="ide-tabs"></div>
          <div class="ide-editor-header">
            <div id="ide-current-path">No file open</div>
            <div class="ide-proof-note">Writes and shell commands use signed approval writs</div>
          </div>
          <div class="ide-editor-body">
            <pre id="ide-line-numbers" class="ide-line-numbers">1</pre>
            <div class="ide-code-wrap">
              <pre id="ide-highlight" class="ide-highlight"></pre>
              <textarea id="ide-editor-input" class="ide-editor-input" spellcheck="false" ${local.currentPath ? '' : 'disabled'} placeholder="Open a workspace file to edit.">${escapeHtml(local.currentText)}</textarea>
            </div>
          </div>
          <div class="ide-statusbar"><span id="ide-editor-status">no file · text</span><span>${IDE_BRAND.tagline}</span></div>
          <div class="ide-terminal">
            <div class="ide-pane-title">Terminal</div>
            <div class="ide-terminal-row">
              <input id="ide-terminal-input" placeholder="Command inside the sandbox, for example: node --version">
              <button id="ide-terminal-run" class="btn-primary">Run</button>
              <button id="ide-terminal-bg" class="btn-secondary">Background</button>
            </div>
            <pre id="ide-terminal-output" class="ide-output">Terminal output appears here.</pre>
          </div>
        </section>

        <aside class="ide-sidecar-pane">
          <div class="ide-panel-tabs">
            <button class="ide-panel-tab active" data-panel="agent">Agent</button>
            <button class="ide-panel-tab" data-panel="create">Create</button>
            <button class="ide-panel-tab" data-panel="tools">Tools</button>
            <button class="ide-panel-tab" data-panel="mcp">MCP</button>
            <button class="ide-panel-tab" data-panel="consent">Consent</button>
            <button class="ide-panel-tab" data-panel="sidecar">Sidecar</button>
          </div>
          <div id="ide-panel-body" class="ide-panel-body">${panelHtml()}</div>
        </aside>
      </div>

      <div class="ide-bottom">
        <div class="ide-pane-title">IDE evidence and tool output</div>
        <pre id="ide-output" class="ide-output">${escapeHtml(local.output)}</pre>
      </div>
    </div>
  `;

  function attachStaticHandlers() {
    container.querySelector('#ide-quick-open')?.addEventListener('click', quickOpen);
    container.querySelector('#ide-new-file')?.addEventListener('click', createFile);
    container.querySelector('#ide-save-file')?.addEventListener('click', saveFile);
    container.querySelector('#ide-mount-dir')?.addEventListener('click', () => mountDirectory());
    container.querySelector('#ide-mount-repo')?.addEventListener('click', () => mountDirectory(state.config?.projectRoot || null));
    container.querySelector('#ide-search-btn')?.addEventListener('click', searchWorkspace);
    container.querySelector('#ide-search-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') searchWorkspace(); });
    container.querySelector('#ide-terminal-run')?.addEventListener('click', () => runCommand(false));
    container.querySelector('#ide-terminal-bg')?.addEventListener('click', () => runCommand(true));
    container.querySelector('#ide-terminal-input')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') runCommand(false); });

    const ta = container.querySelector('#ide-editor-input');
    ta?.addEventListener('input', syncEditorChrome);
    ta?.addEventListener('scroll', () => alignEditorLayers());
    ta?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveFile();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        ta.value = `${ta.value.slice(0, start)}  ${ta.value.slice(end)}`;
        ta.selectionStart = ta.selectionEnd = start + 2;
        syncEditorChrome();
      }
    });

    container.querySelectorAll('.ide-panel-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        local.activePanel = tab.dataset.panel;
        container.querySelectorAll('.ide-panel-tab').forEach((t) => t.classList.toggle('active', t === tab));
        renderPanelBody();
        if (local.activePanel === 'consent') refreshConsentGrants();
      });
    });
  }

  function attachPanelHandlers() {
    container.querySelector('#ide-agent-ask')?.addEventListener('click', askAgent);
    container.querySelector('#ide-agent-mission')?.addEventListener('click', launchMission);
    container.querySelector('#ide-forge-agent')?.addEventListener('click', forgeAgent);
    container.querySelector('#ide-roster-preview')?.addEventListener('click', () => forgeRoster(false));
    container.querySelector('#ide-roster-commit')?.addEventListener('click', () => forgeRoster(true));
    container.querySelector('#ide-mcp-save')?.addEventListener('click', saveMcpServer);
    container.querySelector('#ide-mcp-test')?.addEventListener('click', () => testMcpServer());
    container.querySelectorAll('.ide-inline-test').forEach((btn) => btn.addEventListener('click', () => testMcpServer(btn.dataset.name)));
    container.querySelector('#ide-grant-create')?.addEventListener('click', createMcpGrant);
    container.querySelector('#ide-tool-run')?.addEventListener('click', runIdeTool);
    container.querySelector('#ide-tool-select')?.addEventListener('change', updateToolArgs);
    container.querySelector('#ide-sidecar-render')?.addEventListener('click', updateSidecarPreview);
    container.querySelector('#ide-sidecar-write')?.addEventListener('click', writeSidecarFile);
    container.querySelector('#ide-sidecar-import')?.addEventListener('click', importSidecar);
    container.querySelector('#ide-consent-write')?.addEventListener('click', () => createConsentGrant('workspace-write'));
    container.querySelector('#ide-consent-exec')?.addEventListener('click', () => createConsentGrant('exec'));
    container.querySelector('#ide-consent-tool-grant')?.addEventListener('click', () => createConsentGrant('tool'));
    container.querySelectorAll('.ide-consent-revoke').forEach((btn) => btn.addEventListener('click', () => revokeConsentGrant(btn.dataset.id)));
    for (const id of ['#ide-sidecar-name', '#ide-sidecar-agent', '#ide-sidecar-cron', '#ide-sidecar-tz', '#ide-sidecar-prompt', '#ide-sidecar-grants']) {
      container.querySelector(id)?.addEventListener('input', updateSidecarPreview);
    }
  }

  attachStaticHandlers();
  attachPanelHandlers();
  if (caret) {
    const ta = container.querySelector('#ide-editor-input');
    if (caret.focused) ta?.focus?.({ preventScroll: true });
    ta?.setSelectionRange?.(caret.start, caret.end, caret.direction);
    if (ta) { ta.scrollTop = caret.top; ta.scrollLeft = caret.left; }
  }
  syncEditorChrome();
  renderRoots();

  loadDir(local.activeRoot).then(() => {
    renderTree();
  }).catch((e) => {
    const root = container.querySelector('#ide-file-tree');
    if (root) root.innerHTML = `<div class="ide-empty">${escapeHtml(e.message)}</div>`;
  });

  if (local.activePanel === 'sidecar') updateSidecarPreview();
  refreshConsentGrants();
}
