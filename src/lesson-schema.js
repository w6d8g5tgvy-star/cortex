'use strict';
// One consistent, model-neutral shape for a Fetcher technique, plus a cheap deterministic comprehension check.
// Free (no AI). Any model can consume the portable form: { when_to_use, technique, evidence[], sources[], confidence }.
//
//   stored technique (legacy-compatible): { name, when, do, why, sources:[{title,url,score,evidence}], ... }
//   portable form  (toPortable)         : { name, when_to_use, technique, why, evidence[], sources[], confidence, single_source }

const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
// An action must say to DO something: start with / contain a verb-like imperative, not just a topic.
const ACTION_HINT = /\b(use|add|write|run|ask|keep|set|check|create|make|avoid|prefer|split|limit|store|save|read|call|send|list|test|verify|log|name|pin|cache|retry|wrap|stub|trim|link|state|tell|give|start|stop|put|load|compact|summari[sz]e|reproduce|validate|reject|index|batch|tag|take|hit|fail|plan|build|define|record|review|open|enable|disable|replace|move|pass|include|exclude|describe|break|group|order|apply|follow|try|wait|reuse|copy|install|configure|document)\b/i;
const MIN_TRIGGER = 8; const MIN_ACTION = 15;

/** Distinct evidence strings from the sources. */
function evidenceOf(t) { return [...new Set((Array.isArray(t.sources) ? t.sources : []).map((s) => clean(s.evidence)).filter((e) => e && !/^[-—]+$/.test(e)))]; }

/**
 * Confidence 0–1 from independent sources, source scores, evidence presence and the track record.
 * Deliberately simple and explainable: 0.2 base, +0.25 per extra independent source (max +0.5), +best score/200,
 * +0.1 if every source has evidence, then moved by agent feedback (helped/failed) once there is any.
 */
function confidence(t) {
  const srcs = Array.isArray(t.sources) ? t.sources : [];
  const urls = new Set(srcs.map((s) => s.url).filter(Boolean));
  if (!urls.size) return 0;
  const best = srcs.reduce((m, s) => Math.max(m, Number(s.score) || 0), 0);
  let c = 0.2 + Math.min(0.5, 0.25 * (urls.size - 1)) + best / 200;
  if (srcs.every((s) => clean(s.evidence))) c += 0.1;
  const f = t.feedback || {};
  const used = (f.helped || 0) + (f.partly || 0) + (f.failed || 0);
  if (used) c += 0.2 * ((f.helped || 0) + 0.5 * (f.partly || 0) - (f.failed || 0)) / used;
  return Math.max(0, Math.min(1, +c.toFixed(2)));
}

/**
 * Comprehension check: must have a name, a trigger (when), an action (do) and >=1 source URL. Default = presence only
 * (what teach() enforces: reject otherwise). `strict` also wants a real-length trigger/action that instructs (used for the `thin` flag).
 */
function check(t, { strict = false } = {}) {
  const problems = [];
  if (!t || typeof t !== 'object') return { ok: false, problems: ['not an object'] };
  if (clean(t.name).length < 3) problems.push('missing name');
  const when = clean(t.when).replace(/^when\s+/i, '');
  if (strict ? when.length < MIN_TRIGGER : !when) problems.push('missing trigger (when to use it)');
  const act = clean(t.do);
  if (strict ? act.length < MIN_ACTION : !act) problems.push('missing action (what to do)');
  else if (strict && !ACTION_HINT.test(act)) problems.push('action does not instruct anything');
  const urls = (Array.isArray(t.sources) ? t.sources : []).filter((s) => s && clean(s.url));
  if (!urls.length) problems.push('missing source');
  return { ok: !problems.length, problems };
}

/** Portable, model-neutral form. */
function toPortable(t) {
  const srcs = Array.isArray(t.sources) ? t.sources : [];
  const urls = [...new Set(srcs.map((s) => s.url).filter(Boolean))];
  return {
    name: clean(t.name), when_to_use: clean(t.when).replace(/^when\s+/i, ''), technique: clean(t.do), why: clean(t.why),
    evidence: evidenceOf(t), sources: urls, confidence: confidence(t), single_source: urls.length < 2, thin: !check(t, { strict: true }).ok,
  };
}

/** Plain-text block any model can read (no Cortex-specific syntax). */
function toText(t) {
  const p = toPortable(t);
  return [`Technique: ${p.name}`, `When to use: ${p.when_to_use}`, `Do: ${p.technique}`, p.why && `Why: ${p.why}`, p.evidence.length && `Evidence: ${p.evidence.join(' | ')}`, `Sources: ${p.sources.join(', ') || 'none'}`, `Confidence: ${p.confidence}${p.single_source ? ' (single source: verify before relying on it)' : ''}`].filter(Boolean).join('\n');
}

/** Split into techniques that pass the check and ones that don't (with reasons). */
function partition(techs) {
  const valid = []; const rejected = [];
  for (const t of techs || []) { const r = check(t); if (r.ok) valid.push(t); else rejected.push({ name: clean(t && t.name), problems: r.problems }); }
  return { valid, rejected };
}

module.exports = { check, confidence, toPortable, toText, partition, evidenceOf };
