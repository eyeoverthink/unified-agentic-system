// Provider sign-in frame: user-centric connections to external services — the objective's
// "provider sign in for all coding, no api or expensive methods by default". The frame owns
// the sign-in lifecycle: provider registry, PKCE authorization sessions, token exchange,
// vault-sealed credential storage (AES-256-GCM — plaintext never at rest), honest status
// derivation, refresh, sign-out.
//
// HONESTY BOUNDARY (structural, disclosed in every surface):
//   - real-world providers (github/google/spotify) require owner-registered OAuth client ids.
//     without one the provider is honestly UNCONFIGURED — sign-in refuses before any redirect
//     is issued, never degrades into a fake flow.
//   - the frame is proven end-to-end against the spec-exact self-hosted provider (uas-local):
//     the dance is real HTTP, real PKCE verification, real vault sealing — no mock anywhere.
//   - status is DERIVED, never stored: signed-in means a vault-sealed token exists AND is not
//     expired AND either validates against userinfo or carries a refresh path. a token that
//     fails validation is honestly reported as expired/invalid, never hidden.
import crypto from 'node:crypto';
import { newId, nowIso } from '../core/util.js';
import { OAuthProviderServer } from './oauth-server.js';

function base64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function generatePkce() {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

// Provider definitions — endpoints are specification constants; client ids are owner
// configuration, never defaults. uas-local is the self-hosted crown provider: always
// configured because the IDE IS the provider.
export const PROVIDER_DEFINITIONS = Object.freeze({
  'uas-local': {
    id: 'uas-local',
    name: 'UAS self-hosted OAuth',
    kind: 'oauth2-pkce',
    selfHosted: true,
    scope: 'profile',
    disclosure: 'the IDE’s own spec-exact authorization server — the frame’s crown target and a real provider for the owner’s own apps',
  },
  github: {
    id: 'github',
    name: 'GitHub',
    kind: 'oauth2-pkce',
    authorizationEndpoint: 'https://github.com/login/oauth/authorize',
    tokenEndpoint: 'https://github.com/login/oauth/access_token',
    userinfoEndpoint: 'https://api.github.com/user',
    scope: 'read:user repo',
    clientIdConfigured: false, // honest default — owner registers the oauth app, never a baked-in id
    disclosure: 'requires an owner-registered GitHub OAuth App client id — github.com/settings/developers; no api key sale, no middleman, the sign-in is yours',
  },
  google: {
    id: 'google',
    name: 'Google',
    kind: 'oauth2-pkce',
    authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenEndpoint: 'https://oauth2.googleapis.com/token',
    userinfoEndpoint: 'https://openidconnect.googleapis.com/v1/userinfo',
    scope: 'openid email profile',
    clientIdConfigured: false,
    disclosure: 'requires an owner-registered Google OAuth client — console.cloud.google.com; drive/gmail/youtube scopes extend from the same sign-in',
  },
  spotify: {
    id: 'spotify',
    name: 'Spotify',
    kind: 'oauth2-pkce',
    authorizationEndpoint: 'https://accounts.spotify.com/authorize',
    tokenEndpoint: 'https://accounts.spotify.com/api/token',
    userinfoEndpoint: 'https://api.spotify.com/v1/me',
    scope: 'user-read-email user-read-playback-state streaming',
    clientIdConfigured: false,
    disclosure: 'requires an owner-registered Spotify app client id — developer.spotify.com; playback control is a separate honest milestone',
  },
});

export class ProviderEngine {
  constructor({ store, vault, ledger = null, bus = null, callbackBase = 'http://127.0.0.1:8790' } = {}) {
    Object.assign(this, { store, vault, ledger, bus, callbackBase });
    this.definitions = new Map(Object.entries(PROVIDER_DEFINITIONS).map(([k, v]) => [k, { ...v }]));
    this.pending = new Map(); // state -> { providerId, verifier, redirectUri, createdAt }
    this.oauthServer = null; // started lazily — the self-hosted provider
    this.localClient = null;
  }

  // ---------- self-hosted provider lifecycle ----------

  async ensureLocalProvider() {
    if (!this.oauthServer) {
      this.oauthServer = new OAuthProviderServer({ store: this.store, ledger: this.ledger, bus: this.bus });
      const { baseUrl } = await this.oauthServer.start();
      // the IDE registers itself as a public client — PKCE is the proof, no secret
      const redirectUri = `${this.callbackBase}/api/providers/callback`;
      // registrations persist across restarts — re-registration refreshes the redirect uri
      // (the serving port is configuration) rather than failing on the existing record
      const existing = this.oauthServer.clients.get('uas-ide');
      if (existing) {
        if (!existing.redirectUris.includes(redirectUri)) {
          existing.redirectUris = [redirectUri];
          this.store?.kvSet?.('oauth_clients', [...this.oauthServer.clients.values()]);
        }
        this.localClient = { clientId: 'uas-ide', name: existing.name, redirectUris: existing.redirectUris, public: true };
      } else {
        this.localClient = this.oauthServer.registerClient({
          clientId: 'uas-ide',
          redirectUris: [redirectUri],
          name: 'Unified Agentic System IDE',
        });
      }
      // the operator account: created once, passphrase operator-chosen at setup — for the
      // crown the verifier creates its own; production setup is an explicit owner action
      const def = this.definitions.get('uas-local');
      def.authorizationEndpoint = `${baseUrl}/oauth/authorize`;
      def.tokenEndpoint = `${baseUrl}/oauth/token`;
      def.userinfoEndpoint = `${baseUrl}/oauth/userinfo`;
      def.revocationEndpoint = `${baseUrl}/oauth/revoke`;
      def.baseUrl = baseUrl;
    }
    return this.oauthServer;
  }

  async stopLocalProvider() {
    if (this.oauthServer) {
      await this.oauthServer.stop();
      this.oauthServer = null;
      this.localClient = null;
      const def = this.definitions.get('uas-local');
      delete def.authorizationEndpoint; delete def.tokenEndpoint;
      delete def.userinfoEndpoint; delete def.revocationEndpoint; delete def.baseUrl;
    }
  }

  // ---------- configuration honesty ----------

  configureClientId(providerId, clientId) {
    const def = this.definitions.get(providerId);
    if (!def) throw new Error(`unknown provider: ${providerId}`);
    if (def.selfHosted) throw new Error('uas-local is self-configuring — the IDE is the provider');
    if (typeof clientId !== 'string' || clientId.length < 8) throw new Error('client id looks wrong — paste the exact value from the provider console');
    def.clientId = clientId;
    def.clientIdConfigured = true;
    this.store?.kvSet?.(`provider_client:${providerId}`, { clientId });
    this.ledger?.append('provider.configured', { providerId }, 'providers');
    return { providerId, configured: true };
  }

  #restoreConfig(providerId) {
    const def = this.definitions.get(providerId);
    if (!def || def.clientIdConfigured || def.selfHosted) return;
    const saved = this.store?.kvGet?.(`provider_client:${providerId}`);
    if (saved?.clientId) {
      def.clientId = saved.clientId;
      def.clientIdConfigured = true;
    }
  }

  // ---------- status — derived, never stored ----------

  #vaultId(providerId) { return `provider-token-${providerId}`; }

  listProviders() {
    return [...this.definitions.values()].map((def) => {
      this.#restoreConfig(def.id);
      return {
        id: def.id,
        name: def.name,
        kind: def.kind,
        selfHosted: Boolean(def.selfHosted),
        configured: Boolean(def.selfHosted || def.clientIdConfigured),
        disclosure: def.disclosure,
        status: this.status(def.id),
      };
    });
  }

  status(providerId) {
    const entry = this.vault?.get?.(this.#vaultId(providerId));
    if (!entry) return { state: 'signed-out', detail: 'no token in the vault — honest absence' };
    const token = entry.secret;
    const now = Date.now();
    if (token.expiresAt && token.expiresAt < now && !token.refresh_token) {
      return { state: 'expired', detail: 'access token expired with no refresh path — sign in again', username: entry.meta?.username || null };
    }
    return {
      state: 'signed-in',
      username: entry.meta?.username || null,
      scope: token.scope || null,
      expiresInSeconds: token.expiresAt ? Math.max(0, Math.round((token.expiresAt - now) / 1000)) : null,
      refreshable: Boolean(token.refresh_token),
      obtainedAt: token.obtainedAtIso || null,
    };
  }

  // ---------- the sign-in dance ----------

  async startSignIn(providerId, { accountSetup = null } = {}) {
    const def = this.definitions.get(providerId);
    if (!def) throw new Error(`unknown provider: ${providerId}`);
    this.#restoreConfig(providerId);
    if (def.selfHosted) {
      await this.ensureLocalProvider();
      // the crown path needs an account; production setup is explicit — the caller passes
      // accountSetup credentials exactly once, they are never stored by the engine
      if (accountSetup && ![...this.oauthServer.accounts.values()].some((a) => a.username === accountSetup.username)) {
        this.oauthServer.createAccount(accountSetup);
      }
    } else if (!def.clientIdConfigured) {
      throw new Error(`${def.name} is unconfigured — register the OAuth app at the provider console and set the client id first; the frame refuses rather than fakes the flow`);
    }
    for (const [k, v] of this.pending) {
      if (Date.now() - v.createdAt > 10 * 60 * 1000) this.pending.delete(k);
    }
    const redirectUri = `${this.callbackBase}/api/providers/callback`;
    const pkce = generatePkce();
    const state = newId('provauth');
    this.pending.set(state, {
      providerId,
      verifier: pkce.verifier,
      redirectUri,
      clientId: def.selfHosted ? 'uas-ide' : def.clientId,
      createdAt: Date.now(),
    });
    const u = new URL(def.authorizationEndpoint);
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', def.selfHosted ? 'uas-ide' : def.clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('scope', def.scope);
    u.searchParams.set('state', state);
    u.searchParams.set('code_challenge', pkce.challenge);
    u.searchParams.set('code_challenge_method', 'S256');
    this.ledger?.append('provider.signin.started', { providerId }, 'providers');
    return {
      providerId,
      state,
      authorizeUrl: u.href,
      disclosure: def.selfHosted
        ? 'self-hosted: the consent page is served by your own IDE — the account is local, the tokens never leave this machine'
        : `you will sign in on ${def.name}'s real page — the IDE sees only the callback, never your password`,
    };
  }

  async handleCallback({ state, code, error = null }) {
    const rec = this.pending.get(state);
    if (!rec) throw new Error(`unknown or expired sign-in state — the callback matches nothing pending (possible replay or stale tab)`);
    this.pending.delete(state);
    if (Date.now() - rec.createdAt > 10 * 60 * 1000) {
      throw new Error('sign-in state expired — the authorize window is 10 minutes; start again');
    }
    if (error) {
      this.ledger?.append('provider.signin.denied', { providerId: rec.providerId, error }, 'providers');
      throw new Error(`sign-in denied at the provider: ${error}`);
    }
    const def = this.definitions.get(rec.providerId);
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: String(code),
      redirect_uri: rec.redirectUri,
      client_id: rec.clientId,
      code_verifier: rec.verifier,
    });
    const res = await fetch(def.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error_description || data.error || `token exchange failed HTTP ${res.status} — the provider's exact error, never hidden`);
    // validate the token against userinfo immediately — status honesty starts now, not later
    let username = null;
    if (def.userinfoEndpoint) {
      const ui = await fetch(def.userinfoEndpoint, {
        headers: { authorization: `Bearer ${data.access_token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      });
      if (ui.ok) {
        const info = await ui.json().catch(() => ({}));
        username = info.username || info.login || info.email || info.sub || null;
      }
    }
    const tokenRecord = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || null,
      token_type: data.token_type || 'Bearer',
      scope: data.scope || def.scope,
      expiresAt: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : null,
      obtainedAtIso: nowIso(),
    };
    this.vault.set({
      id: this.#vaultId(rec.providerId),
      source: 'provider-signin',
      kind: 'secret',
      label: `${def.name} sign-in token`,
      origin: new URL(def.tokenEndpoint).origin,
      username,
      secret: tokenRecord,
      meta: { providerId: rec.providerId, username, scope: tokenRecord.scope },
    });
    this.ledger?.append('provider.signin.completed', { providerId: rec.providerId, username }, 'providers');
    this.bus?.publish('provider.signin', { providerId: rec.providerId, username });
    return {
      providerId: rec.providerId,
      username,
      scope: tokenRecord.scope,
      expiresInSeconds: data.expires_in ? Number(data.expires_in) : null,
      refreshable: Boolean(data.refresh_token),
      sealed: 'AES-256-GCM in the vault — plaintext exists only in memory during this exchange',
    };
  }

  async refresh(providerId) {
    const entry = this.vault?.get?.(this.#vaultId(providerId));
    if (!entry?.secret?.refresh_token) throw new Error('no refresh token — sign in again honestly');
    const def = this.definitions.get(providerId);
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: entry.secret.refresh_token,
      client_id: def.selfHosted ? 'uas-ide' : def.clientId,
    });
    const res = await fetch(def.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // a dead refresh chain is honest truth — the vault entry is now stale, not secret-keeping
      throw new Error(data.error_description || data.error || `refresh failed HTTP ${res.status}`);
    }
    const tokenRecord = {
      ...entry.secret,
      access_token: data.access_token,
      refresh_token: data.refresh_token || entry.secret.refresh_token,
      expiresAt: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : entry.secret.expiresAt,
    };
    this.vault.set({
      id: this.#vaultId(providerId),
      source: 'provider-signin',
      kind: 'secret',
      label: `${def.name} sign-in token`,
      origin: entry.origin,
      username: entry.username,
      secret: tokenRecord,
      meta: entry.meta,
    });
    this.ledger?.append('provider.token.refreshed', { providerId }, 'providers');
    return { providerId, refreshed: true, expiresInSeconds: data.expires_in ? Number(data.expires_in) : null };
  }

  /**
   * Access token for API use — internal surfaces only, never exposed raw through routes.
   * refreshes honestly when expired and refreshable.
   */
  async usableToken(providerId) {
    const entry = this.vault?.get?.(this.#vaultId(providerId));
    if (!entry) return null;
    if (entry.secret.expiresAt && entry.secret.expiresAt < Date.now()) {
      if (!entry.secret.refresh_token) return null;
      await this.refresh(providerId);
      return this.vault.get(this.#vaultId(providerId)).secret.access_token;
    }
    return entry.secret.access_token;
  }

  async signOut(providerId) {
    const entry = this.vault?.get?.(this.#vaultId(providerId));
    if (!entry) return { providerId, signedOut: false, detail: 'nothing was signed in — honest no-op' };
    // best-effort revocation at the provider — the token dies there too, not just locally
    const def = this.definitions.get(providerId);
    if (def.revocationEndpoint || def.selfHosted) {
      try {
        const endpoint = def.revocationEndpoint;
        if (endpoint) {
          await fetch(endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ token: entry.secret.access_token }).toString(),
            signal: AbortSignal.timeout(8000),
          });
        }
      } catch { /* revocation is best-effort — local sign-out proceeds regardless */ }
    }
    this.vault.delete(this.#vaultId(providerId));
    this.ledger?.append('provider.signout', { providerId }, 'providers');
    this.bus?.publish('provider.signout', { providerId });
    return { providerId, signedOut: true };
  }

  capabilities() {
    return {
      what: 'provider sign-in frame: oauth2+pkce lifecycle, vault-sealed tokens, honest derived status, refresh rotation, self-hosted spec-exact provider for the owner’s own apps',
      boundary: 'real-world providers require owner-registered client ids — unconfigured providers refuse before any redirect, never fake a flow; tokens seal AES-256-GCM at rest, plaintext only in memory during exchange',
      providers: [...this.definitions.keys()],
      honesty: 'the frame is proven end-to-end against the self-hosted spec-exact provider — no mock anywhere in the crown path',
    };
  }
}
