// RUB-TLS tests: real x509 artifacts, chain verification, byte-level proxy proofs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import { Store } from '../src/storage/db.js';
import { Ledger } from '../src/core/ledger.js';
import { Keyring } from '../src/core/identity.js';
import { LocalCA, opensslAvailable } from '../src/net/ca.js';
import { TlsProxyEngine } from '../src/net/tls-proxy.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OPENSSL = opensslAvailable();

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-tls-test-'));
  const store = new Store(path.join(home, 'test.db'));
  const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
  const ca = new LocalCA({ home, store, ledger });
  const proxy = new TlsProxyEngine({ home, store, ca, ledger });
  const cleanup = async () => {
    await proxy.shutdown().catch(() => {});
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); return; } catch { await sleep(250); }
    }
  };
  return { home, store, ledger, ca, proxy, cleanup };
}

test('RUB-TLS-01: real x509 artifacts — CA and service certs parse, chain verifies, overwrite refused', { skip: !OPENSSL }, async () => {
  const { ca, cleanup } = fixture();
  try {
    const res = ca.create({});
    assert.ok(res.info.fingerprint.length > 40, 'real sha256 fingerprint parsed from openssl output');
    assert.equal(res.info.subject, res.info.issuer, 'root is self-signed');
    assert.ok(fs.readFileSync(res.cert, 'utf8').includes('BEGIN CERTIFICATE'), 'cert is real PEM');

    const cert = ca.issue({ name: 'svc-one', sans: ['localhost', '127.0.0.1'] });
    assert.ok(cert.info.issuer.includes('Scott OS'), 'service cert issued BY the CA');
    assert.notEqual(cert.info.fingerprint, res.info.fingerprint, 'distinct key material');

    // overwrite refusals are honest
    assert.throws(() => ca.create({}), /refusing to overwrite/);
    assert.throws(() => ca.issue({ name: 'svc-one' }), /refusing to overwrite/);
    assert.throws(() => ca.issue({ name: 'BAD NAME!' }), /lowercase alphanumeric/);

    // ledger evidence
    const kinds = new Set(ca.store.all("SELECT kind FROM ledger WHERE kind LIKE 'ca.%'").map((r) => r.kind));
    assert.ok(kinds.has('ca.create') && kinds.has('ca.issue'), 'ca lifecycle in signed ledger');
  } finally {
    await cleanup();
  }
});

test('RUB-TLS-02: byte-level proxy proof — pinned TLS client gets exact backend bytes, plaintext rejected, untrusted client rejected', { skip: !OPENSSL }, async () => {
  const { ca, proxy, cleanup } = fixture();
  try {
    ca.create({});
    ca.issue({ name: 'web', sans: ['localhost', '127.0.0.1'] });

    const BACKEND_BODY = 'exact-backend-bytes-deadbeef';
    const backend = http.createServer((req, res) => res.end(BACKEND_BODY));
    await new Promise((r) => backend.listen(0, '127.0.0.1', r));
    const backendPort = backend.address().port;

    const row = await proxy.start({ certName: 'web', listenPort: 0, backendPort });
    assert.ok(row.listen_port > 0);
    assert.equal(row.status, 'listening');

    // positive: CA-pinned client receives exact backend bytes through the TLS proxy
    const caPem = fs.readFileSync(ca.caPaths().cert, 'utf8');
    const body = await new Promise((resolve, reject) => {
      const sock = tls.connect(row.listen_port, '127.0.0.1', { ca: [caPem], servername: 'localhost' }, () => {
        assert.ok(sock.authorized, 'handshake authorized with CA pinning');
        sock.write('GET /x HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
        let data = '';
        sock.on('data', (c) => { data += c; });
        sock.on('end', () => resolve(data));
      });
      sock.on('error', reject);
    });
    assert.ok(body.endsWith(BACKEND_BODY), 'exact backend bytes relayed through the encrypted tunnel');

    // negative 1: plaintext HTTP to the TLS port gets no valid response
    const plain = await new Promise((resolve) => {
      const s = net.connect(row.listen_port, '127.0.0.1', () => {
        s.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
        let got = '';
        s.on('data', (c) => { got += c; });
        s.on('close', () => resolve(got));
        setTimeout(() => { s.destroy(); resolve(got); }, 1200);
      });
      s.on('error', () => resolve('conn-error'));
    });
    assert.ok(!plain.includes(BACKEND_BODY), 'plaintext client receives no backend bytes');

    // negative 2: a client that does not trust the CA is rejected at the handshake
    const reject = await new Promise((resolve) => {
      const s = tls.connect(row.listen_port, '127.0.0.1', { ca: [], servername: 'localhost', rejectUnauthorized: true }, () => resolve('CONNECTED-UNEXPECTEDLY'));
      s.on('error', (e) => resolve(e.code));
    });
    assert.match(reject, /UNABLE_TO_VERIFY|SELF_SIGNED|DEPTH/, 'untrusting client rejected by x509 verification');

    // stop closes the port verifiably
    await proxy.stop(row.id);
    const closed = await new Promise((resolve) => {
      const s = net.connect(row.listen_port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); resolve(false); });
      s.on('error', () => resolve(true));
    });
    assert.ok(closed, 'port verifiably closed after stop');
    backend.close();
  } finally {
    await cleanup();
  }
});

test('RUB-TLS-03: honest refusals — no CA, no cert, non-loopback backend, bad ports', { skip: !OPENSSL }, async () => {
  const { proxy, ca, cleanup } = fixture();
  try {
    await assert.rejects(proxy.start({ certName: 'x', backendPort: 1000 }), /no local CA/);
    ca.create({});
    await assert.rejects(proxy.start({ certName: 'missing', backendPort: 1000 }), /no certificate named/);
    ca.issue({ name: 'ok', sans: ['localhost'] });
    await assert.rejects(proxy.start({ certName: 'ok', backendHost: '8.8.8.8', backendPort: 80 }), /backend must be loopback/);
    await assert.rejects(proxy.start({ certName: 'ok', backendPort: 0 }), /backendPort must be/);
    await assert.rejects(proxy.start({ certName: 'ok', backendPort: 99999 }), /backendPort must be/);
    // honesty boundary declared in capabilities
    const caps = proxy.capabilities();
    assert.match(caps.honesty, /self-signed/);
    assert.match(caps.honesty, /plaintext on loopback/);
  } finally {
    await cleanup();
  }
});

test('RUB-TLS-04: bind honesty — loopback by default, wide bind only by explicit choice, garbage refused', { skip: !OPENSSL }, async () => {
  const { ca, proxy, cleanup } = fixture();
  try {
    ca.create({});
    ca.issue({ name: 'web', sans: ['localhost', '127.0.0.1'] });
    const backend = http.createServer((req, res) => res.end('x'));
    await new Promise((r) => backend.listen(0, '127.0.0.1', r));
    const backendPort = backend.address().port;

    // default: loopback — the row records it and the socket is verifiably loopback-bound
    const row = await proxy.start({ certName: 'web', listenPort: 0, backendPort });
    assert.equal(row.listen_host, '127.0.0.1', 'default bind is loopback exactly');
    const server = proxy.servers.get(row.id);
    assert.equal(server.address().address, '127.0.0.1', 'the live socket is bound to loopback, not all-interfaces');

    // explicit wide bind works when the operator deliberately chooses it — and says so in the row
    const wide = await proxy.start({ certName: 'web', listenPort: 0, backendPort, listenHost: '0.0.0.0' });
    assert.equal(wide.listen_host, '0.0.0.0', 'explicit wide bind is honored and recorded');
    const wideServer = proxy.servers.get(wide.id);
    assert.equal(wideServer.address().address, '0.0.0.0', 'the wide socket really binds all interfaces');
    await proxy.stop(wide.id);

    // interface-specific or garbage binds refuse honestly — the only choices are loopback or wide
    await assert.rejects(proxy.start({ certName: 'web', listenPort: 0, backendPort, listenHost: '192.168.1.50' }), /listenHost must be loopback/);
    await assert.rejects(proxy.start({ certName: 'web', listenPort: 0, backendPort, listenHost: 'garbage' }), /listenHost must be loopback/);

    // the capabilities text states the exact contract
    assert.match(proxy.capabilities().honesty, /loopback-only by default/);
    assert.match(proxy.capabilities().honesty, /wide bind/);
    backend.close();
  } finally {
    await cleanup();
  }
});
