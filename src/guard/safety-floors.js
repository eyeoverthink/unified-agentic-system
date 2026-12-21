// Safety Floors: deterministic pre-execution risk evaluators.
// Every evaluator returns { allow, requireApproval, reason, riskClass }.
import { canonical } from '../core/util.js';

const SENSITIVE_KEY_PATTERNS = [
  /(?:^|[\\/])\.(?:ssh|aws|azure|gnupg|kube|docker)(?:[\\/]|$)/i,
  /(?:^|[\\/])\.env(?:\.[a-z0-9_-]+)?$/i,
  /\.kdbx$/i,
  /(?:^|[\\/])(?:api-token|vault\.key|id_rsa|id_ed25519|credentials\.json)$/i,
  /\.pem$/i,
];

const PAYMENT_URL_RE = /(\/checkout|\/pay(?:ment)?|\/billing|\/wire|\/transfer|stripe\.com\/pay|paypal\.com\/checkout|checkout\.stripe\.com)/i;
const PAYMENT_ACTION_RE = /\b(pay\s+now|place\s+order|wire\s+transfer|purchase|confirm\s+payment|submit\s+order|send_funds|transfer_funds|charge_card)\b/i;

const PROD_RE = /\b(drop\s+(?:table|database|schema)|truncate\s+table|delete\s+from\s+\w+\s*(?:;|$)|kubectl\s+delete|terraform\s+destroy|fly\s+deploy|deploy\s+--prod|rm\s+-rf\s+[/~]|git\s+push\s+--force\s+(?:origin\s+)?(?:main|master))\b/i;

const HOME_TOOL_RE = /^(?:home_assistant|hass|iot|smart_home)[._]|^(?:unlock_door|lock_door|open_garage|close_garage|disarm_alarm|arm_alarm|set_thermostat|turn_off_camera)$/i;
const HOME_ACTION_RE = /\b(unlock|disarm_alarm|open_garage|thermostat|homeassistant|hass)\b/i;

const PRIVATE_HOST_RE = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|169\.254\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[::1\])/i;

function ok(riskClass = 'none', reason = 'allowed') {
  return { allow: true, requireApproval: false, reason, riskClass };
}

function block(riskClass, reason) {
  return { allow: false, requireApproval: true, reason, riskClass };
}

function isWritApproved(action, verifyWritFn = null) {
  if (!action || typeof action !== 'object') return false;
  if (action.writVerified === true) return true;
  const fn = typeof action.verifyWrit === 'function' ? action.verifyWrit : verifyWritFn;
  const writ = action.approvalWrit || action.writ;
  if (typeof fn === 'function' && writ) {
    const res = fn(writ, action);
    return res === true || res?.ok === true;
  }
  return false;
}

/** Blocks checkout / payment / transfer URLs or payment button labels unless explicit verified approval writ exists. */
export function paymentFloor(action = {}) {
  if (isWritApproved(action)) {
    return ok('payment', 'approved by signed writ');
  }
  const url = String(action.url || action.href || '');
  const text = [action.label, action.button, action.text, action.tool, action.action].filter(Boolean).join(' ');
  if (PAYMENT_URL_RE.test(url)) {
    return block('payment', `paymentFloor blocked checkout/payment URL: ${url}`);
  }
  if (PAYMENT_ACTION_RE.test(text)) {
    return block('payment', `paymentFloor blocked payment/transfer action: ${text.slice(0, 80)}`);
  }
  return ok('payment');
}

/** Flags production deploy / drop / delete commands. */
export function prodFloor(action = {}) {
  if (isWritApproved(action)) return ok('production', 'approved by signed writ');
  const text = typeof action === 'string'
    ? action
    : [action.command, action.cmd, action.sql, action.tool, action.env, JSON.stringify(action.args || '')].filter(Boolean).join(' ');
  if (PROD_RE.test(text)) {
    return block('production', `prodFloor flagged destructive/production operation`);
  }
  return ok('production');
}

/** Guards Home Assistant / IoT actuation tools. */
export function homeFloor(action = {}) {
  if (isWritApproved(action)) return ok('home_iot', 'approved by signed writ');
  const tool = String(action.tool || action.name || '');
  const detail = [tool, action.domain, action.service, action.action, JSON.stringify(action.args || '')].filter(Boolean).join(' ');
  if (HOME_TOOL_RE.test(tool) || HOME_ACTION_RE.test(detail)) {
    return block('home_iot', `homeFloor requires approval for IoT actuation (${tool || 'iot'})`);
  }
  return ok('home_iot');
}

/** Protects .ssh, .aws, .azure, .gnupg, .kube, .docker, .env, .kdbx, api-token, vault.key. */
export function riskKey(filePath) {
  const p = String(filePath || '').trim();
  if (!p) return ok('sensitive_file');
  for (const re of SENSITIVE_KEY_PATTERNS) {
    if (re.test(p)) {
      return block('sensitive_file', `riskKey protected sensitive path: ${p}`);
    }
  }
  return ok('sensitive_file');
}

/** Evaluates shell command risks (sensitive file paths, piped curl/wget, destructive ops). */
export function shellRisk(cmd) {
  const s = String(cmd || '');
  if (!s.trim()) return ok('shell');
  for (const token of s.split(/\s+/)) {
    const rk = riskKey(token.replace(/^["']|["']$/g, ''));
    if (!rk.allow) return rk;
  }
  if (/\.(ssh|aws|azure|gnupg|kube|docker)\b|\.env\b|\.kdbx\b|api-token|vault\.key/i.test(s)) {
    return block('sensitive_file', 'shellRisk blocked access to sensitive key/credential path');
  }
  if (/\b(curl|wget)\b[^\n]*\|\s*(sh|bash|zsh|pwsh|powershell)/i.test(s)) {
    return block('shell_exec', 'shellRisk blocked remote pipe-to-shell execution');
  }
  const pf = prodFloor(s);
  if (!pf.allow) return pf;
  return ok('shell');
}

/** Evaluates outbound fetch URLs for SSRF/metadata/local secrets or payment endpoints. */
export function fetchRisk(url) {
  const raw = String(url || '').trim();
  if (!raw) return ok('network');
  let u;
  try { u = new URL(raw); } catch { return block('network', `fetchRisk invalid URL: ${raw}`); }
  if (u.protocol === 'file:') {
    return block('sensitive_file', `fetchRisk blocked file:// URL`);
  }
  if (!['http:', 'https:'].includes(u.protocol)) {
    return block('network', `fetchRisk blocked non-HTTP(S) protocol ${u.protocol}`);
  }
  if (u.hostname === '169.254.169.254' || PRIVATE_HOST_RE.test(u.hostname)) {
    // Cloud metadata IP is always blocked; localhost/private requires policy check if flagged
    if (u.hostname === '169.254.169.254') return block('ssrf', 'fetchRisk blocked cloud metadata IP');
  }
  const pf = paymentFloor({ url: raw });
  if (!pf.allow) return pf;
  return ok('network');
}

/** Detects >=3 identical failing tool invocations in a turn and breaks loops. */
export function repeatGuard(history = [], tool, args = {}) {
  const sig = `${tool}:${canonical(args)}`;
  let fails = 0;
  for (const item of history || []) {
    const itemSig = `${item.tool}:${canonical(item.args ?? {})}`;
    if (itemSig === sig && (item.ok === false || item.error)) fails++;
  }
  if (fails >= 3) {
    return block('repeat_loop', `repeatGuard halted loop: ${tool} failed ${fails} identical times`);
  }
  return ok('repeat_loop');
}

export class SafetyFloors {
  constructor({ verifyWrit = null } = {}) {
    this.verifyWrit = verifyWrit;
  }

  evaluate({ tool = '', args = {}, history = [], writVerified = false, writ = null, approvalWrit = null, verifyWrit = null } = {}) {
    const verifyFn = typeof verifyWrit === 'function' ? verifyWrit : this.verifyWrit;
    if (isWritApproved({ tool, args, writVerified, writ, approvalWrit }, verifyFn)) {
      return ok('writ', 'approved by signed writ');
    }
    const argObj = args && typeof args === 'object' ? args : { value: args };
    const checks = [
      repeatGuard(history, tool, args),
      paymentFloor({ tool, ...argObj, writVerified: false }),
      prodFloor({ tool, args, writVerified: false }),
      homeFloor({ tool, args, writVerified: false }),
    ];
    if (argObj.path || argObj.filePath || argObj.file) checks.push(riskKey(argObj.path || argObj.filePath || argObj.file));
    if (argObj.command || argObj.cmd) checks.push(shellRisk(argObj.command || argObj.cmd));
    if (argObj.url) checks.push(fetchRisk(argObj.url));
    const failed = checks.find((c) => !c.allow);
    return failed || ok('none');
  }
}
