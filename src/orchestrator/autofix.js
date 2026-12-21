// AutoFix: failure classifier & bounded recovery strategies persisted in autofix_attempts.
import { newId, nowIso, errorMessage, truncate } from '../core/util.js';

export const FAILURE_CLASSES = Object.freeze([
  'transient',
  'stalled',
  'check_failed',
  'auth',
  'quota',
  'budget',
  'denied',
  'bad_spec',
  'needs_input',
]);

export const RECOVERY_STRATEGIES = Object.freeze([
  'retry_same',
  'retry_with_diagnostics',
  'retry_from_checkpoint',
  'wait_and_retry',
  'propose_change',
]);

export function classifyFailure(errOrMsg) {
  const msg = typeof errOrMsg === 'string' ? errOrMsg : errorMessage(errOrMsg);
  const s = msg.toLowerCase();
  if (/\b(budget|spend limit|daily_usd|monthly_usd|cost cap)\b/.test(s)) return 'budget';
  if (/\b(quota|429|rate.?limit|too many requests|resource_exhausted|capacity)\b/.test(s)) return 'quota';
  if (/\b(401|403|unauthori[sz]ed|invalid.*token|auth.*fail|forbidden|api.?key)\b/.test(s)) return 'auth';
  if (/\b(denied|blocked by|safety floor|policy|permission|rejected by operator)\b/.test(s)) return 'denied';
  if (/\b(needs?.?input|missing.*param|question|human.?gate|waiting on|clarif)\b/.test(s)) return 'needs_input';
  if (/\b(bad.?spec|invalid.*schema|syntax.?error|unknown.*type|malformed|cannot parse)\b/.test(s)) return 'bad_spec';
  if (/\b(stall|stalled|hang|hung|no progress|watchdog)\b/.test(s)) return 'stalled';
  if (/\b(check.?failed|assertion|verifier|sha256 mismatch|test fail|exit code)\b/.test(s)) return 'check_failed';
  if (/\b(timeout|timed out|econnreset|econnrefused|etimedout|502|503|504|temporar|network|socket)\b/.test(s)) return 'transient';
  return 'check_failed';
}

export function selectStrategy(failureClass, attempt = 1, { hasCheckpoint = false, maxAttempts = 3 } = {}) {
  if (attempt > maxAttempts) return { strategy: 'propose_change', bounded: false, exhausted: true };
  switch (failureClass) {
    case 'transient':
      return { strategy: attempt === 1 ? 'retry_same' : 'wait_and_retry', bounded: true, backoffMs: Math.min(30000, 500 * attempt) };
    case 'quota':
      return { strategy: 'wait_and_retry', bounded: true, backoffMs: Math.min(60000, 2000 * attempt) };
    case 'stalled':
      return { strategy: hasCheckpoint ? 'retry_from_checkpoint' : 'retry_with_diagnostics', bounded: true, backoffMs: 250 };
    case 'check_failed':
      return { strategy: attempt === 1 ? 'retry_with_diagnostics' : (hasCheckpoint ? 'retry_from_checkpoint' : 'propose_change'), bounded: true, backoffMs: 0 };
    case 'bad_spec':
    case 'auth':
    case 'budget':
    case 'denied':
    case 'needs_input':
      return { strategy: 'propose_change', bounded: true, requiresHuman: true };
    default:
      return { strategy: 'retry_with_diagnostics', bounded: true };
  }
}

export class AutoFix {
  constructor({ store, ledger = null, bus = null } = {}) {
    this.store = store;
    this.ledger = ledger;
    this.bus = bus;
  }

  classify(error) {
    return classifyFailure(error);
  }

  plan(error, { taskId = null, maxAttempts = 3, hasCheckpoint = false } = {}) {
    const failureClass = classifyFailure(error);
    const prior = taskId ? this.attempts(taskId).length : 0;
    const attemptNumber = prior + 1;
    const selection = selectStrategy(failureClass, attemptNumber, { hasCheckpoint, maxAttempts });
    return { failureClass, attemptNumber, maxAttempts, ...selection };
  }

  recordAttempt({ taskId, failureClass, strategy, status, detail = '' }) {
    const id = newId('fix');
    const created = nowIso();
    this.store.run(
      'INSERT INTO autofix_attempts (id, task_id, failure_class, strategy, status, detail, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, taskId, failureClass, strategy, status, truncate(String(detail || ''), 2000), created,
    );
    this.ledger?.append('autofix.attempt', { id, taskId, failureClass, strategy, status }, 'autofix');
    this.bus?.publish('autofix.attempt', { id, taskId, failureClass, strategy, status });
    return { id, taskId, failureClass, strategy, status, detail, created };
  }

  async recover({ taskId, error, checkpoint = null, maxAttempts = 3, runner = null }) {
    if (!taskId) throw new Error('taskId is required');
    const plan = this.plan(error, { taskId, maxAttempts, hasCheckpoint: Boolean(checkpoint) });
    if (plan.exhausted) {
      const rec = this.recordAttempt({
        taskId,
        failureClass: plan.failureClass,
        strategy: 'propose_change',
        status: 'exhausted',
        detail: `Max autofix attempts (${maxAttempts}) reached`,
      });
      return { ok: false, exhausted: true, plan, attempt: rec };
    }
    if (!runner) {
      const rec = this.recordAttempt({
        taskId,
        failureClass: plan.failureClass,
        strategy: plan.strategy,
        status: plan.requiresHuman ? 'proposed' : 'planned',
        detail: errorMessage(error),
      });
      return { ok: !plan.requiresHuman, plan, attempt: rec };
    }
    try {
      const result = await runner({ strategy: plan.strategy, failureClass: plan.failureClass, checkpoint, attempt: plan.attemptNumber });
      const rec = this.recordAttempt({
        taskId,
        failureClass: plan.failureClass,
        strategy: plan.strategy,
        status: 'succeeded',
        detail: typeof result === 'string' ? result : JSON.stringify(result ?? {}),
      });
      return { ok: true, plan, attempt: rec, result };
    } catch (err) {
      const rec = this.recordAttempt({
        taskId,
        failureClass: plan.failureClass,
        strategy: plan.strategy,
        status: 'failed',
        detail: errorMessage(err),
      });
      return { ok: false, plan, attempt: rec, error: errorMessage(err) };
    }
  }

  attempts(taskId, limit = 50) {
    const lim = Math.min(500, Math.max(1, limit | 0));
    return this.store.all(`SELECT * FROM autofix_attempts WHERE task_id = ? ORDER BY created ASC LIMIT ${lim}`, taskId);
  }
}
