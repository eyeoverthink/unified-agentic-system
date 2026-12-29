// Human-in-the-loop approvals with signed single-use writs.
// When an agent wants an approval-class tool, the call is parked as a pending approval.
// A human approves -> the agency mints a writ bound to (tool, sha256(args)), valid 10 minutes, usable once.
// The tool executor refuses approval-class calls without a valid, unconsumed writ.
import { posix as posixPath } from 'node:path';

import { newId, nowIso, sha256, canonical } from '../core/util.js';

const WRIT_TTL_MS = 10 * 60 * 1000;
const WORKSPACE_WRITE_TOOLS = new Set(['write', 'fs_write', 'edit', 'apply_patch', 'notebook_edit']);
const EXEC_GRANT_TOOLS = new Set(['exec', 'shell']);
const GRANT_SCOPES = new Set(['tool', 'workspace-write', 'exec']);

function shellCommandCovered(command, prefixes) {
  const cmd = String(command || '').trim().toLowerCase();
  if (!cmd || !Array.isArray(prefixes) || !prefixes.length) return false;
  return prefixes.some((raw) => {
    const prefix = String(raw || '').trim().toLowerCase();
    if (!prefix) return false;
    if (cmd !== prefix && !cmd.startsWith(`${prefix} `)) return false;
    const rest = cmd.slice(prefix.length);
    // Prefix consent is deliberately conservative: shell composition or substitution is not covered.
    return !/[;&|<>\n\r`]|\$\(/.test(rest);
  });
}

function normalizeConsentPath(value) {
  const raw = String(value || '').trim().replaceAll('\\', '/');
  if (!raw) return "";
  const normalized = posixPath.normalize(raw).replace(/^[.][/]/, '');
  return normalized === '.' ? '' : normalized;
}

function pathCovered(args, prefixes) {
  if (!Array.isArray(prefixes) || !prefixes.length) return true;
  const rel = normalizeConsentPath(args?.path || args?.filePath || args?.file);
  if (!rel || rel === '..' || rel.startsWith('../')) return false;
  return prefixes.some((raw) => {
    // a full path is matched as a full path; anything else is relative to the workspace
    let prefix = normalizeConsentPath(raw);
    if (!rel.startsWith('/')) prefix = prefix.replace(/^[/]+/, '');
    if (prefix === '/') return false;
    while (prefix.length > 1 && prefix.endsWith('/')) prefix = prefix.slice(0, -1);
    return prefix && prefix !== '..' && !prefix.startsWith('../') && (rel === prefix || rel.startsWith(`${prefix}/`));
  });
}


export class Approvals {
  constructor({ store, keyring, ledger, bus }) {
    this.store = store;
    this.keyring = keyring;
    this.ledger = ledger;
    this.bus = bus;
    this.waiters = new Map(); // approvalId -> [resolve]
  }

  request({ missionId = null, taskId = null, agentId = null, tool, args, reason = '' }) {
    const id = newId('ap');
    const normalizedArgs = args ?? {};
    this.store.run('INSERT INTO approvals (id, mission_id, task_id, agent_id, tool, args, reason, status, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, missionId, taskId, agentId, tool, JSON.stringify(normalizedArgs), String(reason).slice(0, 1000), 'pending', nowIso());
    this.ledger.append('approval.request', { id, tool, agentId, missionId, argsHash: sha256(canonical(normalizedArgs)) }, agentId || 'agency');
    this.bus?.publish('approval.request', { id, tool, agentId, missionId, args: normalizedArgs, reason });
    return id;
  }

  get(id) {
    const r = this.store.get('SELECT * FROM approvals WHERE id = ?', id);
    return r ? { ...r, args: JSON.parse(r.args) } : null;
  }

  list(status = 'pending', limit = 100) {
    return this.store.all(`SELECT * FROM approvals WHERE (? IS NULL OR status = ?) ORDER BY created DESC LIMIT ${Math.min(500, limit | 0)}`, status, status)
      .map((r) => ({ ...r, args: JSON.parse(r.args) }));
  }

  /** Decide an approval. Approving returns a signed writ. */
  decide(id, approve, by = 'operator') {
    const ap = this.get(id);
    if (!ap) throw new Error(`approval ${id} not found`);
    if (ap.status !== 'pending') throw new Error(`approval ${id} already ${ap.status}`);
    const status = approve ? 'approved' : 'denied';
    this.store.run('UPDATE approvals SET status = ?, decided = ?, decided_by = ? WHERE id = ?', status, nowIso(), by, id);
    let writ = null;
    if (approve) writ = this.mintWrit(ap);
    this.ledger.append('approval.decide', { id, status, by, writ: writ?.id ?? null }, by);
    this.bus?.publish('approval.decide', { id, status });
    for (const resolve of this.waiters.get(id) || []) resolve({ status, writ });
    this.waiters.delete(id);
    return { status, writ };
  }

  /** Resolve when the approval is decided (used by agents that park mid-task). */
  wait(id, timeoutMs = 0) {
    const ap = this.get(id);
    if (ap && ap.status !== 'pending') {
      return Promise.resolve({ status: ap.status, writ: ap.status === 'approved' ? this.#writFor(id) : null });
    }
    return new Promise((resolve) => {
      const list = this.waiters.get(id) || [];
      list.push(resolve);
      this.waiters.set(id, list);
      if (timeoutMs > 0) setTimeout(() => resolve({ status: 'timeout', writ: null }), timeoutMs);
    });
  }

  mintWrit(ap) {
    const writ = {
      id: newId('writ'), approvalId: ap.id, tool: ap.tool, argsHash: sha256(canonical(ap.args)),
      issued: Date.now(), expires: Date.now() + WRIT_TTL_MS, nonce: newId(),
    };
    writ.sig = this.keyring.get('agency').sign(writ);
    this.store.kvSet(`writ:${ap.id}`, writ);
    return writ;
  }

  #writFor(approvalId) { return this.store.kvGet(`writ:${approvalId}`); }

  /** Verify and consume a writ for an exact tool call. Returns { ok, reason }. */
  consume(writ, tool, args) {
    if (!writ) return { ok: false, reason: 'no writ' };
    const { sig, ...body } = writ;
    if (!this.keyring.get('agency').verify(body, sig)) return { ok: false, reason: 'writ signature invalid' };
    if (Date.now() > writ.expires) return { ok: false, reason: 'writ expired' };
    if (writ.tool !== tool) return { ok: false, reason: 'writ is for a different tool' };
    if (writ.argsHash !== sha256(canonical(args ?? {}))) return { ok: false, reason: 'arguments differ from what was approved' };
    const usedKey = `writ-used:${writ.id}`;
    if (this.store.kvGet(usedKey)) return { ok: false, reason: 'writ already used' };
    this.store.kvSet(usedKey, { at: nowIso() });
    this.store.run("UPDATE approvals SET status = 'consumed' WHERE id = ?", writ.approvalId);
    this.ledger.append('writ.consume', { writ: writ.id, tool }, 'agency');
    return { ok: true };
  }

  #grantPayload(grant) {
    return {
      id: grant.id,
      scope: grant.scope,
      tool: grant.tool || null,
      category: grant.category || null,
      constraints: grant.constraints || {},
      maxUses: grant.maxUses,
      uses: grant.uses,
      expiresAt: grant.expiresAt,
      status: grant.status,
      reason: grant.reason || '',
      createdBy: grant.createdBy || 'operator',
      created: grant.created,
      revoked: grant.revoked || null,
    };
  }

  #signGrant(grant) {
    return this.keyring.get('agency').sign(this.#grantPayload(grant));
  }

  #verifyGrant(grant) {
    if (!grant?.signature) return false;
    return this.keyring.get('agency').verify(this.#grantPayload(grant), grant.signature);
  }

  #rowToGrant(row) {
    if (!row) return null;
    let constraints = {};
    try { constraints = JSON.parse(row.constraints_json || '{}'); } catch { constraints = {}; }
    return {
      id: row.id,
      scope: row.scope,
      tool: row.tool,
      category: row.category,
      constraints,
      maxUses: row.max_uses,
      uses: row.uses,
      expiresAt: row.expires_at,
      status: row.status,
      reason: row.reason || '',
      createdBy: row.created_by || 'operator',
      signature: row.signature,
      created: row.created,
      revoked: row.revoked || null,
    };
  }

  #publicGrant(grant) {
    if (!grant) return null;
    return {
      id: grant.id,
      scope: grant.scope,
      tool: grant.tool,
      category: grant.category,
      constraints: grant.constraints,
      maxUses: grant.maxUses,
      uses: grant.uses,
      remainingUses: Math.max(0, grant.maxUses - grant.uses),
      expiresAt: grant.expiresAt,
      status: grant.status,
      reason: grant.reason,
      createdBy: grant.createdBy,
      created: grant.created,
      revoked: grant.revoked,
      signatureValid: this.#verifyGrant(grant),
      signaturePrefix: String(grant.signature || '').slice(0, 16),
    };
  }

  /** Create a signed, bounded operator consent grant. Grants never bypass SafetyFloors. */
  createGrant({
    scope,
    tool = null,
    category = null,
    constraints = {},
    maxUses = 20,
    ttlMinutes = 60,
    reason = '',
    createdBy = 'operator',
  } = {}) {
    if (!GRANT_SCOPES.has(scope)) throw new Error(`Unsupported consent scope "${scope}". Expected tool, workspace-write, or exec.`);
    if (scope === 'tool' && !/^[a-z][a-z0-9_.-]{1,64}$/.test(String(tool || ''))) throw new Error('tool-scoped consent requires a valid exact tool name');
    if (scope === 'exec' && (!Array.isArray(constraints.commandPrefixes) || !constraints.commandPrefixes.length)) {
      throw new Error('exec consent requires at least one conservative command prefix');
    }
    const now = Date.now();
    const grant = {
      id: newId('consent'),
      scope,
      tool: tool || null,
      category: category || null,
      constraints: constraints && typeof constraints === 'object' ? constraints : {},
      maxUses: Math.max(1, Math.min(500, Number(maxUses) || 1)),
      uses: 0,
      expiresAt: new Date(now + Math.max(1, Math.min(480, Number(ttlMinutes) || 60)) * 60000).toISOString(),
      status: 'active',
      reason: String(reason || '').slice(0, 1000),
      createdBy: String(createdBy || 'operator').slice(0, 120),
      created: nowIso(),
      revoked: null,
    };
    grant.signature = this.#signGrant(grant);
    this.store.run(
      `INSERT INTO consent_grants (id, scope, tool, category, constraints_json, max_uses, uses, expires_at, status, reason, created_by, signature, created, revoked)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      grant.id, grant.scope, grant.tool, grant.category, JSON.stringify(grant.constraints), grant.maxUses, grant.uses,
      grant.expiresAt, grant.status, grant.reason, grant.createdBy, grant.signature, grant.created, grant.revoked,
    );
    this.ledger.append('consent.grant', { id: grant.id, scope: grant.scope, tool: grant.tool, maxUses: grant.maxUses, expiresAt: grant.expiresAt }, grant.createdBy);
    this.bus?.publish('consent.grant', this.#publicGrant(grant));
    return this.#publicGrant(grant);
  }

  listGrants({ includeInactive = false, limit = 100 } = {}) {
    const rows = this.store.all(`SELECT * FROM consent_grants ORDER BY created DESC LIMIT ${Math.min(500, Math.max(1, limit | 0))}`);
    return rows.map((row) => this.#publicGrant(this.#rowToGrant(row))).filter((grant) => includeInactive || grant.status === 'active');
  }

  getGrant(id) {
    return this.#publicGrant(this.#rowToGrant(this.store.get('SELECT * FROM consent_grants WHERE id = ?', id)));
  }

  revokeGrant(id, by = 'operator') {
    const grant = this.#rowToGrant(this.store.get('SELECT * FROM consent_grants WHERE id = ?', id));
    if (!grant) throw new Error(`consent grant ${id} not found`);
    if (grant.status === 'revoked') return this.#publicGrant(grant);
    grant.status = 'revoked';
    grant.revoked = nowIso();
    grant.signature = this.#signGrant(grant);
    this.store.run('UPDATE consent_grants SET status = ?, revoked = ?, signature = ? WHERE id = ?', grant.status, grant.revoked, grant.signature, id);
    this.ledger.append('consent.revoke', { id, by }, by);
    this.bus?.publish('consent.revoke', { id, by });
    return this.#publicGrant(grant);
  }

  #grantMatches(grant, tool, args = {}) {
    if (!grant || grant.status !== 'active') return false;
    if (!this.#verifyGrant(grant)) return false;
    if (Date.parse(grant.expiresAt) <= Date.now()) return false;
    if (grant.uses >= grant.maxUses) return false;
    if (grant.scope === 'tool') return grant.tool === tool;
    if (grant.scope === 'workspace-write') {
      if (!WORKSPACE_WRITE_TOOLS.has(tool)) return false;
      return pathCovered(args, grant.constraints?.pathPrefixes);
    }
    if (grant.scope === 'exec') {
      if (!EXEC_GRANT_TOOLS.has(tool)) return false;
      return shellCommandCovered(args?.command, grant.constraints?.commandPrefixes);
    }
    return false;
  }

  /** Consume one use from the first valid matching grant. Returns null when no grant covers this exact call. */
  consumeGrant(tool, args = {}, { agentId = null } = {}) {
    const rows = this.store.all("SELECT * FROM consent_grants WHERE status = 'active' ORDER BY created ASC LIMIT 100");
    for (const row of rows) {
      const grant = this.#rowToGrant(row);
      if (!this.#grantMatches(grant, tool, args)) continue;
      return this.store.tx(() => {
        const fresh = this.#rowToGrant(this.store.get('SELECT * FROM consent_grants WHERE id = ?', grant.id));
        if (!this.#grantMatches(fresh, tool, args)) return null;
        fresh.uses += 1;
        if (fresh.uses >= fresh.maxUses) fresh.status = 'exhausted';
        fresh.signature = this.#signGrant(fresh);
        this.store.run('UPDATE consent_grants SET uses = ?, status = ?, signature = ? WHERE id = ?', fresh.uses, fresh.status, fresh.signature, fresh.id);
        this.ledger.append('consent.consume', { id: fresh.id, tool, agentId, uses: fresh.uses, maxUses: fresh.maxUses }, agentId || 'agency');
        this.bus?.publish('consent.consume', { id: fresh.id, tool, agentId, uses: fresh.uses, maxUses: fresh.maxUses });
        return this.#publicGrant(fresh);
      });
    }
    return null;
  }
}
