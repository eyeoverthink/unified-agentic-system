# Companion — verified operator guide

![Companion](screenshots/18-companion.png)

Companion is the phone/tablet lane: a scoped, paired web surface for your Galaxy S8+, tablet, or any browser on your network — watch the system, approve or deny agent actions from the couch, chat with agents. Explicit pairing, one-time codes, revocable sessions, and a hard security boundary: **companion tokens can never become operator tokens, and operator tokens are rejected on the companion surface.**

## What is real and verified

| Capability | Status | Proof |
|---|---|---|
| One-time 6-char pairing codes, unambiguous charset, 5-minute expiry | Real | `test/companion.test.js` RUB-COMPANION-01 |
| Tokens stored as sha256 hashes only — plaintext never at rest | Real | RUB-COMPANION-01 |
| Unknown/reused/expired codes rejected | Real | RUB-COMPANION-01 |
| **Operator tokens rejected on the companion surface** | Real | RUB-COMPANION-02 |
| Scope enforcement — no terminal/files/weights/admin endpoints exist there | Real | RUB-COMPANION-02 |
| Revocation is immediate — the next request is refused | Real | RUB-COMPANION-02 |
| Approval decisions from a device land in the production approvals machinery with `companion:<session>` ledger attribution | Real | RUB-COMPANION-03 |
| Browser-verified two-surface flow: operator starts surface/opens pairing through UI, mobile-viewport phone pairs through its own UI, approval approved **from the phone**, device visible operator-side | Real | `npm run verify:companion` |
| Bind failure is honest — a server that cannot bind reports failure, never "running" | Real | code + verify path |

## Using it

1. Open the **Companion** tab, click **Start LAN surface**. The server binds your LAN interface on port 8794 (configurable; the machine's 8791 is owned by another service).
2. Click **Open pairing** — a 6-character one-time code appears. It lives for 5 minutes, works exactly once.
3. On the phone/tablet browser (same network): go to `http://<your-computer-ip>:8794/`, enter the code, name the device.
4. The phone now shows live status, pending approvals with big touch targets, and agent chat. Approvals you decide there land in the real machinery with your device session attributed in the signed ledger.
5. **Revoke** any device from the Companion tab — access dies immediately.

To auto-start the companion surface with the server, set `companion.enabled: true` in the config.

## Honest boundaries

- **Not a native Android app.** It is a paired browser surface — mobile-first, installable as a PWA shortcut if you bookmark it, but still a web page.
- **No phone screen mirroring, no phone control, no wipe.** The companion watches and approves the IDE — it does nothing to the phone itself.
- **Scoped by design:** status, approvals, agent chat. No terminal, no files, no weights, no training, no pairing management, no operator power — even if a token leaks, even if an operator token is tried.
- **LAN exposure is real exposure.** Anyone on your network can reach the pairing screen, but without a valid one-time code they get nothing. Use on trusted networks; stop the surface when done.
- Agent chat from the companion is rate-limited (20/min per device) because local inference costs real CPU/GPU.
- The main workbench stays loopback-only; the companion surface is the only LAN-bound listener.
- No QR code yet — the code is typed manually (6 characters, unambiguous charset).

## Operator API (loopback only)

| Route | Method | Purpose |
|---|---|---|
| `/api/companion` | GET | running state, urls, sessions, boundary |
| `/api/companion/start` | POST | start the LAN surface |
| `/api/companion/stop` | POST | stop it |
| `/api/companion/invite` | POST | mint a one-time pairing code |
| `/api/companion/sessions/:id/revoke` | POST | revoke a device immediately |

## Companion surface (LAN, companion tokens only)

`GET /` the app · `POST /capi/pair` redeem a code · `GET /capi/status` · `GET /capi/approvals` · `POST /capi/approvals/:id/decide` · `POST /capi/ask` — everything else is 404, operator tokens are 401.

## Where things live

- `src/companion/pairing.js` — invites, sessions, hashed tokens.
- `src/companion/server.js` — the scoped LAN server.
- `src/companion/page.js` — the mobile-first companion app.
- `web/components/companion-hub.js` — the operator surface.
- `test/companion.test.js`, `scripts/verify-companion.mjs` — the proofs.
