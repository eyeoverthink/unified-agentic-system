// RUB-WEB-01: the in-app browser kernel — extraction byte-deterministic, history an exact
// state machine (back/forward index semantics, forward truncation on navigation), downloads
// sha256-exact content-addressed artifacts, scrape side-effect-free, redirect resolution exact.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { WebviewEngine, extractPage } from '../src/webview/engine.js';

const PAGE_A = '<html><head><title>Page A</title><meta name="author" content="Vaughn"><meta property="og:type" content="website"></head><body><h1>Alpha</h1><h2>Alpha sub</h2><p>Alpha text.</p><a href="/b">to b</a><a href="https://example.com/x">ext</a><img src="/pic.png" alt="picture"></body></html>';
const SIMPLE = (letter) => `<html><head><title>Page ${letter}</title></head><body><h1>${letter}</h1></body></html>`;
const BINARY = Buffer.from([0, 1, 2, 3, 250, 251, 252, 253, 7, 7, 7]);

function makeSandbox() {
  return { checkNetwork: async (url) => ({ allow: true, url: new URL(url) }) };
}

async function startFixture() {
  const server = http.createServer((req, res) => {
    if (req.url === '/a') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(PAGE_A);
    } else if (req.url === '/b' || req.url === '/c' || req.url === '/d') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(SIMPLE(req.url.slice(1).toUpperCase()));
    } else if (req.url === '/file.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': BINARY.length });
      res.end(BINARY);
    } else if (req.url === '/redir') {
      res.writeHead(302, { location: '/a' });
      res.end();
    } else {
      res.writeHead(404);
      res.end('missing');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('RUB-WEB-01: extraction byte-exact and byte-deterministic', async () => {
  const ex = extractPage(PAGE_A, 'http://host.test/a');
  assert.equal(ex.title, 'Page A');
  assert.deepEqual(ex.meta, [
    { name: 'author', content: 'Vaughn' },
    { name: 'og:type', content: 'website' },
  ]);
  assert.deepEqual(ex.headings, [
    { level: 1, text: 'Alpha' },
    { level: 2, text: 'Alpha sub' },
  ]);
  assert.deepEqual(ex.links, ['http://host.test/b', 'https://example.com/x']);
  assert.deepEqual(ex.images, [{ src: 'http://host.test/pic.png', alt: 'picture' }]);
  assert.ok(ex.text.includes('Alpha text.'));
  // byte-determinism: identical input bytes produce byte-identical extraction JSON
  const again = extractPage(PAGE_A, 'http://host.test/a');
  assert.equal(JSON.stringify(again), JSON.stringify(ex));
});

test('RUB-WEB-01: history state machine exact — index semantics and forward truncation', async () => {
  const { server, base } = await startFixture();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wv-test-'));
  try {
    const eng = new WebviewEngine({ home, sandbox: makeSandbox() });
    await eng.navigate(`${base}/a`);
    await eng.navigate(`${base}/b`);
    await eng.navigate(`${base}/c`);

    let s = eng.state();
    assert.equal(s.index, 2);
    assert.equal(s.depth, 3);
    assert.equal(s.current.title, 'Page C');
    assert.equal(s.canBack, true);
    assert.equal(s.canForward, false);
    assert.deepEqual(s.stack.map((e) => e.url), [`${base}/a`, `${base}/b`, `${base}/c`]);

    eng.back();
    eng.back();
    s = eng.state();
    assert.equal(s.index, 0);
    assert.equal(s.current.title, 'Page A');
    assert.equal(s.canBack, false);
    assert.equal(s.canForward, true);

    eng.forward();
    assert.equal(eng.state().current.title, 'Page B');

    eng.back();
    await eng.navigate(`${base}/d`);
    s = eng.state();
    // forward truncation exact: B and C are gone, the stack is exactly [A, D]
    assert.deepEqual(s.stack.map((e) => e.title), ['Page A', 'Page D']);
    assert.equal(s.depth, 2);
    assert.equal(s.index, 1);
    assert.equal(s.canForward, false);

    // boundary errors honest
    assert.throws(() => eng.forward(), /no forward entry/);
    const eng2 = new WebviewEngine({ home, sandbox: makeSandbox() });
    assert.throws(() => eng2.back(), /no back entry/);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('RUB-WEB-01: download sha256-exact content-addressed artifact', async () => {
  const { server, base } = await startFixture();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wv-test-'));
  try {
    const eng = new WebviewEngine({ home, sandbox: makeSandbox() });
    const artifact = await eng.download(`${base}/file.bin`);
    const expected = createHash('sha256').update(BINARY).digest('hex');
    assert.equal(artifact.sha256, expected);
    assert.equal(artifact.bytes, BINARY.length);
    assert.equal(artifact.mime, 'application/octet-stream');
    const onDisk = fs.readFileSync(path.join(home, artifact.artifactPath));
    assert.deepEqual(onDisk, BINARY);
    // content-addressed: a second download returns the same artifact path without rewrite
    const again = await eng.download(`${base}/file.bin`);
    assert.equal(again.artifactPath, artifact.artifactPath);
    // downloads do not touch browsing history
    assert.equal(eng.state().index, -1);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('RUB-WEB-01: redirect resolution exact, scrape side-effect-free, binary navigate refuses honestly', async () => {
  const { server, base } = await startFixture();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wv-test-'));
  try {
    const eng = new WebviewEngine({ home, sandbox: makeSandbox() });
    // redirect: /redir -> /a, finalUrl exact
    await eng.navigate(`${base}/redir`);
    assert.equal(eng.state().current.url, `${base}/a`);
    assert.equal(eng.state().current.title, 'Page A');

    // scrape: full extraction, zero history side effects
    const before = JSON.stringify(eng.state().stack);
    const scraped = await eng.scrape(`${base}/b`);
    assert.equal(scraped.title, 'Page B');
    assert.equal(scraped.mime, 'text/html');
    assert.equal(JSON.stringify(eng.state().stack), before);
    assert.equal(eng.state().depth, 1);

    // binary navigation refuses honestly — a reading view cannot render octet-stream
    await assert.rejects(() => eng.navigate(`${base}/file.bin`), /not a readable page.*use download/);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
