// Orca-compatible Bot Profiles:
// Reads/writes `~/.orca/bots/<name>` and `<workspace>/.uas/bots/<name>`
// directories containing SOUL.md, MEMORY.md, and bot.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nowIso, slug } from '../core/util.js';

export class BotProfiles {
  constructor({ workspaceDir = null, homeDir = os.homedir(), registry = null } = {}) {
    this.workspaceDir = workspaceDir;
    this.homeDir = homeDir;
    this.registry = registry;
  }

  roots() {
    const dirs = [];
    if (this.workspaceDir) dirs.push(path.join(this.workspaceDir, '.uas', 'bots'));
    dirs.push(path.join(this.homeDir, '.orca', 'bots'));
    return dirs;
  }

  resolveBotDir(name, { scope = 'workspace' } = {}) {
    const safeName = slug(name, 40).replace(/[^a-z0-9_-]/g, '_');
    const base = scope === 'global' || !this.workspaceDir
      ? path.join(this.homeDir, '.orca', 'bots')
      : path.join(this.workspaceDir, '.uas', 'bots');
    return path.join(base, safeName);
  }

  writeProfile(name, { soul = '', memory = '', config = {}, scope = 'workspace' } = {}) {
    const safeName = slug(name, 40).replace(/[^a-z0-9_-]/g, '_');
    const dir = this.resolveBotDir(safeName, { scope });
    fs.mkdirSync(dir, { recursive: true });
    const botJson = {
      id: config.id || safeName,
      name: config.name || name,
      role: config.role || 'Specialist',
      description: config.description || '',
      modelRole: config.modelRole || 'reason',
      model: config.model || null,
      tools: Array.isArray(config.tools) ? config.tools : ['memory_search'],
      permissionMode: config.permissionMode || 'ask',
      updatedAt: nowIso(),
      ...config,
    };
    const soulText = soul || `# ${botJson.name}\n\nRole: ${botJson.role}\n\n${botJson.description || 'You are a helpful specialist.'}\n`;
    const memoryText = memory || `# Memory\n\n`;
    fs.writeFileSync(path.join(dir, 'bot.json'), JSON.stringify(botJson, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'SOUL.md'), soulText, 'utf8');
    fs.writeFileSync(path.join(dir, 'MEMORY.md'), memoryText, 'utf8');
    return { dir, bot: botJson, soul: soulText, memory: memoryText };
  }

  readProfile(name) {
    const safeName = slug(name, 40).replace(/[^a-z0-9_-]/g, '_');
    for (const root of this.roots()) {
      const dir = path.join(root, safeName);
      if (!fs.existsSync(dir)) continue;
      const botPath = path.join(dir, 'bot.json');
      const soulPath = path.join(dir, 'SOUL.md');
      const memPath = path.join(dir, 'MEMORY.md');
      const bot = fs.existsSync(botPath) ? JSON.parse(fs.readFileSync(botPath, 'utf8')) : { id: safeName, name: safeName, role: 'Specialist' };
      const soul = fs.existsSync(soulPath) ? fs.readFileSync(soulPath, 'utf8') : '';
      const memory = fs.existsSync(memPath) ? fs.readFileSync(memPath, 'utf8') : '';
      return { dir, bot, soul, memory };
    }
    return null;
  }

  listProfiles() {
    const seen = new Map();
    for (const root of this.roots()) {
      if (!fs.existsSync(root)) continue;
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory() || seen.has(ent.name)) continue;
        const prof = this.readProfile(ent.name);
        if (prof) seen.set(ent.name, prof);
      }
    }
    return [...seen.values()];
  }

  syncToRegistry(registry = this.registry) {
    if (!registry) throw new Error('AgentRegistry required to sync profiles');
    const synced = [];
    for (const prof of this.listProfiles()) {
      const id = String(prof.bot.id || path.basename(prof.dir)).toLowerCase().replace(/[^a-z0-9_-]/g, '_');
      const prompt = [prof.soul.trim(), prof.memory.trim() ? `\n\n## Persistent Memory\n${prof.memory.trim()}` : ''].join('').trim()
        || `You are ${prof.bot.name || id}, ${prof.bot.role || 'a specialist'}.`;
      const agent = registry.upsert({
        id,
        name: prof.bot.name || id,
        role: prof.bot.role || 'Specialist',
        description: prof.bot.description || '',
        modelRole: prof.bot.modelRole || 'reason',
        tools: Array.isArray(prof.bot.tools) ? prof.bot.tools : ['memory_search'],
        prompt,
        source: 'orca-profile',
        meta: { profileDir: prof.dir, model: prof.bot.model || null },
      });
      synced.push(agent);
    }
    return synced;
  }

  syncFromRegistry(agentId, { scope = 'workspace' } = {}) {
    if (!this.registry) throw new Error('AgentRegistry required');
    const a = this.registry.get(agentId);
    if (!a) throw new Error(`agent ${agentId} not found`);
    return this.writeProfile(a.id, {
      scope,
      soul: a.systemPrompt,
      memory: `# Memory for ${a.name}\n`,
      config: {
        id: a.id,
        name: a.name,
        role: a.role,
        description: a.description,
        modelRole: a.modelRole,
        tools: a.tools,
      },
    });
  }
}
