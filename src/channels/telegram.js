// Telegram channel adapter supporting both owner and customer bots + deterministic loopback transport.
import { newId, nowIso } from '../core/util.js';

export class TelegramAdapter {
  constructor(config = {}) {
    this.id = config.id || 'telegram';
    this.mode = config.mode || 'loopback'; // 'loopback' | 'http'
    this.apiBase = (config.apiBase || 'https://api.telegram.org').replace(/\/$/, '');
    this.bots = {
      owner: {
        role: 'owner',
        token: config.ownerToken || config.botToken || 'loopback-owner-token',
        username: config.ownerUsername || 'uas_owner_bot',
        ownerChatId: config.ownerChatId || null,
      },
      customer: {
        role: 'customer',
        token: config.customerToken || 'loopback-customer-token',
        username: config.customerUsername || 'uas_support_bot',
      },
    };
    this.outbox = [];
    this.inbox = [];
    this.webhooks = {};
    this.listeners = new Set();
  }

  #bot(botRole = 'owner') {
    const bot = this.bots[botRole];
    if (!bot) throw new Error(`Unknown Telegram bot role: ${botRole}`);
    return bot;
  }

  onMessage(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async getMe(botRole = 'owner') {
    const bot = this.#bot(botRole);
    if (this.mode === 'loopback') {
      return { ok: true, result: { id: botRole === 'owner' ? 1001 : 1002, is_bot: true, username: bot.username, role: botRole } };
    }
    const res = await fetch(`${this.apiBase}/bot${bot.token}/getMe`);
    if (!res.ok) throw new Error(`Telegram getMe HTTP ${res.status}`);
    return res.json();
  }

  async setWebhook(url, botRole = 'owner') {
    const bot = this.#bot(botRole);
    this.webhooks[botRole] = url;
    if (this.mode === 'loopback') {
      return { ok: true, result: true, url, botRole };
    }
    const res = await fetch(`${this.apiBase}/bot${bot.token}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) throw new Error(`Telegram setWebhook HTTP ${res.status}`);
    return res.json();
  }

  async sendMessage(chatId, text, opts = {}) {
    const botRole = opts.botRole || 'owner';
    const bot = this.#bot(botRole);
    const targetChatId = chatId ?? bot.ownerChatId;
    if (targetChatId === null || targetChatId === undefined || targetChatId === '') {
      throw new Error('Telegram chatId is required');
    }
    const msg = {
      id: newId('tg'),
      message_id: this.outbox.length + 1,
      channel: 'telegram',
      botRole,
      chatId: String(targetChatId),
      text: String(text ?? ''),
      replyToMessageId: opts.replyToMessageId || null,
      parseMode: opts.parseMode || null,
      ts: nowIso(),
      transport: this.mode,
    };

    if (this.mode === 'loopback') {
      this.outbox.push(msg);
      return { ok: true, result: msg };
    }

    const res = await fetch(`${this.apiBase}/bot${bot.token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: msg.chatId,
        text: msg.text,
        ...(msg.replyToMessageId ? { reply_to_message_id: msg.replyToMessageId } : {}),
        ...(msg.parseMode ? { parse_mode: msg.parseMode } : {}),
      }),
    });
    if (!res.ok) throw new Error(`Telegram sendMessage HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    msg.message_id = data.result?.message_id ?? msg.message_id;
    this.outbox.push(msg);
    return data;
  }

  async editMessageText(chatId, messageId, text, opts = {}) {
    const botRole = opts.botRole || 'owner';
    const bot = this.#bot(botRole);
    if (this.mode === 'loopback') {
      const existing = this.outbox.find((m) => String(m.chatId) === String(chatId) && (String(m.message_id) === String(messageId) || m.id === messageId));
      if (existing) {
        existing.text = String(text ?? '');
        existing.editedAt = nowIso();
      }
      return { ok: true, result: existing || { chatId: String(chatId), message_id: messageId, text: String(text ?? '') } };
    }
    const res = await fetch(`${this.apiBase}/bot${bot.token}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: String(chatId), message_id: messageId, text: String(text ?? '') }),
    });
    if (!res.ok) throw new Error(`Telegram editMessageText HTTP ${res.status}`);
    return res.json();
  }

  handleUpdate(update = {}, botRole = 'customer') {
    const m = update.message || update.edited_message || update.callback_query?.message;
    const text = update.callback_query?.data ?? m?.text ?? update.text ?? '';
    const from = update.callback_query?.from || m?.from || update.from || {};
    const chatId = m?.chat?.id ?? update.chatId ?? from.id ?? 'unknown';
    const evt = {
      id: newId('tg_in'),
      updateId: update.update_id || Date.now(),
      channel: 'telegram',
      botRole,
      chatId: String(chatId),
      sender: from.username || String(from.id || 'user'),
      body: String(text),
      isCallback: Boolean(update.callback_query),
      ts: nowIso(),
      raw: update,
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
