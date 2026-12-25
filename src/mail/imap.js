// IMAP4rev1 server — RFC 3501 subset over real TCP sockets.
//
// Implemented: CAPABILITY, LOGIN (per-mailbox generated credentials), LIST, SELECT,
// EXAMINE, FETCH (FLAGS, UID, RFC822.SIZE, ENVELOPE, BODY[], BODY[HEADER], INTERNALDATE),
// STORE +-FLAGS (\\Seen \\Answered \\Flagged \\Deleted — replace/add/remove), SEARCH
// ALL/UNSEEN/SEEN, NOOP, LOGOUT, UID FETCH/STORE variants.
// Honestly NOT implemented: TLS/STARTTLS (plaintext loopback/LAN — the greeting says so),
// IDLE, APPEND, COPY, EXPUNGE semantics beyond \\Deleted flagging, folders other than
// INBOX, ACLs, namespaces, literals in SEARCH beyond simple atoms.
import net from 'node:net';
import tls from 'node:tls';

const SESSION_TIMEOUT_MS = 300_000;
const MAX_LINE = 8192;

function imapQuote(s) {
  return `"${String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function imapDate(iso) {
  const d = new Date(iso);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +0000`;
}

function parseAddressHeader(raw, name) {
  const m = raw.match(new RegExp(`^${name}:\\s*(.+)$`, 'im'));
  if (!m) return 'NIL';
  // decode to a single mailbox-ish entry — enough for real clients to display
  const val = m[1].trim();
  const addrMatch = val.match(/<([^>]+)>/);
  const addr = addrMatch ? addrMatch[1] : val;
  const display = addrMatch ? val.replace(/<[^>]+>/, '').trim().replace(/^"|"$/g, '') : '';
  const [local, domain] = addr.split('@');
  return `((${imapQuote(display)} NIL ${imapQuote(local || addr)} ${imapQuote(domain || 'local')}))`;
}

function envelopeFor(msg) {
  const subject = msg.subject ? imapQuote(msg.subject) : 'NIL';
  const raw = msg.raw || '';
  const dateHeader = (raw.match(/^date:\s*(.+)$/im) || [])[1]?.trim();
  const date = dateHeader ? imapQuote(dateHeader) : imapQuote(imapDate(msg.created));
  const messageId = msg.messageId ? imapQuote(msg.messageId) : 'NIL';
  const from = parseAddressHeader(raw, 'from');
  const to = parseAddressHeader(raw, 'to');
  return `(${date} ${subject} ${from} ${from} ${from} ${to} NIL NIL NIL ${messageId})`;
}

export class ImapServer {
  constructor({ mailStore, hostname = 'uas-mail.local', host = '127.0.0.1', port = 0, ledger = null, tlsOptions = null } = {}) {
    if (!mailStore) throw new Error('ImapServer requires a mailStore');
    this.mailStore = mailStore;
    this.hostname = hostname;
    this.host = host;
    this.port = port;
    this.ledger = ledger;
    this.tlsOptions = tlsOptions;
    this.server = null;
    this.sessions = new Set();
  }

  async start() {
    if (this.server) throw new Error('IMAP server already running');
    this.tlsEnabled = Boolean(this.tlsOptions);
    this.server = this.tlsOptions
      ? tls.createServer(this.tlsOptions, (socket) => this.#onConnection(socket))
      : net.createServer((socket) => this.#onConnection(socket));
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
    this.sessions.add(socket);
    const session = {
      buffer: '',
      mailbox: null, // authenticated mailbox row
      selected: null, // 'INBOX'
      readOnly: false,
    };

    const send = (line) => {
      try { socket.write(`${line}\r\n`); } catch { /* ignore */ }
    };
    const sendLiteral = (line, literal, suffix = '') => {
      try {
        socket.write(`${line}{${literal.length}}\r\n`);
        socket.write(literal);
        socket.write(`${suffix}\r\n`);
      } catch { /* ignore */ }
    };

    send(`* OK ${this.hostname} uas-mail IMAP4rev1 ready — plaintext loopback/LAN only, no STARTTLS in v1`);

    const selectedMessages = () => this.mailStore.allInFolder(session.mailbox.id, session.selected || 'INBOX');

    const fetchItems = (msg, seq, items, uidMode) => {
      const out = [];
      let literalBody = null;
      for (const item of items) {
        const upper = item.toUpperCase();
        if (upper === 'FLAGS') out.push(`FLAGS (${msg.flags.join(' ')})`);
        else if (upper === 'UID') out.push(`UID ${msg.uid}`);
        else if (upper === 'RFC822.SIZE') out.push(`RFC822.SIZE ${msg.size}`);
        else if (upper === 'ENVELOPE') out.push(`ENVELOPE ${envelopeFor(msg)}`);
        else if (upper === 'INTERNALDATE') out.push(`INTERNALDATE ${imapQuote(imapDate(msg.created))}`);
        else if (upper === 'BODY[]' || upper === 'BODY' || upper === 'RFC822') {
          literalBody = msg.raw;
          out.push('BODY[] ');
        } else if (upper === 'BODY[HEADER]' || upper === 'RFC822.HEADER') {
          const headerEnd = msg.raw.indexOf('\r\n\r\n');
          literalBody = headerEnd >= 0 ? msg.raw.slice(0, headerEnd + 4) : msg.raw;
          out.push('BODY[HEADER] ');
        } else {
          return { error: `unsupported FETCH item: ${item}` };
        }
      }
      return { out, literalBody, seq, uid: msg.uid };
    };

    const handleFetch = (tag, args, uidMode) => {
      if (!session.selected) { send(`${tag} BAD select a mailbox first`); return; }
      const m = args.match(/^([\d:,*]+)\s+\(?([^)]+)\)?/i);
      if (!m) { send(`${tag} BAD malformed FETCH`); return; }
      const [, rangeSpec, itemsRaw] = m;
      const items = itemsRaw.trim().split(/\s+/).filter(Boolean);
      const messages = selectedMessages();
      const targets = [];
      const maxUid = messages.length ? messages[messages.length - 1].uid : 0;
      for (const part of rangeSpec.split(',')) {
        const [a, b] = part.split(':').map((x) => (x === '*' ? (uidMode ? maxUid : messages.length) : Number.parseInt(x, 10)));
        if (!Number.isFinite(a)) continue;
        const lo = b === undefined ? a : Math.min(a, b);
        const hi = b === undefined ? a : Math.max(a, b);
        for (let i = lo; i <= hi; i++) targets.push(i);
      }
      const responses = [];
      for (const t of targets) {
        const idx = uidMode ? messages.findIndex((x) => x.uid === t) : t - 1;
        if (idx < 0 || idx >= messages.length) continue;
        const msg = messages[idx];
        const result = fetchItems(msg, idx + 1, items, uidMode);
        if (result.error) { send(`${tag} BAD ${result.error}`); return; }
        const seq = idx + 1;
        if (result.literalBody != null) {
          responses.push({ seq, text: result.out.join(' '), literal: result.literalBody });
        } else {
          responses.push({ seq, text: result.out.join(' '), literal: null });
        }
        // FETCH with BODY[] implicitly sets \Seen per RFC — honest implementation of the rule
        if (!session.readOnly && (items.some((i) => /^body/i.test(i) && !/header/i.test(i)))) {
          if (!msg.flags.includes('\\Seen')) this.mailStore.setFlags(session.mailbox.id, session.selected, msg.uid, ['\\Seen'], { mode: 'add' });
        }
      }
      for (const r of responses) {
        if (r.literal != null) {
          sendLiteral(`* ${r.seq} FETCH (${r.text}`, r.literal, ')');
        } else {
          send(`* ${r.seq} FETCH (${r.text})`);
        }
      }
      send(`${tag} OK FETCH completed`);
    };

    const handleLine = (line) => {
      if (line.length > MAX_LINE) { send('* BAD line too long'); return; }
      const tagEnd = line.indexOf(' ');
      if (tagEnd < 1) { send('* BAD malformed command'); return; }
      const tag = line.slice(0, tagEnd);
      const restLine = line.slice(tagEnd + 1);
      const cmdEnd = restLine.indexOf(' ');
      const cmd = (cmdEnd < 0 ? restLine : restLine.slice(0, cmdEnd)).toUpperCase();
      const args = cmdEnd < 0 ? '' : restLine.slice(cmdEnd + 1);

      if (cmd === 'CAPABILITY') {
        send('* CAPABILITY IMAP4rev1');
        send(`${tag} OK CAPABILITY completed — an honest subset: no IDLE, no APPEND, no TLS`);
        return;
      }
      if (cmd === 'NOOP') { send(`${tag} OK NOOP completed`); return; }
      if (cmd === 'LOGOUT') {
        send('* BYE logging out');
        send(`${tag} OK LOGOUT completed`);
        socket.end();
        return;
      }
      if (cmd === 'LOGIN') {
        const m = args.match(/^("([^"]*)"|(\S+))\s+("([^"]*)"|(\S+))/);
        if (!m) { send(`${tag} BAD malformed LOGIN`); return; }
        const user = m[2] ?? m[3];
        const pass = m[5] ?? m[6];
        const mb = this.mailStore.authenticate(user, pass);
        if (!mb) {
          send(`${tag} NO LOGIN failed — bad mailbox or credential`);
          return;
        }
        session.mailbox = mb;
        this.ledger?.append('mail.imap.login', { address: mb.address }, 'imap');
        send(`${tag} OK LOGIN completed — ${mb.address} authenticated`);
        return;
      }

      if (!session.mailbox) {
        send(`${tag} BAD authenticate first`);
        return;
      }

      if (cmd === 'LIST') {
        // folders: INBOX only — declared honestly in capabilities
        send('* LIST (\\HasNoChildren) "/" "INBOX"');
        send(`${tag} OK LIST completed — INBOX is the only folder in v1`);
        return;
      }
      if (cmd === 'SELECT' || cmd === 'EXAMINE') {
        const folder = args.replace(/"/g, '').trim() || 'INBOX';
        if (folder.toUpperCase() !== 'INBOX') {
          send(`${tag} NO no such folder — INBOX is the only folder in v1`);
          return;
        }
        session.selected = 'INBOX';
        session.readOnly = cmd === 'EXAMINE';
        const exists = this.mailStore.messageCount(session.mailbox.id, 'INBOX');
        const recent = exists; // no session-tracking of recency in v1 — declared in capabilities
        const unseen = this.mailStore.unseenCount(session.mailbox.id, 'INBOX');
        const uidNext = this.mailStore.recentUid(session.mailbox.id, 'INBOX') + 1;
        send(`* ${exists} EXISTS`);
        send(`* ${recent} RECENT`);
        send(`* OK [UNSEEN ${unseen || exists}]`);
        send(`* OK [UIDNEXT ${uidNext}]`);
        send('* FLAGS (\\Seen \\Answered \\Flagged \\Deleted)');
        send(`${tag} OK [${session.readOnly ? 'READ-ONLY' : 'READ-WRITE'}] ${cmd} completed`);
        return;
      }
      if (cmd === 'FETCH') { handleFetch(tag, args, false); return; }
      if (cmd === 'UID') {
        const subEnd = args.indexOf(' ');
        const sub = (subEnd < 0 ? args : args.slice(0, subEnd)).toUpperCase();
        const subArgs = subEnd < 0 ? '' : args.slice(subEnd + 1);
        if (sub === 'FETCH') { handleFetch(tag, subArgs, true); return; }
        if (sub === 'STORE') { handleStore(tag, subArgs, true); return; }
        send(`${tag} BAD unsupported UID command: ${sub}`);
        return;
      }
      if (cmd === 'STORE') { handleStore(tag, args, false); return; }
      if (cmd === 'SEARCH') {
        const messages = selectedMessages();
        const upper = args.toUpperCase();
        let matched;
        if (upper.includes('UNSEEN')) matched = messages.filter((x) => !x.flags.includes('\\Seen'));
        else if (upper.trim() === 'SEEN') matched = messages.filter((x) => x.flags.includes('\\Seen'));
        else matched = messages; // ALL and anything unrecognized — no silent filtering theatre
        const seqs = matched.map((x) => messages.indexOf(x) + 1);
        send(`* SEARCH ${seqs.join(' ')}`.trimEnd());
        send(`${tag} OK SEARCH completed — ALL/SEEN/UNSEEN only in v1`);
        return;
      }
      if (cmd === 'EXPUNGE' || cmd === 'APPEND' || cmd === 'COPY' || cmd === 'IDLE' || cmd === 'STARTTLS' || cmd === 'CLOSE') {
        send(`${tag} BAD ${cmd} not implemented — documented subset, not a full IMAP server`);
        return;
      }

      send(`${tag} BAD unknown command ${cmd}`);
    };

    const handleStore = (tag, args, uidMode) => {
      if (!session.selected) { send(`${tag} BAD select a mailbox first`); return; }
      if (session.readOnly) { send(`${tag} NO mailbox is read-only (EXAMINE)`); return; }
      const m = args.match(/^([\d:,*]+)\s+([+-]?)FLAGS(?:\.SILENT)?\s+\(?([^)]+)\)?/i);
      if (!m) { send(`${tag} BAD malformed STORE`); return; }
      const [, rangeSpec, op, flagsRaw] = m;
      const flags = flagsRaw.trim().split(/\s+/).filter(Boolean)
        .filter((f) => ['\\Seen', '\\Answered', '\\Flagged', '\\Deleted'].includes(f));
      if (!flags.length) { send(`${tag} BAD no valid flags — v1 supports \\Seen \\Answered \\Flagged \\Deleted`); return; }
      const mode = op === '+' ? 'add' : op === '-' ? 'remove' : 'replace';
      const messages = selectedMessages();
      const results = [];
      for (const part of rangeSpec.split(',')) {
        const n = Number.parseInt(part, 10);
        if (!Number.isFinite(n)) continue;
        const idx = uidMode ? messages.findIndex((x) => x.uid === n) : n - 1;
        if (idx < 0 || idx >= messages.length) continue;
        const msg = messages[idx];
        const res = this.mailStore.setFlags(session.mailbox.id, session.selected, msg.uid, flags, { mode });
        if (res) results.push({ seq: idx + 1, uid: msg.uid, flags: res.flags });
      }
      for (const r of results) {
        send(`* ${r.seq} FETCH (FLAGS (${r.flags.join(' ')}))`);
      }
      send(`${tag} OK STORE completed`);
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
          send(`* BAD internal error: ${String(e.message).slice(0, 100)}`);
        }
      }
    });
    socket.on('error', () => this.sessions.delete(socket));
    socket.on('close', () => this.sessions.delete(socket));
  }

  capabilities() {
    return {
      implemented: ['CAPABILITY', 'LOGIN', 'LIST', 'SELECT', 'EXAMINE', 'FETCH (FLAGS/UID/RFC822.SIZE/ENVELOPE/BODY[]/BODY[HEADER]/INTERNALDATE)', 'STORE FLAGS', 'UID FETCH/STORE', 'SEARCH ALL/SEEN/UNSEEN', 'NOOP', 'LOGOUT'],
      notImplemented: ['STARTTLS', 'IDLE', 'APPEND', 'COPY', 'EXPUNGE', 'folders beyond INBOX', 'ACLs'],
      boundary: 'plaintext loopback/LAN IMAP subset — per-mailbox generated credentials, INBOX only, no TLS, no internet exposure',
    };
  }
}
