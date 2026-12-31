// Public gateway: internet-facing entry point with SNI-based virtual host routing,
// HTTP→HTTPS redirect, and ACME HTTP-01 challenge serving.
//
// Architecture:
//   Port 80  → HTTP server: redirects to HTTPS, serves ACME challenges
//   Port 443 → TLS server: SNI routing to virtual host backends (loopback)
//
// Each virtual host maps a domain to a loopback backend (host:port). TLS
// material comes from either the local CA or ACME-issued Let's Encrypt certs.
// The gateway does NOT run backends — it terminates TLS and proxies to them.
//
// Honest boundary: this is a TLS-terminating reverse proxy with virtual hosting.
// It requires real DNS, real port access, and owner configuration. It does not
// provision infrastructure, register domains, or configure firewalls.
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso } from '../core/util.js';

export class Gateway {
  constructor({ home, store, ca = null, acme = null, ledger = null, bus = null } = {}) {
    if (!store) throw new Error('Gateway requires a store');
    this.home = home;
    this.store = store;
    this.ca = ca;
    this.acme = acme;
    this.ledger = ledger;
    this.bus = bus;
    this.httpServer = null;
    this.tlsServer = null;
    this.vhosts = new Map(); // domain -> { backendHost, backendPort, certSource, name }
    this.secureContexts = new Map(); // domain -> tls.SecureContext
    this.counters = { httpRequests: 0, tlsConnections: 0, challenges: 0, redirects: 0 };
  }

  capabilities() {
    return {
      routing: 'SNI-based virtual host routing — each domain maps to a loopback backend',
      tls: 'TLS 1.2+ termination with per-domain certificates (local CA or ACME/Let\'s Encrypt)',
      http: 'port 80 serves ACME HTTP-01 challenges and redirects everything else to HTTPS',
      honesty: 'requires real DNS pointing at this machine, real port 80+443 access, and explicit owner configuration. Backend traffic is plaintext on loopback. No automatic domain registration, no CDN, no DDoS protection.',
    };
  }

  /** Add a virtual host. certSource is 'local-ca' or 'acme'. */
  addVhost({ domain, backendHost = '127.0.0.1', backendPort, certSource = 'local-ca', certName = null, name = null, actor = 'operator' }) {
    if (!domain) throw new Error('domain required');
    if (!Number.isInteger(backendPort) || backendPort < 1 || backendPort > 65535) throw new Error('backendPort must be 1..65535');
    if (backendHost !== '127.0.0.1' && backendHost !== 'localhost' && backendHost !== '::1') {
      throw new Error('backend must be loopback — plaintext beyond the gateway is the honest architecture');
    }
    const id = newId('vh');
    const vhost = { id, domain, backendHost, backendPort, certSource, certName: certName || domain, name: name || domain, actor };
    this.vhosts.set(domain, vhost);
    this.store.run(
      'INSERT OR REPLACE INTO gateway_vhosts (id, domain, backend_host, backend_port, cert_source, cert_name, name, created, actor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, domain, backendHost, backendPort, certSource, certName || domain, name || domain, nowIso(), actor,
    );
    this.#loadSecureContext(domain, vhost);
    this.ledger?.append('gateway.vhost_added', { domain, backendPort, certSource }, actor);
    this.bus?.publish('gateway.vhost_added', { domain });
    return vhost;
  }

  removeVhost(domain, actor = 'operator') {
    this.vhosts.delete(domain);
    this.secureContexts.delete(domain);
    this.store.run('DELETE FROM gateway_vhosts WHERE domain = ?', domain);
    this.ledger?.append('gateway.vhost_removed', { domain }, actor);
    return { removed: domain };
  }

  listVhosts() {
    return [...this.vhosts.values()];
  }

  #loadSecureContext(domain, vhost) {
    try {
      let key, cert;
      if (vhost.certSource === 'acme' && this.acme) {
        const bundle = this.acme.pemBundle(domain);
        key = bundle.key;
        cert = bundle.cert;
      } else if (this.ca) {
        const bundle = this.ca.pemBundle(vhost.certName || domain);
        key = bundle.key;
        cert = bundle.cert;
      } else {
        return; // no cert material — will fail on TLS handshake honestly
      }
      this.secureContexts.set(domain, tls.createSecureContext({ key, cert }));
    } catch {
      // cert not yet issued — will refuse TLS for this domain until it is
    }
  }

  /** Reload stored vhosts from the database. */
  #loadVhosts() {
    const rows = this.store.all('SELECT * FROM gateway_vhosts ORDER BY created');
    for (const r of rows) {
      const vhost = {
        id: r.id, domain: r.domain, backendHost: r.backend_host, backendPort: r.backend_port,
        certSource: r.cert_source, certName: r.cert_name, name: r.name, actor: r.actor,
      };
      this.vhosts.set(r.domain, vhost);
      this.#loadSecureContext(r.domain, vhost);
    }
  }

  /** Start the gateway. httpPort defaults to 80, tlsPort to 443. */
  async start({ httpPort = 80, tlsPort = 443, host = '0.0.0.0' } = {}) {
    if (this.httpServer || this.tlsServer) throw new Error('gateway already running');
    this.#loadVhosts();

    // HTTP server: ACME challenges + redirect
    this.httpServer = http.createServer((req, res) => {
      this.counters.httpRequests++;
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

      // ACME HTTP-01 challenge
      if (url.pathname.startsWith('/.well-known/acme-challenge/') && this.acme) {
        const token = url.pathname.split('/').pop();
        const keyAuth = this.acme.handleChallenge(token);
        if (keyAuth) {
          this.counters.challenges++;
          res.writeHead(200, { 'content-type': 'text/plain' });
          return res.end(keyAuth);
        }
      }

      // Redirect to HTTPS
      this.counters.redirects++;
      const targetHost = (req.headers.host || 'localhost').split(':')[0];
      const httpsUrl = `https://${targetHost}${tlsPort === 443 ? '' : `:${tlsPort}`}${req.url || '/'}`;
      res.writeHead(301, { location: httpsUrl });
      res.end();
    });

    // TLS server: SNI routing
    this.tlsServer = tls.createServer({
      SNICallback: (servername, cb) => {
        const ctx = this.secureContexts.get(servername);
        if (ctx) return cb(null, ctx);
        // Fallback: try wildcard or default
        cb(new Error(`no certificate for ${servername}`));
      },
      minVersion: 'TLSv1.2',
    }, (client) => {
      this.counters.tlsConnections++;
      const servername = client.servername || '';
      const vhost = this.vhosts.get(servername);
      if (!vhost) {
        client.destroy();
        return;
      }
      const upstream = net.connect(vhost.backendPort, vhost.backendHost);
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());

      // Reconstruct an HTTP request since the TLS layer consumed the raw bytes
      // For a passthrough proxy, we pipe the decrypted stream to the backend
      client.pipe(upstream).pipe(client);
    });
    this.tlsServer.on('tlsClientError', () => { /* refused handshakes are the feature working */ });

    await new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(httpPort, host, resolve);
    });
    await new Promise((resolve, reject) => {
      this.tlsServer.once('error', reject);
      this.tlsServer.listen(tlsPort, host, resolve);
    });

    const httpActual = this.httpServer.address().port;
    const tlsActual = this.tlsServer.address().port;
    this.ledger?.append('gateway.started', { httpPort: httpActual, tlsPort: tlsActual, host, vhosts: this.vhosts.size }, 'operator');
    this.bus?.publish('gateway.started', { httpPort: httpActual, tlsPort: tlsActual });
    return { httpPort: httpActual, tlsPort: tlsActual, host, vhosts: this.listVhosts() };
  }

  /** Request an ACME cert for a vhost and reload its TLS context. */
  async issueCert(domain, actor = 'operator') {
    if (!this.acme) throw new Error('no ACME client configured');
    const vhost = this.vhosts.get(domain);
    if (!vhost) throw new Error(`no vhost for ${domain} — add it first`);
    const result = await this.acme.requestCert({ domain, actor });
    this.#loadSecureContext(domain, { ...vhost, certSource: 'acme' });
    this.store.run("UPDATE gateway_vhosts SET cert_source = 'acme' WHERE domain = ?", domain);
    vhost.certSource = 'acme';
    return result;
  }

  status() {
    return {
      listening: { http: !!this.httpServer, tls: !!this.tlsServer },
      ports: {
        http: this.httpServer?.address()?.port || null,
        tls: this.tlsServer?.address()?.port || null,
      },
      vhosts: this.listVhosts().map((v) => ({
        domain: v.domain, backend: `${v.backendHost}:${v.backendPort}`,
        certSource: v.certSource, hasCert: this.secureContexts.has(v.domain),
      })),
      counters: { ...this.counters },
      boundary: 'TLS-terminating reverse proxy with virtual hosting. Requires real DNS and port access. Backend traffic is plaintext on loopback.',
    };
  }

  async stop() {
    const promises = [];
    if (this.httpServer) promises.push(new Promise((r) => this.httpServer.close(r)));
    if (this.tlsServer) promises.push(new Promise((r) => this.tlsServer.close(r)));
    await Promise.all(promises);
    this.httpServer = null;
    this.tlsServer = null;
    this.ledger?.append('gateway.stopped', {}, 'operator');
  }
}
