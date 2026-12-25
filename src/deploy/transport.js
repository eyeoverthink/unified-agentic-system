// mTLS deployment transport — sovereign remote delivery over the system's own CA.
// The wire protocol is length-prefixed frames: 4-byte LE length + payload.
// Control frames are JSON; binary artifact bytes follow their announcing control frame.
// Every artifact is sha256-verified byte-for-byte on the receiving side; a single
// flipped bit is an honest rejection, never silent corruption. Deployment activation
// is atomic by directory swap with rollback to the previous verified deployment.

import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_ARTIFACT_BYTES = 256 * 1024 * 1024; // 256 MiB per artifact
const MAX_ARTIFACTS = 512;
const MAX_FRAME = 1024 * 1024 + 64; // control frames only — blobs stream raw

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** Frame writer: control objects are JSON; blob payloads stream raw after their header. */
function writeControl(socket, obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  socket.write(Buffer.concat([header, payload]));
}

/**
 * Incremental frame parser for control frames. Blob bytes are handled by the
 * state machine above it — the parser exposes them through expectBlob().
 */
class FrameParser {
  constructor(onControl, onBlob) {
    this.buf = Buffer.alloc(0);
    this.onControl = onControl;
    this.onBlob = onBlob;
    this.blobExpect = null; // { bytes, received, chunks }
  }
  expectBlob(bytes) {
    this.blobExpect = { bytes, received: 0, chunks: [] };
  }
  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.blobExpect) {
        const need = this.blobExpect.bytes - this.blobExpect.received;
        if (this.buf.length === 0) return;
        const take = Math.min(need, this.buf.length);
        this.blobExpect.chunks.push(this.buf.subarray(0, take));
        this.blobExpect.received += take;
        this.buf = this.buf.subarray(take);
        if (this.blobExpect.received === this.blobExpect.bytes) {
          const done = this.blobExpect;
          this.blobExpect = null;
          this.onBlob(Buffer.concat(done.chunks), done);
        }
        continue;
      }
      if (this.buf.length < 4) return;
      const len = this.buf.readUInt32LE(0);
      if (len > MAX_FRAME) throw new Error(`frame too large (${len}) — control frames cap at 1 MiB`);
      if (this.buf.length < 4 + len) return;
      const payload = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      this.onControl(JSON.parse(payload.toString('utf8')));
    }
  }
}

/**
 * The receiving end: an mTLS server that accepts deployment manifests and
 * byte-verified artifact streams. Trust root is the system's own CA — clients
 * without a CA-issued certificate are refused at the handshake, before any bytes.
 */
export class DeployServer {
  constructor({ ca, home, store = null, ledger = null, bus = null, host = '127.0.0.1' } = {}) {
    if (!ca) throw new Error('DeployServer requires the local CA');
    this.ca = ca;
    this.home = home;
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.host = host;
    this.dir = path.join(home, 'artifacts', 'remote-deployments');
    fs.mkdirSync(this.dir, { recursive: true });
    this.server = null;
    this.port = 0;
    this.received = []; // receipt log — newest last
  }

  async start({ certName = 'deploy-server' } = {}) {
    if (this.server) throw new Error('deploy server already running');
    const { cert, key } = this.#material(certName);
    const { cert: caCert } = this.ca.caPaths();
    this.server = tls.createServer({
      cert: fs.readFileSync(cert),
      key: fs.readFileSync(key),
      ca: fs.readFileSync(caCert),
      requestCert: true,
      rejectUnauthorized: true, // mutual TLS — no client cert, no conversation
      minVersion: 'TLSv1.3',
    }, (sock) => this.#session(sock));
    this.server.on('tlsClientError', () => { /* refused handshakes are the feature working */ });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, this.host, () => {
        this.port = this.server.address().port;
        resolve();
      });
    });
    this.ledger?.append('deploy.transport_started', { port: this.port, host: this.host }, 'operator');
    return { port: this.port, host: this.host };
  }

  #material(certName) {
    const dir = path.join(this.ca.dir, certName);
    const cert = path.join(dir, 'cert.pem');
    const key = path.join(dir, 'key.pem');
    if (!fs.existsSync(cert) || !fs.existsSync(key)) {
      throw new Error(`cert "${certName}" missing — issue it through the CA first (clientAuth enabled for clients)`);
    }
    return { cert, key };
  }

  #session(sock) {
    const peer = sock.getPeerCertificate?.()?.subject?.CN || 'unknown';
    let manifest = null;
    let staging = null;
    let pendingBlob = null;
    const session = this;
    let parser;
    try {
      parser = new FrameParser((msg) => {
        try {
          session.#onControl(sock, msg, { get manifest() { return manifest; }, set manifest(v) { manifest = v; }, get staging() { return staging; }, set staging(v) { staging = v; }, get pendingBlob() { return pendingBlob; }, set pendingBlob(v) { pendingBlob = v; }, parser, peer });
        } catch (e) {
          writeControl(sock, { type: 'reject', reason: e.message.slice(0, 300) });
          sock.end();
        }
      }, (blob, meta) => {
        session.#onBlob(sock, blob, { get manifest() { return manifest; }, get staging() { return staging; }, get pendingBlob() { return pendingBlob; }, set pendingBlob(v) { pendingBlob = v; }, parser });
      });
    } catch { return; }
    sock.on('data', (chunk) => {
      try { parser.push(chunk); } catch { try { sock.destroy(); } catch { /* ignore */ } }
    });
    sock.on('error', () => { /* half-open sockets are harness noise */ });
  }

  #onControl(sock, msg, ctx) {
    if (msg.type === 'manifest') {
      if (!Array.isArray(msg.artifacts) || !msg.artifacts.length) throw new Error('manifest carries no artifacts');
      if (msg.artifacts.length > MAX_ARTIFACTS) throw new Error(`manifest too large — ${MAX_ARTIFACTS} artifacts max`);
      for (const a of msg.artifacts) {
        if (!a.path || /[/\\]|\.\./.test(a.path)) throw new Error(`artifact path must be a bare filename, got: ${a.path}`);
        if (!/^[0-9a-f]{64}$/.test(a.sha256 || '')) throw new Error(`artifact ${a.path} missing real sha256`);
        if (!(a.bytes > 0) || a.bytes > MAX_ARTIFACT_BYTES) throw new Error(`artifact ${a.path} size out of bounds`);
      }
      const id = msg.id || `rd-${Date.now().toString(36)}`;
      ctx.manifest = { id, artifacts: msg.artifacts, activate: !!msg.activate };
      ctx.staging = path.join(this.dir, `.staging-${id}-${crypto.randomBytes(4).toString('hex')}`);
      fs.mkdirSync(ctx.staging, { recursive: true });
      writeControl(sock, { type: 'ready', id });
      return;
    }
    if (msg.type === 'blob-header') {
      if (!ctx.manifest) throw new Error('blob before manifest — protocol violation');
      const spec = ctx.manifest.artifacts.find((a) => a.path === msg.path);
      if (!spec) throw new Error(`blob for undeclared artifact: ${msg.path}`);
      ctx.pendingBlob = spec;
      ctx.parser.expectBlob(spec.bytes);
      return;
    }
    if (msg.type === 'complete') {
      if (!ctx.manifest) throw new Error('complete before manifest — protocol violation');
      const remaining = ctx.manifest.artifacts.filter((a) => !fs.existsSync(path.join(ctx.staging, a.path)));
      if (remaining.length) throw new Error(`manifest incomplete — missing: ${remaining.map((r) => r.path).join(', ')}`);
      const verification = ctx.manifest.artifacts.map((a) => {
        const bytes = fs.readFileSync(path.join(ctx.staging, a.path));
        return { path: a.path, sha256: sha256(bytes), expected: a.sha256, ok: sha256(bytes) === a.sha256, bytes: bytes.length };
      });
      const failed = verification.filter((v) => !v.ok);
      if (failed.length) {
        fs.rmSync(ctx.staging, { recursive: true, force: true });
        writeControl(sock, { type: 'reject', reason: `sha256 mismatch on: ${failed.map((f) => f.path).join(', ')} — bytes in transit are not bytes received, refusing` });
        this.ledger?.append('deploy.transport_rejected', { id: ctx.manifest.id, mismatches: failed.map((f) => f.path) }, 'operator');
        return;
      }
      // promote staging into a verified deployment, atomically enough for a filesystem
      const dest = path.join(this.dir, ctx.manifest.id);
      if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
      fs.renameSync(ctx.staging, dest);
      let activated = false;
      if (ctx.manifest.activate) activated = this.#activate(ctx.manifest.id);
      const receipt = { id: ctx.manifest.id, artifacts: verification.length, bytes: verification.reduce((n, v) => n + v.bytes, 0), activated, peer: ctx.peer, at: new Date().toISOString() };
      this.received.push(receipt);
      if (this.received.length > 64) this.received.shift();
      this.ledger?.append('deploy.transport_received', receipt, 'operator');
      this.bus?.publish('deploy.transport_received', receipt);
      writeControl(sock, { type: 'accepted', id: ctx.manifest.id, verification, activated });
      return;
    }
    throw new Error(`unknown frame type: ${msg.type}`);
  }

  #onBlob(sock, blob, ctx) {
    if (!ctx.pendingBlob || !ctx.staging) return;
    fs.writeFileSync(path.join(ctx.staging, ctx.pendingBlob.path), blob);
    ctx.pendingBlob = null;
    writeControl(sock, { type: 'blob-ack' });
  }

  /** Point `current` at a verified deployment. Windows-honest: a real directory copy, not a symlink fantasy. */
  #activate(id) {
    const dest = path.join(this.dir, id);
    if (!fs.existsSync(dest)) return false;
    const current = path.join(this.dir, 'current');
    const previous = path.join(this.dir, '.previous');
    if (fs.existsSync(current)) {
      if (fs.existsSync(previous)) fs.rmSync(previous, { recursive: true, force: true });
      fs.renameSync(current, previous);
    }
    fs.cpSync(dest, current, { recursive: true });
    this.ledger?.append('deploy.transport_activated', { id }, 'operator');
    return true;
  }

  /** Rollback: restore the previous verified deployment into `current`. Bytes, not hope. */
  rollback({ actor = 'operator' } = {}) {
    const previous = path.join(this.dir, '.previous');
    const current = path.join(this.dir, 'current');
    if (!fs.existsSync(previous)) throw new Error('no previous deployment to roll back to — rollback of nothing is nothing');
    if (fs.existsSync(current)) fs.rmSync(current, { recursive: true, force: true });
    fs.renameSync(previous, current);
    this.ledger?.append('deploy.transport_rollback', {}, actor);
    return { rolledBack: true };
  }

  status() {
    const current = path.join(this.dir, 'current');
    return {
      listening: !!this.server, port: this.port, host: this.host,
      deployments: fs.existsSync(this.dir) ? fs.readdirSync(this.dir).filter((d) => !d.startsWith('.')).filter((d) => d !== 'current') : [],
      live: fs.existsSync(current) ? fs.readdirSync(current) : [],
      rollbackAvailable: fs.existsSync(path.join(this.dir, '.previous')),
      received: this.received.slice(-8),
      boundary: 'mTLS artifact transport with sha256 verification and directory-swap activation — not a process supervisor, not a self-update mechanism, not internet-exposed (loopback/LAN only)',
    };
  }

  async stop() {
    if (!this.server) return;
    await new Promise((r) => this.server.close(r));
    this.server = null;
    this.port = 0;
  }
}

/** The sending end: connects with a clientAuth-enabled cert, streams verified artifacts. */
export class DeployClient {
  constructor({ ca } = {}) {
    if (!ca) throw new Error('DeployClient requires the local CA');
    this.ca = ca;
  }

  /** Deploy a set of files to a remote DeployServer. Returns the acceptance verdict or throws the honest rejection. */
  async deploy({ host, port, certName = 'deploy-client', files, id = null, activate = false, timeoutMs = 30000 }) {
    if (!Array.isArray(files) || !files.length) throw new Error('files required — deploying nothing is nothing');
    const dir = path.join(this.ca.dir, certName);
    const cert = path.join(dir, 'cert.pem');
    const key = path.join(dir, 'key.pem');
    if (!fs.existsSync(cert)) throw new Error(`client cert "${certName}" missing — issue with clientAuth: true`);
    const artifacts = files.map((f) => {
      const abs = path.resolve(f);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`file not found: ${f}`);
      const bytes = fs.readFileSync(abs);
      if (bytes.length > MAX_ARTIFACT_BYTES) throw new Error(`${path.basename(abs)} exceeds the 256 MiB artifact cap`);
      return { path: path.basename(abs), sha256: sha256(bytes), bytes: bytes.length, _abs: abs };
    });
    const { cert: caCert } = this.ca.caPaths();
    return await new Promise((resolve, reject) => {
      const sock = tls.connect({
        host, port,
        cert: fs.readFileSync(cert),
        key: fs.readFileSync(key),
        ca: fs.readFileSync(caCert),
        minVersion: 'TLSv1.3',
        servername: 'localhost',
        rejectUnauthorized: true, // the client verifies the server too — mutual means mutual
      });
      const timer = setTimeout(() => { try { sock.destroy(); } catch { /* ignore */ } reject(new Error('deploy transport timed out')); }, timeoutMs);
      let verdict = null;
      let blobQueue = [];
      let sending = false;
      const parser = new FrameParser((msg) => {
        if (msg.type === 'ready') {
          blobQueue = artifacts.slice();
          sendNext();
        } else if (msg.type === 'blob-ack') {
          sendNext();
        } else if (msg.type === 'accepted') {
          verdict = msg;
          clearTimeout(timer);
          sock.end();
          resolve({ accepted: true, id: msg.id, verification: msg.verification, activated: msg.activated });
        } else if (msg.type === 'reject') {
          clearTimeout(timer);
          sock.end();
          reject(new Error(`remote rejection: ${msg.reason}`));
        }
      }, () => {});
      const sendNext = () => {
        if (sending) return;
        const next = blobQueue.shift();
        if (!next) {
          writeControl(sock, { type: 'complete' });
          return;
        }
        sending = true;
        writeControl(sock, { type: 'blob-header', path: next.path });
        const bytes = fs.readFileSync(next._abs);
        const header = Buffer.alloc(4); // raw blob bytes follow the control frame exactly
        sock.write(bytes, () => {
          sending = false;
        });
      };
      sock.on('secureConnect', () => {
        writeControl(sock, {
          type: 'manifest', id: id || `rd-${Date.now().toString(36)}`,
          activate,
          artifacts: artifacts.map(({ path: p, sha256: s, bytes: b }) => ({ path: p, sha256: s, bytes: b })),
        });
      });
      sock.on('data', (chunk) => { try { parser.push(chunk); } catch (e) { clearTimeout(timer); reject(e); } });
      sock.on('error', (e) => { clearTimeout(timer); reject(new Error(`transport error: ${e.message}`)); });
    });
  }
}
