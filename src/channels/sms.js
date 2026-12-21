// Twilio SMS channel adapter + deterministic loopback transport.
import { newId, nowIso } from '../core/util.js';

export class SmsAdapter {
  constructor(config = {}) {
    this.id = config.id || 'sms';
    this.mode = config.mode || 'loopback'; // 'loopback' | 'http'
    this.accountSid = config.accountSid || 'AC_LOOPBACK';
    this.authToken = config.authToken || '';
    this.fromNumber = config.fromNumber || '+15550000000';
    this.apiBase = (config.apiBase || 'https://api.twilio.com/2010-04-01').replace(/\/$/, '');
    this.outbox = [];
    this.inbox = [];
    this.listeners = new Set();
  }

  static normalizePhone(num) {
    const s = String(num || '').trim();
    if (!s) throw new Error('Phone number is required');
    const cleaned = s.replace(/[^\d+]/g, '');
    const digits = cleaned.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) throw new Error(`Invalid phone number: ${s}`);
    return cleaned.startsWith('+') ? cleaned : `+${digits}`;
  }

  onMessage(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async sendSms({ to, body, from = this.fromNumber, mediaUrl = null }) {
    const toNorm = SmsAdapter.normalizePhone(to);
    const fromNorm = SmsAdapter.normalizePhone(from);
    const msg = {
      id: newId('sms'),
      sid: `SM${newId('').slice(0, 20)}`,
      channel: 'sms',
      from: fromNorm,
      to: toNorm,
      body: String(body ?? ''),
      mediaUrl,
      status: 'queued',
      ts: nowIso(),
      transport: this.mode,
    };

    if (this.mode === 'loopback') {
      msg.status = 'delivered';
      this.outbox.push(msg);
      return { ok: true, sid: msg.sid, message: msg };
    }

    const auth = Buffer.from(`${this.accountSid}:${this.authToken}`).toString('base64');
    const params = new URLSearchParams({ To: toNorm, From: fromNorm, Body: msg.body });
    if (mediaUrl) params.set('MediaUrl', mediaUrl);
    const res = await fetch(`${this.apiBase}/Accounts/${encodeURIComponent(this.accountSid)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    });
    if (!res.ok) throw new Error(`Twilio SMS HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    msg.sid = data.sid || msg.sid;
    msg.status = data.status || 'sent';
    this.outbox.push(msg);
    return { ok: true, sid: msg.sid, message: msg };
  }

  receiveWebhook(params = {}) {
    const msg = {
      id: params.MessageSid || newId('sms_in'),
      sid: params.MessageSid || `SM${newId('').slice(0, 20)}`,
      channel: 'sms',
      from: params.From || params.from || '+15550000001',
      to: params.To || params.to || this.fromNumber,
      body: String(params.Body ?? params.body ?? ''),
      ts: nowIso(),
      raw: params,
    };
    this.inbox.push(msg);
    for (const fn of this.listeners) fn(msg);
    return {
      message: msg,
      twiml: '<?xml version="1.0" encoding="UTF-8"?><Response></Response>',
    };
  }

  history(limit = 50) {
    return [...this.inbox, ...this.outbox]
      .sort((a, b) => a.ts.localeCompare(b.ts))
      .slice(-Math.max(1, limit | 0));
  }
}
