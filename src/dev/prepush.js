// Pre-Push Scanners (Kwant dev_prepush_cards parity):
//   - Gitleaks-style secret detection (AWS, GitHub, Slack, Stripe, OpenAI, Google, Anthropic, Private Keys, JWTs)
//   - Newly added package dependencies (package.json, requirements.txt, Cargo.toml)
//   - Weakened tests (removed assertions, added .skip / xit / xtest, trivial assert(true))
//   - Broken relative imports
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso } from '../core/util.js';

const GITLEAKS_PATTERNS = [
  { name: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: 'slack-token', re: /\bxox[abpr]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'stripe-key', re: /\b(?:sk|pk|rk)_(?:live|test)_[0-9a-zA-Z]{16,}\b/ },
  { name: 'openai-key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { name: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'jwt-token', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
];

const WEAKENED_ADD_RE = [
  { reason: 'test skipped (.skip / xit / xtest)', re: /\b(?:it|test|describe)\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\{\s*skip\s*:\s*true/ },
  { reason: 'trivial always-true assertion', re: /\bassert\s*\(\s*true\s*\)|expect\s*\(\s*true\s*\)\s*\.toBe\s*\(\s*true\s*\)/ },
  { reason: 'shell error suppression (|| true)', re: /\|\|\s*true\b/ },
];

const ASSERTION_RE = /\b(?:assert(?:\.\w+)?|expect|should)\s*\(/;

export class PrepushScanner {
  constructor({ store = null, ledger = null } = {}) {
    this.store = store;
    this.ledger = ledger;
  }

  /**
   * Scan a unified diff and/or changed files map `{ [relPath]: content }`.
   */
  scan({ diff = '', files = {}, repoDir = null, repoId = null, branch = 'HEAD' } = {}) {
    const findings = [];
    const created = nowIso();

    const addFinding = (category, severity, file, message, detail = {}) => {
      findings.push({ category, severity, file, message, ...detail });
    };

    // 1. Parse diff lines (+ and -)
    const diffLines = String(diff || '').replace(/\r\n/g, '\n').split('\n');
    let curFile = 'unknown';
    let removedAssertions = 0;
    let addedAssertions = 0;
    let inPackageJson = false;

    for (const line of diffLines) {
      if (line.startsWith('+++ ')) {
        curFile = line.slice(4).replace(/^b\//, '').trim();
        inPackageJson = /(?:^|\/)package\.json$/i.test(curFile);
        continue;
      }
      if (line.startsWith('-') && !line.startsWith('---')) {
        const body = line.slice(1);
        if (ASSERTION_RE.test(body)) removedAssertions++;
        continue;
      }
      if (line.startsWith('+') && !line.startsWith('+++')) {
        const body = line.slice(1);
        if (ASSERTION_RE.test(body)) addedAssertions++;

        // Secret scan
        for (const pat of GITLEAKS_PATTERNS) {
          if (pat.re.test(body)) {
            addFinding('gitleaks', 'critical', curFile, `Secret pattern detected: ${pat.name}`, { rule: pat.name });
          }
        }

        // Weakened test scan
        for (const wt of WEAKENED_ADD_RE) {
          if (wt.re.test(body)) {
            addFinding('weakened_tests', 'high', curFile, `Weakened test detected: ${wt.reason}`);
          }
        }

        // New package dependency scan
        if (inPackageJson && /^\s*"[^"]+"\s*:\s*"[\^~>=<\d.*x]+/.test(body)) {
          const pkgMatch = body.match(/^\s*"([^"]+)"\s*:/);
          if (pkgMatch && !['version', 'node'].includes(pkgMatch[1])) {
            addFinding('packages', 'medium', curFile, `New or updated package dependency: ${pkgMatch[1]}`, { package: pkgMatch[1] });
          }
        }
        if (/(?:requirements\.txt|Cargo\.toml)$/i.test(curFile) && /^[a-zA-Z0-9_-]+\s*(?:==|>=|=)/.test(body.trim())) {
          addFinding('packages', 'medium', curFile, `New package dependency line: ${body.trim()}`);
        }
      }
    }

    if (removedAssertions > addedAssertions) {
      addFinding('weakened_tests', 'high', curFile, `Diff removed ${removedAssertions} assertion(s) while only adding ${addedAssertions}`);
    }

    // 2. Scan provided files directly for secrets, weakened tests, and broken relative imports
    for (const [relPath, rawContent] of Object.entries(files || {})) {
      const content = String(rawContent ?? '');
      for (const pat of GITLEAKS_PATTERNS) {
        if (pat.re.test(content)) {
          addFinding('gitleaks', 'critical', relPath, `Secret pattern detected: ${pat.name}`, { rule: pat.name });
        }
      }
      if (/\.(?:test|spec)\.[jt]s$/i.test(relPath) || /(?:^|\/)test\//i.test(relPath)) {
        for (const wt of WEAKENED_ADD_RE) {
          if (wt.re.test(content)) {
            addFinding('weakened_tests', 'high', relPath, `Weakened test in ${relPath}: ${wt.reason}`);
          }
        }
      }
      // Check relative JS imports
      const importRe = /(?:import\s+[^'"]*from\s+|import\s*\(|require\s*\()\s*['"](\.\.?\/[^'"]+)['"]/g;
      let im;
      while ((im = importRe.exec(content)) !== null) {
        const spec = im[1];
        const baseDir = repoDir ? path.dirname(path.resolve(repoDir, relPath)) : path.posix.dirname(relPath);
        const target = repoDir ? path.resolve(baseDir, spec) : path.posix.normalize(path.posix.join(baseDir, spec));
        const existsInFiles = Boolean(files[target] || files[target + '.js'] || files[path.posix.join(target, 'index.js')]);
        const existsOnDisk = repoDir && (fs.existsSync(target) || fs.existsSync(target + '.js') || fs.existsSync(path.join(target, 'index.js')));
        if (!existsInFiles && !existsOnDisk) {
          addFinding('structure', 'high', relPath, `Broken relative import: "${spec}"`);
        }
      }
    }

    const passed = !findings.some((f) => f.severity === 'critical' || f.severity === 'high');
    const cardId = newId('prepush');
    const status = passed ? 'passed' : 'blocked';
    const card = { id: cardId, repoId, branch, findings, status, passed, created };

    this.store?.run(
      'INSERT INTO dev_prepush_cards (id, repo_id, branch, findings_json, status, created) VALUES (?, ?, ?, ?, ?, ?)',
      cardId, repoId, branch, JSON.stringify(findings), status, created,
    );
    this.ledger?.append('dev.prepush', { id: cardId, branch, passed, count: findings.length }, 'dev');

    return { ok: true, passed, status, findings, card };
  }
}
