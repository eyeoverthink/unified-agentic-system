// SEP-1865 (@modelcontextprotocol/ext-apps) wire-compatible inline App bridge.
// Uses targetOrigin = '*' because isolated MCP App iframes run with sandbox="allow-scripts" (opaque "null" origin).
// Rejects javascript:, data:, vbscript:, file: URLs in ui/open-link (only http: / https: permitted).

export function validateOpenLinkUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, reason: 'Invalid URL' };
  }
  const proto = u.protocol.toLowerCase();
  if (proto !== 'http:' && proto !== 'https:') {
    return { ok: false, reason: `Blocked unsafe link scheme "${proto}"; only http/https allowed` };
  }
  return { ok: true, url: u.href };
}

export const SDK_BRIDGE_SOURCE = `(function (global) {
  'use strict';
  var PROTOCOL_VERSION = '2026-01-26';
  var MAX_IN_FLIGHT = 24;

  function validateOpenLinkUrl(rawUrl) {
    try {
      var u = new URL(String(rawUrl || '').trim());
      var p = u.protocol.toLowerCase();
      if (p !== 'http:' && p !== 'https:') {
        return { ok: false, reason: 'Blocked unsafe URL scheme: ' + p };
      }
      return { ok: true, url: u.href };
    } catch (e) {
      return { ok: false, reason: 'Invalid URL' };
    }
  }

  function applyDocumentTheme(theme) {
    if (typeof document === 'undefined' || !document.documentElement) return;
    var t = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = t;
    document.documentElement.style.colorScheme = t;
  }

  function applyHostStyleVariables(variables) {
    if (typeof document === 'undefined' || !document.documentElement || !variables) return;
    var style = document.documentElement.style;
    var keys = Object.keys(variables);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k && k.indexOf('--') === 0 && variables[k] != null) {
        style.setProperty(k, String(variables[k]));
      }
    }
  }

  function App(appInfo, appCapabilities) {
    this.appInfo = appInfo || { name: 'mcp-app', version: '1.0.0' };
    this.appCapabilities = appCapabilities || {};
    this._nextId = 1;
    this._pending = new Map();
    this._inFlightTools = 0;
    this._hostCapabilities = {};
    this._hostContext = { theme: 'dark', displayMode: 'inline', platform: 'web', styles: { variables: {} } };
    this._connected = false;
    this.ontoolinput = null;
    this.ontoolresult = null;
    this.ontoolcancelled = null;
    this.onhostcontextchanged = null;
    this.onteardown = null;
    this._onMessage = this._handleMessage.bind(this);
  }

  App.prototype._post = function (payload) {
    if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
      window.parent.postMessage(payload, '*');
    }
  };

  App.prototype._handleMessage = function (event) {
    var msg = event && event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      var pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message || 'MCP App RPC error'));
      else pending.resolve(msg.result);
      return;
    }
    if (msg.method === 'ping' && msg.id !== undefined) {
      this._post({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'ui/notifications/tool-input' && this.ontoolinput) {
      this.ontoolinput(msg.params || {});
    } else if (msg.method === 'ui/notifications/tool-result' && this.ontoolresult) {
      this.ontoolresult(msg.params || {});
    } else if (msg.method === 'ui/notifications/tool-cancelled' && this.ontoolcancelled) {
      this.ontoolcancelled(msg.params || {});
    } else if (msg.method === 'ui/notifications/host-context-changed') {
      var patch = msg.params || {};
      this._hostContext = Object.assign({}, this._hostContext, patch);
      if (this.onhostcontextchanged) this.onhostcontextchanged(this._hostContext);
    } else if (msg.method === 'ui/resource-teardown') {
      if (this.onteardown) this.onteardown(msg.params || {});
      if (msg.id !== undefined) this._post({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  };

  App.prototype.request = function (req, _schema) {
    var self = this;
    var id = self._nextId++;
    return new Promise(function (resolve, reject) {
      self._pending.set(id, { resolve: resolve, reject: reject });
      self._post({ jsonrpc: '2.0', id: id, method: req.method, params: req.params || {} });
    });
  };

  App.prototype.notify = function (method, params) {
    this._post({ jsonrpc: '2.0', method: method, params: params || {} });
  };

  App.prototype.connect = async function () {
    if (typeof window !== 'undefined') {
      window.addEventListener('message', this._onMessage);
    }
    var init = await this.request({
      method: 'ui/initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        appInfo: this.appInfo,
        appCapabilities: this.appCapabilities,
      },
    });
    if (init && init.hostCapabilities) this._hostCapabilities = init.hostCapabilities;
    if (init && init.hostContext) this._hostContext = init.hostContext;
    this._connected = true;
    this.notify('ui/notifications/initialized', {});
    this.reportSize();
    if (typeof ResizeObserver !== 'undefined' && typeof document !== 'undefined' && document.body) {
      var self = this;
      var ro = new ResizeObserver(function () { self.reportSize(); });
      ro.observe(document.body);
    }
    return init;
  };

  App.prototype.reportSize = function () {
    if (typeof document === 'undefined' || !document.documentElement) return;
    var height = Math.max(150, document.documentElement.scrollHeight || 150);
    var width = document.documentElement.scrollWidth || 0;
    this.notify('ui/notifications/size-changed', { width: width, height: height });
  };

  App.prototype.getHostCapabilities = function () {
    return this._hostCapabilities;
  };

  App.prototype.getHostContext = function () {
    return this._hostContext;
  };

  App.prototype.callServerTool = async function (params) {
    if (this._inFlightTools >= MAX_IN_FLIGHT) {
      throw new Error('Maximum 24 concurrent app tool calls exceeded');
    }
    this._inFlightTools++;
    try {
      return await this.request({
        method: 'tools/call',
        params: { name: params.name, arguments: params.arguments || {} },
      });
    } finally {
      this._inFlightTools--;
    }
  };

  App.prototype.sendMessage = function (params) {
    return this.request({ method: 'ui/message', params: params || {} });
  };

  App.prototype.updateModelContext = function (params) {
    return this.request({ method: 'ui/update-model-context', params: params || {} });
  };

  App.prototype.openLink = function (params) {
    var url = typeof params === 'string' ? params : (params && params.url);
    var check = validateOpenLinkUrl(url);
    if (!check.ok) return Promise.reject(new Error(check.reason));
    return this.request({ method: 'ui/open-link', params: { url: check.url } });
  };

  global.McpExtApps = {
    App: App,
    applyDocumentTheme: applyDocumentTheme,
    applyHostStyleVariables: applyHostStyleVariables,
    validateOpenLinkUrl: validateOpenLinkUrl,
  };
})(typeof window !== 'undefined' ? window : globalThis);`;

export function createSdkBridgeInlineScript() {
  return `<script>${SDK_BRIDGE_SOURCE}</script>`;
}
