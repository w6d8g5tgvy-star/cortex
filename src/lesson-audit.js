'use strict';
// Lesson audit (2.8): can a Fetcher lesson be trusted, and did it actually help? Free and offline: it reads what is
// already in the vault and runs no model.
//
// Two separate questions, answered separately so one cannot hide the other:
//   1. Provenance. Where each technique came from: how many independent sources, and whether ANY of them is official
//      documentation (the vendor's or standards body's own docs) rather than a video or blog. Fetcher learns mostly from
//      YouTube, so "no official source" is the normal, honest answer, and is reported as such.
//   2. Held-out usefulness. Agents' own "it helped" reports (lesson_feedback) are opinions. The independent signal is the
//      goal-run evaluator: verified-or-not on attempts that were served the lesson, compared with attempts that were not.
//      Only attempts that started AFTER the lesson existed count (held out from whatever produced it), and only
//      attempts in Cortex mode (plain-mode attempts never see lessons).
// A verdict is given only with enough data on both sides; otherwise it says "not enough data" rather than guessing.

const ls = require('./lesson-select');

// Official documentation hosts. Matching is on the URL's host (or a parent domain), never on the page title.
const OFFICIAL = [
  'docs.anthropic.com', 'docs.claude.com', 'platform.openai.com', 'developers.openai.com', 'learn.microsoft.com', 'docs.github.com', 'git-scm.com',
  'nodejs.org', 'developer.mozilla.org', 'docs.python.org', 'python.org', 'typescriptlang.org', 'react.dev', 'nextjs.org', 'vitejs.dev', 'docs.npmjs.com',
  'create.roblox.com', 'luau.org', 'rojo.space', 'lune-org.github.io', 'w3.org', 'whatwg.org', 'ietf.org', 'rfc-editor.org', 'kubernetes.io', 'docs.docker.com',
  'postgresql.org', 'sqlite.org', 'go.dev', 'doc.rust-lang.org', 'tailscale.com',
];
const MIN_EACH_SIDE = 5;

function hostOf(url) { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } }
function kindOf(url) {
  const h = hostOf(url);
  if (!h) return 'unknown';
  if (OFFICIAL.some((o) => h === o || h.endsWith('.' + o))) return 'official';
  if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(h)) return 'video';
  return 'other';
}

function techniqueProvenance(t) {
  const srcs = (Array.isArray(t.sources) ? t.sources : []).filter((s) => s && s.url);
  const urls = [...new Set(srcs.map((s) => s.url))];
  const kinds = urls.map(kindOf);
  const count = (k) => kinds.filter((x) => x === k).length;
  return { sources: urls.length, official: count('official'), video: count('video'), other: count('other') + count('unknown'), official_backed: count('official') > 0, single_source: urls.length < 2, official_urls: urls.filter((u) => kindOf(u) === 'official') };
}

const rate = (xs) => (xs.length ? Math.round((xs.filter((x) => x.pass).length / xs.length) * 1000) / 1000 : null);

/** Audit every Fetcher lesson in the vault (optionally one project's). → { lessons[], totals, method } */
function audit(store, { project, runs } = {}) {
  const lessons = project ? ls.lessonsIn(store, project) : store.list('note', {}).filter((r) => r.meta.fetcher_lesson); // no project: every lesson
  const all = runs || require('./goalrun').list(store.vault);
  const atts = [];
  for (const r of all) for (const a of r.attempts || []) {
    if (!a.eval || !a.context || a.context.mode !== 'cortex') continue;
    atts.push({ pass: a.eval.verdict === 'pass', at: Date.parse(a.started || r.created) || 0, lessons: a.context.lessons || [], project: r.project });
  }
  const out = lessons.map((rec) => {
    let techs = []; try { techs = JSON.parse(rec.meta.fetcher_lesson || '[]'); } catch { techs = []; }
    const per = techs.map((t) => ({ name: t.name, ...techniqueProvenance(t), self_reported: t.feedback ? { used: t.feedback.used || 0, helped: t.feedback.helped || 0, partly: t.feedback.partly || 0, didnt_help: t.feedback.failed || 0 } : null }));
    const born = Date.parse(rec.created) || 0;
    // held out: attempts after the lesson existed, in the projects it can be served to
    const pool = atts.filter((a) => a.at > born && (!rec.meta.project || a.project === rec.meta.project));
    const withIt = pool.filter((a) => a.lessons.includes(rec.id)); const without = pool.filter((a) => !a.lessons.includes(rec.id));
    const w = rate(withIt); const wo = rate(without);
    const enough = withIt.length >= MIN_EACH_SIDE && without.length >= MIN_EACH_SIDE;
    const lift = w !== null && wo !== null ? Math.round((w - wo) * 1000) / 1000 : null;
    const said = per.reduce((s, t) => s + (t.self_reported ? t.self_reported.helped : 0), 0); const saidNo = per.reduce((s, t) => s + (t.self_reported ? t.self_reported.didnt_help : 0), 0);
    let verdict = 'not enough data';
    if (enough) verdict = lift > 0.05 ? 'helped (evaluator)' : lift < -0.05 ? 'hurt (evaluator)' : 'no measurable effect';
    const flags = [];
    if (per.length && per.every((t) => !t.official_backed)) flags.push('no official source: every technique comes from videos or other sites');
    if (per.some((t) => t.single_source)) flags.push(`${per.filter((t) => t.single_source).length} of ${per.length} techniques rest on a single source`);
    if (enough && said > saidNo && lift < -0.05) flags.push('agents said it helped, but evaluated attempts did worse with it');
    return {
      lesson: rec.id, title: rec.title, project: rec.meta.project || null, created: rec.created, techniques: per,
      provenance: { techniques: per.length, official_backed: per.filter((t) => t.official_backed).length, single_source: per.filter((t) => t.single_source).length },
      held_out: { attempts_with: withIt.length, attempts_without: without.length, pass_rate_with: w, pass_rate_without: wo, lift, enough_data: enough },
      self_reported: { helped: said, didnt_help: saidNo }, verdict, flags,
    };
  });
  return {
    lessons: out,
    totals: { lessons: out.length, techniques: out.reduce((s, l) => s + l.provenance.techniques, 0), official_backed_techniques: out.reduce((s, l) => s + l.provenance.official_backed, 0), with_verdict: out.filter((l) => l.held_out.enough_data).length },
    method: `Provenance: official = the source URL's host is a known documentation site (${OFFICIAL.length} hosts). Usefulness: evaluator verdicts on Cortex-mode goal attempts that started after the lesson was saved, with vs without the lesson served; a verdict needs at least ${MIN_EACH_SIDE} attempts on each side. Agents' own feedback is shown separately and never counted as evidence.`,
  };
}

module.exports = { audit, kindOf, techniqueProvenance, OFFICIAL, MIN_EACH_SIDE };
