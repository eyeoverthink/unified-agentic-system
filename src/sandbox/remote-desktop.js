// Remote Desktop Signaling, Session State & Stream Emitter (OpenBot sunshine/streamer parity).
import { EventEmitter } from 'node:events';
import { newId, nowIso } from '../core/util.js';
import { ComputerUse } from './computer-use.js';

export class RemoteDesktop extends EventEmitter {
  constructor({ cua = null, ledger = null, bus = null } = {}) {
    super();
    this.cua = cua || new ComputerUse({ ledger, bus });
    this.ledger = ledger;
    this.bus = bus;
    this.sessions = new Map(); // sessionId -> session
  }

  createSession({ teamId = 'default', sourceId = 'screen:0', fps = 15 } = {}) {
    const id = newId('rdp');
    const session = {
      id,
      teamId,
      sourceId,
      fps: Math.max(1, Math.min(60, Number(fps) || 15)),
      status: 'ready',
      offer: null,
      answer: null,
      iceCandidates: [],
      frameSeq: 0,
      streaming: false,
      timer: null,
      createdAt: nowIso(),
    };
    this.sessions.set(id, session);
    this.ledger?.append('remote_desktop.create', { sessionId: id, teamId, sourceId }, 'remote_desktop');
    this.emit('session.created', this.#publicView(session));
    return this.#publicView(session);
  }

  #publicView(s) {
    return {
      id: s.id,
      teamId: s.teamId,
      sourceId: s.sourceId,
      fps: s.fps,
      status: s.status,
      offer: s.offer,
      answer: s.answer,
      iceCandidates: [...s.iceCandidates],
      frameSeq: s.frameSeq,
      streaming: s.streaming,
      createdAt: s.createdAt,
    };
  }

  getSession(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? this.#publicView(s) : null;
  }

  listSessions() {
    return [...this.sessions.values()].map((s) => this.#publicView(s));
  }

  setOffer(sessionId, offer) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Remote desktop session not found: ${sessionId}`);
    s.offer = offer;
    s.answer = {
      type: 'answer',
      sdp: `v=0\r\no=- ${Date.now()} 2 IN IP4 127.0.0.1\r\ns=UAS-RemoteDesktop-${s.id}\r\nt=0 0\r\n`,
    };
    s.status = 'negotiated';
    this.emit('signaling.answer', { sessionId: s.id, answer: s.answer });
    return this.#publicView(s);
  }

  addIceCandidate(sessionId, candidate) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Remote desktop session not found: ${sessionId}`);
    s.iceCandidates.push(candidate);
    this.emit('signaling.ice', { sessionId: s.id, candidate });
    return { ok: true, count: s.iceCandidates.length };
  }

  emitFrame(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Remote desktop session not found: ${sessionId}`);
    const cap = this.cua.captureScreen({ sourceId: s.sourceId });
    const frame = {
      sessionId: s.id,
      seq: ++s.frameSeq,
      sourceId: cap.sourceId,
      width: cap.width,
      height: cap.height,
      mimeType: cap.mimeType,
      dataBase64: cap.dataBase64,
      sha256: cap.sha256,
      ts: nowIso(),
    };
    this.emit('frame', frame);
    this.bus?.publish('remote_desktop.frame', { sessionId: s.id, seq: frame.seq, sha256: frame.sha256 });
    return frame;
  }

  startStream(sessionId, { intervalMs = null } = {}) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Remote desktop session not found: ${sessionId}`);
    if (s.streaming) return this.#publicView(s);
    s.streaming = true;
    s.status = 'streaming';
    const ms = intervalMs || Math.round(1000 / s.fps);
    this.emitFrame(sessionId);
    s.timer = setInterval(() => {
      if (s.streaming) this.emitFrame(sessionId);
    }, Math.max(20, ms));
    s.timer.unref?.();
    return this.#publicView(s);
  }

  stopStream(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.streaming = false;
    if (s.timer) { clearInterval(s.timer); s.timer = null; }
    s.status = 'paused';
    return true;
  }

  sendInput(sessionId, action) {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`Remote desktop session not found: ${sessionId}`);
    return this.cua.act(action);
  }

  closeSession(sessionId) {
    this.stopStream(sessionId);
    const ok = this.sessions.delete(sessionId);
    if (ok) this.emit('session.closed', { sessionId });
    return ok;
  }

  shutdown() {
    for (const id of [...this.sessions.keys()]) {
      this.closeSession(id);
    }
  }
}
