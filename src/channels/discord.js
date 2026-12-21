// Discord channel adapter (Gateway events + Forum threads + REST + loopback transport).
import { newId, nowIso } from '../core/util.js';

export class DiscordAdapter {
  constructor(config = {}) {
    this.id = config.id || 'discord';
    this.mode = config.mode || 'loopback'; // 'loopback' | 'http'
    this.botToken = config.botToken || '';
    this.guildId = config.guildId || 'loopback-guild';
    this.apiBase = (config.apiBase || 'https://discord.com/api/v10').replace(/\/$/, '');
    this.gatewayState = { connected: this.mode === 'loopback', seq: 0, sessionId: null };
    this.forums = new Map();
    this.outbox = [];
    this.inbox = [];
    this.listeners = new Set();
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  connectGateway(sessionId = newId('dc_sess')) {
    this.gatewayState = { connected: true, seq: this.gatewayState.seq, sessionId };
    return { ...this.gatewayState };
  }

  async sendMessage(channelId, content, opts = {}) {
    if (!channelId) throw new Error('Discord channelId is required');
    const msg = {
      id: newId('dc'),
      channel: 'discord',
      channelId: String(channelId),
      content: String(content ?? ''),
      embeds: opts.embeds || [],
      threadId: opts.threadId || null,
      ts: nowIso(),
      transport: this.mode,
    };

    if (this.mode === 'loopback') {
      this.outbox.push(msg);
      return { ok: true, id: msg.id, message: msg };
    }

    const res = await fetch(`${this.apiBase}/channels/${encodeURIComponent(channelId)}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bot ${this.botToken}`,
      },
      body: JSON.stringify({ content: msg.content, embeds: msg.embeds }),
    });
    if (!res.ok) throw new Error(`Discord sendMessage HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    msg.externalId = data.id || msg.id;
    this.outbox.push(msg);
    return { ok: true, id: msg.externalId, message: msg };
  }

  async editMessage(channelId, messageId, content) {
    if (this.mode === 'loopback') {
      const msg = this.outbox.find((m) => m.id === messageId || m.externalId === messageId);
      if (msg) {
        msg.content = String(content ?? '');
        msg.editedAt = nowIso();
      }
      return { ok: true, message: msg || { id: messageId, channelId, content } };
    }
    const res = await fetch(`${this.apiBase}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bot ${this.botToken}`,
      },
      body: JSON.stringify({ content: String(content ?? '') }),
    });
    if (!res.ok) throw new Error(`Discord editMessage HTTP ${res.status}`);
    return res.json();
  }

  async createForumThread(forumChannelId, { name, message, appliedTags = [] }) {
    if (!forumChannelId || !name) throw new Error('Discord forumChannelId and name are required');
    const thread = {
      id: newId('dc_thread'),
      forumChannelId: String(forumChannelId),
      name: String(name),
      appliedTags: [...appliedTags],
      starterMessage: String(message || ''),
      ts: nowIso(),
    };

    if (this.mode === 'loopback') {
      this.forums.set(thread.id, thread);
      this.outbox.push({ id: newId('dc'), channel: 'discord', channelId: thread.id, content: thread.starterMessage, threadName: thread.name, ts: thread.ts });
      return { ok: true, thread };
    }

    const res = await fetch(`${this.apiBase}/channels/${encodeURIComponent(forumChannelId)}/threads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bot ${this.botToken}`,
      },
      body: JSON.stringify({
        name: thread.name,
        applied_tags: appliedTags,
        message: { content: thread.starterMessage },
      }),
    });
    if (!res.ok) throw new Error(`Discord createForumThread HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    thread.id = data.id || thread.id;
    this.forums.set(thread.id, thread);
    return { ok: true, thread: data };
  }

  handleGatewayEvent(packet = {}) {
    const type = packet.t || packet.type || 'MESSAGE_CREATE';
    const d = packet.d || packet;
    if (packet.s) this.gatewayState.seq = packet.s;
    const evt = {
      id: d.id || newId('dc_in'),
      channel: 'discord',
      eventType: type,
      channelId: String(d.channel_id || d.channelId || 'general'),
      guildId: String(d.guild_id || this.guildId),
      sender: d.author?.username || d.sender || 'discord_user',
      body: d.content ?? d.body ?? '',
      ts: d.timestamp || nowIso(),
      raw: packet,
    };
    this.inbox.push(evt);
    for (const fn of this.listeners) fn(evt);
    return evt;
  }

  history(limit = 50) {
    return [...this.inbox, ...this.outbox]
      .sort((a, b) => a.ts.localeCompare(b.ts))
      .slice(-Math.max(1, limit | 0));
  }
}
