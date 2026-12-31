// Spec-exact OAuth2 authorization server (RFC 6749 + RFC 7636 PKCE + OAuth 2.1 security
// requirements): authorization_code grant with mandatory S256 PKCE, refresh token rotation,
// exact redirect_uri matching, single-use codes, honest expiry. The plain PKCE method and
// implicit grant are structurally absent — OAuth 2.1 removes them, so they are not
// implemented, never merely discouraged.
//
// This server exists for two honest purposes, both disclosed everywhere:
//   1. the owner hosts OAuth for their own apps/services in-app — the objective's
//      "host servers in-app" applied to identity itself;
//   2. it is the spec-real crown target for the provider sign-in frame: the full sign-in
//      dance is proven end-to-end against a real authorization server implementing the
//      specification exactly — no mock anywhere in the path.
//
// Security invariants enforced structurally, every one test-enforced:
//   - redirect_uri compared by EXACT STRING EQUALITY against the client registration —
//     never prefix/pattern matching (the classic open-redirector hole, refused by construction)
//   - PKCE S256 mandatory: absent challenge, plain method, or unknown method all refuse
//   - authorization codes are single-use — replay of a consumed code is rejected AND
//     revokes the token chain it was issued into (RFC 6749 §4.1.2 attack-mitigation behavior)
//   - code/verifier/secret comparison is constant-time where secrets are compared
//   - codes expire in 5 minutes; access tokens honest-expire; refresh tokens rotate —
//     a reused rotated-out refresh token invalidates the whole chain (theft detection)
import crypto from 'node:crypto';
import http from 'node:http';
import { newId, nowIso, sha256, timingSafeEqualStr } from '../core/util.js';

function base64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function scryptHash(passphrase, salt = null) {
  const saltBuf = salt ? Buffer.from(salt, 'hex') : crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(passphrase), saltBuf, 32, { N: 16384, r: 8, p: 1 });
  return { salt: saltBuf.toString('hex'), hash: hash.toString('hex') };
}

function verifyScrypt(passphrase, saltHex, expectedHex) {
  const { hash } = scryptHash(passphrase, saltHex);
  return timingSafeEqualStr(hash, expectedHex);
}

export class OAuthProviderServer {
  constructor({ store = null, ledger = null, bus = null, issuer = 'uas-oauth' } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.issuer = issuer;
    this.server = null;
    this.port = 0;
    // in-memory runtime state — codes and tokens are short-lived protocol state, never
    // persisted; client registrations and accounts persist through the store when present
    this.codes = new Map(); // code -> { clientId, redirectUri, scope, codeChallenge, accountId, expiresAt, used }
    this.accessTokens = new Map(); // token -> { clientId, accountId, scope, expiresAt, chainId }
    this.refreshTokens = new Map(); // token -> { clientId, accountId, scope, chainId, rotation }
    this.sessions = new Map(); // session token -> { accountId, expiresAt }
    this.clients = new Map(); // clientId -> { clientId, redirectUris, secretHash?, name, created }
    this.accounts = new Map(); // accountId -> { accountId, username, salt, hash, created }
  }

  // ---------- registration (operator-guarded at the route layer, never unauthenticated) ----------

  registerClient({ clientId = null, redirectUris, name = 'unnamed client', secret = null }) {
    if (!Array.isArray(redirectUris) || !redirectUris.length) throw new Error('client registration requires redirectUris — exact-match validation is impossible without them');
    for (const uri of redirectUris) {
      const u = new URL(uri); // throws on malformed — fail-closed
      if (!u.protocol.startsWith('http')) throw new Error(`redirect uri scheme must be http(s): ${uri}`);
    }
    const id = clientId || `client-${base64Url(crypto.randomBytes(9))}`;
    if (this.clients.has(id)) throw new Error(`client id already registered: ${id}`);
    const record = {
      clientId: id,
      redirectUris: redirectUris.map(String),
      name: String(name),
      secretHash: secret ? scryptHash(secret) : null,
      created: nowIso(),
    };
    this.clients.set(id, record);
    this.#persistClients();
    this.ledger?.append('oauth.client.registered', { clientId: id, name: record.name, confidential: Boolean(secret) }, 'oauth');
    return { clientId: id, name: record.name, redirectUris: record.redirectUris, public: !secret };
  }

  createAccount({ username, passphrase }) {
    if (!username || !passphrase) throw new Error('username and passphrase both required — accounts are real or absent');
    if ([...this.accounts.values()].some((a) => a.username === username)) throw new Error(`account exists: ${username}`);
    const { salt, hash } = scryptHash(passphrase);
    const accountId = newId('acct');
    this.accounts.set(accountId, { accountId, username, salt, hash, created: nowIso() });
    this.#persistAccounts();
    this.ledger?.append('oauth.account.created', { accountId, username }, 'oauth');
    return { accountId, username };
  }

  // ---------- protocol endpoints ----------

  #json(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  #oauthError(res, status, error, description) {
    this.#json(res, status, { error, ...(description ? { error_description: description } : {}) });
  }

  #html(res, status, body) {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  }

  async #handleAuthorize(req, res, u) {
    // RFC 6749 §3.1 + RFC 7636: validate everything before any user interaction
    const responseType = u.searchParams.get('response_type');
    const clientId = u.searchParams.get('client_id');
    const redirectUri = u.searchParams.get('redirect_uri');
    const scope = u.searchParams.get('scope') || '';
    const state = u.searchParams.get('state');
    const challenge = u.searchParams.get('code_challenge');
    const method = u.searchParams.get('code_challenge_method');

    const client = clientId ? this.clients.get(clientId) : null;
    if (!client) {
      this.#html(res, 400, '<h1>invalid client</h1><p>unknown client_id — the authorization request cannot proceed</p>');
      return;
    }
    // exact-string redirect validation happens BEFORE any redirect is ever issued —
    // an unregistered redirect target is an error page here, never a redirect with a code
    if (!redirectUri || !client.redirectUris.some((r) => r === redirectUri)) {
      this.#html(res, 400, '<h1>invalid redirect_uri</h1><p>the redirect uri does not exactly match any registered uri — exact-match validation refuses</p>');
      return;
    }
    const redirectError = (error, description) => {
      const target = new URL(redirectUri);
      target.searchParams.set('error', error);
      if (description) target.searchParams.set('error_description', description);
      if (state) target.searchParams.set('state', state);
      res.writeHead(302, { location: target.href });
      res.end();
    };
    if (responseType !== 'code') {
      redirectError('unsupported_response_type', 'only response_type=code exists — the implicit grant is structurally absent (OAuth 2.1)');
      return;
    }
    if (!challenge || method !== 'S256') {
      redirectError('invalid_request', 'PKCE S256 is mandatory — plain and absent challenges are refused (OAuth 2.1)');
      return;
    }
    // consent screen — the resource owner's real decision point. login form when no session.
    const sessionToken = (req.headers.cookie || '').match(/uas_oauth_session=([^;]+)/)?.[1];
    const session = sessionToken ? this.sessions.get(sessionToken) : null;
    const account = session && session.expiresAt > Date.now() ? this.accounts.get(session.accountId) : null;
    if (!account) {
      // render login form posting back into this same authorize URL — real authentication
      const back = u.href.replace(/^https?:\/\/[^/]+/, '');
      this.#html(res, 200, `<!doctype html><html><head><title>sign in — uas oauth</title><style>body{font-family:system-ui;max-width:420px;margin:64px auto;padding:0 16px}input,button{width:100%;padding:8px;margin:6px 0;font-size:15px}h1{font-size:20px}</style></head><body>
        <h1>Sign in to authorize <strong>${client.name.replace(/[<>&"]/g, '')}</strong></h1>
        <form method="post" action="/oauth/login">
          <input type="hidden" name="back" value="${encodeURIComponent(back)}">
          <input name="username" placeholder="username" autocomplete="username" required>
          <input name="passphrase" type="password" placeholder="passphrase" autocomplete="current-password" required>
          <button type="submit">Sign in</button>
        </form>
        <p style="color:#666;font-size:13px">self-hosted oauth — accounts live in this server, nowhere else</p>
      </body></html>`);
      return;
    }
    // signed in — the consent decision page
    const scopeRows = scope ? scope.split(/\s+/).filter(Boolean).map((s) => `<li>${s.replace(/[<>&"]/g, '')}</li>`).join('') : '<li>(no scopes requested — identity only)</li>';
    const back = u.href.replace(/^https?:\/\/[^/]+/, '');
    this.#html(res, 200, `<!doctype html><html><head><title>authorize — uas oauth</title><style>body{font-family:system-ui;max-width:420px;margin:64px auto;padding:0 16px}button{padding:10px 18px;font-size:15px;margin-right:8px}</style></head><body>
      <h1>Authorize <strong>${client.name.replace(/[<>&"]/g, '')}</strong>?</h1>
      <p>signed in as <strong>${account.username.replace(/[<>&"]/g, '')}</strong></p>
      <p>the application requests:</p><ul>${scopeRows}</ul>
      <form method="post" action="/oauth/decision" style="display:inline">
        <input type="hidden" name="back" value="${encodeURIComponent(back)}">
        <input type="hidden" name="approve" value="yes">
        <button type="submit" name="decision" value="approve">Approve</button>
        <button type="submit" name="decision" value="deny" formnovalidate>Deny</button>
      </form>
    </body></html>`);
  }

  async #readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks).toString('utf8');
  }

  // the back parameter round-trips the authorize url through form posts — it must stay a
  // same-origin relative reference. anything else (absolute urls, protocol-relative //host)
  // is an open-redirector shape and refused before any redirect is issued.
  #safeBack(raw) {
    const back = decodeURIComponent(raw || '');
    if (!back.startsWith('/') || back.startsWith('//')) return null;
    return back;
  }

  async #handleLogin(req, res) {
    const params = new URLSearchParams(await this.#readBody(req));
    const username = params.get('username') || '';
    const passphrase = params.get('passphrase') || '';
    const back = this.#safeBack(params.get('back'));
    if (!back) {
      this.#html(res, 400, '<h1>invalid return path</h1><p>the return target is not a same-origin relative reference — the redirect is refused, not followed</p>');
      return;
    }
    const account = [...this.accounts.values()].find((a) => a.username === username);
    if (!account || !verifyScrypt(passphrase, account.salt, account.hash)) {
      this.#html(res, 403, '<h1>sign-in failed</h1><p>unknown account or wrong passphrase — nothing was issued</p>');
      return;
    }
    const token = base64Url(crypto.randomBytes(24));
    this.sessions.set(token, { accountId: account.accountId, expiresAt: Date.now() + 3600_000 });
    this.ledger?.append('oauth.session.login', { accountId: account.accountId, username }, 'oauth');
    res.writeHead(302, { location: back, 'set-cookie': `uas_oauth_session=${token}; Path=/; HttpOnly; SameSite=Lax` });
    res.end();
  }

  async #handleDecision(req, res) {
    const params = new URLSearchParams(await this.#readBody(req));
    const back = this.#safeBack(params.get('back'));
    if (!back) {
      this.#html(res, 400, '<h1>invalid decision request</h1>');
      return;
    }
    const decision = params.get('decision');
    const u = new URL(back, 'http://localhost');
    const sessionToken = (req.headers.cookie || '').match(/uas_oauth_session=([^;]+)/)?.[1];
    const session = sessionToken ? this.sessions.get(sessionToken) : null;
    const account = session && session.expiresAt > Date.now() ? this.accounts.get(session.accountId) : null;
    const redirectUri = u.searchParams.get('redirect_uri') || '';
    const state = u.searchParams.get('state');
    const respond = (mutate) => {
      const target = new URL(redirectUri);
      mutate(target);
      if (state) target.searchParams.set('state', state);
      res.writeHead(302, { location: target.href });
      res.end();
    };
    const client = this.clients.get(u.searchParams.get('client_id') || '');
    if (!account || !client || !client.redirectUris.some((r) => r === redirectUri)) {
      this.#html(res, 400, '<h1>invalid decision request</h1>');
      return;
    }
    if (decision !== 'approve') {
      respond((t) => { t.searchParams.set('error', 'access_denied'); t.searchParams.set('error_description', 'the resource owner denied the request'); });
      return;
    }
    // issue the authorization code — single-use, 5-minute expiry, PKCE-bound
    const code = base64Url(crypto.randomBytes(24));
    this.codes.set(code, {
      clientId: client.clientId,
      redirectUri,
      scope: u.searchParams.get('scope') || '',
      codeChallenge: u.searchParams.get('code_challenge'),
      accountId: account.accountId,
      expiresAt: Date.now() + 300_000,
      used: false,
      chainId: newId('chain'),
    });
    this.ledger?.append('oauth.code.issued', { clientId: client.clientId, accountId: account.accountId }, 'oauth');
    respond((t) => { t.searchParams.set('code', code); });
  }

  async #handleToken(req, res) {
    if ((req.headers['content-type'] || '').indexOf('application/x-www-form-urlencoded') !== 0) {
      this.#oauthError(res, 400, 'invalid_request', 'token endpoint requires application/x-www-form-urlencoded exactly');
      return;
    }
    const params = new URLSearchParams(await this.#readBody(req));
    const grantType = params.get('grant_type');

    if (grantType === 'authorization_code') {
      const code = params.get('code') || '';
      const record = this.codes.get(code);
      if (!record) {
        this.#oauthError(res, 400, 'invalid_grant', 'unknown authorization code');
        return;
      }
      // replay detection: a consumed code presented again revokes the chain it was issued into
      if (record.used) {
        for (const [tok, meta] of [...this.accessTokens]) if (meta.chainId === record.chainId) this.accessTokens.delete(tok);
        for (const [tok, meta] of [...this.refreshTokens]) if (meta.chainId === record.chainId) this.refreshTokens.delete(tok);
        this.ledger?.append('oauth.code.replay_detected', { clientId: record.clientId }, 'oauth');
        this.#oauthError(res, 400, 'invalid_grant', 'authorization code already used — the issued token chain has been revoked (RFC 6749 §4.1.2)');
        return;
      }
      if (record.expiresAt < Date.now()) {
        this.codes.delete(code);
        this.#oauthError(res, 400, 'invalid_grant', 'authorization code expired — codes live 5 minutes exactly');
        return;
      }
      const client = this.clients.get(record.clientId);
      // client authentication: confidential clients present their secret; public clients
      // prove through PKCE alone — OAuth 2.1 exact
      const presentedId = params.get('client_id') || '';
      if (presentedId !== record.clientId) {
        this.#oauthError(res, 400, 'invalid_grant', 'client_id mismatch with the code issuance');
        return;
      }
      if (client?.secretHash) {
        const secret = params.get('client_secret') || '';
        if (!verifyScrypt(secret, client.secretHash.salt, client.secretHash.hash)) {
          this.#oauthError(res, 401, 'invalid_client', 'confidential client authentication failed');
          return;
        }
      }
      if (params.get('redirect_uri') !== record.redirectUri) {
        this.#oauthError(res, 400, 'invalid_grant', 'redirect_uri does not match the authorization request exactly');
        return;
      }
      // THE CORE PKCE VERIFICATION — constant-time comparison of the S256 digest
      const verifier = params.get('code_verifier') || '';
      const digest = base64Url(crypto.createHash('sha256').update(verifier).digest());
      if (!timingSafeEqualStr(digest, record.codeChallenge)) {
        this.ledger?.append('oauth.pkce.failed', { clientId: record.clientId }, 'oauth');
        this.#oauthError(res, 400, 'invalid_grant', 'PKCE verification failed — the verifier does not match the challenge');
        return;
      }
      record.used = true;
      const tokens = this.#issueTokens(record.clientId, record.accountId, record.scope, record.chainId);
      this.ledger?.append('oauth.token.issued', { clientId: record.clientId, accountId: record.accountId, scope: record.scope }, 'oauth');
      this.#json(res, 200, tokens);
      return;
    }

    if (grantType === 'refresh_token') {
      const presented = params.get('refresh_token') || '';
      const record = this.refreshTokens.get(presented);
      if (!record) {
        this.#oauthError(res, 400, 'invalid_grant', 'unknown refresh token');
        return;
      }
      if (record.rotatedOut) {
        // theft detection per RFC 6749 §10.4: a rotated-out token presented again kills the chain
        for (const [tok, meta] of [...this.accessTokens]) if (meta.chainId === record.chainId) this.accessTokens.delete(tok);
        for (const [tok, meta] of [...this.refreshTokens]) if (meta.chainId === record.chainId) this.refreshTokens.delete(tok);
        this.ledger?.append('oauth.refresh.reuse_detected', { clientId: record.clientId }, 'oauth');
        this.#oauthError(res, 400, 'invalid_grant', 'refresh token reuse detected — the entire chain has been revoked');
        return;
      }
      // rotation: the old token dies with this use, a fresh chain link is issued
      record.rotatedOut = true;
      const tokens = this.#issueTokens(record.clientId, record.accountId, record.scope, record.chainId);
      this.ledger?.append('oauth.token.refreshed', { clientId: record.clientId, accountId: record.accountId }, 'oauth');
      this.#json(res, 200, tokens);
      return;
    }

    this.#oauthError(res, 400, 'unsupported_grant_type', 'authorization_code and refresh_token exist — nothing else');
  }

  #issueTokens(clientId, accountId, scope, chainId) {
    const accessToken = base64Url(crypto.randomBytes(24));
    const refreshToken = base64Url(crypto.randomBytes(24));
    const expiresIn = 3600;
    this.accessTokens.set(accessToken, { clientId, accountId, scope, expiresAt: Date.now() + expiresIn * 1000, chainId });
    this.refreshTokens.set(refreshToken, { clientId, accountId, scope, chainId, rotatedOut: false });
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: expiresIn,
      refresh_token: refreshToken,
      scope,
    };
  }

  async #handleUserinfo(req, res) {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const record = token ? this.accessTokens.get(token) : null;
    if (!record) {
      this.#oauthError(res, 401, 'invalid_token', 'unknown access token');
      return;
    }
    if (record.expiresAt < Date.now()) {
      this.#oauthError(res, 401, 'invalid_token', 'access token expired — expiry is honest, refresh or sign in again');
      return;
    }
    const account = this.accounts.get(record.accountId);
    this.#json(res, 200, {
      sub: record.accountId,
      username: account?.username,
      scope: record.scope,
      client_id: record.clientId,
      issuer: this.issuer,
    });
  }

  async #handleRevoke(req, res) {
    const params = new URLSearchParams(await this.#readBody(req));
    const token = params.get('token') || '';
    let revoked = false;
    if (this.accessTokens.delete(token)) revoked = true;
    if (this.refreshTokens.delete(token)) revoked = true;
    if (revoked) this.ledger?.append('oauth.token.revoked', {}, 'oauth');
    // RFC 7009: the response is 200 whether the token existed or not — no oracle
    this.#json(res, 200, {});
  }

  // accounts and client registrations persist through the store — both contain only
  // scrypt hashes, never plaintext credentials, so at-rest storage is safe by construction.
  // short-lived protocol state (codes, tokens, sessions) is deliberately memory-only:
  // persisting bearer tokens at rest would break the vault-seal principle, so server-side
  // sessions honestly do not survive a restart — the operator signs in again.
  #hydrate() {
    if (!this.store?.kvGet) return;
    const clients = this.store.kvGet('oauth_clients', []);
    for (const record of clients) {
      if (record?.clientId && Array.isArray(record.redirectUris) && !this.clients.has(record.clientId)) {
        this.clients.set(record.clientId, record);
      }
    }
    const accounts = this.store.kvGet('oauth_accounts', []);
    for (const record of accounts) {
      if (record?.accountId && record?.username && record?.hash && !this.accounts.has(record.accountId)) {
        this.accounts.set(record.accountId, record);
      }
    }
  }

  #persistClients() {
    this.store?.kvSet?.('oauth_clients', [...this.clients.values()]);
  }

  #persistAccounts() {
    this.store?.kvSet?.('oauth_accounts', [...this.accounts.values()]);
  }

  async start({ port = 0 } = {}) {
    this.#hydrate();
    this.server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://localhost');
      const route = async () => {
        if (u.pathname === '/oauth/authorize' && req.method === 'GET') return this.#handleAuthorize(req, res, u);
        if (u.pathname === '/oauth/login' && req.method === 'POST') return this.#handleLogin(req, res);
        if (u.pathname === '/oauth/decision' && req.method === 'POST') return this.#handleDecision(req, res);
        if (u.pathname === '/oauth/token' && req.method === 'POST') return this.#handleToken(req, res);
        if (u.pathname === '/oauth/userinfo' && req.method === 'GET') return this.#handleUserinfo(req, res);
        if (u.pathname === '/oauth/revoke' && req.method === 'POST') return this.#handleRevoke(req, res);
        if (u.pathname === '/.well-known/oauth-authorization-server' && req.method === 'GET') {
          const base = `http://127.0.0.1:${this.port}`;
          return this.#json(res, 200, {
            issuer: base,
            authorization_endpoint: `${base}/oauth/authorize`,
            token_endpoint: `${base}/oauth/token`,
            userinfo_endpoint: `${base}/oauth/userinfo`,
            revocation_endpoint: `${base}/oauth/revoke`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
          });
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      };
      route().catch((e) => {
        try { this.#oauthError(res, 500, 'server_error', e.message); } catch { /* response already ended */ }
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', resolve);
    });
    this.port = this.server.address().port;
    return { port: this.port, baseUrl: `http://127.0.0.1:${this.port}` };
  }

  async stop() {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    this.server.closeIdleConnections?.();
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
  }

  capabilities() {
    return {
      what: 'spec-exact OAuth2 authorization server: authorization_code + mandatory S256 PKCE + refresh rotation, exact redirect matching, single-use codes, consent through real pages',
      boundary: 'loopback only — accounts and clients are local to this server; real-world identity providers are never proxied or impersonated',
      grants: 'authorization_code and refresh_token only — implicit and password grants structurally absent (OAuth 2.1)',
      honesty: 'proves the sign-in frame against the specification itself; real-world providers still need owner-registered client ids — disclosed, never hidden',
    };
  }
}
