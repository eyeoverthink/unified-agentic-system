// Provider sign-in frame tools — agent-facing surface. Tokens NEVER pass through tools:
// status is metadata-only, sign-in returns the authorize URL for the operator's browser,
// raw access tokens are an internal engine surface deliberately absent here.
export function registerProviderTools(registry, { providers }) {
  registry.register({
    name: 'provider_list',
    category: 'providers',
    risk: 'read',
    timeoutMs: 10000,
    description: 'List provider connections — configuration honesty and derived sign-in status for every provider (uas-local self-hosted, github, google, spotify). UNCONFIGURED providers say so honestly: real-world sign-in needs an owner-registered OAuth client id, never a baked-in one. Status is derived from vault-sealed token truth, never a stored claim. Tokens never appear in any output.',
    params: { type: 'object', properties: {} },
    run: async () => ({ providers: providers.listProviders() }),
  });

  registry.register({
    name: 'provider_configure',
    category: 'providers',
    risk: 'approval',
    timeoutMs: 10000,
    description: 'Set the owner-registered OAuth client id for a real-world provider (github/google/spotify). This is the honest prerequisite: without it sign-in refuses rather than fakes. The client id is not a secret (PKCE public client) but is stored in the IDE config regardless. uas-local refuses — it is self-configuring.',
    params: {
      type: 'object',
      required: ['providerId', 'clientId'],
      properties: {
        providerId: { type: 'string', description: 'github | google | spotify' },
        clientId: { type: 'string', minLength: 8, description: 'the exact client id from the provider console' },
      },
    },
    run: async (params) => providers.configureClientId(params.providerId, params.clientId),
  });

  registry.register({
    name: 'provider_signin_start',
    category: 'providers',
    risk: 'approval',
    timeoutMs: 15000,
    description: 'Start a provider sign-in — returns the authorize URL the OPERATOR opens in a browser (the in-app webview or system browser). The IDE never sees the password: the sign-in happens on the provider page, the IDE receives only the callback. For uas-local the consent page is served by the IDE itself — the account is local, tokens never leave this machine. Unconfigured real-world providers refuse BEFORE any redirect — the frame never fakes a flow.',
    params: {
      type: 'object',
      required: ['providerId'],
      properties: {
        providerId: { type: 'string', description: 'uas-local | github | google | spotify' },
        username: { type: 'string', description: 'uas-local only: account username for first-time setup' },
        passphrase: { type: 'string', description: 'uas-local only: account passphrase for first-time setup — never stored by the engine' },
      },
    },
    run: async (params) => {
      const accountSetup = params.username && params.passphrase ? { username: params.username, passphrase: params.passphrase } : null;
      return providers.startSignIn(params.providerId, { accountSetup });
    },
  });

  registry.register({
    name: 'provider_status',
    category: 'providers',
    risk: 'read',
    timeoutMs: 10000,
    description: 'Derived sign-in status for one provider — signed-in means a vault-sealed token exists, is unexpired or refreshable. Expired-without-refresh says so honestly. Metadata only: username, scope, expiry seconds — never the token itself.',
    params: {
      type: 'object',
      required: ['providerId'],
      properties: { providerId: { type: 'string' } },
    },
    run: async (params) => ({ providerId: params.providerId, ...providers.status(params.providerId) }),
  });

  registry.register({
    name: 'provider_signout',
    category: 'providers',
    risk: 'approval',
    timeoutMs: 15000,
    description: 'Sign out of a provider — best-effort revocation at the provider (the token dies there too, not just locally), then the vault-sealed credential is deleted. Honest no-op when nothing was signed in.',
    params: {
      type: 'object',
      required: ['providerId'],
      properties: { providerId: { type: 'string' } },
    },
    run: async (params) => providers.signOut(params.providerId),
  });
}
