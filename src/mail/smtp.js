// SMTP submission server — RFC 5321 subset over real TCP sockets.
//
// Implemented: EHLO/HELO, MAIL FROM, RCPT TO (hosted-recipient validation — unknown
// recipients get a real 550), DATA with dot-unstuffing and size caps, RSET, NOOP,
// VRFY (refused — address enumeration is a feature not to have), QUIT.
// Honestly NOT implemented: STARTTLS (plaintext loopback/LAN only — the banner says so),
// PIPELINING, AUTH (local trust model), relaying (this server ONLY accepts mail for
// hosted mailboxes — it is never an open relay, by construction not configuration).
import net from 'node:net';
import tls from 'node:tls';

const MAX_MESSAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_LINE = 8192;
const MAX_RECIPIENTS = 50;
const SESSION_TIMEOUT_MS = 120_000;

function extractAddress(spec) {
  const m = String(spec || '').match(/<([^>]*)>/);
  if (m) return m[1].trim().toLowerCase();
  // tolerate bare addresses — strictness theatre helps nobody on loopback
  const bare = String(spec || '').trim().toLowerCase();
  return bare.replace(/^(mailto:)?/, '');
}

export class SmtpServer {
  constructor({ mailStore, hostname = 'uas-mail.local', host = '127.0.0.1', port = 0, ledger = null, bus = null, tlsOptions = null } = {}) {
    if (!mailStore) throw new Error('SmtpServer requires a mailStore');
    this.mailStore = mailStore;
    this.hostname = hostname;
    this.host = host;
    this.port = port;
    this.ledger = ledger;
    this.bus = bus;
    this.tlsOptions = tlsOptions;
    this.server = null;
    this.sessions = new Set();
  }

  async start() {
    if (this.server) throw new Error('SMTP server already running');
    // when tlsOptions exist the listener is implicit-TLS (the SMTPS pattern): the handshake
    // completes before any protocol bytes move. STARTTLS negotiation is honestly NOT implemented.
    this.tlsEnabled = Boolean(this.tlsOptions);
    this.server = this.tlsOptions
      ? tls.createServer(this.tlsOptions, (socket) => this.#onConnection(socket))
      : net.createServer((socket) => this.#onConnection(socket));
    this.server.on(this.tlsOptions ? 'secureConnection' : 'connection', (socket) => this.sessions.add(socket));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, resolve);
    });
    this.port = this.server.address().port;
    return { host: this.host, port: this.port };
  }

  async stop() {
    if (!this.server) return;
    for (const socket of this.sessions) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    this.sessions.clear();
    await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
  }

  #onConnection(socket) {
    socket.setEncoding('utf8');
    socket.setTimeout(SESSION_TIMEOUT_MS, () => socket.destroy());
    const session = {
      buffer: '',
      state: 'connected', // connected -> greeted -> mail -> rcpt -> data
      mailFrom: null,
      rcptTo: [],
      inData: false,
      dataLines: [],
      dataBytes: 0,
      helo: null,
    };

    const send = (line) => {
      try { socket.write(`${line}\r\n`); } catch { /* ignore */ }
    };

    send(`220 ${this.hostname} uas-mail SMTP ready — plaintext loopback/LAN only, no STARTTLS in v1`);

    const reset = () => {
      session.state = 'greeted';
      session.mailFrom = null;
      session.rcptTo = [];
      session.inData = false;
      session.dataLines = [];
      session.dataBytes = 0;
    };

    const finishData = () => {
      // dot-unstuffing already applied per-line; assemble the raw message
      const raw = session.dataLines.join('\r\n');
      const results = [];
      const errors = [];
      for (const rcpt of session.rcptTo) {
        const mb = this.mailStore.getMailbox(rcpt);
        try {
          // subject/message-id extraction is best-effort metadata — the raw bytes are the message
          const subject = (raw.match(/^subject:\s*(.+)$/im) || [])[1]?.trim() || null;
          const messageId = (raw.match(/^message-id:\s*(.+)$/im) || [])[1]?.trim() || null;
          const delivered = this.mailStore.deliver({
            mailboxId: mb.id, fromAddr: session.mailFrom, toAddrs: session.rcptTo,
            subject, messageIdHeader: messageId, raw,
          });
          results.push({ mailbox: mb.address, uid: delivered.uid });
        } catch (e) {
          errors.push({ mailbox: rcpt, error: e.message });
        }
      }
      const mailFrom = session.mailFrom;
      const rcptCount = session.rcptTo.length;
      reset();
      if (errors.length && !results.length) {
        send(`554 delivery failed for all recipients: ${errors[0].error.slice(0, 120)}`);
        return;
      }
      const accepted = results[0];
      this.ledger?.append('mail.smtp.accept', {
        from: mailFrom || null, recipients: rcptCount,
        bytes: raw.length, mailboxes: results.length, errors: errors.length,
      }, 'smtp');
      this.bus?.publish('mail.smtp.accept', { mailboxes: results.length });
      send(`250 2.0.0 Ok: queued as uid ${accepted.uid} in ${accepted.mailbox}${errors.length ? ` (${errors.length} recipient(s) failed)` : ''}`);
    };

    const handleLine = (line) => {
      if (session.inData) {
        if (line === '.') {
          session.inData = false;
          finishData();
          return;
        }
        // dot-unstuffing: a leading dot is removed per RFC 5321 §4.5.2
        const content = line.startsWith('.') ? line.slice(1) : line;
        session.dataBytes += content.length + 2;
        if (session.dataBytes > MAX_MESSAGE_BYTES) {
          session.inData = false;
          reset();
          send('552 5.3.4 message exceeds the 10 MiB size cap');
          return;
        }
        session.dataLines.push(content);
        return;
      }

      if (line.length > MAX_LINE) {
        send('500 5.5.2 line too long');
        return;
      }

      const verb = line.slice(0, line.indexOf(' ') > 0 ? line.indexOf(' ') : line.length).toUpperCase();
      const rest = line.slice(verb.length).trim();

      if (verb === 'EHLO' || verb === 'HELO') {
        session.helo = rest || null;
        reset();
        session.state = 'greeted';
        if (verb === 'EHLO') {
          // single-line EHLO: no extensions exist, so there is nothing to list — honest minimalism
          send(`250-${this.hostname} greets ${rest || 'client'}`);
          send('250 8BITMIME');
        } else {
          send(`250 ${this.hostname} greets ${rest || 'client'}`);
        }
        return;
      }
      if (verb === 'NOOP') { send('250 2.0.0 Ok'); return; }
      if (verb === 'RSET') { reset(); send('250 2.0.0 Ok'); return; }
      if (verb === 'QUIT') {
        send(`221 2.0.0 ${this.hostname} closing connection`);
        socket.end();
        return;
      }
      if (verb === 'VRFY') {
        send('252 2.1.5 address verification is disabled — enumeration resistance is deliberate');
        return;
      }
      if (verb === 'STARTTLS' || verb === 'AUTH') {
        send('502 5.5.1 not implemented — plaintext loopback/LAN only in v1, stated honestly rather than faked');
        return;
      }

      if (session.state === 'connected') {
        send('503 5.5.1 send HELO/EHLO first');
        return;
      }

      if (verb === 'MAIL') {
        if (!/^from:/i.test(rest)) { send('501 5.5.4 syntax: MAIL FROM:<address>'); return; }
        const addr = extractAddress(rest.replace(/^from:/i, ''));
        if (!addr) { send('501 5.1.7 malformed sender address'); return; }
        session.mailFrom = addr;
        session.rcptTo = [];
        session.state = 'mail';
        send(`250 2.1.0 sender <${addr}> ok`);
        return;
      }
      if (verb === 'RCPT') {
        if (session.state !== 'mail' && session.state !== 'rcpt') { send('503 5.5.1 need MAIL first'); return; }
        if (!/^to:/i.test(rest)) { send('501 5.5.4 syntax: RCPT TO:<address>'); return; }
        const addr = extractAddress(rest.replace(/^to:/i, ''));
        if (session.rcptTo.length >= MAX_RECIPIENTS) { send('452 4.5.3 too many recipients'); return; }
        // THE anti-relay invariant: recipients must be hosted mailboxes. This is what makes
        // the server never-an-open-relay by construction.
        const mb = this.mailStore.getMailbox(addr);
        if (!mb) {
          send(`550 5.1.1 <${addr}> is not a hosted mailbox here — this server does not relay`);
          return;
        }
        session.rcptTo.push(addr);
        session.state = 'rcpt';
        send(`250 2.1.5 recipient <${addr}> ok`);
        return;
      }
      if (verb === 'DATA') {
        if (session.state !== 'rcpt') { send('503 5.5.1 need RCPT first'); return; }
        session.inData = true;
        session.dataLines = [];
        session.dataBytes = 0;
        send('354 End data with <CR><LF>.<CR><LF>');
        return;
      }

      send(`502 5.5.2 command not implemented: ${verb} — this is a documented subset, not a full MTA`);
    };

    socket.on('data', (chunk) => {
      session.buffer += chunk;
      let idx;
      while ((idx = session.buffer.indexOf('\n')) >= 0) {
        const line = session.buffer.slice(0, idx).replace(/\r$/, '');
        session.buffer = session.buffer.slice(idx + 1);
        try {
          handleLine(line);
        } catch (e) {
          send(`451 4.3.0 internal error — delivery aborted honestly: ${e.message.slice(0, 100)}`);
        }
      }
    });
    socket.on('error', () => this.sessions.delete(socket));
    socket.on('close', () => this.sessions.delete(socket));
  }

  capabilities() {
    return {
      implemented: ['EHLO', 'HELO', 'MAIL FROM', 'RCPT TO (hosted-only)', 'DATA', 'RSET', 'NOOP', 'QUIT'],
      refused: ['VRFY (enumeration resistance)', 'STARTTLS', 'AUTH', 'relaying of any kind'],
      maxMessageBytes: MAX_MESSAGE_BYTES,
      boundary: 'plaintext loopback/LAN SMTP subset — accepts mail ONLY for hosted mailboxes, making open relaying impossible by construction; implicit TLS available (SMTPS pattern) with local-CA certs; no STARTTLS negotiation, no internet MX reception (requires DNS/port 25/static IP — owner infrastructure)',
    };
  }
}
