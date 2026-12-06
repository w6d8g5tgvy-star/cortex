'use strict';
// Convention distilling (2.8). A project's independent checks often enforce a rule nobody wrote down ("invalid input
// returns null", "bad arguments raise an error"). Each evaluator finding shows that rule only for one case ("a missing
// coin id: expected nil"), and a worker shown such cases tends to apply them to similar inputs but miss the same rule
// in a new place. When several separate findings in one project expect the same sentinel outcome, Cortex states the
// rule they have in common once, as an inferred convention with its evidence.
//
// Nothing about any language or game is built in: the rule comes only from the project's own evaluator findings, and
// it is phrased as an inference, so a goal that says otherwise wins. Zero AI tokens.

const MIN_FINDINGS = 2; // separate evaluator findings (each from a different goal run) that must agree
// Outcomes that express a general policy rather than a specific value. A repeated "expected 3" is a coincidence;
// a repeated "expected nil" is a convention.
const SENTINEL = /^(nil|null|none|undefined|false|nothing|an? (?:error|exception)|error|exception|throws?|raises?(?: an? \w+)?)$/i;

const norm = (v) => String(v || '').trim().replace(/^[`'"]|[`'".]$/g, '').toLowerCase();

/** The "<case>: expected <outcome>, got <actual>" pairs in one finding's text. */
function cases(text) {
  const out = [];
  for (const part of String(text || '').split('|')) {
    const m = part.match(/(?:^|\)\s*:|:)\s*([^:|]{3,80}?)\s*:\s*expected\s+([^,|]{1,40}?)\s*(?:,\s*(?:but\s+)?got\b|$)/i);
    if (!m) continue;
    const outcome = norm(m[2]);
    if (SENTINEL.test(outcome)) out.push({ case: m[1].trim(), outcome });
  }
  return out;
}

/**
 * Distil conventions from a project's evaluator findings. `findings` are failure-database records
 * ({ id, cause, causes?, task }); every kept cause of a merged record is read. Returns
 * [{ outcome, support, findings: [ids], examples: [case text] }], strongest first.
 */
function distil(findings, { min = MIN_FINDINGS } = {}) {
  const by = new Map();
  for (const f of findings || []) {
    const seen = new Set();
    for (const c of [f.cause, ...(f.causes || [])].flatMap(cases)) {
      const g = by.get(c.outcome) || { outcome: c.outcome, findings: [], per: [] };
      if (!seen.has(c.outcome)) { g.findings.push(f.id); g.per.push([]); seen.add(c.outcome); }
      g.per[g.per.length - 1].push(c.case);
      by.set(c.outcome, g);
    }
  }
  // Examples alternate between findings, so a short list still shows how far the rule reaches.
  const interleave = (lists) => { const out = []; for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length && !out.includes(l[i])) out.push(l[i]); return out; };
  return [...by.values()].map(({ per, ...g }) => ({ ...g, examples: interleave(per), support: g.findings.length }))
    .filter((g) => g.support >= min).sort((a, b) => b.support - a.support || b.examples.length - a.examples.length);
}

/** Brief lines for the conventions (empty when there are none). */
function briefLines(conv, { maxExamples = 6 } = {}) {
  if (!conv.length) return [];
  const L = ['### Project conventions inferred from repeated check failures (apply everywhere)', ''];
  for (const c of conv) {
    const ex = c.examples.slice(0, maxExamples).map((e) => `"${e}"`).join(', ');
    L.push(`- In ${c.support} separate earlier goals, this project's independent checks expected **${c.outcome}** for unusual or invalid input (for example ${ex}). Treat it as a project-wide rule, not a list of cases: apply it to every function and every parameter you write, including inputs these examples do not mention (wrong types, missing, negative, out of range, empty). Inferred by Cortex from evidence, not stated by the user; if your goal says otherwise, follow your goal.`);
  }
  L.push('');
  return L;
}

module.exports = { distil, cases, briefLines, MIN_FINDINGS };
