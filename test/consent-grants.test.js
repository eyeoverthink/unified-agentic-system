import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestAgency, startTestServer, httpRequest } from './helpers.js';

async function callTool(baseUrl, token, tool, args) {
  const res = await httpRequest(baseUrl, `/api/tools/${encodeURIComponent(tool)}/call`, {
    method: 'POST',
    token,
    body: { args, agentId: 'consent-test', privacy: 'normal' },
  });
  assert.equal(res.status, 200, res.text);
  return res.json;
}

test('Signed bounded consent grants reduce repeat approvals without weakening safety floors', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);
  try {
    assert.ok(ctx.agency.store.schemaVersion() >= 13);

    const firstWrite = await callTool(srv.baseUrl, srv.token, 'write', { path: 'notes/a.txt', content: 'one' });
    assert.equal(firstWrite.pending, true);
    assert.ok(firstWrite.approvalId);

    const created = await httpRequest(srv.baseUrl, '/api/consent-grants', {
      method: 'POST',
      token: srv.token,
      body: {
        scope: 'workspace-write',
        constraints: { pathPrefixes: ['notes'] },
        maxUses: 2,
        ttlMinutes: 10,
        reason: 'test bounded workspace writing',
      },
    });
    assert.equal(created.status, 200, created.text);
    assert.equal(created.json.signatureValid, true);
    assert.equal(created.json.remainingUses, 2);

    const secondWrite = await callTool(srv.baseUrl, srv.token, 'write', { path: 'notes/a.txt', content: 'two' });
    assert.equal(secondWrite.ok, true, secondWrite.output);
    assert.equal(secondWrite.pending, undefined);

    const thirdWrite = await callTool(srv.baseUrl, srv.token, 'write', { path: 'notes/b.txt', content: 'three' });
    assert.equal(thirdWrite.ok, true, thirdWrite.output);

    const traversalWrite = await callTool(srv.baseUrl, srv.token, 'write', { path: 'notes/../outside.txt', content: 'escape' });
    assert.equal(traversalWrite.pending, true);

    const exhaustedWrite = await callTool(srv.baseUrl, srv.token, 'write', { path: 'notes/c.txt', content: 'four' });
    assert.equal(exhaustedWrite.pending, true);

    // Tampering with the use counter invalidates the grant instead of silently resetting it.
    ctx.agency.store.run("UPDATE consent_grants SET uses = 0, status = 'active' WHERE id = ?", created.json.id);
    const tamperedWrite = await callTool(srv.baseUrl, srv.token, 'write', { path: 'notes/d.txt', content: 'tamper' });
    assert.equal(tamperedWrite.pending, true);

    const sensitiveCreated = await httpRequest(srv.baseUrl, '/api/consent-grants', {
      method: 'POST',
      token: srv.token,
      body: { scope: 'workspace-write', maxUses: 5, ttlMinutes: 10, reason: 'broad write grant for floor test' },
    });
    assert.equal(sensitiveCreated.status, 200, sensitiveCreated.text);
    const secretWrite = await callTool(srv.baseUrl, srv.token, 'write', { path: '.env', content: 'SHOULD_NOT_WRITE=1' });
    assert.equal(secretWrite.pending, true);
    assert.match(secretWrite.output, /sensitive|Approval/);

    const execGrant = await httpRequest(srv.baseUrl, '/api/consent-grants', {
      method: 'POST',
      token: srv.token,
      body: {
        scope: 'exec',
        constraints: { commandPrefixes: ['node --version'] },
        maxUses: 2,
        ttlMinutes: 10,
        reason: 'allow a narrow verification command',
      },
    });
    assert.equal(execGrant.status, 200, execGrant.text);
    const execAllowed = await callTool(srv.baseUrl, srv.token, 'exec', { command: 'node --version', timeoutMs: 5000 });
    assert.equal(execAllowed.ok, true, execAllowed.output);

    const execComposed = await callTool(srv.baseUrl, srv.token, 'exec', { command: 'node --version; echo composed', timeoutMs: 5000 });
    assert.equal(execComposed.pending, true);

    const execRedirected = await callTool(srv.baseUrl, srv.token, 'exec', { command: 'node --version > redirected.txt', timeoutMs: 5000 });
    assert.equal(execRedirected.pending, true);

    const listed = await httpRequest(srv.baseUrl, '/api/consent-grants?includeInactive=1', { token: srv.token });
    assert.equal(listed.status, 200, listed.text);
    assert.ok(listed.json.length >= 3);
    assert.ok(listed.json.every((grant) => typeof grant.signatureValid === 'boolean'));

    const revoked = await httpRequest(srv.baseUrl, `/api/consent-grants/${execGrant.json.id}/revoke`, {
      method: 'POST', token: srv.token, body: {},
    });
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal(revoked.json.status, 'revoked');
    const afterRevoke = await callTool(srv.baseUrl, srv.token, 'exec', { command: 'node --version', timeoutMs: 5000 });
    assert.equal(afterRevoke.pending, true);
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});
