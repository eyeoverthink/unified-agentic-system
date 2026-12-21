// Outcome Verifier: executes command, http, file_exists, file_contains, file_sha256,
// peer_review, and person checks; records outcome_checks and append-only task_verdicts.
import fs from 'node:fs';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { newId, nowIso, sha256, extractJson, errorMessage, truncate } from '../core/util.js';
import { resolveInWorkspace } from '../core/sandbox-js.js';

const execAsync = promisify(exec);

export const CHECK_KINDS = Object.freeze([
  'command',
  'http',
  'file_exists',
  'file_contains',
  'file_sha256',
  'peer_review',
  'person',
]);

export class Verifier {
  constructor({ store, ledger = null, bus = null, workspaceDir = process.cwd(), router = null, approvals = null, fetchFn = null } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
    this.workspaceDir = path.resolve(workspaceDir);
    this.router = router;
    this.approvals = approvals;
    this.fetchFn = fetchFn || globalThis.fetch;
  }

  setContract(taskId, { criteria = [], checks = [], riskTier = 'normal' } = {}) {
    if (!taskId) throw new Error('taskId is required');
    this.store.run(
      `INSERT INTO task_contracts (task_id, criteria_json, checks_json, risk_tier)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(task_id) DO UPDATE SET criteria_json = excluded.criteria_json, checks_json = excluded.checks_json, risk_tier = excluded.risk_tier`,
      taskId,
      JSON.stringify(Array.isArray(criteria) ? criteria : []),
      JSON.stringify(Array.isArray(checks) ? checks : []),
      String(riskTier || 'normal'),
    );
    return this.getContract(taskId);
  }

  getContract(taskId) {
    const row = this.store.get('SELECT * FROM task_contracts WHERE task_id = ?', taskId);
    if (!row) return null;
    return {
      taskId: row.task_id,
      criteria: JSON.parse(row.criteria_json || '[]'),
      checks: JSON.parse(row.checks_json || '[]'),
      riskTier: row.risk_tier,
    };
  }

  #resolvePath(targetPath) {
    const p = String(targetPath || '');
    if (!p) throw new Error('file path is required');
    if (path.isAbsolute(p)) {
      const resolved = path.resolve(p);
      // Allow workspace paths or explicit absolute paths created in temp dirs during verification
      return resolved;
    }
    return resolveInWorkspace(this.workspaceDir, p);
  }

  async runCheck(taskId, checkSpec = {}) {
    const kind = String(checkSpec.kind || '').trim();
    if (!CHECK_KINDS.includes(kind)) {
      throw new Error(`Unsupported check kind: "${kind}". Expected one of: ${CHECK_KINDS.join(', ')}`);
    }
    const id = newId('chk');
    const created = nowIso();
    let passed = false;
    let output = '';
    let evidence = {};

    try {
      switch (kind) {
        case 'command': {
          const cmd = String(checkSpec.command || checkSpec.cmd || '').trim();
          if (!cmd) throw new Error('command check requires command');
          const cwd = checkSpec.cwd ? this.#resolvePath(checkSpec.cwd) : this.workspaceDir;
          const timeout = Math.min(120000, Math.max(500, Number(checkSpec.timeoutMs) || 15000));
          try {
            const { stdout, stderr } = await execAsync(cmd, { cwd, timeout, windowsHide: true });
            const exitCode = 0;
            const expectedExit = checkSpec.exitCode !== undefined ? Number(checkSpec.exitCode) : 0;
            passed = exitCode === expectedExit;
            if (passed && checkSpec.stdoutIncludes) {
              passed = String(stdout).includes(String(checkSpec.stdoutIncludes));
            }
            if (passed && checkSpec.stdoutRegex) {
              passed = new RegExp(checkSpec.stdoutRegex).test(String(stdout));
            }
            output = truncate(`${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`.trim(), 4000);
            evidence = { exitCode, stdoutLen: stdout.length };
          } catch (err) {
            const exitCode = typeof err.code === 'number' ? err.code : 1;
            const expectedExit = checkSpec.exitCode !== undefined ? Number(checkSpec.exitCode) : 0;
            passed = exitCode === expectedExit && !err.killed;
            output = truncate(`${err.stdout || ''}\n${err.stderr || err.message || ''}`.trim(), 4000);
            evidence = { exitCode, error: errorMessage(err) };
          }
          break;
        }

        case 'http': {
          const url = String(checkSpec.url || '').trim();
          if (!url) throw new Error('http check requires url');
          const method = String(checkSpec.method || 'GET').toUpperCase();
          const expectedStatus = checkSpec.status !== undefined ? Number(checkSpec.status) : null;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), Math.min(60000, Number(checkSpec.timeoutMs) || 10000));
          try {
            const res = await this.fetchFn(url, {
              method,
              headers: checkSpec.headers || {},
              body: checkSpec.body !== undefined ? (typeof checkSpec.body === 'string' ? checkSpec.body : JSON.stringify(checkSpec.body)) : undefined,
              signal: controller.signal,
            });
            const text = await res.text();
            passed = expectedStatus !== null ? res.status === expectedStatus : (res.status >= 200 && res.status < 300);
            if (passed && checkSpec.bodyIncludes) {
              passed = text.includes(String(checkSpec.bodyIncludes));
            }
            output = truncate(`HTTP ${res.status}: ${text}`, 4000);
            evidence = { url, status: res.status, sha256: sha256(text) };
          } finally {
            clearTimeout(timer);
          }
          break;
        }

        case 'file_exists': {
          const filePath = this.#resolvePath(checkSpec.path || checkSpec.file);
          const exists = fs.existsSync(filePath);
          const expectExists = checkSpec.exists !== false;
          passed = exists === expectExists;
          output = exists ? `exists: ${filePath}` : `missing: ${filePath}`;
          evidence = { filePath, exists };
          break;
        }

        case 'file_contains': {
          const filePath = this.#resolvePath(checkSpec.path || checkSpec.file);
          if (!fs.existsSync(filePath)) {
            passed = false;
            output = `missing: ${filePath}`;
            evidence = { filePath, exists: false };
          } else {
            const content = fs.readFileSync(filePath, 'utf8');
            if (checkSpec.regex) {
              const re = new RegExp(checkSpec.regex, checkSpec.flags || '');
              passed = re.test(content);
            } else {
              const needle = String(checkSpec.contains ?? checkSpec.text ?? checkSpec.pattern ?? '');
              passed = needle.length > 0 && content.includes(needle);
            }
            output = passed ? `matched in ${filePath}` : `pattern not found in ${filePath}`;
            evidence = { filePath, bytes: Buffer.byteLength(content), sha256: sha256(content) };
          }
          break;
        }

        case 'file_sha256': {
          const filePath = this.#resolvePath(checkSpec.path || checkSpec.file);
          const expected = String(checkSpec.expected || checkSpec.sha256 || '').toLowerCase().trim();
          if (!expected) throw new Error('file_sha256 check requires expected sha256');
          if (!fs.existsSync(filePath)) {
            passed = false;
            output = `missing: ${filePath}`;
            evidence = { filePath, exists: false };
          } else {
            const actual = sha256(fs.readFileSync(filePath));
            passed = actual === expected;
            output = passed ? `sha256 matched (${actual})` : `sha256 mismatch: expected ${expected}, got ${actual}`;
            evidence = { filePath, expected, actual };
          }
          break;
        }

        case 'peer_review': {
          const authorModel = checkSpec.authorModel || 'unknown';
          const verifierModel = checkSpec.verifierModel || null;
          if (verifierModel && verifierModel === authorModel && !checkSpec.allowSameModel) {
            throw new Error('peer_review requires verifierModel !== authorModel');
          }
          if (typeof checkSpec.passed === 'boolean') {
            passed = checkSpec.passed;
            output = String(checkSpec.notes || (passed ? 'peer_review passed' : 'peer_review failed'));
            evidence = { authorModel, verifierModel: verifierModel || 'external' };
          } else if (this.router?.chat) {
            const res = await this.router.chat({
              role: 'critic',
              model: verifierModel || undefined,
              json: true,
              temperature: 0.1,
              maxTokens: 500,
              messages: [
                { role: 'system', content: 'You are an independent peer reviewer. Reply with JSON {"pass": boolean, "score": 0..1, "reason": "..."}.' },
                { role: 'user', content: `Verify work for task ${taskId}:\nCriteria: ${checkSpec.criteria || 'complete and accurate'}\nOutput:\n${truncate(checkSpec.output || '', 4000)}` },
              ],
            });
            const parsed = extractJson(res.text) || {};
            passed = Boolean(parsed.pass) && (Number(parsed.score ?? 1) >= (Number(checkSpec.minScore) || 0.6));
            output = String(parsed.reason || res.text || '');
            evidence = { authorModel, verifierModel: res.model || verifierModel, score: parsed.score ?? null };
          } else {
            throw new Error('peer_review requires router or explicit passed verdict');
          }
          break;
        }

        case 'person': {
          if (checkSpec.approvalId && this.approvals) {
            const ap = this.approvals.get(checkSpec.approvalId);
            passed = ap?.status === 'approved' || ap?.status === 'consumed';
            output = ap ? `approval ${ap.id}: ${ap.status}` : `approval ${checkSpec.approvalId} not found`;
            evidence = { approvalId: checkSpec.approvalId, status: ap?.status || 'missing' };
          } else if (typeof checkSpec.approved === 'boolean') {
            passed = checkSpec.approved;
            output = String(checkSpec.notes || (passed ? `approved by ${checkSpec.by || 'person'}` : 'rejected by person'));
            evidence = { by: checkSpec.by || 'person', approved: passed };
          } else {
            passed = false;
            output = 'pending person attestation';
            evidence = { pending: true };
          }
          break;
        }
      }
    } catch (err) {
      passed = false;
      output = truncate(errorMessage(err), 2000);
      evidence = { ...evidence, error: errorMessage(err) };
    }

    const status = passed ? 'passed' : 'failed';
    this.store.run(
      'INSERT INTO outcome_checks (id, task_id, kind, spec_json, status, output, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, taskId, kind, JSON.stringify(checkSpec), status, output, created,
    );
    this.bus?.publish('verifier.check', { id, taskId, kind, status });
    return { id, taskId, kind, status, passed, output, evidence, created };
  }

  /** Run all checks in a contract or explicit list and append an immutable verdict to task_verdicts. */
  async verifyTask(taskId, { missionId = null, checks = null, authorModel = null, verifierModel = 'verifier', confidence = null } = {}) {
    const contract = this.getContract(taskId);
    const list = Array.isArray(checks) ? checks : (contract?.checks || []);
    const results = [];
    for (const c of list) {
      results.push(await this.runCheck(taskId, { authorModel, ...c }));
    }
    const total = results.length;
    const passedCount = results.filter((r) => r.passed).length;
    const allPassed = total > 0 ? passedCount === total : false;
    const verdict = total === 0 ? 'unverified' : (allPassed ? 'pass' : 'fail');
    const calcConfidence = confidence !== null
      ? Number(confidence)
      : (total > 0 ? Math.round((passedCount / total) * 1000) / 1000 : 0.5);

    const verdictRecord = this.recordVerdict({
      taskId,
      missionId,
      verdict,
      confidence: calcConfidence,
      authorModel,
      verifierModel,
      evidence: {
        checks: results.map((r) => ({ id: r.id, kind: r.kind, status: r.status, output: truncate(r.output, 300) })),
        passed: passedCount,
        total,
      },
    });

    return { ...verdictRecord, checks: results, allPassed };
  }

  recordVerdict({ taskId, missionId = null, verdict, confidence = 0.5, authorModel = null, verifierModel = 'verifier', evidence = {} }) {
    if (!taskId) throw new Error('taskId is required');
    const id = newId('vrd');
    const created = nowIso();
    this.store.run(
      `INSERT INTO task_verdicts (id, task_id, mission_id, verdict, confidence, author_model, verifier_model, evidence_json, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, taskId, missionId, String(verdict), Number(confidence), authorModel, verifierModel, JSON.stringify(evidence || {}), created,
    );
    this.ledger?.append('verifier.verdict', { id, taskId, missionId, verdict, confidence }, verifierModel || 'verifier');
    this.bus?.publish('verifier.verdict', { id, taskId, missionId, verdict, confidence });
    return { id, taskId, missionId, verdict, confidence, authorModel, verifierModel, evidence, created };
  }

  listVerdicts(taskId, limit = 50) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    const rows = taskId
      ? this.store.all(`SELECT * FROM task_verdicts WHERE task_id = ? ORDER BY created DESC LIMIT ${lim}`, taskId)
      : this.store.all(`SELECT * FROM task_verdicts ORDER BY created DESC LIMIT ${lim}`);
    return rows.map((r) => ({ ...r, evidence: JSON.parse(r.evidence_json || '{}') }));
  }

  listChecks(taskId, limit = 100) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    const rows = this.store.all(`SELECT * FROM outcome_checks WHERE task_id = ? ORDER BY created DESC LIMIT ${lim}`, taskId);
    return rows.map((r) => ({ ...r, spec: JSON.parse(r.spec_json || '{}') }));
  }
}
