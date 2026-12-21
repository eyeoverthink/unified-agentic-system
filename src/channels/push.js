// VAPID Web Push payload formatter, JWT signer & loopback delivery adapter.
import crypto from 'node:crypto';
import { newId, nowIso } from '../core/util.js';

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

export function generateVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pubJwk = publicKey.export({ format: 'jwk' });
  const privJwk = privateKey.export({ format: 'jwk' });
  // Uncompressed ANSI X9.62 point (0x04 || x || y)
  const rawPub = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(pubJwk.x, 'base64url'),
    Buffer.from(pubJwk.y, 'base64url'),
  ]);
  return {
    publicKey: b64url(rawPub),
    privateKeyJwk: privJwk,
    publicKeyJwk: pubJwk,
  };
}

export class PushAdapter {
  constructor(config = {}) {
    this.id = config.id || 'push';
    this.mode = config.mode || 'loopback'; // 'loopback' | 'http'
    this.subject = config.subject || 'mailto:uas@localhost';
    this.keys = config.keys || generateVapidKeys();
    this.subscriptions = new Map();
    this.deliveries = [];
  }

  registerSubscription(id, subscription) {
    if (!subscription?.endpoint) throw new Error('Push subscription endpoint is required');
    const subId = id || newId('sub');
    const entry = {
      id: subId,
      endpoint: subscription.endpoint,
      keys: subscription.keys || {},
      created: nowIso(),
    };
    this.subscriptions.set(subId, entry);
    return entry;
  }

  removeSubscription(id) {
    return this.subscriptions.delete(id);
  }

  formatVapidJwt({ endpoint, expirationSec = 12 * 3600 } = {}) {
    const u = new URL(endpoint);
    const audience = `${u.protocol}//${u.host}`;
    const exp = Math.floor(Date.now() / 1000) + expirationSec;
    const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
    const claims = b64url(JSON.stringify({ aud: audience, exp, sub: this.subject }));
    const signingInput = `${header}.${claims}`;
    const priv = crypto.createPrivateKey({ key: this.keys.privateKeyJwk, format: 'jwk' });
    const sig = crypto.sign('sha256', Buffer.from(signingInput), { key: priv, dsaEncoding: 'ieee-p1363' });
    return `${signingInput}.${b64url(sig)}`;
  }

  formatPushRequest({ subscription, payload, ttl = 86400, urgency = 'normal', topic = null }) {
    if (!subscription?.endpoint) throw new Error('Push subscription endpoint is required');
    const jwt = this.formatVapidJwt({ endpoint: subscription.endpoint });
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
    const headers = {
      Authorization: `vapid t=${jwt}, k=${this.keys.publicKey}`,
      TTL: String(ttl),
      Urgency: urgency,
      'Content-Type': 'application/json',
      'Content-Encoding': 'identity',
    };
    if (topic) headers.Topic = String(topic);
    return {
      endpoint: subscription.endpoint,
      method: 'POST',
      headers,
      body,
      vapidPublicKey: this.keys.publicKey,
    };
  }

  async sendPush(subscriptionOrId, payload = {}, opts = {}) {
    const sub = typeof subscriptionOrId === 'string'
      ? this.subscriptions.get(subscriptionOrId)
      : subscriptionOrId;
    if (!sub) throw new Error('Push subscription not found');

    const normalizedPayload = typeof payload === 'string'
      ? { title: 'Notification', body: payload }
      : { title: payload.title || 'UAS', body: payload.body || '', data: payload.data || {}, tag: payload.tag || null };

    const req = this.formatPushRequest({
      subscription: sub,
      payload: normalizedPayload,
      ttl: opts.ttl ?? 86400,
      urgency: opts.urgency || 'normal',
      topic: opts.topic || null,
    });

    const record = {
      id: newId('push'),
      endpoint: req.endpoint,
      headers: req.headers,
      payload: normalizedPayload,
      ts: nowIso(),
      transport: this.mode,
    };

    if (this.mode === 'loopback') {
      record.status = 201;
      this.deliveries.push(record);
      return { ok: true, status: 201, delivery: record };
    }

    const res = await fetch(req.endpoint, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
    });
    record.status = res.status;
    this.deliveries.push(record);
    if (!res.ok) throw new Error(`WebPush HTTP ${res.status}`);
    return { ok: true, status: res.status, delivery: record };
  }
}
