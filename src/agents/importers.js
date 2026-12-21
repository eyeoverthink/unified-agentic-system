// Multi-IDE / Agent Config Importers & Space Move Export/Import Bundle:
// Supports: claude, codex, cursor, copilot, kiro, opencode, zed, windsurf,
//           openclaw, hermes, paperclip, ai-employees, AGENTS.md, and Space Move bundles.
import fs from 'node:fs';
import path from 'node:path';
import { nowIso, sha256, slug } from '../core/util.js';
import { parseToml } from '../core/config.js';

export const SUPPORTED_IMPORTERS = Object.freeze([
  'claude', 'codex', 'cursor', 'copilot', 'kiro', 'opencode', 'zed',
  'windsurf', 'openclaw', 'hermes', 'paperclip', 'ai-employees', 'AGENTS.md',
]);

function readTextIf(filePath) {
  return fs.existsSync(filePath) && fs.statSync(filePath).isFile() ? fs.readFileSync(filePath, 'utf8') : null;
}

function readJsonIf(filePath) {
  const t = readTextIf(filePath);
  if (!t) return null;
  try { return JSON.parse(t); } catch { return null; }
}

function parseFrontmatterText(text) {
  const m = String(text).replace(/^\uFEFF/, '').match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: String(text).trim() };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (kv) meta[kv[1].trim()] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body: m[2].trim() };
}

export class ConfigImporters {
  constructor({ registry = null, store = null, ledger = null } = {}) {
    this.registry = registry;
    this.store = store;
    this.ledger = ledger;
  }

  /** Detect and import configurations from a workspace directory across all supported formats. */
  importWorkspace(workspaceDir, { sources = null, commitAgents = true } = {}) {
    const wanted = new Set(sources || SUPPORTED_IMPORTERS);
    const result = {
      workspaceDir,
      detected: [],
      rules: [],
      mcpServers: {},
      hooks: [],
      agents: [],
      skills: [],
    };

    const addRule = (source, file, content) => {
      result.detected.push(source);
      result.rules.push({ source, file, content });
    };

    // 1. AGENTS.md
    if (wanted.has('AGENTS.md')) {
      const agentsMd = readTextIf(path.join(workspaceDir, 'AGENTS.md'));
      if (agentsMd) addRule('AGENTS.md', 'AGENTS.md', agentsMd);
    }

    // 2. Claude Code (.claude/settings.json, CLAUDE.md, .mcp.json, .claude/agents/*.md)
    if (wanted.has('claude')) {
      const claudeMd = readTextIf(path.join(workspaceDir, 'CLAUDE.md')) || readTextIf(path.join(workspaceDir, '.claude', 'CLAUDE.md'));
      if (claudeMd) addRule('claude', 'CLAUDE.md', claudeMd);
      const settings = readJsonIf(path.join(workspaceDir, '.claude', 'settings.json'));
      if (settings) {
        result.detected.push('claude');
        if (settings.hooks) result.hooks.push({ source: 'claude', hooks: settings.hooks });
        if (settings.mcpServers) Object.assign(result.mcpServers, settings.mcpServers);
      }
      const mcpJson = readJsonIf(path.join(workspaceDir, '.mcp.json'));
      if (mcpJson?.mcpServers) {
        result.detected.push('claude');
        Object.assign(result.mcpServers, mcpJson.mcpServers);
      }
      const claudeAgentsDir = path.join(workspaceDir, '.claude', 'agents');
      if (fs.existsSync(claudeAgentsDir)) {
        for (const f of fs.readdirSync(claudeAgentsDir).filter((x) => x.endsWith('.md'))) {
          const { meta, body } = parseFrontmatterText(fs.readFileSync(path.join(claudeAgentsDir, f), 'utf8'));
          result.agents.push({
            id: slug(meta.name || path.basename(f, '.md'), 32),
            name: meta.name || path.basename(f, '.md'),
            role: meta.role || 'Imported Claude Agent',
            description: meta.description || '',
            prompt: body || meta.description || 'Imported agent',
            tools: meta.tools ? String(meta.tools).split(',').map((s) => s.trim()) : ['memory_search'],
            source: 'import:claude',
          });
        }
      }
    }

    // 3. Codex (.codex/config.toml or config.json)
    if (wanted.has('codex')) {
      const codexToml = readTextIf(path.join(workspaceDir, '.codex', 'config.toml'));
      if (codexToml) {
        result.detected.push('codex');
        try {
          const parsed = parseToml(codexToml);
          if (parsed.mcp_servers) Object.assign(result.mcpServers, parsed.mcp_servers);
          if (parsed.instructions) addRule('codex', '.codex/config.toml', parsed.instructions);
        } catch { /* ignore malformed */ }
      }
    }

    // 4. Cursor (.cursorrules, .cursor/rules/*.mdc, .cursor/mcp.json)
    if (wanted.has('cursor')) {
      const cursorRules = readTextIf(path.join(workspaceDir, '.cursorrules'));
      if (cursorRules) addRule('cursor', '.cursorrules', cursorRules);
      const rulesDir = path.join(workspaceDir, '.cursor', 'rules');
      if (fs.existsSync(rulesDir)) {
        for (const f of fs.readdirSync(rulesDir).filter((x) => x.endsWith('.mdc') || x.endsWith('.md'))) {
          addRule('cursor', `.cursor/rules/${f}`, fs.readFileSync(path.join(rulesDir, f), 'utf8'));
        }
      }
      const cursorMcp = readJsonIf(path.join(workspaceDir, '.cursor', 'mcp.json'));
      if (cursorMcp?.mcpServers) {
        result.detected.push('cursor');
        Object.assign(result.mcpServers, cursorMcp.mcpServers);
      }
    }

    // 5. GitHub Copilot (.github/copilot-instructions.md)
    if (wanted.has('copilot')) {
      const copilot = readTextIf(path.join(workspaceDir, '.github', 'copilot-instructions.md'));
      if (copilot) addRule('copilot', '.github/copilot-instructions.md', copilot);
    }

    // 6. Kiro (.kiro/steering/*.md, .kiro/settings/mcp.json)
    if (wanted.has('kiro')) {
      const kiroSteering = path.join(workspaceDir, '.kiro', 'steering');
      if (fs.existsSync(kiroSteering)) {
        for (const f of fs.readdirSync(kiroSteering).filter((x) => x.endsWith('.md'))) {
          addRule('kiro', `.kiro/steering/${f}`, fs.readFileSync(path.join(kiroSteering, f), 'utf8'));
        }
      }
      const kiroMcp = readJsonIf(path.join(workspaceDir, '.kiro', 'settings', 'mcp.json'));
      if (kiroMcp?.mcpServers) { result.detected.push('kiro'); Object.assign(result.mcpServers, kiroMcp.mcpServers); }
    }

    // 7. OpenCode (opencode.json)
    if (wanted.has('opencode')) {
      const oc = readJsonIf(path.join(workspaceDir, 'opencode.json'));
      if (oc) {
        result.detected.push('opencode');
        if (oc.mcp) Object.assign(result.mcpServers, oc.mcp);
        if (oc.instructions) addRule('opencode', 'opencode.json', Array.isArray(oc.instructions) ? oc.instructions.join('\n') : String(oc.instructions));
      }
    }

    // 8. Zed (.zed/settings.json)
    if (wanted.has('zed')) {
      const zed = readJsonIf(path.join(workspaceDir, '.zed', 'settings.json'));
      if (zed) {
        result.detected.push('zed');
        if (zed.context_servers) Object.assign(result.mcpServers, zed.context_servers);
      }
    }

    // 9. Windsurf (.windsurfrules, .windsurf/rules/*.md)
    if (wanted.has('windsurf')) {
      const wsRules = readTextIf(path.join(workspaceDir, '.windsurfrules'));
      if (wsRules) addRule('windsurf', '.windsurfrules', wsRules);
      const wsDir = path.join(workspaceDir, '.windsurf', 'rules');
      if (fs.existsSync(wsDir)) {
        for (const f of fs.readdirSync(wsDir).filter((x) => x.endsWith('.md'))) {
          addRule('windsurf', `.windsurf/rules/${f}`, fs.readFileSync(path.join(wsDir, f), 'utf8'));
        }
      }
    }

    // 10. OpenClaw (.openclaw/config.json | openclaw.json)
    if (wanted.has('openclaw')) {
      const oc = readJsonIf(path.join(workspaceDir, '.openclaw', 'config.json')) || readJsonIf(path.join(workspaceDir, 'openclaw.json'));
      if (oc) {
        result.detected.push('openclaw');
        for (const a of (oc.agents || [])) {
          result.agents.push({
            id: slug(a.id || a.name, 32), name: a.name || a.id, role: a.role || 'OpenClaw Agent',
            description: a.description || '', prompt: a.prompt || a.instructions || 'Imported OpenClaw agent',
            tools: a.tools || ['memory_search'], source: 'import:openclaw',
          });
        }
      }
    }

    // 11. Hermes (.hermes/agents.json | hermes.json)
    if (wanted.has('hermes')) {
      const hm = readJsonIf(path.join(workspaceDir, '.hermes', 'agents.json')) || readJsonIf(path.join(workspaceDir, 'hermes.json'));
      if (hm) {
        result.detected.push('hermes');
        for (const a of (Array.isArray(hm) ? hm : hm.agents || [])) {
          result.agents.push({
            id: slug(a.id || a.name, 32), name: a.name || a.id, role: a.role || 'Hermes Agent',
            description: a.description || '', prompt: a.systemPrompt || a.prompt || 'Imported Hermes agent',
            tools: a.tools || ['memory_search'], source: 'import:hermes',
          });
        }
      }
    }

    // 12. Paperclip (.paperclip/bots.json | paperclip.json)
    if (wanted.has('paperclip')) {
      const pc = readJsonIf(path.join(workspaceDir, '.paperclip', 'bots.json')) || readJsonIf(path.join(workspaceDir, 'paperclip.json'));
      if (pc) {
        result.detected.push('paperclip');
        for (const b of (Array.isArray(pc) ? pc : pc.bots || [])) {
          result.agents.push({
            id: slug(b.id || b.name, 32), name: b.name || b.id, role: b.role || 'Paperclip Bot',
            description: b.description || '', prompt: b.instructions || b.prompt || 'Imported Paperclip bot',
            tools: b.tools || ['memory_search'], source: 'import:paperclip',
          });
        }
      }
    }

    // 13. ai-employees (ai-employees.json | .ai-employees/*.json)
    if (wanted.has('ai-employees')) {
      const emp = readJsonIf(path.join(workspaceDir, 'ai-employees.json'));
      if (emp) {
        result.detected.push('ai-employees');
        for (const e of (Array.isArray(emp) ? emp : emp.employees || [])) {
          result.agents.push({
            id: slug(e.id || e.name, 32), name: e.name || e.id, role: e.role || 'AI Employee',
            description: e.bio || e.description || '', prompt: e.prompt || e.instructions || `You are ${e.name}, ${e.role}.`,
            tools: e.tools || ['memory_search'], source: 'import:ai-employees',
          });
        }
      }
    }

    result.detected = [...new Set(result.detected)];
    if (commitAgents && this.registry) {
      for (const a of result.agents) {
        try { this.registry.upsert(a); } catch { /* skip invalid id collisions */ }
      }
    }
    this.ledger?.append('importers.workspace', { detected: result.detected, rules: result.rules.length, agents: result.agents.length }, 'importers');
    return result;
  }

  /** Export a portable Space Move bundle (agents, facts/kv, skills, channels metadata). */
  exportSpaceMove({ spaceId = 'default', name = 'Default Space', includeAgentIds = null } = {}) {
    const agents = (this.registry ? this.registry.list({ includeDisabled: true }) : [])
      .filter((a) => !includeAgentIds || includeAgentIds.includes(a.id));
    const skills = this.store ? this.store.all("SELECT name, description, params, code, code_sha256, status FROM skills WHERE status = 'active'") : [];
    const facts = this.store ? this.store.all("SELECT id, scope, scope_id, subject, predicate, object, confidence, status FROM knowledge_facts WHERE status != 'retracted'") : [];
    const bundle = {
      format: 'uas-space-move/1',
      spaceId,
      name,
      exportedAt: nowIso(),
      agents: agents.map((a) => ({
        id: a.id, name: a.name, role: a.role, description: a.description,
        modelRole: a.modelRole, tools: a.tools, prompt: a.systemPrompt, genome: a.genome, source: a.source,
      })),
      skills: skills.map((s) => ({ ...s, params: JSON.parse(s.params) })),
      facts,
    };
    bundle.sha256 = sha256(JSON.stringify({ agents: bundle.agents, skills: bundle.skills, facts: bundle.facts }));
    return bundle;
  }

  /** Import a portable Space Move bundle into the local registry and store. */
  importSpaceMove(bundle, { prefix = '' } = {}) {
    if (!bundle || bundle.format !== 'uas-space-move/1') throw new Error('Invalid Space Move bundle format');
    const expectedSha = sha256(JSON.stringify({ agents: bundle.agents || [], skills: bundle.skills || [], facts: bundle.facts || [] }));
    if (bundle.sha256 && bundle.sha256 !== expectedSha) throw new Error('Space Move bundle checksum mismatch');

    const importedAgents = [];
    if (this.registry) {
      for (const a of (bundle.agents || [])) {
        const id = prefix ? `${prefix}_${a.id}`.slice(0, 40) : a.id;
        const existing = this.registry.get(id);
        if (existing && existing.source === 'builtin') { importedAgents.push(existing); continue; }
        importedAgents.push(this.registry.upsert({
          id, name: a.name, role: a.role, description: a.description,
          modelRole: a.modelRole || 'reason', tools: a.tools || ['memory_search'],
          prompt: a.prompt || `You are ${a.name}`, genome: a.genome, source: 'space-move',
        }));
      }
    }
    this.ledger?.append('space_move.import', { spaceId: bundle.spaceId, agents: importedAgents.length }, 'importers');
    return { spaceId: bundle.spaceId, importedAgents: importedAgents.map((a) => a.id), skillsCount: (bundle.skills || []).length, factsCount: (bundle.facts || []).length };
  }

  /** Generate a portable local-to-cloud handoff blueprint (`/cloud-setup` & `/handoff`). */
  buildCloudSetupBlueprint(workspaceDir, { target = 'devin-cloud', envKeys = [] } = {}) {
    const imported = this.importWorkspace(workspaceDir, { commitAgents: false });
    return {
      format: 'uas-cloud-handoff/1',
      target,
      createdAt: nowIso(),
      workspaceDir,
      mcpServers: imported.mcpServers,
      ruleCount: imported.rules.length,
      agentCount: imported.agents.length,
      requiredEnvKeys: envKeys,
      detectedFormats: imported.detected,
    };
  }
}
