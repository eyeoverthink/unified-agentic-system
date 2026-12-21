// SEP-1865 MCP App Host (iframe sandbox="allow-scripts", targetOrigin='*', event.source validation,
// inline / aux_pane / global view modes, ui/open-link URI safety blocking javascript:/data:, --color-* theme injection).

const BLOCKED_LINK_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:']);

export function isSafeOpenLinkUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    return !BLOCKED_LINK_SCHEMES.has(u.protocol.toLowerCase()) && ['http:', 'https:', 'mailto:'].includes(u.protocol.toLowerCase());
  } catch {
    return false;
  }
}

export function getHostStyleVariables(doc = globalThis.document) {
  const vars = {
    '--color-bg': '#0b0f17',
    '--color-surface': '#131a26',
    '--color-border': '#273349',
    '--color-text': '#e2e8f0',
    '--color-muted': '#94a3b8',
    '--color-accent': '#38bdf8',
    '--color-accent-2': '#a78bfa',
  };
  if (doc?.documentElement && typeof globalThis.getComputedStyle === 'function') {
    const cs = globalThis.getComputedStyle(doc.documentElement);
    for (const k of Object.keys(vars)) {
      const v = cs.getPropertyValue(k).trim();
      if (v) vars[k] = v;
    }
  }
  return vars;
}

export function createMcpAppMessageHandler({ iframe, api, onUiMessage, onContextUpdate, onOpenLink, onResize }) {
  return async (event) => {
    if (!iframe || event.source !== iframe.contentWindow) return;
    const msg = event.data;
    if (!msg || msg.jsonrpc !== '2.0') return;
    const reply = (result, error = null) => {
      if (msg.id === undefined) return;
      const payload = error
        ? { jsonrpc: '2.0', id: msg.id, error }
        : { jsonrpc: '2.0', id: msg.id, result };
      iframe.contentWindow?.postMessage(payload, '*');
    };

    try {
      if (msg.method === 'ui/initialize') {
        return reply({
          protocolVersion: '2025-06-18',
          hostCapabilities: { tools: true, openLink: true, message: true, modelContext: true, updateModelContext: true },
          hostContext: {
            theme: globalThis.document?.body?.dataset?.theme || 'dark',
            styles: { variables: getHostStyleVariables() },
          },
        });
      }
      if (msg.method === 'ui/notifications/initialized') {
        return;
      }
      if (msg.method === 'ui/notifications/size-changed') {
        const h = Math.max(240, Math.min(1200, Number(msg.params?.height) || 420));
        if (iframe.style) iframe.style.height = `${h}px`;
        onResize?.(h);
        return;
      }
      if (msg.method === 'tools/call') {
        const res = await api('/api/mcp/apps/call', {
          method: 'POST',
          body: JSON.stringify({
            name: msg.params?.name,
            args: msg.params?.arguments || {},
            caller: 'app',
          }),
        });
        return reply(res);
      }
      if (msg.method === 'ui/message') {
        onUiMessage?.(msg.params);
        return reply({ ok: true });
      }
      if (msg.method === 'ui/update-model-context') {
        onContextUpdate?.(msg.params);
        return reply({ ok: true });
      }
      if (msg.method === 'ui/open-link') {
        const url = msg.params?.url || '';
        if (!isSafeOpenLinkUrl(url)) {
          return reply(null, { code: -32602, message: `Blocked unsafe URL scheme: ${url}` });
        }
        onOpenLink?.(url);
        return reply({ opened: true, url });
      }
      return reply(null, { code: -32601, message: `Unsupported method: ${msg.method}` });
    } catch (err) {
      return reply(null, { code: -32603, message: String(err?.message || err) });
    }
  };
}

export function renderMcpAppHost(container, { state, api, onUiMessage }) {
  const apps = state.mcpApps?.resources || [];
  const selectedUri = state.selectedMcpApp || apps[0]?.uri || '';
  const viewMode = state.mcpAppViewMode || 'inline';

  container.innerHTML = `
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <h3>SEP-1865 MCP Apps Host</h3>
        <div style="display:flex;gap:6px;align-items:center">
          <select id="mcp-app-select">
            ${apps.map((r) => `<option value="${r.uri}" ${r.uri === selectedUri ? 'selected' : ''}>${r.name} (${r.uri})</option>`).join('')}
          </select>
          <select id="mcp-app-viewmode">
            ${['inline', 'aux_pane', 'global'].map((m) => `<option value="${m}" ${m === viewMode ? 'selected' : ''}>${m}</option>`).join('')}
          </select>
          <button id="mcp-app-load" class="btn-primary">Mount App</button>
        </div>
      </div>
      <div id="mcp-app-stage" style="margin-top:10px" data-view-mode="${viewMode}">
        <iframe id="mcp-app-iframe" class="mcp-frame" sandbox="allow-scripts" title="MCP App Sandbox"></iframe>
      </div>
    </div>
  `;

  const iframe = container.querySelector('#mcp-app-iframe');
  const mount = async (uri) => {
    if (!uri) return;
    const res = await api(`/api/mcp/apps/resource?uri=${encodeURIComponent(uri)}`);
    const html = res?.contents?.[0]?.text || '<html><body>Empty MCP App</body></html>';
    iframe.srcdoc = html;
  };

  if (globalThis.__uasMcpMsgHandler) {
    globalThis.removeEventListener('message', globalThis.__uasMcpMsgHandler);
  }
  globalThis.__uasMcpMsgHandler = createMcpAppMessageHandler({
    iframe,
    api,
    onUiMessage,
    onOpenLink: (url) => globalThis.open?.(url, '_blank', 'noopener,noreferrer'),
  });
  globalThis.addEventListener('message', globalThis.__uasMcpMsgHandler);

  container.querySelector('#mcp-app-load')?.addEventListener('click', () => {
    state.selectedMcpApp = container.querySelector('#mcp-app-select').value;
    state.mcpAppViewMode = container.querySelector('#mcp-app-viewmode').value;
    mount(state.selectedMcpApp);
  });

  if (selectedUri) mount(selectedUri).catch(() => {});
}
