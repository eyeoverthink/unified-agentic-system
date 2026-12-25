import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ROOT, createTestAgency, startTestServer, httpRequest } from './helpers.js';
import { buildRoutineSidecar, languageFor, IDE_BRAND } from '../web/components/personal-ide.js';
import { validateSidecar } from '../src/automation/sidecar.js';

async function callWithApproval(baseUrl, token, tool, args) {
  const first = await httpRequest(baseUrl, `/api/tools/${encodeURIComponent(tool)}/call`, {
    method: 'POST',
    token,
    body: { args, agentId: 'vaughn-ide-test', privacy: 'normal' },
  });
  assert.equal(first.status, 200, first.text);
  if (!first.json.pending) return first.json;
  assert.ok(first.json.approvalId, `expected approval id for ${tool}`);
  const decision = await httpRequest(baseUrl, `/api/approvals/${encodeURIComponent(first.json.approvalId)}`, {
    method: 'POST',
    token,
    body: { approve: true },
  });
  assert.equal(decision.status, 200, decision.text);
  assert.ok(decision.json.writ, `expected signed writ for ${tool}`);
  const second = await httpRequest(baseUrl, `/api/tools/${encodeURIComponent(tool)}/call`, {
    method: 'POST',
    token,
    body: { args, agentId: 'vaughn-ide-test', privacy: 'normal', writ: decision.json.writ },
  });
  assert.equal(second.status, 200, second.text);
  return second.json;
}

test('Vaughn IDE file, approval, terminal, MCP, and sidecar integration', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);
  try {
    assert.equal(IDE_BRAND.name, 'Vaughn IDE');
    assert.match(IDE_BRAND.company, /eyeoverthink/);
    assert.equal(languageFor('agent.ts'), 'typescript');
    assert.equal(languageFor('notes.md'), 'markdown');

    const cfg = await httpRequest(srv.baseUrl, '/api/config', { token: srv.token });
    assert.equal(cfg.status, 200);
    assert.equal(path.resolve(cfg.json.workspace), path.resolve(ctx.workspaceDir));
    assert.equal(path.resolve(cfg.json.projectRoot), path.resolve(ROOT));

    const relFile = 'ide-proof/hello.md';
    const content = '# Vaughn IDE proof\n\nlocal-first edit\n';
    const write = await callWithApproval(srv.baseUrl, srv.token, 'write', { path: relFile, content });
    assert.equal(write.ok, true, write.output);
    assert.equal(fs.readFileSync(path.join(ctx.workspaceDir, relFile), 'utf8'), content);

    const read = await httpRequest(srv.baseUrl, '/api/tools/read/call', {
      method: 'POST',
      token: srv.token,
      body: { args: { path: relFile }, agentId: 'vaughn-ide-test' },
    });
    assert.equal(read.status, 200, read.text);
    assert.equal(read.json.ok, true);
    assert.equal(read.json.data, content);

    const initialRoots = await httpRequest(srv.baseUrl, '/api/sandbox/roots', { token: srv.token });
    assert.equal(initialRoots.status, 200);
    assert.equal(path.resolve(initialRoots.json[0]), path.resolve(ctx.workspaceDir));
    const mount = await callWithApproval(srv.baseUrl, srv.token, 'add_workspace_directory', { dir: ROOT });
    assert.equal(mount.ok, true, mount.output);
    assert.equal(path.resolve(mount.data.added), path.resolve(ROOT));
    const mountedRead = await httpRequest(srv.baseUrl, '/api/tools/read/call', {
      method: 'POST',
      token: srv.token,
      body: { args: { path: path.join(ROOT, 'README.md') }, agentId: 'vaughn-ide-test' },
    });
    assert.equal(mountedRead.status, 200, mountedRead.text);
    assert.equal(mountedRead.json.ok, true);
    assert.match(mountedRead.json.data, /Unified Agentic System/i);

    const search = await httpRequest(srv.baseUrl, '/api/tools/rg/call', {
      method: 'POST',
      token: srv.token,
      body: { args: { pattern: 'local-first', path: '.', maxResults: 10 }, agentId: 'vaughn-ide-test' },
    });
    assert.equal(search.status, 200, search.text);
    assert.equal(search.json.ok, true);
    assert.ok(search.json.data.some((hit) => hit.file.replace(/\\/g, '/') === relFile && hit.line === 3));

    const exec = await callWithApproval(srv.baseUrl, srv.token, 'exec', { command: 'node --version', timeoutMs: 10000 });
    assert.equal(exec.ok, true, exec.output);
    assert.equal(exec.data.exitCode, 0);
    assert.match(exec.data.stdout, /^v\d+/m);

    const mcpSave = await httpRequest(srv.baseUrl, '/api/mcp/servers', {
      method: 'POST',
      token: srv.token,
      body: { name: 'vaughn-ide-test-http', transport: 'http', url: 'http://127.0.0.1:8790/mcp', enabled: true },
    });
    assert.equal(mcpSave.status, 200, mcpSave.text);
    const mcpList = await httpRequest(srv.baseUrl, '/api/mcp/servers', { token: srv.token });
    assert.ok(mcpList.json.some((server) => server.name === 'vaughn-ide-test-http'));

    const grant = await httpRequest(srv.baseUrl, '/api/mcp/grants', {
      method: 'POST',
      token: srv.token,
      body: { name: 'vaughn-ide-test-grant', agentIds: ['lumen'], maxConcurrent: 2 },
    });
    assert.equal(grant.status, 200, grant.text);
    assert.match(grant.json.token, /^uas_mcp_/);
    assert.equal(grant.json.agentIds[0], 'lumen');
    const revoke = await httpRequest(srv.baseUrl, `/api/mcp/grants/${encodeURIComponent(grant.json.id)}/revoke`, {
      method: 'POST',
      token: srv.token,
      body: {},
    });
    assert.equal(revoke.status, 200);
    assert.equal(revoke.json.revoked, true);

    const sidecar = buildRoutineSidecar({
      displayName: 'vaughn-ide-proof-routine',
      agentId: 'lumen',
      cron: '15 9 * * *',
      tz: 'America/Los_Angeles',
      prompt: 'Review README.md and report the safest next action.',
      grants: ['read_file(README.md)'],
    });
    assert.equal(validateSidecar(sidecar).ok, true);
    const importBody = { ...sidecar };
    delete importBody.agentId;
    const imported = await httpRequest(srv.baseUrl, '/api/routines/import-sidecar', {
      method: 'POST',
      token: srv.token,
      body: { sidecar: importBody, agentId: 'lumen' },
    });
    assert.equal(imported.status, 200, imported.text);
    assert.equal(imported.json.enabled, false);
    assert.equal(imported.json.routine.enabled, false);
    assert.equal(imported.json.sidecarId, 'vaughn-ide-proof-routine');
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});
