// Shared sandboxed JS execution, workspace path containment, and safe calculator.
// Lives in M1 so M2 (crystallizer, examiner, program-voice, runtime) and M4 (tools/builtin)
// share sandboxed execution without cross-milestone imports.
import path from 'node:path';
import { spawn } from 'node:child_process';
import { truncate } from './util.js';

// ---------- safe calculator (shunting-yard; no eval) ----------
const FUNCS = {
  sqrt: Math.sqrt, abs: Math.abs, sin: Math.sin, cos: Math.cos, tan: Math.tan,
  log: Math.log10, ln: Math.log, exp: Math.exp, floor: Math.floor, ceil: Math.ceil,
  round: Math.round, min: Math.min, max: Math.max, pow: Math.pow,
};
const CONSTS = { pi: Math.PI, e: Math.E, phi: (1 + Math.sqrt(5)) / 2 };
const OPS = {
  '+': [1, 'L', (a, b) => a + b],
  '-': [1, 'L', (a, b) => a - b],
  '*': [2, 'L', (a, b) => a * b],
  '/': [2, 'L', (a, b) => a / b],
  '%': [2, 'L', (a, b) => a % b],
  '^': [4, 'R', (a, b) => a ** b],
  neg: [3, 'R', null],
};

export function calculate(expr) {
  let src = String(expr)
    .replace(/Math\./g, '').replace(/\*\*/g, '^').replace(/[×✕]/g, '*').replace(/÷/g, '/').replace(/√\s*(\d+(?:\.\d+)?)/g, 'sqrt($1)')
    .replace(/=\s*$/, '').replace(/\s+/g, '');
  if (!/[a-z]\(/i.test(src)) src = src.replace(/(\d),(\d{3})\b/g, '$1$2');
  if (!src || src.length > 500) throw new Error('expression empty or too long');
  const tokens = src.match(/\d+\.?\d*(?:e[+-]?\d+)?|\.\d+|[a-z_]+|[-+*/%^(),]/gi);
  if (!tokens || tokens.join('') !== src) {
    const bad = src.replace(/\d+\.?\d*(?:e[+-]?\d+)?|\.\d+|[a-z_]+|[-+*/%^(),]/gi, '');
    throw new Error(`unsupported characters "${bad.slice(0, 10)}" — use numbers, + - * / % ^ ( ), and functions like sqrt(x)`);
  }
  const out = [], stack = [], argc = [];
  let prev = null;
  for (const tok of tokens) {
    if (/^[\d.]/.test(tok)) out.push(Number(tok));
    else if (/^[a-z_]+$/i.test(tok)) {
      const name = tok.toLowerCase();
      if (name in CONSTS) out.push(CONSTS[name]);
      else if (name in FUNCS) stack.push(name);
      else throw new Error(`unknown identifier "${tok}": calc only evaluates concrete numbers; use code_run for symbolic or algorithmic work`);
    } else if (tok === ',') {
      while (stack.length && stack.at(-1) !== '(') out.push(stack.pop());
      if (argc.length) argc[argc.length - 1]++;
    } else if (tok === '(') {
      stack.push('(');
      argc.push(1);
    } else if (tok === ')') {
      while (stack.length && stack.at(-1) !== '(') out.push(stack.pop());
      if (!stack.length) throw new Error('mismatched parenthesis');
      stack.pop();
      const n = argc.pop();
      if (stack.length && stack.at(-1) in FUNCS) out.push({ fn: stack.pop(), n });
    } else {
      const op = tok;
      const unary = (op === '-' || op === '+') && (prev === null || (prev in OPS) || prev === '(' || prev === ',');
      if (unary) {
        if (op === '-') stack.push('neg');
        prev = op;
        continue;
      }
      while (stack.length && stack.at(-1) in OPS) {
        const top = stack.at(-1);
        const [p1, assoc] = OPS[op], [p2] = OPS[top];
        if ((assoc === 'L' && p1 <= p2) || (assoc === 'R' && p1 < p2)) out.push(stack.pop()); else break;
      }
      stack.push(op);
    }
    prev = tok;
  }
  while (stack.length) {
    const t = stack.pop();
    if (t === '(') throw new Error('mismatched parenthesis');
    out.push(t);
  }
  const st = [];
  for (const t of out) {
    if (typeof t === 'number') st.push(t);
    else if (typeof t === 'object') { const args = st.splice(st.length - t.n, t.n); st.push(FUNCS[t.fn](...args)); }
    else if (t === 'neg') { const a = st.pop(); if (a === undefined) throw new Error('malformed expression'); st.push(-a); }
    else { const b = st.pop(), a = st.pop(); if (a === undefined || b === undefined) throw new Error('malformed expression'); st.push(OPS[t][2](a, b)); }
  }
  if (st.length !== 1 || !Number.isFinite(st[0])) throw new Error('expression did not evaluate to a finite number');
  return st[0];
}

// ---------- workspace sandbox ----------
export function resolveInWorkspace(root, rel) {
  const target = path.resolve(root, String(rel || '.'));
  const r = path.resolve(root);
  if (target !== r && !target.startsWith(r + path.sep)) throw new Error('path escapes the workspace sandbox');
  return target;
}

// ---------- sandboxed code execution ----------
export function runSandboxedJs(code, { timeoutMs = 10000, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--permission', '--max-old-space-size=128', '-'], {
      cwd, env: {}, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '', stderr = '', killed = false;
    const cap = (s, chunk) => (s.length < 20000 ? s + chunk : s);
    child.stdout.on('data', (d) => { stdout = cap(stdout, d.toString()); });
    child.stderr.on('data', (d) => { stderr = cap(stderr, d.toString()); });
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('close', (codeExit) => {
      clearTimeout(timer);
      resolve({
        exitCode: codeExit,
        timedOut: killed,
        stdout: truncate(stdout, 8000),
        stderr: truncate(stderr.replace(/\(node:\d+\) ExperimentalWarning[^\n]*\n?/g, ''), 4000),
      });
    });
    child.stdin.end(String(code));
  });
}
