import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CdpClient, evaluateCdp, locateBrowser, pickLoopbackPort, sleep, waitForCdpTarget } from './cdp.js';
import { errorMessage, newId, nowIso, sha256, truncate } from '../core/util.js';
import { fetchRisk, paymentFloor } from '../guard/safety-floors.js';
import { buildStoredZip } from '../pocket/engine.js';

const MAX_ACTIONS = 2000;
const MAX_FRAMES = 180;
const MAX_ELEMENTS = 140;
const MAX_PAGE_TEXT = 12000;
const SAFE_PROFILE_KEY_RE = /[^a-zA-Z0-9_-]/g;
const SENSITIVE_FIELD_RE = /password|passcode|one[- ]time|otp|verification code|cvv|cvc|card number|ssn|social security|secret|token/i;

const EXTRACT_EXPRESSION = `(() => {
  const maxElements = ${MAX_ELEMENTS};
  const clean = (value, max = 240) => String(value || '').replace(/\\s+/g, ' ').trim().slice(0, max);
  const visible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 1 && rect.height > 1 && style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity || 1) > 0.02;
  };
  const cssPath = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) return '#' + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 7) {
      let part = cur.nodeName.toLowerCase();
      if (cur.classList && cur.classList.length) part += '.' + Array.from(cur.classList).slice(0, 2).map((c) => CSS.escape(c)).join('.');
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((child) => child.nodeName === cur.nodeName);
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join('>');
  };
  const labelFor = (el) => {
    let label = clean(el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.getAttribute('title') || '');
    if (!label && el.id) {
      const node = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (node) label = clean(node.innerText);
    }
    if (!label) {
      const parentLabel = el.closest && el.closest('label');
      if (parentLabel) label = clean(parentLabel.innerText);
    }
    if (!label) label = clean(el.innerText || el.value || '');
    return label;
  };
  const nodes = Array.from(document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"],summary'))
    .filter(visible)
    .slice(0, maxElements);
  const elements = nodes.map((el, index) => {
    const rect = el.getBoundingClientRect();
    const tag = el.nodeName.toLowerCase();
    const type = clean(el.getAttribute('type') || '', 80).toLowerCase();
    const role = clean(el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'select' ? 'combobox' : tag === 'textarea' || tag === 'input' ? 'textbox' : tag), 80);
    const sensitive = type === 'password' || ${SENSITIVE_FIELD_RE}.test(labelFor(el) + ' ' + type + ' ' + clean(el.getAttribute('autocomplete') || ''));
    return {
      ref: 'v' + (index + 1),
      selector: cssPath(el),
      tag,
      role,
      type,
      name: labelFor(el),
      text: clean(el.innerText || '', 180),
      href: el.href || null,
      value: sensitive ? '' : clean(el.value || '', 160),
      placeholder: clean(el.getAttribute('placeholder') || '', 160),
      autocomplete: clean(el.getAttribute('autocomplete') || '', 80),
      disabled: Boolean(el.disabled),
      sensitive,
      editable: tag === 'textarea' || (tag === 'input' && !['button', 'submit', 'checkbox', 'radio', 'file', 'range', 'color', 'image', 'reset', 'hidden'].includes(type)) || el.isContentEditable === true,
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }
    };
  });
  return {
    url: location.href,
    title: document.title || '',
    readyState: document.readyState,
    viewport: { width: innerWidth, height: innerHeight, scrollX, scrollY, devicePixelRatio },
    text: clean(document.body ? document.body.innerText : '', ${MAX_PAGE_TEXT}),
    elements
  };
})()`;

function compactJson(value, max = 12000) {
  const text = JSON.stringify(value, null, 0);
  return text.length > max ? text.slice(0, max) + '…' : text;
}

function extractJsonObjects(raw) {
  const out = [];
  for (let start = 0; start < raw.length; start += 1) {
    if (raw[start] !== '{') continue;
    let depth = 0;
    let inString = false;
    let quote = '';
    let escaped = false;
    for (let index = start; index < raw.length; index += 1) {
      const ch = raw[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === quote) inString = false;
        continue;
      }
      if (ch === '"' || ch === "'") { inString = true; quote = ch; continue; }
      if (ch === '{') depth += 1;
      if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          out.push(raw.slice(start, index + 1));
          break;
        }
      }
    }
  }
  return out;
}

export function inferCompletionSignal(task) {
  const text = String(task || '').trim();
  const patterns = [
    /(?:finish|complete|stop|done).*?(?:when|until).*?(?:page|it)?\s*(?:says|shows|contains|displays)\s*["“']?([^"”'.]{3,160})/i,
    /(?:when|until).*?(?:page|it)?\s*(?:says|shows|contains|displays)\s*["“']?([^"”'.]{3,160})/i,
  ];
  for (const re of patterns) {
    const match = text.match(re);
    if (match?.[1]) return match[1].trim().replace(/[.!?]+$/, '');
  }
  return null;
}

function tokenOverlapScore(text, target) {
  const a = new Set(String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length > 1));
  const b = new Set(String(target || '').toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length > 1));
  if (!a.size || !b.size) return 0;
  let hits = 0;
  for (const token of b) if (a.has(token)) hits += 1;
  return hits / b.size;
}

export function isEditableSemanticElement(element) {
  if (!element || element.disabled || element.sensitive) return false;
  if (element.editable === true) return true;
  const tag = String(element.tag || '').toLowerCase();
  const type = String(element.type || '').toLowerCase();
  return tag === 'textarea' || (tag === 'input' && !['button', 'submit', 'checkbox', 'radio', 'file', 'range', 'color', 'image', 'reset', 'hidden'].includes(type)) || String(element.role || '').toLowerCase() === 'textbox';
}

/**
 * Deterministic repair for a small but important class of visual tasks:
 * fill a non-sensitive field, then activate the matching button. The neural
 * planner remains primary; this governor only breaks proven stagnation or a
 * malformed model turn. Every use is labeled deterministic-assist in evidence.
 */
export function deterministicOperatorAssist(task, observation, run = { steps: [] }) {
  const completion = inferCompletionSignal(task);
  if (completion && String(observation?.text || '').includes(completion)) {
    return { action: 'done', summary: completion, assist: 'deterministic-completion' };
  }
  const text = String(task || '');
  const typeMatch = text.match(/(?:type|enter|write)\s+(?:the\s+)?["']?([^"'\n,;.]{1,120}?)["']?\s+(?:in|into|to|inside)\s+(?:the\s+)?([^.,;\n]{1,100})/i);
  const clickMatch = text.match(/(?:click|press|choose|select)\s+(?:the\s+)?["']?([^.,;\n]{2,100})/i);
  const elements = Array.isArray(observation?.elements) ? observation.elements : [];
  const editable = elements.filter((el) => !el.sensitive && !el.disabled && ['input', 'textarea'].includes(el.tag));
  let filledTarget = null;
  if (typeMatch) {
    const payload = typeMatch[1].trim();
    const targetText = typeMatch[2].trim();
    const ranked = editable.map((el) => ({
      el,
      score: tokenOverlapScore(`${el.name || ''} ${el.placeholder || ''}`, targetText),
    })).sort((a, b) => b.score - a.score);
    const target = ranked[0]?.el || editable[0] || null;
    if (target) {
      const alreadyTyped = run.steps?.some((step) => step.ok !== false && step.planned?.action === 'type' && step.planned?.ref === target.ref);
      if (String(target.value || '') !== payload && !alreadyTyped) {
        return { action: 'type', ref: target.ref, text: payload, assist: 'deterministic-form-fill' };
      }
      if (String(target.value || '') === payload || alreadyTyped) filledTarget = target;
    }
  }
  if ((clickMatch || filledTarget) && elements.length) {
    const targetText = clickMatch?.[1]?.trim() || '';
    const buttons = elements.filter((el) => !el.disabled && !el.sensitive && (el.tag === 'button' || el.role === 'button' || (el.tag === 'input' && ['button', 'submit'].includes(el.type))));
    const ranked = buttons.map((el) => ({
      el,
      score: targetText ? tokenOverlapScore(`${el.name || ''} ${el.text || ''}`, targetText) : 0,
    })).sort((a, b) => b.score - a.score);
    const chosen = ranked[0]?.score >= 0.34 ? ranked[0].el : (buttons.length === 1 && filledTarget ? buttons[0] : null);
    if (chosen) {
      const alreadyClicked = run.steps?.some((step) => step.ok !== false && step.planned?.action === 'click' && step.planned?.ref === chosen.ref);
      if (!alreadyClicked) return { action: 'click', ref: chosen.ref, assist: 'deterministic-form-submit' };
    }
  }
  return null;
}

export function parseOperatorAction(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  for (const candidate of extractJsonObjects(raw)) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && parsed.action) return parsed;
    } catch { /* try the next balanced object */ }
  }
  throw new Error('planner did not return a JSON action');
}

function sanitizeProfileKey(value) {
  return String(value || 'vaughn').replace(SAFE_PROFILE_KEY_RE, '').slice(0, 40) || 'vaughn';
}

function keyEventParts(key) {
  const k = String(key || '').trim();
  const named = {
    Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
    Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
    Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
    Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
    Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
    Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
    End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
    PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
    PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
    ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  };
  if (named[k]) return named[k];
  if (/^f(?:[1-9]|1[0-2])$/i.test(k)) {
    const n = Number(k.slice(1));
    return { key: k.toUpperCase(), code: k.toUpperCase(), windowsVirtualKeyCode: 111 + n };
  }
  if (k.length === 1) {
    const upper = k.toUpperCase();
    return { key: k, code: /^[a-z]$/i.test(k) ? `Key${upper}` : '', windowsVirtualKeyCode: upper.charCodeAt(0), text: k };
  }
  return { key: k.slice(0, 32), code: '', windowsVirtualKeyCode: 0 };
}

export class VisualOperator {
  constructor({ home, cfg = null, sandbox = null, router = null, ledger = null, bus = null, approvals = null, policy = null } = {}) {
    if (!home) throw new Error('VisualOperator requires a home directory');
    this.home = home;
    this.cfg = cfg;
    this.sandbox = sandbox;
    this.router = router;
    this.ledger = ledger;
    this.bus = bus;
    this.approvals = approvals;
    this.policy = policy;
    this.rootDir = path.join(home, 'skydive');
    this.sessions = new Map();
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  capabilities() {
    const browserPath = locateBrowser();
    const desktop = this.desktopBridge?.capabilities?.() || null;
    return {
      browserPath,
      browserAvailable: Boolean(browserPath),
      realPixels: Boolean(browserPath),
      visibleDesktopControl: Boolean(desktop?.available),
      desktopDriver: desktop?.driver || null,
      visibleBrowserControl: Boolean(browserPath),
      maxFrames: MAX_FRAMES,
      actions: ['navigate', 'screenshot', 'extract', 'click', 'click_xy', 'type', 'key', 'scroll', 'evaluate', 'run_task', 'export', 'stop'],
      honesty: desktop?.available
        ? 'Real Chromium/Edge CDP pixels and input inside the managed browser. Windows desktop capture/input is separately available through bounded consent; desktop sensitive-field understanding is weaker than the managed-browser lane.'
        : 'Real Chromium/Edge CDP pixels and input inside the managed browser. Cross-application OS desktop control is unavailable on this platform or driver.',
    };
  }

  list() {
    return [...this.sessions.values()].map((session) => this.publicSession(session));
  }

  get(sessionId) {
    const session = this.sessions.get(sessionId);
    return session ? this.publicSession(session) : null;
  }

  publicSession(session) {
    return {
      id: session.id,
      status: session.status,
      url: session.url,
      title: session.title,
      headless: session.headless,
      width: session.width,
      height: session.height,
      browserPath: session.browserPath,
      debugPort: session.debugPort,
      profileKey: session.profileKey,
      interactionConsent: session.interactionConsent,
      consentExpiresAt: session.consentExpiresAt,
      interactionBudget: session.interactionBudget,
      interactionUsed: session.interactionUsed,
      createdAt: session.createdAt,
      closedAt: session.closedAt || null,
      lastError: session.lastError || null,
      actions: session.actions.slice(-120),
      frames: session.frames.slice(-40),
      runs: session.runs.map((run) => ({ ...run, steps: run.steps.slice(-40) })),
      humanSteps: session.humanSteps.slice(-30),
      elementCount: session.elements.size,
      running: Boolean(session.running),
    };
  }

  #session(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Skydive session not found: ${sessionId}`);
    return session;
  }

  #live(sessionId) {
    const session = this.#session(sessionId);
    if (session.status !== 'running') throw new Error(`Skydive session is ${session.status}`);
    if (!session.cdp) throw new Error('Skydive browser is not attached');
    return session;
  }

  async #validateUrl(rawUrl) {
    const url = String(rawUrl || 'about:blank');
    if (/^(about:|data:text\/html)/i.test(url)) return url;
    const fr = fetchRisk(url);
    if (!fr.allow && fr.riskClass === 'ssrf') throw new Error(`Skydive navigation blocked: ${fr.reason}`);
    if (this.sandbox) {
      const check = await this.sandbox.checkNetwork(url, { allowLoopback: true, requireAllowlist: false });
      if (!check.allow) throw new Error(`Skydive navigation blocked: ${check.reason}`);
      return url;
    }
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error(`Invalid Skydive URL: ${url}`); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(`Skydive navigation blocked: protocol ${parsed.protocol}`);
    return url;
  }

  async start(opts = {}) {
    const active = [...this.sessions.values()].filter((session) => session.status === 'running');
    if (active.length >= 2) throw new Error('Skydive already has two active sessions; stop one before starting another');
    const browserPath = opts.browserPath ? String(opts.browserPath) : locateBrowser();
    if (!browserPath || !fs.existsSync(browserPath)) {
      throw new Error('No Edge/Chrome executable found for real visual control. Set UAS_SKYDIVE_BROWSER to a Chromium-compatible browser.');
    }
    const width = Math.max(640, Math.min(3840, Number(opts.width) || 1440));
    const height = Math.max(480, Math.min(2160, Number(opts.height) || 900));
    const headless = opts.headless === true;
    const profileKey = sanitizeProfileKey(opts.profileKey || (opts.isolated ? newId('isolated') : 'vaughn'));
    if (!opts.isolated && active.some((session) => session.profileKey === profileKey)) {
      throw new Error(`Skydive profile "${profileKey}" is already active`);
    }
    const id = newId('sky');
    const debugPort = await pickLoopbackPort();
    const sessionDir = path.join(this.rootDir, id);
    const profileDir = opts.isolated
      ? fs.mkdtempSync(path.join(os.tmpdir(), 'uas-skydive-profile-'))
      : path.join(this.rootDir, 'profiles', profileKey);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(path.join(sessionDir, 'frames'), { recursive: true });
    fs.mkdirSync(profileDir, { recursive: true });

    const url = await this.#validateUrl(opts.url || 'about:blank');
    const args = [
      headless ? '--headless=new' : null,
      `--remote-debugging-port=${debugPort}`,
      '--remote-allow-origins=*',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--metrics-recording-only',
      `--window-size=${width},${height}`,
      `--user-data-dir=${profileDir}`,
      url,
    ].filter(Boolean);
    const proc = spawn(browserPath, args, { stdio: 'ignore', windowsHide: false });
    const session = {
      id,
      status: 'starting',
      url,
      title: '',
      width,
      height,
      headless,
      browserPath,
      debugPort,
      profileKey,
      profileDir,
      sessionDir,
      proc,
      cdp: null,
      target: null,
      interactionConsent: opts.allowInteraction !== false,
      consentExpiresAt: opts.allowInteraction === false ? null : new Date(Date.now() + Math.max(5, Math.min(240, Number(opts.consentMinutes) || 45)) * 60000).toISOString(),
      interactionBudget: Math.max(10, Math.min(1000, Number(opts.actionBudget) || 250)),
      interactionUsed: 0,
      elements: new Map(),
      lastSemantic: null,
      actions: [],
      frames: [],
      nextFrameSeq: 1,
      runs: [],
      humanSteps: [],
      running: false,
      createdAt: nowIso(),
    };
    this.sessions.set(id, session);
    try {
      session.target = await waitForCdpTarget(debugPort, { timeoutMs: 12000 });
      session.cdp = new CdpClient(session.target.webSocketDebuggerUrl, { timeoutMs: 15000 });
      await session.cdp.ready();
      await session.cdp.send('Page.enable');
      await session.cdp.send('Runtime.enable');
      if (headless) {
        await session.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      }
      session.status = 'running';
      this.#record(session, 'start', { url, headless, width, height, browserPath, profileKey }, { actor: 'operator' });
      await this.waitForReady(id, { timeoutMs: 7000 }).catch(() => null);
      await this.extract(id).catch(() => null);
      await this.screenshot(id).catch(() => null);
      this.ledger?.append('skydive.start', { sessionId: id, url, headless, width, height, profileKey }, 'skydive');
      this.bus?.publish('skydive.session', this.publicSession(session));
      return this.publicSession(session);
    } catch (error) {
      session.status = 'error';
      session.lastError = errorMessage(error);
      try { session.cdp?.close(); } catch { /* ignore */ }
      try { proc.kill(); } catch { /* ignore */ }
      this.ledger?.append('skydive.start_error', { sessionId: id, error: session.lastError }, 'skydive');
      throw error;
    }
  }

  async waitForReady(sessionId, { timeoutMs = 6000 } = {}) {
    const session = this.#live(sessionId);
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const state = await evaluateCdp(session.cdp, 'document.readyState').catch(() => null);
      if (state === 'interactive' || state === 'complete') return true;
      await sleep(150);
    }
    return false;
  }

  async navigate(sessionId, url, { actor = 'operator' } = {}) {
    const session = this.#live(sessionId);
    const target = await this.#validateUrl(url);
    await session.cdp.send('Page.navigate', { url: target }, { timeoutMs: 15000 });
    session.url = target;
    this.#record(session, 'navigate', { url: target }, { actor });
    await this.waitForReady(sessionId, { timeoutMs: 8000 }).catch(() => null);
    const semantic = await this.extract(sessionId).catch(() => null);
    await this.screenshot(sessionId).catch(() => null);
    return { ok: true, sessionId, url: target, title: session.title, semantic };
  }

  async extract(sessionId, { actor = 'operator' } = {}) {
    const session = this.#live(sessionId);
    const semantic = await evaluateCdp(session.cdp, EXTRACT_EXPRESSION, { timeoutMs: 10000 });
    if (!semantic || typeof semantic !== 'object') throw new Error('Skydive extraction returned no semantic page data');
    session.url = semantic.url || session.url;
    session.title = semantic.title || session.title;
    session.lastSemantic = semantic;
    session.elements.clear();
    for (const element of semantic.elements || []) session.elements.set(element.ref, element);
    this.#record(session, 'extract', { url: session.url, title: session.title, elements: session.elements.size }, { actor, quiet: true });
    return semantic;
  }

  async screenshot(sessionId, { actor = 'operator', store = true } = {}) {
    const session = this.#live(sessionId);
    const capture = await session.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, { timeoutMs: 12000 });
    const dataBase64 = String(capture.data || '');
    const buffer = Buffer.from(dataBase64, 'base64');
    const digest = sha256(buffer);
    let frame = null;
    if (store) {
      const seq = session.nextFrameSeq++;
      const fileName = `frame-${String(seq).padStart(4, '0')}.png`;
      const filePath = path.join(session.sessionDir, 'frames', fileName);
      fs.writeFileSync(filePath, buffer);
      frame = {
        seq,
        file: path.relative(this.rootDir, filePath),
        bytes: buffer.length,
        sha256: digest,
        width: session.width,
        height: session.height,
        url: session.url,
        ts: nowIso(),
      };
      session.frames.push(frame);
      if (session.frames.length > MAX_FRAMES) {
        const removed = session.frames.splice(0, session.frames.length - MAX_FRAMES);
        for (const oldFrame of removed) {
          try { fs.rmSync(path.join(this.rootDir, oldFrame.file), { force: true }); } catch { /* ignore */ }
        }
      }
    }
    this.#record(session, 'screenshot', { sha256: digest, bytes: buffer.length, url: session.url }, { actor, quiet: true });
    return {
      sessionId,
      url: session.url,
      title: session.title,
      mimeType: 'image/png',
      dataBase64,
      sha256: digest,
      bytes: buffer.length,
      frame,
    };
  }

  #record(session, action, detail = {}, { actor = 'operator', ok = true, quiet = false } = {}) {
    const entry = {
      seq: session.actions.length + 1,
      id: newId('act'),
      ts: nowIso(),
      actor,
      action,
      ok,
      detail,
      url: session.url,
    };
    session.actions.push(entry);
    if (session.actions.length > MAX_ACTIONS) session.actions.splice(0, session.actions.length - MAX_ACTIONS);
    if (!quiet || !ok) this.bus?.publish('skydive.action', { sessionId: session.id, entry });
    return entry;
  }

  #humanBlock(session, kind, reason, detail = {}) {
    const step = {
      id: newId('human'),
      kind,
      reason,
      detail,
      status: 'needs_you',
      createdAt: nowIso(),
    };
    session.humanSteps.push(step);
    this.bus?.publish('skydive.human_step', { sessionId: session.id, step });
    this.ledger?.append('skydive.human_step', { sessionId: session.id, kind, reason: truncate(reason, 180) }, 'skydive');
    return { ok: false, needsHuman: true, humanStep: step, reason };
  }

  #requireInteractionConsent(session) {
    if (!session.interactionConsent) {
      throw new Error('This Skydive session was started without interaction consent. Start it with allowInteraction=true after operator approval.');
    }
    if (session.consentExpiresAt && Date.parse(session.consentExpiresAt) <= Date.now()) {
      throw new Error('Skydive session consent expired. Renew it with one explicit approval.');
    }
    if (session.interactionUsed >= session.interactionBudget) {
      throw new Error(`Skydive interaction budget exhausted (${session.interactionBudget}). Renew consent to continue.`);
    }
  }

  #consumeInteraction(session, count = 1) {
    if (session.interactionUsed + count > session.interactionBudget) {
      throw new Error(`Skydive interaction budget exhausted (${session.interactionBudget}). Renew consent to continue.`);
    }
    session.interactionUsed += count;
    return session.interactionUsed;
  }

  renewConsent(sessionId, { minutes = 45, actionBudget = 250 } = {}) {
    const session = this.#session(sessionId);
    session.interactionConsent = true;
    session.consentExpiresAt = new Date(Date.now() + Math.max(5, Math.min(240, Number(minutes) || 45)) * 60000).toISOString();
    session.interactionBudget = Math.max(10, Math.min(1000, Number(actionBudget) || 250));
    session.interactionUsed = 0;
    this.#record(session, 'renew_consent', { consentExpiresAt: session.consentExpiresAt, interactionBudget: session.interactionBudget }, { actor: 'operator' });
    this.ledger?.append('skydive.renew_consent', { sessionId, consentExpiresAt: session.consentExpiresAt, interactionBudget: session.interactionBudget }, 'skydive');
    return this.publicSession(session);
  }

  #resolveElement(session, ref) {
    if (!ref) return null;
    const element = session.elements.get(String(ref));
    if (!element) throw new Error(`Skydive element ref is stale or unknown: ${ref}. Run extract again.`);
    return element;
  }

  async #pointForElement(session, element) {
    const selector = JSON.stringify(element.selector || '');
    const point = await evaluateCdp(session.cdp, `(() => {
      const el = document.querySelector(${selector});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width, height: rect.height };
    })()`, { timeoutMs: 8000 });
    if (!point) throw new Error(`Could not resolve visible point for ${element.ref}`);
    return point;
  }

  async #mouseClick(session, x, y, { button = 'left', clickCount = 1 } = {}) {
    const px = Math.round(x);
    const py = Math.round(y);
    await session.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'none' });
    await session.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button, clickCount });
    await sleep(35);
    await session.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px, y: py, button, clickCount });
    return { x: px, y: py };
  }

  async click(sessionId, opts = {}) {
    const session = this.#live(sessionId);
    this.#requireInteractionConsent(session);
    const actor = opts.actor || 'operator';
    let element = null;
    let point = null;
    if (opts.ref) {
      element = this.#resolveElement(session, opts.ref);
      const floor = paymentFloor({ url: element.href || session.url, label: element.name || element.text, action: 'click' });
      if (!floor.allow) {
        return this.#humanBlock(session, 'payment_or_transfer', floor.reason, { ref: opts.ref, name: element.name, href: element.href });
      }
      point = await this.#pointForElement(session, element);
    } else if (Number.isFinite(Number(opts.x)) && Number.isFinite(Number(opts.y))) {
      point = { x: Number(opts.x), y: Number(opts.y) };
      const floor = paymentFloor({ url: session.url, label: `coordinate click ${point.x},${point.y}`, action: 'click' });
      if (!floor.allow) return this.#humanBlock(session, 'payment_or_transfer', floor.reason, { x: point.x, y: point.y });
    } else {
      throw new Error('click requires ref or x/y coordinates');
    }
    if (!opts._skipConsume) this.#consumeInteraction(session, 1);
    const clicked = await this.#mouseClick(session, point.x, point.y, { button: opts.button || 'left', clickCount: opts.double ? 2 : 1 });
    this.#record(session, opts.double ? 'double_click' : 'click', {
      ref: element?.ref || null,
      name: element?.name || null,
      x: clicked.x,
      y: clicked.y,
    }, { actor });
    await sleep(opts.settleMs ?? 250);
    const semantic = await this.extract(sessionId, { actor }).catch(() => null);
    await this.screenshot(sessionId, { actor }).catch(() => null);
    return { ok: true, sessionId, point: clicked, element, url: session.url, title: session.title, semantic };
  }

  async type(sessionId, opts = {}) {
    const session = this.#live(sessionId);
    this.#requireInteractionConsent(session);
    const actor = opts.actor || 'operator';
    const text = String(opts.text ?? '').slice(0, 8000);
    if (!text) throw new Error('type requires non-empty text');
    if (actor === 'agent' && !opts.ref) {
      throw new Error('autonomous browser typing requires a semantic editable ref; raw-focus typing is reserved for Vaughn');
    }
    let element = null;
    if (opts.ref) {
      element = this.#resolveElement(session, opts.ref);
      const sensitiveText = [element.name, element.placeholder, element.autocomplete, element.type].filter(Boolean).join(' ');
      if (element.sensitive || SENSITIVE_FIELD_RE.test(sensitiveText)) {
        return this.#humanBlock(session, 'sensitive_field', `Skydive will not auto-type into sensitive field "${element.name || element.ref}". Type it yourself in the visible browser.`, { ref: opts.ref });
      }
      if (!isEditableSemanticElement(element)) {
        throw new Error(`ref ${opts.ref} is not an editable text target${element.name ? ` (${element.name})` : ''}`);
      }
      this.#consumeInteraction(session, 2);
      await this.click(sessionId, { ref: opts.ref, actor, settleMs: 80, _skipConsume: true });
    } else if (Number.isFinite(Number(opts.x)) && Number.isFinite(Number(opts.y))) {
      this.#consumeInteraction(session, 2);
      await this.#mouseClick(session, Number(opts.x), Number(opts.y), { button: 'left', clickCount: 1 });
      this.#record(session, 'focus_xy', { x: Math.round(Number(opts.x)), y: Math.round(Number(opts.y)) }, { actor });
    } else {
      this.#consumeInteraction(session, 1);
    }
    await session.cdp.send('Input.insertText', { text }, { timeoutMs: 10000 });
    this.#record(session, 'type', {
      ref: element?.ref || null,
      name: element?.name || null,
      length: text.length,
      sha256: sha256(text),
    }, { actor });
    await sleep(opts.settleMs ?? 180);
    await this.extract(sessionId, { actor }).catch(() => null);
    await this.screenshot(sessionId, { actor }).catch(() => null);
    return { ok: true, sessionId, typedLength: text.length, sha256: sha256(text), ref: element?.ref || null };
  }

  async key(sessionId, opts = {}) {
    const session = this.#live(sessionId);
    this.#requireInteractionConsent(session);
    const actor = opts.actor || 'operator';
    if (actor === 'agent' && !/^(enter|escape|esc|tab|backspace|delete|up|down|left|right|arrowup|arrowdown|arrowleft|arrowright|home|end|pageup|pagedown|f([1-9]|1[0-2]))$/i.test(String(opts.key || ''))) {
      throw new Error('autonomous browser keys are limited to navigation/control keys; printable characters and clipboard chords are reserved for Vaughn');
    }
    const parts = keyEventParts(opts.key);
    if (!parts.key) throw new Error('key requires a key name');
    this.#consumeInteraction(session);
    const common = {
      key: parts.key,
      code: parts.code,
      windowsVirtualKeyCode: parts.windowsVirtualKeyCode,
      nativeVirtualKeyCode: parts.windowsVirtualKeyCode,
    };
    if (parts.text) common.text = parts.text;
    await session.cdp.send('Input.dispatchKeyEvent', { type: parts.text ? 'keyDown' : 'rawKeyDown', ...common });
    await sleep(25);
    await session.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common, text: undefined });
    this.#record(session, 'key', { key: String(opts.key).slice(0, 32) }, { actor });
    await sleep(opts.settleMs ?? 180);
    await this.extract(sessionId, { actor }).catch(() => null);
    await this.screenshot(sessionId, { actor }).catch(() => null);
    return { ok: true, sessionId, key: parts.key };
  }

  async scroll(sessionId, opts = {}) {
    const session = this.#live(sessionId);
    this.#requireInteractionConsent(session);
    const actor = opts.actor || 'operator';
    const x = Math.round(Number(opts.x ?? session.width / 2));
    const y = Math.round(Number(opts.y ?? session.height / 2));
    const deltaX = Math.round(Number(opts.dx ?? 0));
    const deltaY = Math.round(Number(opts.dy ?? 420));
    if (![x, y, deltaX, deltaY].every(Number.isFinite)) throw new Error('scroll requires finite x/y/dx/dy');
    this.#consumeInteraction(session);
    await session.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY });
    this.#record(session, 'scroll', { x, y, dx: deltaX, dy: deltaY }, { actor });
    await sleep(opts.settleMs ?? 220);
    await this.extract(sessionId, { actor }).catch(() => null);
    await this.screenshot(sessionId, { actor }).catch(() => null);
    return { ok: true, sessionId, x, y, dx: deltaX, dy: deltaY };
  }

  async evaluate(sessionId, expression, { actor = 'operator', timeoutMs = 10000 } = {}) {
    const session = this.#live(sessionId);
    this.#requireInteractionConsent(session);
    this.#consumeInteraction(session);
    const value = await evaluateCdp(session.cdp, expression, { awaitPromise: true, timeoutMs });
    this.#record(session, 'evaluate', { expressionSha256: sha256(String(expression)), bytes: String(expression).length }, { actor });
    await this.extract(sessionId, { actor }).catch(() => null);
    await this.screenshot(sessionId, { actor }).catch(() => null);
    return { ok: true, sessionId, value };
  }

  async #defaultPlanner(observation, opts = {}) {
    if (!this.router) throw new Error('No model router is configured for autonomous visual operation');
    const instructions = [
      'You are Vaughn\'s visible browser operator. Choose exactly one next browser action.',
      'Return JSON only, no markdown. Schema:',
      '{"action":"click","ref":"v1"}',
      '{"action":"click_xy","x":100,"y":200}',
      '{"action":"type","ref":"v2","text":"text to enter"}',
      '{"action":"key","key":"Enter"}',
      '{"action":"scroll","dy":500}',
      '{"action":"navigate","url":"https://example.com"}',
      '{"action":"done","summary":"what is complete"}',
      '{"action":"ask_human","reason":"why a human must act"}',
      'Use the semantic refs when possible. Do not choose password, payment, checkout, card, one-time-code, or other sensitive fields. If the task requires one, ask_human.',
      'If the task requires text and the target field value is empty, choose type for that field. Clicking a field is only preparation, not completion.',
      'Do not repeat the same click/key/scroll action when the page did not change. Choose the missing next action instead.',
    ].join('\n');
    const promptObservation = {
      ...observation,
      elements: (observation.elements || []).slice(0, 60),
      text: truncate(observation.text || '', 3000),
      screenshotBase64: undefined,
    };
    const user = {
      role: 'user',
      content: `TASK:\n${opts.task}\n\nOBSERVATION:\n${compactJson(promptObservation, 9000)}\n\nReturn the single next action as JSON.`,
    };
    const req = {
      role: opts.role || 'reason',
      privacy: opts.privacy || 'normal',
      json: true,
      temperature: 0.1,
      maxTokens: 700,
      think: false,
      messages: [
        { role: 'system', content: instructions },
        user,
      ],
    };
    const visionModel = opts.visionModel === undefined ? 'llava:latest' : opts.visionModel;
    if (opts.vision !== false && visionModel && this.router.ollama?.has?.(visionModel)) {
      req.model = visionModel;
      user.images = [observation.screenshotBase64];
    } else {
      const provenTextPlanner = this.router?.ollama?.has?.('qwen3:8b') ? 'qwen3:8b' : null;
      if (opts.model || provenTextPlanner) req.model = opts.model || provenTextPlanner;
    }
    const res = await this.router.chat(req);
    try {
      return parseOperatorAction(res.text);
    } catch (firstError) {
      const repair = await this.router.chat({
        role: opts.role || 'reason',
        privacy: opts.privacy || 'normal',
        json: true,
        temperature: 0,
        maxTokens: 320,
        think: false,
        ...(req.model ? { model: req.model } : {}),
        messages: [
          { role: 'system', content: 'Convert the operator reply into exactly one valid JSON browser action. Return JSON only. Allowed actions: click, click_xy, type, key, scroll, navigate, done, ask_human.' },
          { role: 'user', content: `OPERATOR REPLY:\n${truncate(res.text, 4000)}\n\nReturn only the corrected JSON action.` },
        ],
      });
      try {
        return parseOperatorAction(repair.text);
      } catch {
        throw new Error(`${firstError.message}; planner raw output: ${truncate(String(res.text || '').replace(/\s+/g, ' '), 500) || '[empty]'}`);
      }
    }
  }

  #observation(session, screenshot, semantic, run) {
    return {
      url: session.url,
      title: session.title,
      viewport: semantic?.viewport || { width: session.width, height: session.height },
      elements: (semantic?.elements || []).map((element) => ({
        ref: element.ref,
        role: element.role,
        tag: element.tag,
        type: element.type,
        name: element.name,
        text: element.text,
        href: element.href,
        placeholder: element.placeholder,
        value: element.value,
        disabled: element.disabled,
        sensitive: element.sensitive,
        rect: element.rect,
      })),
      text: truncate(semantic?.text || '', 5000),
      recentActions: run.steps.slice(-8).map((step) => ({
        summary: step.summary,
        ok: step.ok,
        error: step.error || null,
        result: step.result ? {
          typedLength: step.result.typedLength,
          ref: step.result.ref,
          x: step.result.point?.x,
          y: step.result.point?.y,
          key: step.result.key,
          dx: step.result.dx,
          dy: step.result.dy,
          url: step.result.url,
        } : null,
      })),
      screenshotBase64: screenshot.dataBase64,
      screenshotSha256: screenshot.sha256,
    };
  }

  #validatePlannedAction(rawAction) {
    const action = { ...(rawAction || {}) };
    if (!action.ref && action.target) action.ref = action.target;
    if (!action.ref && action.element) action.ref = action.element;
    if (action.text === undefined && action.value !== undefined) action.text = action.value;
    if (action.text === undefined && action.content !== undefined) action.text = action.content;
    const kind = String(action?.action || '').trim();
    if (!['click', 'click_xy', 'type', 'key', 'scroll', 'navigate', 'done', 'ask_human'].includes(kind)) {
      throw new Error(`unsupported planner action: ${kind || 'missing'}`);
    }
    if (kind === 'click' && !action.ref) throw new Error('click action requires ref');
    if (kind === 'click_xy' && (!Number.isFinite(Number(action.x)) || !Number.isFinite(Number(action.y)))) throw new Error('click_xy requires numeric x/y');
    if (kind === 'type' && (!action.ref || typeof action.text !== 'string')) throw new Error('type action requires ref and text');
    if (kind === 'key' && !action.key) throw new Error('key action requires key');
    if (kind === 'navigate' && !action.url) throw new Error('navigate action requires url');
    return { ...action, action: kind };
  }

  async #executePlannedAction(session, action) {
    if (action.action === 'click') return this.click(session.id, { ref: action.ref, actor: 'agent' });
    if (action.action === 'click_xy') return this.click(session.id, { x: action.x, y: action.y, actor: 'agent' });
    if (action.action === 'type') return this.type(session.id, { ref: action.ref, text: action.text, actor: 'agent' });
    if (action.action === 'key') return this.key(session.id, { key: action.key, actor: 'agent' });
    if (action.action === 'scroll') return this.scroll(session.id, { dx: action.dx || 0, dy: action.dy || 500, actor: 'agent' });
    if (action.action === 'navigate') return this.navigate(session.id, action.url, { actor: 'agent' });
    throw new Error(`terminal action cannot be executed: ${action.action}`);
  }

  async runTask(sessionId, opts = {}) {
    const session = this.#live(sessionId);
    this.#requireInteractionConsent(session);
    if (session.running) throw new Error('This Skydive session is already running a task');
    const task = String(opts.task || '').trim();
    if (!task) throw new Error('runTask requires a task');
    const maxSteps = Math.max(1, Math.min(16, Number(opts.maxSteps) || 8));
    const run = {
      id: newId('skyrun'),
      task,
      status: 'running',
      createdAt: nowIso(),
      completedAt: null,
      steps: [],
      summary: null,
    };
    session.runs.push(run);
    session.running = true;
    this.bus?.publish('skydive.run', { sessionId, run });
    try {
      for (let index = 0; index < maxSteps; index += 1) {
        const screenshot = await this.screenshot(sessionId, { actor: 'agent' });
        const semantic = await this.extract(sessionId, { actor: 'agent' });
        const observation = this.#observation(session, screenshot, semantic, run);
        const completionSignal = inferCompletionSignal(task);
        if (completionSignal && String(observation.text || '').includes(completionSignal)) {
          const step = {
            index,
            planned: { action: 'done', summary: completionSignal },
            startedAt: nowIso(),
            fingerprint: 'goal-check',
            summary: `done: ${truncate(completionSignal, 120)}`,
            result: { ok: true, verifier: 'deterministic-page-text' },
          };
          run.steps.push(step);
          run.status = 'completed';
          run.summary = completionSignal;
          run.completedAt = nowIso();
          this.bus?.publish('skydive.run', { sessionId, run });
          return { ...run, session: this.publicSession(session) };
        }
        let planned = null;
        let plannerError = null;
        try {
          const plannedRaw = opts.planner
            ? await opts.planner(observation, { index, run, session: this.publicSession(session) })
            : await this.#defaultPlanner(observation, { ...opts, task });
          planned = this.#validatePlannedAction(typeof plannedRaw === 'string' ? parseOperatorAction(plannedRaw) : plannedRaw);
        } catch (error) {
          plannerError = error;
          const assisted = opts.assist === false ? null : deterministicOperatorAssist(task, observation, run);
          if (!assisted) throw error;
          planned = this.#validatePlannedAction(assisted);
        }
        if (planned.action === 'type' && planned.ref) {
          const target = (observation.elements || []).find((el) => el.ref === planned.ref);
          if (!isEditableSemanticElement(target)) {
            const badRef = planned.ref;
            const assisted = opts.assist === false ? null : deterministicOperatorAssist(task, observation, run);
            if (assisted) {
              planned = this.#validatePlannedAction(assisted);
              plannerError = plannerError || new Error(`planner targeted non-editable ref ${badRef}; deterministic assist repaired the action`);
            } else {
              throw new Error(`Planner targeted non-editable ref ${planned.ref}${target?.name ? ` (${target.name})` : ''}`);
            }
          }
        }
        const fingerprintFor = (action) => JSON.stringify({ action: action.action, ref: action.ref || null, x: action.x || null, y: action.y || null, key: action.key || null, dy: action.dy || null, textSha256: action.text ? sha256(action.text) : null });
        let fingerprint = fingerprintFor(planned);
        const repeats = run.steps.filter((step) => step.fingerprint === fingerprint).length;
        if (repeats >= 2 && !['done', 'ask_human'].includes(planned.action)) {
          const assisted = opts.assist === false ? null : deterministicOperatorAssist(task, observation, run);
          const assistedValid = assisted ? this.#validatePlannedAction(assisted) : null;
          const assistedFingerprint = assistedValid ? fingerprintFor(assistedValid) : null;
          const assistedRepeats = assistedFingerprint ? run.steps.filter((step) => step.fingerprint === assistedFingerprint).length : 0;
          if (assistedValid && assistedFingerprint !== fingerprint && assistedRepeats < 2) {
            planned = assistedValid;
            fingerprint = assistedFingerprint;
          } else {
            run.status = 'failed';
            run.summary = `Planner repeated the same action three times without progress: ${planned.action}${planned.ref ? ` ${planned.ref}` : ''}`;
            run.completedAt = nowIso();
            this.bus?.publish('skydive.run', { sessionId, run });
            return { ...run, session: this.publicSession(session) };
          }
        }
        const step = {
          index,
          planned: { ...planned, text: planned.text ? `[${planned.text.length} chars]` : undefined },
          startedAt: nowIso(),
          fingerprint,
          plannerError: plannerError ? truncate(plannerError.message, 240) : undefined,
          summary: `${planned.action}${planned.ref ? ` ${planned.ref}` : ''}`,
        };
        if (planned.action === 'done') {
          step.result = { ok: true };
          step.summary = `done: ${truncate(planned.summary || 'task complete', 120)}`;
          run.steps.push(step);
          run.status = 'completed';
          run.summary = String(planned.summary || 'task complete');
          run.completedAt = nowIso();
          this.bus?.publish('skydive.run', { sessionId, run });
          return { ...run, session: this.publicSession(session) };
        }
        if (planned.action === 'ask_human') {
          step.result = this.#humanBlock(session, 'agent_request', String(planned.reason || 'The visual agent asked for human help.'), { task });
          step.summary = `ask_human: ${truncate(planned.reason || 'help needed', 120)}`;
          run.steps.push(step);
          run.status = 'needs_human';
          run.summary = step.result.reason;
          run.completedAt = nowIso();
          this.bus?.publish('skydive.run', { sessionId, run });
          return { ...run, session: this.publicSession(session) };
        }
        try {
          const result = await this.#executePlannedAction(session, planned);
          step.result = { ...result, semantic: undefined };
          step.ok = result.ok !== false;
          if (result.needsHuman) {
            run.status = 'needs_human';
            run.summary = result.reason;
            run.steps.push(step);
            run.completedAt = nowIso();
            return { ...run, session: this.publicSession(session) };
          }
        } catch (error) {
          step.ok = false;
          step.error = errorMessage(error);
          run.status = 'failed';
          run.summary = step.error;
          run.steps.push(step);
          run.completedAt = nowIso();
          throw error;
        }
        step.finishedAt = nowIso();
        run.steps.push(step);
        this.bus?.publish('skydive.run_step', { sessionId, runId: run.id, step });
        await sleep(Math.max(100, Number(opts.stepDelayMs) || 450));
      }
      run.status = 'max_steps';
      run.summary = `Reached ${maxSteps} steps before completion`;
      run.completedAt = nowIso();
      return { ...run, session: this.publicSession(session) };
    } catch (error) {
      if (run.status === 'running') {
        run.status = 'failed';
        run.summary = errorMessage(error);
        run.completedAt = nowIso();
      }
      this.bus?.publish('skydive.run', { sessionId, run });
      throw error;
    } finally {
      session.running = false;
    }
  }

  resolveHumanStep(sessionId, stepId, resolution = 'completed') {
    const session = this.#session(sessionId);
    const step = session.humanSteps.find((item) => item.id === stepId);
    if (!step) throw new Error(`Skydive human step not found: ${stepId}`);
    step.status = resolution;
    step.resolvedAt = nowIso();
    this.#record(session, 'human_step_resolved', { stepId, resolution }, { actor: 'operator' });
    return step;
  }

  async exportSession(sessionId) {
    const session = this.#session(sessionId);
    const manifest = {
      exportedAt: nowIso(),
      product: 'Vaughn Skydive Visual Operator',
      session: this.publicSession(session),
      semantic: session.lastSemantic ? { ...session.lastSemantic, text: truncate(session.lastSemantic.text || '', 4000) } : null,
      actions: session.actions,
      runs: session.runs,
      frames: session.frames,
    };
    const entries = [
      { name: 'manifest.json', data: JSON.stringify(manifest, null, 2) },
      { name: 'actions.jsonl', data: session.actions.map((entry) => JSON.stringify(entry)).join('\n') + '\n' },
    ];
    for (const frame of session.frames) {
      const abs = path.join(this.rootDir, frame.file);
      if (fs.existsSync(abs)) entries.push({ name: `frames/${path.basename(frame.file)}`, data: fs.readFileSync(abs) });
    }
    const zip = buildStoredZip(entries);
    return {
      sessionId,
      exportedAt: manifest.exportedAt,
      bytes: zip.length,
      sha256: sha256(zip),
      zipBase64: zip.toString('base64'),
      manifest,
    };
  }

  async stop(sessionId, { actor = 'operator' } = {}) {
    const session = this.#session(sessionId);
    if (session.status !== 'running') return this.publicSession(session);
    this.#record(session, 'stop', {}, { actor });
    try { session.cdp?.close(); } catch { /* ignore */ }
    try { session.proc?.kill(); } catch { /* ignore */ }
    await sleep(180);
    session.status = 'stopped';
    session.closedAt = nowIso();
    this.ledger?.append('skydive.stop', { sessionId }, 'skydive');
    this.bus?.publish('skydive.session', this.publicSession(session));
    return this.publicSession(session);
  }

  async closeAll() {
    for (const session of [...this.sessions.values()]) {
      if (session.status === 'running') await this.stop(session.id).catch(() => null);
    }
  }
}
