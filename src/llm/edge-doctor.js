// Edge doctor: offline checks of the Firebase AI Logic setup before the first real call.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const REQUIRED = ['VITE_FIREBASE_API_KEY', 'VITE_FIREBASE_PROJECT_ID', 'VITE_FIREBASE_APP_ID', 'VITE_RECAPTCHA_SITE_KEY'];
const PLACEHOLDER = /^YOUR_/;

export function parseEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

export const mask = (v) => (!v ? '(empty)' : v.length <= 8 ? `${v[0]}…` : `${v.slice(0, 4)}…${v.slice(-2)} (${v.length} chars)`);

function newestMtime(dir) {
  let newest = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else newest = Math.max(newest, fs.statSync(p).mtimeMs);
    }
  };
  walk(dir);
  return newest;
}

function distContains(distDir, needle) {
  const assets = path.join(distDir, 'assets');
  if (!fs.existsSync(assets)) return false;
  return fs.readdirSync(assets).filter((f) => f.endsWith('.js')).some((f) => fs.readFileSync(path.join(assets, f), 'utf8').includes(needle));
}

export function edgeDoctor({ root, webDir = path.join(root, 'web'), git = true } = {}) {
  const checks = [];
  const add = (id, level, message, fix) => checks.push({ id, level, message, ...(fix ? { fix } : {}) });
  const envPath = path.join(webDir, '.env.local');

  if (!fs.existsSync(envPath)) {
    add('env-file', 'error', 'web/.env.local does not exist, so the dashboard is built without Firebase config.', 'Copy web/.env.example to web/.env.local and fill it from Firebase console.');
    return { ok: false, configured: false, checks };
  }
  add('env-file', 'ok', 'web/.env.local exists.');
  const env = parseEnv(fs.readFileSync(envPath, 'utf8'));

  const missing = REQUIRED.filter((k) => !env[k] || PLACEHOLDER.test(env[k]));
  if (missing.length) add('required', 'error', `Missing or still placeholder: ${missing.join(', ')}.`, 'Fill these from the Firebase console web-app config and your reCAPTCHA key.');
  else add('required', 'ok', `All required keys are set (${REQUIRED.length}).`);

  const fmt = (key, re, what, level = 'error') => {
    const v = env[key];
    if (!v || PLACEHOLDER.test(v)) return;
    if (re.test(v)) add(`format-${key}`, 'ok', `${key} looks like ${what}: ${mask(v)}.`);
    else add(`format-${key}`, level, `${key} does not look like ${what}: ${mask(v)}.`, `Copy ${key} again from the Firebase console.`);
  };
  fmt('VITE_FIREBASE_API_KEY', /^AIza[0-9A-Za-z_-]{35}$/, 'a Firebase web API key (AIza…, 39 chars)');
  fmt('VITE_FIREBASE_PROJECT_ID', /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, 'a Firebase project ID');
  fmt('VITE_FIREBASE_APP_ID', /^1:\d+:web:[0-9a-f]+$/, 'a Firebase web app ID (1:<number>:web:<hex>)');
  fmt('VITE_RECAPTCHA_SITE_KEY', /^6L[0-9A-Za-z_-]{38}$/, 'a reCAPTCHA site key (6L…, 40 chars)', 'warn');

  const pid = env.VITE_FIREBASE_PROJECT_ID;
  if (pid && !PLACEHOLDER.test(pid) && env.VITE_FIREBASE_AUTH_DOMAIN && !env.VITE_FIREBASE_AUTH_DOMAIN.startsWith(`${pid}.`)) {
    add('auth-domain', 'warn', `VITE_FIREBASE_AUTH_DOMAIN (${env.VITE_FIREBASE_AUTH_DOMAIN}) does not start with ${pid}.`, 'Use the authDomain from the same web-app config.');
  }
  const provider = (env.VITE_APPCHECK_PROVIDER || 'recaptcha-enterprise').toLowerCase();
  if (!['recaptcha-enterprise', 'recaptcha-v3'].includes(provider)) add('appcheck-provider', 'error', `VITE_APPCHECK_PROVIDER must be recaptcha-enterprise or recaptcha-v3, not "${provider}".`);
  else add('appcheck-provider', 'ok', `App Check provider: ${provider}.`);

  const cloudModel = env.VITE_CLOUD_MODEL || 'gemini-3.5-flash-lite';
  add('cloud-model', /^gemini-[\w.-]+$/.test(cloudModel) ? 'ok' : 'warn', `Cloud fallback model: ${cloudModel}.`);

  if (git && root) {
    try {
      const tracked = execFileSync('git', ['ls-files', '--error-unmatch', 'web/.env.local'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
      if (tracked) add('git-tracked', 'error', 'web/.env.local is TRACKED by git and would be published with the repo.', 'git rm --cached web/.env.local');
    } catch {
      let ignored = false;
      try { execFileSync('git', ['check-ignore', '-q', 'web/.env.local'], { cwd: root, stdio: 'ignore' }); ignored = true; } catch { /* ignore */ }
      add('git-tracked', ignored ? 'ok' : 'warn', ignored ? 'web/.env.local is git-ignored and untracked.' : 'web/.env.local is untracked.');
    }
  }

  const distDir = path.join(webDir, 'dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    add('build', 'warn', 'web/dist is not built.', 'Build web assets if using Vite bundle.');
  } else {
    const envTime = fs.statSync(envPath).mtimeMs;
    const distTime = newestMtime(distDir);
    if (distTime < envTime) add('build', 'error', 'web/dist predates web/.env.local.', 'Rebuild web/dist.');
    else if (pid && !PLACEHOLDER.test(pid) && !distContains(distDir, pid)) add('build', 'error', `web/dist does not contain project ${pid}.`, 'Rebuild web/dist.');
    else add('build', 'ok', 'Built dashboard matches config.');
  }

  const errors = checks.filter((c) => c.level === 'error').length;
  return { ok: errors === 0, configured: missing.length === 0, checks };
}
