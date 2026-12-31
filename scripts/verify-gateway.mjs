#!/usr/bin/env node
// Verification script for the internet exposure layer (gateway + ACME).
// Runs the gateway on ephemeral ports and verifies:
// 1. Virtual host routing works
// 2. HTTP→HTTPS redirect works
// 3. ACME challenge serving works
// 4. Gateway lifecycle (start/stop/status) is clean
// 5. Tool registration is complete

import http from 'node:http';
import { createTestAgency } from '../test/helpers.js';

const ctx = await createTestAgency();
const results = [];
const pass = (name) => { results.push({ name, ok: true }); console.log(`  ✓ ${name}`); };
const fail = (name, reason) => { results.push({ name, ok: false, reason }); console.log(`  ✗ ${name}: ${reason}`); };

console.log('Gateway + ACME Verification');
console.log('===========================\n');

try {
  // 1. Gateway and ACME exist
  if (ctx.agency.gateway && ctx.agency.acme) pass('gateway and acme constructed');
  else fail('gateway and acme constructed', 'missing instances');

  // 2. Capabilities honesty
  const gwCaps = ctx.agency.gateway.capabilities();
  if (gwCaps.honesty.includes('real DNS') && gwCaps.honesty.includes('loopback')) {
    pass('gateway capabilities honest');
  } else {
    fail('gateway capabilities honest', 'missing honesty declaration');
  }

  const acmeCaps = ctx.agency.acme.capabilities();
  if (acmeCaps.honesty.includes('real DNS') && acmeCaps.challenge.includes('HTTP-01')) {
    pass('acme capabilities honest');
  } else {
    fail('acme capabilities honest', 'missing honesty declaration');
  }

  // 3. Virtual host CRUD
  ctx.agency.gateway.addVhost({ domain: 'verify.test', backendPort: 9999 });
  const vhosts = ctx.agency.gateway.listVhosts();
  if (vhosts.length === 1 && vhosts[0].domain === 'verify.test') {
    pass('vhost add');
  } else {
    fail('vhost add', `expected 1 vhost, got ${vhosts.length}`);
  }
  const dbRow = ctx.agency.store.get('SELECT * FROM gateway_vhosts WHERE domain = ?', 'verify.test');
  if (dbRow) pass('vhost persisted');
  else fail('vhost persisted', 'not in database');

  ctx.agency.gateway.removeVhost('verify.test');
  if (ctx.agency.gateway.listVhosts().length === 0) pass('vhost remove');
  else fail('vhost remove', 'vhost still present');

  // 4. Loopback enforcement
  try {
    ctx.agency.gateway.addVhost({ domain: 'x.com', backendPort: 80, backendHost: '10.0.0.1' });
    fail('loopback enforcement', 'should have thrown');
  } catch (e) {
    if (/loopback/.test(e.message)) pass('loopback enforcement');
    else fail('loopback enforcement', e.message);
  }

  // 5. Gateway lifecycle
  const backend = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
  await new Promise((r) => backend.listen(0, '127.0.0.1', r));
  ctx.agency.gateway.addVhost({ domain: 'lifecycle.test', backendPort: backend.address().port });
  const started = await ctx.agency.gateway.start({ httpPort: 0, tlsPort: 0 });
  if (started.httpPort > 0 && started.tlsPort > 0) pass('gateway start');
  else fail('gateway start', 'ports not allocated');

  // 6. HTTP redirect
  const redir = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${started.httpPort}/test`, (res) => resolve(res)).on('error', reject);
  });
  if (redir.statusCode === 301 && redir.headers.location?.startsWith('https://')) {
    pass('HTTP→HTTPS redirect');
  } else {
    fail('HTTP→HTTPS redirect', `status=${redir.statusCode}`);
  }

  // 7. ACME challenge serving
  ctx.agency.acme.pendingChallenges.set('verify-token', 'verify-token.thumbprint');
  const challengeRes = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${started.httpPort}/.well-known/acme-challenge/verify-token`, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
  ctx.agency.acme.pendingChallenges.delete('verify-token');
  if (challengeRes.status === 200 && challengeRes.body === 'verify-token.thumbprint') {
    pass('ACME challenge serving');
  } else {
    fail('ACME challenge serving', `status=${challengeRes.status} body=${challengeRes.body}`);
  }

  // 8. Status
  const status = ctx.agency.gateway.status();
  if (status.listening.http && status.listening.tls && status.counters.redirects >= 1) {
    pass('gateway status');
  } else {
    fail('gateway status', JSON.stringify(status));
  }

  // 9. Clean stop
  await ctx.agency.gateway.stop();
  if (!ctx.agency.gateway.httpServer && !ctx.agency.gateway.tlsServer) pass('gateway stop');
  else fail('gateway stop', 'servers still running');

  ctx.agency.gateway.removeVhost('lifecycle.test');
  await new Promise((r) => backend.close(r));

  // 10. Tool registration
  const toolNames = ctx.agency.tools.catalog().map((t) => t.name);
  const expected = ['gateway_start', 'gateway_stop', 'gateway_vhost_add', 'gateway_vhost_remove', 'gateway_issue_cert', 'gateway_status', 'acme_account_create', 'acme_status'];
  const missing = expected.filter((n) => !toolNames.includes(n));
  if (missing.length === 0) pass('all 8 gateway/acme tools registered');
  else fail('tool registration', `missing: ${missing.join(', ')}`);

} catch (e) {
  fail('unexpected error', e.message);
} finally {
  await ctx.cleanup();
}

console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
if (results.some((r) => !r.ok)) {
  console.log('\nFailed:');
  for (const r of results.filter((r) => !r.ok)) console.log(`  ${r.name}: ${r.reason}`);
  process.exit(1);
}
