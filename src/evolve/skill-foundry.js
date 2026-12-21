// Skill Foundry & Show-Once Recorder:
// Records multi-step user/agent demonstrations, automatically masks sensitive fields
// (passwords, API keys, tokens, cards, SSNs, secrets) into parameterized {{field}} placeholders,
// and compiles recordings into replayable parameterized skills & SKILL.md manifests.
// Imports runSandboxedJs solely from ../core/sandbox-js.js (M1).
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso, sha256 } from '../core/util.js';
import { runSandboxedJs } from '../core/sandbox-js.js';

const SENSITIVE_KEY_RE = /^(password|passwd|passcode|pin|secret|token|api[_-]?key|auth|card|cvv|ssn|iban|credential|private[_-]?key)$/i;
const SENSITIVE_VAL_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/;

export function maskSensitiveValue(key, value) {
  if (typeof value === 'string') {
    if (SENSITIVE_KEY_RE.test(String(key)) || SENSITIVE_VAL_RE.test(value)) {
      const param = String(key).toLowerCase().replace(/[^a-z0-9_]/g, '_') || 'secret';
      return { masked: true, placeholder: `{{${param}}}`, param, sensitive: true };
    }
  }
  return { masked: false, value };
}

export function sanitizeRecordedArgs(args = {}, paramMap = new Map()) {
  if (!args || typeof args !== 'object') return args;
  if (Array.isArray(args)) return args.map((v, i) => sanitizeRecordedArgs(v, paramMap));
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (v && typeof v === 'object') {
      out[k] = sanitizeRecordedArgs(v, paramMap);
    } else {
      const res = maskSensitiveValue(k, v);
      if (res.masked) {
        out[k] = res.placeholder;
        paramMap.set(res.param, { type: 'string', sensitive: true, description: `Sensitive parameter for ${k}` });
      } else {
        out[k] = v;
      }
    }
  }
  return out;
}

export class SkillFoundry {
  constructor({ store = null, crystallizer = null, ledger = null, bus = null, sandbox = runSandboxedJs } = {}) {
    this.store = store;
    this.crystallizer = crystallizer;
    this.ledger = ledger;
    this.bus = bus;
    this.sandbox = sandbox;
    this.activeRecordings = new Map();
  }

  startRecording({ name, description = '', agentId = null } = {}) {
    if (!name) throw new Error('recording name is required');
    const id = newId('rec');
    const created = nowIso();
    const rec = { id, name, description, agentId, steps: [], params: new Map(), status: 'recording', skillName: null, created };
    this.activeRecordings.set(id, rec);
    this.store?.run(
      'INSERT INTO skill_recordings (id, name, steps_json, status, skill_name, created) VALUES (?, ?, ?, ?, ?, ?)',
      id, name, '[]', 'recording', null, created,
    );
    this.bus?.publish('foundry.recording_start', { id, name });
    return { id, name, status: 'recording', created };
  }

  recordStep(recordingId, step = {}) {
    const rec = this.activeRecordings.get(recordingId) || this.#loadRecording(recordingId);
    if (!rec) throw new Error(`recording ${recordingId} not found`);
    if (rec.status !== 'recording') throw new Error(`recording ${recordingId} is already ${rec.status}`);

    const maskedArgs = sanitizeRecordedArgs(step.args || {}, rec.params);
    const cleanStep = {
      index: rec.steps.length + 1,
      kind: step.kind || (step.tool ? 'tool' : 'action'),
      tool: step.tool || null,
      action: step.action || null,
      args: maskedArgs,
      expected: step.expected ?? null,
      note: step.note ? String(step.note).slice(0, 300) : null,
      ts: nowIso(),
    };
    rec.steps.push(cleanStep);
    this.store?.run('UPDATE skill_recordings SET steps_json = ? WHERE id = ?', JSON.stringify(rec.steps), recordingId);
    return cleanStep;
  }

  stopRecording(recordingId) {
    const rec = this.activeRecordings.get(recordingId) || this.#loadRecording(recordingId);
    if (!rec) throw new Error(`recording ${recordingId} not found`);
    rec.status = 'stopped';
    this.store?.run('UPDATE skill_recordings SET status = ? WHERE id = ?', 'stopped', recordingId);
    return { id: rec.id, name: rec.name, status: rec.status, steps: rec.steps, params: Object.fromEntries(rec.params) };
  }

  #loadRecording(id) {
    if (!this.store) return null;
    const row = this.store.get('SELECT * FROM skill_recordings WHERE id = ?', id);
    if (!row) return null;
    const steps = JSON.parse(row.steps_json || '[]');
    const params = new Map();
    for (const s of steps) sanitizeRecordedArgs(s.args || {}, params);
    const rec = { id: row.id, name: row.name, description: '', steps, params, status: row.status, skillName: row.skill_name, created: row.created };
    this.activeRecordings.set(id, rec);
    return rec;
  }

  listRecordings() {
    if (!this.store) return [...this.activeRecordings.values()];
    return this.store.all('SELECT * FROM skill_recordings ORDER BY created DESC LIMIT 100').map((r) => ({
      ...r,
      steps: JSON.parse(r.steps_json || '[]'),
    }));
  }

  /**
   * Compile a Show-Once recording into a deterministic parameterized JS skill (`function main(input)`),
   * verify it in the sandbox, and optionally admit it into Crystallizer.
   */
  async compileRecording(recordingId, { skillName = null, description = null, extraParams = {}, admit = true } = {}) {
    const rec = this.activeRecordings.get(recordingId) || this.#loadRecording(recordingId);
    if (!rec) throw new Error(`recording ${recordingId} not found`);
    if (!rec.steps.length) throw new Error(`recording ${recordingId} has no recorded steps`);

    const name = String(skillName || rec.name).toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^[^a-z]+/, 'sk_');
    const properties = {};
    for (const [k, meta] of rec.params.entries()) {
      properties[k] = { type: meta.type || 'string', description: meta.description || k };
    }
    for (const [k, meta] of Object.entries(extraParams)) {
      properties[k] = meta;
    }
    const params = { type: 'object', properties, required: Object.keys(properties) };
    const templateSteps = rec.steps.map((s) => ({ kind: s.kind, tool: s.tool, action: s.action, args: s.args }));

    // Generate pure deterministic JS function that resolves {{param}} placeholders from input
    const code = [
      'function main(input) {',
      '  const inp = input && typeof input === "object" ? input : {};',
      `  const TEMPLATE = ${JSON.stringify(templateSteps)};`,
      '  function resolve(val) {',
      '    if (typeof val === "string") {',
      '      return val.replace(/\\{\\{([a-zA-Z0-9_]+)\\}\\}/g, (_, k) => (k in inp ? String(inp[k]) : ""));',
      '    }',
      '    if (Array.isArray(val)) return val.map(resolve);',
      '    if (val && typeof val === "object") {',
      '      const out = {};',
      '      for (const [k, v] of Object.entries(val)) out[k] = resolve(v);',
      '      return out;',
      '    }',
      '    return val;',
      '  }',
      '  return TEMPLATE.map((st, idx) => ({ step: idx + 1, kind: st.kind, tool: st.tool, action: st.action, args: resolve(st.args) }));',
      '}',
    ].join('\n');

    // Verify in sandbox with sample placeholder input
    const sampleInput = Object.fromEntries(Object.keys(properties).map((k) => [k, `sample_${k}`]));
    const check = await this.sandbox(
      `${code}\nconst res = main(${JSON.stringify(sampleInput)});\nconsole.log(JSON.stringify({ ok: Array.isArray(res) && res.length === ${templateSteps.length}, res }));`,
      { timeoutMs: 5000 },
    );
    if (check.exitCode !== 0 || check.timedOut) {
      throw new Error(`compiled Show-Once skill failed sandbox verification: ${check.stderr}`);
    }

    const desc = description || `Show-Once recorded skill for ${rec.name} (${rec.steps.length} steps)`;
    let admitted = null;
    if (admit && this.crystallizer) {
      admitted = await this.crystallizer.admitDirect({
        name,
        description: desc,
        params,
        code,
        source: `show_once:${recordingId}`,
        verification: { method: 'show_once_sandbox', inputs: 1, rows: [{ input: sampleInput, out: JSON.parse(check.stdout.trim()).res }] },
      });
    }

    rec.status = 'compiled';
    rec.skillName = name;
    this.store?.run('UPDATE skill_recordings SET status = ?, skill_name = ? WHERE id = ?', 'compiled', name, recordingId);
    this.ledger?.append('foundry.compile', { recordingId, skillName: name, steps: rec.steps.length, codeSha256: sha256(code) }, 'foundry');
    this.bus?.publish('foundry.compile', { recordingId, skillName: name });
    return { recordingId, name, description: desc, params, code, codeSha256: sha256(code), admitted };
  }
}

/**
 * Register M2 Local Skill, Show-Once Foundry, and Credit Media tools into an arbitrary tool registry.
 */
export function registerSkillTools(registry, deps = {}) {
  if (!registry || typeof registry.register !== 'function') return [];
  const crystallizer = deps.crystallizer || null;
  const foundry = deps.skillFoundry || deps.foundry || null;
  const store = deps.store || null;
  const registered = [];

  const reg = (def) => {
    registry.register(def);
    registered.push(def.name);
  };

  // LOCAL_SKILL_* tools
  reg({
    name: 'list_local_skills',
    description: 'List local SKILL.md files and crystallized skills.',
    risk: 'safe',
    params: { type: 'object', properties: {}, required: [] },
    run: async () => ({
      local: crystallizer ? crystallizer.listLocalSkills() : [],
      crystallized: crystallizer ? crystallizer.list('active').map((s) => ({ name: s.name, description: s.description, uses: s.uses })) : [],
    }),
  });

  reg({
    name: 'read_local_skill',
    description: 'Read a local SKILL.md file or crystallized skill by name.',
    risk: 'safe',
    params: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    run: async ({ name }) => {
      if (!crystallizer) throw new Error('crystallizer unavailable');
      const local = crystallizer.readLocalSkill(name);
      if (local) return local;
      const dbSkill = crystallizer.list().find((s) => s.name === name);
      if (!dbSkill) throw new Error(`skill "${name}" not found`);
      return dbSkill;
    },
  });

  reg({
    name: 'create_skill',
    description: 'Create a new local SKILL.md workflow file with validated YAML frontmatter.',
    risk: 'safe',
    params: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        triggers: { type: 'array' },
        steps: { type: 'array' },
        body: { type: 'string' },
      },
      required: ['name', 'description'],
    },
    run: async (args) => {
      if (!crystallizer) throw new Error('crystallizer unavailable');
      return crystallizer.createLocalSkill(args);
    },
  });

  reg({
    name: 'revise_skill',
    description: 'Revise an existing local SKILL.md workflow file.',
    risk: 'safe',
    params: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        triggers: { type: 'array' },
        steps: { type: 'array' },
        body: { type: 'string' },
      },
      required: ['name'],
    },
    run: async (args) => {
      if (!crystallizer) throw new Error('crystallizer unavailable');
      const existing = crystallizer.readLocalSkill(args.name);
      if (!existing) throw new Error(`skill "${args.name}" not found`);
      return crystallizer.createLocalSkill({
        name: existing.slug,
        description: args.description || existing.description,
        triggers: args.triggers || existing.frontmatter.triggers || ['manual'],
        steps: args.steps || existing.frontmatter.steps || [],
        body: args.body || existing.body,
        group: existing.group === 'root' ? 'local' : existing.group,
      });
    },
  });

  reg({
    name: 'install_local_skill',
    description: 'Install a local skill from markdown or JSON plasmid.',
    risk: 'safe',
    params: {
      type: 'object',
      properties: { name: { type: 'string' }, content: { type: 'string' }, description: { type: 'string' } },
      required: ['name', 'content'],
    },
    run: async ({ name, content, description }) => {
      if (!crystallizer) throw new Error('crystallizer unavailable');
      const dir = path.join(crystallizer.localSkillsRoot(), 'installed');
      fs.mkdirSync(dir, { recursive: true });
      const slug = String(name).toLowerCase().replace(/[^a-z0-9_-]/g, '-');
      const text = /^---/.test(String(content)) ? content : `---\nname: ${slug}\ndescription: ${JSON.stringify(description || slug)}\ntriggers:\n  - manual\n---\n\n${content}\n`;
      fs.writeFileSync(path.join(dir, `${slug}.md`), text, 'utf8');
      return crystallizer.readLocalSkill(slug);
    },
  });

  reg({
    name: 'set_skill_enabled',
    description: 'Enable or disable a local skill by name.',
    risk: 'safe',
    params: { type: 'object', properties: { name: { type: 'string' }, enabled: { type: 'boolean' } }, required: ['name', 'enabled'] },
    run: async ({ name, enabled }) => {
      store?.kvSet(`local_skill:disabled:${name}`, !enabled);
      if (!enabled && crystallizer) crystallizer.retire(name, 'disabled via tool');
      return { name, enabled: Boolean(enabled) };
    },
  });

  reg({
    name: 'uninstall_skill',
    description: 'Uninstall a user-created local skill file.',
    risk: 'safe',
    params: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    run: async ({ name }) => {
      if (!crystallizer) throw new Error('crystallizer unavailable');
      const existing = crystallizer.readLocalSkill(name);
      if (!existing) return { removed: false, reason: 'not found' };
      if (!['local', 'installed'].includes(existing.group)) {
        throw new Error(`cannot uninstall built-in skill in group "${existing.group}"`);
      }
      fs.unlinkSync(existing.path);
      return { removed: true, name };
    },
  });

  // Show-Once Foundry tools
  if (foundry) {
    reg({
      name: 'show_once_start',
      description: 'Start a Show-Once recording session to capture multi-step demonstrations into a parameterized skill.',
      risk: 'safe',
      params: { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' } }, required: ['name'] },
      run: async (args) => foundry.startRecording(args),
    });
    reg({
      name: 'show_once_record',
      description: 'Record one step in an active Show-Once recording (automatically masks sensitive fields).',
      risk: 'safe',
      params: { type: 'object', properties: { recordingId: { type: 'string' }, tool: { type: 'string' }, action: { type: 'string' }, args: { type: 'object' } }, required: ['recordingId'] },
      run: async ({ recordingId, ...step }) => foundry.recordStep(recordingId, step),
    });
    reg({
      name: 'show_once_compile',
      description: 'Compile a Show-Once recording into a verified executable skill.',
      risk: 'safe',
      params: { type: 'object', properties: { recordingId: { type: 'string' }, skillName: { type: 'string' }, admit: { type: 'boolean' } }, required: ['recordingId'] },
      run: async ({ recordingId, ...opts }) => foundry.compileRecording(recordingId, opts),
    });
  }

  return registered;
}
