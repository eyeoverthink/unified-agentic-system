#!/usr/bin/env node
// Unified Agentic System CLI entrypoint.
// Suppresses Node experimental SQLite warning cleanly before loading node:sqlite.
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.name === 'ExperimentalWarning' && /SQLite/i.test(w.message)) return;
  process.stderr.write(`${w.name}: ${w.message}\n`);
});

const { main } = await import('../src/cli/cli.js');
main(process.argv.slice(2)).catch((e) => {
  process.stderr.write(`error: ${e?.message || e}\n`);
  process.exit(1);
});
