'use strict';
// Serve Fetcher lessons like Skills (progressive disclosure): an agent sees only the few techniques that fit
// its task — one line each, with the lesson id to read in full — instead of every lesson in the vault.
// Free (no AI): term overlap ranking + hard dedupe across lessons.

const STOP = new Set('a an and are as at be by can do for from how i in into is it its make my of on or so that the this to use using we what when with you your will should into about after before more most than then them they these those our out over up via vs was were which who why'.split(' '));
const stem = (w) => w.replace(/(ingly|edly|ing|ed|ies|es|s|ly)$/, (m) => (m === 'ies' ? 'y' : '')).replace(/(.)\1$/, '$1').replace(/(?<=..[^e])e$/, '');
const terms = (s) => [...new Set(String(s || '').toLowerCase().match(/[a-z0-9][a-z0-9+#.-]{1,}/g) || [])].filter((w) => !STOP.has(w) && w.length > 2).map(stem);
// Small domain synonym groups: a task says "slow", a lesson says "performance". Expansion is query-side only, so
// a synonym hit counts less than an exact word (SYN_WEIGHT).
const SYN_GROUPS = [
  'slow slower sluggish latency performance speed hang', 'bug broken fail failing failure error crash regression defect', 'flaky random intermittent nondeterministic unreliable',
  'ship deploy release publish production rollout', 'revert rollback undo restore', 'timeout retry rate backoff throttle', 'repeat again reread reopen duplicate redundant',
  'accessible accessibility contrast focus keyboard', 'phone mobile responsive layout', 'token context memory forgetful limit window', 'delegate handoff subagent helper',
  'done finished complete acceptance criteria verify', 'instruction rule claude.md prompt', 'import bulk batch csv rows', 'json schema parse malformed field',
];
const SYN = new Map();
for (const g of SYN_GROUPS) { const ws = g.split(' ').map((w) => stem(w)); for (const w of ws) SYN.set(w, [...new Set([...(SYN.get(w) || []), ...ws.filter((x) => x !== w)])]); }
const SYN_WEIGHT = 0.5;
const jaccard = (a, b) => { const A = new Set(a); const B = new Set(b); let i = 0; for (const x of A) if (B.has(x)) i++; return A.size + B.size ? i / (A.size + B.size - i) : 0; };

function lessonsIn(store, project) {
  const notes = project ? [...store.list('note', { project }), ...store.list('note', { scope: 'system' })] : store.list('note', { scope: 'system' });
  return notes.filter((r) => r.meta.fetcher_lesson);
}

/**
 * Pick the techniques that fit `text` (a task or prompt). → [{ lesson, title, name, line, score }]
 * At most `max` (default 5), at most 3 from one lesson, near-duplicates dropped, quarantined ones never included.
 */
function select(store, { project, text, max = 5, minScore = 1, minRel = 0, relCut = 0.6 } = {}) {
  const want = terms(text);
  if (!want.length) return [];
  const W = new Set(want);
  const SW = new Set(); // synonym-expanded words not already in the task
  for (const w of want) for (const x of SYN.get(w) || []) if (!W.has(x)) SW.add(x);
  // Gather every technique first, so each word can be weighted by how rare it is across techniques: long advice
  // texts share generic words ("test", "run", "update"), which used to make techniques match almost any prompt.
  const all = [];
  for (const rec of lessonsIn(store, project)) {
    let techs = [];
    try { techs = JSON.parse(rec.meta.fetcher_lesson || '[]'); } catch { continue; }
    const topic = terms(rec.title.replace(/^Lesson:\s*/i, ''));
    for (const t of techs) if (t.safety !== 'quarantine') all.push({ rec, t, topic, own: terms([t.name, t.when, t.do].join(' ')) });
  }
  const df = new Map();
  for (const a of all) for (const w of new Set([...a.own, ...a.topic])) df.set(w, (df.get(w) || 0) + 1);
  // Normalised to 0–1 so `minRel` means the same in a vault with 5 techniques or 500 (≈ "distinctive words matched").
  const idf = (w) => Math.log(1 + all.length / (1 + (df.get(w) || 0))) / Math.log(1 + all.length || 2);
  const cands = [];
  for (const { rec, t, topic, own } of all) {
    const ownHits = own.filter((w) => W.has(w));
    const topicHits = topic.filter((w) => W.has(w));
    const synOwn = own.filter((w) => SW.has(w)); const synTopic = topic.filter((w) => SW.has(w));
    const hit = ownHits.length + SYN_WEIGHT * synOwn.length; const topicHit = topicHits.length + SYN_WEIGHT * synTopic.length;
    const rel = [...new Set([...ownHits, ...topicHits])].reduce((s, w) => s + idf(w), 0) + SYN_WEIGHT * [...new Set([...synOwn, ...synTopic])].reduce((s, w) => s + idf(w), 0); // how distinctive the overlap is
    const score = hit * 2 + topicHit + (t.trust === 'high' ? 1 : t.trust === 'low' ? -0.5 : 0) + Math.min(2, (t.sources || []).length - 1) * 0.5;
    if (hit + topicHit >= minScore && rel >= minRel) cands.push({ rec, t, own, score: score + rel });
  }
  cands.sort((a, b) => b.score - a.score);
  // Drop the weak tail: a technique scoring far below the best match is noise (it only shares a generic word).
  if (cands.length) { const floor = cands[0].score * relCut; for (let i = cands.length - 1; i > 0 && cands[i].score < floor; i--) cands.pop(); }
  const out = [];
  const perLesson = {};
  for (const c of cands) {
    if (out.length >= max) break;
    if ((perLesson[c.rec.id] || 0) >= 3) continue;
    if (out.some((o) => jaccard(o.own, c.own) >= 0.5 || jaccard(terms(o.name), terms(c.t.name)) >= 0.6)) continue; // hard dedupe
    perLesson[c.rec.id] = (perLesson[c.rec.id] || 0) + 1;
    // Only a few techniques are served, so serve the full advice: the 150-character preview cut off the crucial
    // details (found by the Train AI experiment: a clipped lesson taught a model only half the format).
    const cl = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
    const when = c.t.when ? `when ${String(c.t.when).replace(/^\s*when\s+/i, '')} → ` : '';
    const line = `${c.t.name}: ${cl(when, 200)}${cl(c.t.do, 900)}${require('./lesson-guard').marker(c.t)}`;
    out.push({ lesson: c.rec.id, title: c.rec.title, name: c.t.name, line, score: c.score, own: c.own });
  }
  return out.map(({ own, ...o }) => o);
}

/** Markdown lines for a brief / prompt hook. Empty when nothing fits. */
function briefLines(picks) {
  if (!picks.length) return [];
  return [...picks.map((p) => `- ${p.line} (from ${p.lesson})`), '', 'Use these only if they fit. Read the full lesson with memory_get when you use one, say which technique you used, and report back with lesson_feedback if that tool is available.'];
}

module.exports = { select, briefLines, terms, lessonsIn };
