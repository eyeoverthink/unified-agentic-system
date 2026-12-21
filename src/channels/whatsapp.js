// WhatsApp channel adapter (Baileys/Cloud API style envelope + deterministic loopback transport).
import { newId, nowIso } from '../core/util.js';

export class WhatsAppAdapter {
  constructor(config = {}) {
    this.id = config.id || 'whatsapp';
    this.mode = config.mode || 'loopback'; // 'loopback' | 'webhook' | 'cloud'
    this.phoneNumberId = config.phoneNumberId || 'loopback-wa-001';
    this.accessToken = config.accessToken || '';
    this.apiBase = (config.apiBase || 'https://graph.facebook.com/v20.0').replace(/\/$/, '');
    this.connected = this.mode === 'loopback' ? true : Boolean(this.accessToken);
    this.pairingQr = null;
    this.outbox = [];
    this.inbox = [];
    this.listeners = new Set();
  }

  static normalizeJid(recipient) {
    const raw = String(recipient || '').trim();
    if (!raw) throw new Error('WhatsApp recipient is required');
    if (raw.includes('@')) return raw;
    const digits = raw.replace(/[^\d]/g, '');
    if (!digits) throw new Error(`Invalid WhatsApp recipient: ${raw}`);
    return `${digits}@s.whatsapp.net`;
  }

  startPairing() {
    this.pairingQr = `wa-pair://${this.phoneNumberId}/${newId('qr')}`;
    this.connected = false;
    return { qr: this.pairingQr, status: 'pairing' };
  }

  completePairing() {
    this.connected = true;
    this.pairingQr = null;
    return { connected: true, phoneNumberId: this.phoneNumberId };
  }

  onMessage(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async send(to, body, opts = {}) {
    const jid = WhatsAppAdapter.normalizeJid(to);
    const msg = {
      id: newId('wa'),
      channel: 'whatsapp',
      jid,
      to: jid.split('@')[0],
      body: String(body ?? ''),
      ephemeralExpiration: opts.ephemeralExpiration || 0,
      replyTo: opts.replyTo || null,
      ts: nowIso(),
      transport: this.mode,
    };

    if (this.mode === 'loopback') {
      this.outbox.push(msg);
      return { ok: true, id: msg.id, message: msg };
    }

    const res = await fetch(`${this.apiBase}/${this.phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.accessToken}`,
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: msg.to,
        type: 'text',
        text: { body: msg.body },
      }),
    });
    if (!res.ok) throw new Error(`WhatsApp HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    msg.externalId = data.messages?.[0]?.id || msg.id;
    this.outbox.push(msg);
    return { ok: true, id: msg.externalId, message: msg };
  }

  receiveWebhook(payload = {}) {
    const messages = [];
    // Supports Cloud API webhook structure or simplified direct event
    const entries = payload.entry?.[0]?.changes?.[0]?.value?.messages
      || (payload.from || payload.body ? [payload] : []);
    for (const item of entries) {
      const msg = {
        id: item.id || newId('wa_in'),
        channel: 'whatsapp',
        from: item.from || item.sender || 'unknown',
        jid: WhatsAppAdapter.normalizeJid(item.from || item.sender || '0000000000'),
        body: item.text?.body ?? item.body ?? '',
        ts: item.timestamp ? new Date(Number(item.timestamp) * 1000).toISOString() : nowIso(),
        raw: item,
      };
      this.inbox.push(msg);
      messages.push(msg);
      for (const fn of this.listeners) fn(msg);
    }
    return messages;
  }

  history(limit = 50) {
    return [...this.inbox, ...this.outbox]
      .sort((a, b) => a.ts.localeCompare(b.ts))
      .slice(-Math.max(1, limit | 0));
  }
}
