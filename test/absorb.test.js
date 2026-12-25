// Absorb pipeline integration tests: real loopback HTTP capture, bounded same-origin crawl,
// quarantined binary download, provenance-first fact extraction, redirect/SSRF refusal, and tool boundaries.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createTestAgency, startTestServer, httpRequest } from './helpers.js';

const PAGE_ONE = `<!doctype html><html><head><title>Vaughn Test Root</title></head><body>
  <h1>Absorb root</h1>
  <p>Vaughn IDE is a local-first creation environment.</p>
  <a href="/two">second page</a>
  <a href="/file.bin">binary should not be crawled</a>
  <a href="http://169.254.169.254/latest/meta-data">metadata must not be crawled</a>
</body></html>`;
const PAGE_TWO = `<!doctype html><html><head><title>Second Page</title></head><body>
  <p>The second page confirms bounded same-origin crawling.</p>
</body></html>`;
const BINARY = Buffer.from([0, 1, 2, 3, 250, 251, 252, 253]);

async function startTarget() {
  const server = http.createServer((req, res) => {
    if (req.url === '/' || req.url.startsWith('/?')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE_ONE);
    } else if (req.url === '/two') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE_TWO);
    } else if (req.url === '/file.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': BINARY.length });
      res.end(BINARY);
    } else if (req.url === '/redir') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
      res.end();
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('missing');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test('Absorb captures pages, crawls same-origin only, quarantines downloads, and proposes cited facts', async (t) => {
  const target = await startTarget();
  let fabricatedEvidence = false;
  const ctx = await createTestAgency({
    scriptedHandler: () => JSON.stringify([
      {
        subject: 'Vaughn IDE',
        predicate: 'is',
        object: 'a local-first creation environment',
        confidence: 0.82,
        evidence: fabricatedEvidence ? 'This exact sentence does not exist in the captured page.' : 'Vaughn IDE is a local-first creation environment.',
      },
    ]),
  });
  t.after(async () => {
    await ctx.cleanup();
    await target.close();
  });

  const caps = await ctx.agency.absorb.capabilities();
  assert.equal(caps.available, true);
  assert.equal(caps.sameOriginCrawlOnly, true);
  assert.equal(caps.executesDownloads, false);
  assert.ok(ctx.agency.store.schemaVersion() >= 14);

  const fetched = await ctx.agency.absorb.fetchPage(`${target.url}/`, { actor: 'test' });
  assert.equal(fetched.document.title, 'Vaughn Test Root');
  assert.equal(fetched.document.kind, 'html');
  assert.ok(fetched.text.includes('local-first creation environment'));
  assert.equal(fetched.document.sha256.length, 64);
  assert.ok(fs.existsSync(path.join(ctx.home, fetched.document.artifact_path)));
  assert.ok(fetched.links.includes(`${target.url}/two`));
  assert.ok(!fetched.links.some((link) => link.includes('169.254.169.254')));
  assert.ok(!fetched.links.some((link) => link.endsWith('/file.bin')));

  const crawl = await ctx.agency.absorb.crawl(`${target.url}/`, { actor: 'test', maxPages: 2 });
  assert.notEqual(crawl.ok, false);
  assert.equal(crawl.job.status, 'completed');
  assert.equal(crawl.job.pages, 2);
  assert.deepEqual(crawl.documents.map((doc) => doc.final_url), [`${target.url}/`, `${target.url}/two`]);
  assert.ok(crawl.documents.every((doc) => doc.final_url.startsWith(target.url)));

  const download = await ctx.agency.absorb.download(`${target.url}/file.bin`, { actor: 'test' });
  assert.notEqual(download.ok, false);
  assert.equal(download.job.status, 'completed');
  assert.equal(download.document.kind, 'binary');
  assert.equal(download.document.text_length, 0);
  assert.equal(download.document.meta_json.quarantined, true);
  assert.equal(download.document.meta_json.executesDownloads, false);
  const expectedHash = createHash('sha256').update(BINARY).digest('hex');
  assert.equal(download.artifact.sha256, expectedHash);
  assert.deepEqual(fs.readFileSync(path.join(ctx.home, download.document.artifact_path)), BINARY);

  const absorbed = await ctx.agency.absorb.absorb(`${target.url}/`, { actor: 'test' });
  assert.notEqual(absorbed.ok, false);
  assert.equal(absorbed.job.status, 'absorbed');
  assert.equal(absorbed.facts.length, 1);
  assert.equal(absorbed.facts[0].status, 'proposed');
  assert.equal(absorbed.facts[0].trust, 'outside');
  assert.equal(absorbed.facts[0].provenance.url, `${target.url}/`);
  assert.equal(absorbed.facts[0].evidence.length, 1);
  assert.equal(absorbed.job.facts.length, 1);

  const sensitiveUrl = await ctx.agency.absorb.absorb(`${target.url}/?token=secret-value`, { actor: 'test' });
  assert.equal(sensitiveUrl.facts.length, 1);
  assert.equal(sensitiveUrl.document.final_url.includes('token=secret-value'), true);
  assert.equal(sensitiveUrl.facts[0].id, absorbed.facts[0].id);
  assert.equal(sensitiveUrl.facts[0].reused, true);
  assert.equal(sensitiveUrl.facts[0].citations.some((citation) => citation.includes('secret-value')), false);
  assert.ok(sensitiveUrl.facts[0].citations.some((citation) => /token=%5Bredacted%5D/.test(citation)));
  fabricatedEvidence = true;
  const fabricated = await ctx.agency.absorb.absorb(`${target.url}/`, { actor: 'test' });
  assert.equal(fabricated.job.status, 'extraction_failed');
  assert.match(fabricated.job.error, /evidence was not an exact source excerpt/);
  fabricatedEvidence = false;

  const memories = await ctx.agency.memory.recall('Absorbed web document Vaughn Test Root', { k: 4 });
  assert.ok(memories.some((memory) => memory.content.includes('outside-trust proposals')));

  await assert.rejects(
    ctx.agency.absorb.fetchPage(`${target.url}/redir`, { actor: 'test' }),
    /absorb network blocked.*(?:metadata|private|169\.254\.169\.254|ssrf)/i,
  );
});

test('Absorb tools expose honest risk and egress boundaries', async (t) => {
  const ctx = await createTestAgency();
  t.after(() => ctx.cleanup());

  const catalog = ctx.agency.tools.catalog();
  const byName = new Map(catalog.map((tool) => [tool.name, tool]));
  for (const name of ['absorb_capabilities', 'absorb_documents', 'absorb_jobs', 'absorb_fetch', 'absorb_download', 'absorb_crawl', 'absorb_knowledge']) {
    assert.ok(byName.has(name), `${name} registered`);
  }
  assert.equal(byName.get('absorb_fetch').egress, true);
  assert.equal(byName.get('absorb_download').risk, 'approval');
  assert.equal(byName.get('absorb_crawl').risk, 'approval');
  assert.equal(byName.get('absorb_knowledge').risk, 'approval');
  assert.equal(byName.get('absorb_download').egress, true);
  assert.match(byName.get('absorb_download').description, /never executed/i);
});


test('Absorb authenticated HTTP routes expose capture state to the workbench', async (t) => {
  const target = await startTarget();
  const ctx = await createTestAgency();
  const service = await startTestServer(ctx.agency);
  t.after(async () => {
    await service.close();
    await ctx.cleanup();
    await target.close();
  });

  const denied = await httpRequest(service.baseUrl, `/api/absorb/capabilities`);
  assert.equal(denied.status, 401);

  const caps = await httpRequest(service.baseUrl, `/api/absorb/capabilities`, { token: service.token });
  assert.equal(caps.status, 200);
  assert.equal(caps.json.sameOriginCrawlOnly, true);

  const capture = await httpRequest(service.baseUrl, `/api/absorb/fetch`, {
    method: 'POST',
    token: service.token,
    body: { url: `${target.url}/` },
  });
  assert.equal(capture.status, 200);
  assert.equal(capture.json.document.title, 'Vaughn Test Root');
  assert.ok(capture.json.textPreview.includes('local-first'));

  const docs = await httpRequest(service.baseUrl, `/api/absorb/documents`, { token: service.token });
  assert.equal(docs.status, 200);
  assert.ok(docs.json.some((doc) => doc.id === capture.json.document.id));

  const artifactDenied = await fetch(`${service.baseUrl}/api/absorb/documents/${encodeURIComponent(capture.json.document.id)}/artifact`);
  assert.equal(artifactDenied.status, 401);
  const artifact = await fetch(`${service.baseUrl}/api/absorb/documents/${encodeURIComponent(capture.json.document.id)}/artifact`, {
    headers: { authorization: `Bearer ${service.token}` },
  });
  assert.equal(artifact.status, 200);
  assert.equal(artifact.headers.get('x-sha256'), capture.json.document.sha256);
  assert.match(await artifact.text(), /Vaughn Test Root/);
});
