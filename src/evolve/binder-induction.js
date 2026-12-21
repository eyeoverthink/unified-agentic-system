// Binder induction (@eyeoverthink/skill-crystallizer parity):
// Learn how to bind a skill's parameters from example tasks with zero model calls.
// Tags each number as currency ($40), percent (25%, 25 percent) or plain (120 miles).
// Finds one rule (kind x position x scale, plus units for plain numbers) per parameter,
// learns block words from negative examples, and checks wording novelty.

const KINDS = ['currency', 'percent', 'plain'];
const round = (x) => Math.round(x * 1e9) / 1e9;

/**
 * Numbers in a task, each tagged by kind: "$40" currency, "25%" percent, anything else plain.
 * Each carries its context: up to 3 content words right after it within its clause.
 */
export function numberTokens(task) {
  const s = String(task), out = [];
  const STOPC = ['and', 'then', 'the', 'that', 'this', 'for', 'with', 'from', 'are', 'was', 'its', 'your'];
  const re = /(\$\s?)?(?<![\w.])(-?\d+(?:\.\d+)?)(\s*%|\s?percent\b)?(?:\s?([a-z]+(?:\/[a-z]+)?))?/gi;
  let m;
  while ((m = re.exec(s))) {
    const end = m.index + (m[1] || '').length + m[2].length + (m[3] || '').length;
    const rest = s.slice(end).split(/[,;:?!]|\.(?!\d)|\d/)[0].toLowerCase();
    const ctx = (rest.match(/[a-z]{3,}/g) || []).filter((w) => !STOPC.includes(w)).slice(0, 3);
    out.push({
      v: Number(m[2]),
      kind: m[1] ? 'currency' : m[3] ? 'percent' : 'plain',
      unit: !m[1] && !m[3] && m[4] ? m[4].toLowerCase() : null,
      ctx,
    });
  }
  return out;
}

export const shapeOf = (toks) => KINDS.map((k) => toks.filter((t) => t.kind === k).length).join(',');

/** Content words of the question sentence (the last sentence with a "?", else the last sentence). */
export function questionWords(task) {
  const STOPW = ['the', 'and', 'for', 'with', 'that', 'this', 'what', 'how', 'much', 'many', 'does', 'did', 'was', 'are', 'its', 'their', 'your', 'you', 'now', 'then', 'after', 'from', 'into', 'over', 'whole', 'all'];
  const parts = String(task).split(/(?<=[.!?])\s+/);
  const q = [...parts].reverse().find((x) => x.includes('?')) || parts[parts.length - 1] || '';
  return (q.toLowerCase().match(/[a-z]{3,}/g) || []).filter((w) => !STOPW.includes(w));
}

const declaresDecimal = (p) => /\b(decimal|fraction)\b/i.test(`${p?.description || ''} ${p?.items?.description || ''}`);
const eq = (a, b) => (Array.isArray(a)
  ? Array.isArray(b) && a.length === b.length && a.every((x, i) => eq(x, b[i]))
  : typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= Math.max(1e-9, Math.abs(a) * 1e-9));

function pick(toks, s) {
  const list = toks.filter((t) => s.kind === 'any' || t.kind === s.kind);
  if (s.all) return list.map((t) => round(t.v * s.scale));
  const t = s.k >= 0 ? list[s.k] : list[list.length + s.k];
  if (t === undefined || (s.units && !s.units.includes(t.unit))) return undefined;
  return round(t.v * s.scale);
}

/** Induce a binding spec from positive and negative examples. Returns { spec } or { error }. */
export function induce(pos, neg = [], skill) {
  if (!skill) throw new Error('skill is required');
  if (!pos || !pos.length) return { error: 'no positive examples' };
  const props = skill.params?.properties || {};
  const keys = Object.keys(pos[0].input || {}).filter((k) => pos.every((e) => e.input && k in e.input));
  if (!keys.length) return { error: 'examples share no input keys' };
  const toks = pos.map((e) => numberTokens(e.task));
  const shapes = [...new Set(toks.map(shapeOf))];
  if (shapes.length > 2) return { error: `examples have ${shapes.length} different number shapes` };
  const maxN = Math.max(...toks.map((t) => t.length));
  const params = {};
  for (const key of keys) {
    const p = props[key] || {};
    const scales = declaresDecimal(p) ? [0.01, 1] : [1];
    const cands = [];
    for (const kind of [...KINDS, 'any']) {
      for (const scale of scales) {
        if (p.type === 'array' || Array.isArray(pos[0].input[key])) cands.push({ kind, all: true, scale });
        else for (let k = 0; k < maxN; k++) cands.push({ kind, k, scale }, { kind, k: -(k + 1), scale });
      }
    }
    const hit = cands.find((s) => pos.every((e, i) => eq(pick(toks[i], s), e.input[key])));
    if (!hit) return { error: `no single rule finds ${key} in every example` };
    if (hit.kind === 'plain' || hit.kind === 'any') {
      const units = toks.map((t) => {
        const l = t.filter((x) => hit.kind === 'any' || x.kind === hit.kind);
        return (hit.k >= 0 ? l[hit.k] : l[l.length + hit.k])?.unit;
      });
      if (units.every(Boolean)) hit.units = [...new Set(units)].sort();
    }
    params[key] = hit;
  }
  return { spec: { shapes, params, ...learnBlocks(pos, neg || []) } };
}

/** Question block words and body block words after numbers of a role-marked kind. */
export function learnBlocks(pos, neg = []) {
  const posQ = new Set(pos.flatMap((e) => String(e.task).toLowerCase().match(/[a-z]{3,}/g) || []));
  const blockWords = [...new Set(neg.flatMap((e) => questionWords(e.task)))].filter((w) => !posQ.has(w)).sort();
  const ctxOf = (task, kind) => numberTokens(task).filter((t) => t.kind === kind).flatMap((t) => t.ctx);
  const need = Math.max(2, Math.min(pos.length, 3), Math.ceil(pos.length / 2));
  const kinds = KINDS.filter((k) => {
    const n = new Map();
    for (const e of pos) for (const w of new Set(ctxOf(e.task, k))) n.set(w, (n.get(w) || 0) + 1);
    return [...n.values()].some((c) => c >= need);
  });
  const words = [...new Set(neg.flatMap((e) => kinds.flatMap((k) => ctxOf(e.task, k))))].filter((w) => !posQ.has(w)).sort();
  return { blockWords, contextBlock: { kinds, words } };
}

/** A confirmed failure contests positives that share rare role words (<25% of positives). */
export function contested(pos, task) {
  const { kinds } = learnBlocks(pos, []).contextBlock;
  const ctx = (t) => new Set(numberTokens(t).filter((x) => kinds.includes(x.kind)).flatMap((x) => x.ctx));
  const sets = pos.map((e) => ctx(e.task));
  const words = [...ctx(task)].filter((w) => sets.filter((s) => s.has(w)).length < pos.length * 0.25).sort();
  const hit = pos.filter((_, i) => words.some((w) => sets[i].has(w)));
  return hit.length > pos.length / 3 ? { words, examples: [], tooMany: hit.length } : { words, examples: hit };
}

/** Role words after role-marked numbers plus question words. */
export function wordingOf(task, kinds) {
  const SIGN = { percent: '%', currency: '$', plain: 'number' };
  const seen = {};
  const fullest = String(task).split(/\n+/).reduce((a, b) => (numberTokens(b).length > numberTokens(a).length ? b : a), '');
  const roles = numberTokens(fullest).filter((t) => kinds.includes(t.kind)).flatMap((t) => {
    seen[t.kind] = (seen[t.kind] || 0) + 1;
    return t.ctx.map((w) => `${w} after ${SIGN[t.kind]} #${seen[t.kind]}`);
  });
  return [...new Set([...roles, ...questionWords(task)])];
}

/** Wording never seen in any positive example. Route only when this returns []. */
export function novelWording(pos, task) {
  const { kinds } = learnBlocks(pos, []).contextBlock;
  const known = new Set(pos.flatMap((e) => wordingOf(e.task, kinds)));
  return wordingOf(task, kinds).filter((w) => !known.has(w));
}

/** Apply an induced spec to a task. Returns bound input object or null. */
export function applySpec(spec, task) {
  if (!spec || !spec.shapes || !spec.params) throw new Error('spec is required');
  const toks = numberTokens(task);
  if (!spec.shapes.includes(shapeOf(toks))) return null;
  const q = questionWords(task);
  if ((spec.blockWords || []).some((w) => q.includes(w))) return null;
  const cb = spec.contextBlock;
  if (cb && toks.some((t) => cb.kinds.includes(t.kind) && t.ctx.some((w) => cb.words.includes(w)))) return null;
  const out = {};
  for (const [k, s] of Object.entries(spec.params)) {
    const v = pick(toks, s);
    if (v === undefined) return null;
    out[k] = v;
  }
  return out;
}

/** Leave-one-out cross validation over positive examples. */
export function leaveOneOut(pos, neg, skill) {
  return pos.map((e, i) => {
    const rest = pos.filter((_, j) => j !== i);
    const r = induce(rest, neg, skill);
    const got = r.spec ? applySpec(r.spec, e.task) : null;
    const ok = Boolean(got) && Object.keys(e.input).every((k) => eq(got[k], e.input[k]));
    let novel = false;
    if (!ok && r.spec) {
      const loose = {
        ...r.spec,
        params: Object.fromEntries(Object.entries(r.spec.params).map(([k, p]) => [k, { ...p, units: undefined }])),
      };
      const g2 = applySpec(loose, e.task);
      novel = Boolean(g2) && Object.keys(e.input).every((k) => eq(g2[k], e.input[k]));
    }
    return { task: e.task, ok, novel, got, error: r.error };
  });
}

/** Compile a spec into a standalone, sandbox-runnable `function bind(task)`. */
export function compileSpec(spec) {
  return [
    'function bind(task) {',
    `  const SPEC = ${JSON.stringify(spec)};`,
    `  const KINDS = ${JSON.stringify(KINDS)};`,
    `  const round = ${round.toString()};`,
    `  ${numberTokens.toString()}`,
    `  ${questionWords.toString()}`,
    `  const shapeOf = ${shapeOf.toString()};`,
    `  ${pick.toString()}`,
    `  ${applySpec.toString()}`,
    '  return applySpec(SPEC, task);',
    '}',
  ].join('\n');
}
