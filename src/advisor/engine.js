// Field Advisor recognition engine: deterministic, dependency-free content recognition and
// field-specific advice. Given text plus the semantic context of the field it lives in, the
// engine recognizes WHAT the content is (paths, URLs, commands, cron, JSON, emails, colors,
// dates, errors, code, intent prose) and produces concrete, honest advice: validation results,
// meaning explanations, danger notes, and actionable suggestions. No LLM is required for
// recognition — advice here is evidence-based, not vibes. Optional model-backed advice for
// prose intents is a separate, explicitly-marked layer.
import fs from 'node:fs';
import path from 'node:path';

const isWin = process.platform === 'win32';

// ---------- recognizers: each returns null or { type, confidence, summary, details, advice[] } ----------

function recognizeCron(text) {
  const t = text.trim();
  if (!/^(@(yearly|annually|monthly|weekly|daily|midnight|hourly|reboot)|(\S+\s+){4}\S+)$/.test(t)) return null;
  if (t.startsWith('@')) {
    const meanings = { '@yearly': 'once a year at midnight January 1', '@annually': 'once a year at midnight January 1', '@monthly': 'once a month at midnight on the 1st', '@weekly': 'weekly at midnight Sunday', '@daily': 'daily at midnight', '@midnight': 'daily at midnight', '@hourly': 'at the start of every hour', '@reboot': 'at system boot' };
    return {
      type: 'cron', confidence: 0.95, summary: `cron shorthand ${t}`,
      details: { expression: t },
      advice: [{ kind: 'meaning', text: `Runs ${meanings[t] || 'on the shorthand schedule'}.` }],
    };
  }
  const parts = t.split(/\s+/);
  if (parts.length !== 5) return null;
  const fieldRe = /^(\*|\?|\d{1,2}(-\d{1,2})?([/,]\d{1,2})*|\*(\/\d{1,2})?|(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|SUN|MON|TUE|WED|THU|FRI|SAT)(-(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC|SUN|MON|TUE|WED|THU|FRI|SAT))?)$/i;
  if (!parts.every((p) => fieldRe.test(p))) return null;
  // validate numeric ranges honestly — a shape match with impossible values is not cron
  const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  const inRange = (field, [lo, hi]) => {
    if (field === '*' || field === '?') return true;
    return field.split(',').every((piece) => {
      const base = piece.split('/')[0];
      if (base === '*') return true;
      const m = base.match(/^(\d+)(?:-(\d+))?$/);
      if (!m) return true; // named months/days already shape-validated
      const a = Number(m[1]);
      const b = m[2] ? Number(m[2]) : a;
      return a >= lo && b <= hi && a <= b;
    });
  };
  if (!parts.every((p, i) => inRange(p, ranges[i]))) return null;
  const [minute, hour, dom, month, dow] = parts;
  const human = [];
  if (minute === '*' && hour === '*') human.push('every minute');
  else if (minute.startsWith('*/')) human.push(`every ${minute.slice(2)} minutes`);
  else if (hour === '*') human.push(`at minute ${minute} of every hour`);
  else human.push(`at ${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`);
  if (dom !== '*' && dom !== '?') human.push(`on day-of-month ${dom}`);
  if (month !== '*') human.push(`in month ${month}`);
  if (dow !== '*' && dow !== '?') human.push(`on day-of-week ${dow}`);
  const advice = [{ kind: 'meaning', text: `Runs ${human.join(' ')}.` }];
  if (minute === '*' && hour === '*') advice.push({ kind: 'warning', text: 'Every-minute schedules can flood the system — the scheduler lane enforces bounds, but consider whether you mean it.' });
  return { type: 'cron', confidence: 0.9, summary: 'cron expression', details: { minute, hour, dom, month, dow }, advice };
}

function recognizeUrl(text, context) {
  const t = text.trim();
  let url;
  try {
    url = new URL(t);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol)) return null;
  if (t !== text.trim() || /\s/.test(t)) return null;
  const advice = [];
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(url.hostname) || url.hostname.endsWith('.localhost');
  if (loopback && /companion|phone|lan|public|remote/i.test(context || '')) {
    advice.push({ kind: 'warning', text: `Loopback address ${url.hostname} is only reachable from this machine — a phone or LAN peer cannot use it. Use the machine's LAN address (or the companion surface's advertised URLs).` });
  } else if (loopback) {
    advice.push({ kind: 'note', text: 'Loopback address — reachable only on this machine. That is the correct default for private surfaces.' });
  }
  if (url.protocol === 'http:' && !loopback) advice.push({ kind: 'warning', text: 'Plain HTTP beyond loopback — credentials and content travel unencrypted.' });
  if (url.port && Number(url.port) < 1024) advice.push({ kind: 'note', text: `Port ${url.port} is a privileged system port on most platforms.` });
  if (/youtube\.com\/(feeds\/videos\.xml|channel|@|c\/)/.test(url.href)) advice.push({ kind: 'action', text: 'This is a YouTube channel reference — the Feeds lane can subscribe to its Atom feed with verified thumbnails.', action: { tool: 'feeds_subscribe', hint: 'subscribe in the Feeds tab' } });
  if (/github\.com\/[^/]+\/[^/]+/.test(url.href)) advice.push({ kind: 'note', text: 'GitHub repository URL — the Absorb lane can capture it, or a git-based deploy target can track a branch of it.' });
  return {
    type: 'url', confidence: 0.95, summary: `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`,
    details: { protocol: url.protocol, host: url.hostname, port: url.port || null, path: url.pathname, loopback },
    advice,
  };
}

function recognizePath(text, context) {
  const t = text.trim();
  const winAbs = /^[A-Za-z]:[\\/]/.test(t);
  const unc = /^\\\\/.test(t);
  const posixAbs = /^\//.test(t);
  const looksRelative = /^\.{1,2}[\\/]/.test(t);
  if (!winAbs && !unc && !posixAbs && !looksRelative) {
    // bare names with path separators inside longer text are weak evidence — only count them
    // in path-flavored fields
    if (/path|dir|folder|file|root|workspace|target|source/i.test(context || '') && /^[\w.-]+([\\/][\w .-]+)+$/.test(t) && !/\s\s/.test(t)) {
      return { type: 'path', confidence: 0.5, summary: `relative path ${t}`, details: { relative: true }, advice: [{ kind: 'note', text: 'Relative path — resolved against the target context. Prefer an absolute path when registering projects or targets.' }] };
    }
    return null;
  }
  if (/\s{2,}/.test(t)) return null;
  const advice = [];
  let exists = null;
  try {
    exists = fs.existsSync(t);
  } catch { /* ignore */ }
  if (exists === true) {
    try {
      const stat = fs.statSync(t);
      advice.push({ kind: 'note', text: stat.isDirectory() ? 'Exists — it is a directory.' : `Exists — a file of ${stat.size} bytes.` });
      if (stat.isDirectory() && fs.existsSync(path.join(t, '.git'))) advice.push({ kind: 'note', text: 'This is a git repository — a git-source deploy target can track a ref of it.' });
      if (stat.isDirectory() && fs.existsSync(path.join(t, 'package.json'))) advice.push({ kind: 'action', text: 'This is a Node project — it can be registered as an Ouroboros project or deploy target with its own test command.', action: { tool: 'ouroboros_register', hint: 'register in the Ouroboros tab' } });
    } catch { /* ignore */ }
  } else if (exists === false) {
    advice.push({ kind: 'warning', text: 'This path does not exist on this machine right now. If you are registering something, check the spelling — or create it first.' });
  }
  if (isWin && posixAbs && !/^\/[a-z]\//i.test(t)) advice.push({ kind: 'note', text: 'POSIX-style absolute path on Windows — valid in some contexts (git-bash, WSL) but not in cmd.exe.' });
  const sensitive = /\\(windows|program files|programdata)\\|\/(etc|usr|sys|proc)(\/|$)/i.test(t);
  if (sensitive) advice.push({ kind: 'warning', text: 'System directory — changes here affect the whole machine. Approval tiers treat these as high-risk.' });
  return {
    type: 'path', confidence: winAbs || unc ? 0.95 : 0.85,
    summary: winAbs || unc ? `Windows path ${t.slice(0, 60)}` : `path ${t.slice(0, 60)}`,
    details: { absolute: winAbs || unc || posixAbs, exists, windows: winAbs || unc },
    advice,
  };
}

function recognizeJson(text) {
  const t = text.trim();
  if (!/^[{[]/.test(t) || t.length < 2) return null;
  try {
    const parsed = JSON.parse(t);
    const keys = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? Object.keys(parsed) : null;
    return {
      type: 'json', confidence: 0.98, summary: Array.isArray(parsed) ? `JSON array (${parsed.length} items)` : `JSON object${keys ? ` (${keys.length} keys)` : ''}`,
      details: { valid: true, keys: keys?.slice(0, 20) },
      advice: [{ kind: 'note', text: 'Valid JSON.' }],
    };
  } catch (err) {
    const posMatch = err.message.match(/position (\d+)/i);
    const advice = [{ kind: 'error', text: `Invalid JSON: ${err.message}` }];
    if (posMatch) {
      const pos = Number(posMatch[1]);
      const around = t.slice(Math.max(0, pos - 20), pos + 20);
      advice.push({ kind: 'note', text: `Near the error: …${around}…` });
    }
    if (/,\s*[}\]]/.test(t)) advice.push({ kind: 'hint', text: 'Trailing comma detected — valid in JavaScript, invalid in JSON.' });
    if (/'[^']*'\s*:/.test(t)) advice.push({ kind: 'hint', text: 'Single-quoted keys/strings are invalid in JSON — use double quotes.' });
    return { type: 'json', confidence: 0.9, summary: 'invalid JSON', details: { valid: false }, advice };
  }
}

function recognizeEmail(text) {
  const t = text.trim();
  if (!/^[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(t)) return null;
  const advice = [];
  const domain = t.split('@')[1];
  if (['gmail.com', 'googlemail.com'].includes(domain)) advice.push({ kind: 'note', text: 'Gmail address — the channels lane can use it through configured email providers; nothing here scrapes or logs in.' });
  if (/example\.(com|org|net)$/.test(domain)) advice.push({ kind: 'warning', text: 'example.* domains are documentation placeholders — mail to them goes nowhere.' });
  return { type: 'email', confidence: 0.95, summary: `email address (${domain})`, details: { domain }, advice };
}

function recognizeShellCommand(text, context) {
  const t = text.trim();
  if (/\n/.test(t) && t.split('\n').length > 3) return null;
  const firstWord = t.split(/\s+/)[0];
  const known = new Set(['node', 'npm', 'npx', 'git', 'python', 'pip', 'cd', 'dir', 'ls', 'rm', 'del', 'copy', 'move', 'mkdir', 'curl', 'wget', 'tar', 'powershell', 'pwsh', 'cmd', 'echo', 'set', 'export', 'ffmpeg', 'ollama']);
  if (!known.has(firstWord)) return null;
  const advice = [];
  if (/\brm\s+-rf\b|\bdel\s+\/[fs]/i.test(t)) advice.push({ kind: 'danger', text: 'Recursive/forced deletion — irreversible. The approval system treats this as high-risk; double-check the target path character by character.' });
  if (/git\s+push\s+.*(--force|-f)\b/.test(t)) advice.push({ kind: 'danger', text: 'Force push rewrites remote history — other lanes and agents may lose work. This fleet forbids it without explicit owner decision.' });
  if (/git\s+reset\s+--hard/.test(t)) advice.push({ kind: 'warning', text: 'git reset --hard discards uncommitted work irreversibly. The deploy lane uses it for rollback — manually, be certain first.' });
  if (/curl[^|]*\|\s*(sh|bash|powershell|pwsh)/i.test(t)) advice.push({ kind: 'danger', text: 'Piping a remote script straight into a shell executes unreviewed code with your privileges. Download first, read it, then decide.' });
  if (/npm\s+(install|i)\s/.test(t) && !/--save-dev|/.test('')) {
    if (!/install|i\s+(-g|--global)/.test(t)) advice.push({ kind: 'note', text: 'Dependency install — prefer versions published at least a week ago; supply-chain attacks are often caught and yanked in the first days.' });
  }
  if (/^git\s+clone/.test(t)) advice.push({ kind: 'note', text: 'Cloning creates a full local copy with history. On this fleet: never commit another lane\'s uncommitted work.' });
  if (/^node\s+--test/.test(t)) advice.push({ kind: 'note', text: 'This is the same verification shape Ouroboros and Deploy use as their judge — a project with this command can be registered directly.' });
  if (advice.length === 0) advice.push({ kind: 'note', text: `Recognized as a ${firstWord} command. The approval-backed terminal binds execution to exact command text.` });
  return { type: 'command', confidence: 0.8, summary: `${firstWord} command`, details: { executable: firstWord }, advice };
}

function recognizeErrorText(text) {
  const t = text;
  const patterns = [
    { re: /TypeError: (.+)/, label: 'TypeError' },
    { re: /ReferenceError: (.+)/, label: 'ReferenceError' },
    { re: /SyntaxError: (.+)/, label: 'SyntaxError' },
    { re: /Error: ENOENT[^\n]*/, label: 'ENOENT' },
    { re: /Error: EPERM[^\n]*/, label: 'EPERM' },
    { re: /AssertionError/, label: 'assertion failure' },
    { re: /Traceback \(most recent call last\)/, label: 'Python traceback' },
    { re: /error CS\d{4}/, label: 'C# compiler error' },
  ];
  const found = [];
  for (const p of patterns) {
    const m = t.match(p.re);
    if (m) found.push({ label: p.label, detail: m[1] || m[0] });
  }
  if (!found.length) return null;
  if (!/\n/.test(t) && found.length === 1 && t.trim().length < 40) return null;
  const advice = [];
  if (found.some((f) => f.label === 'ENOENT')) advice.push({ kind: 'hint', text: 'ENOENT means a file or directory does not exist at the referenced path — check relative-vs-absolute resolution and spelling.' });
  if (found.some((f) => f.label === 'EPERM')) advice.push({ kind: 'hint', text: 'EPERM on Windows often means a file lock — another process (including a spawned child or git auto-gc) holds the path, or a directory is a process working directory.' });
  if (found.some((f) => f.label === 'TypeError')) advice.push({ kind: 'hint', text: 'TypeError usually means a value is null/undefined or not the expected shape — trace the producer, not just the crash site.' });
  if (found.some((f) => f.label === 'assertion failure')) advice.push({ kind: 'action', text: 'A failing assertion is exactly what the Ouroboros loop judges — if this came from a project verification, a mutation causing it would have been rolled back.', action: { tool: 'ouroboros_measure', hint: 'measure in the Ouroboros tab' } });
  return { type: 'error-text', confidence: 0.85, summary: `${found.length} error pattern${found.length === 1 ? '' : 's'} (${found.map((f) => f.label).join(', ')})`, details: { patterns: found }, advice };
}

function recognizeColor(text) {
  const t = text.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(t) || /^#[0-9a-fA-F]{3}$/.test(t)) {
    return { type: 'color', confidence: 0.98, summary: `hex color ${t}`, details: { hex: t }, advice: [{ kind: 'note', text: 'Valid hex color. IDE themes and media graphs accept hex values.' }] };
  }
  if (/^rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*(,\s*[\d.]+\s*)?\)$/.test(t)) {
    return { type: 'color', confidence: 0.95, summary: 'rgb(a) color', details: {}, advice: [{ kind: 'note', text: 'Valid CSS color function.' }] };
  }
  return null;
}

function recognizeDateTime(text) {
  const t = text.trim();
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(t)) return null;
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return { type: 'datetime', confidence: 0.7, summary: 'invalid date', details: {}, advice: [{ kind: 'error', text: 'This looks like a date but does not parse — check month/day ordering and validity.' }] };
  const now = Date.now();
  const diffDays = Math.round((d.getTime() - now) / 86400000);
  const advice = [];
  if (diffDays > 0) advice.push({ kind: 'note', text: `That is ${diffDays} day${diffDays === 1 ? '' : 's'} in the future.` });
  else if (diffDays < -1) advice.push({ kind: 'note', text: `That was ${-diffDays} days ago.` });
  if (!/Z|[+-]\d{2}:?\d{2}/.test(t) && /T| /.test(t)) advice.push({ kind: 'warning', text: 'No timezone on this datetime — it will be interpreted in local time here and possibly differently elsewhere. Signed records in this system use UTC ISO-8601.' });
  return { type: 'datetime', confidence: 0.9, summary: d.toISOString().slice(0, 10), details: { iso: d.toISOString() }, advice };
}

function recognizeIpPort(text, context) {
  const t = text.trim();
  const m = t.match(/^(\d{1,3}\.){3}\d{1,3}(:\d{1,5})?$/);
  if (!m) return null;
  const [hostPart, portPart] = t.split(':');
  const octets = hostPart.split('.').map(Number);
  const advice = [];
  if (octets.some((o) => o > 255)) return { type: 'ip', confidence: 0.9, summary: 'invalid IPv4', details: {}, advice: [{ kind: 'error', text: 'An IPv4 octet exceeds 255 — this address cannot exist.' }] };
  if (octets[0] === 127) advice.push({ kind: 'note', text: 'Loopback — only this machine. Correct default for private surfaces.' });
  if (octets[0] === 0 && octets[1] === 0 && octets[2] === 0 && octets[3] === 0) advice.push({ kind: 'warning', text: '0.0.0.0 binds every interface — including the LAN. This runtime deliberately defaults to loopback; bind wider only with explicit operator intent.' });
  if (octets[0] === 192 && octets[1] === 168 || octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)) advice.push({ kind: 'note', text: 'Private LAN address — reachable within your network, which is exactly what the companion surface uses.' });
  if (portPart) {
    const port = Number(portPart);
    if (port > 65535) advice.push({ kind: 'error', text: 'Port exceeds 65535 — invalid.' });
    else if (port < 1024) advice.push({ kind: 'note', text: `Port ${port} is privileged on most systems.` });
  }
  return { type: 'ip', confidence: 0.92, summary: `IPv4${portPart ? ' with port' : ''}`, details: { octets, port: portPart ? Number(portPart) : null }, advice };
}

function recognizeCode(text) {
  const t = text;
  if (!/\n/.test(t) && t.length < 25) return null;
  const signals = [
    { re: /\b(import|export)\s+.+\s+from\s+['"]/, lang: 'JavaScript/TypeScript (ESM)', weight: 3 },
    { re: /\bfunction\s+\w+\s*\(|=>/, lang: 'JavaScript/TypeScript', weight: 1 },
    { re: /\bdef\s+\w+\s*\(.*\):/, lang: 'Python', weight: 3 },
    { re: /\bfn\s+\w+\s*\(.*\)\s*(->\s*\S+\s*)?{/, lang: 'Rust', weight: 3 },
    { re: /#include\s*<.+>/, lang: 'C/C++', weight: 3 },
    { re: /\bpublic\s+(static\s+)?(class|void|int|String)/, lang: 'Java/C#', weight: 3 },
    { re: /<!DOCTYPE html|<html[\s>]/i, lang: 'HTML', weight: 3 },
    { re: /\bSELECT\s+.+\s+FROM\s+/i, lang: 'SQL', weight: 3 },
  ];
  let best = null;
  let score = 0;
  for (const s of signals) {
    if (s.re.test(t)) { score += s.weight; if (!best || s.weight >= best.weight) best = s; }
  }
  if (!best || score < 2) return null;
  const advice = [];
  if (/eval\s*\(/.test(t)) advice.push({ kind: 'danger', text: 'eval() executes strings as code — a classic injection vector. The sandbox and policy layers in this runtime exist precisely because of patterns like this.' });
  if (/innerHTML\s*=/.test(t) && !/escape|sanitize/i.test(t)) advice.push({ kind: 'warning', text: 'innerHTML assignment without visible escaping — XSS risk if any input is dynamic. This workbench escapes through escapeHtml everywhere.' });
  if (/password|secret|api[_-]?key/i.test(t) && /=\s*['"][\w/+=-]{12,}['"]/.test(t)) advice.push({ kind: 'danger', text: 'This looks like a hardcoded secret. It must not be committed — the vault lane exists for exactly this.' });
  return { type: 'code', confidence: Math.min(0.95, 0.6 + score * 0.1), summary: `${best.lang} code`, details: { language: best.lang }, advice };
}

function recognizePromptIntent(text, context) {
  const t = text.trim();
  if (t.length < 30 || !/\s/.test(t)) return null;
  if (/^(what|how|why|when|can|could|please|build|create|make|write|explain|fix|show|list|help)\b/i.test(t)) {
    return {
      type: 'intent', confidence: 0.6, summary: 'natural-language intent',
      details: {},
      advice: [
        { kind: 'note', text: 'This reads as an instruction or question. In the Intent bar it routes to agents; specific verbs (verify, deploy, measure) map to real lanes with signed evidence.' },
        { kind: 'hint', text: 'Concrete, checkable outcomes work best: "verify X passes" beats "make X better" — the system proves what it can measure.' },
      ],
    };
  }
  return null;
}

const RECOGNIZERS = [recognizeJson, recognizeCron, recognizeUrl, recognizeEmail, recognizeColor, recognizeDateTime, recognizeIpPort, recognizePath, recognizeErrorText, recognizeShellCommand, recognizeCode, recognizePromptIntent];

export function advise({ text, context = '' }) {
  if (typeof text !== 'string' || !text.trim()) return { results: [], summary: 'empty field' };
  const trimmed = text.length > 20000 ? text.slice(0, 20000) : text;
  const results = [];
  for (const recognize of RECOGNIZERS) {
    try {
      const r = recognize(trimmed, context);
      if (r) results.push(r);
    } catch { /* a recognizer failing never breaks the advisor */ }
  }
  results.sort((a, b) => b.confidence - a.confidence);
  const top = results[0] || null;
  // field-declared context sharpens advice: a cron field with non-cron content is a mismatch worth saying
  const declared = /cron|path|dir|url|command|email|json|port|date|color/i.exec(context || '');
  const mismatch = declared && top && !top.type.startsWith(declared[0].toLowerCase()) && !(declared[0].toLowerCase() === 'dir' && top.type === 'path') && !(declared[0].toLowerCase() === 'date' && top.type === 'datetime')
    ? { kind: 'warning', text: `This field is for ${declared[0]} input, but the content recognizes as ${top.type} (${top.summary}).` }
    : null;
  const allAdvice = [
    ...(mismatch ? [mismatch] : []),
    ...results.flatMap((r) => r.advice.map((a) => ({ ...a, from: r.type }))),
  ];
  return {
    results,
    primary: top,
    advice: allAdvice.slice(0, 8),
    truncated: text.length > 20000,
  };
}
