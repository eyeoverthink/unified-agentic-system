#!/usr/bin/env node
// Whole-program verification matrix: runs every lane verifier serially plus the full test
// suite and selftest, and prints an honest matrix. Every row is a real executed subprocess —
// a lane only appears green if its verifier exited 0 in this run. Lanes that need optional
// live network proof (feeds --live) run in their self-contained offline mode here; live
// proofs are one-time evidence recorded in the fleet ledger, not repeatable gates.
import { spawn } from 'node:child_process';

const LANES = [
  { id: 'vaughn-ide', script: 'scripts/verify-vaughn-ide.mjs', lane: 'IDE core: multi-root editor, terminal, MCP, sidecars' },
  { id: 'skydive', script: 'scripts/verify-skydive.mjs', lane: 'Skydive visible browser operator + consent grants' },
  { id: 'desktop-input', script: 'scripts/verify-desktop-input.mjs', lane: 'Windows desktop capture/input + UI Automation', args: ['--i-understand'], note: 'injects real OS input inside owned test windows — invoking verify:all is the operator acknowledgment; do not touch mouse/keyboard while this lane runs (~15s)' },
  { id: 'template', script: 'scripts/verify-template.mjs', lane: 'Pixel-exact template recognition: real capture decode + byte-equality matching (observation-only)' },
  { id: 'template-interaction', script: 'scripts/verify-template-interaction.mjs', lane: 'Template-grounded interaction: recognize-then-click closed loop, refusal contracts (input-active)', args: ['--i-understand'] },
  { id: 'clipboard-image', script: 'scripts/verify-clipboard-image.mjs', lane: 'Pixel-exact clipboard images: byte-exact roundtrip, cross-process proof, recognition-grounded copy, paste loop (clipboard-active)', args: ['--i-understand'], note: 'writes exact test images to the real Windows clipboard — invoking verify:all is the operator acknowledgment' },
  { id: 'paste-provenance', script: 'scripts/verify-paste-provenance.mjs', lane: 'Provenance-gated paste: copy-paste loop closed with structural consent, refusal contracts (input+clipboard-active)', args: ['--i-understand'] },
  { id: 'absorb', script: 'scripts/verify-absorb.mjs', lane: 'Absorb web capture/knowledge lane' },
  { id: 'agents-teaching', script: 'scripts/verify-agents-teaching.mjs', lane: 'Agent spawning + user-centric teaching' },
  { id: 'media', script: 'scripts/verify-media.mjs', lane: 'Media hub + ComfyUI bridge + intent-first txt2img/img2img/music/video/3d-model compilation exact, creative chain text→pixels→motion→solid live-verified, music-video fusion container-proven, first-last-frame directed motion' },
  { id: 'weights', script: 'scripts/verify-weights.mjs', lane: 'Weights inventory + training dataset lifecycle' },
  { id: 'model-center', script: 'scripts/verify-model-center.mjs', lane: 'Model Command Center: GGUF runtime lifecycle, exact agent binding, HF/Tailscale control plane' },
  { id: 'feeds', script: 'scripts/verify-feeds.mjs', lane: 'Feeds RSS/Atom/YouTube parsing + polling' },
  { id: 'webview', script: 'scripts/verify-webview.mjs', lane: 'Webview reading browser: deterministic extraction + exact history + scrape/download' },
  { id: 'recording', script: 'scripts/verify-recording.mjs', lane: 'Recording: capture loop through real UI on real desktop session (observation-only, no input)' },
  { id: 'creations', script: 'scripts/verify-creations.mjs', lane: 'Creations registry + snapshots + verified export' },
  { id: 'companion', script: 'scripts/verify-companion.mjs', lane: 'Phone/tablet companion pairing + scoped surface' },
  { id: 'ouroboros', script: 'scripts/verify-ouroboros.mjs', lane: 'Ouroboros measured-change loop' },
  { id: 'deploy', script: 'scripts/verify-deploy.mjs', lane: 'Continuous deployment: measured, rollback-verified' },
  { id: 'advisor', script: 'scripts/verify-advisor.mjs', lane: 'Field advisor: deterministic recognition + field-specific advice' },
  { id: 'studio', script: 'scripts/verify-studio.mjs', lane: 'Capture studio: real ffmpeg compositing + honest timing' },
  { id: 'editing', script: 'scripts/verify-editing.mjs', lane: 'Media editing: real ffmpeg clip operations + probe honesty' },
  { id: 'hosting', script: 'scripts/verify-hosting.mjs', lane: 'Service hosting: supervised child processes + health probes' },
  { id: 'fabrication', script: 'scripts/verify-fabrication.mjs', lane: 'Fabrication: parametric STL + exact mesh analysis + wireframe bitmap proof' },
  { id: 'simulation', script: 'scripts/verify-simulation.mjs', lane: 'Simulation: rigid-body dynamics + exact contact across all shape pairs + exact impulse-domain Coulomb friction, crown-verified, contact-to-pixel chain pixel-proofed' },
  { id: 'mail', script: 'scripts/verify-mail.mjs', lane: 'Mail hosting: byte-level SMTP/IMAP socket conversations + anti-relay invariant' },
  { id: 'timeline', script: 'scripts/verify-timeline.mjs', lane: 'Timeline editing: filter_complex compilation + byte-verified frame compositing' },
  { id: 'music', script: 'scripts/verify-music.mjs', lane: 'Music production: exact PCM synthesis + byte-verified frequency proof' },
  { id: 'tls', script: 'scripts/verify-tls.mjs', lane: 'TLS termination: real x509 CA + byte-verified TLS proxy proofs' },
  { id: 'crm', script: 'scripts/verify-crm.mjs', lane: 'CRM pipeline: deterministic scoring + byte-exact CSV roundtrip + privacy masking' },
  { id: 'circuit', script: 'scripts/verify-circuit.mjs', lane: 'Circuit design: MNA DC solver exact vs analytic truth + KiCad export' },
  { id: 'providers', script: 'scripts/verify-providers.mjs', lane: 'Provider sign-in frame: spec-exact OAuth2+PKCE through a real browser, vault-sealed tokens, honesty refusals' },
];

// the kill-cap catches hangs, not slowness — patience scales with measured event-loop
// lag exactly like the lane verifiers, clamped [1, 2.5]. a genuinely hung subprocess is
// still killed; a merely contended one is not misjudged.
let LOAD_SCALE = 1;
async function measureLoadScale() {
  const start = process.hrtime.bigint();
  await new Promise((r) => setTimeout(r, 120));
  const lagMs = Number(process.hrtime.bigint() - start) / 1e6 - 120;
  LOAD_SCALE = Math.min(2.5, Math.max(1, 1 + lagMs / 100));
}

function run(command, args) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let tail = '';
    child.stdout.on('data', (d) => { tail = (tail + d).slice(-4000); });
    child.stderr.on('data', (d) => { tail = (tail + d).slice(-4000); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
    }, Math.round(8 * 60 * 1000 * LOAD_SCALE));
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, durationMs: Date.now() - started, tail });
    });
  });
}

async function main() {
  await measureLoadScale();
  console.log('verify-all: the desktop-input lane injects real OS input inside owned test windows.');
  console.log('verify-all: invoking this matrix is the operator acknowledgment — do not touch mouse/keyboard while it runs.\n');
  const rows = [];
  for (const lane of LANES) {
    process.stdout.write(`running ${lane.id}… `);
    await measureLoadScale(); // re-measure per lane — load measured at matrix start goes stale within minutes
    const res = await run(process.execPath, [lane.script, ...(lane.args || [])]);
    const ok = res.code === 0;
    rows.push({ ...lane, ok, durationMs: res.durationMs, tail: ok ? '' : res.tail.slice(-600) });
    process.stdout.write(`${ok ? 'PASS' : 'FAIL'} (${(res.durationMs / 1000).toFixed(1)}s)\n`);
  }

  process.stdout.write('running full test suite (npm test equivalent)… ');
  // must match the npm test invocation exactly: bare node --test parallelizes test files,
  // which saturates the machine and produces rotating load flakes in time-budgeted lanes
  // (sandboxed skill execution, PowerShell bridge startups). The suite is designed for
  // serial file execution — concurrency=1 is the honest, deterministic configuration.
  await measureLoadScale();
  const suite = await run(process.execPath, ['--test', '--test-concurrency=1']);
  rows.push({ id: 'test-suite', lane: 'full node --test suite', ok: suite.code === 0, durationMs: suite.durationMs, tail: suite.code === 0 ? '' : suite.tail.slice(-600) });
  process.stdout.write(`${suite.code === 0 ? 'PASS' : 'FAIL'} (${(suite.durationMs / 1000).toFixed(1)}s)\n`);
  const suiteSummary = suite.tail.match(/ℹ pass (\d+)[\s\S]*?ℹ fail (\d+)/) || suite.tail.match(/pass (\d+)/);

  process.stdout.write('running selftest… ');
  const selftest = await run(process.execPath, ['bin/uas.js', 'selftest']);
  rows.push({ id: 'selftest', lane: 'runtime selftest (signed evidence chain)', ok: selftest.code === 0, durationMs: selftest.durationMs, tail: selftest.code === 0 ? '' : selftest.tail.slice(-600) });
  process.stdout.write(`${selftest.code === 0 ? 'PASS' : 'FAIL'} (${(selftest.durationMs / 1000).toFixed(1)}s)\n`);

  console.log('\n================================================================');
  console.log('WHOLE-PROGRAM VERIFICATION MATRIX');
  console.log('================================================================');
  for (const row of rows) {
    console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.id.padEnd(16)} ${row.lane} (${(row.durationMs / 1000).toFixed(1)}s)`);
    if (!row.ok && row.tail) console.log(`     tail: ${row.tail.replace(/\n/g, ' | ').slice(0, 400)}`);
  }
  const failed = rows.filter((r) => !r.ok);
  console.log('================================================================');
  console.log(JSON.stringify({
    ok: failed.length === 0,
    passed: rows.length - failed.length,
    total: rows.length,
    failedLanes: failed.map((f) => f.id),
    honesty: 'Every row is a real subprocess executed in this run. Media-hub generation runs against a harness ComfyUI server (a real ComfyUI 0.44.0 inventory was separately confirmed live). Model Center uses a test-owned OpenAI-compatible subprocess here; real llama.cpp/HF proofs are explicit opt-in live evidence. Feeds run offline fixtures here; the live YouTube proof is one-time evidence in the fleet ledger. Desktop-input proofs run inside owned test windows only.',
  }, null, 2));
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`verify-all: FAIL — ${err.message}`);
  process.exit(1);
});
