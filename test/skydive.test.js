import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestAgency, startTestServer, httpRequest } from './helpers.js';
import { locateBrowser } from '../src/skydive/cdp.js';
import { deterministicOperatorAssist, inferCompletionSignal, parseOperatorAction } from '../src/skydive/visual-operator.js';

const browserPath = locateBrowser();

async function callWithApproval(baseUrl, token, tool, args) {
  const first = await httpRequest(baseUrl, `/api/tools/${encodeURIComponent(tool)}/call`, {
    method: 'POST',
    token,
    body: { args, agentId: 'skydive-test', privacy: 'normal' },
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
    body: { args, agentId: 'skydive-test', privacy: 'normal', writ: decision.json.writ },
  });
  assert.equal(second.status, 200, second.text);
  return second.json;
}

function pageHtml() {
  return `<html><title>Sky Test</title><body style="font-family:sans-serif;background:#f8fafc">
    <h1>Skydive proof</h1>
    <label>Callsign <input id="callsign" placeholder="Your callsign"></label>
    <button id="go">Publish locally</button>
    <label>Secret <input id="secret" type="password" placeholder="Password"></label>
    <div id="out">waiting</div>
    <script>
      document.getElementById('go').addEventListener('click', () => {
        document.getElementById('out').textContent = 'published:' + document.getElementById('callsign').value;
      });
    </script>
  </body></html>`;
}

test('Skydive action parser and honest capabilities', () => {
  assert.deepEqual(parseOperatorAction('{"action":"done","summary":"ok"}'), { action: 'done', summary: 'ok' });
  assert.deepEqual(parseOperatorAction('```json\n{"action":"key","key":"Enter"}\n```'), { action: 'key', key: 'Enter' });
  assert.throws(() => parseOperatorAction('no json'), /JSON action/);
  assert.equal(inferCompletionSignal('Type Vaughn and finish only when the page says published:Vaughn.'), 'published:Vaughn');
  const assist = deterministicOperatorAssist('Type Vaughn in the callsign input, click Publish locally, and finish only when the page says published:Vaughn.', {
    text: 'Skydive proof waiting',
    elements: [
      { ref: 'v1', tag: 'input', name: 'Callsign', placeholder: 'Your callsign', value: '', sensitive: false },
      { ref: 'v2', tag: 'button', name: 'Publish locally', text: 'Publish locally', sensitive: false },
    ],
  });
  assert.equal(assist.action, 'type');
  assert.equal(assist.ref, 'v1');
});

test('Skydive real browser pixels, input, autonomous loop, sensitive guard, and export', { skip: !browserPath }, async () => {
  const ctx = await createTestAgency();
  const srv = await startTestServer(ctx.agency);
  try {
    const caps = await httpRequest(srv.baseUrl, '/api/skydive/capabilities', { token: srv.token });
    assert.equal(caps.status, 200, caps.text);
    assert.equal(caps.json.realPixels, true);
    assert.equal(caps.json.visibleBrowserControl, true);
    assert.equal(caps.json.visibleDesktopControl, process.platform === 'win32');

    const start = await callWithApproval(srv.baseUrl, srv.token, 'skydive_start', {
      url: `data:text/html,${encodeURIComponent(pageHtml())}`,
      headless: true,
      isolated: true,
      width: 1000,
      height: 700,
      allowInteraction: true,
    });
    assert.equal(start.ok, true, start.output);
    const sessionId = start.data.id;
    assert.match(sessionId, /^sky_/);
    assert.equal(start.data.interactionConsent, true);
    assert.equal(start.data.interactionBudget, 250);
    assert.ok(Date.parse(start.data.consentExpiresAt) > Date.now());

    const extract = await httpRequest(srv.baseUrl, `/api/skydive/sessions/${sessionId}/extract`, {
      method: 'POST', token: srv.token, body: {},
    });
    assert.equal(extract.status, 200, extract.text);
    assert.equal(extract.json.title, 'Sky Test');
    const input = extract.json.elements.find((el) => el.tag === 'input' && !el.sensitive);
    const button = extract.json.elements.find((el) => el.tag === 'button');
    const secret = extract.json.elements.find((el) => el.sensitive);
    assert.ok(input, 'expected visible callsign input');
    assert.ok(button, 'expected visible button');
    assert.ok(secret, 'expected sensitive password input to be detected');

    const shot = await httpRequest(srv.baseUrl, `/api/skydive/sessions/${sessionId}/screenshot`, {
      method: 'POST', token: srv.token, body: {},
    });
    assert.equal(shot.status, 200, shot.text);
    assert.equal(shot.json.mimeType, 'image/png');
    assert.ok(shot.json.bytes > 1000, `expected real pixels, got ${shot.json.bytes} bytes`);

    const typed = await httpRequest(srv.baseUrl, `/api/skydive/sessions/${sessionId}/type`, {
      method: 'POST', token: srv.token, body: { ref: input.ref, text: 'Vaughn' },
    });
    assert.equal(typed.status, 200, typed.text);
    assert.equal(typed.json.ok, true);
    assert.equal(typed.json.typedLength, 6);

    const clicked = await httpRequest(srv.baseUrl, `/api/skydive/sessions/${sessionId}/click`, {
      method: 'POST', token: srv.token, body: { ref: button.ref },
    });
    assert.equal(clicked.status, 200, clicked.text);
    assert.equal(clicked.json.ok, true);
    assert.match(clicked.json.semantic.text, /published:Vaughn/);

    const usedBeforeInvalid = ctx.agency.skydive.get(sessionId).interactionUsed;
    await assert.rejects(
      ctx.agency.skydive.type(sessionId, { ref: button.ref, text: 'wrong target', actor: 'test' }),
      /not an editable text target/,
    );
    assert.equal(ctx.agency.skydive.get(sessionId).interactionUsed, usedBeforeInvalid, 'invalid type target must not consume consent');
    await assert.rejects(
      ctx.agency.skydive.type(sessionId, { text: 'raw focus', actor: 'agent' }),
      /requires a semantic editable ref/,
    );
    await assert.rejects(
      ctx.agency.skydive.key(sessionId, { key: 'a', actor: 'agent' }),
      /navigation\/control keys/,
    );
    assert.equal(ctx.agency.skydive.get(sessionId).interactionUsed, usedBeforeInvalid, 'refused autonomous raw-focus input must not consume consent');

    const sensitive = await httpRequest(srv.baseUrl, `/api/skydive/sessions/${sessionId}/type`, {
      method: 'POST', token: srv.token, body: { ref: secret.ref, text: 'not-a-secret' },
    });
    assert.equal(sensitive.status, 200, sensitive.text);
    assert.equal(sensitive.json.ok, false);
    assert.equal(sensitive.json.needsHuman, true);
    assert.equal(sensitive.json.humanStep.kind, 'sensitive_field');

    let plannerCalls = 0;
    const run = await ctx.agency.skydive.runTask(sessionId, {
      task: 'type Vaughn in the callsign and publish it',
      maxSteps: 4,
      stepDelayMs: 1,
      planner: async (observation) => {
        plannerCalls += 1;
        if (plannerCalls === 1) {
          const target = observation.elements.find((el) => el.placeholder === 'Your callsign' || el.name === 'Your callsign');
          return { action: 'type', ref: target.ref, text: 'Vaughn' };
        }
        if (plannerCalls === 2) {
          const target = observation.elements.find((el) => el.name === 'Publish locally');
          return { action: 'click', ref: target.ref };
        }
        return { action: 'done', summary: 'published the callsign' };
      },
    });
    assert.equal(run.status, 'completed');
    assert.equal(run.steps.length, 3);
    assert.ok(plannerCalls >= 3);
    assert.match(run.summary, /published/);

    await ctx.agency.skydive.navigate(sessionId, `data:text/html,${encodeURIComponent(pageHtml())}`, { actor: 'test' });
    const repaired = await ctx.agency.skydive.runTask(sessionId, {
      task: 'type Vaughn in the callsign input, click Publish locally, and finish only when the page says published:Vaughn.',
      maxSteps: 7,
      stepDelayMs: 1,
      planner: async () => ({ action: 'type', ref: input.ref, text: 'Vaughn' }),
    });
    assert.equal(repaired.status, 'completed', repaired.summary);
    assert.ok(repaired.steps.some((step) => step.planned?.assist === 'deterministic-form-submit'), 'expected deterministic stagnation repair to click the button');
    assert.ok(repaired.steps.some((step) => step.result?.verifier === 'deterministic-page-text'), 'expected deterministic completion verification');

    const exported = await httpRequest(srv.baseUrl, `/api/skydive/sessions/${sessionId}/export`, { token: srv.token });
    assert.equal(exported.status, 200, exported.text);
    assert.ok(exported.json.bytes > 1000);
    assert.ok(exported.json.manifest.actions.length >= 8);
    assert.equal(exported.json.manifest.session.interactionConsent, true);
    const zip = Buffer.from(exported.json.zipBase64, 'base64');
    assert.equal(zip.subarray(0, 2).toString(), 'PK');

    const renewedDirect = await httpRequest(srv.baseUrl, `/api/skydive/sessions/${sessionId}/renew-consent`, {
      method: 'POST', token: srv.token, body: { minutes: 45, actionBudget: 250 },
    });
    assert.equal(renewedDirect.status, 200, renewedDirect.text);
    assert.equal(renewedDirect.json.interactionUsed, 0);

    const stopped = await httpRequest(srv.baseUrl, `/api/skydive/sessions/${sessionId}/stop`, {
      method: 'POST', token: srv.token, body: {},
    });
    assert.equal(stopped.status, 200, stopped.text);
    assert.equal(stopped.json.status, 'stopped');
  } finally {
    await srv.close();
    await ctx.cleanup();
  }
});
