# Mail hosting — local SMTP/IMAP for hosted mailboxes

Vaughn can host real mailboxes on his own machine: create a mailbox in the operator
workbench, start the servers, and any SMTP/IMAP client can deliver and read mail over
real TCP sockets. The protocol implementation is byte-level real — verified by raw
socket conversations in `npm run verify:mail`, not by mock transports.

## What exists

- **SMTP submission server** (`src/mail/smtp.js`) — an RFC 5321 subset: `EHLO`/`HELO`,
  `MAIL FROM`, `RCPT TO`, `DATA` with dot-unstuffing per §4.5.2, `RSET`, `NOOP`, `QUIT`.
  Size cap 10 MiB per message, 50 recipients per envelope, line-length limits.
- **IMAP4rev1 server** (`src/mail/imap.js`) — an RFC 3501 subset: `CAPABILITY`, `LOGIN`,
  `LIST`, `SELECT`/`EXAMINE`, `FETCH` (`FLAGS`, `UID`, `RFC822.SIZE`, `ENVELOPE`,
  `BODY[]`, `BODY[HEADER]`, `INTERNALDATE`), `STORE ±FLAGS` (`\Seen \Answered \Flagged
  \Deleted`), `UID FETCH/STORE`, `SEARCH ALL/SEEN/UNSEEN`, `NOOP`, `LOGOUT`. `FETCH BODY[]`
  implicitly sets `\Seen` per the RFC.
- **Hosted mailboxes** (`src/mail/store.js`) — persistent mailboxes with per-mailbox
  generated credentials (`mbk-*`, shown exactly once at creation — only a salted hash
  persists), per-folder UID sequences, flags, quota accounting (50 MiB default, enforced
  honestly: over-quota delivery is refused with a real error, never silently dropped).
- **Operator surface** (Mail tab) — create/delete mailboxes, start/stop the servers,
  browse INBOXes, read raw RFC822 bytes of any message.
- **Agent tools** — `mail_servers_start/stop`, `mail_mailbox_create`, `mail_mailboxes`,
  `mail_messages`, `mail_read`.

## The anti-relay invariant — by construction, not configuration

`RCPT TO` is accepted **only** for addresses that are hosted mailboxes in the local
store. Anything else gets `550 5.1.1 … is not a hosted mailbox here — this server does
not relay`. There is no relay code path at all: the server cannot forward mail to
foreign destinations because the capability does not exist. This is the only honest
way to run a mail server — open relaying is impossible by construction, and the
invariant is proven over the wire in the verification lane.

`VRFY` is refused (`252 … enumeration resistance is deliberate`) — the server does not
confirm whether an address exists to unauthenticated probes.

## Honest boundary — read this before trusting the lane

- **Plaintext by default; TLS in two real modes.** With no cert the listeners are
  plaintext and say so. Pass a local-CA cert name at start (UI field or
  `mail_servers_start` `tlsCertName`) and choose `tlsMode`: `implicit` (the default —
  SMTPS/IMAPS pattern, TLS handshake first, protocol inside the tunnel) or `starttls`
  (RFC 3207 for SMTP, RFC 2595/3501 for IMAP — the listener is plaintext, EHLO/CAPABILITY
  advertise `STARTTLS`, and the command performs a real mid-session upgrade of the same
  socket through `node:tls` server-side wrapping). The upgrade implements the RFC state
  reset exactly: SMTP requires re-`EHLO` inside the tunnel, IMAP requires re-authentication,
  `STARTTLS` is never re-advertised after upgrade, and a second upgrade is refused as
  meaningless. TLS trust requires the self-signed CA: clients must pin `ca.pem`.
  Missing CA/cert at start is an honest refusal, never a silent plaintext fallback.
- **Loopback/LAN scope.** The servers bind where the operator starts them (loopback by
  default). There is **no internet mail reception**: real MX delivery needs DNS records,
  port 25 reachability, a static IP, and reverse DNS — that is owner infrastructure
  this system does not control, and the boundary will not pretend otherwise.
- **INBOX only.** No folder management, no `APPEND`/`COPY`/`EXPUNGE`, no `IDLE`, no
  PIPELINING, no IMAP namespaces or ACLs. The subsets are documented above; anything
  else gets an honest `BAD … not implemented` rather than silent misbehavior.
- **No spam filtering, no virus scanning, no deliverability machinery.** Mail delivered
  to a hosted mailbox is stored as-received.
- **Trust model.** SMTP submission is unauthenticated (local trust — same as any
  loopback service). IMAP requires the per-mailbox generated credential. The credential
  is independent of the agency keyring by design: a mailbox credential grants access to
  exactly one mailbox, nothing else.

## Using it

1. Open the **Mail** tab, create a mailbox (e.g. `vaughn@local`). Copy the credential —
   it is shown exactly once.
2. Start the servers. The ports print in the UI.
3. Deliver: point any SMTP client at the SMTP port (or use the loopback preset in the
   channels email adapter, which can now point at a real server). Mail is accepted only
   for hosted mailboxes.
4. Read: point any IMAP client at the IMAP port, login as `address / credential`.

## Verification

```
npm run verify:mail
```

Real-browser plus raw-socket proof in one lane: mailbox creation through the UI,
credential shown once with hash-only persistence proven against the stored row, servers
started through the UI, then **byte-level protocol conversations** — SMTP delivery
accepted with a real uid confirmation, the anti-relay 550 proven on the wire, IMAP
LOGIN with the real credential, verbatim body-byte readback, dot-unstuffing proof, bad
credentials refused, UI browse/raw-view visibility, signed ledger lifecycle, and port
closure verified after stop.
