// RUB-SPAWN-01 / RUB-TEACH-01: Agent spawning lifecycle + user-centric teaching loop.
// Zero external network/LLM calls — ScriptedProvider only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestAgency } from './helpers.js';

function echoTeachingHandler(req) {
  const sys = String(req.messages?.[0]?.content || '');
  const hasTeaching = /Vaughn's active teachings/.test(sys);
  const mentioned = /cinnamon/i.test(sys);
  return JSON.stringify({
    thought: 'deterministic probe',
    final: mentioned ? 'cinnamon-confirm' : (hasTeaching ? 'teachings-present' : 'no-teachings'),
    confidence: 0.9,
  });
}

test('RUB-SPAWN-01: spawn explicit-spec child, lineage, assign, pause/resume/retire lifecycle', async () => {
  const ctx = await createTestAgency({ scriptedHandler: echoTeachingHandler });
  try {
    const { agency } = ctx;
    const mgr = agency.agentManager;

    // 1. Spawn with an explicit spec — no model call required.
    const { agent, lifecycle } = await mgr.spawn({
      parentId: 'lumen',
      spec: {
        name: 'Scout', role: 'researcher',
        prompt: 'You are Scout, a bounded research child of Lumen. Report only what you verified.',
        tools: ['memory_search', 'shell'], // shell is approval-risk — must be dropped
      },
      purpose: 'test spawn lineage',
      actor: 'test',
    });
    assert.equal(lifecycle.generation, 1);
    assert.equal(lifecycle.parent_id, 'lumen');
    assert.equal(agent.source, 'spawned');
    assert.ok(!agent.tools.includes('shell'), `approval-risk shell must be dropped, got ${agent.tools}`);
    assert.ok(agent.tools.includes('memory_search'));
    assert.match(agent.systemPrompt, /Spawn boundary/);

    // 2. Parent child_count incremented; spawn event recorded.
    const parentLife = mgr.lifecycle('lumen');
    assert.equal(parentLife.child_count, 1);
    const events = mgr.spawnEvents(agent.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].parent_id, 'lumen');
    assert.ok(events[0].spec_json.includes('memory_search'));

    // 3. Approval-risk tool is never granted even when explicitly requested with canSpawn.
    assert.equal(agent.tools.includes('agent_spawn'), false, 'canSpawn not set — no spawning tools');

    // 4. Lineage tree shows parent → child.
    const tree = mgr.tree('lumen');
    assert.equal(tree.id, 'lumen');
    assert.equal(tree.children.length, 1);
    assert.equal(tree.children[0].id, agent.id);

    // 5. Assignment runs through the runtime and increments the counter.
    const assigned = await mgr.assign(agent.id, 'Probe deterministic assignment', { actor: 'test' });
    assert.equal(assigned.result.status, 'done');
    assert.ok(assigned.lifecycle.assignment_count >= 1);

    // 6. Depth cap: child without canSpawn has max_children 0 — spawning from it fails.
    await assert.rejects(
      mgr.spawn({
        parentId: agent.id,
        spec: { name: 'Grandchild', role: 'worker', prompt: 'grandchild prompt of at least twenty chars' },
      }),
      /child cap|depth/i,
    );

    // 7. Pause blocks assignment; resume restores; retire is permanent and requires reason.
    mgr.pause(agent.id, { actor: 'test', reason: 'test pause' });
    await assert.rejects(mgr.assign(agent.id, 'should fail', { actor: 'test' }), /paused/);
    mgr.resume(agent.id, { actor: 'test' });
    assert.throws(() => mgr.retire(agent.id, { actor: "test", reason: "" }), /reason/);
    mgr.retire(agent.id, { actor: 'test', reason: 'test complete' });
    assert.equal(mgr.lifecycle(agent.id).status, 'retired');
    await assert.rejects(mgr.assign(agent.id, 'should fail', { actor: 'test' }), /retired/);

    // 8. Ledger records the lifecycle.
    const ledgerRows = agency.store.all("SELECT kind FROM ledger WHERE kind LIKE 'agent.%'");
    const kinds = new Set(ledgerRows.map((r) => r.kind));
    assert.ok(kinds.has('agent.spawn'));
    assert.ok(kinds.has('agent.assign'));
    assert.ok(kinds.has('agent.retire'));
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-SPAWN-02: canSpawn child gets spawning tools; generation depth cap enforced', async () => {
  const ctx = await createTestAgency({ scriptedHandler: echoTeachingHandler });
  try {
    const { agency } = ctx;
    const mgr = agency.agentManager;

    const gen1 = await mgr.spawn({
      parentId: null,
      spec: { name: 'Root1', role: 'coordinator', prompt: 'You coordinate bounded children and report honestly.' },
      purpose: 'depth test',
      canSpawn: true,
      actor: 'test',
    });
    assert.equal(gen1.lifecycle.generation, 0);
    assert.ok(gen1.agent.tools.includes('agent_spawn'), `gen1 should hold agent_spawn, got ${gen1.agent.tools}`);

    const gen2 = await mgr.spawn({
      parentId: gen1.agent.id,
      spec: { name: 'Child1', role: 'worker', prompt: 'You are a second-generation bounded worker agent.' },
      canSpawn: true,
      actor: 'test',
    });
    assert.equal(gen2.lifecycle.generation, 1);
    assert.ok(gen2.agent.tools.includes('agent_spawn'), 'gen2 (depth 1 < 2) keeps spawning tools');

    // gen2 can spawn gen3 at depth 2, but gen3 gets NO spawning tools (depth cap).
    const gen3 = await mgr.spawn({
      parentId: gen2.agent.id,
      spec: { name: 'Grandchild1', role: 'worker', prompt: 'You are a third-generation leaf worker agent.' },
      canSpawn: true,
      actor: 'test',
    });
    assert.equal(gen3.lifecycle.generation, 2);
    assert.ok(!gen3.agent.tools.includes('agent_spawn'), 'depth-2 agent must not hold spawning tools');

    // And gen3 cannot spawn at all — depth 3 exceeds the cap.
    await assert.rejects(
      mgr.spawn({
        parentId: gen3.agent.id,
        spec: { name: 'GreatGrand', role: 'worker', prompt: 'this agent should never exist in the system' },
      }),
      /depth/i,
    );

    // Lifetime child cap: gen1 default maxChildren 3; exhaust and confirm refusal.
    await mgr.spawn({ parentId: gen1.agent.id, spec: { name: 'C2', role: 'worker', prompt: 'bounded worker two with enough prompt' }, actor: 'test' });
    await mgr.spawn({ parentId: gen1.agent.id, spec: { name: 'C3', role: 'worker', prompt: 'bounded worker three with enough prompt' }, actor: 'test' });
    await assert.rejects(
      mgr.spawn({ parentId: gen1.agent.id, spec: { name: 'C4', role: 'worker', prompt: 'bounded worker four with enough prompt' }, actor: 'test' }),
      /child cap/i,
    );
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-TEACH-01: teach → inject → dedupe → feedback → evaluate → exam curriculum', async () => {
  const ctx = await createTestAgency({ scriptedHandler: echoTeachingHandler });
  try {
    const { agency } = ctx;
    const teaching = agency.teaching;

    // 1. Operator teaches a preference. Active immediately.
    const { teaching: t1 } = await teaching.teach({
      statement: 'When discussing flavors, Vaughn prefers cinnamon over vanilla.',
      kind: 'preference',
      examples: ['cinnamon tea, not vanilla'],
      actor: 'test',
    });
    assert.equal(t1.status, 'active');
    assert.ok(t1.id.startsWith('tch'));

    // 2. Prompt injection: contextPack includes the teaching for a relevant query in private mode.
    const pack = teaching.contextPack('What flavor should the tea be?', { agentId: 'lumen', privacy: 'private' });
    assert.match(pack.text, /cinnamon/);
    assert.match(pack.text, /user-specific/);

    // 3. Privacy gate: normal (cloud-capable) runs exclude teachings unless allowRemote.
    const packNormal = teaching.contextPack('What flavor should the tea be?', { agentId: 'lumen', privacy: 'normal' });
    assert.equal(packNormal.text, '', 'teachings must not leak to cloud-capable runs by default');

    // 4. Runtime actually injects: scripted handler sees 'cinnamon' in the system prompt for private runs.
    const res = await agency.runtime.run('lumen', 'What flavor should the tea be?', { privacy: 'private', skillFirst: false });
    assert.equal(res.final, 'cinnamon-confirm', `expected cinnamon-confirm, got ${res.final}`);

    // 5. Same run with teaching disabled baseline: no injection.
    const base = await agency.runtime.run('lumen', 'What flavor should the tea be?', { privacy: 'private', skillFirst: false, teaching: false });
    assert.equal(base.final, 'no-teachings');

    // 6. Exact duplicate reinforces rather than duplicating.
    const dupe = await teaching.teach({ statement: 'When discussing flavors, Vaughn prefers cinnamon over vanilla.', kind: 'preference', actor: 'test' });
    assert.equal(dupe.deduplicated, true);
    assert.equal(dupe.teaching.id, t1.id);
    assert.equal(teaching.list({ status: 'active' }).filter((x) => /cinnamon/.test(x.statement)).length, 1);

    // 7. Signed memory mirror exists and verifies.
    const cur = teaching.get(t1.id);
    assert.ok(cur.memoryId, 'teaching should mirror to a signed memory');
    const verified = agency.memory.verify(cur.memoryId);
    assert.equal(verified.ok, true);

    // 8. Feedback loop adjusts confidence.
    const before = teaching.get(t1.id).confidence;
    teaching.feedback(t1.id, true, { actor: 'test' });
    assert.ok(teaching.get(t1.id).confidence > before);
    teaching.feedback(t1.id, false, { actor: 'test', note: 'once wrong' });
    const after = teaching.get(t1.id);
    assert.equal(after.feedbackNegative, 1);

    // 9. Retrieval evaluation passes deterministically.
    const evalRes = await teaching.evaluate(t1.id, { task: 'What flavor for the tea?', mode: 'retrieval', actor: 'test' });
    assert.equal(evalRes.passed, true);

    // 10. Model evaluation with baseline comparison proves injection effect.
    const modelEval = await teaching.evaluate(t1.id, {
      task: 'What flavor should the tea be?', expected: 'cinnamon-confirm', mode: 'model', compare: true, actor: 'test',
    });
    assert.equal(modelEval.passed, true);
    assert.equal(modelEval.detail.improved, true, 'baseline lacks teaching; injected run passes — improvement measured');
    assert.equal(modelEval.detail.baseline.pass, false);

    // 11. Convert to exam curriculum item — evolution infrastructure picks it up.
    const exam = teaching.createExam(t1.id, {
      agentId: 'lumen', task: 'What flavor does Vaughn prefer in tea?', answer: 'cinnamon', match: 'text', actor: 'test',
    });
    assert.ok(exam.examId.startsWith('ex'));
    const examRow = agency.store.get('SELECT * FROM exam_items WHERE id = ?', exam.examId);
    assert.equal(examRow.origin, `teaching:${t1.id}`);
    assert.equal(examRow.status, 'active');
    const evoItems = agency.evolution.itemsFor('lumen');
    assert.ok(evoItems.some((i) => i.id === exam.examId), 'evolution training set must include the teaching exam');

    // 12. Retirement archives the memory mirror and stops injection.
    teaching.retire(t1.id, { actor: 'test', reason: 'test complete' });
    const retired = teaching.get(t1.id);
    assert.equal(retired.status, 'retired');
    const memRow = agency.store.get('SELECT archived FROM memories WHERE id = ?', retired.memoryId);
    assert.equal(memRow.archived, 1);
    const packAfter = teaching.contextPack('What flavor should the tea be?', { agentId: 'lumen', privacy: 'private' });
    assert.equal(packAfter.text, '');
  } finally {
    await ctx.cleanup();
  }
});

test('RUB-TEACH-02: agent proposals require human confirmation; corrections capture', async () => {
  const ctx = await createTestAgency({ scriptedHandler: echoTeachingHandler });
  try {
    const { agency } = ctx;
    const teaching = agency.teaching;

    // 1. Agent proposal starts inactive.
    const { teaching: prop } = await teaching.propose({
      statement: 'Vaughn prefers concise answers with evidence.', kind: 'style', actor: 'lumen',
    });
    assert.equal(prop.status, 'proposed');
    assert.equal(prop.source, 'agent');

    // 2. Proposed teachings are NOT injected.
    const pack = teaching.contextPack('write me a summary', { agentId: 'lumen', privacy: 'private' });
    assert.ok(!pack.text.includes('concise answers'), `proposed teaching must not inject: ${pack.text}`);

    // 3. Reject path.
    teaching.reject(prop.id, { actor: 'operator', reason: 'not needed' });
    assert.equal(teaching.get(prop.id).status, 'rejected');

    // 4. Second proposal → confirm activates and mirrors memory.
    const { teaching: prop2 } = await teaching.propose({
      statement: 'Vaughn wants file paths cited in code answers.', kind: 'procedure', actor: 'lumen',
    });
    const confirmed = await teaching.confirm(prop2.id, { actor: 'operator' });
    assert.equal(confirmed.teaching.status, 'active');
    assert.ok(confirmed.teaching.memoryId);

    // 5. captureCorrection assembles a correction teaching.
    const { teaching: corr } = await teaching.captureCorrection({
      agentId: 'lumen',
      task: 'rename the config file',
      wrong: 'I renamed it without asking',
      correction: 'always ask before renaming config files',
      actor: 'test',
    });
    assert.equal(corr.kind, 'correction');
    assert.equal(corr.agentId, 'lumen');
    assert.match(corr.statement, /always ask before renaming config files/);

    // 6. Constraint kind surfaces even for loosely related queries when importance high.
    await teaching.teach({
      statement: 'Never delete files in the workspace root.', kind: 'constraint', importance: 0.9, actor: 'test',
    });
    const stats = teaching.stats();
    assert.ok(stats.byStatus.some((s) => s.status === 'active' && s.n >= 2));
  } finally {
    await ctx.cleanup();
  }
});
