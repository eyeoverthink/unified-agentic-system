// RUB-MAIL tests: byte-level SMTP/IMAP protocol verification over real sockets.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/db.js';
import { Ledger } from '../src/core/ledger.js';
import { Keyring } from '../src/core/identity.js';
import { MailEngine } from '../src/mail/engine.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-mail-test-'));
  const store = new Store(path.join(home, 'test.db'));
  const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
  const mail = new MailEngine({ store, ledger });
  const cleanup = async () => {
    try { await mail.shutdown(); } catch { /* ignore */ }
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); return; } catch { await sleep(250); }
    }
  };
  return { home, store, ledger, mail, cleanup };
}

/** Drive a real socket conversation: send lines in order, collect the full transcript. */
function converse(port, lines, { waitMs = 700 } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.setEncoding('utf8');
    const chunks = [];
    let sent = false;
    sock.on('data', (chunk) => {
      chunks.push(chunk);
      if (!sent) {
        sent = true;
        // send commands one per short tick after the greeting so ordering is deterministic
        (async () => {
          for (const line of lines) {
            sock.write(line + '\r\n');
            await sleep(70);
          }
          setTimeout(() => { try { sock.end(); } catch { /* ignore */ } }, waitMs);
        })();
      }
    });
    sock.on('close', () => resolve(chunks.join('')));
    setTimeout(() => { try { sock.destroy(); } catch { /* ignore */ } resolve(chunks.join('')); }, waitMs + lines.length * 100 + 2500);
  });
}

const TEST_MESSAGE = [
  'From: Vaughn <vaughn@local>',
  'To: vaughn@local',
  'Subject: byte-verified sovereign loop',
  'Message-ID: <rub-mail-1@uas>',
  'Date: Fri, 26 Dec 2026 10:00:00 +0000',
  '',
  'These bytes traveled real TCP sockets through a real SMTP server.',
  '.this line had a leading dot, unstuffed per RFC 5321',
].join('\r\n');

test('RUB-MAIL-01: byte-level SMTP conversation — greeting, envelope validation, DATA delivery with uid confirmation', async () => {
  const { mail, cleanup } = fixture();
  try {
    mail.mailStore.createMailbox({ address: 'vaughn@local' });
    const { smtp } = await mail.start({});

    const convo = await converse(smtp.port, [
      'EHLO verifyclient',
      'MAIL FROM:<sender@elsewhere>',
      'RCPT TO:<vaughn@local>',
      'DATA',
      TEST_MESSAGE + '\r\n.',
      'QUIT',
    ]);
    assert.match(convo, /220 .*SMTP ready/, 'greeting on connect');
    assert.match(convo, /250 2\.1\.0 sender/, 'MAIL accepted');
    assert.match(convo, /250 2\.1\.5 recipient/, 'RCPT accepted');
    assert.match(convo, /354 End data/, 'DATA continuation');
    assert.match(convo, /250 2\.0\.0 Ok: queued as uid 1 in vaughn@local/, 'delivery confirmed with real uid');
    assert.match(convo, /221 2\.0\.0/, 'QUIT closing');

    // the message is really in the store with correct metadata extraction
    const msgs = mail.mailStore.listMessages(mail.mailStore.getMailbox('vaughn@local').id);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].subject, 'byte-verified sovereign loop');
    assert.equal(msgs[0].uid, 1);
    assert.ok(msgs[0].size > 100);
  } finally {
    await cleanup();
  }
});

test('RUB-MAIL-02: anti-relay invariant — unknown recipients get 550, never delivered; protocol subset honest about what is missing', async () => {
  const { mail, cleanup } = fixture();
  try {
    mail.mailStore.createMailbox({ address: 'vaughn@local' });
    const { smtp } = await mail.start({});

    const convo = await converse(smtp.port, [
      'EHLO verifyclient',
      'MAIL FROM:<attacker@outside>',
      'RCPT TO:<victim@otherhost>',
      'VRFY vaughn@local',
      'STARTTLS',
      'DATA',
      'QUIT',
    ]);
    assert.match(convo, /550 5\.1\.1.*not a hosted mailbox.*does not relay/, 'foreign recipient refused — anti-relay by construction');
    assert.match(convo, /252 .*enumeration resistance is deliberate/, 'VRFY refused');
    assert.match(convo, /502 5\.5\.1 STARTTLS not available — no certificate material configured/, 'STARTTLS honestly refused when no upgrade material exists');
    assert.match(convo, /503 5\.5\.1 need RCPT first/, 'DATA without valid recipient refused');

    // nothing was delivered anywhere
    const mb = mail.mailStore.getMailbox('vaughn@local');
    assert.equal(mail.mailStore.messageCount(mb.id), 0, 'refused mail is not stored');

    // sequence enforcement
    const convo2 = await converse(smtp.port, ['MAIL FROM:<x@y>', 'QUIT']);
    assert.match(convo2, /503 5\.5\.1 send HELO/, 'MAIL before HELO rejected');
  } finally {
    await cleanup();
  }
});

test('RUB-MAIL-03: byte-level IMAP conversation — auth, select, fetch envelope+body, dot-unstuffing, flags; bad credentials refused', async () => {
  const { mail, cleanup } = fixture();
  try {
    const { mailbox, credential } = mail.mailStore.createMailbox({ address: 'vaughn@local' });
    const { smtp, imap } = await mail.start({});

    // deliver through the real SMTP path first — the loop is the point
    await converse(smtp.port, [
      'EHLO verifyclient', 'MAIL FROM:<vaughn@local>', 'RCPT TO:<vaughn@local>',
      'DATA', TEST_MESSAGE + '\r\n.', 'QUIT',
    ]);
    assert.equal(mail.mailStore.messageCount(mailbox.id), 1, 'smtp leg delivered');

    const convo = await converse(imap.port, [
      `a LOGIN vaughn@local ${credential}`,
      'b SELECT INBOX',
      'c FETCH 1 (FLAGS UID RFC822.SIZE ENVELOPE)',
      'd FETCH 1 BODY[]',
      'e STORE 1 +FLAGS (\\Flagged)',
      'f SEARCH UNSEEN',
      'g LOGOUT',
    ]);
    assert.match(convo, /a OK LOGIN completed/, 'credential auth works');
    assert.match(convo, /\* 1 EXISTS/, 'message visible after select');
    assert.match(convo, /UID 1/, 'fetch returns uid');
    assert.match(convo, /ENVELOPE \(.*byte-verified sovereign loop/, 'envelope carries the real subject');
    assert.match(convo, /traveled real TCP sockets/, 'body bytes returned verbatim');
    assert.match(convo, /this line had a leading dot/, 'dot-unstuffed line intact');
    assert.doesNotMatch(convo, /\.\.this line/, 'no double-dot artifacts');
    assert.match(convo, /\* 1 FETCH \(FLAGS \([^)]*\\Flagged/, 'store flags applied and reported');
    assert.match(convo, /g OK LOGOUT/, 'clean logout');

    // bad credentials honestly refused
    const bad = await converse(imap.port, ['a LOGIN vaughn@local wrong-credential', 'b LOGOUT']);
    assert.match(bad, /NO LOGIN failed/, 'bad credential refused');
    // unauthenticated command enforcement
    const unauth = await converse(imap.port, ['a SELECT INBOX', 'b LOGOUT']);
    assert.match(unauth, /BAD authenticate first/, 'unauthenticated select refused');
  } finally {
    await cleanup();
  }
});

test('RUB-MAIL-04: implicit TLS — SMTP/IMAP inside a real TLS tunnel, plaintext refused at the port, honest fallbacks never silent', async () => {
  const { LocalCA, opensslAvailable } = await import('../src/net/ca.js');
  if (!opensslAvailable()) return; // substrate absent — the refusal path is covered in verify-tls
  const tls = await import('node:tls');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-mailtls-test-'));
  const store = new Store(path.join(home, 't.db'));
  const ledger = new Ledger(store, new Keyring(path.join(home, 'keys')), 'test');
  const ca = new LocalCA({ home, store, ledger });
  const mail = new MailEngine({ store, ledger, ca });
  try {
    ca.create({ commonName: 'Test CA' });
    ca.issue({ name: 'mail-test', sans: ['localhost', '127.0.0.1'] });
    const { credential } = await mail.mailStore.createMailbox({ address: 'vaughn@local', actor: 'operator' });

    // honest refusal: bogus cert name never silently falls back to plaintext
    await assert.rejects(mail.start({ tlsCertName: 'does-not-exist' }), /no certificate named/);
    assert.deepEqual(mail.running(), { smtp: null, imap: null }, 'failed TLS start leaves nothing running');

    await mail.start({ tlsCertName: 'mail-test' });
    const running = mail.running();
    assert.equal(running.smtp.tls, true, 'running state honestly reports tls');
    assert.equal(running.imap.tls, true);

    // full SMTP conversation inside the TLS tunnel
    const caPem = fs.readFileSync(ca.caPaths().cert, 'utf8');
    const CRLF = '\r\n';
    const smtpResult = await new Promise((resolve, reject) => {
      const sock = tls.connect(running.smtp.port, '127.0.0.1', { ca: [caPem], servername: 'localhost' }, () => {
        assert.ok(sock.authorized);
        let buf = '';
        const steps = ['EHLO tlstest', 'MAIL FROM:<vaughn@local>', 'RCPT TO:<vaughn@local>', 'DATA', 'tls test body' + CRLF + '.', 'QUIT'];
        let i = 0;
        sock.on('data', (c) => {
          buf += c.toString();
          if (i < steps.length) { sock.write(steps[i] + CRLF); i++; }
          if (buf.includes('221')) resolve(buf);
        });
      });
      sock.on('error', reject);
      setTimeout(() => reject(new Error('smtp tls timeout')), 8000);
    });
    assert.match(smtpResult, /queued as uid 1/, 'delivery inside the tunnel confirmed by uid');

    // IMAP inside the tunnel — the mail delivered over TLS reads back over TLS
    const imapResult = await new Promise((resolve, reject) => {
      const sock = tls.connect(running.imap.port, '127.0.0.1', { ca: [caPem], servername: 'localhost' }, () => {
        let buf = '';
        const steps = [`a LOGIN vaughn@local ${credential}`, 'b SELECT INBOX', 'c FETCH 1 BODY[]', 'd LOGOUT'];
        let i = 0;
        sock.on('data', (c) => {
          buf += c.toString();
          if (i < steps.length) { sock.write(steps[i] + CRLF); i++; }
          if (buf.includes('d OK')) resolve(buf);
        });
      });
      sock.on('error', reject);
      setTimeout(() => reject(new Error('imap tls timeout')), 8000);
    });
    assert.match(imapResult, /tls test body/, 'TLS-delivered body reads back through the TLS IMAP tunnel');

    // negative: plaintext client gets no SMTP banner on the TLS port
    const plain = await new Promise((resolve) => {
      const s = net.connect(running.smtp.port, '127.0.0.1', () => {
        let got = '';
        s.on('data', (c) => { got += c.toString(); });
        setTimeout(() => { s.destroy(); resolve(got); }, 1200);
      });
      s.on('error', () => resolve('err'));
    });
    assert.ok(!String(plain).includes('220'), 'no SMTP banner for plaintext on the TLS port');

    // ledger carries tls truth
    const startRow = store.all("SELECT * FROM ledger WHERE kind = 'mail.servers.start'").pop();
    const data = JSON.parse(startRow.data || '{}');
    assert.equal(data.tls, true, 'ledger records tls mode honestly');
    assert.equal(data.tlsCertName, 'mail-test');
  } finally {
    await mail.shutdown().catch(() => {});
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(home, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 250)); }
    }
  }
});
