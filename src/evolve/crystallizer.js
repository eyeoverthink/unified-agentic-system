// Crystallization: turn solved tasks into pure, verified, signed local skills and zero-call binders.
// Imports runSandboxedJs solely from ../core/sandbox-js.js (M1).
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso, sha256 } from '../core/util.js';
import { runSandboxedJs } from '../core/sandbox-js.js';
import { buildPlasmid, openPlasmid } from '../core/dna.js';
import { verifyWith } from '../core/identity.js';
import { Ledger } from '../core/ledger.js';
import {
  induce,
  leaveOneOut,
  compileSpec,
  applySpec,
  questionWords,
  numberTokens,
  learnBlocks,
  contested,
  novelWording,
  wordingOf,
} from './binder-induction.js';

const NAME = /^[a-z][a-z0-9_]{2,39}$/;

/** Parse YAML frontmatter from a SKILL.md file (name, description, triggers/steps). */
export function parseSkillFrontmatter(markdown) {
  const src = String(markdown ?? '').replace(/^\uFEFF/, '');
  const m = src.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (!m) return { frontmatter: {}, body: src.trim(), valid: false };
  const fm = {};
  let currentKey = null;
  for (const rawLine of m[1].split(/\r?\n/)) {
    const listItem = rawLine.match(/^\s*-\s+(.*)$/);
    if (listItem && currentKey) {
      if (!Array.isArray(fm[currentKey])) fm[currentKey] = [];
      fm[currentKey].push(listItem[1].trim().replace(/^["']|["']$/g, ''));
      continue;
    }
    const kv = rawLine.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].trim();
    const val = kv[2].trim();
    currentKey = key;
    if (!val) {
      fm[key] = [];
    } else if (val.startsWith('[') && val.endsWith(']')) {
      fm[key] = val.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    } else {
      fm[key] = val.replace(/^["']|["']$/g, '');
    }
  }
  const valid = Boolean(fm.name && fm.description && (Array.isArray(fm.triggers) || Array.isArray(fm.steps) || fm.triggers || fm.steps));
  return { frontmatter: fm, body: m[2].trim(), valid };
}

export function nearAnswer(out, answer) {
  if (typeof out !== 'number' || typeof answer !== 'number' || !Number.isFinite(out)) return false;
  const dec = Math.min(4, (String(answer).split('.')[1] || '').length);
  return Math.abs(out - answer) <= Math.max(0.01, Math.abs(answer) * 0.002)
    || (dec <= 2 && Math.abs(Number(out.toFixed(dec)) - answer) < 1e-9);
}

export function sameOutput(a, b) {
  const unwrap = (v) => {
    while (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1) v = v[Object.keys(v)[0]];
    return v;
  };
  a = unwrap(a); b = unwrap(b);
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= Math.max(1e-9, Math.abs(a) * 1e-9);
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameOutput(x, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && sameOutput(a[k], b[k]));
  }
  return a === b;
}

const STOP = new Set('the and for with that this from into what which when then than are was were has have had its his her their them they you your our who how why per each all any but not can will would should could does did done get gets got use used using one two after before about over under then also only just very more most much many some such same other another final answer task compute calculate find give return value result total number amount'.split(' '));
const NUM = /(?<![\w.])-?\d+(?:\.\d+)?/g;

export function words(text) {
  return String(text).toLowerCase().replace(/%/g, ' percent percentage ').match(/[a-z]{3,}/g)
    ?.filter((w) => !STOP.has(w))
    .map((w) => w.replace(/(ies)$/, 'y').replace(/(ing|ed|es|s)$/, ''))
    .filter((w) => w.length >= 3) || [];
}

export function groundingProblem(input, schema, task) {
  const taskNums = new Set((String(task).match(NUM) || []).map(Number));
  const pcts = new Set([...String(task).matchAll(/(-?\d+(?:\.\d+)?)\s*(?:%|percent)/gi)].map((m) => Number(m[1])));
  const declaresDecimal = (pPath) => {
    const p = schema?.properties?.[pPath.split(/[.[]/)[0]];
    return /\b(decimal|fraction)\b/i.test(`${p?.description || ''} ${p?.items?.description || ''}`);
  };
  const lower = String(task).toLowerCase();
  const leaves = [];
  const walk = (v, pPath) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${pPath}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, pPath ? `${pPath}.${k}` : k);
    else leaves.push([pPath, v]);
  };
  walk(input, '');
  for (const [pPath, v] of leaves) {
    if (typeof v === 'number' && !taskNums.has(v) && !(declaresDecimal(pPath) && pcts.has(Math.round(v * 100 * 1e9) / 1e9))) {
      return `${pPath} = ${v} does not appear in the task`;
    }
    if (typeof v === 'string' && v.trim() && !lower.includes(v.toLowerCase())) {
      return `${pPath} = "${v.slice(0, 40)}" does not appear in the task`;
    }
  }
  for (const k of schema?.required || []) if (!(k in input)) return `required input ${k} is missing`;
  for (const [k, p] of Object.entries(schema?.properties || {})) {
    if (!(k in input) || !p?.type) continue;
    const v = input[k];
    const ok = p.type === 'number' || p.type === 'integer' ? typeof v === 'number'
      : p.type === 'array' ? Array.isArray(v)
        : p.type === 'string' ? typeof v === 'string'
          : p.type === 'boolean' ? typeof v === 'boolean'
            : p.type === 'object' ? v && typeof v === 'object'
              : true;
    if (!ok) return `${k} should be ${p.type}`;
  }
  return null;
}

export function sameInput(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= Math.max(1e-9, Math.abs(a) * 1e-9);
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameInput(x, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && sameInput(a[k], b[k]));
  }
  return a === b;
}

const FORMS = [
  ['a difference or saving', /\b(sav(e|es|ed|ing|ings)|difference|how (much|many \w+) (more|less|cheaper|lower|higher))\b|\b(cheaper|lower|higher|more|less|faster|slower)\b[^.?!]*\bthan\b/i],
  ['a choice between options', /\bwhich\b|\b(better|worse|best|worst)\b/i],
  ['a yes/no answer', /\byes or no\b|\btrue or false\b|(^|[.!?]\s+)(is|are|does|do|can|should|will|would)\s[^.?!]*\?/i],
];

const walk2 = (v, out) => {
  if (Array.isArray(v)) v.forEach((x) => walk2(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => walk2(x, out));
  else if (typeof v === 'number') out.push(v);
};

export function bindingProblem(input, skill, task) {
  const g = groundingProblem(input, skill.params, task);
  if (g) return g;
  const used = new Set();
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    else if (typeof v === 'number') { used.add(v); used.add(Math.round(v * 100 * 1e9) / 1e9); }
  };
  walk(input);
  const unused = [...new Set((String(task).match(NUM) || []).map(Number))].filter((n) => !used.has(n));
  if (unused.length) return `the task states ${unused.slice(0, 3).join(', ')} but the binding does not use ${unused.length > 1 ? 'them' : 'it'}`;
  const lines = String(task).split(/\n+/).map((l) => (l.match(NUM) || []).map(Number));
  const fullest = lines.reduce((a, b) => (b.length > a.length ? b : a), []);
  const pool = [...fullest];
  const leaves = [];
  walk2(input, leaves);
  for (const v of leaves) {
    const i = pool.findIndex((n) => n === v || n === Math.round(v * 100 * 1e9) / 1e9);
    if (i >= 0) pool.splice(i, 1);
  }
  if (pool.length) return `the task states ${pool.join(', ')} once more than the binding uses`;
  for (const [form, re] of FORMS) {
    if (re.test(String(task)) && !re.test(`${skill.name.replace(/_/g, ' ')} ${skill.description}`)) {
      return `the task asks for ${form}, which this skill does not compute`;
    }
  }
  return null;
}

const isRef = (v) => v && typeof v === 'object' && !Array.isArray(v) && Number.isInteger(v.ref);

export function normalizeChain(p) {
  const raw = Array.isArray(p?.steps) ? p.steps : null;
  if (!raw || raw.length < 2 || raw.length > 3) return null;
  const steps = [];
  for (const s of raw) {
    if (!s || typeof s.skill !== 'string' || !s.input || typeof s.input !== 'object' || Array.isArray(s.input)) return null;
    const input = {};
    for (const [k, v] of Object.entries(s.input)) {
      const m = typeof v === 'string' ? v.trim().match(/^(?:\$|step\s*)(\d)$/i) : null;
      input[k] = m ? { ref: Number(m[1]) } : isRef(v) ? { ref: v.ref } : v;
    }
    steps.push({ skill: s.skill.replace(/^skill_/, ''), input });
  }
  return steps;
}

export function chainSignature(steps) {
  return steps.map((s) => `${s.skill}(${Object.keys(s.input).sort().map((k) => (isRef(s.input[k]) ? `${k}=@${s.input[k].ref}` : k)).join(',')})`).join(' > ');
}

export function chainProblem(steps, skills, task) {
  const used = new Set();
  const literals = [];
  for (const [i, s] of steps.entries()) {
    const sk = skills.find((x) => x.name === s.skill);
    if (!sk) return `step ${i + 1} names an unknown skill (${s.skill})`;
    const props = sk.params?.properties || {};
    for (const k of sk.params?.required || []) if (!(k in s.input)) return `step ${i + 1} (${s.skill}) is missing required input ${k}`;
    for (const [k, v] of Object.entries(s.input)) {
      if (isRef(v)) {
        if (v.ref < 1 || v.ref > i) return `step ${i + 1} refers to step ${v.ref}, which is not an earlier step`;
        used.add(v.ref);
        continue;
      }
      const g = groundingProblem({ [k]: v }, { type: 'object', properties: { [k]: props[k] || {} } }, task);
      if (g) return `step ${i + 1} (${s.skill}): ${g}`;
      walk2(v, literals);
    }
  }
  for (let i = 1; i < steps.length; i++) if (!used.has(i)) return `step ${i} (${steps[i - 1].skill}) feeds nothing: its output is never used`;
  const lines = String(task).split(/\n+/).map((l) => (l.match(NUM) || []).map(Number));
  const pool = [...lines.reduce((a, b) => (b.length > a.length ? b : a), [])];
  for (const v of literals) {
    const j = pool.findIndex((n) => n === v || n === Math.round(v * 100 * 1e9) / 1e9);
    if (j >= 0) pool.splice(j, 1);
  }
  if (pool.length) return `the task states ${pool.join(', ')} but the chain does not use ${pool.length > 1 ? 'them' : 'it'}`;
  const last = skills.find((x) => x.name === steps.at(-1).skill);
  for (const [form, re] of FORMS) {
    if (re.test(String(task)) && !re.test(`${last.name.replace(/_/g, ' ')} ${last.description}`)) {
      return `the task asks for ${form}, which the last step (${last.name}) does not compute`;
    }
  }
  return null;
}

export function composeChainSkill(steps, skills) {
  const counts = {};
  for (const s of steps) for (const [k, v] of Object.entries(s.input)) if (!isRef(v)) counts[k] = (counts[k] || 0) + 1;
  const slots = [];
  const properties = {};
  for (const [i, s] of steps.entries()) {
    const sk = skills.find((x) => x.name === s.skill);
    for (const [k, v] of Object.entries(s.input)) {
      if (isRef(v)) continue;
      const param = counts[k] > 1 ? `${k}_${i + 1}` : k;
      slots.push({ step: i, key: k, param });
      properties[param] = { ...(sk.params?.properties?.[k] || { type: typeof v === 'number' ? 'number' : 'string' }) };
    }
  }
  const body = steps.map((s, i) => `  const s${i + 1} = skill_${s.skill}({ ${Object.entries(s.input).map(([k, v]) => `${JSON.stringify(k)}: ${isRef(v) ? `s${v.ref}` : `input[${JSON.stringify(slots.find((x) => x.step === i && x.key === k).param)}]`}`).join(', ')} });`);
  const code = ['function main(input) {', ...body, `  return s${steps.length};`, '}'].join('\n');
  const short = (n) => n.replace(/^calculate_/, '').split('_').slice(0, 4).join('_');
  let name = steps.map((s) => short(s.skill)).join('_then_').replace(/[^a-z0-9_]/g, '').slice(0, 34);
  name = `${name}_${sha256(chainSignature(steps)).slice(0, 4)}`.replace(/^[^a-z]/, 'c');
  const description = `Composed from owned skills: ${steps.map((s) => skills.find((x) => x.name === s.skill)?.description?.replace(/\.$/, '') || s.skill).join('; then ')}.`.slice(0, 300);
  return { name, description, params: { type: 'object', properties, required: Object.keys(properties) }, code, slots };
}

export function inferChain(flat, skills) {
  if (!flat || typeof flat !== 'object' || Array.isArray(flat)) return null;
  const keys = Object.keys(flat);
  const found = new Map();
  const orders = [];
  for (const a of skills) for (const b of skills) if (b !== a) { orders.push([a, b]); for (const c of skills) if (c !== a && c !== b) orders.push([a, b, c]); }
  for (const order of orders) {
    const used = new Set();
    const steps = [];
    let ok = true;
    for (const [i, s] of order.entries()) {
      const props = Object.keys(s.params?.properties || {});
      const required = s.params?.required || props;
      const input = {};
      const missing = [];
      for (const k of props) {
        if (k in flat && !used.has(k)) { input[k] = flat[k]; used.add(k); }
        else if (required.includes(k)) missing.push(k);
      }
      if (i === 0 ? missing.length : missing.length !== 1) { ok = false; break; }
      if (i > 0) input[missing[0]] = { ref: i };
      steps.push({ skill: s.name, input });
    }
    if (ok && used.size === keys.length) found.set(chainSignature(steps), steps);
  }
  return [...found.values()];
}

export function extendChain(skill, input, unused, skills) {
  const found = [];
  for (const s of skills) {
    if (s.name === skill.name) continue;
    const required = s.params?.required || Object.keys(s.params?.properties || {});
    if (required.length !== unused.length + 1) continue;
    for (const fed of required) {
      const rest = required.filter((k) => k !== fed);
      if (!rest.every((k) => ['number', 'integer'].includes(s.params?.properties?.[k]?.type))) continue;
      found.push([{ skill: skill.name, input }, { skill: s.name, input: { [fed]: { ref: 1 }, ...Object.fromEntries(rest.map((k, i) => [k, unused[i]])) } }]);
    }
  }
  return found;
}

export const chainInput = (steps, slots) => Object.fromEntries(slots.map((x) => [x.param, steps[x.step].input[x.key]]));

export function relevance(s, text, minOverlap = 1) {
  const taskWords = new Set(words(String(text)));
  const nums = String(text).match(NUM) || [];
  const vocab = new Set([
    ...words(String(s.name).replace(/_/g, ' ')),
    ...words(s.description),
    ...Object.entries(s.params?.properties || {}).flatMap(([k, p]) => words(`${k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ')} ${p?.description || ''}`)),
  ]);
  const shared = [...vocab].filter((w) => taskWords.has(w));
  const needNums = (s.params?.required || []).filter((k) => ['number', 'integer', 'array'].includes(s.params?.properties?.[k]?.type)).length;
  return { score: shared.length, shared, related: shared.length >= minOverlap, ok: shared.length >= minOverlap && nums.length >= needNums };
}

export function normalizeCode(code) {
  const c = String(code || '');
  return !c.includes('\n') && /\\n/.test(c) ? c.replace(/\\r\\n|\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"') : c;
}

const parseJson = (text) => { try { return JSON.parse(String(text).match(/\{[\s\S]*\}/)?.[0] || '{}'); } catch { return {}; } };

export class Crystallizer {
  constructor({ store, router = null, tools = null, missions = null, ledger = null, bus = null, cfg = null, sandbox = runSandboxedJs, skillsDir = null, agentAnswer = null, cloudVoice = null, seeker = null } = {}) {
    Object.assign(this, { store, router, tools, missions, ledger, bus, cfg, sandbox, skillsDir, agentAnswer, cloudVoice, seeker });
  }

  list(status = null) {
    if (!this.store) return [];
    return this.store.all(`SELECT * FROM skills ${status ? 'WHERE status = ?' : ''} ORDER BY created`, ...(status ? [status] : []))
      .map((r) => ({ ...r, params: JSON.parse(r.params), verification: JSON.parse(r.verification || '{}') }));
  }

  #program(code, input, library) {
    const lib = library.map((s) => `const skill_${s.name} = (() => { ${s.code}\n return main; })();`).join('\n');
    return `${lib}\n${code}\nconst __out = main(${JSON.stringify(input)});\nconsole.log(JSON.stringify({ out: __out === undefined ? null : __out }));`;
  }

  async #run(code, input, library) {
    const r = await this.sandbox(this.#program(code, input, library), { timeoutMs: 5000 });
    if (r.exitCode !== 0 || r.timedOut) return { error: (r.stderr || 'failed').split('\n')[0].slice(0, 160) };
    const line = String(r.stdout).trim().split(/\r?\n/).at(-1);
    try { return { out: JSON.parse(line).out }; } catch { return { error: 'no JSON output' }; }
  }

  async invoke(name, input) {
    const s = this.store.get("SELECT * FROM skills WHERE name = ? AND status = 'active'", name);
    if (!s) throw new Error(`no active skill ${name}`);
    const library = this.list('active').filter((x) => x.name !== name);
    const r = await this.#run(s.code, input, library);
    this.store.run(`UPDATE skills SET ${r.error ? 'failures = failures + 1' : 'uses = uses + 1'}, updated = ? WHERE id = ?`, nowIso(), s.id);
    if (r.error) throw new Error(`skill ${name} failed: ${r.error}`);
    return r.out;
  }

  #register(skill) {
    if (!this.tools || this.tools.tools?.has(`skill_${skill.name}`)) return;
    this.tools.register({
      name: `skill_${skill.name}`,
      description: `[crystallized skill] ${skill.description} Runs verified code locally with no model call.`,
      params: { type: 'object', required: ['input'], properties: { input: skill.params } },
      timeoutMs: 8000,
      run: async ({ input }) => ({ result: await this.invoke(skill.name, input), skill: skill.name, codeSha256: skill.code_sha256 }),
    });
  }

  load() {
    const active = this.list('active');
    for (const s of active) this.#register(s);
    return active.length;
  }

  missionSource(missionId) {
    const m = this.missions.get(missionId);
    if (!m || m.status !== 'completed') throw new Error(`mission ${missionId} is not completed`);
    const code = this.store.all("SELECT data FROM ledger WHERE kind = 'tool.call'").map((r) => JSON.parse(r.data)).filter((d) => d.missionId === missionId).length;
    return { kind: 'mission', ref: missionId, text: `Goal: ${m.goal}\n\nVerified deliverable:\n${String(m.result.deliverable).slice(0, 4000)}\n\n(${code} tool call(s) were used.)` };
  }

  /** Admit a pre-built deterministic skill directly (used by Show-Once / Foundry / local skill installs). */
  async admitDirect({ name, description, params, code, source = 'direct:foundry', verification = { method: 'direct', inputs: 0, rows: [] }, examples = [] }) {
    const cleanName = String(name || '').toLowerCase().replace(/[^a-z0-9_]/g, '_');
    if (!NAME.test(cleanName)) throw new Error(`invalid skill name "${name}"`);
    if (!String(code || '').includes('function main')) throw new Error('skill code must define function main(input)');
    if (this.store.get('SELECT id FROM skills WHERE name = ?', cleanName)) throw new Error(`a skill named ${cleanName} already exists`);
    const id = newId('sk');
    const codeSha = sha256(code);
    this.store.run(
      'INSERT INTO skills (id, name, description, params, code, code_sha256, status, source, verification, uses, failures, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)',
      id, cleanName, String(description).slice(0, 300), JSON.stringify(params || { type: 'object', properties: {}, required: [] }), code, codeSha, 'active', source, JSON.stringify(verification), nowIso(), nowIso(),
    );
    const skill = this.list('active').find((s) => s.id === id);
    this.#register(skill);
    this.ledger?.append('skill.admit', { id, name: cleanName, codeSha256: codeSha, source }, 'crystallizer');
    this.bus?.publish('skill.admit', { name: cleanName, source });
    for (const ex of examples) {
      if (ex?.task && ex?.input) this.#example(cleanName, ex.task, ex.input, 'pos');
    }
    return { admitted: true, skill: { id, name: cleanName, description: skill.description, codeSha256: codeSha } };
  }

  async crystallize(source, { tests = 6, signal, answerKey = null } = {}) {
    const library = this.list('active');
    const keyAsk = answerKey?.length ? '\n\nAlso return "bindings": one entry per solved task above, in the same order, each {"input":{...}}.' : '';
    const ex = await this.router.chat({
      role: 'code',
      privacy: 'private',
      json: true,
      temperature: 0.2,
      maxTokens: 2000,
      signal,
      messages: [
        { role: 'system', content: 'Turn a solved task into ONE reusable, general, pure JavaScript function `function main(input) { ... }`. No I/O, network, randomness or dates. Reply with JSON only.' },
        { role: 'user', content: `${source.text}\n\nExisting skills: ${library.map((s) => `skill_${s.name}: ${s.description}`).join('; ') || 'none'}${keyAsk}\n\nReturn {"name":"snake_case_name","description":"what it computes","params":{"type":"object","properties":{...},"required":[...]},"code":"function main(input) { ... }"${answerKey?.length ? ',"bindings":[{"input":{...}}]' : ''}} or {"none":true}.` },
      ],
    });
    const cand = parseJson(ex.text);
    const fail = (reason, verification = {}) => {
      this.ledger?.append('skill.reject', { source: `${source.kind}:${source.ref}`, name: cand?.name || null, reason }, 'crystallizer');
      this.bus?.publish('skill.reject', { name: cand?.name || null, reason });
      return { admitted: false, reason, verification };
    };
    if (cand.none) return fail('no reusable computation in this task');
    const name = String(cand.name || '').toLowerCase();
    if (!NAME.test(name) || !String(cand.code || '').includes('function main') || !cand.params || typeof cand.params !== 'object') return fail('malformed skill proposal');
    if (this.store.get('SELECT id FROM skills WHERE name = ?', name)) return fail(`a skill named ${name} already exists`);

    let contractRepaired = null;
    if (answerKey?.length) {
      const b = Array.isArray(cand.bindings) ? cand.bindings : [];
      const props = cand.params?.properties || {};
      const pcts = (t) => [...String(t).matchAll(/(\d+(?:\.\d+)?)\s*(?:%|percent\b)/gi)].map((m) => Number(m[1]));
      contractRepaired = Object.keys(props).filter((k) => {
        if (props[k]?.type !== 'number' || /\b(decimal|fraction)\b/i.test(props[k]?.description || '')) return false;
        const vals = answerKey.map((key, i) => ({ v: (b[i]?.input ?? b[i])?.[k], p: pcts(key.task) }));
        return vals.every((x) => typeof x.v === 'number') && vals.some((x) => x.v > 0) && vals.every((x) => x.v === 0 || x.p.some((p) => Math.abs(p / 100 - x.v) < 1e-9));
      });
      for (const k of contractRepaired) props[k].description = `${props[k].description ? `${props[k].description} ` : ''}(as a decimal fraction: 0.2 for 20%)`;
      if (!contractRepaired.length) contractRepaired = null;
    }

    const spec = `Function: ${cand.description}\nInput schema: ${JSON.stringify(cand.params)}\nSolved task:\n${String(source.text).slice(0, 2500)}`;
    let ref = await this.#reference(spec, 'reason', tests, signal);
    if (ref.error) return fail(`reference failed: ${ref.error}`);
    const inputs = ref.inputs.slice(0, tests);
    if (inputs.length < 3) return fail('too few test inputs');

    let keyRows = null, promoted = null;
    const scoreKey = async (code) => {
      const b = Array.isArray(cand.bindings) ? cand.bindings : [];
      const out = [];
      for (const [i, k] of answerKey.entries()) {
        const input = b[i]?.input ?? b[i];
        const g = !input || typeof input !== 'object' || Array.isArray(input) ? 'no binding' : groundingProblem(input, cand.params, k.task);
        const run = g ? null : await this.#run(code, input, library);
        const ok = !g && !run.error && typeof run.out === 'number' && nearAnswer(run.out, k.answer);
        out.push({ task: k.task, input: input ?? null, expected: k.answer, out: run?.out ?? null, ok, problem: g || run?.error || null });
      }
      const pass = out.filter((x) => x.ok).length;
      return { rows: out, pass, ok: pass >= answerKey.length - Math.floor(answerKey.length / 4) };
    };
    if (answerKey?.length) {
      const kc = await scoreKey(cand.code);
      keyRows = kc.rows;
      if (!kc.ok) {
        const kr = await scoreKey(ref.code);
        if (!kr.ok) return fail(`reproduces only ${kc.pass}/${answerKey.length} corroborated answers`, { keyRows, refKeyRows: kr.rows });
        promoted = { from: ex.model, to: ref.model, candidateKey: `${kc.pass}/${answerKey.length}` };
        cand.code = ref.code; keyRows = kr.rows;
        const fresh = await this.#reference(spec, 'plan', 0, signal, inputs);
        if (fresh.error) return fail(`reference passed key but fresh check failed: ${fresh.error}`, { keyRows });
        ref = { ...fresh, inputs };
      }
    }

    const rows = [];
    for (const input of inputs) {
      const [c, r] = await Promise.all([this.#run(cand.code, input, library), this.#run(ref.code, input, library)]);
      rows.push({ input, candidate: c, reference: r });
    }
    if (rows.some((x) => x.candidate.error)) return fail(`candidate crashed: ${rows.find((x) => x.candidate.error).candidate.error}`, { rows });
    for (const x of rows) {
      const again = await this.#run(cand.code, x.input, library);
      if (again.error || !sameOutput(again.out, x.candidate.out)) return fail('not deterministic', { rows });
    }
    let disagree = rows.filter((x) => x.reference.error || !sameOutput(x.candidate.out, x.reference.out));
    let tiebreak = null;
    if (disagree.length) {
      const third = await this.#reference(spec, promoted ? 'code' : 'plan', 0, signal, inputs);
      if (third.error) return fail(`implementations disagree on ${disagree.length}/${rows.length} input(s)`, { rows });
      tiebreak = [];
      for (const x of disagree) {
        const t = await this.#run(third.code, x.input, library);
        tiebreak.push({ input: x.input, third: t });
        if (x.reference.error && t.error) { x.outOfDomain = true; continue; }
        if (t.error || !sameOutput(t.out, x.candidate.out)) return fail(`candidate lost 2-of-3 vote`, { rows, tiebreak, keyRows });
      }
      disagree = [];
    }
    const inDomain = rows.filter((x) => !x.outOfDomain);
    if (inDomain.length < 3) return fail(`only ${inDomain.length} in-domain input(s) agree; at least 3 required`, { rows, tiebreak });
    const verification = {
      method: answerKey?.length ? 'differential 2 of 3 + corroborated answer key' : 'differential, 2 of 3',
      answerKey: keyRows ? `${keyRows.filter((x) => x.ok).length}/${keyRows.length}` : undefined,
      promoted: promoted || undefined,
      contractRepaired: contractRepaired || undefined,
      inputs: inDomain.length,
      outOfDomain: rows.length - inDomain.length,
      referenceModel: ref.model,
      extractorModel: ex.model,
      tiebreak: Boolean(tiebreak),
      rows: rows.map((x) => ({ input: x.input, out: x.candidate.out })),
    };
    const id = newId('sk');
    const codeSha = sha256(cand.code);
    this.store.run(
      'INSERT INTO skills (id, name, description, params, code, code_sha256, status, source, verification, uses, failures, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)',
      id, name, String(cand.description).slice(0, 300), JSON.stringify(cand.params), cand.code, codeSha, 'active', `${source.kind}:${source.ref}`, JSON.stringify(verification), nowIso(), nowIso(),
    );
    const skill = this.list('active').find((s) => s.id === id);
    this.#register(skill);
    this.ledger?.append('skill.admit', { id, name, codeSha256: codeSha, source: `${source.kind}:${source.ref}`, inputs: rows.length, tiebreak: Boolean(tiebreak), extractor: ex.model, reference: ref.model }, 'crystallizer');
    this.bus?.publish('skill.admit', { name, inputs: rows.length });
    for (const k of keyRows || []) if (k.ok) this.#example(name, k.task, k.input, 'pos');
    return { admitted: true, keyRows, skill: { name, description: skill.description, codeSha256: codeSha }, reason: `verified on ${inDomain.length} input(s)`, verification };
  }

  async #reference(spec, role, tests, signal, givenInputs = null) {
    let res;
    try {
      res = await this.router.chat({
        role,
        privacy: 'private',
        json: true,
        temperature: 0.1,
        maxTokens: 1400,
        signal,
        messages: [
          { role: 'system', content: 'Independently implement `function main(input) { ... }` from spec alone. Pure JS, no I/O. Reply with JSON only.' },
          { role: 'user', content: `${spec}\n\n${tests ? `Also give ${tests} test inputs.\n` : ''}Return {"code":"function main(input) { ... }"${tests ? ',"inputs":[{...}]' : ''}}` },
        ],
      });
    } catch { return { error: 'model unavailable' }; }
    const p = parseJson(res.text);
    if (!String(p.code || '').includes('function main')) return { error: 'no implementation' };
    const inputs = givenInputs || (Array.isArray(p.inputs) ? p.inputs.filter((x) => x && typeof x === 'object') : []);
    return { code: p.code, inputs, model: res.model };
  }

  async route(task, opts = {}) {
    const r = await this.#routeOwned(task, opts);
    if (r.skill || r.shadow || opts.privacy === 'private' || opts.privacy === 'sealed' || this.cfg?.skills?.trials === false) return r;
    const trial = await this.#probationTrial(String(task)).catch(() => null);
    return trial ? { ...r, shadow: trial } : r;
  }

  async #routeOwned(task, { signal, privacy = 'normal', agentId = null, missionId = null, reflection = 0 } = {}) {
    const cfg = this.cfg?.skills || {};
    const zero = { prompt: 0, completion: 0 };
    const active = this.list('active');
    if (!active.length) return { miss: 'no skills', usage: zero };
    const text = String(task);
    const scored = active.map((s) => ({ s, ...relevance(s, text, cfg.minOverlap ?? 1) })).sort((a, b) => b.score - a.score);
    const candidates = scored.filter((c) => c.ok).slice(0, 3);
    const chainCands = cfg.compose === false ? [] : scored.filter((c) => c.related).slice(0, 4);
    const compose = chainCands.length >= 2;
    if (!candidates.length && !compose) return { miss: 'no candidate skill', usage: zero };
    const private_ = privacy === 'private' || privacy === 'sealed';
    const ctx = { agentId, missionId, privacy, reflection, active };

    const binderNulls = new Set();
    let gated = null;
    for (const c of candidates) {
      const b = this.binder(c.s.name);
      if (!b) continue;
      const r = await this.#runBinder(b.code, text);
      if (r.error || !r.out || typeof r.out !== 'object' || Array.isArray(r.out) || bindingProblem(r.out, c.s, text)) {
        binderNulls.add(c.s.name);
        continue;
      }
      const gate = this.#learnedBlock(c.s.name, text);
      if (gate) {
        gated ??= { skill: c.s.name, input: r.out, reason: gate };
        binderNulls.add(c.s.name);
        continue;
      }
      const run = await this.#run(c.s.code, r.out, active.filter((x) => x.name !== c.s.name));
      if (run.error) { binderNulls.add(c.s.name); continue; }
      this.store.run('UPDATE skill_binders SET uses = uses + 1, updated = ? WHERE id = ?', nowIso(), b.id);
      return this.#commitRoute(c.s, r.out, run.out, { ...ctx, bindModel: 'learned-binder', binderId: b.id, spent: 0, usage: zero });
    }

    if (gated && candidates.length === 1 && !compose) {
      this.ledger?.append('skill.route_miss', { agentId, missionId, reason: `binding rejected: ${gated.reason}`, candidates: [gated.skill], bindModel: 'learned-binder' }, 'crystallizer');
      return { miss: `binding rejected: ${gated.reason}`, usage: zero, shadow: private_ ? null : gated };
    }

    const offered = [...new Map([...candidates, ...chainCands].map((c) => [c.s.name, c.s])).values()];
    if (!this.router) return { miss: 'binder unavailable', usage: zero };
    let res;
    try {
      res = await this.router.chat({
        role: cfg.bindRole || 'fast',
        privacy: 'private',
        json: true,
        temperature: 0,
        maxTokens: compose ? 600 : 400,
        signal,
        missionId,
        messages: [
          { role: 'system', content: 'Route tasks to verified functions. Reply with JSON only.' },
          { role: 'user', content: `Task:\n${text.slice(0, 3000)}\n\nFunctions:\n${offered.map((s) => `- ${s.name}: ${s.description} Input schema: ${JSON.stringify(s.params)}`).join('\n')}\n\nReturn {"skill":"<name>","input":{...}}${compose ? ' or {"steps":[...]}' : ''} or {"skill":null}.` },
        ],
      });
    } catch { return { miss: 'binder unavailable', usage: zero }; }
    const usage = res.usage || zero;
    const p = parseJson(res.text);
    const miss = (reason, extra = {}) => {
      this.ledger?.append('skill.route_miss', { agentId, missionId, reason, candidates: offered.map((s) => s.name), bindModel: res.model }, 'crystallizer');
      return { miss: reason, usage, bindModel: res.model, shadow: private_ ? null : gated, ...extra };
    };
    const tryChain = async (chain, how) => {
      const cp = chainProblem(chain, offered, text);
      if (cp) return miss(`chain rejected${how ? ` (${how})` : ''}: ${cp}`);
      const ran = await this.#runChain(chain, active);
      if (ran.error) return miss(`chain failed: ${ran.error}`);
      const sig = chainSignature(chain);
      const verified = this.store.get("SELECT COUNT(*) AS n FROM skill_chains WHERE signature = ? AND label = 'verified'", sig).n;
      if (verified < (cfg.chainTrust ?? 2)) return miss(`unverified composition (${sig})`, { shadow: private_ ? null : { chain, signature: sig, out: ran.out, reason: 'unverified composition' } });
      if (cfg.verifyWording !== false) {
        const seen = this.chains(sig).filter((c) => c.label === 'verified').map((c) => ({ task: c.task }));
        const novel = novelWording(seen, text);
        if (novel.length) return miss(`unverified wording for composition ${sig}`, { shadow: private_ ? null : { chain, signature: sig, out: ran.out, reason: 'unverified wording' } });
      }
      return this.#commitChain(chain, sig, ran, { ...ctx, task: text, bindModel: res.model, spent: 1, usage });
    };
    const tryChains = async (list, how) => {
      const valid = list.filter((c) => !chainProblem(c, offered, text));
      if (!valid.length) return list.length ? tryChain(list[0], how) : null;
      if (valid.length === 1) return tryChain(valid[0], how);
      const trusted = valid.filter((c) => this.store.get("SELECT COUNT(*) AS n FROM skill_chains WHERE signature = ? AND label = 'verified'", chainSignature(c)).n >= (cfg.chainTrust ?? 2));
      if (trusted.length === 1) return tryChain(trusted[0], how);
      const runs = [];
      for (const c of valid.slice(0, 4)) {
        const ran = await this.#runChain(c, active);
        if (!ran.error && typeof ran.out === 'number') runs.push({ chain: c, signature: chainSignature(c), out: ran.out });
      }
      if (!runs.length) return miss(`chain failed (${how})`);
      return miss(`ambiguous composition (${how})`, { shadow: private_ ? null : { candidates: runs, reason: 'ambiguous composition' } });
    };

    if (p.steps !== undefined && compose) {
      const chain = normalizeChain(p);
      if (!chain) return miss('malformed chain');
      return tryChain(chain, null);
    }
    if (typeof p.skill === 'string' && /^(none|null|n\/a|)$/i.test(p.skill.trim())) p.skill = null;
    if (compose && p.skill && !offered.some((s) => s.name === String(p.skill).replace(/^skill_/, '')) && p.input && typeof p.input === 'object') {
      const r = await tryChains(inferChain(p.input, offered), 'inferred from flat binding');
      if (r) return r;
    }
    if (!p.skill) {
      if (!private_) for (const c of candidates) this.#example(c.s.name, text, null, 'neg');
      return miss('binder found no skill that fully answers the task');
    }
    const named = offered.find((s) => s.name === String(p.skill).replace(/^skill_/, ''));
    if (!named) return miss(`binder named unknown skill (${String(p.skill).slice(0, 40)})`);
    const input = p.input && typeof p.input === 'object' && !Array.isArray(p.input) ? p.input : null;
    const problem = !input ? 'no input object' : bindingProblem(input, named, text);
    if (problem && compose && input && !groundingProblem(input, named.params, text)) {
      const usedLeaves = [];
      walk2(input, usedLeaves);
      const pool = [...(text.split(/\n+/).map((l) => (l.match(NUM) || []).map(Number)).reduce((a, b) => (b.length > a.length ? b : a), []))];
      for (const v of usedLeaves) {
        const j = pool.findIndex((n) => n === v || n === Math.round(v * 100 * 1e9) / 1e9);
        if (j >= 0) pool.splice(j, 1);
      }
      const r = pool.length ? await tryChains(extendChain(named, input, pool, offered), 'extended by one step') : null;
      if (r) return r;
    }
    if (problem) return miss(`binding rejected: ${problem}`);
    const blocked = this.#learnedBlock(named.name, text);
    if (blocked) return { ...miss(`binding rejected: ${blocked}`), shadow: private_ ? null : { skill: named.name, input, reason: blocked } };
    let out;
    try {
      const r = await this.#run(named.code, input, active.filter((x) => x.name !== named.name));
      if (r.error) return miss(`skill rejected bound input: ${r.error}`);
      out = r.out;
    } catch (e) { return miss(`skill run failed: ${e.message}`); }
    if (!private_) { this.#example(named.name, text, input, 'pos'); this.#maybeLearn(named.name); }
    return this.#commitRoute(named, input, out, { ...ctx, bindModel: res.model, spent: 1, usage, binderMissed: binderNulls.has(named.name) });
  }

  #commitRoute(skill, input, out, { agentId, missionId, privacy, reflection, bindModel, binderId = null, spent, usage, binderMissed = false }) {
    this.store.run('UPDATE skills SET uses = uses + 1, updated = ? WHERE id = ?', nowIso(), skill.id);
    const baselineMin = 1 + Math.min(Math.max(0, reflection | 0), 2);
    const private_ = privacy === 'private' || privacy === 'sealed';
    this.ledger?.append('skill.route', {
      skill: skill.name, codeSha256: skill.code_sha256, agentId, missionId, bindModel, binderId, binderMissed,
      input: private_ ? undefined : input, inputSha256: sha256(JSON.stringify(input)), baselineMin, spent,
      bindTokens: (usage?.prompt || 0) + (usage?.completion || 0),
    }, 'crystallizer');
    this.bus?.publish('skill.route', { skill: skill.name, agentId, missionId, zeroCall: spent === 0 });
    return { skill, input, out, bindModel, binderId, usage };
  }

  #learnedBlock(skill, task) {
    const ex = this.examples(skill);
    const pos = ex.filter((e) => e.label === 'pos'), neg = ex.filter((e) => e.label === 'neg');
    const sig = `${ex.length}:${ex.at(-1)?.id}:${pos.length}:${neg.length}`;
    this.blockCache ??= new Map();
    let spec = this.blockCache.get(skill)?.sig === sig ? this.blockCache.get(skill).spec : null;
    if (!spec) {
      spec = neg.length ? learnBlocks(pos, neg) : {};
      this.blockCache.set(skill, { sig, spec });
    }
    const blockWords = spec.blockWords || [];
    const hit = questionWords(task).find((w) => blockWords.includes(w));
    if (hit) return `the question uses "${hit}", which only ever appeared in tasks this skill had to refuse`;
    const cb = spec.contextBlock;
    const t = cb && numberTokens(task).find((x) => cb.kinds.includes(x.kind) && x.ctx.some((w) => cb.words.includes(w)));
    if (t) return `"${t.ctx.find((w) => cb.words.includes(w))}" follows a ${t.kind} number from refused tasks`;
    const born = /^(chain|gap|import):/.test(this.list('active').find((s) => s.name === skill)?.source || '');
    if (this.cfg?.skills?.verifyWording !== false && pos.length >= (born ? 1 : this.cfg?.skills?.binderMinExamples ?? 3)) {
      const novel = novelWording(pos, task);
      if (novel.length) return `unverified wording (${novel.slice(0, 4).map((w) => `"${w}"`).join(', ')})`;
    }
    return null;
  }

  measuredAccuracy() {
    const studies = (this.cfg?.skills?.studyKeys || ['judge:study', 'judge:heldout', 'judge:hard', 'judge:program'])
      .map((k) => this.store?.kvGet(k, null)).filter((s) => s?.accuracy && s.items);
    if (!studies.length) return null;
    const out = {};
    for (const id of new Set(studies.flatMap((s) => Object.keys(s.accuracy)))) {
      const has = studies.filter((s) => s.accuracy[id] != null);
      out[id] = has.reduce((t, s) => t + s.accuracy[id] * s.items, 0) / has.reduce((t, s) => t + s.items, 0);
    }
    return out;
  }

  #voices() {
    const cfg = this.cfg?.skills || {};
    let local = [cfg.secondOpinion || 'lumen', cfg.thirdOpinion || 'forge_keeper'];
    if (cfg.programVoice !== false) local.push('program');
    const acc = cfg.voiceOrder !== 'fixed' ? this.measuredAccuracy() : null;
    if (acc) local = [...new Set([...local, ...Object.keys(acc).filter((v) => v !== 'gemini' && (v !== 'program' || cfg.programVoice !== false))])].sort((x, y) => (acc[y] ?? -1) - (acc[x] ?? -1)).slice(0, 3);
    return cfg.cloudJudge !== false && this.cloudVoice?.available?.() ? ['gemini', ...local] : local;
  }

  async #judge(task, out, firstFinal, answer, firstId = null) {
    const inTask = new Set((String(task).match(NUM) || []).map(Number));
    const last = (final) => (String(final ?? '').replace(/,(?=\d{3})/g, '').match(NUM) || []).filter((x) => !inTask.has(Number(x))).at(-1);
    const pctTask = /\b(fraction|percent|percentage|proportion)\b|%\s*of the original/i.test(String(task));
    const close = (a, b) => Math.abs(a - b) <= Math.max(0.01, Math.abs(b) * 0.002);
    const near = (tok, v) => {
      if (tok === undefined) return null;
      const n = Number(tok), dec = (tok.split('.')[1] || '').length;
      if (Math.abs(n - v) <= Math.max(0.01, Math.abs(v) * 0.002) || (dec <= 2 && Math.abs(n - Number(v.toFixed(dec))) < 1e-9)) return true;
      return pctTask && v !== 0 && (Math.abs(n - v * 100) <= Math.max(0.01, Math.abs(v * 100) * 0.002) || close(n * 100, v));
    };
    const first = last(firstFinal);
    const row = { skillOut: out, agentAnswer: first === undefined ? null : Number(first), second: null, third: null, agree: null };
    if (first === undefined) return row;
    if (near(first, out)) return { ...row, agree: true };
    const voices = this.#voices().filter((v) => v !== firstId);
    const heard = new Map();
    const hear = async (id) => { if (!heard.has(id)) heard.set(id, last(answer ? await answer(task, id).catch(() => null) : null)); return heard.get(id); };
    const ask = async () => {
      while (voices.length) {
        const id = voices.shift();
        const tok = await hear(id);
        if (tok !== undefined) return { id, tok };
      }
      return { id: null, tok: undefined };
    };
    const { id: secondBy, tok: second } = await ask();
    row.second = second === undefined ? null : Number(second);
    row.secondBy = secondBy;
    if (second === undefined) return row;
    if (near(second, out)) return { ...row, agree: true, by: 'second opinion sided with the skill' };
    if (near(second, Number(first)) || near(first, Number(second))) return { ...row, agree: false, corroborated: Number(first), by: 'second opinion corroborated the first' };
    const { id: thirdBy, tok: third } = await ask();
    row.third = third === undefined ? null : Number(third);
    row.thirdBy = thirdBy;
    if (third === undefined) return row;
    if (near(third, out)) return { ...row, agree: true, by: 'third opinion sided with the skill' };
    if (near(third, Number(first)) || near(first, Number(third))) return { ...row, agree: false, corroborated: Number(first), by: 'third opinion corroborated the first' };
    if (near(third, Number(second)) || near(second, Number(third))) return { ...row, agree: false, corroborated: Number(second), by: 'third opinion corroborated the second' };
    return row;
  }

  async checkAnswer(task, final, { agentId = null, missionId = null } = {}) {
    if (this.cfg?.skills?.checkAnswers === false || !this.agentAnswer || !final) return null;
    const inTask = new Set((String(task).match(NUM) || []).map(Number));
    const last = (f) => (String(f ?? '').replace(/,(?=\d{3})/g, '').match(NUM) || []).filter((x) => !inTask.has(Number(x))).at(-1);
    const first = last(final);
    if (first === undefined) return null;
    const f = Number(first);
    const same = (a, b) => nearAnswer(a, b) || nearAnswer(b, a);
    const voices = this.#voices().filter((v) => v !== agentId);
    const next = async () => {
      while (voices.length) {
        const id = voices.shift();
        const tok = last(await this.agentAnswer(task, id).catch(() => null));
        if (tok !== undefined) return { id, v: Number(tok) };
      }
      return null;
    };
    const row = { agentId, missionId, first: f, second: null, third: null, outcome: null };
    const done = (outcome, text = null) => {
      row.outcome = outcome;
      this.ledger?.append('answer.check', row, 'crystallizer');
      return { ...row, final: text };
    };
    const second = await next();
    if (!second) return done('unchecked');
    row.second = second.v; row.secondBy = second.id;
    if (same(f, second.v)) return done('confirmed', `${final}\n\n*Checked: ${second.id} independently got ${second.v}.*`);
    const third = await next();
    if (third) { row.third = third.v; row.thirdBy = third.id; }
    if (third && same(f, third.v)) return done('confirmed', `${final}\n\n*Checked 2 of 3: ${third.id} got ${third.v} too.*`);
    if (third && same(second.v, third.v)) {
      return done('corrected', `**Answer: ${second.v}**\n\nChecked 2 of 3: ${second.id} and ${third.id} agreed; the first answer (${f}) was outvoted.\n\n---\n${final}`);
    }
    return done(third ? 'split' : 'disputed', `${final}\n\n**Unverified:** independent checks disagree.`);
  }

  judge(task, out, final, firstId = null) { return this.#judge(task, out, final, this.agentAnswer, firstId); }

  async shadowVerdict(shadow, task, final, { agentId = null, missionId = null } = {}) {
    if (shadow?.candidates) {
      const inTask = new Set((String(task).match(NUM) || []).map(Number));
      const tok = (String(final ?? '').replace(/,(?=\d{3})/g, '').match(NUM) || []).filter((x) => !inTask.has(Number(x))).at(-1);
      const pick = tok === undefined ? [] : shadow.candidates.filter((c) => nearAnswer(c.out, Number(tok)) || nearAnswer(Number(tok), c.out));
      this.ledger?.append('skill.chain_pick', { candidates: shadow.candidates.map((c) => c.signature), agentAnswer: tok ?? null, picked: pick.length === 1 ? pick[0].signature : null }, 'crystallizer');
      if (pick.length !== 1) return null;
      return this.#chainVerdict({ chain: pick[0].chain, signature: pick[0].signature, reason: shadow.reason }, task, final, { agentId, missionId });
    }
    if (shadow?.probation) return this.#trialVerdict(shadow, task, final, { agentId, missionId });
    if (shadow?.chain) return this.#chainVerdict(shadow, task, final, { agentId, missionId });
    const skill = this.list('active').find((s) => s.name === shadow?.skill);
    if (!skill || !final) return null;
    const r = await this.#run(skill.code, shadow.input, this.list('active').filter((x) => x.name !== skill.name));
    if (r.error || typeof r.out !== 'number') return null;
    const j = await this.#judge(task, r.out, final, this.agentAnswer, agentId);
    if (j.agree !== null) this.#example(skill.name, task, j.agree ? shadow.input : null, j.agree ? 'pos' : 'neg');
    if (j.agree === false && j.corroborated != null) this.#recordGap(skill.name, task, j.corroborated);
    this.ledger?.append('skill.shadow', { skill: skill.name, agentId, missionId, ...j, reason: shadow.reason }, 'crystallizer');
    if (j.agree) this.#maybeLearn(skill.name);
    return j;
  }

  async #runChain(steps, active) {
    const outs = [];
    for (const [i, s] of steps.entries()) {
      const sk = active.find((x) => x.name === s.skill);
      if (!sk) return { error: `step ${i + 1}: no active skill ${s.skill}` };
      const input = Object.fromEntries(Object.entries(s.input).map(([k, v]) => [k, v && typeof v === 'object' && Number.isInteger(v.ref) ? outs[v.ref - 1] : v]));
      const r = await this.#run(sk.code, input, active.filter((x) => x.name !== sk.name));
      if (r.error) return { error: `step ${i + 1} (${s.skill}): ${r.error}` };
      if (i < steps.length - 1 && typeof r.out !== 'number') return { error: `step ${i + 1} (${s.skill}) returned non-number` };
      outs.push(r.out);
    }
    return { out: outs.at(-1), outs };
  }

  #commitChain(steps, signature, ran, ctx) {
    for (const s of steps) this.store.run('UPDATE skills SET uses = uses + 1, updated = ? WHERE name = ? AND status = ?', nowIso(), s.skill, 'active');
    const active = this.list('active');
    const pseudo = {
      id: null, chain: steps, name: steps.map((s) => s.skill).join(' > '),
      description: `A verified composition of owned skills (${signature}).`,
      code_sha256: sha256(steps.map((s) => active.find((x) => x.name === s.skill)?.code_sha256 || s.skill).join('|')),
    };
    this.ledger?.append('skill.chain_route', { signature, outs: ran.outs, agentId: ctx.agentId, missionId: ctx.missionId }, 'crystallizer');
    const composed = active.find((s) => s.source === `chain:${signature}`.slice(0, 300));
    if (composed && ctx.privacy === 'normal' && ctx.task) {
      this.#example(composed.name, ctx.task, chainInput(steps, composeChainSkill(steps, active).slots), 'pos');
      this.#maybeLearn(composed.name);
    }
    return this.#commitRoute(pseudo, Object.fromEntries(steps.map((s, i) => [`step${i + 1}`, { [s.skill]: s.input }])), ran.out, ctx);
  }

  chains(signature = null) {
    if (!this.store) return [];
    return this.store.all(`SELECT * FROM skill_chains ${signature ? 'WHERE signature = ?' : ''} ORDER BY created`, ...(signature ? [signature] : [])).map((r) => ({ ...r, steps: JSON.parse(r.steps) }));
  }

  async #chainVerdict(shadow, task, final, { agentId = null, missionId = null } = {}) {
    const ran = await this.#runChain(shadow.chain, this.list('active'));
    if (ran.error || typeof ran.out !== 'number') return null;
    const j = await this.#judge(task, ran.out, final, this.agentAnswer, agentId);
    const sig = shadow.signature || chainSignature(shadow.chain);
    if (j.agree !== null) {
      const t = String(task).slice(0, 3000);
      if (!this.store.get('SELECT id FROM skill_chains WHERE signature = ? AND task = ?', sig, t)) {
        this.store.run('INSERT INTO skill_chains (id, signature, task, steps, out, label, created) VALUES (?, ?, ?, ?, ?, ?, ?)', newId('ch'), sig, t, JSON.stringify(shadow.chain), ran.out, j.agree ? 'verified' : 'refuted', nowIso());
      }
    }
    this.ledger?.append('skill.shadow', { chain: sig, agentId, missionId, ...j, reason: shadow.reason }, 'crystallizer');
    if (j.agree) this.#maybeCompose(sig);
    return j;
  }

  #maybeCompose(signature) {
    const cfg = this.cfg?.skills || {};
    if (cfg.composeSkills === false) return;
    const n = this.store.get("SELECT COUNT(*) AS n FROM skill_chains WHERE signature = ? AND label = 'verified' AND composed IS NULL", signature).n;
    if (n < (cfg.composeMin ?? 2)) return;
    this.composeQueue = (this.composeQueue || Promise.resolve()).then(() => this.composeChain(signature).catch(() => {}));
  }

  async composeChain(signature) {
    const rows = this.chains(signature).filter((r) => r.label === 'verified').slice(-8);
    if (rows.length < 2) return { admitted: false, reason: 'fewer than 2 verified chains of this shape' };
    const active = this.list('active');
    const c = composeChainSkill(rows[0].steps, active);
    const fail = (reason, verification = {}) => {
      this.ledger?.append('skill.reject', { source: `chain:${signature}`, name: c.name, reason }, 'crystallizer');
      return { admitted: false, reason, verification };
    };
    if (this.store.get('SELECT id FROM skills WHERE name = ?', c.name)) return fail(`a skill named ${c.name} already exists`);
    const keyRows = [];
    for (const r of rows) {
      const input = chainInput(r.steps, c.slots);
      const g = groundingProblem(input, c.params, r.task);
      const run = g ? null : await this.#run(c.code, input, active);
      keyRows.push({ task: r.task, input, expected: r.out, out: run?.out ?? null, ok: !g && !run.error && nearAnswer(run.out, r.out), problem: g || run?.error || null });
    }
    if (keyRows.some((x) => !x.ok)) return fail(`reproduces ${keyRows.filter((x) => x.ok).length}/${keyRows.length} verified chains`, { keyRows });
    const verification = { method: 'composed from verified skills', answerKey: `${keyRows.length}/${keyRows.length}`, signature, steps: rows[0].steps.map((s) => s.skill), rows: keyRows.map((x) => ({ input: x.input, out: x.out })) };
    const id = newId('sk'), codeSha = sha256(c.code);
    this.store.run(
      'INSERT INTO skills (id, name, description, params, code, code_sha256, status, source, verification, uses, failures, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)',
      id, c.name, c.description, JSON.stringify(c.params), c.code, codeSha, 'active', `chain:${signature}`.slice(0, 300), JSON.stringify(verification), nowIso(), nowIso(),
    );
    this.#register(this.list('active').find((s) => s.id === id));
    for (const [i, r] of rows.entries()) {
      this.store.run('UPDATE skill_chains SET composed = ? WHERE id = ?', c.name, r.id);
      this.#example(c.name, r.task, keyRows[i].input, 'pos');
    }
    this.ledger?.append('skill.compose', { id, name: c.name, signature, chains: rows.length, codeSha256: codeSha }, 'crystallizer');
    this.#maybeLearn(c.name);
    return { admitted: true, skill: { name: c.name, description: c.description, codeSha256: codeSha }, verification, code: c.code };
  }

  #recordGap(skill, task, answer) {
    if (typeof answer !== 'number' || !Number.isFinite(answer)) return;
    const t = String(task).slice(0, 3000);
    if (this.store.get('SELECT id FROM skill_gaps WHERE skill = ? AND task = ?', skill, t)) return;
    const markers = novelWording(this.examples(skill).filter((e) => e.label === 'pos'), t);
    this.store.run('INSERT INTO skill_gaps (id, skill, task, answer, markers, status, created) VALUES (?, ?, ?, ?, ?, ?, ?)', newId('gp'), skill, t, answer, JSON.stringify(markers), 'open', nowIso());
    this.ledger?.append('skill.gap', { skill, answer, markers }, 'crystallizer');
    this.#maybeLearnGaps(skill);
  }

  gaps(skill = null) {
    if (!this.store) return [];
    return this.store.all(`SELECT * FROM skill_gaps ${skill ? 'WHERE skill = ?' : ''} ORDER BY created`, ...(skill ? [skill] : [])).map((g) => ({ ...g, markers: JSON.parse(g.markers || '[]') }));
  }

  gapFamilies(skill) {
    const open = this.gaps(skill).filter((g) => g.status === 'open' && g.markers.length);
    const parent = open.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < open.length; i++) for (let j = i + 1; j < open.length; j++) if (open[i].markers.some((w) => open[j].markers.includes(w))) parent[find(i)] = find(j);
    const fam = new Map();
    open.forEach((g, i) => { const r = find(i); fam.set(r, [...(fam.get(r) || []), g]); });
    return [...fam.values()].sort((a, b) => b.length - a.length);
  }

  #maybeLearnGaps(skill) {
    const cfg = this.cfg?.skills || {};
    if (cfg.learnGaps === false) return;
    const fam = this.gapFamilies(skill)[0];
    const min = cfg.gapMin ?? 3;
    const tried = this.store.kvGet(`gap:tried:${skill}`, 0);
    if (!fam || fam.length < min || fam.length <= tried) return;
    this.store.kvSet(`gap:tried:${skill}`, fam.length);
    this.gapQueue = (this.gapQueue || Promise.resolve()).then(() => this.learnGap(skill).catch(() => {}));
  }

  async learnGap(skill, { signal } = {}) {
    const fam = this.gapFamilies(skill)[0];
    if (!fam || fam.length < 2) return { admitted: false, reason: 'no family of at least 2 corroborated gaps' };
    const parent = this.list('active').find((s) => s.name === skill);
    const family = fam.slice(-8);
    const markers = [...new Set(family.flatMap((g) => g.markers))];
    const solved = family.map((g, i) => `${i + 1}. ${g.task}\n   Answer: ${g.answer}`).join('\n');
    const text = `Solved tasks:\n${solved}\n\nExisting skill skill_${skill} (${parent?.description || ''}) does NOT answer these; they involve ${markers.slice(0, 6).join(', ')}.`;
    const r = await this.crystallize({ kind: 'gap', ref: skill, text }, { signal, answerKey: family.map((g) => ({ task: g.task, answer: g.answer })) });
    if (r.admitted) {
      for (const g of family) this.store.run("UPDATE skill_gaps SET status = 'learned', resolved_by = ? WHERE id = ?", r.skill.name, g.id);
      this.ledger?.append('skill.gap_learned', { parent: skill, skill: r.skill.name, gaps: family.length, markers }, 'crystallizer');
      this.#maybeLearn(r.skill.name);
    }
    return { ...r, family: family.length, markers };
  }

  #example(skill, task, input, label) {
    const t = String(task).slice(0, 3000);
    if (this.store.get('SELECT id FROM skill_examples WHERE skill = ? AND task = ? AND label = ?', skill, t, label)) return;
    this.store.run('INSERT INTO skill_examples (id, skill, task, input, label, created) VALUES (?, ?, ?, ?, ?, ?)', newId('se'), skill, t, input ? JSON.stringify(input) : null, label, nowIso());
  }

  addExample(skill, task, input = null, label = 'pos') {
    this.#example(skill, task, input, label);
  }

  examples(skill) {
    if (!this.store) return [];
    return this.store.all('SELECT * FROM skill_examples WHERE skill = ? ORDER BY created', skill).map((r) => ({ ...r, input: r.input ? JSON.parse(r.input) : null }));
  }

  binder(skill) { return this.store?.get("SELECT * FROM skill_binders WHERE skill = ? AND status = 'active'", skill) || null; }
  binders() {
    if (!this.store) return [];
    return this.store.all('SELECT id, skill, code_sha256, status, verification, examples, uses, created FROM skill_binders ORDER BY created')
      .map((b) => ({ ...b, verification: JSON.parse(b.verification || '{}') }));
  }

  async #runBinder(code, task) {
    const r = await this.sandbox(`${code}\nconst __out = bind(${JSON.stringify(String(task))});\nconsole.log(JSON.stringify({ out: __out === undefined ? null : __out }));`, { timeoutMs: 3000 });
    if (r.exitCode !== 0 || r.timedOut) return { error: (String(r.stderr).split('\n').find((l) => /Error/.test(l)) || r.stderr || 'failed').slice(0, 160) };
    try { return { out: JSON.parse(String(r.stdout).trim().split(/\r?\n/).at(-1)).out }; } catch { return { error: 'no JSON output' }; }
  }

  #minExamples(skill) {
    const born = /^(chain|gap|import):/.test(this.list('active').find((s) => s.name === skill)?.source || '');
    const min = this.cfg?.skills?.binderMinExamples ?? 3;
    return born ? Math.min(2, min) : min;
  }

  #maybeLearn(skill) {
    const cfg = this.cfg?.skills || {};
    if (cfg.learnBinders === false) return;
    const pos = this.examples(skill).filter((e) => e.label === 'pos').length;
    const min = this.#minExamples(skill);
    const current = this.binder(skill);
    const tried = this.store.kvGet(`binder:tried:${skill}`, 0);
    if (pos < min || pos <= tried || (current && pos < current.examples + 3)) return;
    this.store.kvSet(`binder:tried:${skill}`, pos);
    this.binderQueue = (this.binderQueue || Promise.resolve()).then(() => this.learnBinder(skill).catch(() => {}));
  }

  async learnBinder(skillName, { signal } = {}) {
    const skill = this.list('active').find((s) => s.name === skillName);
    if (!skill) throw new Error(`no active skill ${skillName}`);
    const ex = this.examples(skillName);
    const pos = ex.filter((e) => e.label === 'pos'), neg = ex.filter((e) => e.label === 'neg');
    const min = this.#minExamples(skillName);
    const fail = (reason, verification = {}) => {
      this.ledger?.append('binder.reject', { skill: skillName, reason, examples: pos.length }, 'crystallizer');
      return { admitted: false, reason, verification };
    };
    if (pos.length < min) return fail(`only ${pos.length} positive example(s); ${min} needed`);
    let method = null, code = null, spec = null, writer = null, train = pos, heldOut = null, disputed = [], loo = null;
    const firstLoo = leaveOneOut(pos, neg, skill);
    const misses = firstLoo.filter((x) => !x.ok && !x.novel);
    if (this.cfg?.skills?.binderInduction !== false && misses.length <= Math.floor(pos.length * 0.25) && pos.length - misses.length >= min) {
      const kept = pos.filter((e) => !misses.some((m) => m.task === e.task));
      const ind = induce(kept, neg, skill);
      loo = leaveOneOut(kept, neg, skill);
      if (ind.spec && loo.every((x) => x.ok || x.novel)) {
        method = 'induction'; spec = ind.spec; code = compileSpec(spec); train = kept; disputed = pos.filter((e) => !kept.includes(e));
      }
    }
    if (!code && this.router) {
      heldOut = pos.at(-1); train = pos.slice(0, -1);
      const w = await this.router.chat({
        role: 'code', privacy: 'private', json: true, temperature: 0.2, maxTokens: 1600, signal,
        messages: [
          { role: 'system', content: 'Write `function bind(task)` returning input object or null. Pure regex/string logic. Reply JSON only.' },
          { role: 'user', content: `Skill: ${skill.name}: ${skill.description} ${JSON.stringify(skill.params)}\nExamples:\n${train.map((e) => `${JSON.stringify(e.task)} -> ${JSON.stringify(e.input)}`).join('\n')}\nReturn {"code":"function bind(task) { ... }"}` },
        ],
      });
      code = normalizeCode(parseJson(w.text).code);
      method = 'model-written'; writer = w.model;
      if (!code.includes('function bind')) return fail('malformed binder proposal');
    }
    if (!code) return fail('no consistent induction rule and no model router configured');

    this.store.run("UPDATE skill_binders SET status = 'retired', updated = ? WHERE skill = ? AND status = 'active'", nowIso(), skillName);
    const id = newId('sb'), codeSha = sha256(code);
    const verification = { method, writer, spec, examples: train.length, disputed: disputed.length };
    this.store.run(
      'INSERT INTO skill_binders (id, skill, code, code_sha256, status, verification, examples, uses, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
      id, skillName, code, codeSha, 'active', JSON.stringify(verification), pos.length, nowIso(), nowIso(),
    );
    this.ledger?.append('binder.admit', { id, skill: skillName, codeSha256: codeSha, method }, 'crystallizer');
    return { admitted: true, binder: { id, skill: skillName, codeSha256: codeSha, method }, verification };
  }

  rejectRoute(skill, task, binderId = null, reason = 'critic rejected') {
    const t = String(task).slice(0, 3000);
    this.store.run("DELETE FROM skill_examples WHERE skill = ? AND task = ? AND label = 'pos'", skill, t);
    this.#example(skill, t, null, 'neg');
    const c = contested(this.examples(skill).filter((e) => e.label === 'pos'), t);
    for (const e of c.examples) this.store.run("UPDATE skill_examples SET label = 'disputed' WHERE id = ?", e.id);
    if (binderId) this.retireBinder(skill, reason);
  }

  retireBinder(skill, reason = 'operator') {
    const ok = this.store.run("UPDATE skill_binders SET status = 'retired', updated = ? WHERE skill = ? AND status = 'active'", nowIso(), skill).changes > 0;
    if (ok) this.ledger?.append('binder.retire', { skill, reason }, 'crystallizer');
    return ok;
  }

  correctAnswer(v, final, { agentId = null, missionId = null } = {}) {
    if (!v?.agree || v.agentAnswer == null || typeof v.skillOut !== 'number') return null;
    const n = Number(v.skillOut.toPrecision(12));
    if (nearAnswer(v.skillOut, v.agentAnswer)) {
      if (Math.abs(v.skillOut - v.agentAnswer) <= Math.max(0.01, Math.abs(v.agentAnswer) * 0.002)) return null;
      this.ledger?.append('skill.correct', { skill: v.skill || null, agentId, missionId, first: v.agentAnswer, corrected: n }, 'crystallizer');
      return `**Answer: ${n}**\n\nExact result from skill_${v.skill}.\n\n---\n${final}`;
    }
    return null;
  }

  static answerText(skill, input, out, privacy = 'normal') {
    const shown = typeof out === 'number' ? String(Number(out.toPrecision(12))) : typeof out === 'string' ? out : `\n\n\`\`\`json\n${JSON.stringify(out, null, 2)}\n\`\`\``;
    const inp = privacy === 'normal' ? ` on input \`${JSON.stringify(input)}\`` : '';
    if (skill.chain) return `**Answer: ${shown}**\n\nComputed by verified chain: ${skill.chain.map((s) => `\`skill_${s.skill}\``).join(' -> ')}${inp}.`;
    return `**Answer: ${shown}**\n\nComputed by crystallized skill \`skill_${skill.name}\` (${skill.description}; sha256 ${skill.code_sha256.slice(0, 12)})${inp}.`;
  }

  retire(name, reason = 'operator') {
    const ok = this.store.run("UPDATE skills SET status = 'retired', updated = ? WHERE name = ? AND status = 'active'", nowIso(), name).changes > 0;
    if (ok) { this.tools?.tools?.delete(`skill_${name}`); this.ledger?.append('skill.retire', { name, reason }, 'operator'); }
    return ok;
  }

  lineage() {
    if (!this.store) return { nodes: [], edges: [] };
    const entries = this.store.all("SELECT seq, ts, kind, data, hash FROM ledger WHERE kind IN ('skill.admit','skill.gap_learned','skill.compose','skill.import','skill.adopt','skill.export','skill.retire','skill.import_reject','mesh.skill_out') ORDER BY seq")
      .map((r) => ({ ...r, data: JSON.parse(r.data) }));
    const skills = this.list();
    const nodes = new Map(skills.map((s) => [s.name, { id: s.name, kind: String(s.source).split(':')[0], status: s.status, uses: s.uses, description: s.description, events: [] }]));
    const edges = [];
    for (const e of entries) {
      const d = e.data;
      if (e.kind === 'skill.gap_learned' && nodes.has(d.parent)) edges.push({ from: d.parent, to: d.skill, kind: 'learned', seq: e.seq });
      if (e.kind === 'skill.compose') for (const step of new Set(String(d.signature).split(' > ').map((x) => x.split('(')[0]))) if (nodes.has(step)) edges.push({ from: step, to: d.name, kind: 'composed', seq: e.seq });
    }
    return { nodes: [...nodes.values()], edges };
  }

  catalog() {
    return this.list('active').map((s) => ({
      name: s.name, description: s.description, params: s.params, code_sha256: s.code_sha256,
      method: s.verification?.method || null, rows: (s.verification?.rows || []).length, uses: s.uses, origin: String(s.source).split(':')[0],
    }));
  }

  #dependencies(skill, pool, seen = new Set()) {
    const out = [];
    for (const m of String(skill.code).matchAll(/\bskill_([a-z][a-z0-9_]{2,39})\b/g)) {
      const dep = pool.find((s) => s.name === m[1]);
      if (!dep || seen.has(dep.name) || dep.name === skill.name) continue;
      seen.add(dep.name);
      out.push(...this.#dependencies(dep, pool, seen), dep);
    }
    return out;
  }

  exportSkill(name, identity, { examples = true } = {}) {
    const active = this.list('active');
    const top = active.find((s) => s.name === name);
    if (!top) throw new Error(`no active skill ${name}`);
    const bundle = [...this.#dependencies(top, active), top];
    const admission = (s) => {
      const e = this.store.all("SELECT * FROM ledger WHERE kind IN ('skill.admit', 'skill.compose', 'skill.adopt') ORDER BY seq DESC")
        .map((r) => ({ ...r, data: JSON.parse(r.data) })).find((r) => r.data.name === s.name && r.data.codeSha256 === s.code_sha256);
      return e ? { seq: e.seq, ts: e.ts, kind: e.kind, actor: e.actor, data: e.data, prev: e.prev, hash: e.hash, sig: e.sig, signer: e.signer } : null;
    };
    const skills = bundle.map((s) => ({
      name: s.name, description: s.description, params: s.params, code: s.code, code_sha256: s.code_sha256, source: s.source,
      verification: { method: s.verification?.method, answerKey: s.verification?.answerKey, inputs: s.verification?.inputs, rows: (s.verification?.rows || []).slice(0, 12) },
      admission: admission(s),
    }));
    const ex = examples ? Object.fromEntries(bundle.map((s) => [s.name, this.examples(s.name).filter((e) => e.label === 'pos' && e.input).slice(-24).map((e) => ({ task: e.task, input: e.input }))])) : {};
    const plasmid = buildPlasmid(`skill:${name}`, { 'skills.json': skills, 'examples.json': ex, 'provenance.json': { agency: this.cfg?.name || null, exported: nowIso(), top: name } }, identity);
    this.ledger?.append('skill.export', { name, skills: bundle.map((s) => s.name), strandSha: plasmid.strandSha }, 'crystallizer');
    return { skill: name, skills: bundle.map((s) => s.name), plasmid };
  }

  async importSkill(plasmid, { trustSigner = null } = {}) {
    const fail = (reason) => { this.ledger?.append('skill.import_reject', { label: plasmid?.label || null, signer: plasmid?.signer || null, reason }, 'crystallizer'); return { imported: false, reason }; };
    let opened;
    try { opened = openPlasmid(plasmid, verifyWith); } catch (e) { return fail(e.message); }
    if (!plasmid.sig || !plasmid.signer) return fail('plasmid is not signed');
    if (trustSigner && plasmid.signer !== trustSigner) return fail('signer is not the trusted peer');
    if (!String(opened.label).startsWith('skill:')) return fail('not a skill plasmid');
    const json = (n) => { try { return JSON.parse(opened.parts[n]?.toString('utf8') || 'null'); } catch { return null; } };
    const skills = json('skills.json'), examples = json('examples.json') || {};
    if (!Array.isArray(skills) || !skills.length || skills.length > 8) return fail('skills.json missing or malformed');
    const local = this.list(), lib = this.list('active'), rows = [];
    for (const s of skills) {
      if (!NAME.test(String(s.name)) || typeof s.code !== 'string' || !s.params) return fail(`skill ${s.name}: malformed`);
      if (sha256(s.code) !== s.code_sha256) return fail(`skill ${s.name}: code hash mismatch`);
      const a = s.admission;
      if (!a || a.signer !== plasmid.signer || Ledger.entryHash(a) !== a.hash || !verifyWith(a.signer, a.hash, a.sig) || a.data?.codeSha256 !== s.code_sha256) return fail(`skill ${s.name}: invalid admission entry`);
      const mine = local.find((x) => x.name === s.name);
      if (mine && mine.code_sha256 !== s.code_sha256) return fail(`skill ${s.name}: collision`);
      if (mine) { rows.push({ name: s.name, owned: mine.status }); lib.push(mine); continue; }
      const vr = s.verification?.rows || [];
      if (vr.length < 2) return fail(`skill ${s.name}: fewer than 2 verification rows`);
      for (const r of vr) {
        const run = await this.#run(s.code, r.input, lib.filter((x) => x.name !== s.name));
        if (run.error || !sameOutput(run.out, r.out)) return fail(`skill ${s.name}: failed verification row`);
      }
      const ex = (examples[s.name] || []).filter((e) => e && typeof e.task === 'string' && e.input);
      const bad = ex.find((e) => groundingProblem(e.input, s.params, e.task));
      if (bad) return fail(`skill ${s.name}: ungrounded example`);
      rows.push({ name: s.name, skill: s, examples: ex });
      lib.push({ ...s, status: 'probation' });
    }
    const fresh = rows.filter((r) => r.skill);
    if (!fresh.length) return { imported: true, reason: 'already owned', skills: rows.map((r) => ({ name: r.name, status: r.owned })) };
    const signer = String(plasmid.signer).slice(0, 12);
    for (const r of fresh) {
      const s = r.skill, id = newId('sk');
      const verification = { method: `imported from ${signer}`, inputs: s.verification.rows.length, rows: s.verification.rows, imported: { signer: plasmid.signer, strandSha: plasmid.strandSha, admission: s.admission.hash }, trials: { agree: 0, refuted: 0, inconclusive: 0 } };
      this.store.run(
        'INSERT INTO skills (id, name, description, params, code, code_sha256, status, source, verification, uses, failures, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)',
        id, s.name, String(s.description).slice(0, 300), JSON.stringify(s.params), s.code, s.code_sha256, 'probation', `import:${signer}`, JSON.stringify(verification), nowIso(), nowIso(),
      );
      for (const e of r.examples.slice(0, 24)) this.#example(s.name, e.task, e.input, 'pos');
    }
    this.ledger?.append('skill.import', { skills: fresh.map((r) => r.name), signer: plasmid.signer }, 'crystallizer');
    return { imported: true, skills: rows.map((r) => ({ name: r.name, status: r.owned || 'probation' })) };
  }

  async #probationTrial(text) {
    const probation = this.list('probation');
    if (!probation.length) return null;
    const lib = [...this.list('active'), ...probation];
    for (const s of probation) {
      const pos = this.examples(s.name).filter((e) => e.label === 'pos' && e.input);
      if (!pos.length || novelWording(pos, text).length) continue;
      const ind = induce(pos, [], s);
      const input = ind.spec ? applySpec(ind.spec, text) : null;
      if (!input || bindingProblem(input, s, text)) continue;
      const run = await this.#run(s.code, input, lib.filter((x) => x.name !== s.name));
      if (run.error || typeof run.out !== 'number') continue;
      return { skill: s.name, input, out: run.out, probation: true, reason: 'imported skill on probation' };
    }
    return null;
  }

  async #trialVerdict(shadow, task, final, { agentId = null, missionId = null } = {}) {
    const s = this.list('probation').find((x) => x.name === shadow.skill);
    if (!s || !final) return null;
    const j = await this.#judge(task, shadow.out, final, this.agentAnswer, agentId);
    const v = s.verification;
    v.trials ??= { agree: 0, refuted: 0, inconclusive: 0 };
    v.trials[j.agree === true ? 'agree' : j.agree === false ? 'refuted' : 'inconclusive']++;
    this.ledger?.append('skill.trial', { skill: s.name, agentId, missionId, ...j }, 'crystallizer');
    let status = 'probation';
    if (j.agree === false && j.corroborated != null) status = 'rejected';
    else if (v.trials.agree >= (this.cfg?.skills?.importTrust ?? 2)) status = 'active';
    this.store.run('UPDATE skills SET status = ?, verification = ?, updated = ? WHERE id = ?', status, JSON.stringify(v), nowIso(), s.id);
    if (status === 'active') this.#register(this.list('active').find((x) => x.id === s.id));
    return { ...j, trial: true, status };
  }

  stats() {
    const active = this.list('active');
    const uses = active.reduce((s, k) => s + k.uses, 0);
    const calls = this.store?.get("SELECT COUNT(*) AS n FROM ledger WHERE kind = 'tool.call'")?.n || 0;
    const routes = this.store?.all("SELECT ts, data FROM ledger WHERE kind = 'skill.route' ORDER BY seq").map((r) => ({ ts: r.ts, ...JSON.parse(r.data) })) || [];
    const misses = this.store?.get("SELECT COUNT(*) AS n FROM ledger WHERE kind = 'skill.route_miss'")?.n || 0;
    return {
      active: active.length, retired: this.list('retired').length, uses, failures: active.reduce((s, k) => s + k.failures, 0),
      modelCallsAvoided: uses, toolCalls: calls, routed: routes.length, zeroCall: routes.filter((r) => r.spent === 0).length,
      binders: this.binders().filter((b) => b.status === 'active').length,
      examples: this.store?.get('SELECT COUNT(*) AS n FROM skill_examples')?.n || 0,
      routeMisses: misses,
    };
  }

  // ---- Local Markdown SKILL.md management (for LOCAL_SKILL_* tools) ----
  localSkillsRoot() {
    return this.skillsDir || path.resolve(process.cwd(), 'skills');
  }

  listLocalSkills() {
    const root = this.localSkillsRoot();
    const out = [];
    if (!fs.existsSync(root)) return out;
    const walk = (dir, group) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(p, group ? `${group}/${ent.name}` : ent.name);
        } else if (ent.name.endsWith('.md')) {
          const text = fs.readFileSync(p, 'utf8');
          const parsed = parseSkillFrontmatter(text);
          const slug = ent.name === 'SKILL.md' ? path.basename(dir) : path.basename(ent.name, '.md');
          const disabled = this.store?.kvGet(`local_skill:disabled:${slug}`, false) || false;
          out.push({
            slug,
            group: group || 'root',
            path: p,
            name: parsed.frontmatter.name || slug,
            description: parsed.frontmatter.description || '',
            validFrontmatter: parsed.valid,
            enabled: !disabled,
          });
        }
      }
    };
    walk(root, '');
    return out;
  }

  readLocalSkill(nameOrSlug) {
    const found = this.listLocalSkills().find((s) => s.slug === nameOrSlug || s.name === nameOrSlug);
    if (!found) return null;
    const content = fs.readFileSync(found.path, 'utf8');
    return { ...found, ...parseSkillFrontmatter(content), content };
  }

  createLocalSkill({ name, description, triggers = [], steps = [], body = '', group = 'local' }) {
    const slug = String(name || '').toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
    if (!slug) throw new Error('skill name is required');
    const dir = path.join(this.localSkillsRoot(), group);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${slug}.md`);
    const trigYaml = triggers.length ? `triggers:\n${triggers.map((t) => `  - ${JSON.stringify(t)}`).join('\n')}` : 'triggers:\n  - "manual"';
    const stepsYaml = steps.length ? `\nsteps:\n${steps.map((s) => `  - ${JSON.stringify(s)}`).join('\n')}` : '';
    const md = `---\nname: ${slug}\ndescription: ${JSON.stringify(String(description || slug))}\n${trigYaml}${stepsYaml}\n---\n\n# ${slug}\n\n${body || description || ''}\n`;
    fs.writeFileSync(file, md, 'utf8');
    return this.readLocalSkill(slug);
  }
}
