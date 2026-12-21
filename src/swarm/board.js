// Swarm Board: append-only board.jsonl + members.json roster + @mention/@all word-start
// case-insensitive routing (up to 64 hops, 3-strike loop breaker) + unread cursors (last_read_seq),
// plus work_ahead_runs, hire_proposals, and undoable bot_plans/bot_actions.
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso, errorMessage, truncate } from '../core/util.js';

export const MAIN = 'main';
export const ALL = '*';
export const MAX_ROUTING_HOPS = 64;
export const LOOP_BREAKER_STRIKES = 3;
export const MAX_ROUTE_CHAINS = 1000;

const NAME_RUNE = /[\p{L}\p{Nd}_-]/u;

function namedToken(lowerText, lowerName) {
  if (!lowerName) return false;
  for (let i = lowerText.indexOf('@'); i >= 0; i = lowerText.indexOf('@', i + 1)) {
    if (i > 0) {
      const before = [...lowerText.slice(Math.max(0, i - 2), i)].pop();
      if (NAME_RUNE.test(before)) continue;
    }
    if (!lowerText.startsWith(lowerName, i + 1)) continue;
    const j = i + 1 + lowerName.length;
    if (j >= lowerText.length) return true;
    if (!NAME_RUNE.test(String.fromCodePoint(lowerText.codePointAt(j)))) return true;
  }
  return false;
}

function named(lowerText, lowerName) {
  if (namedToken(lowerText, lowerName)) return true;
  const m = lowerName.match(/^(.+)-\d+$/);
  return m ? namedToken(lowerText, m[1]) : false;
}

export function mentionsOf(text, names) {
  const lower = String(text || '').toLowerCase();
  return {
    mentions: names.filter((n) => named(lower, String(n).toLowerCase())),
    all: named(lower, 'all'),
  };
}

export function mentions(text, name) {
  const lower = String(text || '').toLowerCase();
  return named(lower, String(name || '').toLowerCase()) || named(lower, 'all');
}

export const channelOf = (m) => (typeof m?.channel === 'string' && m.channel ? m.channel : MAIN);
export const controlOf = (m) => (m?.control && typeof m.control === 'object' && !Array.isArray(m.control) ? m.control : null);

const ALL_BY_ROLE = new Set(['coordinator', 'narrator', 'monitor']);
const ROLE_WORKER_NAME = /^(?:narrator|monitor)(?:-\d+)?$/;
export function effectiveChannels(role, set, name) {
  if (Array.isArray(set)) return set;
  if (ALL_BY_ROLE.has(role)) return [ALL];
  if ((!role || role === 'worker') && ROLE_WORKER_NAME.test(String(name ?? ''))) return [ALL];
  return [];
}

function touches(m, name) {
  const c = controlOf(m);
  return !!c && (c.op === 'subscribe' || c.op === 'unsubscribe') && Array.isArray(c.members) && c.members.includes(name);
}

const storedSet = (map, name) => {
  const v = map && typeof map === 'object' ? map[name] : null;
  return Array.isArray(v) ? v : null;
};

export function channelsAt(name, current, msgs) {
  let set = Array.isArray(current) ? current : null;
  const first = msgs.find((m) => touches(m, name));
  if (first) set = storedSet(controlOf(first).prev, name);
  return msgs.map((m) => {
    if (touches(m, name)) set = storedSet(controlOf(m).next, name);
    return set;
  });
}

const CHANNEL_NAME = /^[a-z][a-z0-9-]{0,23}$/;
const RESERVED = new Set(['main', 'all', 'here']);

export function channelMentions(text) {
  const lower = String(text || '').toLowerCase();
  const out = [];
  for (let i = lower.indexOf('@#'); i >= 0; i = lower.indexOf('@#', i + 1)) {
    if (i > 0 && NAME_RUNE.test([...lower.slice(Math.max(0, i - 2), i)].pop())) continue;
    let j = i + 2;
    while (j < lower.length) {
      const r = String.fromCodePoint(lower.codePointAt(j));
      if (!NAME_RUNE.test(r)) break;
      j += r.length;
    }
    const name = lower.slice(i + 2, j);
    if ((name === MAIN || (CHANNEL_NAME.test(name) && !RESERVED.has(name))) && !out.includes(name)) out.push(name);
  }
  return out;
}

export function mentionsIn(text, name, set, active) {
  if (mentions(text, name)) return true;
  if (!active) return false;
  const all = set.includes(ALL);
  return channelMentions(text).some((c) => c !== MAIN && (all || set.includes(c)) && active(c));
}

export function activeAt(registry, msgs) {
  const reg = new Map((Array.isArray(registry) ? registry : []).map((c) => [c.name, c]));
  if (!reg.size) return msgs.map(() => null);
  const created = new Map();
  const archived = new Map();
  for (const m of msgs) {
    const c = controlOf(m);
    if (c?.op === 'create') created.set(c.channel, Number(m.seq) || 0);
    if (c?.op === 'archive') archived.set(c.channel, Number(m.seq) || 0);
  }
  return msgs.map((m) => {
    const seq = Number(m.seq) || 0;
    return (c) => {
      const ch = reg.get(c);
      if (!ch) return false;
      if (created.has(c) && seq < created.get(c)) return false;
      if (ch.archived) return archived.has(c) && seq < archived.get(c);
      return true;
    };
  });
}

export function seesIn(name, set, msg, active) {
  const ch = channelOf(msg);
  if (ch === MAIN || msg?.agent === name) return true;
  if (set.includes(ALL) || set.includes(ch)) return true;
  return mentionsIn(msg?.text, name, set, active);
}

export const countsUnread = (msg) => !controlOf(msg);

export function memberView(name, role, current, msgs, registry) {
  const sets = channelsAt(name, current, msgs);
  const active = activeAt(registry, msgs);
  const visible = msgs.map((m, i) => seesIn(name, effectiveChannels(role, sets[i], name), m, active[i]));
  return { visible, unread: msgs.map((m, i) => visible[i] && countsUnread(m)) };
}

export function channelRegistry(msgs) {
  const byName = new Map();
  for (const m of msgs) {
    const c = controlOf(m);
    if (!c || typeof c.channel !== 'string' || !c.channel) continue;
    if (c.op === 'create' && !byName.has(c.channel)) {
      byName.set(c.channel, { name: c.channel, topic: typeof c.topic === 'string' ? c.topic : '', created_by: String(m.agent ?? ''), archived: false });
    } else if (c.op === 'archive') {
      const e = byName.get(c.channel) || { name: c.channel, topic: '', created_by: '', archived: false };
      e.archived = true;
      byName.set(c.channel, e);
    }
  }
  return [...byName.values()];
}

export function currentChannels(name, stored, msgs) {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (touches(msgs[i], name)) return storedSet(controlOf(msgs[i]).next, name);
  }
  return Array.isArray(stored) ? stored : null;
}

export function visibleUnread(name, role, current, msgs, lastRead, registry) {
  const { unread } = memberView(name, role, current, msgs, registry);
  let n = 0;
  for (let i = 0; i < msgs.length; i++) {
    if (unread[i] && (Number(msgs[i].seq) || 0) > lastRead) n++;
  }
  return n;
}

export class SwarmBoard {
  constructor({ dir = null, store = null, ledger = null, bus = null, runtime = null, title = 'Swarm Board' } = {}) {
    this.dir = dir ? path.resolve(dir) : null;
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.runtime = runtime;
    this.title = title;
    this._msgs = [];
    this._roster = { title, members: {} };
    this._routeChains = new Map(); // chainId -> { hops, strikes: Map<pairKey, count> }
    this._memWorkAhead = [];
    this._memHires = [];
    this._memPlans = [];
    this._memActions = [];

    if (this.dir) {
      fs.mkdirSync(this.dir, { recursive: true });
      this.#loadFromDisk();
    }
  }

  get boardFile() { return this.dir ? path.join(this.dir, 'board.jsonl') : null; }
  get membersFile() { return this.dir ? path.join(this.dir, 'members.json') : null; }

  #loadFromDisk() {
    if (this.membersFile && fs.existsSync(this.membersFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.membersFile, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          this._roster = {
            title: parsed.title || this.title,
            members: parsed.members && typeof parsed.members === 'object' ? parsed.members : {},
          };
        }
      } catch { /* ignore corrupt initial members */ }
    }
    if (this.boardFile && fs.existsSync(this.boardFile)) {
      const lines = fs.readFileSync(this.boardFile, 'utf8').split(/\r?\n/).filter(Boolean);
      this._msgs = [];
      for (const line of lines) {
        try { this._msgs.push(JSON.parse(line)); } catch { /* skip malformed line */ }
      }
    }
  }

  #saveRoster() {
    if (!this.membersFile) return;
    fs.writeFileSync(this.membersFile, JSON.stringify(this._roster, null, 2));
  }

  #appendLine(entry) {
    if (!this.boardFile) return;
    fs.appendFileSync(this.boardFile, JSON.stringify(entry) + '\n', 'utf8');
  }

  // ---------- roster & cursors ----------
  registerMember(name, meta = {}) {
    if (!name || !String(name).trim()) throw new Error('member name is required');
    const id = String(name).trim();
    const existing = this._roster.members[id] || {};
    this._roster.members[id] = {
      role: meta.role || existing.role || 'worker',
      status: meta.status || existing.status || 'idle',
      agent_id: meta.agentId || meta.agent_id || existing.agent_id || id,
      conversation_id: meta.conversationId || meta.conversation_id || existing.conversation_id || null,
      channels: meta.channels !== undefined ? meta.channels : (existing.channels ?? null),
      last_read_seq: meta.last_read_seq ?? existing.last_read_seq ?? 0,
      last_step_at: meta.last_step_at ?? existing.last_step_at ?? nowIso(),
      last_error: meta.last_error ?? existing.last_error ?? null,
      in_wait: Boolean(meta.in_wait ?? existing.in_wait ?? false),
      updated: nowIso(),
    };
    this.#saveRoster();
    return { name: id, ...this._roster.members[id] };
  }

  updateMember(name, patch = {}) {
    const existing = this._roster.members[name];
    if (!existing) throw new Error(`member ${name} not registered`);
    this._roster.members[name] = { ...existing, ...patch, updated: nowIso() };
    this.#saveRoster();
    return { name, ...this._roster.members[name] };
  }

  removeMember(name) {
    delete this._roster.members[name];
    this.#saveRoster();
  }

  listMembers() {
    return Object.entries(this._roster.members).map(([name, m]) => ({ name, ...m }));
  }

  getRoster() {
    return { title: this._roster.title, members: structuredClone(this._roster.members) };
  }

  headSeq() {
    return this._msgs.length ? (Number(this._msgs.at(-1).seq) || this._msgs.length) : 0;
  }

  markRead(memberName, seq = this.headSeq()) {
    const m = this._roster.members[memberName];
    if (!m) throw new Error(`member ${memberName} not registered`);
    const target = Math.max(m.last_read_seq || 0, Math.min(this.headSeq(), Number(seq) || 0));
    m.last_read_seq = target;
    m.updated = nowIso();
    this.#saveRoster();
    return target;
  }

  unreadCount(memberName) {
    const m = this._roster.members[memberName];
    if (!m) return 0;
    const reg = channelRegistry(this._msgs);
    const cur = currentChannels(memberName, m.channels, this._msgs);
    return visibleUnread(memberName, m.role, cur, this._msgs, m.last_read_seq || 0, reg);
  }

  // ---------- channels & posting ----------
  createChannel(name, { agent = 'coordinator', topic = '' } = {}) {
    return this.post({
      agent,
      channel: MAIN,
      text: `Created channel #${name}${topic ? `: ${topic}` : ''}`,
      control: { op: 'create', channel: name, topic },
    });
  }

  archiveChannel(name, { agent = 'coordinator' } = {}) {
    return this.post({
      agent,
      channel: MAIN,
      text: `Archived channel #${name}`,
      control: { op: 'archive', channel: name },
    });
  }

  subscribe(channel, members, { agent = 'coordinator' } = {}) {
    const prev = {};
    const next = {};
    for (const name of members) {
      const m = this._roster.members[name];
      const cur = m ? currentChannels(name, m.channels, this._msgs) : null;
      prev[name] = cur ? [...cur] : null;
      const base = Array.isArray(cur) ? [...cur] : [];
      if (!base.includes(channel)) base.push(channel);
      next[name] = base;
      if (m) m.channels = base;
    }
    this.#saveRoster();
    return this.post({
      agent,
      channel: MAIN,
      text: `Subscribed ${members.join(', ')} to #${channel}`,
      control: { op: 'subscribe', channel, members, prev, next },
    });
  }

  unsubscribe(channel, members, { agent = 'coordinator' } = {}) {
    const prev = {};
    const next = {};
    for (const name of members) {
      const m = this._roster.members[name];
      const cur = m ? currentChannels(name, m.channels, this._msgs) : null;
      prev[name] = cur ? [...cur] : null;
      const base = Array.isArray(cur) ? cur.filter((c) => c !== channel) : [];
      next[name] = base;
      if (m) m.channels = base;
    }
    this.#saveRoster();
    return this.post({
      agent,
      channel: MAIN,
      text: `Unsubscribed ${members.join(', ')} from #${channel}`,
      control: { op: 'unsubscribe', channel, members, prev, next },
    });
  }

  /**
   * Resolve @mention / @all / @#channel targets with 64-hop limit & 3-strike loop breaker.
   */
  routeTargets(msg, { chainId = null } = {}) {
    const memberNames = Object.keys(this._roster.members);
    const { mentions: direct, all } = mentionsOf(msg.text, memberNames);
    const reg = channelRegistry(this._msgs);
    const chMentions = channelMentions(msg.text);

    let targets = new Set();
    if (all) {
      for (const n of memberNames) {
        if (n !== msg.agent) targets.add(n);
      }
    } else {
      for (const n of direct) {
        if (n !== msg.agent) targets.add(n);
      }
      if (chMentions.length) {
        const active = activeAt(reg, this._msgs).at(-1);
        for (const n of memberNames) {
          if (n === msg.agent) continue;
          const m = this._roster.members[n];
          const set = effectiveChannels(m.role, currentChannels(n, m.channels, this._msgs), n);
          if (active && chMentions.some((c) => c !== MAIN && (set.includes(ALL) || set.includes(c)) && active(c))) {
            targets.add(n);
          }
        }
      }
    }

    const cid = chainId || msg.chain_id || `chain_${msg.seq}`;
    let chain = this._routeChains.get(cid);
    if (chain) {
      // Refresh insertion order so actively used chains stay hot
      this._routeChains.delete(cid);
      this._routeChains.set(cid, chain);
    } else {
      if (this._routeChains.size >= MAX_ROUTE_CHAINS) {
        const oldestKey = this._routeChains.keys().next().value;
        if (oldestKey !== undefined) this._routeChains.delete(oldestKey);
      }
      chain = { hops: 0, strikes: new Map() };
      this._routeChains.set(cid, chain);
    }

    const delivered = [];
    const blocked = [];
    let loopBroken = false;
    let hopLimitReached = false;

    for (const target of targets) {
      if (chain.hops >= MAX_ROUTING_HOPS) {
        hopLimitReached = true;
        blocked.push({ target, reason: 'max_hops_64' });
        continue;
      }
      const pairKey = [msg.agent, target].sort().join('<->');
      const count = (chain.strikes.get(pairKey) || 0) + 1;
      if (count > LOOP_BREAKER_STRIKES) {
        loopBroken = true;
        blocked.push({ target, reason: 'loop_breaker_3_strikes', strikes: count });
        continue;
      }
      chain.strikes.set(pairKey, count);
      chain.hops += 1;
      delivered.push(target);
    }

    return {
      chainId: cid,
      all,
      direct,
      channelMentions: chMentions,
      delivered,
      blocked,
      loopBroken,
      hopLimitReached,
      hops: chain.hops,
    };
  }

  post({ agent = 'coordinator', text = '', channel = MAIN, replyTo = null, chainId = null, control = null, meta = null } = {}) {
    const seq = this.headSeq() + 1;
    const entry = {
      seq,
      ts: nowIso(),
      agent: String(agent),
      channel: channel || MAIN,
      text: String(text),
      ...(replyTo ? { reply_to: replyTo } : {}),
      ...(chainId ? { chain_id: chainId } : {}),
      ...(control ? { control } : {}),
      ...(meta ? { meta } : {}),
    };
    this._msgs.push(entry);
    this.#appendLine(entry);

    if (this._roster.members[entry.agent]) {
      this._roster.members[entry.agent].last_step_at = entry.ts;
      this.#saveRoster();
    }

    const routing = control ? { chainId: null, delivered: [], blocked: [], loopBroken: false, hopLimitReached: false, hops: 0 } : this.routeTargets(entry, { chainId });
    entry.routing = { delivered: routing.delivered, blocked: routing.blocked, loopBroken: routing.loopBroken, hopLimitReached: routing.hopLimitReached, hops: routing.hops };

    this.bus?.publish('swarm.message', { msg: entry, routing });
    if (routing.loopBroken || routing.hopLimitReached) {
      this.bus?.publish('swarm.loop_breaker', { seq, chainId: routing.chainId, blocked: routing.blocked });
    }
    return { message: entry, routing };
  }

  /** Convenience: dispatch @mentions through a handler or injected runtime (bounded by 64 hops & 3-strike breaker). */
  async dispatch(msgOrPost, handler = null) {
    const { message, routing } = msgOrPost.message ? msgOrPost : this.post(msgOrPost);
    const responses = [];
    for (const target of routing.delivered) {
      if (typeof handler === 'function') {
        const reply = await handler(target, message);
        if (reply) {
          const posted = this.post({
            agent: target,
            text: typeof reply === 'string' ? reply : reply.text,
            channel: message.channel,
            replyTo: message.seq,
            chainId: routing.chainId,
          });
          responses.push(posted);
        }
      } else if (this.runtime?.run) {
        const m = this._roster.members[target];
        const res = await this.runtime.run(m?.agent_id || target, `Swarm board message from @${message.agent} (#${message.seq}):\n${message.text}`);
        responses.push(this.post({
          agent: target,
          text: res.final,
          channel: message.channel,
          replyTo: message.seq,
          chainId: routing.chainId,
        }));
      }
    }
    return { message, routing, responses };
  }

  readMessages({ channel = null, sinceSeq = 0, limit = 500 } = {}) {
    return this._msgs
      .filter((m) => (Number(m.seq) || 0) > sinceSeq && (!channel || channelOf(m) === channel))
      .slice(-Math.max(1, limit));
  }

  channels() {
    return channelRegistry(this._msgs);
  }

  // ---------- work_ahead_runs ----------
  async startWorkAhead({ channelId = null, agentId, prompt, runNow = false } = {}) {
    const id = newId('wah');
    const created = nowIso();
    let result = null;
    let status = 'queued';

    if (this.store) {
      this.store.run(
        'INSERT INTO work_ahead_runs (id, channel_id, agent_id, prompt, result, status, created) VALUES (?, ?, ?, ?, NULL, ?, ?)',
        id, channelId, agentId, String(prompt), status, created,
      );
    } else {
      this._memWorkAhead.push({ id, channel_id: channelId, agent_id: agentId, prompt: String(prompt), result: null, status, created });
    }

    if (runNow && this.runtime?.run) {
      try {
        const out = await this.runtime.run(agentId, String(prompt));
        result = out.final;
        status = 'completed';
      } catch (err) {
        result = errorMessage(err);
        status = 'failed';
      }
      this.completeWorkAhead(id, { status, result });
    }

    return this.getWorkAhead(id);
  }

  completeWorkAhead(id, { status = 'completed', result = '' } = {}) {
    if (this.store) {
      this.store.run('UPDATE work_ahead_runs SET status = ?, result = ? WHERE id = ?', status, truncate(String(result || ''), 8000), id);
    } else {
      const item = this._memWorkAhead.find((w) => w.id === id);
      if (item) { item.status = status; item.result = result; }
    }
    return this.getWorkAhead(id);
  }

  getWorkAhead(id) {
    return this.store
      ? this.store.get('SELECT * FROM work_ahead_runs WHERE id = ?', id)
      : (this._memWorkAhead.find((w) => w.id === id) || null);
  }

  listWorkAhead(limit = 50) {
    const lim = Math.min(200, Math.max(1, limit | 0));
    return this.store
      ? this.store.all(`SELECT * FROM work_ahead_runs ORDER BY created DESC LIMIT ${lim}`)
      : this._memWorkAhead.slice(-lim).reverse();
  }

  // ---------- hire_proposals ----------
  proposeHire({ proposerAgentId = null, role, spec = {}, policy = 'manual' } = {}) {
    const id = newId('hir');
    const created = nowIso();
    if (this.store) {
      this.store.run(
        "INSERT INTO hire_proposals (id, proposer_agent_id, role, spec_json, policy, status, created) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
        id, proposerAgentId, String(role), JSON.stringify(spec || {}), policy, created,
      );
    } else {
      this._memHires.push({ id, proposer_agent_id: proposerAgentId, role: String(role), spec_json: JSON.stringify(spec || {}), policy, status: 'pending', created });
    }
    this.bus?.publish('swarm.hire_proposal', { id, proposerAgentId, role });
    return this.getHireProposal(id);
  }

  decideHire(id, approve, { memberName = null } = {}) {
    const p = this.getHireProposal(id);
    if (!p) throw new Error(`hire proposal ${id} not found`);
    const status = approve ? 'approved' : 'rejected';
    if (this.store) {
      this.store.run('UPDATE hire_proposals SET status = ? WHERE id = ?', status, id);
    } else {
      p.status = status;
    }
    if (approve) {
      const name = memberName || p.spec?.name || `${String(p.role).toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}-1`;
      this.registerMember(name, { role: p.role, status: 'idle', ...(p.spec || {}) });
    }
    return this.getHireProposal(id);
  }

  getHireProposal(id) {
    const row = this.store
      ? this.store.get('SELECT * FROM hire_proposals WHERE id = ?', id)
      : this._memHires.find((h) => h.id === id);
    return row ? { ...row, spec: JSON.parse(row.spec_json || '{}') } : null;
  }

  listHireProposals(status = null) {
    const rows = this.store
      ? this.store.all('SELECT * FROM hire_proposals WHERE (? IS NULL OR status = ?) ORDER BY created DESC LIMIT 100', status, status)
      : this._memHires.filter((h) => !status || h.status === status);
    return rows.map((r) => ({ ...r, spec: JSON.parse(r.spec_json || '{}') }));
  }

  // ---------- undoable bot_plans / bot_actions ----------
  createPlan({ agentId, title, steps = [], status = 'draft' } = {}) {
    const id = newId('bpl');
    const created = nowIso();
    if (this.store) {
      this.store.run(
        'INSERT INTO bot_plans (id, agent_id, title, steps_json, status, created) VALUES (?, ?, ?, ?, ?, ?)',
        id, agentId, String(title), JSON.stringify(steps || []), status, created,
      );
    } else {
      this._memPlans.push({ id, agent_id: agentId, title: String(title), steps_json: JSON.stringify(steps || []), status, created });
    }
    return this.getPlan(id);
  }

  getPlan(id) {
    const row = this.store
      ? this.store.get('SELECT * FROM bot_plans WHERE id = ?', id)
      : this._memPlans.find((p) => p.id === id);
    return row ? { ...row, steps: JSON.parse(row.steps_json || '[]') } : null;
  }

  recordAction({ planId = null, agentId, actionType, payload = {}, undo = null } = {}) {
    const id = newId('bac');
    const created = nowIso();
    if (this.store) {
      this.store.run(
        "INSERT INTO bot_actions (id, plan_id, agent_id, action_type, payload_json, undo_json, status, created) VALUES (?, ?, ?, ?, ?, ?, 'applied', ?)",
        id, planId, agentId, String(actionType), JSON.stringify(payload || {}), undo ? JSON.stringify(undo) : null, created,
      );
    } else {
      this._memActions.push({ id, plan_id: planId, agent_id: agentId, action_type: String(actionType), payload_json: JSON.stringify(payload || {}), undo_json: undo ? JSON.stringify(undo) : null, status: 'applied', created });
    }
    this.ledger?.append('swarm.bot_action', { id, planId, agentId, actionType }, agentId);
    return this.getAction(id);
  }

  async undoAction(actionId, undoHandler = null) {
    const act = this.getAction(actionId);
    if (!act) throw new Error(`bot action ${actionId} not found`);
    if (act.status === 'undone') return act;
    if (!act.undo) throw new Error(`bot action ${actionId} has no undo descriptor`);
    if (typeof undoHandler === 'function') {
      await undoHandler(act.undo, act);
    }
    if (this.store) {
      this.store.run("UPDATE bot_actions SET status = 'undone' WHERE id = ?", actionId);
    } else {
      const item = this._memActions.find((a) => a.id === actionId);
      if (item) item.status = 'undone';
    }
    this.ledger?.append('swarm.bot_action_undo', { id: actionId, agentId: act.agent_id }, act.agent_id);
    return this.getAction(actionId);
  }

  getAction(id) {
    const row = this.store
      ? this.store.get('SELECT * FROM bot_actions WHERE id = ?', id)
      : this._memActions.find((a) => a.id === id);
    return row ? { ...row, payload: JSON.parse(row.payload_json || '{}'), undo: row.undo_json ? JSON.parse(row.undo_json) : null } : null;
  }

  listActions(planId = null) {
    const rows = this.store
      ? this.store.all('SELECT * FROM bot_actions WHERE (? IS NULL OR plan_id = ?) ORDER BY created DESC LIMIT 200', planId, planId)
      : this._memActions.filter((a) => !planId || a.plan_id === planId);
    return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload_json || '{}'), undo: r.undo_json ? JSON.parse(r.undo_json) : null }));
  }
}
