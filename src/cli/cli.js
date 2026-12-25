// Unified CLI Router (Devin Chisel + OpenBot CLI + Kwant CLI + EyeOverThink Agency CLI).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agency } from '../agency.js';
import { createServer } from '../server/server.js';
import { McpServer } from '../protocols/mcp-server.js';
import { McpEchoServer, McpOAuthMockServer } from '../protocols/mcp-test-servers.js';
import { runCoreCommand } from './commands-core.js';
import { runDomainCommand } from './commands-domains.js';

export const HELP = `Unified Agentic System (UAS) — Sovereign Multi-Agent Platform

Usage: uas <command> [args] [--flags]
Global flags: --data-dir <dir> | --home <dir>  --ollama <url>  --port <n>  --json  --help

Core & Server:
  serve [--port N] [--host H]         Start HTTP/WS/SSE/MCP server + Scott OS Web UI
  desktop [--headless] [--dry-run]    Launch Electron workbench or headless PWA fallback
  status | doctor | setup | models    System status, diagnostics, setup, model router
  selftest | bench | preflight        Run self-test, deterministic benchmark, demo preflight
  token | signin-link | pack <dir>    API token, kl1.* 15-min signin link, pack security linter

Agents, Missions & Skills:
  mission "<goal>" [--mode ...]       Run multi-agent mission
  ask <agent> "<task>" [--private]    Ask one agent
  list | run <agent> "<task>"         List agents / run agent task
  agents [list|forge|roster|import|evolve|calibrate|exam|export|adopt|presets|packs|...]
  teams | channels | run-check <id>   Inspect teams, channels, outcome checks
  skills [list|crystallize|run|learn-binder|compose|export|import|gaps|foundry]

Governance, Memory & Automation:
  mesh | memory | facts | ledger | receipt <id>
  approvals | approve <id> | deny <id>
  workflow [list|run|deploy] | routine [list|create|update|delete|run|import-sidecar]
  goals | autonomy on|off | dream | dna encode|decode | edge doctor|proof

Domains & Protocols:
  dev [worktrees|prepush|review|tickets|stage|map|sloplint]
  pocket [list|create|act|wall-zip] | crm | email | sites | life | zombie | vault | browser
  acp | auth | migrate | forward | daemon | plugin | cloud-setup
  mcp | mcp-echo-server [--port N] | mcp-oauth-mock-server [--port N]
`;

export function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const eq = k.indexOf('=');
      if (eq !== -1) {
        flags[k.slice(0, eq)] = k.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[k] = next;
          i++;
        } else {
          flags[k] = true;
        }
      }
    } else if (a === '-h') {
      flags.help = true;
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

const out = (x) => process.stdout.write((typeof x === 'string' ? x : JSON.stringify(x, null, 2)) + '\n');

export async function main(argv) {
  const { pos, flags } = parseArgs(argv);
  const cmd = pos[0];
  if (!cmd || cmd === 'help' || flags.help) {
    out(HELP);
    return;
  }

  const overrides = {};
  if (flags.port) overrides.port = Number(flags.port);
  if (flags.host) overrides.host = String(flags.host);
  if (flags['data-dir'] || flags.home) overrides.home = String(flags['data-dir'] || flags.home);
  if (flags.ollama) overrides.ollama = { url: String(flags.ollama) };

  if (cmd === 'desktop') {
    const { launchDesktop } = await import('../../electron/main.js');
    await launchDesktop({
      headless: Boolean(flags.headless),
      dryRun: Boolean(flags['dry-run']),
      port: overrides.port,
      home: overrides.home,
    });
    return;
  }

  if (cmd === 'mcp-echo-server') {
    const echo = new McpEchoServer();
    if (flags.port !== undefined) {
      const info = await echo.startHttp(Number(flags.port) || 0);
      out(info);
      const stop = async () => { await echo.close(); process.exit(0); };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return;
    }
    echo.startStdio();
    return;
  }

  if (cmd === 'mcp-oauth-mock-server') {
    const mock = new McpOAuthMockServer();
    const info = await mock.start(Number(flags.port) || 0);
    out(info);
    const stop = async () => { await mock.close(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  if (cmd === 'mcp') {
    const agency = new Agency(overrides);
    await agency.boot({ schedulers: false, resume: false });
    new McpServer(agency).start();
    return;
  }

  if (cmd === 'serve') {
    const agency = new Agency(overrides);
    await agency.boot();
    const server = createServer(agency);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(agency.cfg.port, agency.cfg.host, resolve);
    });
    const addr = server.address();
    const st = await agency.router.status();
    out(`Unified Agentic System listening on http://${agency.cfg.host}:${addr.port}`);
    out(`  identity ${agency.keyring.get('agency').fingerprint} · ${agency.agents.list().length} agents · data ${agency.cfg.home}`);
    out(`  API token: ${agency.cfg.home}/api-token`);
    out(`  reason -> ${st.roles.reason.join(', ') || 'none'} | code -> ${st.roles.code.join(', ') || 'none'}`);
    if (agency.cfg.companion?.enabled) {
      try {
        await agency.companionServer.start();
        const urls = agency.companionServer.urls();
        out(`  companion surface on LAN port ${agency.companionServer.port}${urls.length ? ` — ${urls[0]}` : ''} (scoped: status/approvals/chat only)`);
      } catch (e) {
        out(`  companion surface failed to start: ${e.message}`);
      }
    }
    const stop = async () => {
      server.close();
      await agency.shutdown();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  const agency = new Agency(overrides);
  await agency.boot({ schedulers: false, resume: false });
  try {
    const handledCore = await runCoreCommand({ cmd, pos, flags, agency, out });
    if (handledCore) return;
    const handledDomain = await runDomainCommand({ cmd, pos, flags, agency, out });
    if (handledDomain) return;
    out(HELP);
    process.exitCode = 1;
  } finally {
    await agency.shutdown();
  }
}
