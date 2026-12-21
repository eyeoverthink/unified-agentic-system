// Unified ChannelManager (internal multi-agent channels + external adapters)
// and unified M5 registerTools(registry, deps) aggregator (zero imports from M2/M3/M4/M6).
import { newId, nowIso } from '../core/util.js';
import { hydrate } from '../storage/db.js';
import { WhatsAppAdapter } from './whatsapp.js';
import { TelegramAdapter } from './telegram.js';
import { DiscordAdapter } from './discord.js';
import { SlackAdapter } from './slack.js';
import { SmsAdapter } from './sms.js';
import { EmailAdapter } from './email.js';
import { PushAdapter } from './push.js';
import { CrmManager } from '../crm/crm.js';
import { StripeSync } from '../crm/stripe-sync.js';
import { PocketEngine } from '../pocket/engine.js';
import { PocketKitService } from '../pocket/kits.js';
import { MadeKits } from '../pocket/made-kits.js';
import { PocketTunnel } from '../pocket/tunnel.js';
import { LifeAssistant } from '../life/assistant.js';
import { ZombieHunter } from '../zombie/hunter.js';
import { SitePublisher } from '../sites/publisher.js';
import { WidgetRegistry, NearIntents } from '../sites/widgets.js';

export const MAX_PEER_HOPS = 2;

export class ChannelManager {
  constructor({ store, ledger = null, bus = null, runAgent = null, config = {} } = {}) {
    if (!store) throw new Error('ChannelManager requires store');
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.runAgent = runAgent;
    this.assignments = new Map(); // assignmentId -> { id, channelId, agentId, task, status, result, error, created, finished }

    this.adapters = {
      whatsapp: new WhatsAppAdapter(config.whatsapp || {}),
      telegram: new TelegramAdapter(config.telegram || {}),
      discord: new DiscordAdapter(config.discord || {}),
      slack: new SlackAdapter(config.slack || {}),
      sms: new SmsAdapter(config.sms || {}),
      email: new EmailAdapter({ store, bus, ledger, ...(config.email || {}) }),
      push: new PushAdapter(config.push || {}),
    };
  }

  #hydrateChannel(row) {
    if (!row) return null;
    const h = hydrate(row, ['config_json', 'members_json']);
    return {
      ...h,
      config: h.config_json && typeof h.config_json === 'object' ? h.config_json : {},
      members: Array.isArray(h.members_json) ? h.members_json : [],
      enabled: Boolean(h.enabled),
    };
  }

  #hydrateMessage(row) {
    if (!row) return null;
    const h = hydrate(row, ['meta_json']);
    return { ...h, meta: h.meta_json && typeof h.meta_json === 'object' ? h.meta_json : {} };
  }

  getAdapter(kind) {
    const adapter = this.adapters[String(kind || '').toLowerCase()];
    if (!adapter) throw new Error(`Unknown channel adapter: ${kind}`);
    return adapter;
  }

  createChannel({ id = newId('ch'), kind = 'internal', name, config = {}, members = [], instructions = '', enabled = true }) {
    const updated = nowIso();
    this.store.run(
      `INSERT INTO channels (id, kind, name, config_json, members_json, instructions, enabled, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name, config_json = excluded.config_json,
         members_json = excluded.members_json, instructions = excluded.instructions, enabled = excluded.enabled, updated = excluded.updated`,
      id, kind, name || id, config, [...new Set(members)], String(instructions || ''), enabled ? 1 : 0, updated,
    );
    return this.getChannel(id);
  }

  getChannel(id) {
    return this.#hydrateChannel(this.store.get('SELECT * FROM channels WHERE id = ?', id));
  }

  listPlaces({ kind = null } = {}) {
    const rows = this.store.all(
      `SELECT * FROM channels WHERE (? IS NULL OR kind = ?) ORDER BY updated DESC`,
      kind, kind,
    ).map((r) => this.#hydrateChannel(r));
    return {
      channels: rows,
      adapters: Object.keys(this.adapters).map((k) => ({ kind: k, mode: this.adapters[k].mode || 'loopback' })),
    };
  }

  ensureChannel(channelId, kind = 'internal') {
    let ch = this.getChannel(channelId);
    if (!ch) ch = this.createChannel({ id: channelId, kind, name: channelId });
    return ch;
  }

  recordMessage({ channelId, sender, recipient = null, body, meta = {}, direction = 'inbound', ts = nowIso() }) {
    this.ensureChannel(channelId, meta.kind || 'internal');
    const id = newId('cmsg');
    this.store.run(
      `INSERT INTO channel_messages (id, channel_id, sender, recipient, body, meta_json, direction, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id, channelId, String(sender), recipient, String(body ?? ''), meta, direction, ts,
    );
    const msg = this.#hydrateMessage(this.store.get('SELECT * FROM channel_messages WHERE id = ?', id));
    this.bus?.publish('channel.message', msg);
    return msg;
  }

  channelHistory(channelId, { limit = 50, before = null } = {}) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(
      `SELECT * FROM channel_messages
       WHERE channel_id = ? AND (? IS NULL OR ts < ?)
       ORDER BY ts DESC LIMIT ${lim}`,
      channelId, before, before,
    ).map((r) => this.#hydrateMessage(r)).reverse();
  }

  channelAddMember(channelId, memberId) {
    const ch = this.ensureChannel(channelId);
    const members = [...new Set([...ch.members, String(memberId)])];
    this.store.run('UPDATE channels SET members_json = ?, updated = ? WHERE id = ?', members, nowIso(), channelId);
    return this.getChannel(channelId);
  }

  channelRemoveMember(channelId, memberId) {
    const ch = this.ensureChannel(channelId);
    const members = ch.members.filter((m) => m !== String(memberId));
    this.store.run('UPDATE channels SET members_json = ?, updated = ? WHERE id = ?', members, nowIso(), channelId);
    return this.getChannel(channelId);
  }

  channelSetInstructions(channelId, instructions) {
    this.ensureChannel(channelId);
    this.store.run('UPDATE channels SET instructions = ?, updated = ? WHERE id = ?', String(instructions ?? ''), nowIso(), channelId);
    return this.getChannel(channelId);
  }

  channelRemember(channelId, content, tags = []) {
    this.ensureChannel(channelId);
    const id = newId('cmem');
    const created = nowIso();
    this.store.run(
      'INSERT INTO channel_memories (id, channel_id, content, tags_json, created) VALUES (?, ?, ?, ?, ?)',
      id, channelId, String(content), Array.isArray(tags) ? tags : [], created,
    );
    return { id, channel_id: channelId, content: String(content), tags: Array.isArray(tags) ? tags : [], created };
  }

  channelMemories(channelId, query = '') {
    const like = query ? `%${query}%` : null;
    return this.store.all(
      `SELECT * FROM channel_memories WHERE channel_id = ? AND (? IS NULL OR content LIKE ? OR tags_json LIKE ?) ORDER BY created DESC`,
      channelId, like, like, like,
    ).map((r) => ({ ...r, tags: JSON.parse(r.tags_json || '[]') }));
  }

  channelForgetMemory(channelId, memoryId) {
    const res = this.store.run(
      'DELETE FROM channel_memories WHERE channel_id = ? AND (id = ? OR content = ?)',
      channelId, memoryId, memoryId,
    );
    return { ok: res.changes > 0, deleted: res.changes };
  }

  async channelAssign({ channelId, agentId, task, sender = 'operator', context = {} }) {
    if (!agentId || !task) throw new Error('channelAssign requires agentId and task');
    this.channelAddMember(channelId, agentId);
    const assignId = newId('asgn');
    const record = {
      id: assignId,
      channelId,
      agentId,
      task: String(task),
      sender,
      status: 'running',
      result: null,
      error: null,
      created: nowIso(),
      finished: null,
    };
    this.assignments.set(assignId, record);
    this.recordMessage({
      channelId,
      sender,
      recipient: agentId,
      body: String(task),
      meta: { kind: 'assign', assignmentId: assignId, hopCount: 0, context },
      direction: 'internal',
    });
    this.ledger?.append('channel.assign', { assignId, channelId, agentId }, sender);

    if (typeof this.runAgent === 'function') {
      try {
        const res = await this.runAgent({ agentId, channelId, task, context, assignmentId: assignId });
        if (record.status !== 'canceled') {
          record.status = 'completed';
          record.result = res;
          record.finished = nowIso();
          this.recordMessage({
            channelId,
            sender: agentId,
            recipient: sender,
            body: typeof res === 'string' ? res : JSON.stringify(res),
            meta: { kind: 'assign_result', assignmentId: assignId, hopCount: 0 },
            direction: 'outbound',
          });
        }
      } catch (err) {
        if (record.status !== 'canceled') {
          record.status = 'failed';
          record.error = err.message;
          record.finished = nowIso();
        }
      }
    } else {
      record.status = 'assigned';
    }
    return { ...record };
  }

  channelResult(assignmentId) {
    const rec = this.assignments.get(assignmentId);
    if (!rec) return { ok: false, error: `Assignment ${assignmentId} not found` };
    return { ok: true, ...rec };
  }

  channelCancel(assignmentId, reason = 'canceled') {
    const rec = this.assignments.get(assignmentId);
    if (!rec) return { ok: false, error: `Assignment ${assignmentId} not found` };
    rec.status = 'canceled';
    rec.error = reason;
    rec.finished = nowIso();
    this.ledger?.append('channel.cancel', { assignmentId, reason }, 'operator');
    return { ok: true, ...rec };
  }

  channelTransfer({ channelId, fromAgentId, toAgentId, reason = '' }) {
    if (!toAgentId) throw new Error('channelTransfer requires toAgentId');
    const ch = this.ensureChannel(channelId);
    const nextMembers = [...new Set([...ch.members.filter((m) => m !== fromAgentId), toAgentId])];
    this.store.run('UPDATE channels SET members_json = ?, updated = ? WHERE id = ?', nextMembers, nowIso(), channelId);
    const msg = this.recordMessage({
      channelId,
      sender: fromAgentId || 'system',
      recipient: toAgentId,
      body: reason ? `Transferred to ${toAgentId}: ${reason}` : `Transferred to ${toAgentId}`,
      meta: { kind: 'transfer', fromAgentId, toAgentId },
      direction: 'internal',
    });
    this.ledger?.append('channel.transfer', { channelId, fromAgentId, toAgentId, reason }, fromAgentId || 'system');
    return { ok: true, channel: this.getChannel(channelId), message: msg };
  }

  /** Peer-to-peer channel reply strictly capped at MAX_PEER_HOPS (2). */
  channelReply({ channelId, fromAgentId, toAgentId = null, body, replyToId = null, hopCount = null }) {
    let nextHop;
    if (hopCount !== null && hopCount !== undefined) {
      nextHop = Number(hopCount);
    } else if (replyToId) {
      const parent = this.store.get('SELECT meta_json FROM channel_messages WHERE id = ?', replyToId);
      const parentMeta = parent ? JSON.parse(parent.meta_json || '{}') : {};
      nextHop = Number(parentMeta.hopCount || 0) + 1;
    } else {
      nextHop = 1;
    }

    if (nextHop > MAX_PEER_HOPS) {
      this.ledger?.append('channel.reply_blocked', { channelId, fromAgentId, toAgentId, hopCount: nextHop }, fromAgentId || 'channel');
      return {
        ok: false,
        blocked: true,
        hopCount: nextHop,
        maxHops: MAX_PEER_HOPS,
        error: `channel_reply capped at ${MAX_PEER_HOPS} peer hops (attempted hop ${nextHop})`,
      };
    }

    const msg = this.recordMessage({
      channelId,
      sender: fromAgentId || 'agent',
      recipient: toAgentId,
      body: String(body ?? ''),
      meta: { kind: 'reply', replyToId, hopCount: nextHop },
      direction: 'reply',
    });
    return { ok: true, hopCount: nextHop, maxHops: MAX_PEER_HOPS, message: msg };
  }

  /** Post to an external messaging adapter or internal channel. */
  async post({ channelKind = 'internal', channelId, to, body, opts = {} }) {
    const kind = String(channelKind || 'internal').toLowerCase();
    let result;
    if (kind === 'whatsapp') {
      result = await this.adapters.whatsapp.send(to || channelId, body, opts);
    } else if (kind === 'telegram') {
      result = await this.adapters.telegram.sendMessage(to || channelId, body, opts);
    } else if (kind === 'discord') {
      result = await this.adapters.discord.sendMessage(to || channelId, body, opts);
    } else if (kind === 'slack') {
      result = await this.adapters.slack.postMessage(to || channelId, body, opts);
    } else if (kind === 'sms') {
      result = await this.adapters.sms.sendSms({ to: to || channelId, body, ...opts });
    } else if (kind === 'push') {
      result = await this.adapters.push.sendPush(to || channelId, body, opts);
    } else if (kind === 'email') {
      result = await this.adapters.email.sendEmail({ to: to || channelId, subject: opts.subject || 'Message', body, ...opts });
    } else {
      result = { ok: true };
    }

    const chId = channelId || `${kind}:${to || 'default'}`;
    const stored = this.recordMessage({
      channelId: chId,
      sender: opts.sender || 'agent',
      recipient: to || null,
      body: typeof body === 'string' ? body : JSON.stringify(body),
      meta: { kind, externalId: result.id || result.sid || result.ts || result.result?.message_id || null },
      direction: 'outbound',
    });
    return { ok: true, kind, result, message: stored };
  }

  async changePost({ channelKind = 'internal', channelId, messageId, body, opts = {} }) {
    const kind = String(channelKind || 'internal').toLowerCase();
    let external = null;
    if (kind === 'telegram') external = await this.adapters.telegram.editMessageText(channelId, messageId, body, opts);
    else if (kind === 'discord') external = await this.adapters.discord.editMessage(channelId, messageId, body);
    else if (kind === 'slack') external = await this.adapters.slack.updateMessage(channelId, messageId, body);

    this.store.run('UPDATE channel_messages SET body = ? WHERE id = ?', String(body ?? ''), messageId);
    return { ok: true, kind, messageId, body: String(body ?? ''), external };
  }

  shutdown() {
    this.adapters.email.shutdown();
  }
}

function addTool(registry, def) {
  const schema = def.parameters || { type: 'object', properties: {} };
  const full = {
    name: def.name,
    description: def.description,
    parameters: schema,
    inputSchema: schema,
    approval: Boolean(def.approval),
    riskClass: def.riskClass || null,
    execute: def.execute,
    handler: def.execute,
  };
  if (typeof registry?.register === 'function') return registry.register(full);
  if (typeof registry?.set === 'function') return registry.set(full.name, full);
  throw new Error('Tool registry must expose register(def) or set(name, def)');
}

/** Register all M5 tools (CHANNEL_*, MESSAGING_*, EMAIL_*, CRM_*, HOSTED_SITE_*, POCKET_*, LIFE_*, ZOMBIE_*). */
export function registerTools(registry, deps = {}) {
  if (!registry) throw new Error('registerTools requires a tool registry');
  const store = deps.store;
  const channels = deps.channels || (store ? new ChannelManager({ store, ledger: deps.ledger, bus: deps.bus, runAgent: deps.runAgent }) : null);
  const email = deps.email || channels?.adapters?.email;
  const crm = deps.crm || (store ? new CrmManager({ store, ledger: deps.ledger, bus: deps.bus, approvals: deps.approvals }) : null);
  const stripeSync = deps.stripeSync || (crm ? new StripeSync({ crm }) : null);
  const pocket = deps.pocket || (store ? new PocketEngine({ store, bus: deps.bus, ledger: deps.ledger }) : null);
  const pocketKits = deps.pocketKits || (pocket ? new PocketKitService({ engine: pocket }) : null);
  const madeKits = deps.madeKits || (store ? new MadeKits({ store, ledger: deps.ledger, bus: deps.bus }) : null);
  const pocketTunnel = deps.pocketTunnel || (pocket ? new PocketTunnel({ engine: pocket, store }) : null);
  const life = deps.life || (store ? new LifeAssistant({ store, ledger: deps.ledger, bus: deps.bus }) : null);
  const zombie = deps.zombie || (store ? new ZombieHunter({ store, ledger: deps.ledger, bus: deps.bus }) : null);
  const sites = deps.sites || (store ? new SitePublisher({ store, ledger: deps.ledger, bus: deps.bus }) : null);
  const widgets = deps.widgets || (store ? new WidgetRegistry({ store, bus: deps.bus }) : null);
  const nearIntents = deps.nearIntents || (store ? new NearIntents({ store, ledger: deps.ledger, bus: deps.bus, approvals: deps.approvals }) : null);

  // ---------- CHANNEL_* ----------
  addTool(registry, {
    name: 'channel_history',
    description: 'Read message history for an internal or external channel.',
    parameters: { type: 'object', properties: { channelId: { type: 'string' }, limit: { type: 'number' } }, required: ['channelId'] },
    execute: async ({ channelId, limit }) => channels.channelHistory(channelId, { limit }),
  });
  addTool(registry, {
    name: 'channel_assign',
    description: 'Assign a task to an agent in a channel.',
    parameters: { type: 'object', properties: { channelId: { type: 'string' }, agentId: { type: 'string' }, task: { type: 'string' }, sender: { type: 'string' } }, required: ['channelId', 'agentId', 'task'] },
    execute: async (args) => channels.channelAssign(args),
  });
  addTool(registry, {
    name: 'channel_transfer',
    description: 'Transfer channel task ownership from one agent to another.',
    parameters: { type: 'object', properties: { channelId: { type: 'string' }, fromAgentId: { type: 'string' }, toAgentId: { type: 'string' }, reason: { type: 'string' } }, required: ['channelId', 'toAgentId'] },
    execute: async (args) => channels.channelTransfer(args),
  });
  addTool(registry, {
    name: 'channel_result',
    description: 'Check the status or result of a channel assignment.',
    parameters: { type: 'object', properties: { assignmentId: { type: 'string' } }, required: ['assignmentId'] },
    execute: async ({ assignmentId }) => channels.channelResult(assignmentId),
  });
  addTool(registry, {
    name: 'channel_reply',
    description: 'Send a peer-to-peer reply inside a channel (capped at 2 peer hops).',
    parameters: { type: 'object', properties: { channelId: { type: 'string' }, fromAgentId: { type: 'string' }, toAgentId: { type: 'string' }, body: { type: 'string' }, replyToId: { type: 'string' }, hopCount: { type: 'number' } }, required: ['channelId', 'body'] },
    execute: async (args) => channels.channelReply(args),
  });
  addTool(registry, {
    name: 'channel_cancel',
    description: 'Cancel an active channel assignment.',
    parameters: { type: 'object', properties: { assignmentId: { type: 'string' }, reason: { type: 'string' } }, required: ['assignmentId'] },
    execute: async ({ assignmentId, reason }) => channels.channelCancel(assignmentId, reason),
  });
  addTool(registry, {
    name: 'channel_remember',
    description: 'Persist a memory entry scoped to a channel.',
    parameters: { type: 'object', properties: { channelId: { type: 'string' }, content: { type: 'string' }, tags: { type: 'array' } }, required: ['channelId', 'content'] },
    execute: async ({ channelId, content, tags }) => channels.channelRemember(channelId, content, tags),
  });
  addTool(registry, {
    name: 'channel_forget_memory',
    description: 'Delete a memory entry from a channel.',
    parameters: { type: 'object', properties: { channelId: { type: 'string' }, memoryId: { type: 'string' } }, required: ['channelId', 'memoryId'] },
    execute: async ({ channelId, memoryId }) => channels.channelForgetMemory(channelId, memoryId),
  });
  addTool(registry, {
    name: 'channel_add_member',
    description: 'Add a member agent or user to a channel.',
    parameters: { type: 'object', properties: { channelId: { type: 'string' }, memberId: { type: 'string' } }, required: ['channelId', 'memberId'] },
    execute: async ({ channelId, memberId }) => channels.channelAddMember(channelId, memberId),
  });
  addTool(registry, {
    name: 'channel_remove_member',
    description: 'Remove a member from a channel.',
    parameters: { type: 'object', properties: { channelId: { type: 'string' }, memberId: { type: 'string' } }, required: ['channelId', 'memberId'] },
    execute: async ({ channelId, memberId }) => channels.channelRemoveMember(channelId, memberId),
  });
  addTool(registry, {
    name: 'channel_set_instructions',
    description: 'Set channel-level system instructions.',
    parameters: { type: 'object', properties: { channelId: { type: 'string' }, instructions: { type: 'string' } }, required: ['channelId', 'instructions'] },
    execute: async ({ channelId, instructions }) => channels.channelSetInstructions(channelId, instructions),
  });

  // ---------- MESSAGING_* ----------
  addTool(registry, {
    name: 'messaging_remember',
    description: 'Remember a fact for a messaging place/channel.',
    parameters: { type: 'object', properties: { channelId: { type: 'string' }, content: { type: 'string' }, tags: { type: 'array' } }, required: ['channelId', 'content'] },
    execute: async ({ channelId, content, tags }) => channels.channelRemember(channelId, content, tags),
  });
  addTool(registry, {
    name: 'messaging_forget_memory',
    description: 'Forget a messaging place memory.',
    parameters: { type: 'object', properties: { channelId: { type: 'string' }, memoryId: { type: 'string' } }, required: ['channelId', 'memoryId'] },
    execute: async ({ channelId, memoryId }) => channels.channelForgetMemory(channelId, memoryId),
  });
  addTool(registry, {
    name: 'messaging_history',
    description: 'Fetch messaging history for a channel/place.',
    parameters: { type: 'object', properties: { channelId: { type: 'string' }, limit: { type: 'number' } }, required: ['channelId'] },
    execute: async ({ channelId, limit }) => channels.channelHistory(channelId, { limit }),
  });
  addTool(registry, {
    name: 'messaging_list_places',
    description: 'List configured messaging channels and external adapters.',
    parameters: { type: 'object', properties: { kind: { type: 'string' } } },
    execute: async ({ kind } = {}) => channels.listPlaces({ kind }),
  });
  addTool(registry, {
    name: 'messaging_post',
    description: 'Post a message to an external messaging adapter or internal channel.',
    parameters: { type: 'object', properties: { channelKind: { type: 'string' }, channelId: { type: 'string' }, to: { type: 'string' }, body: { type: 'string' }, opts: { type: 'object' } }, required: ['body'] },
    execute: async (args) => channels.post(args),
  });
  addTool(registry, {
    name: 'messaging_change_post',
    description: 'Edit a previously posted message on an external adapter or channel.',
    parameters: { type: 'object', properties: { channelKind: { type: 'string' }, channelId: { type: 'string' }, messageId: { type: 'string' }, body: { type: 'string' } }, required: ['messageId', 'body'] },
    execute: async (args) => channels.changePost(args),
  });

  // ---------- EMAIL_* ----------
  addTool(registry, {
    name: 'email_mailboxes',
    description: 'List configured email mailboxes.',
    parameters: { type: 'object', properties: {} },
    execute: async () => email.listMailboxes(),
  });
  addTool(registry, {
    name: 'email_find',
    description: 'Search emails by folder, mailbox, or query.',
    parameters: { type: 'object', properties: { mailboxId: { type: 'string' }, folder: { type: 'string' }, query: { type: 'string' }, unreadOnly: { type: 'boolean' }, limit: { type: 'number' } } },
    execute: async (args = {}) => email.findEmails(args),
  });
  addTool(registry, {
    name: 'email_read',
    description: 'Read a specific email by ID.',
    parameters: { type: 'object', properties: { id: { type: 'string' }, markRead: { type: 'boolean' } }, required: ['id'] },
    execute: async ({ id, markRead }) => email.readEmail(id, { markRead }),
  });
  addTool(registry, {
    name: 'email_update',
    description: 'Update email flags, folder, or status.',
    parameters: { type: 'object', properties: { id: { type: 'string' }, read: { type: 'boolean' }, starred: { type: 'boolean' }, folder: { type: 'string' } }, required: ['id'] },
    execute: async ({ id, ...patch }) => email.updateEmail(id, patch),
  });
  addTool(registry, {
    name: 'email_organize',
    description: 'Batch move/label/mark multiple emails.',
    parameters: { type: 'object', properties: { ids: { type: 'array' }, folder: { type: 'string' }, labels: { type: 'array' }, read: { type: 'boolean' } }, required: ['ids'] },
    execute: async (args) => email.organizeEmails(args),
  });
  addTool(registry, {
    name: 'email_templates',
    description: 'List or save email templates.',
    parameters: { type: 'object', properties: { action: { type: 'string' }, name: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } } },
    execute: async ({ action = 'list', name, subject, body } = {}) => {
      if (action === 'save' && name) return email.saveTemplate(name, { subject, body });
      return email.listTemplates();
    },
  });
  addTool(registry, {
    name: 'email_send',
    description: 'Send or queue an email (supports 10s send_after delay timer).',
    parameters: { type: 'object', properties: { mailboxId: { type: 'string' }, to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' }, template: { type: 'string' }, vars: { type: 'object' }, immediate: { type: 'boolean' }, sendAfterMs: { type: 'number' } }, required: ['to'] },
    execute: async (args) => email.sendEmail(args),
  });
  addTool(registry, {
    name: 'mail_wait_code',
    description: 'Wait for an inbound email matching sender/subject and extract OTP verification code.',
    parameters: { type: 'object', properties: { mailboxId: { type: 'string' }, senderPattern: { type: 'string' }, subjectPattern: { type: 'string' }, timeoutMs: { type: 'number' } } },
    execute: async (args = {}) => email.waitCode(args),
  });

  // ---------- CRM_* ----------
  addTool(registry, {
    name: 'crm_find',
    description: 'Search CRM customers with field-level privacy masking.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, status: { type: 'string' }, tag: { type: 'string' }, plan: { type: 'string' }, limit: { type: 'number' }, revealPrivate: { type: 'boolean' } } },
    execute: async (args = {}) => crm.findCustomers(args),
  });
  addTool(registry, {
    name: 'crm_customer',
    description: 'Get full CRM customer record, activity timeline, and payments.',
    parameters: { type: 'object', properties: { id: { type: 'string' }, revealPrivate: { type: 'boolean' } }, required: ['id'] },
    execute: async ({ id, revealPrivate }) => crm.getCustomer(id, { revealPrivate }),
  });
  addTool(registry, {
    name: 'crm_payments',
    description: 'List CRM payments or trigger a read-only Stripe sync.',
    parameters: { type: 'object', properties: { customerId: { type: 'string' }, syncStripe: { type: 'boolean' }, limit: { type: 'number' } } },
    execute: async ({ customerId, syncStripe, limit } = {}) => {
      if (syncStripe && stripeSync) await stripeSync.syncOnce();
      return crm.listPayments({ customerId, limit });
    },
  });
  addTool(registry, {
    name: 'crm_propose',
    description: 'Propose a CRM customer mutation requiring human approval before applying.',
    parameters: { type: 'object', properties: { customerId: { type: 'string' }, agentId: { type: 'string' }, patch: { type: 'object' }, reason: { type: 'string' } }, required: ['customerId', 'patch'] },
    execute: async (args) => crm.propose(args),
  });

  // ---------- HOSTED_SITE_* ----------
  addTool(registry, {
    name: 'list_sites',
    description: 'List active hosted static sites.',
    parameters: { type: 'object', properties: { includeExpired: { type: 'boolean' } } },
    execute: async (args = {}) => sites.list(args),
  });
  addTool(registry, {
    name: 'publish_site',
    description: 'Publish a new static site bundle under /sites/:slug/* (enforces 10 sites / 20 files / 2 MiB caps).',
    parameters: { type: 'object', properties: { slug: { type: 'string' }, files: { type: 'object' }, ttlMs: { type: 'number' } }, required: ['slug', 'files'] },
    execute: async (args) => sites.publish(args),
  });
  addTool(registry, {
    name: 'replace_site',
    description: 'Replace files of an existing hosted site.',
    parameters: { type: 'object', properties: { slug: { type: 'string' }, files: { type: 'object' }, ttlMs: { type: 'number' } }, required: ['slug', 'files'] },
    execute: async (args) => sites.replace(args),
  });
  addTool(registry, {
    name: 'delete_site',
    description: 'Delete a hosted static site by slug.',
    parameters: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] },
    execute: async ({ slug }) => sites.delete(slug),
  });

  // ---------- POCKET_* ----------
  addTool(registry, {
    name: 'pocket_wall_photo',
    description: 'Add a photo or note to a Wall Pocket App.',
    parameters: { type: 'object', properties: { code: { type: 'string' }, author: { type: 'string' }, caption: { type: 'string' }, mime: { type: 'string' }, dataBase64: { type: 'string' }, url: { type: 'string' } }, required: ['code'] },
    execute: async ({ code, ...item }) => pocketKits.act(code, { type: 'add_photo', ...item }, item.author || 'guest'),
  });
  addTool(registry, {
    name: 'desk_create',
    description: 'Create a new Desk Pocket App for lightweight support/intake.',
    parameters: { type: 'object', properties: { code: { type: 'string' }, title: { type: 'string' }, pin: { type: 'string' }, config: { type: 'object' } } },
    execute: async (args = {}) => pocketKits.create('desk', args),
  });
  addTool(registry, {
    name: 'gather_create',
    description: 'Create a new Gather Pocket App for event RSVPs & potluck items.',
    parameters: { type: 'object', properties: { code: { type: 'string' }, title: { type: 'string' }, pin: { type: 'string' }, config: { type: 'object' } } },
    execute: async (args = {}) => pocketKits.create('gather', args),
  });
  addTool(registry, {
    name: 'pocket_make',
    description: 'Create, check, dry-run, or rollback a MadeKit AI micro-app.',
    parameters: { type: 'object', properties: { action: { type: 'string' }, id: { type: 'string' }, name: { type: 'string' }, code: { type: 'string' }, targetVersion: { type: 'number' }, dryRunAction: { type: 'object' } } },
    execute: async ({ action = 'create', id, name, code, targetVersion, dryRunAction } = {}) => {
      if (action === 'lint') return madeKits.lint(code);
      if (action === 'check') return madeKits.check(code);
      if (action === 'secrets') return madeKits.secrets(code);
      if (action === 'dry_run') return madeKits.dryRun(code, { action: dryRunAction });
      if (action === 'rollback') return madeKits.rollback(id, targetVersion);
      if (action === 'update') return madeKits.update(id, code, { name });
      return madeKits.create({ id, name, code });
    },
  });
  addTool(registry, {
    name: 'split_tool',
    description: 'Create or interact with a Split expense-sharing Pocket App.',
    parameters: { type: 'object', properties: { code: { type: 'string' }, action: { type: 'object' }, title: { type: 'string' }, config: { type: 'object' } } },
    execute: async ({ code, action, title, config } = {}) => {
      if (!code || !pocket.getApp(code)) return pocketKits.create('split', { code, title, config });
      return pocketKits.act(code, action || { type: 'settle' });
    },
  });
  addTool(registry, {
    name: 'queue_tool',
    description: 'Create or interact with a Queue ticket/waitlist Pocket App.',
    parameters: { type: 'object', properties: { code: { type: 'string' }, action: { type: 'object' }, title: { type: 'string' }, config: { type: 'object' } } },
    execute: async ({ code, action, title, config } = {}) => {
      if (!code || !pocket.getApp(code)) return pocketKits.create('queue', { code, title, config });
      return pocketKits.act(code, action || { type: 'call_next' });
    },
  });
  addTool(registry, {
    name: 'santa_tool',
    description: 'Create or interact with a Secret Santa Pocket App.',
    parameters: { type: 'object', properties: { code: { type: 'string' }, action: { type: 'object' }, title: { type: 'string' }, config: { type: 'object' } } },
    execute: async ({ code, action, title, config } = {}) => {
      if (!code || !pocket.getApp(code)) return pocketKits.create('santa', { code, title, config });
      return pocketKits.act(code, action || { type: 'draw' });
    },
  });
  addTool(registry, {
    name: 'wall_tool',
    description: 'Create or interact with a Wall Pocket App (or export wall.zip).',
    parameters: { type: 'object', properties: { code: { type: 'string' }, action: { type: 'object' }, title: { type: 'string' }, exportZip: { type: 'boolean' }, config: { type: 'object' } } },
    execute: async ({ code, action, title, exportZip, config } = {}) => {
      if (!code || !pocket.getApp(code)) return pocketKits.create('wall', { code, title, config });
      if (exportZip) return { code, zipBase64: pocket.exportWallZip(code).toString('base64') };
      return pocketKits.act(code, action);
    },
  });
  addTool(registry, {
    name: 'quizmaster_tool',
    description: 'Create or interact with a Quizmaster Pocket App.',
    parameters: { type: 'object', properties: { code: { type: 'string' }, action: { type: 'object' }, title: { type: 'string' }, config: { type: 'object' } } },
    execute: async ({ code, action, title, config } = {}) => {
      if (!code || !pocket.getApp(code)) return pocketKits.create('quizmaster', { code, title, config });
      return pocketKits.act(code, action || { type: 'start' });
    },
  });

  // ---------- LIFE_* ----------
  addTool(registry, {
    name: 'life_moments_list',
    description: 'List upcoming or stored life moments.',
    parameters: { type: 'object', properties: { kind: { type: 'string' }, status: { type: 'string' }, fromTs: { type: 'string' }, toTs: { type: 'string' }, limit: { type: 'number' } } },
    execute: async (args = {}) => life.listMoments(args),
  });
  addTool(registry, {
    name: 'life_ingest',
    description: 'Ingest .ics calendar, .vcf vCard, or email/document text into life_moments with undoable receipt.',
    parameters: { type: 'object', properties: { format: { type: 'string' }, content: { type: 'string' }, source: { type: 'string' } }, required: ['content'] },
    execute: async (args) => life.ingest(args),
  });
  addTool(registry, {
    name: 'life_undo',
    description: 'Undo a previously recorded life_receipt.',
    parameters: { type: 'object', properties: { receiptId: { type: 'string' } }, required: ['receiptId'] },
    execute: async ({ receiptId }) => life.undo(receiptId),
  });
  addTool(registry, {
    name: 'life_export_ics',
    description: 'Export active life moments as an RFC 5545 .ics calendar.',
    parameters: { type: 'object', properties: { status: { type: 'string' } } },
    execute: async (args = {}) => life.exportIcs(args),
  });

  // ---------- ZOMBIE_* ----------
  addTool(registry, {
    name: 'zombie_scan',
    description: 'Scan emails, channels, and external threads for stale unanswered commitments and draft replies.',
    parameters: { type: 'object', properties: { staleHours: { type: 'number' }, threads: { type: 'array' }, includeEmails: { type: 'boolean' }, includeChannels: { type: 'boolean' } } },
    execute: async (args = {}) => zombie.scan(args),
  });
  addTool(registry, {
    name: 'zombie_decide',
    description: 'Decide on a zombie case (done, snooze, dismiss, reopen).',
    parameters: { type: 'object', properties: { caseId: { type: 'string' }, action: { type: 'string' }, until: { type: 'string' }, draftReply: { type: 'string' } }, required: ['caseId', 'action'] },
    execute: async ({ caseId, action, until, draftReply }) => zombie.decide(caseId, action, { until, draftReply }),
  });

  return {
    channels,
    email,
    crm,
    stripeSync,
    pocket,
    pocketKits,
    madeKits,
    pocketTunnel,
    life,
    zombie,
    sites,
    widgets,
    nearIntents,
  };
}

export {
  WhatsAppAdapter,
  TelegramAdapter,
  DiscordAdapter,
  SlackAdapter,
  SmsAdapter,
  EmailAdapter,
  PushAdapter,
};
