'use strict';
// Adaptive memory (2.6, W2): explainable ranking, staleness/contradiction flags, non-destructive consolidation
// proposals and scope-safe related-knowledge suggestions. Zero AI tokens, deterministic for a given vault + clock.
//  - ranking prior = importance (pinned, type, links) + recency + access evidence (memory_get usage). It only
//    nudges text relevance (bounded multiplier), so a strong keyword match is never buried by a popular note.
//  - flags are advice only: nothing is edited, demoted-by-deletion or removed.
//  - consolidation creates ONE NEW note with provenance; originals are untouched; undo removes the new note.
//  - scope: project notes are visible to their own project, system notes (no project) to all, and notes with
//    `shared: true` to all. Nothing else ever crosses a project boundary.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DAY = 864e5;
const STOP = new Set('the and for with this that from into your you our are was were has have had not but all any can will about what when which there their them they then than also just more most some such only over very use used using make made how why who out its get got one two new old'.split(' '));
const words = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));
const jaccard = (a, b) => { const A = new Set(a); const B = new Set(b); if (!A.size || !B.size) return 0; let i = 0; for (const x of A) if (B.has(x)) i++; return i / (A.size + B.size - i); };
const sid = (...p) => crypto.createHash('sha1').update(p.join('|')).digest('hex').slice(0, 12);
const ts = (r) => { const t = Date.parse(r.updated); return Number.isFinite(t) ? t : 0; };

// ---------- scope ----------
/** Can `rec` be shown to work on `project` (slug or undefined = no project context → everything the caller already passes)? */
function visible(rec, project) {
  if (rec.kind !== 'note') return true;
  if (!rec.meta.project) return true;              // system note
  if (rec.meta.shared === true || rec.meta.shared === 'true') return true; // explicitly shared
  return !!project && rec.meta.project === project;
}

// ---------- access evidence ----------
const accessFile = (vault) => path.join(vault, '.cortex', 'access.json');
const cache = new Map(); // vault -> { mtimeMs, data }
function loadAccess(vault) {
  try {
    const st = fs.statSync(accessFile(vault)); const c = cache.get(vault);
    if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.data;
    const data = JSON.parse(fs.readFileSync(accessFile(vault), 'utf8')); cache.set(vault, { mtimeMs: st.mtimeMs, size: st.size, data }); return data;
  } catch { return {}; }
}
/** Remember that these items were read (memory_get) or used. Best effort, never throws. */
function recordAccess(vault, ids, at = Date.now()) {
  try {
    const data = { ...loadAccess(vault) };
    for (const id of [].concat(ids)) { const e = data[id] || { n: 0 }; data[id] = { n: e.n + 1, last: at }; }
    const keys = Object.keys(data); if (keys.length > 5000) for (const k of keys.sort((a, b) => data[a].last - data[b].last).slice(0, keys.length - 5000)) delete data[k];
    fs.mkdirSync(path.dirname(accessFile(vault)), { recursive: true });
    fs.writeFileSync(accessFile(vault), JSON.stringify(data));
    cache.delete(vault);
  } catch { /* optional */ }
}

// ---------- ranking ----------
const TYPE_W = { decision: 0.6, memory: 0.4, reference: 0.3, plan: 0.2, idea: 0.1, note: 0.15, log: 0 };
/** Prior in [0,1] with named parts, so the ranking can be explained. */
function prior(store, rec, { now = Date.now(), access = {}, inlinks } = {}) {
  const age = Math.max(0, (now - ts(rec)) / DAY);
  const a = access[rec.id];
  const importance = (rec.meta.pinned === true ? 0.5 : 0) + (TYPE_W[rec.meta.type || 'note'] || 0) * 0.5 + Math.min(0.2, 0.05 * (inlinks === undefined ? store.backlinks(rec.id).length : inlinks));
  const recency = Math.exp(-age / 120);                                  // half-life ~83 days
  const evidence = a ? Math.min(1, Math.log1p(a.n) / Math.log(8)) * Math.exp(-Math.max(0, (now - a.last) / DAY) / 60) : 0;
  const total = Math.min(1, 0.4 * Math.min(1, importance) + 0.3 * recency + 0.3 * evidence);
  return { total: Math.round(total * 1000) / 1000, importance: Math.round(Math.min(1, importance) * 100) / 100, recency: Math.round(recency * 100) / 100, access: Math.round(evidence * 100) / 100 };
}

/**
 * Re-rank search hits with the prior. factor = 1 + strength*(prior-0.3), bounded to [0.85, 1.35] (default strength 0.8);
 * hits flagged stale/superseded are nudged down (never removed). Returns new hit objects with `why`.
 */
function rerank(store, hits, { now = Date.now(), strength = 0.8, flagged } = {}) {
  const access = loadAccess(store.vault);
  const fl = flagged || flaggedIds(store, { now });
  const out = hits.map((h) => {
    if (h.rec.kind !== 'note') return { ...h, why: undefined };
    const p = prior(store, h.rec, { now, access });
    let f = Math.max(0.85, Math.min(1.35, 1 + strength * (p.total - 0.3)));
    const flag = fl.get(h.rec.id);
    if (flag && flag.some((x) => x.kind === 'superseded' || x.kind === 'stale')) f *= 0.9;
    return { ...h, base: h.score, score: Math.round(h.score * f * 10) / 10, ...(flag ? { flags: flag.map((x) => x.kind) } : {}), why: { ...p, factor: Math.round(f * 100) / 100 } };
  });
  return out.sort((a, b) => b.score - a.score || (a.rec.updated < b.rec.updated ? 1 : -1));
}

// ---------- staleness / contradiction flags ----------
const NEG = /\b(not|never|no longer|don't|do not|doesn't|instead|deprecated|replaced|removed|stopped|avoid|cannot|can't)\b/i;
const MARK = /\b(superseded|deprecated|obsolete|outdated|no longer (?:valid|true|used))\b/i;
let _flagCache = null;
function flagsFor(store, { now = Date.now() } = {}) {
  const notes = store.list('note').filter((n) => !n.meta.agent_journal);
  const access = loadAccess(store.vault);
  const W = new Map(notes.map((n) => [n.id, { t: words(n.title), b: words(String(n.body).slice(0, 3000)) }]));
  const out = []; const seen = new Set();
  const add = (f) => { const k = f.kind + f.id + (f.other || ''); if (!seen.has(k)) { seen.add(k); out.push(f); } };
  const group = new Map(); // compare within one scope only (same project, or both system/shared-by-project-less)
  for (const n of notes) { const k = n.meta.project || '*'; (group.get(k) || group.set(k, []).get(k)).push(n); }
  for (const list of group.values()) {
    for (let i = 0; i < list.length && i < 800; i++) for (let j = i + 1; j < list.length && j < 800; j++) {
      const a = list[i]; const b = list[j];
      const tsim = jaccard(W.get(a.id).t, W.get(b.id).t);
      if (tsim < 0.5) continue;
      const [older, newer] = ts(a) <= ts(b) ? [a, b] : [b, a];
      const gap = (ts(newer) - ts(older)) / DAY;
      const bsim = jaccard(W.get(a.id).b.slice(0, 300), W.get(b.id).b.slice(0, 300));
      if (gap < 7 || bsim >= 0.85) continue; // near-identical text is a duplicate, not a conflict
      if (NEG.test(newer.body) !== NEG.test(older.body) || (NEG.test(newer.body) && bsim < 0.5)) add({ kind: 'conflict', id: older.id, other: newer.id, severity: 'warn', why: `"${newer.title}" is ${Math.round(gap)} days newer, covers the same topic and reads differently (negation/replacement wording). Check which is current.` });
      else add({ kind: 'superseded', id: older.id, other: newer.id, severity: 'info', why: `"${newer.title}" is ${Math.round(gap)} days newer on the same topic.` });
    }
  }
  for (const n of notes) {
    if (n.meta.superseded_by || MARK.test(String(n.body).slice(0, 400)) || (n.tags || []).includes('outdated')) add({ kind: 'superseded', id: n.id, other: n.meta.superseded_by ? String(n.meta.superseded_by) : undefined, severity: 'info', why: 'The note itself says it is superseded/outdated.' });
    const age = (now - ts(n)) / DAY;
    if (age > 365 && n.meta.pinned !== true && !access[n.id]) add({ kind: 'stale', id: n.id, severity: 'info', why: `Not changed for ${Math.round(age)} days and never read through Cortex.` });
  }
  return out;
}
// Flags are O(n^2) over notes, so they are cached until a note changes (count + newest update + usage file) or the day changes.
const _fc = new Map();
function flaggedIds(store, opts = {}) {
  let latest = ''; let n = 0; for (const r of store.items.values()) if (r.kind === 'note') { n++; if (r.updated > latest) latest = r.updated; }
  let am = 0; try { am = fs.statSync(accessFile(store.vault)).mtimeMs; } catch { /* none */ }
  const day = Math.floor((opts.now || Date.now()) / DAY);
  const key = `${n}|${latest}|${am}|${day}`; const c = _fc.get(store.vault);
  if (c && c.key === key) return c.m;
  const m = new Map(); for (const f of flagsFor(store, opts)) (m.get(f.id) || m.set(f.id, []).get(f.id)).push(f);
  _fc.set(store.vault, { key, m }); return m;
}

// ---------- consolidation (non-destructive) ----------
const stateFile = (vault) => path.join(vault, '.cortex', 'memrank.json');
const loadState = (vault) => { try { return JSON.parse(fs.readFileSync(stateFile(vault), 'utf8')); } catch { return { dismissed: [], applied: [] }; } };
const saveState = (vault, s) => { fs.mkdirSync(path.dirname(stateFile(vault)), { recursive: true }); fs.writeFileSync(stateFile(vault), JSON.stringify(s, null, 1)); };

/** Groups of near-duplicate notes in the same scope, each with a ready-to-create merged draft. Nothing is changed. */
function proposals(store, { limit = 20 } = {}) {
  const st = loadState(store.vault); const gone = new Set([...st.dismissed, ...st.applied.map((a) => a.id)]);
  const notes = store.list('note').filter((n) => !n.meta.agent_journal && !n.meta.consolidated_from);
  const covered = store.list('note').flatMap((n) => [].concat(n.meta.consolidated_from || []));
  const W = new Map(notes.map((n) => [n.id, { t: words(n.title), b: words(String(n.body).slice(0, 4000)) }]));
  const parent = new Map(notes.map((n) => [n.id, n.id])); const find = (x) => (parent.get(x) === x ? x : (parent.set(x, find(parent.get(x))), parent.get(x)));
  for (let i = 0; i < notes.length && i < 1000; i++) for (let j = i + 1; j < notes.length && j < 1000; j++) {
    const a = notes[i]; const b = notes[j];
    if ((a.meta.project || '') !== (b.meta.project || '')) continue; // never merge across scopes
    const tsim = jaccard(W.get(a.id).t, W.get(b.id).t); const bsim = jaccard(W.get(a.id).b, W.get(b.id).b);
    if (bsim >= 0.7 || (tsim >= 0.6 && bsim >= 0.4)) parent.set(find(a.id), find(b.id));
  }
  const groups = new Map(); for (const n of notes) (groups.get(find(n.id)) || groups.set(find(n.id), []).get(find(n.id))).push(n);
  const out = [];
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const ids = g.map((x) => x.id).sort(); const id = sid('consolidate', ...ids);
    if (gone.has(id) || ids.every((x) => covered.includes(x))) continue;
    const newest = [...g].sort((a, b) => ts(b) - ts(a));
    out.push({ id, kind: 'consolidate', project: g[0].meta.project, sources: ids, title: `${newest[0].title} (consolidated)`, why: `${g.length} notes in the same scope cover the same thing. Applying creates one NEW merged note that cites each source; the originals stay unchanged.`, draft: draftBody(newest) });
  }
  return out.slice(0, limit);
}
function draftBody(newestFirst) {
  const parts = ['> Consolidated by Cortex. Sources are kept unchanged; see "Provenance" below.', ''];
  const seenLines = new Set();
  for (const n of newestFirst) {
    const lines = String(n.body).split(/\r?\n/).filter((l) => l.trim() && !/^#\s/.test(l)).filter((l) => { const k = l.trim().toLowerCase().replace(/\s+/g, ' '); if (seenLines.has(k)) return false; seenLines.add(k); return true; });
    if (lines.length) parts.push(`## From ${n.title} (${String(n.updated).slice(0, 10)})`, '', ...lines, '');
  }
  parts.push('## Provenance', '', ...newestFirst.map((n) => `- [[${n.title}]] (${n.id}, updated ${String(n.updated).slice(0, 10)})`));
  return parts.join('\n');
}
/** Create the merged note. Returns { note, undoId }. Originals are not touched; undo removes the new note. */
function applyProposal(store, id, { by = 'you' } = {}) {
  const p = proposals(store, { limit: 100000 }).find((x) => x.id === id);
  if (!p) throw new Error('That proposal is no longer valid (already applied, dismissed or the notes changed).');
  const note = store.create('note', { title: p.title, project: p.project, type: 'memory', consolidated_from: p.sources, body: p.draft });
  const entry = require('./undo').list(store.vault, 5).find((e) => e.op === 'create' && e.itemId === note.id);
  const state = loadState(store.vault); state.applied.push({ id, at: new Date().toISOString(), by, note: note.id, sources: p.sources, undoId: entry && entry.id }); saveState(store.vault, state);
  store.log({ agent: by, action: 'memory.consolidate', summary: `Consolidated ${p.sources.length} notes into "${note.title}" (originals kept)`, ref: note.id });
  return { note: { id: note.id, title: note.title }, sources: p.sources, undoId: entry && entry.id };
}
function dismissProposal(vault, id) { const s = loadState(vault); if (!s.dismissed.includes(id)) s.dismissed.push(id); saveState(vault, s); return { ok: true }; }

// ---------- related knowledge ----------
/** Notes related to `ref` that it doesn't link to yet, limited to what is visible from the note's own scope. */
function related(store, ref, { limit = 5 } = {}) {
  const r = store.must(ref); const project = r.meta.project;
  const wa = words(`${r.title} ${r.title} ${String(r.body).slice(0, 2000)}`);
  const out = [];
  for (const n of store.list('note')) {
    if (n.id === r.id || n.meta.agent_journal || !visible(n, project)) continue;
    if ((r.links || []).includes(n.id) || (n.links || []).includes(r.id)) continue;
    const s = jaccard(wa, words(`${n.title} ${n.title} ${String(n.body).slice(0, 2000)}`));
    if (s >= 0.12) out.push({ id: n.id, title: n.title, project: n.meta.project || null, score: Math.round(s * 100) / 100, why: `${Math.round(s * 100)}% shared wording; not linked yet` });
  }
  return out.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1)).slice(0, limit);
}

/** Pick notes for a brief: relevance to `text` (cheap BM25 via the store) blended with the prior, scope-safe. */
function select(store, project, text, { limit = 15, now = Date.now() } = {}) {
  const pool = store.list('note', { project, limit: undefined }).filter((r) => !r.meta.agent_journal);
  if (pool.length <= limit && !String(text || '').trim()) return pool;
  const access = loadAccess(store.vault); const fl = flaggedIds(store, { now });
  const rel = new Map();
  if (String(text || '').trim()) for (const h of store.search(String(text).slice(0, 400), { kind: 'note', project, limit: 100 })) rel.set(h.rec.id, h.score);
  const mx = Math.max(1, ...rel.values());
  const scored = pool.map((r) => { const p = prior(store, r, { now, access }); const f = fl.get(r.id); return { r, s: (rel.get(r.id) || 0) / mx + 0.6 * p.total - (f && f.some((x) => x.kind !== 'stale') ? 0.1 : 0) + (r.meta.pinned === true ? 0.3 : 0), flags: f }; });
  return scored.sort((a, b) => b.s - a.s || (a.r.id < b.r.id ? -1 : 1)).slice(0, limit).map((x) => x.r);
}

module.exports = { visible, prior, rerank, flagsFor, flaggedIds, proposals, applyProposal, dismissProposal, related, select, recordAccess, loadAccess };
