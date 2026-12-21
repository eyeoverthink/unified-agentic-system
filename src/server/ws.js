// Zero-dependency RFC 6455 WebSocket Server (pure Node node:crypto + raw socket Upgrade).
// Supports:
//   - SHA-1 Sec-WebSocket-Accept handshake (258EAFA5-E914-47DA-95CA-C5AB0DC85B11)
//   - Frame encode/decode for opcodes 0x1 (text), 0x2 (binary), 0x8 (close), 0x9 (ping), 0xA (pong)
//   - 7-bit, 16-bit, and 64-bit payload lengths + client mask XOR
//   - Upgrade auth via Bearer, Sec-WebSocket-Protocol: openbot-token.<token>, HttpOnly cookie, or Pocket PIN/guestToken
//   - Endpoints: /api/pocket/:code/ws, /api/sandbox/:team_id/stream, /api/team/ws
import crypto from 'node:crypto';
import { errorMessage } from '../core/util.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function computeAcceptKey(secWebSocketKey) {
  return crypto
    .createHash('sha1')
    .update(String(secWebSocketKey || '').trim() + WS_GUID, 'utf8')
    .digest('base64');
}

export function encodeFrame({ opcode = 0x1, payload = Buffer.alloc(0), fin = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

export function decodeFrames(buf) {
  const frames = [];
  let offset = 0;

  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const fin = Boolean(b0 & 0x80);
    const opcode = b0 & 0x0f;
    const masked = Boolean(b1 & 0x80);
    let len = b1 & 0x7f;
    let pos = offset + 2;

    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buf.length) break;
      const bigLen = buf.readBigUInt64BE(pos);
      if (bigLen > BigInt(16 * 1024 * 1024)) throw new Error('WebSocket frame exceeds 16 MiB limit');
      len = Number(bigLen);
      pos += 8;
    }

    let maskKey = null;
    if (masked) {
      if (pos + 4 > buf.length) break;
      maskKey = buf.subarray(pos, pos + 4);
      pos += 4;
    }

    if (pos + len > buf.length) break;
    const payload = Buffer.from(buf.subarray(pos, pos + len));
    if (masked && maskKey) {
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= maskKey[i & 3];
      }
    }
    frames.push({ fin, opcode, masked, payload });
    offset = pos + len;
  }

  return { frames, remaining: buf.subarray(offset) };
}

class WsPeer {
  constructor(socket) {
    this.socket = socket;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.handlers = { message: [], close: [] };

    socket.on('data', (chunk) => {
      try {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        const { frames, remaining } = decodeFrames(this.buffer);
        this.buffer = remaining;
        for (const f of frames) {
          if (f.opcode === 0x8) {
            this.close();
            break;
          }
          if (f.opcode === 0x9) {
            this.pong(f.payload);
            continue;
          }
          if (f.opcode === 0xA) continue;
          if (f.opcode === 0x1 || f.opcode === 0x2 || f.opcode === 0x0) {
            const text = f.opcode === 0x1 ? f.payload.toString('utf8') : null;
            for (const fn of this.handlers.message) fn({ opcode: f.opcode, payload: f.payload, text });
          }
        }
      } catch {
        this.close(1002);
      }
    });

    socket.on('end', () => this.close());
    socket.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        for (const fn of this.handlers.close) fn();
      }
    });
    socket.on('error', () => this.close());
  }

  onMessage(fn) { this.handlers.message.push(fn); }
  onClose(fn) { this.handlers.close.push(fn); }

  sendText(data) {
    if (this.closed || this.socket.destroyed) return;
    const str = typeof data === 'string' ? data : JSON.stringify(data);
    this.socket.write(encodeFrame({ opcode: 0x1, payload: Buffer.from(str, 'utf8') }));
  }

  sendBinary(buf) {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeFrame({ opcode: 0x2, payload: buf }));
  }

  ping(payload = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeFrame({ opcode: 0x9, payload }));
  }

  pong(payload = Buffer.alloc(0)) {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeFrame({ opcode: 0xA, payload }));
  }

  close(code = 1000) {
    if (this.closed) return;
    this.closed = true;
    try {
      const b = Buffer.alloc(2);
      b.writeUInt16BE(code, 0);
      if (!this.socket.destroyed) this.socket.end(encodeFrame({ opcode: 0x8, payload: b }));
    } catch { /* ignore */ }
    for (const fn of this.handlers.close) fn();
  }
}

export function attachWebSocketServer(server, { auth, agency }) {
  const peers = new Set();
  server.closeWsPeers = () => {
    for (const p of [...peers]) {
      try { p.close(); p.socket.destroy(); } catch { /* ignore */ }
    }
    peers.clear();
  };

  const rejectUpgrade = (socket, status = 401, msg = 'Unauthorized') => {
    try {
      socket.write(`HTTP/1.1 ${status} ${msg}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${msg}`);
    } catch { /* ignore */ }
    socket.destroy();
  };

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const secKey = req.headers['sec-websocket-key'];
    if (!secKey || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
      return rejectUpgrade(socket, 400, 'Bad WebSocket Upgrade');
    }

    const pocketMatch = pathname.match(/^\/api\/pocket\/([^/]+)\/ws$/);
    const sandboxMatch = pathname.match(/^\/api\/sandbox\/([^/]+)\/stream$/);
    const isTeamWs = pathname === '/api/team/ws';

    if (!pocketMatch && !sandboxMatch && !isTeamWs) {
      return rejectUpgrade(socket, 404, 'WebSocket Route Not Found');
    }

    const authResult = auth.authenticateRequest(req, url);
    let negotiatedProto = authResult.protocol || null;
    if (!negotiatedProto) {
      const protoHeader = String(req.headers['sec-websocket-protocol'] || '');
      if (protoHeader.includes('openbot-team-v1')) negotiatedProto = 'openbot-team-v1';
    }

    // Pocket WS also permits guest PIN or guestToken auth
    let pocketCode = null;
    if (pocketMatch) {
      pocketCode = decodeURIComponent(pocketMatch[1]);
      const app = agency.pocket.getApp(pocketCode);
      if (!app) return rejectUpgrade(socket, 404, 'Pocket App Not Found');
      if (!authResult.ok) {
        const guestToken = url.searchParams.get('guestToken') || url.searchParams.get('token') || '';
        const pin = url.searchParams.get('pin');
        const tokenValid = guestToken && agency.pocket.verifyGuestToken(pocketCode, guestToken).ok;
        const pinValid = !app.hasPin || (pin !== null && agency.pocket.verifyPin(pocketCode, pin));
        if (!tokenValid && !(app.hasPin && pinValid) && !(!app.hasPin && url.searchParams.get('guest') === '1')) {
          return rejectUpgrade(socket, 401, 'Pocket Auth Required');
        }
      }
    } else if (!authResult.ok) {
      return rejectUpgrade(socket, 401, 'Unauthorized');
    }

    const accept = computeAcceptKey(secKey);
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
    ];
    if (negotiatedProto) lines.push(`Sec-WebSocket-Protocol: ${negotiatedProto}`);
    socket.write(lines.join('\r\n') + '\r\n\r\n');

    const peer = new WsPeer(socket);
    peers.add(peer);
    peer.onClose(() => peers.delete(peer));
    if (head && head.length) socket.emit('data', head);

    if (pocketMatch) {
      const app = agency.pocket.getApp(pocketCode);
      peer.sendText({ type: 'pocket.state', code: pocketCode, app });
      const unsub = agency.pocket.subscribe(pocketCode, (evt) => peer.sendText(evt));
      peer.onClose(unsub);
      peer.onMessage(async ({ text }) => {
        if (!text) return;
        let msg;
        try { msg = JSON.parse(text); } catch {
          peer.sendText({ type: 'echo', text });
          return;
        }
        if (msg.type === 'ping') return peer.sendText({ type: 'pong', ts: Date.now() });
        if (msg.type === 'act' && msg.action) {
          try {
            const updated = agency.pocketKits.act(pocketCode, msg.action, msg.actor || 'guest');
            peer.sendText({ type: 'pocket.ack', version: updated.version, app: updated });
          } catch (e) {
            peer.sendText({ type: 'error', error: errorMessage(e) });
          }
          return;
        }
        peer.sendText({ type: 'echo', data: msg });
      });
      return;
    }

    if (sandboxMatch) {
      const teamId = decodeURIComponent(sandboxMatch[1]);
      const session = agency.remoteDesktop.createSession({ teamId });
      peer.sendText({ type: 'sandbox.ready', teamId, sessionId: session.id });
      const onFrame = (frame) => {
        if (frame.sessionId === session.id) peer.sendText({ type: 'sandbox.frame', frame });
      };
      agency.remoteDesktop.on?.('frame', onFrame);
      peer.onClose(() => {
        agency.remoteDesktop.off?.('frame', onFrame);
        try { agency.remoteDesktop.closeSession(session.id); } catch { /* ignore */ }
      });
      peer.onMessage(async ({ text }) => {
        if (!text) return;
        let msg;
        try { msg = JSON.parse(text); } catch { return peer.sendText({ type: 'echo', text }); }
        if (msg.type === 'ping') return peer.sendText({ type: 'pong', ts: Date.now() });
        if (msg.type === 'screenshot' || msg.type === 'frame') {
          const frame = agency.remoteDesktop.emitFrame(session.id);
          return peer.sendText({ type: 'sandbox.frame', frame });
        }
        if (msg.type === 'input' && msg.action) {
          const res = await agency.remoteDesktop.sendInput(session.id, msg.action);
          return peer.sendText({ type: 'sandbox.input_ack', res });
        }
        peer.sendText({ type: 'echo', data: msg });
      });
      return;
    }

    if (isTeamWs) {
      const hub = agency.teamSync.syncHub;
      peer.sendText({ type: 'team.hello', protocol: 'openbot-team-v1', seq: hub.seq });
      const onDelta = (evt) => peer.sendText({ type: 'sync.delta', ...evt });
      hub.on('delta', onDelta);
      peer.onClose(() => hub.off('delta', onDelta));
      peer.onMessage(({ text }) => {
        if (!text) return;
        let msg;
        try { msg = JSON.parse(text); } catch { return peer.sendText({ type: 'echo', text }); }
        if (msg.type === 'ping') return peer.sendText({ type: 'pong', ts: Date.now() });
        if (msg.type === 'snapshot') {
          return peer.sendText({ type: 'sync.snapshot', ...hub.snapshot(msg.collection || 'agents') });
        }
        if (msg.type === 'diff') {
          return peer.sendText({ type: 'sync.diff', diffs: hub.diffSince(msg.sinceSeq || 0, msg.collection || null) });
        }
        if (msg.type === 'delta' && msg.collection) {
          const res = hub.applyDelta(msg.collection, msg.deltas || []);
          return peer.sendText({ type: 'sync.ack', ...res });
        }
        peer.sendText({ type: 'echo', data: msg });
      });
    }
  });
}
