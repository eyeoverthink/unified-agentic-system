// "Fresh Eyes" Zero-Chat-History PR Diff Analyzer (Kwant Dev Mode parity).
// Produces inline dev_line_notes and actionable dev_fix_items.
import { newId, nowIso } from '../core/util.js';

const LINE_RULES = [
  {
    id: 'secret-literal',
    severity: 'critical',
    re: /(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/,
    note: 'Potential hardcoded credential or private key introduced in diff.',
    fixTitle: 'Remove hardcoded secret and load from Vault or environment variable',
  },
  {
    id: 'unsafe-eval',
    severity: 'high',
    re: /\b(?:eval|new\s+Function)\s*\(/,
    note: 'Dynamic code evaluation (eval / new Function) poses code-injection risk.',
    fixTitle: 'Replace dynamic eval/Function with structured parser or sandboxed execution',
  },
  {
    id: 'sql-interp',
    severity: 'high',
    re: /(?:SELECT|INSERT|UPDATE|DELETE)\b[^`'"\n]*\$\{[^}]+\}/i,
    note: 'Possible SQL string interpolation; use parameterized placeholders (?) instead.',
    fixTitle: 'Convert interpolated SQL string to parameterized query',
  },
  {
    id: 'empty-catch',
    severity: 'medium',
    re: /catch\s*(?:\([^)]*\))?\s*\{\s*\}/,
    note: 'Empty catch block silently swallows errors.',
    fixTitle: 'Handle, log, or rethrow error explicitly inside catch block',
  },
  {
    id: 'debug-leftover',
    severity: 'low',
    re: /\b(?:console\.log|debugger;|print\s*\()\b/,
    note: 'Debug logging or breakpoint statement left in production code.',
    fixTitle: 'Remove debug statement or replace with structured tracer',
  },
  {
    id: 'todo-marker',
    severity: 'info',
    re: /\b(?:TODO|FIXME|XXX|HACK)\b/,
    note: 'Unresolved TODO/FIXME marker introduced in PR diff.',
    fixTitle: 'Resolve or track TODO/FIXME in a ticket before merge',
  },
];

export function parseDiffHunks(diffText) {
  const lines = String(diffText || '').replace(/\r\n/g, '\n').split('\n');
  const entries = [];
  let filePath = 'unknown';
  let newLine = 0;

  for (const line of lines) {
    if (line.startsWith('+++ ')) {
      filePath = line.slice(4).replace(/^b\//, '').trim();
      continue;
    }
    const hm = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hm) {
      newLine = Number(hm[1]);
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      entries.push({ filePath, line: newLine, content: line.slice(1) });
      newLine++;
    } else if (!line.startsWith('-')) {
      newLine++;
    }
  }
  return entries;
}

export class PrReview {
  constructor({ store = null, ledger = null } = {}) {
    this.store = store;
    this.ledger = ledger;
  }

  /**
   * Analyze a unified diff with zero prior chat context ("Fresh Eyes").
   */
  analyze(diffText, { repoId = null, prRef = 'HEAD' } = {}) {
    const added = parseDiffHunks(diffText);
    const notes = [];
    const fixItems = [];
    const created = nowIso();

    for (const item of added) {
      for (const rule of LINE_RULES) {
        if (rule.re.test(item.content)) {
          const noteId = newId('note');
          const note = {
            id: noteId,
            repoId,
            prRef,
            filePath: item.filePath,
            line: item.line,
            severity: rule.severity,
            rule: rule.id,
            note: rule.note,
            excerpt: item.content.trim().slice(0, 200),
            status: 'open',
            created,
          };
          notes.push(note);

          const fixId = newId('fix');
          const fix = {
            id: fixId,
            repoId,
            noteId,
            title: `${rule.fixTitle} (${item.filePath}:${item.line})`,
            patch: null,
            status: 'open',
            created,
          };
          fixItems.push(fix);

          this.store?.run(
            'INSERT INTO dev_line_notes (id, repo_id, pr_ref, file_path, line, severity, note, status, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            noteId, repoId, prRef, item.filePath, item.line, rule.severity, rule.note, 'open', created,
          );
          this.store?.run(
            'INSERT INTO dev_fix_items (id, repo_id, note_id, title, patch, status, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
            fixId, repoId, noteId, fix.title, null, 'open', created,
          );
        }
      }
    }

    const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
    for (const n of notes) bySeverity[n.severity] = (bySeverity[n.severity] || 0) + 1;

    const approved = bySeverity.critical === 0 && bySeverity.high === 0;
    this.ledger?.append('dev.pr_review', { prRef, noteCount: notes.length, approved }, 'dev');
    return {
      ok: true,
      prRef,
      approved,
      linesReviewed: added.length,
      notes,
      fixItems,
      bySeverity,
    };
  }
}
