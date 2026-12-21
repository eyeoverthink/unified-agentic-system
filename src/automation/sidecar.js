// Automation-skill-compatible sidecar.json import/export.
// ALWAYS defaults newly created automations to enabled: false.
import fs from 'node:fs';
import { parseCronSpec } from './scheduler.js';

const FORBIDDEN_WILDCARD_GRANTS = [
  /^command\(\*\)$/i,
  /^read_file\(\*\)$/i,
  /^read_file\(\/\)$/i,
  /^write_file\(\*\)$/i,
  /^mcp\(\*\)$/i,
  /^read_url\(\*\)$/i,
  /^allow\(.*\)$/i,
];

const VALID_GRANT_RE = /^(command|mcp|read_file|write_file|read_url)\([^)]+\)$/;

export function validateAccessGrants(grants) {
  const errs = [];
  if (grants === undefined) return errs;
  if (!Array.isArray(grants)) return ['agent_permissions.access_grants must be an array'];
  for (const g of grants) {
    const s = String(g ?? '').trim();
    if (!s) { errs.push('empty access_grant entry'); continue; }
    if (FORBIDDEN_WILDCARD_GRANTS.some((re) => re.test(s))) {
      errs.push(`overly generic wildcard grant forbidden: ${s}`);
      continue;
    }
    if (!VALID_GRANT_RE.test(s)) {
      errs.push(`invalid access_grant syntax: ${s}`);
    }
  }
  return errs;
}

export function parseSidecarArgs(args) {
  if (!Array.isArray(args) || args.length < 5) {
    throw new Error('sidecar args must be ["CRON_TZ=<zone> <cron>", ..., "agentapi", "new-conversation", "--", "<prompt>"]');
  }
  const cronExpr = String(args[0] || '');
  const parsedCron = parseCronSpec(cronExpr);

  let idx = 1;
  let reuseConversation = false;
  if (args[idx] === '--reuse-conversation') {
    reuseConversation = true;
    idx++;
  }
  if (args[idx] !== 'agentapi' || args[idx + 1] !== 'new-conversation') {
    throw new Error('sidecar args must include positional "agentapi", "new-conversation"');
  }
  idx += 2;

  let model = null;
  if (typeof args[idx] === 'string' && args[idx].startsWith('--model=')) {
    model = args[idx].slice(8);
    idx++;
  }

  if (args[idx] !== '--') {
    throw new Error('sidecar args must include "--" immediately before the prompt');
  }
  const prompt = String(args[idx + 1] ?? '');
  if (!prompt.trim()) {
    throw new Error('sidecar prompt after "--" cannot be empty');
  }

  return {
    cronExpr,
    cron: parsedCron.cron,
    tz: parsedCron.tz,
    reuseConversation,
    model,
    prompt,
    commandString: args.slice(1).join(' '),
  };
}

export function validateSidecar(sidecar) {
  const errs = [];
  if (!sidecar || typeof sidecar !== 'object' || Array.isArray(sidecar)) {
    return { ok: false, errors: ['sidecar.json must be an object'], parsed: null };
  }
  if (sidecar.builtin !== 'schedule') {
    errs.push(`builtin must be "schedule" (got ${JSON.stringify(sidecar.builtin)})`);
  }
  if (!['always', 'on-failure', 'never'].includes(sidecar.restart_policy)) {
    errs.push(`restart_policy must be "always" | "on-failure" | "never" (got ${JSON.stringify(sidecar.restart_policy)})`);
  }
  if (!sidecar.display_name || typeof sidecar.display_name !== 'string') {
    errs.push('display_name is required');
  }
  let parsedArgs = null;
  try {
    parsedArgs = parseSidecarArgs(sidecar.args);
  } catch (e) {
    errs.push(e.message);
  }
  if (sidecar.agent_permissions !== undefined) {
    if (!sidecar.agent_permissions || typeof sidecar.agent_permissions !== 'object') {
      errs.push('agent_permissions must be an object');
    } else {
      errs.push(...validateAccessGrants(sidecar.agent_permissions.access_grants));
    }
  }
  return { ok: errs.length === 0, errors: errs, parsed: parsedArgs };
}

/**
 * Import a sidecar.json object or file path into RoutineScheduler.
 * ALWAYS forces enabled: false on newly created automations.
 */
export function importSidecar(sidecarOrPath, { scheduler, sidecarId = null, agentId = 'lumen' } = {}) {
  const raw = typeof sidecarOrPath === 'string'
    ? JSON.parse(fs.readFileSync(sidecarOrPath, 'utf8'))
    : sidecarOrPath;

  const check = validateSidecar(raw);
  if (!check.ok) {
    throw new Error(`Invalid sidecar.json: ${check.errors.join('; ')}`);
  }

  const parsed = check.parsed;
  const sid = sidecarId || raw.id || raw.display_name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const storedPrompt = parsed.model
    ? `agentapi new-conversation --model=${parsed.model} -- ${parsed.prompt}`
    : `agentapi new-conversation -- ${parsed.prompt}`;

  // Security invariant: newly imported/created automations ALWAYS start disabled
  const routine = scheduler.create({
    name: raw.display_name,
    agentId,
    cron: parsed.cronExpr,
    tz: parsed.tz,
    prompt: storedPrompt,
    reuseConversation: parsed.reuseConversation,
    sidecarId: sid,
    enabled: false,
  });

  return {
    routine,
    sidecarId: sid,
    enabled: false,
    accessGrants: raw.agent_permissions?.access_grants || [],
    validation: check,
  };
}

export function exportSidecar(routine, { accessGrants = [], description = '' } = {}) {
  if (!routine) throw new Error('routine is required');
  const grantErrs = validateAccessGrants(accessGrants);
  if (grantErrs.length) throw new Error(`Invalid access_grants: ${grantErrs.join('; ')}`);

  const tz = routine.tz || 'UTC';
  const cronField = `CRON_TZ=${tz} ${routine.cron}`;
  let promptText = String(routine.prompt || '');
  let model = null;
  let reuse = Boolean(routine.reuse_conversation);

  const m = promptText.match(/^agentapi\s+new-conversation\b([\s\S]*?)\s+--\s+([\s\S]+)$/);
  if (m) {
    if (/--reuse-conversation/.test(m[1])) reuse = true;
    const mm = m[1].match(/--model=([^\s]+)/);
    if (mm) model = mm[1];
    promptText = m[2].trim();
  }

  const args = [cronField];
  if (reuse) args.push('--reuse-conversation');
  args.push('agentapi', 'new-conversation');
  if (model) args.push(`--model=${model}`);
  args.push('--', promptText);

  return {
    builtin: 'schedule',
    args,
    restart_policy: 'always',
    display_name: routine.name,
    description: description || `Runs "${routine.name}" on schedule ${cronField}.`,
    agent_permissions: {
      access_grants: [...accessGrants],
    },
  };
}
