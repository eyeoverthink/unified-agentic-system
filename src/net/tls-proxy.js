// TLS-terminating reverse proxy: real TLS termination through node's built-in tls module,
// keying material issued by the local CA. The proxy accepts TLS on its public port and
// forwards plaintext to a loopback backend — that is the honest architecture and it is
// stated everywhere: termination happens HERE, backend traffic is plaintext on loopback.
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso } from '../core/util.js';

export class TlsProxyEngine {
  constructor({ home, store, ca, ledger = null, bus = null } = {}) {
    if (!store) throw new Error('TlsProxyEngine requires a store');
    if (!ca) throw new Error('TlsProxyEngine requires the local CA');
    this.home = home;
    this.store = store;
    this.ca = ca;
    this.ledger = ledger;
    this.bus = bus;
    this.servers = new Map(); // id -> tls.Server
    this.counters = new Map(); // id -> { accepted, rejected, relayedBytes }
    this.workDir = path.join(home, 'tls-proxy');
    fs.mkdirSync(this.workDir, { recursive: true });
  }

  capabilities() {
    return {
      termination: 'TLS 1.2+ on the public port; plaintext HTTP to a loopback backend behind it',
      substrate: 'certificates issued by the local CA through openssl; TLS termination by node:tls (built-in)',
      honesty: 'self-signed CA — clients must explicitly trust the CA certificate or pinning fails; no public PKI, no Let\'s Encrypt (needs real domain ownership proof), no internet exposure. TLS on loopback/LAN is encryption-in-transit, not public identity. Backend traffic behind the proxy is plaintext on loopback — the proxy terminates, it does not re-encrypt. Bind is loopback-only by default; exposing a proxy to the LAN requires the operator to explicitly choose a wide bind (0.0.0.0/::) — it is recorded in the row and the signed ledger as wideBind, never a silent default.',
    };
  }

  row(id) {
    return this.store.get('SELECT * FROM tls_proxies WHERE id = ?', id);
  }

  list() {
    return this.store.all('SELECT * FROM tls_proxies ORDER BY created DESC').map((r) => ({
      ...r,
      live: this.servers.has(r.id),
      counters: this.counters.get(r.id) || { accepted: 0, rejected: 0, relayedBytes: 0 },
    }));
  }

  async start({ name, certName, listenPort = 0, listenHost = '127.0.0.1', backendHost = '127.0.0.1', backendPort, actor = 'operator' }) {
    if (!this.ca.exists()) throw new Error('no local CA — create one first');
    const certs = this.ca.list();
    if (!certs.some((c) => c.name === certName)) throw new Error(`no certificate named "${certName}" — issue one first`);
    if (!Number.isInteger(backendPort) || backendPort < 1 || backendPort > 65535) throw new Error('backendPort must be an integer 1..65535');
    if (backendHost !== '127.0.0.1' && backendHost !== 'localhost' && backendHost !== '::1') {
      throw new Error('backend must be loopback — plaintext beyond the proxy is the honest architecture, not a network feature');
    }
    // loopback-first binding: the proxy binds 127.0.0.1 unless the operator explicitly
    // opts into a wide bind — '0.0.0.0'/'::' expose the port to the whole LAN, so it is
    // a deliberate choice, never a silent default (duet review: the bind was always
    // wide while the language hedged loopback/LAN)
    const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
    const WIDE = new Set(['0.0.0.0', '::']);
    if (!LOOPBACK.has(listenHost) && !WIDE.has(listenHost)) {
      throw new Error(`listenHost must be loopback (${[...LOOPBACK].join('/')}) or an explicit wide bind (${[...WIDE].join('/')}) — interface-specific binds are not offered; got "${listenHost}"`);
    }
    const bundle = this.ca.pemBundle(certName);
    const id = newId('tls');
    const counters = { accepted: 0, rejected: 0, relayedBytes: 0 };

    const server = tls.createServer({
      key: bundle.key,
      cert: bundle.cert,
      minVersion: 'TLSv1.2',
      honorCipherOrder: true,
    }, (client) => {
      counters.accepted++;
      const upstream = net.connect(backendPort, backendHost);
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
      client.pipe(upstream).pipe(client);
    });
    server.on('tlsClientError', () => { counters.rejected++; });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPort, listenHost, resolve);
    });
    const actualPort = server.address().port;
    this.servers.set(id, server);
    this.counters.set(id, counters);

    this.store.run(
      'INSERT INTO tls_proxies (id, name, cert_name, listen_port, backend_host, backend_port, status, created, actor, listen_host) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, String(name || certName), certName, actualPort, backendHost, backendPort, 'listening', nowIso(), actor, listenHost,
    );
    this.ledger?.append('tls_proxy.start', { id, certName, listenPort: actualPort, listenHost, wideBind: listenHost === '0.0.0.0' || listenHost === '::', backend: `${backendHost}:${backendPort}` }, actor);
    this.bus?.publish('tls_proxy.start', { id });
    return this.row(id);
  }

  async stop(id, actor = 'operator') {
    const row = this.row(id);
    if (!row) throw new Error('proxy not found');
    const server = this.servers.get(id);
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      this.servers.delete(id);
      this.counters.delete(id);
    }
    this.store.run("UPDATE tls_proxies SET status = 'stopped' WHERE id = ?", id);
    this.ledger?.append('tls_proxy.stop', { id }, actor);
    return { stopped: id };
  }

  /** Close everything at shutdown — ports must verifiably close. */
  async shutdown() {
    for (const server of this.servers.values()) {
      await new Promise((resolve) => server.close(resolve));
    }
    this.servers.clear();
    this.counters.clear();
  }
}
