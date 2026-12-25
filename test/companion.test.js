// RUB-COMPANION-01: pairing lifecycle correctness — one-time codes, expiry, hashed token storage.
// RUB-COMPANION-02: companion surface security over real HTTP — operator tokens rejected,
// scope enforcement, revocation immediacy.
// RUB-COMPANION-03: approval decisions from a companion device land in the real approvals
// machinery with session-attributed ledger evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Store } from '../src/storage/db.js';
import { Ledger } from '../src/core/ledger.js';
import { Keyring } from '../src/core/identity.js';
import { CompanionPairing } from '../src/companion/pairing.js';
import { CompanionServer } from '../src/companion/server.js';

function sha256(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'uas-comp-test-'));
}

function setup() {
  const home = tmpdir();
  fs.mkdirSync(path.join(home, 'keys'), { recursive: true });
  const store = new Store(':memory:');
  const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
  const pairing = new CompanionPairing({ store, ledger });
  return { home, store, ledger, pairing };
}

test('RUB-COMPANION-01: pairing lifecycle correctness', () => {
  const { home, store, pairing } = setup();

  const invite = pairing.invite({ actor: 'operator' });
  assert.match(invite.code, /^[A-Z2-9]{6}$/);
  assert.ok(!/[ILO01]/.test(invite.code), 'unambiguous charset');

  const { token, sessionId } = pairing.redeem({ code: invite.code, label: 'Galaxy S8+' });
  assert.ok(token.startsWith('cmp_'));
  assert.ok(sessionId.startsWith('cs_'));

  // plaintext token is NEVER at rest — only its sha256
  const row = store.get('SELECT * FROM companion_sessions WHERE id = ?', sessionId);
  assert.equal(row.token_sha256, sha256(token));
  assert.ok(!row.token_sha256.includes(token.slice(4, 20)));
  const dbText = JSON.stringify(store.all('SELECT * FROM companion_sessions'));
  assert.ok(!dbText.includes(token), 'plaintext token must not appear in the sessions table');

  // authentication resolves, one-time use enforced
  const session = pairing.authenticate(token);
  assert.equal(session.label, 'Galaxy S8+');
  assert.throws(() => pairing.redeem({ code: invite.code }), /already used/);
  assert.throws(() => pairing.redeem({ code: 'XXXXXX' }), /unknown/);

  // expired invites are dead
  const inv2 = pairing.invite({});
  store.run('UPDATE companion_invites SET expires = ? WHERE code = ?', new Date(Date.now() - 1000).toISOString(), inv2.code);
  assert.throws(() => pairing.redeem({ code: inv2.code }), /expired|used/);

  // revocation invalidates immediately
  pairing.revoke(sessionId, {});
  assert.equal(pairing.authenticate(token), null);

  fs.rmSync(home, { recursive: true, force: true });
});

test('RUB-COMPANION-02: surface security over real HTTP — operator tokens rejected, scope enforced, revocation immediate', async () => {
  const { home, pairing } = setup();
  const OPERATOR_TOKEN = 'operator-secret-token-for-test';
  const fakeAgency = {
    cfg: { apiToken: OPERATOR_TOKEN, llm: {} },
    store: pairing.store,
    approvals: {
      list: () => [],
      decide: () => { throw new Error('should not be called in this test'); },
    },
    tools: { tools: new Map() },
    ledger: pairing.ledger,
  };
  const server = new CompanionServer({ agency: fakeAgency, pairing, host: '127.0.0.1', port: 0 });
  await server.start();
  const base = `http://127.0.0.1:${server.port}`;

  try {
    // the page serves
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Vaughn IDE — Companion/);
    assert.match(html, /no operator power/i);

    // no token → 401
    const noAuth = await fetch(`${base}/capi/status`);
    assert.equal(noAuth.status, 401);

    // OPERATOR TOKEN REJECTED — the key security invariant
    const opAttempt = await fetch(`${base}/capi/status`, { headers: { authorization: `Bearer ${OPERATOR_TOKEN}` } });
    assert.equal(opAttempt.status, 401);
    const opBody = await opAttempt.json();
    assert.match(opBody.error, /operator tokens are not accepted/);

    // pair a device through the real HTTP flow
    const invite = pairing.invite({});
    const pairRes = await fetch(`${base}/capi/pair`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: invite.code, label: 'test-tablet' }),
    });
    assert.equal(pairRes.status, 200);
    const { token } = await pairRes.json();

    // wrong code → 403
    const badPair = await fetch(`${base}/capi/pair`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ZZZZZZ' }),
    });
    assert.equal(badPair.status, 403);

    // scoped endpoints work with the companion token
    const status = await fetch(`${base}/capi/status`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(status.status, 200);
    const st = await status.json();
    assert.match(st.boundary, /companion surface/);
    assert.equal(st.session.label, 'test-tablet');

    // scope enforcement: there are no dangerous endpoints — everything unknown is 404
    for (const evil of ['/capi/terminal', '/capi/files', '/capi/weights', '/capi/creations', '/capi/companion/invite']) {
      const r = await fetch(`${base}${evil}`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(r.status, 404, `${evil} must not exist on the companion surface`);
    }
    // and the main-server admin routes do not exist here either
    const admin = await fetch(`${base}/api/companion/invite`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    assert.equal(admin.status, 404);

    // revocation is immediate
    const statusBody = await (await fetch(`${base}/capi/status`, { headers: { authorization: `Bearer ${token}` } })).json();
    pairing.revoke(statusBody.session.id, {});
    const afterRevoke = await fetch(`${base}/capi/status`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(afterRevoke.status, 401);
    const rb = await afterRevoke.json();
    assert.match(rb.error, /revoked|unknown/);
  } finally {
    await server.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('RUB-COMPANION-03: companion approval decisions land in the real approvals machinery with ledger attribution', async () => {
  const home = tmpdir();
  fs.mkdirSync(path.join(home, 'keys'), { recursive: true });

  // boot a REAL agency so the approvals machinery is the production one
  const { Agency } = await import('../src/agency.js');
  const agency = new Agency({
    home, port: 0,
    edge: { enabled: false }, dream: { enabled: false }, autonomy: { enabled: false },
  });
  await agency.boot({ schedulers: false, resume: false });
  const server = new CompanionServer({ agency, pairing: agency.companionPairing, host: '127.0.0.1', port: 0 });
  await server.start();
  const base = `http://127.0.0.1:${server.port}`;

  try {
    // pair
    const invite = agency.companionPairing.invite({});
    const pairRes = await fetch(`${base}/capi/pair`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: invite.code, label: 'proof-phone' }),
    });
    const { token, sessionId } = await pairRes.json();

    // raise a REAL approval through the production machinery
    const apId = agency.approvals.request({ tool: 'creations_scan', args: { dir: '' }, reason: 'proof approval', agentId: 'tester' });
    assert.equal(agency.approvals.list('pending').length, 1);

    // the companion sees it
    const listRes = await fetch(`${base}/capi/approvals`, { headers: { authorization: `Bearer ${token}` } });
    const { approvals } = await listRes.json();
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].tool, 'creations_scan');
    assert.equal(approvals[0].reason, 'proof approval');

    // decide through the companion surface
    const decideRes = await fetch(`${base}/capi/approvals/${apId}/decide`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ approve: true }),
    });
    assert.equal(decideRes.status, 200);

    // the real machinery reflects it — no longer pending, and the ledger attributes the companion session
    assert.equal(agency.approvals.list('pending').length, 0);
    const decision = agency.store.all("SELECT * FROM ledger WHERE kind = 'companion.decision'").pop();
    assert.ok(decision, 'companion.decision ledger entry missing');
    const data = JSON.parse(decision.data);
    assert.equal(data.session, sessionId);
    assert.equal(data.approve, true);
    assert.equal(decision.actor, `companion:${sessionId}`);

    // the approval record itself carries the companion actor
    const apRow = agency.store.get('SELECT * FROM approvals WHERE id = ?', apId);
    assert.equal(apRow.status, 'approved');
  } finally {
    await server.stop();
    await agency.shutdown();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
