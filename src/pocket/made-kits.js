// Made Kits: AI-authored Pocket micro-app validator (lint, check, dry_run, secrets)
// and versioned rollback persisted via made_kits + pocket_app_versions.
import vm from 'node:vm';
import { newId, nowIso } from '../core/util.js';
import { runSandboxedJs } from '../core/sandbox-js.js';
import { redactSecrets } from '../guard/sentinel.js';

const BANNED_APIS = [
  { pattern: /\brequire\s*\(\s*['"](?:node:)?(?:fs|child_process|net|http|https|dgram|cluster|worker_threads|vm)['"]\s*\)/g, reason: 'disallowed Node built-in import' },
  { pattern: /\bimport\s+[^;]*['"](?:node:)?(?:fs|child_process|net|http|https|dgram|cluster|worker_threads|vm)['"]/g, reason: 'disallowed Node built-in import' },
  { pattern: /\bprocess\s*\.\s*(?:exit|kill|env|binding|dlopen)\b/g, reason: 'disallowed process API' },
  { pattern: /\b(?:eval|Function)\s*\(/g, reason: 'dynamic code evaluation disallowed' },
  { pattern: /169\.254\.169\.254/g, reason: 'cloud metadata IP disallowed' },
  { pattern: /<\s*script[^>]*src\s*=\s*['"]https?:/gi, reason: 'external script tag disallowed' },
];

const EXTRA_SECRET_PATTERNS = [
  /\b(?:sk_live|pk_live|rk_live)_[A-Za-z0-9]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

export class MadeKits {
  constructor({ store, ledger = null, bus = null } = {}) {
    if (!store) throw new Error('MadeKits requires store');
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
  }

  lint(code) {
    const src = String(code || '');
    const errors = [];
    const warnings = [];

    if (!src.trim()) errors.push('code is empty');
    if (src.length > 256 * 1024) errors.push('code exceeds 256 KiB limit');

    // Static JS syntax check (wrap in async/module-safe check or vm.Script)
    const normalized = src.replace(/\bexport\s+default\s+/g, 'const __default = ').replace(/\bexport\s+/g, '');
    try {
      new vm.Script(normalized, { filename: 'made-kit.js' });
    } catch (err) {
      errors.push(`syntax error: ${err.message}`);
    }

    for (const rule of BANNED_APIS) {
      rule.pattern.lastIndex = 0;
      if (rule.pattern.test(src)) {
        errors.push(`security lint failed: ${rule.reason}`);
      }
    }

    if (!/\breduce\b/.test(src) && !/\bhandler\b/.test(src)) {
      warnings.push('no reduce(state, action) or handler function detected');
    }
    return { ok: errors.length === 0, errors, warnings };
  }

  secrets(code) {
    const src = String(code || '');
    const findings = [];
    const redacted = redactSecrets(src);
    if (redacted !== src) {
      findings.push({ kind: 'sentinel_secret', detail: 'Secret/API key/token pattern detected by Sentinel' });
    }
    for (const re of EXTRA_SECRET_PATTERNS) {
      re.lastIndex = 0;
      const m = src.match(re);
      if (m) findings.push({ kind: 'credential_literal', detail: `Matched sensitive token (${m[0].slice(0, 12)}...)` });
    }
    return { ok: findings.length === 0, findings };
  }

  check(code) {
    const lintRes = this.lint(code);
    const secRes = this.secrets(code);
    const src = String(code || '');
    const hasInitialState = /\binitialState\b/.test(src);
    const hasReduce = /\breduce\b/.test(src);
    const hasRender = /\brender\b/.test(src);
    const checks = { hasInitialState, hasReduce, hasRender };
    const missing = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
    return {
      ok: lintRes.ok && secRes.ok && hasReduce,
      lint: lintRes,
      secrets: secRes,
      checks,
      missing,
    };
  }

  async dryRun(code, { state = null, action = { type: 'ping' }, timeoutMs = 5000 } = {}) {
    const checkRes = this.check(code);
    if (!checkRes.lint.ok || !checkRes.secrets.ok) {
      return { ok: false, phase: 'static_check', check: checkRes };
    }
    const normalized = String(code || '')
      .replace(/\bexport\s+default\s+/g, 'const __default = ')
      .replace(/\bexport\s+(?=(?:function|async\s+function|const|let|var|class)\b)/g, '');
    const runner = `
${normalized}
const __init = typeof initialState !== 'undefined' ? initialState : {};
const __inState = ${JSON.stringify(state)} ?? __init;
const __action = ${JSON.stringify(action)};
const __next = typeof reduce === 'function' ? await reduce(__inState, __action) : __inState;
const __html = typeof render === 'function' ? render(__next) : '';
console.log(JSON.stringify({ state: __next, html: String(__html).slice(0, 4000) }));
`;
    const res = await runSandboxedJs(runner, { timeoutMs });
    if (res.exitCode !== 0 || res.timedOut) {
      return { ok: false, phase: 'sandbox', ...res };
    }
    let parsed = null;
    try { parsed = JSON.parse(res.stdout.trim().split(/\r?\n/).pop()); } catch { /* ignore */ }
    return { ok: Boolean(parsed), phase: 'done', result: parsed, stdout: res.stdout, stderr: res.stderr };
  }

  #versionKey(id) {
    return `made:${id}`;
  }

  create({ id = newId('mk'), name, code }) {
    if (!name) throw new Error('MadeKit name is required');
    const checkRes = this.check(code);
    if (!checkRes.ok) {
      const reasons = [...checkRes.lint.errors, ...checkRes.secrets.findings.map((f) => f.detail)];
      if (!checkRes.checks.hasReduce) reasons.push('missing reduce(state, action) function');
      throw new Error(`MadeKit validation failed: ${reasons.join('; ')}`);
    }
    const now = nowIso();
    this.store.tx(() => {
      this.store.run(
        'INSERT INTO made_kits (id, name, code, lint_json, version, created) VALUES (?, ?, ?, ?, 1, ?)',
        id, name, String(code), checkRes, now,
      );
      this.store.run(
        'INSERT INTO pocket_app_versions (id, code, version, state_json, created) VALUES (?, ?, ?, ?, ?)',
        newId('pkv'), this.#versionKey(id), 1, { name, code: String(code), lint: checkRes }, now,
      );
    });
    this.ledger?.append('made_kit.create', { id, name, version: 1 }, 'pocket');
    return this.get(id);
  }

  update(id, code, { name = null } = {}) {
    const existing = this.get(id);
    if (!existing) throw new Error(`MadeKit ${id} not found`);
    const checkRes = this.check(code);
    if (!checkRes.ok) {
      const reasons = [...checkRes.lint.errors, ...checkRes.secrets.findings.map((f) => f.detail)];
      if (!checkRes.checks.hasReduce) reasons.push('missing reduce(state, action) function');
      throw new Error(`MadeKit validation failed: ${reasons.join('; ')}`);
    }
    const nextVersion = existing.version + 1;
    const nextName = name || existing.name;
    const now = nowIso();
    this.store.tx(() => {
      this.store.run(
        'UPDATE made_kits SET name = ?, code = ?, lint_json = ?, version = ? WHERE id = ?',
        nextName, String(code), checkRes, nextVersion, id,
      );
      this.store.run(
        'INSERT INTO pocket_app_versions (id, code, version, state_json, created) VALUES (?, ?, ?, ?, ?)',
        newId('pkv'), this.#versionKey(id), nextVersion, { name: nextName, code: String(code), lint: checkRes }, now,
      );
    });
    this.ledger?.append('made_kit.update', { id, name: nextName, version: nextVersion }, 'pocket');
    return this.get(id);
  }

  rollback(id, targetVersion) {
    const existing = this.get(id);
    if (!existing) throw new Error(`MadeKit ${id} not found`);
    const ver = this.store.get(
      'SELECT * FROM pocket_app_versions WHERE code = ? AND version = ?',
      this.#versionKey(id), Number(targetVersion),
    );
    if (!ver) throw new Error(`MadeKit ${id} version ${targetVersion} not found`);
    const snap = JSON.parse(ver.state_json || '{}');
    const nextVersion = existing.version + 1;
    const now = nowIso();
    this.store.tx(() => {
      this.store.run(
        'UPDATE made_kits SET name = ?, code = ?, lint_json = ?, version = ? WHERE id = ?',
        snap.name || existing.name, snap.code, snap.lint || {}, nextVersion, id,
      );
      this.store.run(
        'INSERT INTO pocket_app_versions (id, code, version, state_json, created) VALUES (?, ?, ?, ?, ?)',
        newId('pkv'), this.#versionKey(id), nextVersion, { ...snap, rolledBackFrom: Number(targetVersion) }, now,
      );
    });
    this.ledger?.append('made_kit.rollback', { id, targetVersion: Number(targetVersion), newVersion: nextVersion }, 'pocket');
    return this.get(id);
  }

  get(id) {
    const row = this.store.get('SELECT * FROM made_kits WHERE id = ? OR name = ?', id, id);
    if (!row) return null;
    return { ...row, lint: JSON.parse(row.lint_json || '{}') };
  }

  list() {
    return this.store.all('SELECT * FROM made_kits ORDER BY created DESC')
      .map((r) => ({ ...r, lint: JSON.parse(r.lint_json || '{}') }));
  }

  versions(id) {
    return this.store.all('SELECT * FROM pocket_app_versions WHERE code = ? ORDER BY version DESC', this.#versionKey(id))
      .map((r) => ({ ...r, snapshot: JSON.parse(r.state_json || '{}') }));
  }
}
