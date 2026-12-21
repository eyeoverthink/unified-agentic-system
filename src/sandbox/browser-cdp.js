// Browser CDP, Semantic Accessibility Snapshots, Secret Injection, Human Steps,
// and browser_preview Proxy Injector (Devin browser-preview + OpenBot browser-cdp parity).
import http from 'node:http';
import { newId, nowIso, sha256 } from '../core/util.js';
import { BrowserIdentity } from './browser-identity.js';
import { paymentFloor, fetchRisk } from '../guard/safety-floors.js';

const MAX_SNAPSHOT_BYTES = 64 * 1024;
const DOM_QUIET_MS = 150;
const REQUEST_QUIET_MS = 100;

const CAPTCHA_RE = /(?:g-recaptcha|h-captcha|cf-turnstile|captcha|are you (?:a )?human|verify you are human)/i;
const TWO_FACTOR_RE = /(?:two-factor|2fa|one-time (?:code|passcode)|verification code|authenticator app|mfa)/i;
const SIGN_IN_RE = /(?:type=["']password["']|sign\s+in|log\s+in)/i;

// 1x1 transparent PNG bytes for deterministic offline screenshots
const MINIMAL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function stripTags(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

function parseAttrs(attrStr) {
  const attrs = {};
  for (const m of String(attrStr || '').matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

/**
 * Parse HTML into a semantic accessibility tree with ref IDs (e1, e2, ...) bounded to 64 KiB.
 */
export function buildAccessibilitySnapshot(html, { url = '', prevRefs = null, maxBytes = MAX_SNAPSHOT_BYTES } = {}) {
  const src = String(html || '');
  const titleMatch = src.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]) : '';
  const refs = [];
  let idx = 1;

  const elementRe = /<(a|button|input|textarea|select|h[1-6]|label|form)\b([^>]*)>(?:([\s\S]*?)<\/\1>)?/gi;
  let m;
  while ((m = elementRe.exec(src)) !== null) {
    const tag = m[1].toLowerCase();
    const attrs = parseAttrs(m[2]);
    const innerText = m[3] ? stripTags(m[3]) : '';
    let role = tag;
    if (tag === 'a') role = 'link';
    else if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') role = 'heading';
    else if (tag === 'input') {
      const t = (attrs.type || 'text').toLowerCase();
      role = t === 'submit' || t === 'button' ? 'button' : t === 'checkbox' ? 'checkbox' : t === 'radio' ? 'radio' : 'textbox';
    } else if (tag === 'textarea') role = 'textbox';
    else if (tag === 'select') role = 'combobox';

    const name = attrs['aria-label'] || attrs.placeholder || attrs.name || attrs.title || innerText || attrs.value || '';
    const ref = `e${idx++}`;
    refs.push({
      ref,
      tag,
      role,
      name: name.slice(0, 200),
      id: attrs.id || null,
      href: attrs.href || null,
      type: attrs.type || null,
      value: attrs.type === 'password' ? '***' : (attrs.value || ''),
    });
  }

  const lines = [`Page: ${title || url || 'untitled'} (${url})`];
  for (const r of refs) {
    const extra = r.href ? ` href="${r.href}"` : (r.id ? ` #${r.id}` : '');
    lines.push(`[${r.ref}] ${r.role}${r.name ? ` "${r.name}"` : ''}${extra}`);
  }
  let tree = lines.join('\n');
  let truncated = false;
  if (Buffer.byteLength(tree, 'utf8') > maxBytes) {
    tree = Buffer.from(tree, 'utf8').subarray(0, maxBytes).toString('utf8') + '\n...[truncated 64KiB]';
    truncated = true;
  }

  let diff = null;
  if (Array.isArray(prevRefs)) {
    const prevMap = new Map(prevRefs.map((r) => [`${r.role}:${r.name}:${r.id || ''}`, r]));
    const added = refs.filter((r) => !prevMap.has(`${r.role}:${r.name}:${r.id || ''}`));
    const curKeys = new Set(refs.map((r) => `${r.role}:${r.name}:${r.id || ''}`));
    const removed = prevRefs.filter((r) => !curKeys.has(`${r.role}:${r.name}:${r.id || ''}`));
    diff = { added, removed };
  }

  return {
    url,
    title,
    refs,
    tree,
    text: stripTags(src).slice(0, 16000),
    diff,
    truncated,
    timing: { domQuietMs: DOM_QUIET_MS, requestQuietMs: REQUEST_QUIET_MS },
  };
}

export class BrowserCdp {
  constructor({ cfg = null, sandbox = null, identity = null, vault = null, ledger = null, bus = null, policy = null, approvals = null } = {}) {
    this.cfg = cfg;
    this.sandbox = sandbox;
    this.identity = identity || new BrowserIdentity();
    this.vault = vault;
    this.ledger = ledger;
    this.bus = bus;
    this.policy = policy;
    this.approvals = approvals;
    this.cdpUrl = cfg?.browser?.cdpUrl || process.env.KWNT_BROWSER_CDP_URL || '';
    this.tabsMap = new Map(); // tabId -> { id, url, html, values, lastSnapshot, history, humanSteps }
    this.humanSteps = new Map(); // stepId -> { id, tabId, kind, reason, url, status, created }
  }

  #checkFeatureAllowed() {
    if (this.policy?.checkFeature) {
      const check = this.policy.checkFeature('BrowserChatTools');
      if (!check.allow) throw new Error(check.reason || 'BrowserChatTools disabled by enterprise policy');
    }
  }

  async #validateNavUrl(rawUrl) {
    const fr = fetchRisk(rawUrl);
    if (!fr.allow && fr.riskClass === 'ssrf') {
      throw new Error(`Browser navigation blocked: ${fr.reason}`);
    }
    if (this.sandbox) {
      const netCheck = await this.sandbox.checkNetwork(rawUrl, { allowLoopback: true, requireAllowlist: false });
      if (!netCheck.allow) throw new Error(`Browser navigation blocked: ${netCheck.reason}`);
    } else {
      let u;
      try { u = new URL(rawUrl); } catch { throw new Error(`Browser navigation blocked: invalid URL ${rawUrl}`); }
      if (!['http:', 'https:'].includes(u.protocol)) {
        throw new Error(`Browser navigation blocked: disallowed protocol ${u.protocol}`);
      }
    }
  }

  #getTab(tabId) {
    const tab = tabId ? this.tabsMap.get(tabId) : this.tabsMap.values().next().value;
    if (!tab) throw new Error(`Browser tab not found: ${tabId || 'none open'}`);
    return tab;
  }

  tabs() {
    return [...this.tabsMap.values()].map((t) => ({
      id: t.id,
      url: t.url,
      title: t.lastSnapshot?.title || '',
      refCount: t.lastSnapshot?.refs?.length || 0,
    }));
  }

  async open({ url = 'about:blank', html = null } = {}) {
    this.#checkFeatureAllowed();
    const id = newId('tab');
    const tab = {
      id,
      url: String(url || 'about:blank'),
      html: html || '<html><head><title>New Tab</title></head><body></body></html>',
      values: new Map(), // ref/id -> value
      secretValues: new Map(), // never exposed in snapshot/tool output
      lastSnapshot: null,
      history: [],
    };
    this.tabsMap.set(id, tab);
    if (html !== null) {
      tab.lastSnapshot = buildAccessibilitySnapshot(tab.html, { url: tab.url });
    } else if (tab.url !== 'about:blank') {
      await this.navigate(id, tab.url);
    }
    return { tabId: id, url: tab.url, snapshot: tab.lastSnapshot };
  }

  async navigate(tabId, url, { html = null, maxRedirects = 5 } = {}) {
    this.#checkFeatureAllowed();
    const tab = this.#getTab(tabId);
    let targetUrl = String(url);
    if (html === null && !targetUrl.startsWith('about:') && !targetUrl.startsWith('data:')) {
      let redirects = 0;
      while (true) {
        await this.#validateNavUrl(targetUrl);
        const headers = this.identity.headersForRequest(targetUrl);
        const res = await fetch(targetUrl, { headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
        this.identity.recordResponseHeaders(targetUrl, res.headers);
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          if (!location) throw new Error(`Redirect (${res.status}) missing Location header`);
          if (redirects >= maxRedirects) throw new Error(`Exceeded maximum redirects (${maxRedirects})`);
          redirects += 1;
          targetUrl = new URL(location, targetUrl).href;
          await this.#validateNavUrl(targetUrl);
          continue;
        }
        tab.html = await res.text();
        break;
      }
    } else if (html !== null) {
      tab.html = String(html);
    }
    tab.url = targetUrl;
    tab.history.push({ action: 'navigate', url: targetUrl, ts: nowIso() });
    const prevRefs = tab.lastSnapshot?.refs || null;
    tab.lastSnapshot = buildAccessibilitySnapshot(tab.html, { url: tab.url, prevRefs });
    this.ledger?.append('browser.navigate', { tabId: tab.id, url: targetUrl }, 'browser');
    return { tabId: tab.id, url: tab.url, snapshot: tab.lastSnapshot };
  }

  snapshot(tabId = null, { diff = false, maxBytes = MAX_SNAPSHOT_BYTES } = {}) {
    this.#checkFeatureAllowed();
    const tab = this.#getTab(tabId);
    const prevRefs = diff ? (tab.lastSnapshot?.refs || []) : null;
    const snap = buildAccessibilitySnapshot(tab.html, { url: tab.url, prevRefs, maxBytes });
    tab.lastSnapshot = snap;
    return snap;
  }

  #resolveRef(tab, refOrSelector) {
    if (!tab.lastSnapshot) tab.lastSnapshot = buildAccessibilitySnapshot(tab.html, { url: tab.url });
    const q = String(refOrSelector || '');
    return (
      tab.lastSnapshot.refs.find((r) => r.ref === q || r.id === q || `#${r.id}` === q || r.name.toLowerCase() === q.toLowerCase()) ||
      null
    );
  }

  async click(tabId, refOrSelector, { writ = null, writVerified = false, approvals = null, agentId = null, approvalArgs = null } = {}) {
    this.#checkFeatureAllowed();
    const tab = this.#getTab(tabId);
    const el = this.#resolveRef(tab, refOrSelector);
    if (!el) throw new Error(`Element not found: ${refOrSelector}`);
    // Never pass an unverified `{ sig }` object to paymentFloor; require verified writ or Approvals.consume
    const pf = paymentFloor({ url: el.href || tab.url, label: el.name, writVerified: false });
    if (!pf.allow) {
      let verified = writVerified === true;
      const ap = approvals || this.approvals;
      const reqArgs = approvalArgs || { tabId: tab.id, ref: refOrSelector };
      if (!verified && writ) {
        if (!ap) throw new Error('Payment approval writ cannot be verified without Approvals service');
        const chk = ap.consume(writ, 'openbot_browser_click', reqArgs);
        if (!chk.ok) throw new Error(`Writ rejected: ${chk.reason}`);
        verified = true;
      }
      if (!verified) {
        if (ap) {
          const approvalId = ap.request({
            agentId: agentId || 'browser',
            tool: 'openbot_browser_click',
            args: reqArgs,
            reason: pf.reason,
          });
          return {
            ok: false,
            pending: true,
            pendingApproval: true,
            approvalId,
            riskClass: pf.riskClass,
            reason: pf.reason,
            tabId: tab.id,
          };
        }
        throw new Error(pf.reason);
      }
    }
    tab.history.push({ action: 'click', ref: el.ref, name: el.name, ts: nowIso() });
    if (el.href && /^https?:\/\//i.test(el.href)) {
      await this.navigate(tab.id, el.href);
    }
    return { ok: true, tabId: tab.id, clicked: el, url: tab.url };
  }

  type(tabId, refOrSelector, text) {
    this.#checkFeatureAllowed();
    const tab = this.#getTab(tabId);
    const el = this.#resolveRef(tab, refOrSelector);
    if (!el) throw new Error(`Element not found: ${refOrSelector}`);
    tab.values.set(el.ref, String(text ?? ''));
    el.value = String(text ?? '');
    tab.history.push({ action: 'type', ref: el.ref, length: String(text ?? '').length, ts: nowIso() });
    return { ok: true, tabId: tab.id, ref: el.ref, typedLength: String(text ?? '').length };
  }

  extract(tabId = null, selector = null) {
    const tab = this.#getTab(tabId);
    if (!tab.lastSnapshot) tab.lastSnapshot = buildAccessibilitySnapshot(tab.html, { url: tab.url });
    if (!selector) {
      return { url: tab.url, title: tab.lastSnapshot.title, text: tab.lastSnapshot.text, refs: tab.lastSnapshot.refs };
    }
    const clean = String(selector).replace(/^[#.]/, '').toLowerCase();
    const matches = tab.lastSnapshot.refs.filter(
      (r) => r.tag === clean || (r.id && r.id.toLowerCase() === clean) || r.name.toLowerCase().includes(clean),
    );
    return { url: tab.url, selector, matches };
  }

  screenshot(tabId = null) {
    const tab = this.#getTab(tabId);
    return {
      tabId: tab.id,
      url: tab.url,
      mimeType: 'image/png',
      dataBase64: MINIMAL_PNG_B64,
      sha256: sha256(Buffer.from(MINIMAL_PNG_B64, 'base64')),
    };
  }

  /**
   * Inject vault secret into a form field ONLY when websiteMatchesOrigin succeeds.
   * Never exposes the plaintext secret in the returned payload or model context.
   */
  submitSecret(tabId, { entryId, ref = null, passphrase = null } = {}) {
    this.#checkFeatureAllowed();
    const tab = this.#getTab(tabId);
    if (!this.vault) throw new Error('Vault is not configured for submit_secret');
    const res = this.vault.submitSecretPayload(entryId, tab.url, { passphrase });
    if (!res.ok) {
      return { ok: false, tabId: tab.id, reason: res.reason };
    }
    const targetRef = ref || tab.lastSnapshot?.refs?.find((r) => r.type === 'password' || r.role === 'textbox')?.ref || 'password';
    // Store in internal secret map only; never return secret value
    tab.secretValues.set(targetRef, res.secret);
    tab.history.push({ action: 'submit_secret', ref: targetRef, vaultId: res.id, origin: res.origin, ts: nowIso() });
    this.ledger?.append('browser.submit_secret', { tabId: tab.id, vaultId: res.id, origin: res.origin }, 'browser');
    return {
      ok: true,
      tabId: tab.id,
      injectedRef: targetRef,
      vaultId: res.id,
      origin: res.origin,
      username: res.username || null,
      secretRedacted: true,
    };
  }

  /**
   * Detect or record a human intervention step (`sign_in`, `captcha`, `two_factor`, `other`).
   */
  detectHumanStep(tabId = null, { kind = null, reason = '' } = {}) {
    this.#checkFeatureAllowed();
    const tab = this.#getTab(tabId);
    let detectedKind = kind;
    if (!detectedKind) {
      if (CAPTCHA_RE.test(tab.html)) detectedKind = 'captcha';
      else if (TWO_FACTOR_RE.test(tab.html)) detectedKind = 'two_factor';
      else if (SIGN_IN_RE.test(tab.html)) detectedKind = 'sign_in';
      else detectedKind = 'other';
    }
    const id = newId('hstep');
    const step = {
      id,
      tabId: tab.id,
      kind: detectedKind,
      reason: reason || `Human intervention required (${detectedKind}) at ${tab.url}`,
      url: tab.url,
      status: 'needs_you',
      created: nowIso(),
    };
    this.humanSteps.set(id, step);
    this.bus?.publish('browser.human_step', step);
    this.ledger?.append('browser.human_step', { id, kind: detectedKind, url: tab.url }, 'browser');
    return step;
  }

  resolveHumanStep(stepId, { resolution = 'completed' } = {}) {
    const step = this.humanSteps.get(stepId);
    if (!step) throw new Error(`Unknown human step: ${stepId}`);
    step.status = resolution;
    step.resolvedAt = nowIso();
    return step;
  }

  closeTab(tabId) {
    return this.tabsMap.delete(tabId);
  }
}

const PREVIEW_SHIM = `<script data-uas-preview="1">
(function(){
  if (window.__uas_preview) return;
  window.__uas_preview = { events: [] };
  var origLog = console.log;
  console.log = function(){ window.__uas_preview.events.push({ type: 'console', args: Array.from(arguments).map(String) }); return origLog.apply(console, arguments); };
  document.addEventListener('click', function(e){
    var t = e.target;
    window.__uas_preview.events.push({ type: 'click', tag: t && t.tagName, id: t && t.id });
  }, true);
})();
</script>`;

/**
 * Devin-compatible loopback browser_preview proxy with CSP/frame-header relaxation and DOM/console shim injection.
 */
export class BrowserPreviewProxy {
  constructor({ sandbox = null } = {}) {
    this.sandbox = sandbox;
    this.server = null;
    this.port = 0;
    this.targets = new Map(); // id -> targetUrl
  }

  async start(port = 0) {
    if (this.server) return { port: this.port, url: `http://127.0.0.1:${this.port}` };
    this.server = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        const m = u.pathname.match(/^\/preview\/([a-zA-Z0-9_-]+)(\/.*)?$/);
        if (!m) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('Not found');
          return;
        }
        const targetBase = this.targets.get(m[1]);
        if (!targetBase) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('Unknown preview target');
          return;
        }
        const targetUrl = new URL((m[2] || '/') + u.search, targetBase).href;
        if (this.sandbox) {
          const chk = await this.sandbox.checkNetwork(targetUrl, { allowLoopback: true, requireAllowlist: false });
          if (!chk.allow) {
            res.writeHead(403, { 'content-type': 'text/plain' });
            res.end(`Blocked by sandbox: ${chk.reason}`);
            return;
          }
        }
        const upstream = await fetch(targetUrl, { signal: AbortSignal.timeout(10000) });
        const ct = upstream.headers.get('content-type') || 'text/html; charset=utf-8';
        let body = await upstream.text();
        if (/html/i.test(ct)) {
          body = /<\/body>/i.test(body)
            ? body.replace(/<\/body>/i, `${PREVIEW_SHIM}</body>`)
            : body + PREVIEW_SHIM;
        }
        res.writeHead(upstream.status, {
          'content-type': ct,
          'x-uas-preview': '1',
          'x-content-type-options': 'nosniff',
        });
        res.end(body);
      } catch (e) {
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end(`Preview proxy error: ${e.message}`);
      }
    });
    await new Promise((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    this.port = this.server.address().port;
    return { port: this.port, url: `http://127.0.0.1:${this.port}` };
  }

  async registerTarget(targetUrl) {
    await this.start(0);
    const id = newId('pv');
    this.targets.set(id, String(targetUrl));
    return { id, targetUrl: String(targetUrl), previewUrl: `http://127.0.0.1:${this.port}/preview/${id}/` };
  }

  async close() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
    this.port = 0;
  }
}
