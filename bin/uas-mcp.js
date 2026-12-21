#!/usr/bin/env node
// Scoped MCP Bridge CLI (OpenBot openbot-mcp.mjs parity):
//   uas-mcp grant <name> <agent-id>... [--budget-usd N] [--max-concurrent N] [--data-dir <dir>]
//   uas-mcp revoke <name> [--data-dir <dir>]
//   uas-mcp serve [--port N] [--require-grant] [--data-dir <dir>]
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.name === 'ExperimentalWarning' && /SQLite/i.test(w.message)) return;
  process.stderr.write(`${w.name}: ${w.message}\n`);
});

import http from 'node:http';
import { Agency } from '../src/agency.js';
import { parseArgs } from '../src/cli/cli.js';
import { McpServer } from '../src/protocols/mcp-server.js';

const { pos, flags } = parseArgs(process.argv.slice(2));
const cmd = pos[0] || 'help';

if (cmd === 'help' || flags.help) {
  process.stdout.write(`UAS MCP Bridge
Usage:
  uas-mcp grant <name> <agent-id>... [--budget-usd N] [--max-concurrent N] [--data-dir <dir>]
  uas-mcp revoke <name> [--data-dir <dir>]
  uas-mcp list [--data-dir <dir>]
  uas-mcp serve [--port N] [--require-grant] [--data-dir <dir>]
`);
  process.exit(0);
}

const overrides = {};
if (flags['data-dir'] || flags.home) overrides.home = String(flags['data-dir'] || flags.home);
const agency = new Agency(overrides);
await agency.boot({ schedulers: false, resume: false });

try {
  if (cmd === 'grant') {
    const name = pos[1];
    const agentIds = pos.slice(2);
    if (!name || !agentIds.length) throw new Error('usage: uas-mcp grant <name> <agent-id>... [--budget-usd N] [--max-concurrent N]');
    const grant = agency.mcpGrants.createGrant({
      name,
      agentIds,
      budgetUsd: flags['budget-usd'] !== undefined ? Number(flags['budget-usd']) : null,
      maxConcurrent: flags['max-concurrent'] !== undefined ? Number(flags['max-concurrent']) : 4,
    });
    process.stdout.write(JSON.stringify(grant, null, 2) + '\n');
    await agency.shutdown();
  } else if (cmd === 'revoke') {
    const name = pos[1];
    if (!name) throw new Error('usage: uas-mcp revoke <name>');
    const revoked = agency.mcpGrants.revokeGrant(name);
    process.stdout.write(JSON.stringify({ name, revoked }, null, 2) + '\n');
    await agency.shutdown();
  } else if (cmd === 'list') {
    process.stdout.write(JSON.stringify(agency.mcpGrants.listGrants(), null, 2) + '\n');
    await agency.shutdown();
  } else if (cmd === 'serve') {
    const mcp = new McpServer(agency, {
      grants: agency.mcpGrants,
      apps: agency.mcpApps,
      requireGrant: Boolean(flags['require-grant']),
    });
    if (flags.port !== undefined) {
      const port = Number(flags.port) || 0;
      const srv = http.createServer((req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (u.pathname === '/mcp') return mcp.handleHttp(req, res);
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
      });
      await new Promise((resolve) => srv.listen(port, '127.0.0.1', resolve));
      const actualPort = srv.address().port;
      process.stdout.write(JSON.stringify({ ok: true, url: `http://127.0.0.1:${actualPort}/mcp`, requireGrant: Boolean(flags['require-grant']) }) + '\n');
      const stop = async () => { srv.close(); await agency.shutdown(); process.exit(0); };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    } else {
      mcp.start();
    }
  } else {
    throw new Error(`unknown uas-mcp command: ${cmd}`);
  }
} catch (err) {
  process.stderr.write(`error: ${err?.message || err}\n`);
  await agency.shutdown();
  process.exit(1);
}
