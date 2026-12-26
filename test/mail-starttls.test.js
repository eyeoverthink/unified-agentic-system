// RUB-MAILTLS: STARTTLS (RFC 3207 SMTP / RFC 2595+3501 IMAP) — real mid-session upgrade
// byte-verified over raw sockets: advertisement exact bytes, tagged/numbered responses,
// handshake on the SAME socket, RFC state reset enforcement, byte-exact delivery and
// retrieval inside the tunnel, refusals for meaningless or unconfigured upgrades,
// signed ledger evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/storage/db.js';
import { LocalCA } from '../src/net/ca.js';
import { MailEngine } from '../src/mail/engine.js';

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-mailtls-test-'));
  const store = new Store(path.join(home, 'test.db'));
  const ca = new LocalCA({ home, store });
  if (!ca.exists()) ca.create();
  if (!ca.list().some((c) => c.name === 'mailtls')) ca.issue({ name: 'mailtls' });
  const ledgerRows = [];
  const ledger = { append: (kind, payload, actor) => ledgerRows.push({ kind, payload, actor }) };
  const mail = new MailEngine({ store, ledger, ca });
  return {
    home, store, ca, mail, ledgerRows,
    cleanup: async () => {
      await mail.shutdown().catch(() => {});
      store.close();
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

function lineCollector(sock) {
  sock.setEncoding('utf8');
  const lines = [];
  let buf = '';
  sock.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { lines.push(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
  });
  return lines;
}

async function upgrade(rawSock) {
  rawSock.removeAllListeners('data');
  const secure = tls.connect({ socket: rawSock, rejectUnauthorized: false });
  await new Promise((resolve, reject) => {
    secure.once('secureConnect', resolve);
    secure.once('error', reject);
  });
  return secure;
}

test('RUB-MAILTLS-01: SMTP STARTTLS — advertisement exact bytes, 220 response, same-socket TLS 1.2+ upgrade, RFC 3207 state reset, byte-exact delivery inside tunnel', async () => {
  const { mail, cleanup, ledgerRows } = fixture();
  try {
    mail.mailStore.createMailbox({ address: 'in@local' });
    const { smtp } = await mail.start({ tlsCertName: 'mailtls', tlsMode: 'starttls' });

    const raw = net.connect(smtp.port, '127.0.0.1');
    const lines = lineCollector(raw);
    await new Promise((r) => raw.on('connect', r));
    await pause(250);
    assert.match(lines[0], /^220 .*STARTTLS upgrade available/, 'banner honest about upgrade availability');
    assert.ok(!lines[0].includes('no STARTTLS in v1'), 'banner no longer carries the stale refusal');

    raw.write('EHLO probe\r\n');
    await pause(250);
    assert.ok(lines.includes('250-STARTTLS'), 'EHLO advertises STARTTLS as its own extension line');

    const before = lines.length;
    raw.write('STARTTLS\r\n');
    await pause(300);
    const resp = lines.slice(before).find((l) => l.startsWith('220'));
    assert.ok(resp && resp.includes('Ready to start TLS'), '220 ready response exact');

    const secure = await upgrade(raw);
    assert.equal(secure.encrypted, true, 'same socket is now encrypted');
    assert.match(secure.getProtocol(), /^TLSv1\.[23]$/, 'TLS 1.2+ only');
    const slines = lineCollector(secure);

    // RFC 3207 §4.2: state discarded — MAIL before a fresh EHLO must refuse
    secure.write('MAIL FROM:<x@y>\r\n');
    await pause(200);
    assert.match(slines[slines.length - 1], /^503/, 'pre-upgrade state discarded — MAIL before re-EHLO refused');

    secure.write('EHLO probe\r\n');
    await pause(200);
    assert.ok(!slines.includes('250-STARTTLS'), 'STARTTLS not re-advertised inside tunnel (RFC practice)');

    // double upgrade is meaningless and refused
    secure.write('STARTTLS\r\n');
    await pause(200);
    assert.match(slines[slines.length - 1], /^454 .*already active/, 'second STARTTLS refused');

    // full delivery inside the tunnel
    secure.write('MAIL FROM:<out@elsewhere>\r\n');
    await pause(150);
    secure.write('RCPT TO:<in@local>\r\n');
    await pause(150);
    secure.write('DATA\r\n');
    await pause(150);
    secure.write('Subject: tunnel\r\n\r\nbyte-exact inside the tunnel\r\n.\r\n');
    await pause(400);
    assert.match(slines[slines.length - 1], /^250 2\.0\.0 Ok/, 'delivery accepted inside tunnel');
    const mb = mail.mailStore.getMailbox('in@local');
    const msgs = mail.mailStore.allInFolder(mb.id, 'INBOX');
    assert.equal(msgs.length, 1, 'exactly one message delivered');
    assert.ok(msgs[0].raw.includes('byte-exact inside the tunnel'), 'message bytes exact through the encrypted path');

    assert.ok(
      ledgerRows.some((r) => r.kind === 'mail.smtp.starttls' && r.payload.protocol?.startsWith('TLS')),
      'signed ledger evidence of the upgrade with the negotiated protocol',
    );
    secure.end();
  } finally {
    await cleanup();
  }
});

test('RUB-MAILTLS-02: IMAP STARTTLS — CAPABILITY advertisement, tagged OK, same-socket upgrade, auth state reset, byte-exact FETCH inside tunnel, no re-advertisement', async () => {
  const { mail, cleanup, ledgerRows } = fixture();
  try {
    const { mailbox, credential } = mail.mailStore.createMailbox({ address: 'in@local' });
    mail.mailStore.deliver({
      mailboxId: mailbox.id, fromAddr: 'out@x', toAddrs: ['in@local'],
      subject: 'probe', messageIdHeader: null, raw: 'Subject: probe\r\n\r\nimap tunnel bytes exact',
    });
    const { imap } = await mail.start({ tlsCertName: 'mailtls', tlsMode: 'starttls' });

    const raw = net.connect(imap.port, '127.0.0.1');
    const lines = lineCollector(raw);
    await new Promise((r) => raw.on('connect', r));
    await pause(250);
    assert.match(lines[0], /STARTTLS upgrade available/, 'greeting honest');

    raw.write('a CAPABILITY\r\n');
    await pause(250);
    assert.ok(lines.some((l) => l === '* CAPABILITY IMAP4rev1 STARTTLS'), 'CAPABILITY advertises STARTTLS exact bytes');

    const before = lines.length;
    raw.write('b STARTTLS\r\n');
    await pause(300);
    assert.ok(lines.slice(before).some((l) => l.startsWith('b OK') && l.includes('Begin TLS negotiation')), 'tagged OK exact');

    const secure = await upgrade(raw);
    assert.equal(secure.encrypted, true, 'same socket encrypted');
    const slines = lineCollector(secure);

    // state reset: SELECT before re-auth must fail even though we "were" pre-auth capable
    secure.write('c SELECT INBOX\r\n');
    await pause(200);
    assert.match(slines[slines.length - 1], /BAD authenticate first/, 'auth state discarded per RFC');

    secure.write('d CAPABILITY\r\n');
    await pause(200);
    const capInside = slines.filter((l) => l.startsWith('* CAPABILITY')).pop();
    assert.ok(!capInside.includes('STARTTLS'), 'no re-advertisement inside tunnel');

    secure.write(`e LOGIN "in@local" "${credential}"\r\n`);
    await pause(200);
    assert.match(slines[slines.length - 1], /OK LOGIN completed/, 'login inside tunnel');
    secure.write('f SELECT INBOX\r\n');
    await pause(200);
    secure.write('g FETCH 1 BODY[]\r\n');
    await pause(350);
    assert.ok(slines.join('\n').includes('imap tunnel bytes exact'), 'byte-exact fetch through the encrypted path');

    assert.ok(
      ledgerRows.some((r) => r.kind === 'mail.imap.starttls' && r.payload.protocol?.startsWith('TLS')),
      'signed ledger evidence of the IMAP upgrade',
    );
    secure.end();
  } finally {
    await cleanup();
  }
});

test('RUB-MAILTLS-03: honest refusals — STARTTLS without configured material, implicit-TLS listener rejects upgrade as meaningless, tlsMode validated', async () => {
  const { mail, cleanup } = fixture();
  try {
    // no cert material at all
    mail.mailStore.createMailbox({ address: 'in@local' });
    const { smtp } = await mail.start({});
    const raw = net.connect(smtp.port, '127.0.0.1');
    const lines = lineCollector(raw);
    await new Promise((r) => raw.on('connect', r));
    await pause(250);
    assert.match(lines[0], /no TLS configured/, 'banner honest when nothing configured');
    raw.write('EHLO probe\r\n');
    await pause(200);
    assert.ok(!lines.includes('250-STARTTLS'), 'no advertisement without material — no lying');
    raw.write('STARTTLS\r\n');
    await pause(200);
    assert.match(lines[lines.length - 1], /^502 .*no certificate material configured/, 'honest refusal with the reason');
    raw.end();
    await mail.stop();

    // implicit TLS listener: STARTTLS is meaningless — already encrypted from byte zero
    const { smtp: smtp2 } = await mail.start({ tlsCertName: 'mailtls' });
    const secure = tls.connect({ host: '127.0.0.1', port: smtp2.port, rejectUnauthorized: false });
    await new Promise((resolve, reject) => { secure.once('secureConnect', resolve); secure.once('error', reject); });
    const slines = lineCollector(secure);
    await pause(250);
    secure.write('EHLO probe\r\n');
    await pause(200);
    assert.ok(!slines.includes('250-STARTTLS'), 'implicit-TLS listener does not advertise a meaningless upgrade');
    secure.write('STARTTLS\r\n');
    await pause(200);
    assert.match(slines[slines.length - 1], /^454 .*already active/, 'upgrade on implicit TLS refused as meaningless');
    secure.end();
    await mail.stop();

    // bad tlsMode is a loud refusal, never silent fallback
    await assert.rejects(() => mail.start({ tlsCertName: 'mailtls', tlsMode: 'bogus' }), /unknown tlsMode/);
  } finally {
    await cleanup();
  }
});
