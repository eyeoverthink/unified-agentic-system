// Slack channel adapter (Events API + HMAC signature verification + OAuth v2 + loopback transport).
import crypto from 'node:crypto';
import { newId, nowIso, timingSafeEqualStr } from '../core/util.js';

export class SlackAdapter {
  constructor(config = {}) {
    this.id = config.id || 'slack';
    this.mode = config.mode || 'loopback'; // 'loopback' | 'http'
    this.botToken = config.botToken || '';
    this.signingSecret = config.signingSecret || 'loopback-slack-signing-secret';
    this.clientId = config.clientId || 'loopback-slack-client';
    this.clientSecret = config.clientSecret || '';
    this.apiBase = (config.apiBase || 'https://slack.com/api').replace(/\/$/, '');
    this.oauthGrants = new Map();
    this.outbox = [];
    this.inbox = [];
    this.listeners = new Set();
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  signRequest(timestamp, rawBody) {
    const base = `v0:${timestamp}:${rawBody}`;
    return 'v0=' + crypto.createHmac('sha256', this.signingSecret).update(base).digest('hex');
  }

  verifySignature(timestamp, rawBody, signature, maxAgeSec = 300) {
    if (!timestamp || !signature) return false;
    const age = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
    if (!Number.isFinite(age) || age > maxAgeSec) return false;
    const expected = this.signRequest(timestamp, rawBody);
    return timingSafeEqualStr(expected, signature);
  }

  oauthUrl({ state = newId('sl_st'), redirectUri = 'http://127.0.0.1:8790/api/channels/slack/oauth', scopes = ['chat:write', 'channels:history', 'app_mentions:read'] } = {}) {
    const u = new URL('https://slack.com/oauth/v2/authorize');
    u.searchParams.set('client_id', this.clientId);
    u.searchParams.set('scope', scopes.join(','));
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('state', state);
    return u.toString();
  }

  async exchangeOAuthCode(code, redirectUri = '') {
    if (!code) throw new Error('Slack OAuth code is required');
    if (this.mode === 'loopback') {
      const grant = {
        ok: true,
        team: { id: 'T_LOOPBACK', name: 'Loopback Workspace' },
        access_token: `xoxb-loopback-${newId('sl')}`,
        scope: 'chat:write,channels:history,app_mentions:read',
        bot_user_id: 'U_UAS_BOT',
      };
      this.botToken = grant.access_token;
      this.oauthGrants.set(grant.team.id, grant);
      return grant;
    }
    const body = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code,
      ...(redirectUri ? { redirect_uri: redirectUri } : {}),
    });
    const res = await fetch(`${this.apiBase}/oauth.v2.access`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(`Slack OAuth error: ${data.error || res.status}`);
    this.botToken = data.access_token;
    if (data.team?.id) this.oauthGrants.set(data.team.id, data);
    return data;
  }

  async postMessage(channel, text, opts = {}) {
    if (!channel) throw new Error('Slack channel is required');
    const slackTs = `${Math.floor(Date.now() / 1000)}.${String(this.outbox.length + 1).padStart(6, '0')}`;
    const msg = {
      id: newId('sl'),
      channel: 'slack',
      slackChannel: String(channel),
      slackTs,
      threadTs: opts.threadTs || null,
      text: String(text ?? ''),
      blocks: opts.blocks || null,
      ts: nowIso(),
      transport: this.mode,
    };

    if (this.mode === 'loopback') {
      this.outbox.push(msg);
      return { ok: true, ts: slackTs, channel: msg.slackChannel, message: msg };
    }

    const res = await fetch(`${this.apiBase}/chat.postMessage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Authorization: `Bearer ${this.botToken}`,
      },
      body: JSON.stringify({
        channel: msg.slackChannel,
        text: msg.text,
        ...(msg.threadTs ? { thread_ts: msg.threadTs } : {}),
        ...(msg.blocks ? { blocks: msg.blocks } : {}),
      }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(`Slack chat.postMessage error: ${data.error || res.status}`);
    msg.slackTs = data.ts || msg.slackTs;
    this.outbox.push(msg);
    return data;
  }

  async updateMessage(channel, slackTs, text) {
    if (this.mode === 'loopback') {
      const msg = this.outbox.find((m) => m.slackChannel === String(channel) && (m.slackTs === slackTs || m.id === slackTs));
      if (msg) {
        msg.text = String(text ?? '');
        msg.editedAt = nowIso();
      }
      return { ok: true, ts: slackTs, channel: String(channel), text: String(text ?? '') };
    }
    const res = await fetch(`${this.apiBase}/chat.update`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Authorization: `Bearer ${this.botToken}`,
      },
      body: JSON.stringify({ channel: String(channel), ts: slackTs, text: String(text ?? '') }),
    });
    return res.json();
  }

  handleEvent(payload = {}) {
    if (payload.type === 'url_verification') {
      return { challenge: payload.challenge };
    }
    const ev = payload.event || payload;
    const msg = {
      id: ev.client_msg_id || newId('sl_in'),
      channel: 'slack',
      eventType: ev.type || 'message',
      slackChannel: String(ev.channel || 'C_GENERAL'),
      sender: ev.user || ev.sender || 'slack_user',
      body: ev.text ?? ev.body ?? '',
      threadTs: ev.thread_ts || ev.ts || null,
      ts: nowIso(),
      raw: payload,
    };
    this.inbox.push(msg);
    for (const fn of this.listeners) fn(msg);
    return msg;
  }

  history(limit = 50) {
    return [...this.inbox, ...this.outbox]
      .sort((a, b) => a.ts.localeCompare(b.ts))
      .slice(-Math.max(1, limit | 0));
  }
}
