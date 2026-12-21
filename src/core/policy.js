// Enterprise Policy Loader & Enforcer (clean-room Devin.admx + unified permission modes).
// Supports: ChatMCP, ChatAllowedMcpServers, ChatDeniedMcpServers, ChatAgentNetworkFilter,
// ChatAgentAllowedNetworkDomains, ChatAgentDeniedNetworkDomains, ChatToolsAutoApprove,
// AgentsVoice, BrowserChatTools, and 4 permission modes (ask | smart | bypass | autonomous).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newId, nowIso } from './util.js';

export const PERMISSION_MODES = Object.freeze(['ask', 'smart', 'bypass', 'autonomous']);

export const DEFAULT_POLICY = Object.freeze({
  ChatMCP: 'all', // 'none' | 'registry' | 'all'
  ChatAllowedMcpServers: [],
  ChatDeniedMcpServers: [],
  ChatAgentNetworkFilter: 'off', // 'off' | 'allowlist' | 'denylist' (or boolean)
  ChatAgentAllowedNetworkDomains: [],
  ChatAgentDeniedNetworkDomains: [],
  ChatToolsAutoApprove: false, // boolean | string[]
  AgentsVoice: true,
  BrowserChatTools: true,
  permissionMode: 'ask',
});

export function normalizePermissionMode(mode) {
  const m = String(mode || 'ask').toLowerCase().trim();
  if (m === 'normal') return 'ask';
  if (m === 'off') return 'bypass';
  if (PERMISSION_MODES.includes(m)) return m;
  throw new Error(`Invalid permission mode "${mode}". Expected one of: ${PERMISSION_MODES.join(', ')}`);
}

function matchDomain(host, pattern) {
  const h = String(host || '').toLowerCase();
  const p = String(pattern || '').toLowerCase().trim();
  if (!h || !p) return false;
  if (p.startsWith('*.')) {
    const suffix = p.slice(2);
    return h === suffix || h.endsWith('.' + suffix);
  }
  return h === p || h.endsWith('.' + p);
}

function extractHost(domainOrUrl) {
  const s = String(domainOrUrl || '').trim();
  if (!s) return '';
  if (/^[a-z]+:\/\//i.test(s)) {
    try { return new URL(s).hostname.toLowerCase(); } catch { return ''; }
  }
  return s.split('/')[0].split(':')[0].toLowerCase();
}

export class PolicyEngine {
  constructor({ store = null, ledger = null, bus = null, policyFile = null, initialPolicy = null, env = process.env } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.policyFile = policyFile || env.UAS_POLICY_FILE || env.DEVIN_POLICY_FILE || path.join(os.homedir(), '.uas', 'policy.json');
    this.policy = { ...structuredClone(DEFAULT_POLICY) };
    this.load();
    if (initialPolicy) this.updatePolicy(initialPolicy, { persist: false });
  }

  load() {
    if (this.policyFile && fs.existsSync(this.policyFile)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.policyFile, 'utf8'));
        this.policy = { ...structuredClone(DEFAULT_POLICY), ...raw };
      } catch (e) {
        throw new Error(`Failed to parse enterprise policy file ${this.policyFile}: ${e.message}`);
      }
    }
    this.policy.permissionMode = normalizePermissionMode(this.policy.permissionMode);
    return this.policy;
  }

  getPolicy() {
    return structuredClone(this.policy);
  }

  updatePolicy(patch = {}, { persist = false } = {}) {
    this.policy = { ...this.policy, ...patch };
    this.policy.permissionMode = normalizePermissionMode(this.policy.permissionMode);
    if (persist && this.policyFile) {
      fs.mkdirSync(path.dirname(this.policyFile), { recursive: true });
      fs.writeFileSync(this.policyFile, JSON.stringify(this.policy, null, 2));
    }
    return this.getPolicy();
  }

  setPermissionMode(mode) {
    const normalized = normalizePermissionMode(mode);
    this.policy.permissionMode = normalized;
    this.#audit('permissionMode', normalized, 'allow', `Permission mode set to ${normalized}`);
    return normalized;
  }

  #audit(policyKey, subject, decision, reason) {
    const ts = nowIso();
    if (this.store) {
      this.store.run(
        'INSERT INTO policy_audit_log (id, policy_key, subject, decision, reason, ts) VALUES (?, ?, ?, ?, ?, ?)',
        newId('pol'), policyKey, String(subject ?? ''), decision, reason, ts,
      );
    }
    this.bus?.publish('policy.decision', { policyKey, subject, decision, reason, ts });
  }

  /** Check whether an MCP server is permitted by ChatMCP, ChatDeniedMcpServers, and ChatAllowedMcpServers. */
  checkMcpServer(serverName, { inRegistry = false } = {}) {
    const name = String(serverName || '').trim();
    const mode = String(this.policy.ChatMCP || 'all').toLowerCase();
    const denied = (this.policy.ChatDeniedMcpServers || []).map((s) => String(s).toLowerCase());
    const allowed = (this.policy.ChatAllowedMcpServers || []).map((s) => String(s).toLowerCase());

    let ok = true;
    let reason = 'allowed';
    if (mode === 'none') {
      ok = false;
      reason = 'ChatMCP policy is none';
    } else if (denied.includes(name.toLowerCase())) {
      ok = false;
      reason = `MCP server ${name} is in ChatDeniedMcpServers`;
    } else if (allowed.length > 0 && !allowed.includes(name.toLowerCase())) {
      ok = false;
      reason = `MCP server ${name} is not in ChatAllowedMcpServers`;
    } else if (mode === 'registry' && !inRegistry) {
      ok = false;
      reason = `ChatMCP=registry requires ${name} to be registered`;
    }

    const decision = ok ? 'allow' : 'deny';
    this.#audit('ChatMCP', name, decision, reason);
    return { allow: ok, decision, reason };
  }

  /** Check whether a network domain or URL is permitted by ChatAgentNetworkFilter. */
  checkNetworkDomain(domainOrUrl) {
    const host = extractHost(domainOrUrl);
    if (!host) {
      this.#audit('ChatAgentNetworkFilter', String(domainOrUrl), 'deny', 'invalid host or URL');
      return { allow: false, decision: 'deny', reason: 'invalid host or URL' };
    }
    const filter = this.policy.ChatAgentNetworkFilter;
    const allowedDomains = this.policy.ChatAgentAllowedNetworkDomains || [];
    const deniedDomains = this.policy.ChatAgentDeniedNetworkDomains || [];

    let ok = true;
    let reason = 'allowed';
    if (deniedDomains.some((p) => matchDomain(host, p))) {
      ok = false;
      reason = `domain ${host} matches ChatAgentDeniedNetworkDomains`;
    } else if ((filter === true || filter === 'allowlist') && allowedDomains.length > 0) {
      if (!allowedDomains.some((p) => matchDomain(host, p))) {
        ok = false;
        reason = `domain ${host} is not in ChatAgentAllowedNetworkDomains`;
      }
    } else if (filter === true && allowedDomains.length === 0) {
      ok = false;
      reason = 'ChatAgentNetworkFilter enabled with empty ChatAgentAllowedNetworkDomains';
    }

    const decision = ok ? 'allow' : 'deny';
    this.#audit('ChatAgentNetworkFilter', host, decision, reason);
    return { allow: ok, decision, reason, host };
  }

  /** Check whether a tool call may be auto-approved under ChatToolsAutoApprove + permissionMode. */
  checkToolAutoApprove(toolName, modeOverride = null) {
    const mode = normalizePermissionMode(modeOverride || this.policy.permissionMode);
    const auto = this.policy.ChatToolsAutoApprove;
    let autoApprove = false;
    let reason = `mode=${mode}`;

    if (mode === 'bypass' || mode === 'autonomous') {
      autoApprove = true;
      reason = `permissionMode=${mode} auto-approves`;
    } else if (auto === true) {
      autoApprove = true;
      reason = 'ChatToolsAutoApprove=true';
    } else if (Array.isArray(auto) && auto.includes(toolName)) {
      autoApprove = true;
      reason = `tool ${toolName} in ChatToolsAutoApprove`;
    } else if (mode === 'smart') {
      reason = 'permissionMode=smart evaluates risk floors';
    }

    this.#audit('ChatToolsAutoApprove', toolName, autoApprove ? 'allow' : 'prompt', reason);
    return { autoApprove, mode, reason };
  }

  /** Check boolean enterprise feature flags (AgentsVoice, BrowserChatTools). */
  checkFeature(featureName) {
    const allowed = Boolean(this.policy[featureName]);
    const decision = allowed ? 'allow' : 'deny';
    this.#audit(featureName, featureName, decision, allowed ? 'enabled by policy' : 'disabled by policy');
    return { allow: allowed, decision, reason: allowed ? 'enabled' : `${featureName} disabled by policy` };
  }

  auditLog(limit = 100) {
    if (!this.store) return [];
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(`SELECT * FROM policy_audit_log ORDER BY ts DESC LIMIT ${lim}`);
  }
}
