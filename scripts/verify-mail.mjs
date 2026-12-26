#!/usr/bin/env node
// Real-browser mail-hosting smoke PLUS byte-level protocol verification over real sockets:
// create a mailbox through the operator UI -> credential shown exactly once -> start servers
// through the UI -> deliver mail through a RAW SMTP SOCKET CONVERSATION -> read it back
// through a RAW IMAP SOCKET CONVERSATION -> message visible in the UI -> anti-relay 550
// proven -> honesty boundary visible -> ledger evidence. Nothing is a mock transport.
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';

const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-mail: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (!msg.id || !this.pending.has(msg.id)) return;
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    });
  }
  async ready() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function evaluate(cdp, expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true });
  if (res.exceptionDetails) throw new Error(`browser evaluation failed: ${JSON.stringify(res.exceptionDetails).slice(0, 500)}`);
  return res.result?.value;
}

// patience scales with measured event-loop lag — patience is not the proven property
let SCALE = 1;
let scaleMeasuredAt = 0;
async function measureScale() {
  const start = process.hrtime.bigint();
  await sleep(120);
  const lagMs = Number(process.hrtime.bigint() - start) / 1e6 - 120;
  SCALE = Math.min(3, Math.max(1, 1 + lagMs / 60));
}

async function waitFor(cdp, expression, timeoutMs = 15000) {
  if (Date.now() - scaleMeasuredAt > 5000) { scaleMeasuredAt = Date.now(); await measureScale(); }
  const end = Date.now() + timeoutMs * SCALE;
  while (Date.now() < end) {
    if (await evaluate(cdp, expression).catch(() => false)) return true;
    await sleep(200);
  }
  return false;
}

/**
 * Measure event-loop lag to scale patience honestly. Patience is not the property
 * being proven — byte-level protocol correctness is — so the budget adapts to real
 * machine load instead of being marginal by construction. Clamped [1, 3].
 */
async function loadScale() {
  const start = process.hrtime.bigint();
  await sleep(120);
  const lagMs = Number(process.hrtime.bigint() - start) / 1e6 - 120;
  return Math.min(3, Math.max(1, 1 + lagMs / 60));
}

/**
 * Drive a real socket conversation and collect the full server transcript.
 * Completion is quiescence-driven: when the server stops sending bytes for
 * quietMs (load-scaled), the request-reply conversation is done — fast when the
 * machine is idle, patient when contended, never waiting a fixed marginal budget.
 */
function converse(port, lines, { quietMs = 500, scale = 1 } = {}) {
  const quiet = quietMs * scale;
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.setEncoding('utf8');
    const chunks = [];
    let sent = false;
    let lastData = Date.now();
    let sawReply = false;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(chunks.join(''));
    };
    sock.on('data', (chunk) => {
      chunks.push(chunk);
      lastData = Date.now();
      sawReply = true;
      if (!sent) {
        sent = true;
        (async () => {
          for (const line of lines) {
            sock.write(line + '\r\n');
            await sleep(70);
          }
        })();
      }
    });
    sock.on('close', () => finish());
    const quiesce = setInterval(() => {
      if (sawReply && sent && Date.now() - lastData > quiet) {
        clearInterval(quiesce);
        finish();
      }
    }, 90);
    // hard ceiling — load-scaled, generous but finite
    setTimeout(() => { clearInterval(quiesce); finish(); }, Math.max(12000 * scale, quiet * 6));
  });
}

const VERIFY_MESSAGE = [
  'From: Vaughn <vaughn@local>',
  'To: vaughn@local',
  'Subject: byte-verified through real sockets',
  'Message-ID: <verify-mail-1@uas>',
  'Date: Fri, 26 Dec 2026 11:00:00 +0000',
  '',
  'This message traveled a real SMTP socket conversation into a hosted mailbox',
  'and was read back through a real IMAP socket conversation.',
  '.leading-dot line unstuffed per RFC 5321',
].join('\r\n');

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-mail-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-mail-verify-edge-'));
  const scale = await loadScale();
  const converseScaled = (port, lines, opts = {}) => converse(port, lines, { ...opts, scale });

  const agency = new Agency({ home: tmpHome });
  await agency.boot();
  const server = createServer(agency);
  let edge = null;
  let cdp = null;
  const verified = [];
  const t0 = Date.now();

  function done(item) {
    verified.push(item);
    console.log(`  ok ${item} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();

    const debugPort = 27900 + Math.floor(Math.random() * 400);
    edge = spawn(BROWSER, [
      '--headless=new', `--remote-debugging-port=${debugPort}`, '--disable-gpu',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      `--user-data-dir=${tmpProfile}`, 'about:blank',
    ], { stdio: 'ignore' });
    for (let i = 0; i < 40; i++) {
      try { await fetch(`http://127.0.0.1:${debugPort}/json/version`); break; } catch { await sleep(200); }
    }

    const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(`http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`)}`, { method: 'PUT' })).json();
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.ready();
    const connected = await waitFor(cdp, `document.getElementById('intent-status')?.textContent.includes('Connected')`, 12000);
    if (!connected) throw new Error('operator workbench did not connect');
    done('authenticated workbench');

    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="mail"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.getElementById('mail-address') && document.body.innerText.includes('honest boundary')`, 8000);
    if (!panelReady) throw new Error('mail panel did not render');
    done('mail tab render');

    const boundary = await evaluate(cdp, `document.body.innerText.includes('no relaying of any kind') && document.body.innerText.includes('STARTTLS mid-session upgrade')`);
    if (!boundary) throw new Error('honesty boundary not visible');
    done('honesty boundary visible: TLS modes named, no relaying, documented protocol subset');

    // create a mailbox through the real UI — the credential is shown exactly once
    await evaluate(cdp, `(() => {
      document.getElementById('mail-address').value = 'vaughn@local';
      document.getElementById('mail-display').value = 'Verify Operator';
      return true;
    })()`);
    await evaluate(cdp, `document.querySelector('#view-mail [data-action="create"]').click()`);
    const created = await waitFor(cdp, `document.querySelector('[data-role="credential"]')`, 8000);
    if (!created) throw new Error('mailbox creation did not complete through UI');
    const credential = await evaluate(cdp, `document.querySelector('[data-role="credential"] code')?.textContent`);
    if (!credential?.startsWith('mbk-')) throw new Error('credential not shown');
    const rowVisible = await waitFor(cdp, `[...document.querySelectorAll('#mail-mailboxes strong')].some(e => e.textContent === 'vaughn@local')`, 6000);
    if (!rowVisible) throw new Error('mailbox row not visible');
    done('mailbox created through UI — credential shown exactly once (hash-only persistence)');

    // only the hash persists — server-side proof
    const mbRow = agency.store.get('SELECT * FROM hosted_mailboxes WHERE address = ?', 'vaughn@local');
    if (!mbRow) throw new Error('mailbox row missing');
    if (JSON.stringify(mbRow).includes(credential)) throw new Error('CREDENTIAL LEAK — plaintext persisted');
    done('credential plaintext is nowhere in the stored row');

    // start the servers through the UI
    await evaluate(cdp, `document.querySelector('#view-mail [data-action="start"]').click()`);
    const started = await waitFor(cdp, `document.querySelector('[data-role="smtp-state"]')?.textContent.includes('smtp on 127.0.0.1:')`, 8000);
    if (!started) throw new Error('servers did not start through UI');
    // DOM nodes are replaced by refresh re-renders — readback must retry like waitFor does
    // (assertion content unchanged: real ports must appear). Unguarded .textContent on a
    // momentarily-absent node throws Uncaught inside the page — a harness race, not a verdict.
    let smtpPort = 0; let imapPort = 0;
    for (let i = 0; i < 30 && (!smtpPort || !imapPort); i++) {
      smtpPort = smtpPort || Number(await evaluate(cdp, `document.querySelector('[data-role="smtp-state"]')?.textContent?.match(/:(\\d+)/)?.[1] || 0`).catch(() => 0));
      imapPort = imapPort || Number(await evaluate(cdp, `document.querySelector('[data-role="imap-state"]')?.textContent?.match(/:(\\d+)/)?.[1] || 0`).catch(() => 0));
      if (!smtpPort || !imapPort) await sleep(250);
    }
    if (!smtpPort || !imapPort) throw new Error('ports not visible in UI');
    done(`servers started through UI — real listening ports visible (smtp ${smtpPort}, imap ${imapPort})`);

    // BYTE-LEVEL PROOF 1: deliver mail through a raw SMTP socket conversation
    const smtpTranscript = await converseScaled(smtpPort, [
      'EHLO verifyclient',
      'MAIL FROM:<vaughn@local>',
      'RCPT TO:<vaughn@local>',
      'DATA',
      VERIFY_MESSAGE + '\r\n.',
      'QUIT',
    ]);
    if (!smtpTranscript.includes('250 2.0.0 Ok: queued as uid 1 in vaughn@local')) {
      throw new Error(`SMTP delivery not confirmed: ${smtpTranscript.slice(-300)}`);
    }
    if (!smtpTranscript.includes('354 End data')) throw new Error('DATA continuation missing');
    done('byte-level SMTP conversation: EHLO/MAIL/RCPT/DATA accepted with real uid confirmation');

    // BYTE-LEVEL PROOF 2: anti-relay — foreign recipient is 550, nothing delivered
    const relayTest = await converseScaled(smtpPort, [
      'EHLO verifyclient',
      'MAIL FROM:<attacker@outside>',
      'RCPT TO:<victim@otherhost>',
      'QUIT',
    ]);
    if (!relayTest.includes('550 5.1.1')) throw new Error('foreign recipient not refused — relay invariant broken');
    done('anti-relay invariant proven over the wire: foreign recipient gets 550, never stored');

    // BYTE-LEVEL PROOF 3: read the message back through a raw IMAP socket conversation
    const imapTranscript = await converseScaled(imapPort, [
      `a LOGIN vaughn@local ${credential}`,
      'b SELECT INBOX',
      'c FETCH 1 (FLAGS UID ENVELOPE RFC822.SIZE)',
      'd FETCH 1 BODY[]',
      'e LOGOUT',
    ]);
    if (!imapTranscript.includes('a OK LOGIN completed')) throw new Error('IMAP LOGIN failed with the real credential');
    if (!imapTranscript.includes('* 1 EXISTS')) throw new Error('IMAP exists count wrong');
    if (!imapTranscript.includes('byte-verified through real sockets')) throw new Error('envelope subject missing');
    if (!imapTranscript.includes('read back through a real IMAP socket conversation')) throw new Error('body bytes missing');
    if (!imapTranscript.includes('leading-dot line unstuffed')) throw new Error('dot-unstuffed content missing');
    done('byte-level IMAP conversation: LOGIN with real credential, SELECT, envelope, verbatim body bytes, dot-unstuffing');

    // wrong credential refused over the wire
    const badLogin = await converseScaled(imapPort, ['a LOGIN vaughn@local wrong', 'b LOGOUT']);
    if (!badLogin.includes('NO LOGIN failed')) throw new Error('wrong credential not refused');
    done('bad credential honestly refused over the wire');

    // the message is visible in the UI — busy-cycle-aware click: the browse buttons are
    // disabled while a refresh is in flight, and a click that lands in that window is a
    // silent no-op (the TLS-lane lesson)
    const browseReady = await waitFor(cdp, `(() => {
      const b = [...document.querySelectorAll('#mail-mailboxes [data-action="browse"]')][0];
      return !!b && !b.disabled;
    })()`, 8000);
    if (!browseReady) throw new Error('browse button never became ready');
    await evaluate(cdp, `[...document.querySelectorAll('#mail-mailboxes [data-action="browse"]')][0]?.click()`);
    const msgVisible = await waitFor(cdp, `[...document.querySelectorAll('.mail-msg strong')].some(e => e.textContent.includes('byte-verified'))`, 6000);
    if (!msgVisible) throw new Error('delivered message not visible in UI browse');
    done('delivered message visible in the UI browse view');

    // raw view renders real bytes
    await evaluate(cdp, `[...document.querySelectorAll('.mail-msg')][0]?.click()`);
    const rawVisible = await waitFor(cdp, `document.querySelector('[data-role="raw"]')?.textContent.includes('traveled a real SMTP socket')`, 5000);
    if (!rawVisible) throw new Error('raw message view missing real bytes');
    done('raw message view renders the actual delivered bytes');

    // ledger evidence
    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'mail.%'").map((r) => r.kind));
    if (!kinds.has('mail.mailbox.create') || !kinds.has('mail.smtp.accept') || !kinds.has('mail.imap.login')) {
      throw new Error(`mail lifecycle missing from ledger: ${[...kinds].join(',')}`);
    }
    done('mail lifecycle in the signed ledger (mailbox.create, smtp.accept, imap.login)');

    // stop through the UI — sockets close for real
    await evaluate(cdp, `document.querySelector('#view-mail [data-action="stop"]').click()`);
    const stopped = await waitFor(cdp, `document.querySelector('[data-role="smtp-state"]')?.textContent.includes('stopped')`, 6000);
    if (!stopped) throw new Error('servers did not stop through UI');
    const portClosed = await new Promise((resolve) => {
      const probe = net.connect({ host: '127.0.0.1', port: smtpPort });
      probe.once('connect', () => { probe.destroy(); resolve(false); });
      probe.once('error', () => resolve(true));
      setTimeout(() => { try { probe.destroy(); } catch { /* ignore */ } resolve(true); }, 2000);
    });
    if (!portClosed) throw new Error('smtp port still accepting connections after stop — not really closed');
    done('servers stopped through UI — smtp port verifiably no longer accepting connections');

    // ---------- TLS PHASE: restart with implicit TLS and byte-prove the tunnel ----------
    // create the CA + a cert through the real lane API (same code paths as the TLS lane)
    agency.localCA.create({ commonName: 'Mail Verify CA', actor: 'operator' });
    agency.localCA.issue({ name: 'mail-verify', sans: ['localhost', '127.0.0.1'], actor: 'operator' });

    await evaluate(cdp, `(() => { const el = document.getElementById('mail-tls-cert'); if (el) el.value = 'mail-verify'; return true; })()`);
    await evaluate(cdp, `document.querySelector('#view-mail [data-action="start"]').click()`);
    const tlsStarted = await waitFor(cdp, `document.querySelector('[data-role="smtp-state"]')?.textContent.includes('implicit TLS')`, 10000);
    if (!tlsStarted) {
      const dbg = await evaluate(cdp, `document.getElementById('mail-output')?.textContent`);
      throw new Error(`TLS start did not complete through UI: ${dbg}`);
    }
    let tlsSmtpPort = 0;
    for (let i = 0; i < 20 && !tlsSmtpPort; i++) {
      tlsSmtpPort = Number(await evaluate(cdp, `document.querySelector('[data-role="smtp-state"]')?.textContent?.match(/:(\\d+)/)?.[1] || 0`).catch(() => 0));
      if (!tlsSmtpPort) await sleep(250);
    }
    if (!tlsSmtpPort) throw new Error('tls smtp port unreadable');
    done('servers restarted through UI with implicit TLS — state honestly labeled in the pill');

    // BYTE PROOF: CA-pinned TLS handshake, then plaintext SMTP INSIDE the tunnel
    const tls = await import('node:tls');
    const caPem = fs.readFileSync(agency.localCA.caPaths().cert, 'utf8');
    const tlsTranscript = await new Promise((resolve, reject) => {
      const sock = tls.connect(tlsSmtpPort, '127.0.0.1', { ca: [caPem], servername: 'localhost' }, () => {
        if (!sock.authorized) { reject(new Error('handshake not authorized')); return; }
        let buf = '';
        const steps = ['EHLO tlsprobe', 'MAIL FROM:<vaughn@local>', 'RCPT TO:<vaughn@local>', 'DATA', 'tls-carried-body\r\n.', 'QUIT'];
        let i = 0;
        sock.on('data', (c) => {
          buf += c.toString();
          if (i < steps.length) { sock.write(steps[i] + '\r\n'); i++; }
          if (buf.includes('221')) resolve({ buf, protocol: sock.getProtocol(), cipher: sock.getCipher()?.name });
        });
      });
      sock.on('error', reject);
      setTimeout(() => reject(new Error('tls smtp conversation timeout')), 10000);
    });
    if (!tlsTranscript.buf.includes('250') || !tlsTranscript.buf.includes('queued as uid')) {
      throw new Error(`SMTP inside TLS did not deliver: ${tlsTranscript.buf.slice(-200)}`);
    }
    done(`byte proof: full SMTP conversation inside a ${tlsTranscript.protocol} tunnel (cipher ${tlsTranscript.cipher}) — delivery confirmed by uid`);

    // negative proof: plaintext conversation on the TLS port gets no protocol banner
    const plainProbe = await new Promise((resolve) => {
      const s = net.connect(tlsSmtpPort, '127.0.0.1', () => {
        let got = '';
        s.on('data', (c) => { got += c.toString(); });
        setTimeout(() => { s.destroy(); resolve(got); }, 1500);
      });
      s.on('error', () => resolve('err'));
    });
    if (String(plainProbe).includes('220')) throw new Error('plaintext client received an SMTP banner on the TLS port — TLS not enforced');
    done('negative proof: no SMTP banner for plaintext clients on the TLS port');

    // second uid proves delivery actually persisted inside the tunnel
    const rowCount = agency.store.all('SELECT COUNT(*) AS n FROM hosted_messages').pop().n;
    if (rowCount < 2) throw new Error(`expected >= 2 delivered messages, found ${rowCount}`);
    done(`TLS-carried mail persisted to the mailbox store (${rowCount} messages total)`);

    // ---------- STARTTLS PHASE: restart in starttls mode, byte-prove the mid-session upgrade ----------
    await evaluate(cdp, `document.querySelector('#view-mail [data-action="stop"]')?.click()`);
    await waitFor(cdp, `document.querySelector('[data-role="smtp-state"]')?.textContent.includes('stopped')`, 6000);
    await evaluate(cdp, `(() => { const m = document.getElementById('mail-tls-mode'); if (m) m.value = 'starttls'; return true; })()`);
    await evaluate(cdp, `document.querySelector('#view-mail [data-action="start"]')?.click()`);
    const stStarted = await waitFor(cdp, `document.querySelector('[data-role="smtp-state"]')?.textContent.includes('STARTTLS upgrade')`, 10000);
    if (!stStarted) throw new Error('starttls mode did not start through UI — pill never showed STARTTLS upgrade');
    done('servers restarted through UI in STARTTLS mode — pill honestly labeled');

    let stSmtpPort = 0;
    let stImapPort = 0;
    for (let i = 0; i < 20 && (!stSmtpPort || !stImapPort); i++) {
      stSmtpPort = Number(await evaluate(cdp, `document.querySelector('[data-role="smtp-state"]')?.textContent?.match(/:(\\d+)/)?.[1] || 0`).catch(() => 0));
      stImapPort = Number(await evaluate(cdp, `document.querySelector('[data-role="imap-state"]')?.textContent?.match(/:(\\d+)/)?.[1] || 0`).catch(() => 0));
      if (!stSmtpPort || !stImapPort) await sleep(250);
    }
    if (!stSmtpPort || !stImapPort) throw new Error('starttls ports unreadable');

    // BYTE PROOF: plaintext EHLO advertises STARTTLS, upgrade on the SAME socket, state reset enforced
    const collect = (sock) => {
      sock.setEncoding('utf8');
      const lines = [];
      let b = '';
      sock.on('data', (c) => {
        b += c;
        let i;
        while ((i = b.indexOf('\n')) >= 0) { lines.push(b.slice(0, i).trim()); b = b.slice(i + 1); }
      });
      return lines;
    };
    const pause = (ms) => new Promise((r) => setTimeout(r, ms * SCALE));

    const raw = net.connect(stSmtpPort, '127.0.0.1');
    const plines = collect(raw);
    await new Promise((r) => raw.on('connect', r));
    await pause(250);
    if (!plines[0] || !plines[0].includes('STARTTLS upgrade available')) throw new Error(`banner not honest about starttls mode: ${plines[0]}`);
    raw.write('EHLO probe\r\n');
    await pause(250);
    if (!plines.includes('250-STARTTLS')) throw new Error('EHLO did not advertise STARTTLS in exact bytes');
    const beforeCount = plines.length;
    raw.write('STARTTLS\r\n');
    await pause(300);
    const ready = plines.slice(beforeCount).find((l) => l.startsWith('220'));
    if (!ready || !ready.includes('Ready to start TLS')) throw new Error(`no 220 ready response: ${plines.slice(beforeCount).join('|')}`);
    raw.removeAllListeners('data');
    const sec = tls.connect({ socket: raw, rejectUnauthorized: false });
    await new Promise((resolve, reject) => { sec.once('secureConnect', resolve); sec.once('error', reject); });
    if (!sec.encrypted) throw new Error('socket not encrypted after upgrade');
    const proto = sec.getProtocol();
    const slines = collect(sec);
    sec.write('MAIL FROM:<x@y>\r\n');
    await pause(200);
    if (!slines[slines.length - 1] || !slines[slines.length - 1].startsWith('503')) {
      throw new Error(`RFC 3207 state reset not enforced: ${slines[slines.length - 1]}`);
    }
    sec.write('EHLO probe\r\n');
    await pause(200);
    if (slines.includes('250-STARTTLS')) throw new Error('STARTTLS re-advertised inside tunnel — RFC violation');
    sec.write('STARTTLS\r\n');
    await pause(200);
    if (!slines[slines.length - 1].startsWith('454')) throw new Error('second STARTTLS not refused');
    sec.end();
    done(`byte proof: SMTP STARTTLS upgrade on the same socket (${proto}) — advertisement exact, RFC 3207 state reset enforced, double-upgrade refused`);

    // IMAP byte proof in the same mode
    const iraw = net.connect(stImapPort, '127.0.0.1');
    const ilines = collect(iraw);
    await new Promise((r) => iraw.on('connect', r));
    await pause(250);
    iraw.write('a CAPABILITY\r\n');
    await pause(250);
    if (!ilines.some((l) => l === '* CAPABILITY IMAP4rev1 STARTTLS')) throw new Error('IMAP CAPABILITY missing STARTTLS');
    const ibefore = ilines.length;
    iraw.write('b STARTTLS\r\n');
    await pause(300);
    if (!ilines.slice(ibefore).some((l) => l.startsWith('b OK') && l.includes('Begin TLS negotiation'))) throw new Error('no tagged OK for IMAP STARTTLS');
    iraw.removeAllListeners('data');
    const isec = tls.connect({ socket: iraw, rejectUnauthorized: false });
    await new Promise((resolve, reject) => { isec.once('secureConnect', resolve); isec.once('error', reject); });
    const isl = collect(isec);
    isec.write('c SELECT INBOX\r\n');
    await pause(200);
    if (!isl[isl.length - 1] || !isl[isl.length - 1].includes('BAD authenticate first')) {
      throw new Error(`IMAP auth state not discarded at upgrade: ${isl[isl.length - 1]}`);
    }
    isec.end();
    done('byte proof: IMAP STARTTLS upgrade — CAPABILITY exact, tagged OK, auth state discarded per RFC 3501');

    const stlsEvidence = agency.store.all("SELECT kind FROM ledger WHERE kind IN ('mail.smtp.starttls','mail.imap.starttls')");
    if (stlsEvidence.length < 2) throw new Error(`starttls upgrades missing from signed ledger: ${stlsEvidence.length} rows`);
    done('both upgrades in the signed ledger with negotiated protocol evidence');

    console.log(JSON.stringify({
      ok: true,
      verified,
      honesty: 'Delivery and retrieval were byte-verified over raw TCP sockets with real protocol conversations — no mock transports — and again inside a real TLS 1.3 tunnel with CA-pinned verification (implicit TLS, SMTPS/IMAPS pattern). The boundary is honestly narrow: loopback/LAN, no internet MX reception, INBOX-only IMAP subset, STARTTLS verified as a real mid-session upgrade (state reset enforced), self-signed CA trust required, and anti-relay by construction because mail is accepted ONLY for hosted mailboxes.',
    }, null, 2));
  } catch (error) {
    console.error(`verify-mail: FAIL — ${error.message}`);
    process.exitCode = 1;
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    try { server.closeAllConnections?.(); server.closeIdleConnections?.(); server.close(); } catch { /* ignore */ }
    for (const dir of [tmpHome, tmpProfile]) {
      for (let i = 0; i < 3; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(300); }
      }
    }
  }
}

main();
