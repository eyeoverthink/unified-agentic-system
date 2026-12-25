import test from 'node:test';
import assert from 'node:assert/strict';

import { createTestAgency, startTestServer, httpRequest } from './helpers.js';
import { deterministicDesktopSingleActionCompletion } from '../src/skydive/desktop-bridge.js';

async function callWithApproval(baseUrl, token, tool, args) {
  const first = await httpRequest(baseUrl, `/api/tools/${encodeURIComponent(tool)}/call`, {
    method: 'POST',
    token,
    body: { args, agentId: 'desktop-test', privacy: 'normal' },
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
    body: { args, agentId: 'desktop-test', privacy: 'normal', writ: decision.json.writ },
  });
  assert.equal(second.status, 200, second.text);
  return second.json;
}

test('Desktop bridge capability honesty, exact approval boundary, consent lifecycle, and safe startup/shutdown', async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);
  try {
    const caps = await httpRequest(srv.baseUrl, '/api/desktop/capabilities', { token: srv.token });
    assert.equal(caps.status, 200, caps.text);
    assert.equal(caps.json.platform, process.platform);
    assert.equal(caps.json.realDesktopPixels, process.platform === 'win32');
    assert.equal(caps.json.realDesktopInput, process.platform === 'win32');
    assert.match(caps.json.honesty, /not yet implemented for macOS or Linux|Windows desktop capture\/input is real/);

    const start = await callWithApproval(srv.baseUrl, srv.token, 'desktop_start', { consentMinutes: 5, actionBudget: 5, inputBounds: { x: 0, y: 0, width: 800, height: 600 } });
    if (process.platform !== 'win32') {
      assert.equal(start.ok, false);
      assert.match(start.output || start.error || '', /Windows/);
      return;
    }
    assert.equal(start.ok, true, start.output);
    const sessionId = start.data.id;
    assert.match(sessionId, /^desk_/);
    assert.equal(start.data.interactionBudget, 5);
    assert.ok(start.data.screen.width > 0);
    assert.ok(start.data.screen.height > 0);
    assert.ok(Number.isFinite(start.data.screen.x));
    assert.ok(Number.isFinite(start.data.screen.y));

    const listed = await httpRequest(srv.baseUrl, '/api/desktop/sessions', { token: srv.token });
    assert.equal(listed.status, 200, listed.text);
    assert.ok(listed.json.some((session) => session.id === sessionId && session.status === 'running'));

    const clipShot = await ctx.agency.desktopBridge.capture(sessionId, {
      actor: 'test',
      clip: {
        x: start.data.screen.x + 1,
        y: start.data.screen.y + 1,
        width: 1,
        height: 1,
      },
    });
    assert.equal(clipShot.width, 1);
    assert.equal(clipShot.height, 1);
    assert.ok(clipShot.bytes > 50);
    assert.match(clipShot.sha256, /^[a-f0-9]{64}$/);

    const realInspection = await ctx.agency.desktopBridge.inspect(sessionId, {
      actor: 'test',
      clip: { x: start.data.screen.x + 1, y: start.data.screen.y + 1, width: 500, height: 350 },
    });
    assert.equal(realInspection.sessionId, sessionId);
    assert.ok(Array.isArray(realInspection.elements));
    for (const [index, element] of realInspection.elements.entries()) {
      assert.equal(element.ref, `d${index + 1}`);
      assert.ok(Number.isFinite(element.center.x));
      assert.ok(Number.isFinite(element.center.y));
    }

    assert.deepEqual(start.data.inputBounds, { x: 0, y: 0, width: 800, height: 600 });
    const usedBeforeOutside = ctx.agency.desktopBridge.get(sessionId).interactionUsed;
    await assert.rejects(
      ctx.agency.desktopBridge.click(sessionId, { x: 1200, y: 900, actor: 'test' }),
      /outside this desktop session's approved input bounds/,
    );
    assert.equal(ctx.agency.desktopBridge.get(sessionId).interactionUsed, usedBeforeOutside, 'out-of-bounds input must not consume consent');
    await assert.rejects(
      ctx.agency.desktopBridge.move(sessionId, { x: Number.NaN, y: 10, actor: 'test' }),
      /requires finite x\/y/,
    );
    await assert.rejects(
      ctx.agency.desktopBridge.scroll(sessionId, { x: Number.NaN, y: 10, dy: 100, actor: 'test' }),
      /requires finite x\/y\/dy/,
    );
    assert.equal(ctx.agency.desktopBridge.get(sessionId).interactionUsed, usedBeforeOutside, 'invalid coordinates must not consume consent');
    await assert.rejects(
      ctx.agency.desktopBridge.type(sessionId, { text: 'raw focus', actor: 'agent' }),
      /requires a semantic editable ref/,
    );
    await assert.rejects(
      ctx.agency.desktopBridge.key(sessionId, { key: 'a', actor: 'agent' }),
      /navigation\/control keys/,
    );
    await assert.rejects(
      ctx.agency.desktopBridge.key(sessionId, { key: 'ctrl+v', actor: 'agent' }),
      /navigation\/control keys/,
    );
    assert.equal(ctx.agency.desktopBridge.get(sessionId).interactionUsed, usedBeforeOutside, 'refused autonomous raw-focus input must not consume consent');

    const renewed = await callWithApproval(srv.baseUrl, srv.token, 'desktop_renew_consent', { sessionId, minutes: 5, actionBudget: 5 });
    assert.equal(renewed.ok, true, renewed.output);
    assert.equal(renewed.data.interactionUsed, 0);

    assert.equal(
      deterministicDesktopSingleActionCompletion(
        'Click the large proof button in the small Vaughn IDE desktop input proof window, then finish.',
        { action: 'click', ref: 'd2' },
        { ok: true, detail: { name: 'proof button' } },
      )?.verifier,
      'deterministic-semantic-click-input',
    );
    assert.equal(
      deterministicDesktopSingleActionCompletion(
        'Click the proof button, then type Vaughn.',
        { action: 'click', ref: 'd2' },
        { ok: true, detail: { name: 'proof button' } },
      ),
      null,
    );

    const internal = ctx.agency.desktopBridge.sessions.get(sessionId);
    const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    internal.driver.request = async (type) => {
      if (type === 'capture') return { x: 0, y: 0, width: 1, height: 1, mimeType: 'image/png', dataBase64: tinyPng };
      if (type === 'inspect') {
        return {
          clip: { x: 0, y: 0, width: 1, height: 1 },
          rootName: 'semantic test window',
          elements: [
            { name: 'Proof button', controlType: 'ControlType.Button', automationId: 'proof', rect: { x: 10, y: 10, width: 40, height: 20 }, enabled: true, offscreen: false, value: '', hasValue: false, isReadOnly: true },
            { name: 'Password entry', controlType: 'ControlType.Edit', automationId: 'password', rect: { x: 10, y: 40, width: 80, height: 20 }, enabled: true, offscreen: false, value: 'secret-value', hasValue: true, isReadOnly: false },
          ],
        };
      }
      return { ok: true };
    };
    let plannerCalls = 0;
    const run = await ctx.agency.desktopBridge.runTask(sessionId, {
      task: 'prove the desktop semantic planner loop without moving the real mouse',
      maxSteps: 3,
      stepDelayMs: 1,
      planner: async (observation) => {
        const target = observation.elements.find((element) => element.ref === 'd1');
        const sensitive = observation.elements.find((element) => element.ref === 'd2');
        assert.equal(target?.name, 'Proof button');
        assert.equal(sensitive?.sensitive, true);
        assert.equal(sensitive?.value, '');
        plannerCalls += 1;
        return plannerCalls === 1
          ? { action: 'click', ref: 'd1' }
          : { action: 'done', summary: 'semantic loop proof complete' };
      },
    });
    assert.equal(run.status, 'completed');
    assert.equal(run.steps.length, 2);
    assert.equal(run.steps[0].planned.action, 'click');
    assert.equal(run.steps[0].planned.ref, 'd1');
    assert.equal(run.steps[1].planned.action, 'done');

    const stopped = await httpRequest(srv.baseUrl, `/api/desktop/sessions/${sessionId}/stop`, {
      method: 'POST', token: srv.token, body: {},
    });
    assert.equal(stopped.status, 200, stopped.text);
    assert.equal(stopped.json.status, 'stopped');
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});
