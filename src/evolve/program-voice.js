// Program-verified judge voice: N-version local programming in the sandbox.
// Imports runSandboxedJs solely from ../core/sandbox-js.js (M1).
import { answerKey } from './examiner.js';
import { runSandboxedJs } from '../core/sandbox-js.js';

export function programsAgree(a, b) {
  const x = Number(a), y = Number(b);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  if (Math.abs(x - y) <= Math.max(1e-9, Math.abs(x) * 1e-6)) return true;
  const dec = Math.min((String(a).split('.')[1] || '').length, (String(b).split('.')[1] || '').length);
  return dec >= 2 && dec <= 4 && Number(x.toFixed(dec)) === Number(y.toFixed(dec));
}

const SYSTEM = 'You compute the answer to a quantitative question. Write a small JavaScript program that computes the single correct numeric answer from first principles and prints ONLY that number with console.log. Reply with JSON only, for example: {"ambiguous": false, "program": "const total = 120 * 0.8; console.log(total);"}';

export function normalizeProgram(p) {
  return String(p ?? '').trim()
    .replace(/^<\/?(?:javascript|js|code)>\s*/i, '').replace(/\s*<\/(?:javascript|js|code)>$/i, '')
    .replace(/^```(?:javascript|js)?\s*/i, '').replace(/\s*```$/, '')
    .replace(/^(?:javascript|js)\s*\n/i, '').trim();
}

async function writeAndRun(task, role, { router, sandbox = runSandboxedJs, signal }) {
  let res;
  try {
    res = await router.chat({
      role,
      privacy: 'private',
      json: true,
      temperature: 0.1,
      maxTokens: 900,
      signal,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: `Question: ${String(task).slice(0, 3000)}` },
      ],
    });
  } catch { return { role, error: 'model unavailable' }; }
  let p = {};
  try { p = JSON.parse(String(res.text).match(/\{[\s\S]*\}/)?.[0] || '{}'); } catch { return { role, model: res.model, error: 'no JSON' }; }
  if (p.ambiguous === true) return { role, model: res.model, error: 'ambiguous' };
  const program = normalizeProgram(p.program);
  if (!program) return { role, model: res.model, error: 'no program' };
  const run = await sandbox(program, { timeoutMs: 5000 });
  if (run.exitCode !== 0 || run.timedOut) return { role, model: res.model, error: 'program failed' };
  const answer = answerKey('number', run.stdout);
  return answer == null
    ? { role, model: res.model, error: 'not exactly one number' }
    : { role, model: res.model, answer: Number(Number(answer).toPrecision(12)) };
}

export async function programVoice(task, { router, sandbox = runSandboxedJs, roles = ['code', 'reason', 'plan'], signal } = {}) {
  const votes = [];
  for (const role of roles.slice(0, 2)) votes.push(await writeAndRun(task, role, { router, sandbox, signal }));
  const ok = () => votes.filter((v) => v.answer != null);
  const pair = () => {
    const o = ok();
    for (let i = 0; i < o.length; i++) {
      for (let j = i + 1; j < o.length; j++) {
        if (programsAgree(o[i].answer, o[j].answer)) return o[i];
      }
    }
    return null;
  };
  let hit = pair();
  if (hit) return { answer: hit.answer, verdict: 'two programs agree', votes };
  if (roles[2]) {
    votes.push(await writeAndRun(task, roles[2], { router, sandbox, signal }));
    hit = pair();
  }
  if (hit) return { answer: hit.answer, verdict: `two of ${votes.length} programs agree`, votes };
  return { answer: null, verdict: ok().length ? 'programs disagree' : 'no program produced one number', votes };
}
