// Agent spawning and lifecycle management.
// Agents can create bounded child agents (with operator approval), receive assignments,
// and be paused/resumed/retired. Lineage is recorded so every spawned agent answers:
// who made you, why, and what are you allowed to do.
import { newId, nowIso, slug, truncate, errorMessage } from '../core/util.js';

export const MAX_SPAWN_DEPTH = 2;
export const MAX_ACTIVE_SPAWNED = 30;
export const DEFAULT_MAX_CHILDREN = 3;

// Tools a spawned agent may always hold. Approval-risk tools are never inherited
// automatically; spawning/assignment powers require canSpawn and are themselves approval-gated.
const CORE_CHILD_TOOLS = ['memory_search', 'teaching_propose', 'agent_lineage', 'agent_list'];
const SPAWNING_TOOLS = ['agent_spawn', 'agent_assign'];

export class AgentManager {
  constructor({ store, agents, runtime, forge, tools, memory = null, ledger = null, bus = null }) {
    Object.assign(this, { store, agents, runtime, forge, tools, memory, ledger, bus });
  }

  #ensureLifecycle(agentId, { maxChildren = DEFAULT_MAX_CHILDREN } = {}) {
    let row = this.store.get('SELECT * FROM agent_lifecycle WHERE agent_id = ?', agentId);
    if (row) return row;
    const now = nowIso();
    this.store.run(
      `INSERT INTO agent_lifecycle (agent_id, parent_id, generation, status, purpose, max_children, created, updated)
       VALUES (?, NULL, 0, 'active', '', ?, ?, ?)`,
      agentId, maxChildren, now, now,
    );
    return this.store.get('SELECT * FROM agent_lifecycle WHERE agent_id = ?', agentId);
  }

  lifecycle(agentId) {
    return this.store.get('SELECT * FROM agent_lifecycle WHERE agent_id = ?', agentId) || null;
  }

  activeSpawnedCount() {
    return this.store.get(
      `SELECT COUNT(*) AS n FROM agent_lifecycle l JOIN agents a ON a.id = l.agent_id
       WHERE a.source = 'spawned' AND l.status IN ('active', 'paused')`,
    ).n;
  }

  /**
   * Spawn a child agent.
   * spec: explicit { id, name, role, description, prompt, modelRole, tools } — no model call.
   * description only: the Forge designs the spec with a model, then it is sanitized the same way.
   */
  async spawn({
    parentId = null,
    spec = null,
    description = '',
    purpose = '',
    actor = 'operator',
    canSpawn = false,
    maxChildren = DEFAULT_MAX_CHILDREN,
  } = {}) {
    if (this.activeSpawnedCount() >= MAX_ACTIVE_SPAWNED) {
      throw new Error(`spawn cap reached: ${MAX_ACTIVE_SPAWNED} active/paused spawned agents; retire one first`);
    }

    let parentLife = null;
    let generation = 0;
    if (parentId) {
      const parent = this.agents.get(parentId);
      if (!parent) throw new Error(`parent agent ${parentId} not found`);
      if (!parent.enabled) throw new Error(`parent agent ${parentId} is disabled`);
      parentLife = this.#ensureLifecycle(parentId, { maxChildren });
      if (parentLife.status === 'retired') throw new Error(`parent agent ${parentId} is retired`);
      generation = parentLife.generation + 1;
      if (generation > MAX_SPAWN_DEPTH) {
        throw new Error(`spawn depth ${generation} exceeds limit ${MAX_SPAWN_DEPTH}; spawn from an earlier-generation parent`);
      }
      if (parentLife.child_count >= parentLife.max_children) {
        throw new Error(`parent agent ${parentId} reached its lifetime child cap (${parentLife.max_children})`);
      }
    }

    let raw = spec;
    let designModel = null;
    if (!raw) {
      const text = String(description || purpose || '').trim();
      if (!text) throw new Error('spawn requires an explicit spec or a description');
      const designed = await this.forge.create(text);
      raw = designed?.spec || designed;
      designModel = designed?.model || null;
    }

    const child = this.#sanitizeSpec(raw, { parentId, generation, canSpawn, purpose });
    const now = nowIso();
    const prompt = [
      String(child.prompt).trim(),
      '',
      `Spawn boundary: you are a spawned agent (generation ${generation}${parentId ? `, child of ${parentId}` : ''}).`,
      purpose ? `Purpose given at spawn: ${purpose}` : '',
      'Do not claim authority beyond your tools. Do not claim verification you did not execute.',
      'If your tools cannot do what is asked, say so plainly instead of pretending.',
    ].filter(Boolean).join('\n');

    const agent = this.agents.upsert({
      id: child.id,
      name: child.name,
      role: child.role,
      description: child.description || purpose || `spawned agent ${child.id}`,
      modelRole: child.modelRole || 'reason',
      tools: child.tools,
      prompt,
      source: 'spawned',
      meta: { spawnedBy: parentId || actor, generation, purpose },
    });

    this.store.tx(() => {
      this.store.run(
        `INSERT INTO agent_lifecycle (agent_id, parent_id, generation, status, purpose, max_children, created, updated)
         VALUES (?, ?, ?, 'active', ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET status='active', updated=excluded.updated`,
        agent.id, parentId, generation, truncate(purpose || '', 400), canSpawn ? maxChildren : 0, now, now,
      );
      this.store.run(
        'INSERT INTO agent_spawn_events (id, parent_id, child_id, actor, reason, spec_json, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
        newId('spn'), parentId, agent.id, actor, truncate(purpose || description || '', 400),
        JSON.stringify({ requested: { name: child.name, role: child.role, modelRole: child.modelRole }, grantedTools: child.tools, canSpawn, designModel }),
        now,
      );
      if (parentId && parentLife) {
        this.store.run('UPDATE agent_lifecycle SET child_count = child_count + 1, updated = ? WHERE agent_id = ?', now, parentId);
      }
    });

    this.ledger?.append('agent.spawn', {
      child: agent.id, parent: parentId, generation, actor, tools: child.tools, canSpawn, designModel,
    }, actor);
    this.bus?.publish('agent.spawn', { child: agent.id, parent: parentId, generation });
    return { agent, lifecycle: this.lifecycle(agent.id), designModel };
  }

  #sanitizeSpec(raw, { parentId, generation, canSpawn, purpose }) {
    if (!raw || typeof raw !== 'object') throw new Error('spawn spec must be an object');
    const name = String(raw.name || '').trim();
    const role = String(raw.role || '').trim();
    const prompt = String(raw.prompt || raw.systemPrompt || '').trim();
    if (name.length < 2) throw new Error('spawn spec needs a name (2+ chars)');
    if (role.length < 2) throw new Error('spawn spec needs a role (2+ chars)');
    if (prompt.length < 20) throw new Error('spawn spec needs a prompt of 20+ chars — a spawned agent without instructions is noise');

    let base = String(raw.id || slug(`${parentId ? `${parentId}-` : ''}${name}`, 34)).toLowerCase();
    if (!/^[a-z][a-z0-9_-]{1,40}$/.test(base)) base = `sp-${slug(name, 30)}`;
    let id = base;
    for (let i = 2; this.agents.get(id); i++) id = `${base.slice(0, 34)}-${i}`;

    const catalog = this.tools?.catalog?.() || [];
    const safe = new Set(catalog.filter((t) => (t.risk || 'safe') === 'safe').map((t) => t.name));
    const known = new Set(catalog.map((t) => t.name));
    const requested = Array.isArray(raw.tools) ? raw.tools.map(String) : [];
    const granted = [];
    const dropped = [];
    const allow = (n) => { if (!granted.includes(n)) granted.push(n); };
    for (const n of requested) {
      if (!known.has(n)) { dropped.push({ tool: n, reason: 'unknown' }); continue; }
      if (safe.has(n)) allow(n);
      else if (canSpawn && SPAWNING_TOOLS.includes(n)) allow(n);
      else dropped.push({ tool: n, reason: 'approval-risk tools are never auto-granted to spawned agents' });
    }
    for (const n of CORE_CHILD_TOOLS) if (known.has(n)) allow(n);
    if (canSpawn && generation < MAX_SPAWN_DEPTH) {
      for (const n of SPAWNING_TOOLS) if (known.has(n)) allow(n);
    }
    if (!granted.length) allow('memory_search');

    return {
      id, name: truncate(name, 80), role: truncate(role, 80),
      description: truncate(String(raw.description || purpose || ''), 300),
      prompt, modelRole: ['reason', 'fast', 'code', 'plan', 'vision'].includes(raw.modelRole) ? raw.modelRole : 'reason',
      tools: granted.slice(0, 24), dropped,
    };
  }

  /** Assign a task to a spawned/managed agent. Runs synchronously through the runtime. */
  async assign(agentId, task, { actor = 'operator', privacy = 'private', signal, onStep } = {}) {
    const text = String(task || '').trim();
    if (!text) throw new Error('assignment task required');
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`agent ${agentId} not found`);
    const life = this.#ensureLifecycle(agentId);
    if (life.status === 'retired') throw new Error(`agent ${agentId} is retired: ${life.retired_reason || 'no reason recorded'}`);
    if (life.status === 'paused') throw new Error(`agent ${agentId} is paused; resume it first`);
    if (!agent.enabled) throw new Error(`agent ${agentId} is disabled`);

    const result = await this.runtime.run(agentId, text, {
      privacy,
      depth: 1,
      signal,
      onStep,
      extraContext: `This is a managed assignment issued by ${actor} through the agent manager. Complete it within your tools and report honestly.`,
    });
    const now = nowIso();
    this.store.run(
      'UPDATE agent_lifecycle SET assignment_count = assignment_count + 1, last_assigned = ?, updated = ? WHERE agent_id = ?',
      now, now, agentId,
    );
    this.ledger?.append('agent.assign', { agentId, actor, status: result.status, preview: truncate(result.final || '', 160) }, actor);
    this.bus?.publish('agent.assign', { agentId, actor, status: result.status });
    return { result, lifecycle: this.lifecycle(agentId) };
  }

  pause(agentId, { actor = 'operator', reason = '' } = {}) {
    const life = this.#ensureLifecycle(agentId);
    if (life.status === 'retired') throw new Error(`agent ${agentId} is retired and cannot be paused`);
    this.store.run("UPDATE agent_lifecycle SET status = 'paused', updated = ? WHERE agent_id = ?", nowIso(), agentId);
    this.agents.setEnabled(agentId, false);
    this.ledger?.append('agent.pause', { agentId, actor, reason }, actor);
    this.bus?.publish('agent.lifecycle', { agentId, status: 'paused' });
    return this.lifecycle(agentId);
  }

  resume(agentId, { actor = 'operator' } = {}) {
    const life = this.#ensureLifecycle(agentId);
    if (life.status === 'retired') throw new Error(`agent ${agentId} is retired and cannot be resumed`);
    this.store.run("UPDATE agent_lifecycle SET status = 'active', updated = ? WHERE agent_id = ?", nowIso(), agentId);
    this.agents.setEnabled(agentId, true);
    this.ledger?.append('agent.resume', { agentId, actor }, actor);
    this.bus?.publish('agent.lifecycle', { agentId, status: 'active' });
    return this.lifecycle(agentId);
  }

  retire(agentId, { actor = 'operator', reason = '' } = {}) {
    if (!reason.trim()) throw new Error('retirement requires a reason — the lineage record must say why');
    this.#ensureLifecycle(agentId);
    this.store.run(
      "UPDATE agent_lifecycle SET status = 'retired', retired_reason = ?, updated = ? WHERE agent_id = ?",
      truncate(reason, 300), nowIso(), agentId,
    );
    this.agents.setEnabled(agentId, false);
    this.ledger?.append('agent.retire', { agentId, actor, reason: truncate(reason, 300) }, actor);
    this.bus?.publish('agent.lifecycle', { agentId, status: 'retired' });
    return this.lifecycle(agentId);
  }

  tree(agentId) {
    const build = (id, depth = 0) => {
      if (depth > MAX_SPAWN_DEPTH + 2) return null;
      const life = this.lifecycle(id);
      const agent = this.agents.get(id);
      const children = this.store.all('SELECT agent_id FROM agent_lifecycle WHERE parent_id = ? ORDER BY created', id)
        .map((r) => build(r.agent_id, depth + 1)).filter(Boolean);
      return {
        id,
        name: agent?.name || id,
        enabled: Boolean(agent?.enabled),
        lifecycle: life ? { status: life.status, generation: life.generation, assignments: life.assignment_count, children: life.child_count } : null,
        children,
      };
    };
    return build(agentId);
  }

  spawnEvents(agentId) {
    return this.store.all(
      'SELECT * FROM agent_spawn_events WHERE parent_id = ? OR child_id = ? ORDER BY created DESC LIMIT 50',
      agentId, agentId,
    );
  }

  list({ includeRetired = true } = {}) {
    const rows = this.store.all(
      `SELECT l.*, a.name, a.role, a.enabled, a.source, a.model_role FROM agent_lifecycle l
       JOIN agents a ON a.id = l.agent_id
       ${includeRetired ? '' : "WHERE l.status != 'retired'"}
       ORDER BY l.created DESC LIMIT 200`,
    );
    return rows.map((r) => ({
      id: r.agent_id,
      name: r.name,
      role: r.role,
      enabled: Boolean(r.enabled),
      source: r.source,
      modelRole: r.model_role,
      parent: r.parent_id,
      generation: r.generation,
      status: r.status,
      purpose: r.purpose,
      maxChildren: r.max_children,
      childCount: r.child_count,
      assignments: r.assignment_count,
      lastAssigned: r.last_assigned,
      retiredReason: r.retired_reason,
      created: r.created,
    }));
  }

  stats() {
    const byStatus = this.store.all('SELECT status, COUNT(*) AS n FROM agent_lifecycle GROUP BY status');
    const events = this.store.get('SELECT COUNT(*) AS n FROM agent_spawn_events').n;
    return {
      byStatus,
      spawnEvents: events,
      activeSpawned: this.activeSpawnedCount(),
      caps: { maxDepth: MAX_SPAWN_DEPTH, maxActiveSpawned: MAX_ACTIVE_SPAWNED, defaultMaxChildren: DEFAULT_MAX_CHILDREN },
    };
  }

  capabilities() {
    return {
      spawning: 'bounded: depth <= 2, lifetime child caps, approval-risk tools never auto-granted',
      lifecycle: ['active', 'paused', 'retired'],
      assignment: 'synchronous through the agent runtime with manager context; ledger-recorded',
      lineage: 'every spawn records parent, actor, reason, granted tools in agent_spawn_events',
      boundary: 'spawned agents cannot bypass approvals; spawning powers require canSpawn and are approval-gated themselves',
      notYet: 'no distributed remote spawning, no automatic reproduction, no resource accounting per agent',
    };
  }
}

export function errorText(err) {
  return errorMessage(err);
}
