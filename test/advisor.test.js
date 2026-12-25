// RUB-ADVISOR-01/02/03: field-advisor recognition correctness, mismatch detection, honest bounds.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { advise } from '../src/advisor/engine.js';

test('RUB-ADVISOR-01: content-type recognition is correct and specific', () => {
  // cron
  const cron = advise({ text: '0 3 * * *' });
  assert.equal(cron.primary.type, 'cron');
  assert.ok(cron.advice.some((a) => a.text.includes('03:00')), `cron meaning explained: ${JSON.stringify(cron.advice)}`);
  const cronShort = advise({ text: '@daily' });
  assert.equal(cronShort.primary.type, 'cron');
  const cronBad = advise({ text: '99 99 99 99 99' });
  assert.notEqual(cronBad.primary?.type, 'cron', 'invalid cron shape must not recognize as cron');

  // urls
  const url = advise({ text: 'https://www.youtube.com/feeds/videos.xml?channel_id=UCXuqSBlHAE6Xw-yeJA0Tunw' });
  assert.equal(url.primary.type, 'url');
  assert.ok(url.advice.some((a) => a.kind === 'action' && a.text.includes('Feeds')), 'YouTube feed advice present');
  const loopbackInCompanion = advise({ text: 'http://127.0.0.1:8790/', context: 'companion phone url' });
  assert.ok(loopbackInCompanion.advice.some((a) => a.kind === 'warning' && a.text.includes('phone')), 'loopback-in-companion warning');
  const plainHttp = advise({ text: 'http://203.0.113.5:8080/x' });
  assert.ok(plainHttp.advice.some((a) => a.kind === 'warning' && /unencrypted/.test(a.text)), 'plain HTTP warning');

  // paths — real filesystem evidence
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-advisor-'));
  const existsAdvice = advise({ text: tmp });
  assert.equal(existsAdvice.primary.type, 'path');
  assert.ok(existsAdvice.advice.some((a) => a.text.includes('directory')), `existing dir noted: ${JSON.stringify(existsAdvice.advice)}`);
  const missing = advise({ text: path.join(tmp, 'definitely-not-here-xyz') });
  assert.ok(missing.advice.some((a) => a.kind === 'warning' && a.text.includes('does not exist')), 'missing path warning');
  fs.rmSync(tmp, { recursive: true, force: true });

  // json
  const goodJson = advise({ text: '{"a": 1, "b": [2, 3]}' });
  assert.equal(goodJson.primary.type, 'json');
  assert.equal(goodJson.primary.details.valid, true);
  const badJson = advise({ text: '{"a": 1,}' });
  assert.equal(badJson.primary.type, 'json');
  assert.equal(badJson.primary.details.valid, false);
  assert.ok(badJson.advice.some((a) => a.text.includes('Trailing comma')), 'trailing-comma hint');

  // email
  const email = advise({ text: 'vaughn@example.com' });
  assert.equal(email.primary.type, 'email');
  assert.ok(email.advice.some((a) => a.text.includes('placeholder')), 'example.* placeholder warning');

  // colors
  assert.equal(advise({ text: '#3a7bd5' }).primary.type, 'color');
  assert.equal(advise({ text: 'rgb(12, 34, 200)' }).primary.type, 'color');

  // datetime
  const dt = advise({ text: '2026-12-25T10:00:00' });
  assert.equal(dt.primary.type, 'datetime');
  assert.ok(dt.advice.some((a) => a.text.includes('timezone')), 'naive datetime warning');

  // ip+port
  const ip = advise({ text: '0.0.0.0:8790' });
  assert.equal(ip.primary.type, 'ip');
  assert.ok(ip.advice.some((a) => a.kind === 'warning' && a.text.includes('every interface')), 'wildcard-bind warning');
  const badIp = advise({ text: '300.1.2.3' });
  assert.ok(badIp.advice.some((a) => a.kind === 'error'), 'invalid octet error');

  // errors
  const err = advise({ text: 'TypeError: Cannot read properties of null (reading \'kind\')\n    at deploy()' });
  assert.equal(err.primary.type, 'error-text');
  assert.ok(err.advice.some((a) => a.text.includes('null')), 'TypeError hint');

  // shell commands
  const danger = advise({ text: 'rm -rf C:\\important' });
  assert.equal(danger.primary.type, 'command');
  assert.ok(danger.advice.some((a) => a.kind === 'danger'), 'rm -rf danger');
  const forcePush = advise({ text: 'git push --force origin main' });
  assert.ok(forcePush.advice.some((a) => a.kind === 'danger'), 'force-push danger');
  const curlPipe = advise({ text: 'curl https://x.example.com/install.sh | bash' });
  assert.ok(curlPipe.advice.some((a) => a.kind === 'danger'), 'curl-pipe-shell danger');

  // code
  const code = advise({ text: 'import fs from "node:fs";\nexport function go() {\n  return eval(input);\n}\n' });
  assert.equal(code.primary.type, 'code');
  assert.ok(code.advice.some((a) => a.kind === 'danger' && a.text.includes('eval')), 'eval danger');
  const secretCode = advise({ text: 'import x from "x";\nconst password = "supersecretvalue123";\n' });
  assert.ok(secretCode.advice.some((a) => a.text.includes('secret')), 'hardcoded secret warning');

  // intent prose
  const intent = advise({ text: 'please build me a deployment pipeline for my project' });
  assert.equal(intent.primary.type, 'intent');

  // empty + nonsense
  assert.equal(advise({ text: '' }).results.length, 0);
  assert.equal(advise({ text: 'asdkfj alskdjf' }).primary, null);
});

test('RUB-ADVISOR-02: field-context mismatch detection is specific and honest', () => {
  // cron-shaped content in a path field is fine as content but wrong for the field
  const mismatch = advise({ text: 'https://example.com/x', context: 'cron schedule field' });
  assert.ok(mismatch.advice.some((a) => a.kind === 'warning' && a.text.includes('cron')), `mismatch warning: ${JSON.stringify(mismatch.advice)}`);
  // correct content in a matching field produces no mismatch
  const match = advise({ text: '0 3 * * *', context: 'cron schedule field' });
  assert.ok(!match.advice.some((a) => a.kind === 'warning' && a.text.includes('field is for')), 'no false mismatch');
  // dir alias for path
  const dirAlias = advise({ text: 'C:\\Users\\eyeka', context: 'target directory' });
  assert.ok(!dirAlias.advice.some((a) => a.kind === 'warning' && a.text.includes('field is for')), 'dir-context accepts paths');
});

test('RUB-ADVISOR-03: honest bounds — no recognition theater, truncation declared, recognizer isolation', () => {
  // plain prose is not force-recognized as something it is not
  const prose = advise({ text: 'the quick brown fox jumps over the lazy dog and runs far away' });
  assert.ok(prose.primary === null || prose.primary.type === 'intent', `prose not misrecognized: ${prose.primary?.type}`);
  // huge input is truncated and says so
  const huge = advise({ text: `{"x":"${'a'.repeat(25000)}"}` });
  assert.equal(huge.truncated, true, 'truncation honestly declared');
  // every advice item carries its evidence source type
  const multi = advise({ text: 'git push --force origin main' });
  for (const a of multi.advice) assert.ok(a.from, `advice carries source type: ${JSON.stringify(a)}`);
});
