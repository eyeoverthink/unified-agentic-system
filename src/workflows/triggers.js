// Workflow Trigger Sources: supports all 8 trigger sources
// (manual, schedule, webhook, github, discord, telegram, slack, email).
import crypto from 'node:crypto';
import { newId, nowIso, timingSafeEqualStr } from '../core/util.js';

export const TRIGGER_SOURCES = Object.freeze([
  'manual',
  'schedule',
  'webhook',
  'github',
  'discord',
  'telegram',
  'slack',
  'email',
]);

export function verifyGithubSignature(payloadRaw, signatureHeader, secret) {
  if (!secret) return true;
  if (!signatureHeader || !String(signatureHeader).startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(String(payloadRaw ?? '')).digest('hex');
  return timingSafeEqualStr(expected, String(signatureHeader));
}

export function verifySlackSignature(payloadRaw, timestamp, signatureHeader, signingSecret) {
  if (!signingSecret) return true;
  if (!timestamp || !signatureHeader) return false;
  const base = `v0:${timestamp}:${String(payloadRaw ?? '')}`;
  const expected = 'v0=' + crypto.createHmac('sha256', signingSecret).update(base).digest('hex');
  return timingSafeEqualStr(expected, String(signatureHeader));
}

export function normalizeTriggerEvent(source, payload = {}, headers = {}) {
  const src = String(source || 'manual').toLowerCase();
  if (!TRIGGER_SOURCES.includes(src)) {
    throw new Error(`Unknown trigger source "${source}". Expected one of: ${TRIGGER_SOURCES.join(', ')}`);
  }
  const base = {
    source: src,
    receivedAt: nowIso(),
    raw: payload,
    headers,
  };
  switch (src) {
    case 'manual':
      return { ...base, event: 'manual.run', data: payload };
    case 'schedule':
      return { ...base, event: 'schedule.tick', cron: payload?.cron || null, tz: payload?.tz || 'UTC', data: payload };
    case 'webhook':
      return { ...base, event: payload?.event || 'webhook.call', method: headers['x-http-method'] || 'POST', data: payload };
    case 'github':
      return {
        ...base,
        event: headers['x-github-event'] || payload?.action || 'github.event',
        repo: payload?.repository?.full_name || payload?.repo || null,
        sender: payload?.sender?.login || null,
        data: payload,
      };
    case 'discord':
      return {
        ...base,
        event: payload?.t || 'discord.message',
        guildId: payload?.guild_id || payload?.d?.guild_id || null,
        channelId: payload?.channel_id || payload?.d?.channel_id || null,
        author: payload?.author?.username || payload?.d?.author?.username || null,
        text: payload?.content || payload?.d?.content || '',
        data: payload,
      };
    case 'telegram': {
      const msg = payload?.message || payload?.edited_message || payload;
      return {
        ...base,
        event: 'telegram.update',
        chatId: msg?.chat?.id || null,
        from: msg?.from?.username || msg?.from?.first_name || null,
        text: msg?.text || '',
        data: payload,
      };
    }
    case 'slack':
      return {
        ...base,
        event: payload?.event?.type || payload?.type || 'slack.event',
        teamId: payload?.team_id || null,
        channel: payload?.event?.channel || payload?.channel_id || null,
        user: payload?.event?.user || payload?.user_id || null,
        text: payload?.event?.text || payload?.text || '',
        data: payload,
      };
    case 'email':
      return {
        ...base,
        event: 'email.received',
        from: payload?.from || null,
        to: payload?.to || null,
        subject: payload?.subject || '',
        text: payload?.text || payload?.body || '',
        data: payload,
      };
    default:
      return { ...base, data: payload };
  }
}

export class TriggerManager {
  constructor({ workflows = null, bus = null, ledger = null } = {}) {
    this.workflows = workflows;
    this.bus = bus;
    this.ledger = ledger;
    this.bindings = new Map(); // id -> { id, workflowId, source, filter, secret, enabled, created }
  }

  register({ workflowId, source = 'manual', filter = {}, secret = null, enabled = true } = {}) {
    if (!workflowId) throw new Error('workflowId is required');
    const src = String(source).toLowerCase();
    if (!TRIGGER_SOURCES.includes(src)) throw new Error(`Unsupported trigger source: ${source}`);
    const id = newId('trg');
    const binding = { id, workflowId, source: src, filter: filter || {}, secret, enabled: Boolean(enabled), created: nowIso() };
    this.bindings.set(id, binding);
    return binding;
  }

  unregister(id) {
    return this.bindings.delete(id);
  }

  list({ workflowId = null, source = null } = {}) {
    return [...this.bindings.values()].filter(
      (b) => (!workflowId || b.workflowId === workflowId) && (!source || b.source === source),
    );
  }

  async dispatch(source, payload = {}, { headers = {}, workflowId = null, rawBody = null } = {}) {
    const normalized = normalizeTriggerEvent(source, payload, headers);
    const targets = this.list({ source: normalized.source, workflowId }).filter((b) => b.enabled);
    const results = [];

    for (const b of targets) {
      if (b.secret) {
        const raw = rawBody ?? JSON.stringify(payload);
        if (normalized.source === 'github' && !verifyGithubSignature(raw, headers['x-hub-signature-256'], b.secret)) {
          results.push({ bindingId: b.id, workflowId: b.workflowId, ok: false, status: 401, error: 'invalid github signature' });
          continue;
        }
        if (normalized.source === 'slack' && !verifySlackSignature(raw, headers['x-slack-request-timestamp'], headers['x-slack-signature'], b.secret)) {
          results.push({ bindingId: b.id, workflowId: b.workflowId, ok: false, status: 401, error: 'invalid slack signature' });
          continue;
        }
        if (normalized.source === 'webhook' && headers['x-agency-key'] && !timingSafeEqualStr(headers['x-agency-key'], b.secret)) {
          results.push({ bindingId: b.id, workflowId: b.workflowId, ok: false, status: 401, error: 'invalid webhook secret' });
          continue;
        }
      }

      if (b.filter?.event && normalized.event !== b.filter.event) continue;

      if (this.workflows?.run) {
        const runRes = await this.workflows.run(b.workflowId, { trigger: normalized, ...((payload && typeof payload === 'object') ? payload : { value: payload }) });
        results.push({ bindingId: b.id, workflowId: b.workflowId, ok: runRes.status === 'completed', run: runRes });
      } else {
        results.push({ bindingId: b.id, workflowId: b.workflowId, ok: true, event: normalized });
      }
    }

    this.bus?.publish('workflow.trigger', { source: normalized.source, event: normalized.event, dispatched: results.length });
    this.ledger?.append('workflow.trigger', { source: normalized.source, event: normalized.event, count: results.length }, 'trigger');
    return { normalized, results };
  }
}
