import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Agency } from '../src/agency.js';

test('a mounted folder: search hits open, consent for its full path holds, and it is still mounted after a restart', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-mount-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-project-'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'needle here\n');
  const a = new Agency({ home });
  const call = async (name, args) => (await a.tools.get(name).run(args, { agentId: 'operator' }));
  a.sandbox.addWorkspaceDirectory(dir);
  const [hit] = await call('rg', { pattern: 'needle', path: dir });
  assert.equal(await call('read', { path: hit.file }), 'needle here\n');
  const ran = await call('exec', { command: 'pwd', cwd: dir });
  assert.equal(ran.stdout.trim(), dir);
  a.approvals.createGrant({ scope: 'workspace-write', constraints: { pathPrefixes: [dir] }, maxUses: 5, ttlMinutes: 5 });
  assert.ok(a.approvals.consumeGrant('write', { path: path.join(dir, 'b.txt') }), 'covered by the full path');
  assert.equal(a.approvals.consumeGrant('write', { path: `${dir}-other/b.txt` }), null, 'a neighbour is not covered');
  assert.equal(a.approvals.consumeGrant('write', { path: `${dir}/../b.txt` }), null, 'climbing out is not covered');
  a.store.close();
  const b = new Agency({ home });
  assert.ok(b.sandbox.getWorkspaceRoots().includes(dir), 'still mounted');
  b.store.close();
});
