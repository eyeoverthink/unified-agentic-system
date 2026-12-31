# Provider sign-in frame

Real OAuth2 + PKCE sign-in sessions for external service providers — the frame through which operator identity connects to providers. Tokens are vault-sealed (AES-256-GCM) and never appear in the UI, API responses, or logs. Since milestone 82.

## What it is

- **A self-hosted, spec-exact OAuth2 authorization server** (`uas-local`): the IDE's own provider, implementing the authorization-code flow with mandatory PKCE (S256 only — `plain` refused), strict `redirect_uri` exact-string matching (RFC 6749 §3.1.2.3 — the open-redirector class is refused by construction), one-time authorization codes with theft-detection chain revocation (a replayed code kills every token it issued, per RFC 6749 §10.5), refresh-token rotation with reuse detection (a rotated-out token reuse kills the whole chain), and consent pages that disclose the requesting client, the signed-in account, and the exact requested scopes before any approval. The implicit flow is structurally absent — OAuth 2.1 exact.
- **A provider session engine**: registry of provider definitions, full session lifecycle (start → callback → exchange → validate → seal), userinfo validation at exchange time, expiry derived at read time — never a stored claim. The PKCE verifier never leaves the engine; the challenge is the only thing that travels.
- **Vault-sealed tokens**: the complete token bundle (access, refresh, expiry, scope) is one JSON document sealed as a single AES-256-GCM vault entry. Plaintext is structurally absent from storage — the tests decode the ciphertext and prove opacity. Sign-out revokes remotely (best-effort, honestly reported), deletes the vault entry, and is an honest no-op when already signed out.
- **A connections surface in the Providers & Vault tab**: per-provider status pills (signed-in-as identity, expiry minutes), sign-in through real browser windows, configuration fields for unconfigured providers, sign-out. The outcome of every sign-in is an HTML page the operator actually sees — success names the account and discloses the vault seal; failure says exactly why. Never a raw JSON dump, never silent.

## What it honestly is not

Real-world providers (github, google, spotify) require **owner-registered OAuth client ids** — no client ids are bundled, invented, or hardcoded. An unconfigured provider refuses before any redirect, shows `unconfigured` in the UI with no sign-in button, and says exactly why in every surface. This milestone is the **frame**: it does not consume provider APIs for data (posting, reading, syncing) — those are per-lane future milestones that build on these sessions. There is no silent token sharing between lanes: every consumer will need the operator-visible scope that covers it. On persistence: accounts and client registrations survive restarts (scrypt hashes only — plaintext passphrases are structurally absent, test-enforced), but short-lived protocol state is deliberately memory-only — persisting bearer tokens at rest would break the vault-seal principle, so after an IDE restart the operator signs in again. That is a deliberate security trade, disclosed, not a limitation discovered later.

## Security properties (test-enforced, RUB-PROV-01)

Every negative proof is a real attack shape refused by construction:

1. **Open redirector refused**: unregistered `redirect_uri` — including prefix-extensions of registered ones — is an error page, never a redirect. Exact-string equality, not pattern matching.
2. **PKCE mandatory**: absent challenge or `plain` method refused at authorization time.
3. **Implicit grant absent**: `response_type=token` refused as `unsupported_response_type`.
4. **Wrong verifier**: `invalid_grant`, no tokens issued.
5. **Code replay**: rejected — and the chain the original exchange issued dies with it.
6. **Refresh rotation**: rotating issues new access+refresh; reuse of a rotated-out token kills the entire chain including the newest token.
7. **State binding**: callbacks with unknown or expired state are rejected exactly — stale tabs and replays cannot complete. The 10-minute authorize window is real: aged-out states are dead even with a valid-looking code.
8. **Vault seal**: ciphertext opaque under decode, plaintext keys absent from the stored row.
9. **No open redirector anywhere**: unregistered `redirect_uri` never redirects (property 1), and the form round-trip return path is validated same-origin-relative — absolute URLs and protocol-relative `//host` shapes are error pages, never followed, even with valid credentials.
10. **Sessions are cookie-only**: the query-param session fallback does not exist — sessions in URLs leak through logs, history, and referers, so that path was never kept.

## Verification

`node scripts/verify-providers.mjs` — the crown is visual and end-to-end through a real browser (headless Edge over CDP):

1. The connections surface renders uas-local self-configured and real-world providers honestly unconfigured with no sign-in button offered.
2. **The full sign-in through the real browser**: account setup in the connections UI → the OAuth login page renders (authentication before consent) → the consent page discloses identity and scopes → approval → redirect chain → the IDE's HTML outcome page names the signed-in account and discloses the vault seal.
3. Server-side invariants: the AES-256-GCM envelope complete in the vault, plaintext structurally absent.
4. The workbench reflects derived truth — refreshing shows signed-in-as identity.
5. Callback honesty: a garbage state renders the failure page, nothing leaks.
6. Sign-out through the UI: vault entry deleted, status flipped, surface honest again.
7. The unconfigured refusal through the real API — no redirect, no fake flow.

`node --test test/providers.test.js` — RUB-PROV-01: the eight security properties above plus the full engine lifecycle through real HTTP, configuration honesty, and sign-out semantics.

## Agent tools

`provider_list`, `provider_configure`, `provider_signin_start`, `provider_signout`, `provider_status` — sign-in completion requires the operator's browser (the consent is theirs alone); agents can start flows and read derived status, never token material.
