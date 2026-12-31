// RUB-PROV-01: provider sign-in frame — the OAuth2 security properties are test-enforced,
// never asserted in prose. Every negative proof below is a real attack shape refused by
// construction: open redirector, missing/plain PKCE, implicit grant, wrong verifier,
// code replay (with chain revocation), refresh rotation reuse. The positive path is the
// complete dance through real HTTP — login, consent, code, exchange, userinfo, vault seal,
// refresh, sign-out — no mock anywhere in the path.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createTestAgency } from './helpers.js';
import { OAuthProviderServer } from '../src/providers/oauth-server.js';
import { ProviderEngine } from '../src/providers/engine.js';

function base64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pkce() {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

const post = (url, params, headers = {}) => fetch(url, {
  method: 'POST',
  redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
  body: new URLSearchParams(params).toString(),
});

test('RUB-PROV-01: provider sign-in frame — oauth security properties enforced, full dance real, vault sealed, honesty derived', async () => {
  // ============ part 1: the authorization server's security properties ============
  const srv = new OAuthProviderServer({});
  const { baseUrl } = await srv.start();
  try {
    srv.registerClient({ clientId: 'test-client', redirectUris: ['http://127.0.0.1:9999/callback'], name: 'Test App' });
    srv.createAccount({ username: 'operator', passphrase: 'test-pass' });
    const { verifier, challenge } = pkce();
    const authq = `response_type=code&client_id=test-client&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=S256`;

    // 1. open redirector refused: unregistered redirect_uri yields an error PAGE, never a redirect
    const evil = await fetch(`${baseUrl}/oauth/authorize?response_type=code&client_id=test-client&redirect_uri=${encodeURIComponent('http://evil.example/cb')}&code_challenge=${challenge}&code_challenge_method=S256`, { redirect: 'manual' });
    assert.equal(evil.status, 400, 'unregistered redirect_uri is an error page');
    assert.equal(evil.headers.get('location'), null, 'no redirect is ever issued to an unregistered uri');
    // prefix-similar uri also refused — exact-string equality, not pattern matching
    const prefix = await fetch(`${baseUrl}/oauth/authorize?response_type=code&client_id=test-client&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback/evil')}&code_challenge=${challenge}&code_challenge_method=S256`, { redirect: 'manual' });
    assert.equal(prefix.status, 400, 'prefix-extension of a registered uri refused — exact match is exact');

    // 2. PKCE mandatory: absent challenge refused
    const noPkce = await fetch(`${baseUrl}/oauth/authorize?response_type=code&client_id=test-client&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}`, { redirect: 'manual' });
    assert.ok((noPkce.headers.get('location') || '').includes('error=invalid_request'), 'absent PKCE challenge refused through redirect error');
    // plain method refused — S256 only
    const plain = await fetch(`${baseUrl}/oauth/authorize?response_type=code&client_id=test-client&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=plain`, { redirect: 'manual' });
    assert.ok((plain.headers.get('location') || '').includes('error=invalid_request'), 'plain PKCE method refused — S256 mandatory');

    // 3. implicit grant structurally absent
    const implicit = await fetch(`${baseUrl}/oauth/authorize?response_type=token&client_id=test-client&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${challenge}&code_challenge_method=S256`, { redirect: 'manual' });
    assert.ok((implicit.headers.get('location') || '').includes('unsupported_response_type'), 'implicit grant refused — OAuth 2.1 exact');

    // 3b. open redirector through the return path refused — absolute and protocol-relative
    //     back targets never redirect, they are error pages
    const evilBack = await post(`${baseUrl}/oauth/login`, { username: 'operator', passphrase: 'test-pass', back: encodeURIComponent('https://evil.example/phish') });
    assert.equal(evilBack.status, 400, 'absolute-url return path refused — no redirect issued');
    assert.equal(evilBack.headers.get('location'), null, 'no location header on the refused return path');
    const protoRel = await post(`${baseUrl}/oauth/login`, { username: 'operator', passphrase: 'test-pass', back: encodeURIComponent('//evil.example/phish') });
    assert.equal(protoRel.status, 400, 'protocol-relative return path refused exactly — the //host shape is absolute in disguise');
    assert.equal(protoRel.headers.get('location'), null, 'no redirect on the protocol-relative shape either');

    // 4. the honest dance: login → consent → code
    const authUrl = `${baseUrl}/oauth/authorize?${authq}&scope=profile&state=xyz`;
    const loginPage = await fetch(authUrl, { redirect: 'manual' });
    assert.ok((await loginPage.text()).includes('Sign in to authorize'), 'login form renders before consent');
    const back = authUrl.replace(baseUrl, '');
    const login = await post(`${baseUrl}/oauth/login`, { username: 'operator', passphrase: 'test-pass', back: encodeURIComponent(back) });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie.startsWith('uas_oauth_session='), 'session issued on real authentication');
    // wrong passphrase never issues
    const badLogin = await post(`${baseUrl}/oauth/login`, { username: 'operator', passphrase: 'wrong', back: encodeURIComponent(back) });
    assert.equal(badLogin.status, 403, 'wrong passphrase refused honestly');
    const decision = await post(`${baseUrl}/oauth/decision`, { back: encodeURIComponent(back), approve: 'yes', decision: 'approve' }, { cookie });
    const loc = decision.headers.get('location') || '';
    const cbUrl = new URL(loc);
    const code = cbUrl.searchParams.get('code');
    assert.ok(code, 'authorization code issued on approval');
    assert.equal(cbUrl.searchParams.get('state'), 'xyz', 'state round-trips exactly');
    // denial path honest
    const deny = await post(`${baseUrl}/oauth/decision`, { back: encodeURIComponent(back), decision: 'deny' }, { cookie });
    assert.ok((deny.headers.get('location') || '').includes('error=access_denied'), 'denial redirects with access_denied exactly');

    // 5. wrong verifier — invalid_grant, no tokens
    const badExch = await post(`${baseUrl}/oauth/token`, { grant_type: 'authorization_code', code, redirect_uri: 'http://127.0.0.1:9999/callback', client_id: 'test-client', code_verifier: 'wrong' });
    assert.equal(badExch.status, 400, 'wrong verifier refused');
    assert.equal((await badExch.json()).error, 'invalid_grant', 'error code exact');

    // 6. correct exchange — tokens, userinfo, expiry honest
    const exch = await post(`${baseUrl}/oauth/token`, { grant_type: 'authorization_code', code, redirect_uri: 'http://127.0.0.1:9999/callback', client_id: 'test-client', code_verifier: verifier });
    assert.equal(exch.status, 200, 'correct verifier exchanges');
    const tokens = await exch.json();
    assert.ok(tokens.access_token && tokens.refresh_token, 'access+refresh issued');
    assert.equal(tokens.expires_in, 3600, 'expiry honest');
    const ui = await fetch(`${baseUrl}/oauth/userinfo`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
    assert.equal((await ui.json()).username, 'operator', 'userinfo identity exact');

    // 7. code replay — rejected AND the issued chain dies (theft mitigation)
    const replay = await post(`${baseUrl}/oauth/token`, { grant_type: 'authorization_code', code, redirect_uri: 'http://127.0.0.1:9999/callback', client_id: 'test-client', code_verifier: verifier });
    assert.equal(replay.status, 400, 'replayed code rejected');
    const afterReplay = await fetch(`${baseUrl}/oauth/userinfo`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
    assert.equal(afterReplay.status, 401, 'chain revoked on replay detection — RFC 6749 mitigation exact');

    // 8. refresh rotation: fresh dance, rotate, reuse-detection kills the chain
    const d2 = pkce();
    const auth2 = `${baseUrl}/oauth/authorize?response_type=code&client_id=test-client&redirect_uri=${encodeURIComponent('http://127.0.0.1:9999/callback')}&code_challenge=${d2.challenge}&code_challenge_method=S256&scope=profile`;
    const back2 = auth2.replace(baseUrl, '');
    const dec2 = await post(`${baseUrl}/oauth/decision`, { back: encodeURIComponent(back2), approve: 'yes', decision: 'approve' }, { cookie });
    const code2 = new URL(dec2.headers.get('location')).searchParams.get('code');
    const exch2 = await post(`${baseUrl}/oauth/token`, { grant_type: 'authorization_code', code: code2, redirect_uri: 'http://127.0.0.1:9999/callback', client_id: 'test-client', code_verifier: d2.verifier });
    const t2 = await exch2.json();
    const ref1 = await post(`${baseUrl}/oauth/token`, { grant_type: 'refresh_token', refresh_token: t2.refresh_token, client_id: 'test-client' });
    assert.equal(ref1.status, 200, 'refresh rotates');
    const t3 = await ref1.json();
    assert.notEqual(t3.refresh_token, t2.refresh_token, 'rotation issues a new refresh token');
    assert.notEqual(t3.access_token, t2.access_token, 'rotation issues a new access token');
    // reuse of the rotated-out token: chain dies entirely
    const reuse = await post(`${baseUrl}/oauth/token`, { grant_type: 'refresh_token', refresh_token: t2.refresh_token, client_id: 'test-client' });
    assert.equal(reuse.status, 400, 'rotated-out refresh token rejected');
    const afterReuse = await post(`${baseUrl}/oauth/token`, { grant_type: 'refresh_token', refresh_token: t3.refresh_token, client_id: 'test-client' });
    assert.equal(afterReuse.status, 400, 'the whole chain is dead after reuse detection — even the newest token');
  } finally {
    await srv.stop();
  }

  // ============ part 2: the engine — full lifecycle through the real frame ============
  const ctx = await createTestAgency({});
  try {
    const eng = new ProviderEngine({ store: ctx.agency.store, vault: ctx.agency.vault, ledger: ctx.agency.ledger, callbackBase: 'http://127.0.0.1:8790' });

    // 9. configuration honesty — unconfigured real-world provider refuses BEFORE any redirect
    await assert.rejects(() => eng.startSignIn('github'), /unconfigured/, 'github refuses honestly without a client id');
    assert.throws(() => eng.configureClientId('uas-local', 'whatever-value'), /self-configuring/, 'uas-local refuses manual configuration');
    assert.throws(() => eng.configureClientId('github', 'short'), /looks wrong/, 'implausible client ids refused');
    const cfg = eng.configureClientId('github', 'gh-client-id-real-shaped');
    assert.equal(cfg.configured, true, 'owner client id configures honestly');
    const ghDef = eng.listProviders().find((p) => p.id === 'github');
    assert.equal(ghDef.configured, true, 'list reflects configuration truth');

    // 10. the complete dance through the engine — real HTTP end to end
    const start = await eng.startSignIn('uas-local', { accountSetup: { username: 'operator', passphrase: 'crown-pass' } });
    assert.ok(start.authorizeUrl.includes('code_challenge='), 'authorize url carries the PKCE challenge');
    assert.ok(!start.authorizeUrl.includes('verifier'), 'the verifier never leaves the engine — the core PKCE property');
    const base = eng.oauthServer ? `http://127.0.0.1:${eng.oauthServer.port}` : null;
    const backB = start.authorizeUrl.replace(base, '');
    const loginB = await post(`${base}/oauth/login`, { username: 'operator', passphrase: 'crown-pass', back: encodeURIComponent(backB) });
    const cookieB = (loginB.headers.get('set-cookie') || '').split(';')[0];
    const decB = await post(`${base}/oauth/decision`, { back: encodeURIComponent(backB), approve: 'yes', decision: 'approve' }, { cookie: cookieB });
    const cbB = new URL(decB.headers.get('location'));
    const result = await eng.handleCallback({ state: cbB.searchParams.get('state'), code: cbB.searchParams.get('code') });
    assert.equal(result.username, 'operator', 'identity validated through userinfo at exchange time');
    assert.equal(result.refreshable, true, 'refresh path present');

    // 11. vault sealing — ciphertext at rest, plaintext structurally absent from storage
    const row = ctx.agency.store.get('SELECT * FROM vault_secrets WHERE id = ?', 'provider-token-uas-local');
    assert.ok(row, 'token record in the vault');
    assert.ok(row.ciphertext && row.iv && row.tag, 'AES-256-GCM envelope complete');
    const dbBytes = JSON.stringify(row);
    assert.ok(!dbBytes.includes('access_token'), 'plaintext keys absent from stored row');
    // the ciphertext itself never base64-decodes to anything containing the token structure
    const decoded = Buffer.from(row.ciphertext, 'base64').toString('latin1');
    assert.ok(!decoded.includes('access_token') && !decoded.includes('refresh_token'), 'ciphertext is opaque — encryption real, not encoding');

    // 12. status derivation — never a stored claim
    const st = eng.status('uas-local');
    assert.equal(st.state, 'signed-in', 'signed-in derived');
    assert.equal(st.username, 'operator', 'username surfaces');
    assert.ok(st.expiresInSeconds > 3500, 'expiry derived honestly');
    // signed-out provider derives absence honestly
    assert.equal(eng.status('spotify').state, 'signed-out', 'absence honest');

    // 13. refresh through the engine — rotation real, vault updated
    const before = eng.vault.get('provider-token-uas-local').secret.access_token;
    await eng.refresh('uas-local');
    const after = eng.vault.get('provider-token-uas-local').secret.access_token;
    assert.notEqual(after, before, 'engine refresh rotates the sealed token');

    // 14. callback state binding — unknown state rejected exactly (replay/stale-tab protection)
    await assert.rejects(() => eng.handleCallback({ state: 'nonexistent-state', code: 'x' }), /unknown or expired/, 'unknown callback state rejected');
    // 14b. state expiry is real — a pending state older than the 10-minute window is dead,
    //      even with a valid-looking code (the window exists in the error text, so it exists in fact)
    const stale = await eng.startSignIn('uas-local');
    const staleState = new URL(stale.authorizeUrl).searchParams.get('state');
    eng.pending.get(staleState).createdAt = Date.now() - 11 * 60 * 1000;
    await assert.rejects(() => eng.handleCallback({ state: staleState, code: 'any-code' }), /expired/, 'stale state rejected as expired exactly');
    assert.ok(!eng.pending.has(staleState), 'expired state consumed — no reuse window');

    // 15. sign-out — revocation best-effort + vault deletion + honest no-op
    const out = await eng.signOut('uas-local');
    assert.equal(out.signedOut, true, 'sign-out completes');
    assert.equal(eng.status('uas-local').state, 'signed-out', 'status flips derived-honest');
    assert.equal(ctx.agency.store.get('SELECT id FROM vault_secrets WHERE id = ?', 'provider-token-uas-local'), undefined, 'vault entry deleted');
    const noop = await eng.signOut('uas-local');
    assert.equal(noop.signedOut, false, 'second sign-out is an honest no-op, not an error or a fake success');

    // 16. persistence honesty — accounts and client registrations survive a server restart
    //     (scrypt hashes only, never plaintext); short-lived tokens honestly do not.
    await eng.stopLocalProvider();
    await eng.ensureLocalProvider();
    const srv2 = eng.oauthServer;
    assert.ok(srv2.clients.has('uas-ide'), 'self-registration survives restart through hydration');
    assert.ok([...srv2.accounts.values()].some((a) => a.username === 'operator'), 'accounts survive restart — scrypt hashes persisted, never plaintext');
    const kvAccounts = ctx.agency.store.kvGet('oauth_accounts', []);
    assert.ok(kvAccounts.length >= 1, 'account records in the kv store');
    assert.ok(!JSON.stringify(kvAccounts).includes('crown-pass'), 'plaintext passphrases structurally absent from persisted records');
    // authentication must work against the hydrated hash — a restart does not strand the operator
    const d3 = pkce();
    const base3 = `http://127.0.0.1:${srv2.port}`;
    const auth3 = `${base3}/oauth/authorize?response_type=code&client_id=uas-ide&redirect_uri=${encodeURIComponent(eng.callbackBase + '/api/providers/callback')}&code_challenge=${d3.challenge}&code_challenge_method=S256&scope=profile`;
    const back3 = auth3.replace(base3, '');
    const login3 = await post(`${base3}/oauth/login`, { username: 'operator', passphrase: 'crown-pass', back: encodeURIComponent(back3) });
    assert.ok((login3.headers.get('set-cookie') || '').startsWith('uas_oauth_session='), 'authentication works against the hydrated hash after restart');

    await eng.stopLocalProvider();
  } finally {
    await ctx.cleanup();
  }
});
