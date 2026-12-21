// Team Networking, SyncHub Delta Sync, WebRTC Signaling Relay, Encrypted InstanceTransfer,
// and E2EE WatchRelay (OpenBot team-v1 / SyncHub / WatchRelayService parity).
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { newId, nowIso, sha256 } from '../core/util.js';

/**
 * Delta-replicated collection hub (`openbot-team-v1`).
 */
export class SyncHub extends EventEmitter {
  constructor() {
    super();
    this.seq = 0;
    this.collections = new Map(); // collection -> Map<id, { id, seq, data, deleted, updatedAt }>
    this.changelog = [];
  }

  applyDelta(collection, deltas = []) {
    let col = this.collections.get(collection);
    if (!col) {
      col = new Map();
      this.collections.set(collection, col);
    }
    const applied = [];
    for (const d of deltas) {
      const id = String(d.id || newId('doc'));
      const seq = ++this.seq;
      const entry = {
        id,
        seq,
        collection,
        op: d.op || (d.deleted ? 'delete' : 'upsert'),
        data: d.deleted ? null : (d.data ?? d),
        deleted: Boolean(d.deleted),
        updatedAt: nowIso(),
      };
      col.set(id, entry);
      this.changelog.push(entry);
      if (this.changelog.length > 5000) this.changelog.shift();
      applied.push(entry);
    }
    this.emit('delta', { collection, seq: this.seq, deltas: applied });
    return { seq: this.seq, appliedCount: applied.length, deltas: applied };
  }

  snapshot(collection) {
    const col = this.collections.get(collection);
    if (!col) return { collection, seq: this.seq, items: [] };
    return {
      collection,
      seq: this.seq,
      items: [...col.values()].filter((e) => !e.deleted),
    };
  }

  diffSince(sinceSeq = 0, collection = null) {
    return this.changelog.filter((e) => e.seq > sinceSeq && (!collection || e.collection === collection));
  }
}

/**
 * WebRTC Host Gateway Signaling Relay (`team-v1`).
 */
export class WebRtcSignalingRelay extends EventEmitter {
  constructor() {
    super();
    this.rooms = new Map(); // roomId -> Map<peerId, peerMeta>
  }

  join(roomId, peerId, meta = {}) {
    let room = this.rooms.get(roomId);
    if (!room) {
      room = new Map();
      this.rooms.set(roomId, room);
    }
    const rec = { peerId, meta, joinedAt: nowIso(), inbox: [] };
    room.set(peerId, rec);
    return { roomId, peerId, peers: [...room.keys()] };
  }

  signal(roomId, { from, to, type, payload }) {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`Unknown signaling room: ${roomId}`);
    const target = room.get(to);
    if (!target) throw new Error(`Target peer not in room: ${to}`);
    const msg = { id: newId('sig'), roomId, from, to, type, payload, ts: nowIso() };
    target.inbox.push(msg);
    this.emit('signal', msg);
    return msg;
  }

  drain(roomId, peerId) {
    const peer = this.rooms.get(roomId)?.get(peerId);
    if (!peer) return [];
    const items = [...peer.inbox];
    peer.inbox.length = 0;
    return items;
  }
}

/**
 * Encrypted + Signed Portable InstanceTransfer Bundle.
 */
export class InstanceTransfer {
  static exportBundle(payloadObj, passphrase, keyring = null) {
    const plaintext = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    const salt = crypto.randomBytes(16);
    const key = crypto.scryptSync(String(passphrase), salt, 32, { N: 16384, r: 8, p: 1 });
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const sha = sha256(ciphertext);
    const signer = keyring?.get?.('agency');
    return {
      format: 'uas-instance-transfer/1',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      ciphertextSha256: sha,
      signer: signer?.publicHex || null,
      sig: signer ? signer.sign(sha) : null,
      createdAt: nowIso(),
    };
  }

  static importBundle(bundle, passphrase) {
    if (!bundle || bundle.format !== 'uas-instance-transfer/1') {
      throw new Error('Invalid InstanceTransfer bundle format');
    }
    const ct = Buffer.from(bundle.ciphertext, 'base64');
    if (sha256(ct) !== bundle.ciphertextSha256) {
      throw new Error('InstanceTransfer ciphertext hash mismatch');
    }
    const salt = Buffer.from(bundle.salt, 'base64');
    const key = crypto.scryptSync(String(passphrase), salt, 32, { N: 16384, r: 8, p: 1 });
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(bundle.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(bundle.tag, 'base64'));
    const dec = Buffer.concat([decipher.update(ct), decipher.final()]);
    return JSON.parse(dec.toString('utf8'));
  }
}

/**
 * E2EE Mobile / Watch Notification Relay (`WatchRelayService`).
 */
export class WatchRelay {
  constructor() {
    this.devices = new Map(); // deviceId -> { id, label, keyHex, pairedAt }
  }

  pairDevice(label = 'watch') {
    const id = newId('watch');
    const key = crypto.randomBytes(32);
    const rec = { id, label, keyHex: key.toString('hex'), pairedAt: nowIso() };
    this.devices.set(id, rec);
    return rec;
  }

  sealNotification(deviceId, payload) {
    const dev = this.devices.get(deviceId);
    if (!dev) throw new Error(`Unknown watch device: ${deviceId}`);
    const key = Buffer.from(dev.keyHex, 'hex');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      deviceId,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: enc.toString('base64'),
      ts: nowIso(),
    };
  }

  openNotification(envelope, keyHex = null) {
    const keySource = keyHex || this.devices.get(envelope?.deviceId)?.keyHex;
    if (!keySource) throw new Error('Missing device decryption key');
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keySource, 'hex'), Buffer.from(envelope.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const dec = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
    return JSON.parse(dec.toString('utf8'));
  }
}

export class TeamSyncService {
  constructor({ keyring = null, ledger = null } = {}) {
    this.keyring = keyring;
    this.ledger = ledger;
    this.syncHub = new SyncHub();
    this.webrtc = new WebRtcSignalingRelay();
    this.watchRelay = new WatchRelay();
  }

  exportInstance(payload, passphrase) {
    return InstanceTransfer.exportBundle(payload, passphrase, this.keyring);
  }

  importInstance(bundle, passphrase) {
    return InstanceTransfer.importBundle(bundle, passphrase);
  }
}
