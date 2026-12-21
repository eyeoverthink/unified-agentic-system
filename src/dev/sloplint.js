// Zero-dependency Document Quality & AI-Slop Gate Linter (sloplint.mjs parity).

const SLOP_PHRASES = [
  { phrase: 'delve into', weight: 12 },
  { phrase: "in today's fast-paced world", weight: 15 },
  { phrase: 'rich tapestry', weight: 14 },
  { phrase: 'testament to', weight: 10 },
  { phrase: 'game-changer', weight: 10 },
  { phrase: 'game changer', weight: 10 },
  { phrase: 'leverage synergies', weight: 14 },
  { phrase: 'it is important to note', weight: 10 },
  { phrase: 'it is worth noting', weight: 10 },
  { phrase: 'rest assured', weight: 10 },
  { phrase: 'let us unpack', weight: 10 },
  { phrase: "let's unpack", weight: 10 },
  { phrase: 'beacon of', weight: 10 },
  { phrase: 'ever-evolving landscape', weight: 14 },
  { phrase: 'at the end of the day', weight: 8 },
  { phrase: 'paradigm shift', weight: 10 },
  { phrase: 'unlock the full potential', weight: 12 },
  { phrase: 'seamless integration', weight: 8 },
];

const PLACEHOLDER_RE = /\b(?:TODO|TBD|FIXME|LOREM IPSUM|PLACEHOLDER|COMING SOON)\b/gi;

export function sloplint(text, { minWords = 5, threshold = 70 } = {}) {
  const s = String(text ?? '').trim();
  const findings = [];
  let penalty = 0;

  if (!s) {
    return {
      ok: false,
      passed: false,
      score: 0,
      wordCount: 0,
      findings: [{ rule: 'empty', severity: 'critical', message: 'Document is empty' }],
    };
  }

  const words = s.match(/\b\w+\b/g) || [];
  if (words.length < minWords) {
    penalty += 30;
    findings.push({ rule: 'too_short', severity: 'high', message: `Document has only ${words.length} word(s) (minimum ${minWords})` });
  }

  const lower = s.toLowerCase();
  for (const item of SLOP_PHRASES) {
    if (lower.includes(item.phrase)) {
      penalty += item.weight;
      findings.push({ rule: 'slop_phrase', severity: 'medium', phrase: item.phrase, message: `AI-slop cliché detected: "${item.phrase}"` });
    }
  }

  const placeholders = s.match(PLACEHOLDER_RE);
  if (placeholders) {
    penalty += Math.min(40, placeholders.length * 15);
    findings.push({ rule: 'placeholder', severity: 'high', count: placeholders.length, message: `Unfilled placeholder(s): ${[...new Set(placeholders)].join(', ')}` });
  }

  const emDashes = (s.match(/—/g) || []).length;
  if (emDashes >= 5 && emDashes > words.length / 25) {
    penalty += 10;
    findings.push({ rule: 'em_dash_density', severity: 'low', count: emDashes, message: `Excessive em-dash density (${emDashes})` });
  }

  // Repetitive sentence starters
  const sentences = s.split(/[.!?]+/).map((x) => x.trim()).filter(Boolean);
  if (sentences.length >= 4) {
    const starters = new Map();
    for (const sent of sentences) {
      const first = (sent.match(/^[a-zA-Z]+/) || [''])[0].toLowerCase();
      if (first) starters.set(first, (starters.get(first) || 0) + 1);
    }
    for (const [word, cnt] of starters.entries()) {
      if (cnt >= 4 && cnt / sentences.length > 0.5) {
        penalty += 10;
        findings.push({ rule: 'repetitive_starter', severity: 'low', word, count: cnt, message: `Repetitive sentence opener "${word}" (${cnt}/${sentences.length})` });
      }
    }
  }

  const score = Math.max(0, Math.min(100, 100 - penalty));
  const passed = score >= threshold;
  return {
    ok: passed,
    passed,
    score,
    threshold,
    wordCount: words.length,
    findings,
  };
}

export class Sloplint {
  constructor({ threshold = 70, minWords = 5 } = {}) {
    this.threshold = threshold;
    this.minWords = minWords;
  }

  lint(text, opts = {}) {
    return sloplint(text, { threshold: this.threshold, minWords: this.minWords, ...opts });
  }
}
