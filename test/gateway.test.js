// Gateway + ACME integration tests.
// Tests the gateway lifecycle, virtual host routing, and ACME client structure.
// Internet-facing tests (real ACME, real DNS) are skipped — they need owner infrastructure.
import { describe, it, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createTestAgency } from './helpers.js';

describe('Gateway', () => {
  let ctx;
  before(async () => { ctx = await createTestAgency(); });
  after(async () => { await ctx.cleanup(); });

  it('constructs gateway and acme on the agency', () => {
    assert.ok(ctx.agency.gateway, 'gateway exists');
    assert.ok(ctx.agency.acme, 'acme exists');
  });

  it('reports capabilities honestly', () => {
    const caps = ctx.agency.gateway.capabilities();
    assert.ok(caps.honesty.includes('real DNS'), 'honesty mentions DNS requirement');
    assert.ok(caps.honesty.includes('loopback'), 'honesty mentions loopback backend');
  });

  it('adds and removes vhosts', () => {
    const vh = ctx.agency.gateway.addVhost({ domain: 'test.example.com', backendPort: 3000 });
    assert.equal(vh.domain, 'test.example.com');
    assert.equal(vh.backendPort, 3000);
    const list = ctx.agency.gateway.listVhosts();
    assert.equal(list.length, 1);
    ctx.agency.gateway.removeVhost('test.example.com');
    assert.equal(ctx.agency.gateway.listVhosts().length, 0);
  });

  it('refuses non-loopback backend', () => {
    assert.throws(
      () => ctx.agency.gateway.addVhost({ domain: 'x.com', backendPort: 80, backendHost: '10.0.0.1' }),
      /loopback/,
    );
  });

  it('persists vhosts in database', () => {
    ctx.agency.gateway.addVhost({ domain: 'persist.example.com', backendPort: 4000 });
    const row = ctx.agency.store.get('SELECT * FROM gateway_vhosts WHERE domain = ?', 'persist.example.com');
    assert.ok(row, 'vhost persisted in database');
    assert.equal(row.backend_port, 4000);
    assert.equal(row.cert_source, 'local-ca');
    ctx.agency.gateway.removeVhost('persist.example.com');
    const gone = ctx.agency.store.get('SELECT * FROM gateway_vhosts WHERE domain = ?', 'persist.example.com');
    assert.ok(!gone, 'vhost removed from database');
  });

  it('starts and stops on ephemeral ports', async () => {
    // Start a dummy backend
    const backend = http.createServer((req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise((r) => backend.listen(0, '127.0.0.1', r));
    const backendPort = backend.address().port;

    ctx.agency.gateway.addVhost({ domain: 'local.test', backendPort, certSource: 'local-ca' });

    // Start gateway on ephemeral ports (not 80/443 — we're in a test)
    const result = await ctx.agency.gateway.start({ httpPort: 0, tlsPort: 0 });
    assert.ok(result.httpPort > 0, 'HTTP port allocated');
    assert.ok(result.tlsPort > 0, 'TLS port allocated');

    // Test HTTP redirect
    const redirectRes = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${result.httpPort}/test`, (res) => resolve(res)).on('error', reject);
    });
    assert.equal(redirectRes.statusCode, 301);
    assert.ok(redirectRes.headers.location.startsWith('https://'), 'redirects to HTTPS');

    const status = ctx.agency.gateway.status();
    assert.ok(status.listening.http);
    assert.ok(status.listening.tls);
    assert.ok(status.counters.redirects >= 1);

    await ctx.agency.gateway.stop();
    assert.ok(!ctx.agency.gateway.httpServer);

    ctx.agency.gateway.removeVhost('local.test');
    await new Promise((r) => backend.close(r));
  });
});

describe('ACME client', () => {
  let ctx;
  before(async () => { ctx = await createTestAgency(); });
  after(async () => { await ctx.cleanup(); });

  it('reports capabilities honestly', () => {
    const caps = ctx.agency.acme.capabilities();
    assert.ok(caps.honesty.includes('real DNS'));
    assert.ok(caps.challenge === 'HTTP-01 only — port 80 must be reachable from the internet');
  });

  it('handles challenge tokens', () => {
    // Directly test the challenge map
    ctx.agency.acme.pendingChallenges.set('test-token', 'test-token.thumbprint');
    assert.equal(ctx.agency.acme.handleChallenge('test-token'), 'test-token.thumbprint');
    assert.equal(ctx.agency.acme.handleChallenge('nonexistent'), null);
    ctx.agency.acme.pendingChallenges.delete('test-token');
  });

  it('refuses requestCert without account', async () => {
    await assert.rejects(
      () => ctx.agency.acme.requestCert({ domain: 'test.com' }),
      /createAccount first/,
    );
  });

  it('lists empty certs initially', () => {
    assert.deepEqual(ctx.agency.acme.list(), []);
  });
});

describe('Gateway tools registration', () => {
  let ctx;
  before(async () => { ctx = await createTestAgency(); });
  after(async () => { await ctx.cleanup(); });

  it('registers gateway tools', () => {
    const names = ctx.agency.tools.catalog().map((t) => t.name);
    assert.ok(names.includes('gateway_start'), 'gateway_start registered');
    assert.ok(names.includes('gateway_stop'), 'gateway_stop registered');
    assert.ok(names.includes('gateway_vhost_add'), 'gateway_vhost_add registered');
    assert.ok(names.includes('gateway_vhost_remove'), 'gateway_vhost_remove registered');
    assert.ok(names.includes('gateway_issue_cert'), 'gateway_issue_cert registered');
    assert.ok(names.includes('gateway_status'), 'gateway_status registered');
    assert.ok(names.includes('acme_account_create'), 'acme_account_create registered');
    assert.ok(names.includes('acme_status'), 'acme_status registered');
  });
});
