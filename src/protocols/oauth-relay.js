// MCP OAuth 2.0 + PKCE Authorization Relay (Devin McpAuthorizationRelay & Kwant OAuth2 parity).
import crypto from 'node:crypto';
import { newId, nowIso } from '../core/util.js';

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generatePkce() {
  const codeVerifier = base64Url(crypto.randomBytes(32));
  const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

export function buildClientMetadata({
  clientId = 'http://127.0.0.1:8790/api/mcp/oauth/client.json',
  clientName = 'Unified Agentic System MCP Client',
  redirectUri = 'http://127.0.0.1:8790/api/mcp/oauth/callback',
  scope = 'mcp:tools mcp:resources',
} = {}) {
  return {
    client_id: clientId,
    client_name: clientName,
    redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope,
  };
}

export class McpAuthorizationRelay {
  constructor({ store = null, ledger = null, redirectUri = 'http://127.0.0.1:8790/api/mcp/oauth/callback' } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.redirectUri = redirectUri;
    this.pending = new Map(); // state -> { state, serverName, codeVerifier, codeChallenge, redirectUri, clientId, tokenEndpoint, scope, createdAt }
    this.tokens = new Map(); // serverName -> { access_token, refresh_token, token_type, expires_at, scope }
  }

  clientMetadata(overrides = {}) {
    return buildClientMetadata({ redirectUri: this.redirectUri, ...overrides });
  }

  startAuthorization({
    serverName,
    authorizationEndpoint,
    tokenEndpoint,
    clientId = 'uas-mcp-client',
    redirectUri = this.redirectUri,
    scope = 'mcp:tools mcp:resources',
  }) {
    const state = newId('oauth');
    const pkce = generatePkce();
    const record = {
      state,
      serverName,
      authorizationEndpoint,
      tokenEndpoint,
      clientId,
      redirectUri,
      scope,
      ...pkce,
      createdAt: nowIso(),
    };
    this.pending.set(state, record);
    const u = new URL(authorizationEndpoint);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('scope', scope);
    u.searchParams.set('state', state);
    u.searchParams.set('code_challenge', pkce.codeChallenge);
    u.searchParams.set('code_challenge_method', 'S256');
    this.ledger?.append('mcp.oauth.start', { serverName, state }, 'oauth');
    return { state, authorizeUrl: u.href, codeChallenge: pkce.codeChallenge };
  }

  async handleCallback({ state, code }) {
    const rec = this.pending.get(state);
    if (!rec) throw new Error(`Unknown or expired OAuth state: ${state}`);
    this.pending.delete(state);

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code),
      redirect_uri: rec.redirectUri,
      client_id: rec.clientId,
      code_verifier: rec.codeVerifier,
    });
    const res = await fetch(rec.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error_description || data.error || `Token exchange HTTP ${res.status}`);

    const tokenEntry = {
      ...data,
      serverName: rec.serverName,
      obtainedAt: Date.now(),
      expiresAt: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : null,
    };
    this.tokens.set(rec.serverName, tokenEntry);
    this.store?.kvSet?.(`mcp_oauth:${rec.serverName}`, tokenEntry);
    this.ledger?.append('mcp.oauth.token', { serverName: rec.serverName, scope: data.scope || rec.scope }, 'oauth');
    return tokenEntry;
  }

  getToken(serverName) {
    if (this.tokens.has(serverName)) return this.tokens.get(serverName);
    const saved = this.store?.kvGet?.(`mcp_oauth:${serverName}`);
    if (saved) {
      this.tokens.set(serverName, saved);
      return saved;
    }
    return null;
  }
}
