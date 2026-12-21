import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  createTestAgency,
  startTestServer,
  httpRequest,
} from './helpers.js';
import { PrepushScanner } from '../src/dev/prepush.js';
import { TrailheadMockServer, TicketsClient } from '../src/dev/tickets.js';
import { StageEngine, SDLC_FRAMEWORKS } from '../src/dev/stage-engine.js';
import { sloplint } from '../src/dev/sloplint.js';
import { POCKET_KIT_IDS, PocketKitService } from '../src/pocket/kits.js';
import { crc32 } from '../src/pocket/engine.js';
import { KWANT_BOT_PRESETS, TEAM_PACKS } from '../src/agents/roster.js';
import { ComposioClient, COMPOSIO_POPULAR } from '../src/protocols/composio.js';

function kwantScriptHandler(req) {
  const sys = String(req.system || '');
  const last = String(req.messages?.[req.messages.length - 1]?.content || '');
  if (/audit|challenge|defect|rebut/i.test(sys) || /audit|defect/i.test(last)) {
    return JSON.stringify({
      verdict: 'pass',
      confidence: 0.92,
      defects: [],
      summary: 'Independent audit found no blocking issues.',
    });
  }
  return JSON.stringify({
    thought: 'Completed deterministic Kwant task',
    final: 'Verified output 42',
    confidence: 0.9,
  });
}

test('RUB-KWANT-01: task_verdicts_no_delete trigger, Verifier checks, Auditor challenger!=owner, AutoFix & FlightSchool', async () => {
  const ctx = await createTestAgency({ scriptedHandler: kwantScriptHandler });
  try {
    const { agency, workspaceDir } = ctx;

    // 1. Verifier contract + real checks + immutable task_verdicts trigger
    const targetFile = path.join(workspaceDir, 'output.txt');
    fs.writeFileSync(targetFile, 'deterministic-payload-123\n', 'utf8');

    const taskId = 'tk_verify_1';
    agency.verifier.setContract(taskId, {
      checks: [
        { kind: 'file_exists', path: targetFile },
        { kind: 'file_contains', path: targetFile, text: 'deterministic-payload-123' },
      ],
    });
    const vRes = await agency.verifier.verifyTask(taskId, {
      authorModel: 'scripted-v1',
      confidence: 0.95,
    });
    assert.equal(vRes.verdict, 'pass');

    // SQLite trigger task_verdicts_no_delete must refuse DELETE
    assert.throws(
      () => agency.store.run('DELETE FROM task_verdicts WHERE task_id = ?', taskId),
      /task_verdicts.*cannot be deleted|delete|immutable|BEFORE DELETE/i,
    );

    // 2. Auditor enforces challenger !== owner even if same agent requested
    const picked = agency.auditor.pickChallenger('lumen');
    assert.notEqual(picked, 'lumen');

    const forcedDiff = await agency.auditor.audit({
      taskId,
      ownerAgent: 'lumen',
      challengerAgent: 'lumen',
      output: 'Verified deliverable text',
      instructions: 'Summarize test',
    });
    assert.notEqual(forcedDiff.challengerAgent || forcedDiff.challenger_agent, 'lumen');

    // 3. AutoFix failure classification + recovery plan
    const rec = await agency.autofix.recover({
      taskId,
      error: new Error('SQLITE_BUSY: database is locked'),
      checkpoint: { step: 2 },
      runner: async () => ({ fixed: true }),
    });
    assert.equal(rec.ok, true);
    assert.ok(agency.autofix.attempts(taskId).length >= 1);

    // 4. FlightSchool observation + tier proposal + approval
    agency.flightSchool.recordObservation({
      agentId: 'tycho',
      taskClass: 'math',
      taskId,
      passed: true,
      score: 0.95,
      latencyMs: 50,
    });
    const prop = agency.flightSchool.proposeTier('tycho', 'math', 'act');
    assert.equal(prop.status, 'pending');
    const approved = agency.flightSchool.decideProposal(prop.id, true, 'operator');
    assert.equal(approved.status, 'approved');
    assert.equal(agency.flightSchool.getPolicy('tycho', 'math').tier, 'act');
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-KWANT-02: PrepushScanner, TrailheadMockServer Jira brief, 5 SDLC frameworks, sloplint & KnowledgeFacts dispute', async () => {
  const ctx = await createTestAgency({ scriptedHandler: kwantScriptHandler });
  const trailhead = new TrailheadMockServer();
  const thInfo = await trailhead.start(0);
  try {
    const { agency, workspaceDir } = ctx;

    // 1. PrepushScanner detects leaked secrets and weakened tests
    const scanner = new PrepushScanner({ store: agency.store, ledger: agency.ledger });
    const scanRes = scanner.scan({
      files: {
        'src/leak.js': 'export const KEY = "ghp_1234567890abcdef1234567890abcdef1234";\n',
        'test/weak.test.js': 'import test from "node:test"; test.skip("was failing", () => {});\n',
      },
    });
    assert.equal(scanRes.passed, false);
    assert.equal(scanRes.status, 'blocked');
    assert.ok(scanRes.findings.some((f) => f.category === 'gitleaks'));
    assert.ok(scanRes.findings.some((f) => f.category === 'weakened_tests'));

    // 2. TrailheadMockServer Jira/Confluence loopback + TicketsClient brief
    const tickets = new TicketsClient({ baseUrl: thInfo.url });
    const issues = await tickets.searchJql('TRAIL');
    assert.ok(Array.isArray(issues) && issues.length >= 1);
    const brief = await tickets.draftBrief(issues[0].key);
    assert.ok(brief.id);
    assert.match(JSON.stringify(brief), new RegExp(issues[0].key));

    // 3. All 5 SDLC frameworks in StageEngine
    const stages = new StageEngine(agency.store);
    const frameworks = stages.listFrameworks();
    assert.equal(frameworks.length, 5);
    assert.equal(Object.keys(SDLC_FRAMEWORKS).length, 5);
    const started = stages.start(Object.keys(SDLC_FRAMEWORKS)[0], { title: 'Feature Alpha' });
    assert.ok(started.id);
    const advanced = stages.advance(started.id, {
      summary: 'Spec complete',
      brief: 'Feature brief',
      owner: 'tycho',
      scope: 'small',
      tests: 'passed',
    });
    assert.ok(advanced.stageIndex >= 1 || advanced.currentStage !== started.currentStage);

    // 4. sloplint detects vague/hedging/boilerplate AI-slop prose
    const slop = sloplint(
      'Let us delve into this vibrant tapestry. It is important to note that moreover, this testament to innovation seamlessly leverages robust cutting-edge paradigm shifts. In conclusion, we must navigate the nuanced landscape.',
    );
    assert.ok(slop.findings.length >= 1 || slop.score < 100);

    // 5. KnowledgeFacts numbers_differ contradiction / dispute & resolution
    const f1 = agency.knowledgeFacts.propose({
      subject: 'acme_revenue_2025',
      predicate: 'reported_usd',
      object: '1000000',
      autoConfirm: true,
    });
    const f2 = agency.knowledgeFacts.propose({
      subject: 'acme_revenue_2025',
      predicate: 'reported_usd',
      object: '2500000',
      autoConfirm: false,
    });
    assert.ok(f1.fact?.id && f2.fact?.id);
    const disputes = agency.knowledgeFacts.listDisputes('open');
    assert.ok(disputes.length >= 1);
    assert.ok(disputes.some((d) => /numbers_differ|number|conflict/i.test(JSON.stringify(d))));
    const resolved = agency.knowledgeFacts.resolveDispute(disputes[0].id, {
      winnerFactId: f1.fact.id,
      by: 'operator',
    });
    assert.equal(resolved.status, 'resolved');
  } finally {
    await trailhead.close();
    await ctx.cleanup();
  }
});

test('RUB-KWANT-03: All 7 Pocket kits + MadeKits linter/rollback + /wall.zip + LifeAssistant .ics/.vcf + undo receipt', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);
  try {
    const { agency } = ctx;

    // 1. All 7 built-in Pocket kits
    assert.equal(POCKET_KIT_IDS.length, 7);
    const kitsSvc = new PocketKitService({ engine: agency.pocket });
    let firstPocketCode = null;
    for (const kitId of POCKET_KIT_IDS) {
      const created = kitsSvc.create(kitId, { title: `Kit ${kitId}` });
      assert.ok(created.code || created.app?.code);
      const code = created.code || created.app.code;
      firstPocketCode ||= code;
      const html = kitsSvc.renderHtml(code);
      assert.match(html, /<html|<!doctype/i);
    }

    // 2. MadeKits linter rejects broken/secret-leaking kits, allows valid reducer, supports rollback
    assert.equal(agency.madeKits.lint('function reduce( {').ok, false);
    assert.throws(
      () => agency.madeKits.create({
        name: 'Bad Secret Kit',
        code: 'const tok = "ghp_1234567890abcdef1234567890abcdef1234"; function reduce(state) { return state; }',
      }),
      /secret|ghp|token|failed/i,
    );
    const goodKit = agency.madeKits.create({
      name: 'Counter Kit',
      code: 'function reduce(state, action) { const n = (state.count || 0) + (action.type === "inc" ? 1 : 0); return { ...state, count: n }; }',
    });
    const updatedKit = agency.madeKits.update(
      goodKit.id,
      'function reduce(state, action) { return { ...state, count: (state.count || 0) + 10 }; }',
    );
    assert.equal(updatedKit.version, 2);
    const rolled = agency.madeKits.rollback(goodKit.id, 1);
    assert.equal(rolled.version, 3);
    assert.match(rolled.code, /\+ \(action\.type === "inc"/);

    // 3. /api/pocket/:code/wall.zip export returns valid stored PKZIP binary (local header, central dir, EOCD, CRC-32)
    const wallHttp = await fetch(`${srv.baseUrl}/api/pocket/${firstPocketCode}/wall.zip`, {
      headers: { authorization: `Bearer ${srv.token}` },
    });
    assert.equal(wallHttp.status, 200);
    const zipBuf = Buffer.from(await wallHttp.arrayBuffer());
    assert.ok(zipBuf.length >= 30);
    // Local file header PK\x03\x04
    assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);
    const method = zipBuf.readUInt16LE(8);
    assert.equal(method, 0, 'wall.zip should use store method (0)');
    const expectedCrc = zipBuf.readUInt32LE(14);
    const compSize = zipBuf.readUInt32LE(18);
    const uncompSize = zipBuf.readUInt32LE(22);
    assert.equal(compSize, uncompSize);
    const nameLen = zipBuf.readUInt16LE(26);
    const extraLen = zipBuf.readUInt16LE(28);
    const fileName = zipBuf.subarray(30, 30 + nameLen).toString('utf8');
    assert.equal(fileName, 'manifest.json', `unexpected first zip entry name: ${fileName}`);
    const payload = zipBuf.subarray(30 + nameLen + extraLen, 30 + nameLen + extraLen + uncompSize);
    assert.equal(payload.length, uncompSize);
    assert.equal(crc32(payload), expectedCrc, 'PKZIP CRC-32 mismatch');
    const wallManifest = JSON.parse(payload.toString('utf8'));
    assert.equal(wallManifest.code, firstPocketCode);
    assert.ok(wallManifest.kit);
    assert.ok(Array.isArray(wallManifest.items));
    // Central directory header PK\x01\x02 & EOCD PK\x05\x06
    const cdOffset = 30 + nameLen + extraLen + compSize;
    assert.equal(zipBuf.readUInt32LE(cdOffset), 0x02014b50, 'missing central directory header');
    const cdNameLen = zipBuf.readUInt16LE(cdOffset + 28);
    assert.equal(zipBuf.subarray(cdOffset + 46, cdOffset + 46 + cdNameLen).toString('utf8'), 'manifest.json');
    const eocdOffset = zipBuf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    assert.ok(eocdOffset > cdOffset, 'missing PKZIP End of Central Directory');
    assert.ok(zipBuf.readUInt16LE(eocdOffset + 10) >= 1, 'EOCD must list >= 1 entry');

    // 4. LifeAssistant .ics & .vcf ingest + undo receipt restoration
    const icsSample = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'SUMMARY:Dentist Appointment',
      'DTSTART:20261225T150000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const vcfSample = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Jane Doe',
      'TEL:+15551234567',
      'END:VCARD',
    ].join('\r\n');

    const icsIngested = agency.life.ingest({ format: 'ics', content: icsSample });
    assert.ok(icsIngested.moments.length >= 1);
    const vcfIngested = agency.life.ingest({ format: 'vcf', content: vcfSample });
    assert.ok(vcfIngested.moments.length >= 1);

    const momentId = icsIngested.moments[0].id;
    const delRes = agency.life.deleteMoment(momentId);
    assert.equal(agency.life.getMoment(momentId), null);
    assert.ok(delRes.receipt?.id);
    const undone = agency.life.undo(delRes.receipt.id);
    assert.equal(undone.ok, true);
    assert.ok(agency.life.getMoment(momentId), 'undo receipt must restore deleted life moment');
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});

test('RUB-KWANT-04: ZombieHunter, 28 presets + 11 packs, GoalMonitor, ParallelScenarios, Composio loopback & agent_connections', async () => {
  const ctx = await createTestAgency({ scriptedHandler: kwantScriptHandler });
  const composio = new ComposioClient();
  const compUrl = await composio.startMockServer(0);
  try {
    const { agency } = ctx;

    // 1. 28 bot presets + 11 team packs
    assert.equal(KWANT_BOT_PRESETS.length, 28);
    assert.equal(TEAM_PACKS.length, 11);

    // 2. ZombieHunter flags stale follow-up threads & allows snooze/dismiss
    const staleDate = new Date(Date.now() - 72 * 3600_000).toISOString();
    const zh = await agency.zombie.scan({
      staleHours: 48,
      threads: [
        { id: 'thr_1', title: 'Waiting on vendor quote', lastActivityAt: staleDate, participants: ['vendor@example.com'] },
      ],
    });
    assert.ok(zh.cases.length >= 1);
    const snoozed = agency.zombie.decide(zh.cases[0].id, 'snooze', { hours: 24 });
    assert.equal(snoozed.status, 'snoozed');

    // 3. GoalMonitor evaluation triggers failure alert after confirmFailures threshold
    let failProbe = true;
    agency.goals.registerEvaluator('probe', () => ({ ok: !failProbe, detail: failProbe ? 'down' : 'up' }));
    const goal = agency.goals.create({
      goal: 'Keep synthetic probe green',
      checkSpec: { kind: 'probe' },
      confirmFailures: 2,
    });
    await agency.goals.evaluate(goal.id);
    const secondEval = await agency.goals.evaluate(goal.id);
    assert.equal(secondEval.observation.ok, false);
    assert.ok(secondEval.consecutiveFailures >= 2);

    // 4. ParallelScenarios multi-branch deterministic simulation
    const scen = agency.parallelScenarios.createScenario({
      name: 'Load Spike Drill',
      branches: [
        { id: 'baseline', label: 'Baseline', rps: 10, errorRate: 0.01 },
        { id: 'burst', label: '5x Burst', rps: 50, errorRate: 0.08 },
      ],
    });
    const run = await agency.parallelScenarios.runScenario(scen.id);
    assert.ok(run.winner);
    const branchCount = Array.isArray(run.results) ? run.results.length : (run.results?.branches?.length ?? Object.keys(run.results || {}).length);
    assert.equal(branchCount, 2);

    // 5. ComposioClient loopback action catalog + mock execution
    assert.equal(COMPOSIO_POPULAR.length, 16);
    assert.ok(compUrl);
    const actions = composio.searchActions('');
    assert.ok(actions.length >= 1);
    const act = await composio.executeAction(actions[0].action, { query: 'inbox' });
    assert.equal(act.status, 'executed');

    // 6. agent_connections provisioning + bearer authentication
    const srv = await startTestServer(agency);
    try {
      const conn = agency.auth.createAgentConnection({
        name: 'CI Bot Token',
        bots: ['lumen'],
        spaces: ['default'],
      });
      assert.ok(conn.token);
      const authed = agency.auth.authenticateAgentConnection(conn.token, { botId: 'lumen', spaceId: 'default' });
      assert.equal(authed.ok, true);
      assert.ok(authed.bots.includes('lumen'));

      const connRes = await httpRequest(srv.baseUrl, '/api/agent-connections', {
        method: 'GET',
        token: srv.token,
      });
      assert.equal(connRes.status, 200);
    } finally {
      await srv.close();
    }
  } finally {
    await composio.closeMockServer();
    await ctx.cleanup();
  }
});
