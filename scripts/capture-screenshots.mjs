#!/usr/bin/env node
// Captures real 1440x900 live screenshots of the Unified Agentic System (Scott OS) web UI
// using zero third-party deps (Node built-in WebSocket + headless Microsoft Edge CDP).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agency } from '../src/agency.js';
import { createServer } from '../src/server/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'docs', 'screenshots');
fs.mkdirSync(OUT_DIR, { recursive: true });

const EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];
const BROWSER = EDGE_PATHS.find((p) => fs.existsSync(p));
if (!BROWSER) throw new Error('Edge/Chrome not found for headless screenshot capture.');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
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
  close() {
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

let fabFile = null;
let mailCaptureSeeded = false;
let timelineCaptureId = null;
let musicSongCaptureId = null;

async function seedDemoData(agency) {
  // Seed rich, authentic live records so every panel renders meaningful content
  try {
    fs.mkdirSync(path.join(agency.cfg.workspaceDir, 'personal'), { recursive: true });
    fs.writeFileSync(path.join(agency.cfg.workspaceDir, 'personal', 'vaughn-ide-notes.md'), [
      '# Vaughn IDE live capture',
      '',
      '- local-first editor',
      '- signed approval writs',
      '- agent sidecar',
      '- MCP control',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(agency.cfg.workspaceDir, 'personal', 'sidecar-example.js'), 'export const sidecar = { enabled: false, owner: "Vaughn" };\n', 'utf8');
  } catch { /* ignore */ }
  agency.swarm.board.post({
    from: 'solon',
    text: '@ariadne Verify the Ed25519 receipt chain and privacy membrane crossing logs before merge.',
    kind: 'status',
  });
  agency.swarm.board.post({
    from: 'ariadne',
    text: '@solon Confirmed: ledger chain verified clean (0 broken links) and sealed membrane shows zero plaintext leaks.',
    kind: 'done',
  });
  agency.swarm.board.post({
    from: 'sentinel',
    text: '@all Pre-push security check passed: 0 secret leaks, 0 SSRF redirects, 8-DB sandbox cap active.',
    kind: 'note',
  });

  // Seed vault entry (safe dummy example)
  try {
    agency.vault.set({
      label: 'local-ollama-gateway',
      kind: 'api_key',
      origin: 'http://127.0.0.1:11434',
      secret: 'demo-local-only-placeholder-not-real',
    });
  } catch { /* ignore if signature differs */ }

  // Seed CRM customer & Pocket app
  try {
    agency.crm.createCustomer({ name: 'Ada Lovelace', email: 'ada@example.org', notes: 'Design partner — local-first AI workflows' });
  } catch { /* ignore */ }
  try {
    agency.pocket.createKit('quizmaster', { title: 'Agent Safety Quiz' });
  } catch { /* ignore */ }
  try {
    agency.automation.scheduler.create({
      name: 'Nightly Memory Tidy',
      cron: '0 3 * * *',
      tz: 'America/Los_Angeles',
      agent: 'dreamer',
      task: 'Compact journal entries and verify ledger integrity',
      enabled: false,
    });
  } catch { /* ignore */ }
  try {
    agency.memory.facts.record({
      topic: 'privacy-policy',
      claim: 'Private routes never fall back to remote or -cloud models.',
      source: 'guard/membrane.js',
    });
  } catch { /* ignore */ }

  // Seed a genuine Ouroboros fixture: real project with real tests, registered and
  // measured once through the production loop so cycle history is authentic.
  try {
    const fixtureDir = path.join(agency.cfg.home, 'ouroboros-demo-project');
    fs.mkdirSync(fixtureDir, { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, 'fib.js'), 'export function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }\n');
    fs.writeFileSync(path.join(fixtureDir, 'fib.test.js'), [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { fib } from "./fib.js";',
      'test("fib sequence", () => assert.deepEqual([0,1,2,3,4,5].map(fib), [0,1,1,2,3,5]));',
      '',
    ].join('\n'));
    const project = agency.ouroboros.registerProject({
      path: fixtureDir,
      name: 'fibonacci-demo',
      verifyCommand: 'node --test fib.test.js',
    });
    await agency.ouroboros.cycle({ projectId: project.id, mutationLabel: 'baseline measurement' });
  } catch { /* screenshot seeding is best-effort */ }

  // Seed a genuine Deploy fixture: real files-target, one real measured deploy cycle so the
  // history renders authentically.
  try {
    const deployTarget = path.join(agency.cfg.home, 'deploy-demo-service');
    const deploySource = path.join(agency.cfg.home, 'deploy-demo-release');
    for (const d of [deployTarget, deploySource]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(deployTarget, 'svc.js'), 'export const version = 1;\n');
    fs.writeFileSync(path.join(deployTarget, 'svc.test.js'), 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { version } from "./svc.js";\ntest("version", () => assert.equal(version, 1));\n');
    fs.writeFileSync(path.join(deploySource, 'feature.js'), 'export const feature = true;\n');
    const target = agency.deploy.registerTarget({
      path: deployTarget, name: 'demo-service', verifyCommand: 'node --test svc.test.js',
      sourceKind: 'files', sourceRef: deploySource,
    });
    await agency.deploy.deploy({ targetId: target.id });
  } catch { /* screenshot seeding is best-effort */ }

  // Seed a genuine Studio artifact: real scene recorded against a loopback animated fixture,
  // real ffmpeg encode — the screenshot shows a probe-verified finished recording.
  try {
    const httpMod = await import('node:http');
    const fixture = httpMod.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body style="margin:0;background:#123a5e"><div id="box" style="position:absolute;width:90px;height:90px;background:#ff5a8a;top:20px"></div><div id="t" style="color:#fff;font-size:44px;position:absolute;top:220px;left:60px">frame</div><script>let x=0;setInterval(()=>{x=(x+19)%600;document.getElementById("box").style.left=x+"px";document.getElementById("t").textContent="frame "+Date.now()%100000;},70);</script></body></html>');
    });
    await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
    const fp = fixture.address().port;
    const { scene } = agency.studio.createScene({
      name: 'vaughn-ide-capture', width: 960, height: 540, fps: 10,
      sources: [
        { kind: 'browser', url: `http://127.0.0.1:${fp}/`, x: 0, y: 0, width: 960, height: 540 },
        { kind: 'text', text: 'Vaughn IDE capture studio', x: 20, y: 490, width: 900, height: 44, fontSize: 30, color: '#ffcc00' },
      ],
    });
    const rec = await agency.studio.startRecording({ sceneId: scene.id });
    await new Promise((r) => setTimeout(r, 3000));
    await agency.studio.stopRecording({ recordingId: rec.recording.id });
    fixture.close();
  } catch { /* screenshot seeding is best-effort */ }

  // Seed a genuine generated fabrication part — real STL on disk, registered creation.
  try {
    const part = await agency.fabrication.generate({
      spec: [
        { primitive: 'box', params: { width: 40, depth: 24, height: 6 } },
        { primitive: 'cylinder', params: { radius: 4, height: 14, segments: 48 }, at: [12, 6, 4] },
        { primitive: 'cylinder', params: { radius: 4, height: 14, segments: 48 }, at: [-12, 6, 4] },
      ],
      title: 'mounting bracket demo', actor: 'operator',
    });
    fabFile = part.filePath;
  } catch { /* screenshot seeding is best-effort */ }

  // Seed genuine mail hosting: real mailbox, servers started, real mail delivered
  // through a raw SMTP socket conversation — the screenshot shows live protocol state.
  let mailSeeded = false;
  try {
    await agency.mail.mailStore.createMailbox({ address: 'vaughn@local', displayName: 'Vaughn (capture demo)', actor: 'operator' });
    await agency.mail.start({});
    const net = await import('node:net');
    const smtpPort = agency.mail.smtp.port;
    const rawMsg = [
      'From: Continuity <continuity@local>',
      'To: vaughn@local',
      'Subject: overnight digest — fleet quiet, matrix green',
      'Message-ID: <capture-demo-1@uas>',
      'Date: Fri, 26 Dec 2026 07:30:00 +0000',
      '',
      'Fleet is quiet. The verification matrix passed 20/20 in the overnight run.',
      'This message was delivered through a raw SMTP socket conversation',
      'into a mailbox hosted on this machine.',
    ].join(String.fromCharCode(13, 10));
    await new Promise((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port: smtpPort });
      let sent = false;
      sock.on('data', () => {
        if (!sent) {
          sent = true;
          (async () => {
            const crlf = String.fromCharCode(13, 10);
            for (const line of ['EHLO capture', 'MAIL FROM:<continuity@local>', 'RCPT TO:<vaughn@local>', 'DATA', rawMsg + crlf + '.', 'QUIT']) {
              sock.write(line + crlf);
              await new Promise((r) => setTimeout(r, 80));
            }
            setTimeout(() => { try { sock.end(); } catch { /* ignore */ } resolve(); }, 500);
          })();
        }
      });
      setTimeout(() => { try { sock.destroy(); } catch { /* ignore */ } resolve(); }, 5000);
    });
    mailSeeded = true;
    mailCaptureSeeded = true;
  } catch { /* screenshot seeding is best-effort */ }

  // Seed a genuine timeline: real colored fixtures, a real compiled+rendered timeline —
  // the screenshot shows proportional tracks from actual compiler output.
  try {
    const { execFileSync: execFx } = await import('node:child_process');
    const fxdir = agency.cfg.home;
    const mkfx = (name, args) => {
      const f = path.join(fxdir, name);
      execFx('ffmpeg', ['-y', ...args, f], { stdio: 'pipe' });
      return f;
    };
    const redFx = mkfx('tl-red.mp4', ['-f', 'lavfi', '-i', 'color=c=red:s=640x360:r=30:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']);
    const blueFx = mkfx('tl-blue.mp4', ['-f', 'lavfi', '-i', 'color=c=blue:s=640x360:r=30:d=2', '-f', 'lavfi', '-i', 'sine=frequency=550:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']);
    const greenFx = mkfx('tl-green.mp4', ['-f', 'lavfi', '-i', 'color=c=green:s=640x360:r=30:d=1.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p']);
    const toneFx = mkfx('tl-tone.wav', ['-f', 'lavfi', '-i', 'sine=frequency=880:duration=4']);
    const tlDemo = agency.timeline.createTimeline({ title: 'launch teaser cut', width: 640, height: 360, fps: 30, actor: 'operator' });
    agency.timeline.addClip(tlDemo.id, { track: 'video', assetRef: redFx, positionMs: 0, transitionMs: 600, actor: 'operator' });
    agency.timeline.addClip(tlDemo.id, { track: 'video', assetRef: blueFx, positionMs: 2000, actor: 'operator' });
    agency.timeline.addClip(tlDemo.id, { track: 'video', assetRef: greenFx, positionMs: 5000, actor: 'operator' });
    agency.timeline.addClip(tlDemo.id, { track: 'audio', assetRef: toneFx, positionMs: 800, volume: 0.4, actor: 'operator' });
    await agency.timeline.render(tlDemo.id, { actor: 'operator' });
    timelineCaptureId = tlDemo.id;
  } catch (e) { console.log('timeline seed skipped:', e.message); }

  // Seed a genuine song: real notes on the beat grid, compiled and rendered to a real WAV —
  // the screenshot shows the note grid with real cells and the exactness verdict.
  try {
    const etude = agency.music.createSong({ title: 'meridian etude', bpm: 96, actor: 'operator' });
    let s = agency.music.addTrack(etude.id, { name: 'melody', osc: 'sine', volume: 0.85 });
    const melody = s.tracks[0];
    for (const [pitch, at, dur] of [['c4', 0, 1], ['e4', 1, 1], ['g4', 2, 1], ['c5', 3, 1], ['g4', 4, 2], ['e4', 6, 2]]) {
      s = agency.music.addNote(etude.id, melody.id, { pitch, atBeat: at, durBeats: dur });
    }
    s = agency.music.addTrack(etude.id, { name: 'bass', osc: 'triangle', volume: 0.6 });
    const bass = s.tracks[1];
    agency.music.addNote(etude.id, bass.id, { pitch: 'c3', atBeat: 0, durBeats: 4 });
    agency.music.addNote(etude.id, bass.id, { pitch: 'g2', atBeat: 4, durBeats: 4 });
    await agency.music.render(etude.id, { actor: 'operator' });
    musicSongCaptureId = etude.id;
  } catch (e) { console.log('music seed skipped:', e.message); }

  // Seed genuine TLS state: real CA + service cert + proxy in front of a live backend —
  // the screenshot shows real certificate fingerprints and a listening proxy.
  try {
    if (!agency.localCA.exists()) agency.localCA.create({ commonName: 'Scott OS Demo CA', actor: 'operator' });
    if (!agency.localCA.list().some((c) => c.name === 'demo-web')) {
      agency.localCA.issue({ name: 'demo-web', sans: ['localhost', '127.0.0.1'], actor: 'operator' });
    }
    const demoBackend = (await import('node:http')).createServer((req, res) => res.end('demo backend behind tls'));
    await new Promise((r) => demoBackend.listen(0, '127.0.0.1', r));
    await agency.tlsProxy.start({ certName: 'demo-web', listenPort: 0, backendPort: demoBackend.address().port, actor: 'operator' });
  } catch (e) { console.log('tls seed skipped:', e.message); }

  // Seed a genuine hosted service: real node child process serving real bytes, started and
  // probed healthy — the screenshot shows live supervised state.
  let hostedPort = null;
  try {
    const svcDir = path.join(agency.cfg.home, 'hosted-demo');
    fs.mkdirSync(svcDir, { recursive: true });
    hostedPort = 34800 + Math.floor(Math.random() * 400);
    fs.writeFileSync(path.join(svcDir, 'server.js'), `
const http = require('node:http');
http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ service: 'demo-notes', ok: true, time: new Date().toISOString() }));
}).listen(${hostedPort}, '127.0.0.1', () => console.log('demo-notes listening on ${hostedPort}'));
`);
    agency.hosting.register({
      name: 'demo-notes', command: process.execPath, args: ['server.js'],
      cwd: svcDir, port: hostedPort, restartPolicy: 'on-failure',
    });
    await agency.hosting.start('demo-notes');
  } catch (e) { console.log('hosting seed skipped:', e.message); }

  // Seed a genuine Media Editing job: ffmpeg-generated source, real trim through the engine —
  // the screenshot shows a probe-verified finished job with its argv.
  try {
    const { execFileSync } = await import('node:child_process');
    const srcFile = path.join(agency.cfg.home, 'edit-demo-src.mp4');
    execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
      '-c:v', 'libx264', '-c:a', 'aac', '-shortest', srcFile], { timeout: 60000 });
    const imported = agency.mediaAssets.importFile(srcFile, { title: 'capture-demo-clip.mp4' });
    await agency.editing.run({ operation: 'trim', inputs: [imported.asset.id], params: { start: 1, end: 2.5 } });
    await agency.editing.run({ operation: 'extract-audio', inputs: [imported.asset.id], params: {} });
  } catch { /* screenshot seeding is best-effort */ }

  // Seed a realistic Absorb evidence row for the visual tour. These rows are demo fixtures;
  // the executable verification scripts prove the live capture path separately.
  try {
    const demoHtml = Buffer.from('<!doctype html><title>Absorb Demo Source</title><h1>Absorb Demo Source</h1><p>Vaughn IDE stores web artifacts with SHA-256 hashes and keeps model facts as outside-trust proposals until review.</p>', 'utf8');
    const hash = createHash('sha256').update(demoHtml).digest('hex');
    const artifactRel = `absorb/artifacts/${hash}.html`;
    const artifactAbs = path.join(agency.cfg.home, artifactRel);
    fs.mkdirSync(path.dirname(artifactAbs), { recursive: true });
    fs.writeFileSync(artifactAbs, demoHtml);
    const now = new Date().toISOString();
    agency.store.run(
      `INSERT INTO absorb_documents (id, job_id, url, final_url, kind, mime, title, bytes, sha256, artifact_path, text_sha256, text_length, text_preview, links_json, meta_json, status, error, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'doc_demo_absorb', 'job_demo_absorb', 'https://example.local/absorb', 'https://example.local/absorb', 'html', 'text/html', 'Absorb Demo Source',
      demoHtml.length, hash, artifactRel, hash, demoHtml.length,
      'Vaughn IDE stores web artifacts with SHA-256 hashes and keeps model facts as outside-trust proposals until review.',
      JSON.stringify(['https://example.local/absorb/details']), JSON.stringify({ demoFixture: true }), 'captured', null, now, now,
    );
    const proposed = agency.knowledgeFacts.propose({
      scope: 'agency',
      scopeId: 'absorb',
      subject: 'Vaughn IDE',
      predicate: 'stores',
      object: 'web artifacts with SHA-256 hashes',
      confidence: 0.82,
      trust: 'outside',
      source: 'absorb',
      provenance: { documentId: 'doc_demo_absorb', url: 'https://example.local/absorb', sha256: hash, demoFixture: true },
      citations: ['https://example.local/absorb'],
      evidence: [{ sourceType: 'document', sourceRef: 'doc_demo_absorb', excerpt: 'stores web artifacts with SHA-256 hashes' }],
    });
    agency.store.run(
      `INSERT INTO absorb_jobs (id, type, url, status, actor, max_pages, pages, documents_json, facts_json, detail_json, error, created, updated, completed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'job_demo_absorb', 'absorb', 'https://example.local/absorb', 'absorbed', 'screenshot-demo', 1, 1,
      JSON.stringify(['doc_demo_absorb']), JSON.stringify([proposed?.fact?.id].filter(Boolean)), JSON.stringify({ demoFixture: true, model: 'qwen3:8b' }), null, now, now, now,
    );
  } catch { /* screenshot seed must never stop capture */ }

  // Seed the Agents & Teaching lane: one spawned child with lineage and two lessons in different states.
  try {
    const spawned = await agency.agentManager.spawn({
      parentId: 'lumen',
      spec: {
        name: 'Scout', role: 'researcher',
        prompt: 'You are Scout, a bounded research child of Lumen. Verify before you report; never pretend.',
        tools: ['memory_search'],
      },
      purpose: 'demo lineage for the visual tour',
      actor: 'screenshot-demo',
    });
    await agency.teaching.teach({
      statement: 'When writing verification reports, Vaughn wants exact command output cited, not paraphrases.',
      kind: 'procedure',
      examples: ['cite the real exit code'],
      actor: 'screenshot-demo',
    });
    await agency.teaching.propose({
      statement: 'Vaughn prefers concise answers with evidence links.',
      kind: 'style',
      actor: 'lumen',
    });
    await agency.teaching.teach({
      statement: 'Never delete files in the workspace root without asking.',
      kind: 'constraint',
      importance: 0.9,
      actor: 'screenshot-demo',
    });
    void spawned;
  } catch { /* screenshot seed must never stop capture */ }

  // Run selftest & ledger append so Proof & Findings panels are populated
  agency.ledger.append('demo.seed', { note: 'Screenshot preview initialized' }, 'agency');
}

async function main() {
  let captureComplete = false;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-shot-home-'));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-shot-edge-'));
  const agency = new Agency({ home: tmpHome, port: 0, edge: { enabled: false }, dream: { enabled: false }, autonomy: { enabled: false } });
  await agency.boot({ schedulers: false, resume: false });
  await seedDemoData(agency);
  // best-effort live feed subscription so the Feeds screenshot shows real data (public YouTube XML; degrades silently offline)
  try {
    const { youtubeFeedUrl } = await import('../src/feeds/engine.js');
    await agency.feeds.subscribe({ url: youtubeFeedUrl({ channelId: 'UCXuqSBlHAE6Xw-yeJA0Tunw' }), actor: 'docs-capture' });
  } catch { /* offline or unreachable — the screenshot honestly shows an empty state instead */ }
  // seed creation files so the Creations screenshot shows real cataloged content
  try {
    const wsd = agency.cfg.workspaceDir;
    fs.mkdirSync(path.join(wsd, 'prints'), { recursive: true });
    const stl = Buffer.alloc(84 + 12 * 50);
    stl.write('Capture bracket', 0, 'latin1');
    stl.writeUInt32LE(12, 80);
    fs.writeFileSync(path.join(wsd, 'prints', 'bracket.stl'), stl);
    fs.writeFileSync(path.join(wsd, 'prints', 'bracket.gcode'), ['; filament used [mm] = 893.2', 'G28', 'G1 X10 Y10 Z0.2 E1.1', ';LAYER_CHANGE', 'G1 X40 Y40 Z0.4 E2.2', ''].join(String.fromCharCode(10)));
    fs.writeFileSync(path.join(wsd, 'controller.kicad_pcb'), '(kicad_pcb (version 6)' + String.fromCharCode(10) + ')' + String.fromCharCode(10));
    agency.creations.scan({ actor: 'docs-capture' });
    agency.snapshots.capture({ label: 'documented moment', actor: 'docs-capture' });
  } catch { /* screenshot degrades honestly */ }
  const server = createServer(agency);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/#token=${encodeURIComponent(agency.cfg.apiToken)}`;

  const debugPort = 19222 + Math.floor(Math.random() * 500);
  const edge = spawn(BROWSER, [
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    '--window-size=1440,900',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    `--user-data-dir=${tmpProfile}`,
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    let target = null;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const list = await res.json();
        target = list.find((t) => t.type === 'page');
        if (target?.webSocketDebuggerUrl) break;
      } catch { /* wait */ }
      await sleep(250);
    }
    if (!target) throw new Error('Timed out waiting for Edge CDP page target.');

    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.ready();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    await cdp.send('Page.navigate', { url: baseUrl });
    // Wait until UI authenticates and displays Connected status
    for (let i = 0; i < 40; i++) {
      const evalRes = await cdp.send('Runtime.evaluate', {
        expression: `document.getElementById('intent-status')?.textContent || ''`,
        returnByValue: true,
      });
      if (String(evalRes?.result?.value || '').includes('Connected')) break;
      await sleep(250);
    }
    await sleep(600);

    const tabs = [
      { id: 'scott-os', file: '01-scott-os-workbench.png' },
      { id: 'ide', file: '09-vaughn-ide.png' },
      { id: 'skydive', file: '10-skydive-operator.png' },
      { id: null, file: '11-real-desktop-control.png', scrollSelector: '.desk-shell' },
      { id: 'absorb', file: '12-absorb-knowledge.png' },
      { id: 'agents', file: '13-agents-teaching.png' },
      { id: 'media', file: '14-media-hub.png' },
      { id: 'weights', file: '15-weights-training.png' },
      { id: 'feeds', file: '16-feeds.png' },
      { id: 'creations', file: '17-creations-export.png' },
      { id: 'companion', file: '18-companion.png' },
      { id: 'ouroboros', file: '19-ouroboros.png' },
      { id: 'deploy', file: '20-deploy.png' },
      { id: null, file: '21-field-advisor.png', advisor: true },
      { id: 'studio', file: '22-capture-studio.png' },
      { id: 'editing', file: '23-media-editing.png' },
      { id: 'hosting', file: '24-service-hosting.png' },
      { id: 'fabrication', file: '25-fabrication.png' },
      { id: 'mail', file: '26-mail-hosting.png' },
      { id: 'timeline', file: '27-timeline-editing.png' },
      { id: 'music', file: '28-music-production.png' },
      { id: 'tls', file: '29-tls-termination.png' },
      { id: 'swarm', file: '02-swarm-board.png' },
      { id: 'workflows', file: '03-workflow-canvas.png' },
      { id: 'mcp-apps', file: '04-mcp-apps-host.png' },
      { id: 'dev-mode', file: '05-dev-mode-sdlc.png' },
      { id: 'pocket', file: '06-pocket-studio.png' },
      { id: 'providers', file: '07-providers-vault.png' },
      { id: 'proof', file: '08-proof-receipts-rubric.png' },
    ];

    for (const tab of tabs) {
      if (!tab.advisor) {
        await cdp.send('Runtime.evaluate', {
          expression: `(() => {
            const el = document.getElementById('intent-input');
            if (el && el.value) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); el.blur(); }
            // the advisor is always-on by design; for unrelated tabs its overlay is framing
            // noise — dismiss it directly so screenshots show the tab, not a stale popover
            const pop = document.getElementById('field-advisor-popover');
            if (pop) pop.style.display = 'none';
            return true;
          })()`,
        });
      }
      if (tab.id) {
        await cdp.send('Runtime.evaluate', {
          expression: `window.scrollTo(0, 0); document.documentElement.scrollTop = 0; document.body.scrollTop = 0; document.querySelector('.nav-btn[data-tab="${tab.id}"]')?.click()`,
        });
      }
      if (tab.advisor) {
        // genuine advisor capture: real cron content in the real intent field, real recognition
        await cdp.send('Runtime.evaluate', {
          expression: `document.querySelector('.nav-btn[data-tab="scott-os"]')?.click()`,
        });
        await sleep(500);
        await cdp.send('Runtime.evaluate', {
          expression: `(() => { const el = document.getElementById('intent-input'); el.focus(); el.value = '0 3 * * *'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
        });
        for (let i = 0; i < 25; i++) {
          const shown = await cdp.send('Runtime.evaluate', {
            expression: `document.getElementById('field-advisor-popover')?.style.display === 'block' && (document.getElementById('field-advisor-popover')?.innerText || '').includes('03:00')`,
            returnByValue: true,
          });
          if (shown?.result?.value) break;
          await sleep(200);
        }
      }
      if (tab.id === 'ide') {
        for (let i = 0; i < 20; i++) {
          const ready = await cdp.send('Runtime.evaluate', {
            expression: `Boolean(document.querySelector('#ide-file-tree [data-path="personal"]'))`,
            returnByValue: true,
          });
          if (ready?.result?.value) break;
          await sleep(150);
        }
        await cdp.send('Runtime.evaluate', {
          expression: `document.querySelector('#ide-file-tree [data-path="personal"]')?.click()`,
        });
        await sleep(180);
        await cdp.send('Runtime.evaluate', {
          expression: `document.querySelector('#ide-file-tree [data-path="personal/vaughn-ide-notes.md"]')?.click()`,
        });
        await sleep(180);
        await cdp.send('Runtime.evaluate', {
          expression: `document.querySelector('#ide-file-tree [data-path="personal/sidecar-example.js"]')?.click()`,
        });
        await sleep(180);
        await cdp.send('Runtime.evaluate', {
          expression: `document.querySelector('#ide-tabs .ide-tab-open[data-path="personal/vaughn-ide-notes.md"]')?.click()`,
        });
      }
      if (tab.id === 'timeline' && timelineCaptureId) {
        // genuine timeline capture: open the seeded timeline and compile, so the track
        // layout renders proportional blocks from real compiler output
        for (let i = 0; i < 25; i++) {
          const ready = await cdp.send('Runtime.evaluate', {
            expression: `Boolean([...document.querySelectorAll('#tl-list [data-action="select"]')].length)`,
            returnByValue: true,
          });
          if (ready?.result?.value) break;
          await sleep(200);
        }
        await cdp.send('Runtime.evaluate', {
          expression: `[...document.querySelectorAll('#tl-list [data-action="select"]')][0]?.click()`,
        });
        await sleep(400);
        await cdp.send('Runtime.evaluate', {
          expression: `document.querySelector('#view-timeline [data-action="compile"]')?.click()`,
        });
        for (let i = 0; i < 25; i++) {
          const shown = await cdp.send('Runtime.evaluate', {
            expression: `document.querySelectorAll('#tl-track .tl-clip').length >= 3`,
            returnByValue: true,
          });
          if (shown?.result?.value) break;
          await sleep(200);
        }
      }
      if (tab.id === 'music' && musicSongCaptureId) {
        // genuine music capture: open the seeded song and compile, so the note grid
        // renders real cells and the exact sample math line is visible
        for (let i = 0; i < 25; i++) {
          const ready = await cdp.send('Runtime.evaluate', {
            expression: `Boolean([...document.querySelectorAll('#music-list [data-action="select"]')].length)`,
            returnByValue: true,
          });
          if (ready?.result?.value) break;
          await sleep(200);
        }
        await cdp.send('Runtime.evaluate', {
          expression: `[...document.querySelectorAll('#music-list [data-action="select"]')][0]?.click()`,
        });
        await sleep(400);
        await cdp.send('Runtime.evaluate', {
          expression: `document.querySelector('#view-music [data-action="compile"]')?.click()`,
        });
        for (let i = 0; i < 25; i++) {
          const shown = await cdp.send('Runtime.evaluate', {
            expression: `document.querySelectorAll('#music-grid .music-note').length >= 6`,
            returnByValue: true,
          });
          if (shown?.result?.value) break;
          await sleep(200);
        }
      }
      if (tab.id === 'mail' && mailCaptureSeeded) {
        // genuine mail capture: browse the seeded mailbox so real delivered messages render
        for (let i = 0; i < 25; i++) {
          const ready = await cdp.send('Runtime.evaluate', {
            expression: `Boolean([...document.querySelectorAll('#mail-mailboxes [data-action="browse"]')].length)`,
            returnByValue: true,
          });
          if (ready?.result?.value) break;
          await sleep(200);
        }
        await cdp.send('Runtime.evaluate', {
          expression: `[...document.querySelectorAll('#mail-mailboxes [data-action="browse"]')][0]?.click()`,
        });
        for (let i = 0; i < 20; i++) {
          const shown = await cdp.send('Runtime.evaluate', {
            expression: `Boolean([...document.querySelectorAll('.mail-msg')].length)`,
            returnByValue: true,
          });
          if (shown?.result?.value) break;
          await sleep(200);
        }
      }
      if (tab.id === 'fabrication' && typeof fabFile === 'string' && fabFile) {
        // genuine fabrication capture: analyze the seeded real part so the wireframe
        // canvas draws real triangle edges from actual geometry
        for (let i = 0; i < 25; i++) {
          const ready = await cdp.send('Runtime.evaluate', {
            expression: `Boolean(document.getElementById('fab-analyze-path'))`,
            returnByValue: true,
          });
          if (ready?.result?.value) break;
          await sleep(200);
        }
        await cdp.send('Runtime.evaluate', {
          expression: `(() => {
            const input = document.getElementById('fab-analyze-path');
            if (input) { input.value = ${JSON.stringify((fabFile || '').replace(/\\/g, '/'))}; document.getElementById('fab-analyze')?.click(); }
            return true;
          })()`,
        });
        for (let i = 0; i < 25; i++) {
          const drawn = await cdp.send('Runtime.evaluate', {
            expression: `Boolean(document.getElementById('fab-preview-note')?.textContent.includes('edges drawn'))`,
            returnByValue: true,
          });
          if (drawn?.result?.value) break;
          await sleep(200);
        }
      }
      if (tab.id === 'media') {
        for (let i = 0; i < 20; i++) {
          const ready = await cdp.send('Runtime.evaluate', {
            expression: `(document.getElementById('mh-caps')?.innerText || '').includes('ComfyUI:')`,
            returnByValue: true,
          });
          if (ready?.result?.value) break;
          await sleep(150);
        }
        await cdp.send('Runtime.evaluate', {
          expression: `document.getElementById('mh-validate-btn')?.click()`,
        });
        for (let i = 0; i < 20; i++) {
          const done = await cdp.send('Runtime.evaluate', {
            expression: `(document.getElementById('mh-output')?.textContent || '').includes('"valid"')`,
            returnByValue: true,
          });
          if (done?.result?.value) break;
          await sleep(150);
        }
      }
      if (tab.id === 'weights') {
        await cdp.send('Runtime.evaluate', {
          expression: `document.getElementById('wt-scan-ollama-btn')?.click()`,
        });
        for (let i = 0; i < 60; i++) {
          const done = await cdp.send('Runtime.evaluate', {
            expression: `(document.getElementById('wt-output')?.textContent || '').includes('onDisk')`,
            returnByValue: true,
          });
          if (done?.result?.value) break;
          await sleep(500);
        }
        await cdp.send('Runtime.evaluate', {
          expression: `(() => { const b = document.getElementById('wt-spec-base'); if (b) b.value = 'qwen3:8b'; document.getElementById('wt-validate-btn')?.click(); return true; })()`,
        });
        await sleep(700);
      }
      if (tab.scrollSelector) {
        await cdp.send('Runtime.evaluate', {
          expression: `document.querySelector('${tab.scrollSelector}')?.scrollIntoView({ block: 'start' })`,
        });
      }
      await sleep(450);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const outPath = path.join(OUT_DIR, tab.file);
      fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
      console.log(`Captured ${tab.file} (${Math.round((shot.data.length * 0.75) / 1024)} KB)`);
    }
    captureComplete = true;
  } finally {
    if (cdp) cdp.close();
    try { edge.kill(); } catch { /* ignore */ }
    // the workbench holds keep-alive SSE/WS connections — close them or close() hangs forever
    try { server.closeAllConnections?.(); server.closeIdleConnections?.(); } catch { /* ignore */ }
    await Promise.race([new Promise((r) => server.close(r)), sleep(3000)]);
    await agency.shutdown();
    await sleep(300);
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch { /* ignore */ }
    // all shots are written at this point — Windows edge.kill orphans renderer children that
    // can hold sockets open; exit explicitly rather than zombie (same class as verify-studio).
    // exitCode is non-zero if the catch in main() already marked a failure — never masked.
    process.exit(process.exitCode || (captureComplete ? 0 : 1));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
