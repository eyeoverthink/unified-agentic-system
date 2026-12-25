// Unified tool catalog with JSON-schema-lite validation, per-agent allowlists,
// SafetyFloors preflight, single-use signed approval writs, >6 KB spill-to-disk,
// evidence seals, and <untrusted> Sentinel quarantine.
import fs from 'node:fs';
import path from 'node:path';
import { sha256, errorMessage, withTimeout } from '../core/util.js';
import { wrapUntrusted } from '../guard/sentinel.js';
import { SafetyFloors } from '../guard/safety-floors.js';

const MAX_INLINE = 6000;

/**
 * Validate args against a JSON-schema subset:
 * type, properties, required, enum, minimum, maximum, minLength, maxLength, items, maxItems, additionalProperties.
 */
export function validateArgs(schema, value, at = 'args') {
  if (!schema) return [];
  const errs = [];
  const t = schema.type;
  const typeOf = (v) => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);
  if (t) {
    const actual = typeOf(value);
    const matches = (ty) => (
      ty === 'integer'
        ? Number.isInteger(value)
        : ty === 'number'
          ? typeof value === 'number' && Number.isFinite(value)
          : actual === ty
    );
    const ok = Array.isArray(t) ? t.some(matches) : matches(t);
    if (!ok) return [`${at} must be ${Array.isArray(t) ? t.join('|') : t} (got ${actual})`];
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errs.push(`${at} must be one of ${schema.enum.join(', ')}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errs.push(`${at} shorter than ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errs.push(`${at} longer than ${schema.maxLength}`);
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${at} < ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errs.push(`${at} > ${schema.maximum}`);
  }
  if (t === 'object' && value && typeof value === 'object') {
    for (const req of schema.required || []) {
      if (value[req] === undefined) errs.push(`${at}.${req} is required`);
    }
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      if (value[k] !== undefined) errs.push(...validateArgs(sub, value[k], `${at}.${k}`));
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) {
        if (!(k in (schema.properties || {}))) errs.push(`${at}.${k} is not allowed`);
      }
    }
  }
  if (t === 'array' && Array.isArray(value)) {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errs.push(`${at} has more than ${schema.maxItems} items`);
    }
    if (schema.items) {
      value.forEach((v, i) => errs.push(...validateArgs(schema.items, v, `${at}[${i}]`)));
    }
  }
  return errs;
}

export class ToolRegistry {
  constructor({
    cfg,
    approvals = null,
    ledger = null,
    tracer = null,
    bus = null,
    safetyFloors = null,
    membrane = null,
    policy = null,
  } = {}) {
    this.cfg = cfg || { home: path.join(process.cwd(), 'data'), limits: { toolTimeoutMs: 30000 }, security: { approvalTools: [] } };
    this.approvals = approvals;
    this.ledger = ledger;
    this.tracer = tracer;
    this.bus = bus;
    this.safetyFloors = safetyFloors || new SafetyFloors();
    this.membrane = membrane;
    this.policy = policy;
    this.tools = new Map();
    this.spillDir = path.join(this.cfg.home || path.join(process.cwd(), 'data'), 'spill');
    fs.mkdirSync(this.spillDir, { recursive: true });
  }

  /**
   * Register a tool definition:
   * { name, description, params, risk: 'safe'|'approval', untrusted?: bool, egress?: bool, category?, meta?, timeoutMs?, run(args, ctx) }
   */
  register(def) {
    if (!def || typeof def.name !== 'string' || !/^[a-z][a-z0-9_.-]{1,64}$/.test(def.name)) {
      throw new Error(`invalid tool name ${def?.name}`);
    }
    if (typeof def.run !== 'function') throw new Error(`tool ${def.name} has no run()`);
    const approvalList = this.cfg?.security?.approvalTools || [];
    const risk = approvalList.includes(def.name) ? 'approval' : (def.risk || 'safe');
    this.tools.set(def.name, {
      ...def,
      risk,
      params: def.params || { type: 'object', properties: {} },
    });
    return this;
  }

  has(name) { return this.tools.has(name); }
  get(name) { return this.tools.get(name); }
  names() { return [...this.tools.keys()]; }

  /** Tools visible to an agent: its allowlist ('*' = all). */
  forAgent(allow) {
    const all = [...this.tools.values()];
    if (!allow || allow.includes('*')) return all;
    return all.filter((t) => allow.includes(t.name));
  }

  describe(list) {
    return list.map((t) => {
      const props = Object.entries(t.params?.properties || {}).map(([k, v]) => {
        const opt = (t.params?.required || []).includes(k) ? '' : '?';
        const en = v.enum ? `(${v.enum.join('|')})` : '';
        return `${k}${opt}: ${v.type || 'any'}${en}`;
      });
      return `- ${t.name}(${props.join(', ')})${t.risk === 'approval' ? ' [needs human approval]' : ''}: ${t.description}`;
    }).join('\n');
  }

  catalog() {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      description: t.description,
      risk: t.risk,
      category: t.category || 'general',
      params: t.params,
      untrusted: Boolean(t.untrusted),
      egress: Boolean(t.egress),
      meta: t.meta || undefined,
    }));
  }

  #bound(text) {
    const s = String(text ?? '');
    if (Buffer.byteLength(s, 'utf8') <= MAX_INLINE && s.length <= MAX_INLINE) {
      return { text: s, spilled: null };
    }
    const hash = sha256(s);
    const file = path.join(this.spillDir, `${hash.slice(0, 24)}.txt`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, s, 'utf8');
    const head = s.slice(0, Math.floor(MAX_INLINE * 0.7));
    const tail = s.slice(-Math.floor(MAX_INLINE * 0.25));
    const omitted = Math.max(0, s.length - head.length - tail.length);
    return {
      text: `${head}\n…[${omitted} chars spilled to spill/${path.basename(file)} sha256=${hash.slice(0, 16)}]…\n${tail}`,
      spilled: file,
    };
  }

  /**
   * Execute a tool call with schema validation, allowlist, egress guard, SafetyFloors,
   * signed single-use approval writs, >6 KB spill-to-disk, evidence seal, and <untrusted> quarantine.
   */
  async call(name, args = {}, ctx = {}) {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        ok: false,
        tool: name,
        output: `Unknown tool "${name}". Available: ${[...this.tools.keys()].join(', ')}`,
        evidence: { executed: false },
      };
    }

    if (ctx.allow && !ctx.allow.includes('*') && !ctx.allow.includes(name)) {
      return {
        ok: false,
        tool: name,
        output: `Tool "${name}" is not in this agent's allowlist.`,
        evidence: { executed: false },
      };
    }

    const safeArgs = args ?? {};
    const errs = validateArgs(tool.params, safeArgs);
    if (errs.length) {
      return {
        ok: false,
        tool: name,
        output: `Invalid arguments: ${errs.join('; ')}`,
        evidence: { executed: false },
      };
    }

    // Egress guard for private / sealed modes
    if (tool.egress && ctx.privacy === 'private') {
      this.ledger?.append('membrane.egress_blocked', { tool: name, agentId: ctx.agentId, missionId: ctx.missionId, mode: 'private' }, ctx.agentId || 'agency');
      this.bus?.publish('membrane.egress_blocked', { tool: name, agentId: ctx.agentId, mode: 'private' });
      return {
        ok: false,
        tool: name,
        output: `Tool "${name}" sends data off this machine and is disabled for private work.`,
        evidence: { executed: false },
      };
    }
    if (tool.egress && ctx.privacy === 'sealed' && this.membrane) {
      const spans = await this.membrane.spans(JSON.stringify(safeArgs), { useNer: false });
      if (spans.length) {
        const types = [...new Set(spans.map((s) => s.type))];
        this.ledger?.append('membrane.egress_blocked', {
          tool: name,
          agentId: ctx.agentId,
          missionId: ctx.missionId,
          mode: 'sealed',
          withheld: types,
          tags: spans.map((s) => this.membrane.tag(s.value)),
        }, ctx.agentId || 'agency');
        this.bus?.publish('membrane.egress_blocked', { tool: name, agentId: ctx.agentId, mode: 'sealed', withheld: types.length });
        return {
          ok: false,
          tool: name,
          output: `Tool "${name}" blocked: arguments contain ${spans.length} sensitive value(s) (${types.join(', ')}).`,
          evidence: { executed: false },
        };
      }
    }

    // SafetyFloors preflight (before consuming any writ; repeatGuard always runs without writ bypass)
    const floor = this.safetyFloors
      ? this.safetyFloors.evaluate({
        tool: name,
        args: safeArgs,
        history: ctx.history || [],
        writVerified: false,
      })
      : { allow: true, requireApproval: false, reason: 'ok', riskClass: 'none' };

    if (!floor.allow && floor.riskClass === 'repeat_loop') {
      this.ledger?.append('safety.repeat_guard', { tool: name, agentId: ctx.agentId, reason: floor.reason }, ctx.agentId || 'agency');
      return {
        ok: false,
        tool: name,
        riskClass: floor.riskClass,
        output: floor.reason,
        evidence: { executed: false },
      };
    }

    // Determine whether this invocation needs a signed approval writ
    const policyAuto = this.policy?.checkToolAutoApprove
      ? this.policy.checkToolAutoApprove(name, ctx.permissionMode)
      : { autoApprove: false };
    const floorNeedsWrit = !floor.allow && floor.requireApproval;
    const ordinaryApproval = tool.risk === 'approval' && !policyAuto.autoApprove;
    const consentGrant = ordinaryApproval && !floorNeedsWrit && this.approvals?.consumeGrant
      ? this.approvals.consumeGrant(name, safeArgs, { agentId: ctx.agentId })
      : null;
    const needsWrit = floorNeedsWrit || (ordinaryApproval && !consentGrant);

    if (needsWrit) {
      if (!this.approvals) {
        return {
          ok: false,
          pending: true,
          tool: name,
          riskClass: floor.riskClass,
          output: floor.allow ? `Tool "${name}" requires approval.` : floor.reason,
          evidence: { executed: false },
        };
      }
      const check = ctx.writ ? this.approvals.consume(ctx.writ, name, safeArgs) : { ok: false, reason: 'no writ' };
      if (!check.ok) {
        if (ctx.writ) {
          return {
            ok: false,
            tool: name,
            riskClass: floor.riskClass,
            output: `Writ rejected: ${check.reason}`,
            evidence: { executed: false },
          };
        }
        const reason = !floor.allow ? floor.reason : (ctx.reason || `Tool ${name} requires approval`);
        const approvalId = this.approvals.request({
          missionId: ctx.missionId,
          taskId: ctx.taskId,
          agentId: ctx.agentId,
          tool: name,
          args: safeArgs,
          reason,
        });
        return {
          ok: false,
          pending: true,
          approvalId,
          tool: name,
          riskClass: floor.riskClass,
          output: `${reason}. Approval ${approvalId} is pending.`,
          evidence: { executed: false },
        };
      }
    }

    const span = ctx.span?.child?.(`tool ${name}`, { kind: 'tool', attrs: { tool: name } });
    const t0 = Date.now();
    try {
      const timeoutMs = tool.timeoutMs || this.cfg?.limits?.toolTimeoutMs || 30000;
      const raw = await withTimeout(Promise.resolve(tool.run(safeArgs, ctx)), timeoutMs, `tool ${name}`);
      if (raw && typeof raw === 'object' && raw.pending === true) {
        const approvalId = raw.approvalId || (this.approvals
          ? this.approvals.request({
            missionId: ctx.missionId,
            taskId: ctx.taskId,
            agentId: ctx.agentId,
            tool: name,
            args: safeArgs,
            reason: raw.reason || ctx.reason || `Tool ${name} requires approval`,
          })
          : null);
        const reason = raw.reason || 'approval required';
        span?.end('pending', { approvalId });
        return {
          ...raw,
          ok: false,
          pending: true,
          ...(approvalId ? { approvalId } : {}),
          tool: name,
          args: safeArgs,
          reason,
          output: raw.output || `${reason}${approvalId ? `. Approval ${approvalId} is pending.` : ''}`,
          evidence: { executed: false },
        };
      }
      const asText = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
      const evidence = {
        sha256: sha256(asText),
        bytes: Buffer.byteLength(asText, 'utf8'),
        executed: true,
        ms: Date.now() - t0,
      };
      const bounded = this.#bound(asText);
      let output = bounded.text;
      let scan = null;
      if (tool.untrusted) {
        ({ text: output, scan } = wrapUntrusted(`${name}`, bounded.text, evidence));
      }
      span?.end('ok', { ms: evidence.ms, bytes: evidence.bytes, injection: scan?.flags });
      this.ledger?.append('tool.call', {
        tool: name,
        agentId: ctx.agentId,
        missionId: ctx.missionId,
        ok: true,
        evidence: evidence.sha256,
      }, ctx.agentId || 'agency');
      this.bus?.publish('tool.result', {
        tool: name,
        agentId: ctx.agentId,
        ok: true,
        ms: evidence.ms,
        missionId: ctx.missionId,
      });
      return {
        ok: true,
        tool: name,
        output,
        data: raw,
        evidence,
        spilled: bounded.spilled,
        injection: scan,
      };
    } catch (e) {
      const msg = errorMessage(e);
      span?.end('error', { error: msg });
      this.ledger?.append('tool.call', {
        tool: name,
        agentId: ctx.agentId,
        missionId: ctx.missionId,
        ok: false,
        error: msg.slice(0, 300),
      }, ctx.agentId || 'agency');
      this.bus?.publish('tool.result', {
        tool: name,
        agentId: ctx.agentId,
        ok: false,
        error: msg,
        missionId: ctx.missionId,
      });
      return {
        ok: false,
        tool: name,
        output: `Tool error: ${msg}`,
        error: msg,
        evidence: { executed: true, ms: Date.now() - t0 },
      };
    }
  }
}
