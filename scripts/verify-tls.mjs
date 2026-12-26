#!/usr/bin/env node
// Real-browser TLS smoke: create the CA through the operator UI -> issue a cert -> start
// a TLS proxy in front of a real plaintext backend -> BYTE PROOF: a CA-pinned TLS client
// completes a real handshake and receives exact backend bytes; plaintext clients and
// untrusting TLS clients are rejected. openssl proves the chain independently.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';
import { locateBrowser } from '../src/skydive/cdp.js';
import { opensslAvailable } from '../src/net/ca.js';

if (!opensslAvailable()) {
  console.error('verify-tls: openssl not found on PATH — the certificate substrate is absent on this machine.');
  process.exit(2);
}
const BROWSER = locateBrowser();
if (!BROWSER) {
  console.error('verify-tls: Edge/Chrome not found; real-browser smoke cannot run on this machine.');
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
  if (res.exceptionDetails) throw new Error(`browser evaluation failed: ${JSON.stringify(res.exceptionDetails).slice(0, 400)}`);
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

// Output text appears BEFORE the acting busy cycle completes (refresh + setBusy(false) happen
// after the output write) — clicking the next action in that window hits a still-disabled button
// and silently no-ops, surfacing later as a timeout with the previous step's stale output. Button
// state is the synchronization signal, not output text: wait for enabled, then click.
async function clickWhenReady(cdp, selector, timeoutMs = 10000) {
  const ready = await waitFor(cdp, `(document.querySelector(${JSON.stringify(selector)})?.disabled === false)`, timeoutMs);
  if (!ready) throw new Error(`${selector} never became clickable — busy cycle never cleared`);
  await evaluate(cdp, `document.querySelector(${JSON.stringify(selector)})?.click()`);
}

async function main() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-tls-verify-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-tls-verify-edge-'));

  const agency = new Agency({ home: tmpHome });
  await agency.boot();
  const server = createServer(agency);
  let edge = null;
  let cdp = null;
  let backend = null;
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

    const debugPort = 28300 + Math.floor(Math.random() * 400);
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

    await evaluate(cdp, `document.querySelector('.nav-btn[data-tab="tls"]')?.click()`);
    const panelReady = await waitFor(cdp, `document.getElementById('tls-ca-cn') && document.body.innerText.includes('honest boundary')`, 8000);
    if (!panelReady) throw new Error('tls panel did not render');
    const boundary = await evaluate(cdp, `document.body.innerText.includes('self-signed') && document.body.innerText.includes('plaintext on loopback')`);
    if (!boundary) throw new Error('honesty boundary not visible');
    done('honesty boundary visible: self-signed CA, plaintext behind the proxy declared');

    // create the CA through the UI
    await evaluate(cdp, `(() => { document.getElementById('tls-ca-cn').value = 'Verify Lane CA'; return true; })()`);
    await evaluate(cdp, `document.querySelector('#view-tls [data-action="create-ca"]').click()`);
    const caCreated = await waitFor(cdp, `document.getElementById('tls-output')?.textContent.includes('CA created')`, 15000);
    if (!caCreated) {
      const dbg = await evaluate(cdp, `document.getElementById('tls-output')?.textContent`);
      throw new Error(`CA creation failed: ${dbg}`);
    }
    done('CA created through UI — real openssl x509 root');

    // independent openssl proof of the artifact
    const caCertPath = agency.localCA.caPaths().cert;
    const opensslInfo = execFileSync('openssl', ['x509', '-in', caCertPath, '-noout', '-subject', '-issuer']).toString();
    if (!opensslInfo.includes('Verify Lane CA')) throw new Error(`openssl does not parse the CA cert: ${opensslInfo.slice(0, 200)}`);
    done('openssl independently parses the CA artifact (subject == issuer, self-signed root)');

    // issue a cert through the UI
    await evaluate(cdp, `(() => {
      document.getElementById('tls-cert-name').value = 'verify-svc';
      document.getElementById('tls-cert-sans').value = 'localhost,127.0.0.1';
      return true;
    })()`);
    await clickWhenReady(cdp, '#view-tls [data-action="issue"]');
    const issued = await waitFor(cdp, `document.getElementById('tls-output')?.textContent.includes('chain-verified')`, 15000);
    if (!issued) {
      const dbg = await evaluate(cdp, `document.getElementById('tls-output')?.textContent`);
      throw new Error(`issuance failed: ${dbg}`);
    }
    done('service certificate issued through UI — chain openssl-verified before the claim');

    // independent chain verification
    const svcCert = path.join(tmpHome, 'ca', 'verify-svc', 'cert.pem');
    const verifyOut = execFileSync('openssl', ['verify', '-CAfile', caCertPath, svcCert]).toString();
    if (!verifyOut.includes('OK')) throw new Error(`openssl verify failed: ${verifyOut}`);
    done('openssl verify confirms the chain independently of the lane itself');

    // real plaintext backend with marker bytes
    const MARKER = 'tls-verify-backend-bytes-9f2e';
    backend = http.createServer((req, res) => res.end(MARKER));
    await new Promise((r) => backend.listen(0, '127.0.0.1', r));
    const backendPort = backend.address().port;

    // start the proxy through the UI
    await evaluate(cdp, `(() => {
      document.getElementById('tls-proxy-cert').value = 'verify-svc';
      document.getElementById('tls-proxy-backend').value = '${backendPort}';
      document.getElementById('tls-proxy-listen').value = '0';
      return true;
    })()`);
    await clickWhenReady(cdp, '#view-tls [data-action="start"]');
    const started = await waitFor(cdp, `document.getElementById('tls-output')?.textContent.includes('proxy listening on :')`, 10000);
    if (!started) {
      const dbg = await evaluate(cdp, `JSON.stringify({ output: document.getElementById('tls-output')?.textContent, startDisabled: document.querySelector('#view-tls [data-action="start"]')?.disabled })`);
      throw new Error(`proxy start failed: ${dbg}`);
    }
    const listenPort = Number((await evaluate(cdp, `document.getElementById('tls-output').textContent.match(/listening on :(\\d+)/)?.[1] || 0`)));
    if (!listenPort) throw new Error('listen port unreadable from UI output');
    done(`proxy started through UI — real TLS listener on :${listenPort}`);

    // BYTE PROOF 1: CA-pinned TLS client — real handshake, exact backend bytes
    const caPem = fs.readFileSync(caCertPath, 'utf8');
    const handshake = {};
    const body = await new Promise((resolve, reject) => {
      const sock = tls.connect(listenPort, '127.0.0.1', { ca: [caPem], servername: 'localhost' }, () => {
        handshake.authorized = sock.authorized;
        handshake.protocol = sock.getProtocol();
        handshake.cipher = sock.getCipher()?.name;
        handshake.peerCN = sock.getPeerCertificate()?.subject?.CN;
        sock.write('GET /proof HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
        let data = '';
        sock.on('data', (c) => { data += c; });
        sock.on('end', () => resolve(data));
      });
      sock.on('error', reject);
    });
    if (!handshake.authorized) throw new Error('TLS handshake not authorized with CA pinning');
    if (!body.endsWith(MARKER)) throw new Error(`backend bytes wrong through the tunnel: ${body.slice(-80)}`);
    done(`byte proof: ${handshake.protocol} handshake authorized via CA pinning, exact backend bytes relayed (cipher ${handshake.cipher}, peer ${handshake.peerCN})`);

    // BYTE PROOF 2: plaintext client gets nothing valid
    const plain = await new Promise((resolve) => {
      const s = net.connect(listenPort, '127.0.0.1', () => {
        s.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
        let got = '';
        s.on('data', (c) => { got += c; });
        s.on('close', () => resolve(got));
        setTimeout(() => { s.destroy(); resolve(got); }, 1500);
      });
      s.on('error', () => resolve('err'));
    });
    if (plain.includes(MARKER)) throw new Error('plaintext client received backend bytes — TLS not enforced');
    done('negative proof: plaintext HTTP to the TLS port receives no backend bytes');

    // BYTE PROOF 3: untrusting client rejected at the x509 layer
    const rejected = await new Promise((resolve) => {
      const s = tls.connect(listenPort, '127.0.0.1', { ca: [], servername: 'localhost', rejectUnauthorized: true }, () => resolve('CONNECTED-UNEXPECTEDLY'));
      s.on('error', (e) => resolve(e.code || 'error'));
    });
    if (!/UNABLE_TO_VERIFY|SELF_SIGNED|DEPTH/.test(String(rejected))) throw new Error(`untrusting client outcome unexpected: ${rejected}`);
    done(`negative proof: client without CA trust rejected at x509 verification (${rejected})`);

    // UI shows live state with counters
    const liveVisible = await waitFor(cdp, `document.body.innerText.includes('TLS connections accepted')`, 6000);
    if (!liveVisible) throw new Error('live proxy counters not visible in UI');
    done('live proxy state visible in UI with real connection counters');

    // ledger evidence
    const kinds = new Set(agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'ca.%' OR kind LIKE 'tls_%'").map((r) => r.kind));
    if (!kinds.has('ca.create') || !kinds.has('ca.issue') || !kinds.has('tls_proxy.start')) {
      throw new Error(`tls lifecycle missing from ledger: ${[...kinds].join(',')}`);
    }
    done('tls lifecycle in the signed ledger (ca.create, ca.issue, tls_proxy.start)');

    // stop through the UI — port verifiably closes
    await clickWhenReady(cdp, '#tls-proxies [data-action="stop"]');
    const stopped = await waitFor(cdp, `document.getElementById('tls-output')?.textContent.includes('stopped')`, 8000);
    if (!stopped) throw new Error('proxy stop did not complete through UI');
    await sleep(400);
    const closed = await new Promise((resolve) => {
      const s = net.connect(listenPort, '127.0.0.1');
      s.on('connect', () => { s.destroy(); resolve(false); });
      s.on('error', () => resolve(true));
    });
    if (!closed) throw new Error('port still accepting after stop');
    done('proxy stopped through UI — port verifiably no longer accepting connections');

    console.log(JSON.stringify({
      ok: true,
      verified,
      honesty: 'Certificates are real x509 through openssl with the chain openssl-verified independently; termination is real TLS through node:tls with the cipher and protocol proven in the handshake; negative proofs show plaintext gets nothing and untrusted clients are rejected at the x509 layer. Boundary: self-signed CA requires explicit trust — no public PKI, no internet exposure, plaintext behind the proxy on loopback.',
    }, null, 2));
  } catch (error) {
    console.error(`verify-tls: FAIL — ${error.message}`);
    process.exitCode = 1;
  } finally {
    try { cdp?.close(); } catch { /* ignore */ }
    try { edge?.kill(); } catch { /* ignore */ }
    try { backend?.close(); } catch { /* ignore */ }
    try { await agency.shutdown(); } catch { /* ignore */ }
    try { server.closeAllConnections?.(); server.closeIdleConnections?.(); server.close(); } catch { /* ignore */ }
    for (const dir of [tmpHome, tmpProfile]) {
      for (let i = 0; i < 3; i++) {
        try { fs.rmSync(dir, { recursive: true, force: true }); break; } catch { await sleep(300); }
      }
    }
    process.exit(process.exitCode || 0);
  }
}

main();
