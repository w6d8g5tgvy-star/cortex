'use strict';
// W2 adaptive memory: ranking, flags, consolidation (non-destructive + undo), scope safety, overlap dedupe, and a
// frozen recall fixture that prints raw before/after numbers (baseline = BM25 + title boost as in 2.5.0).
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Store, titleBoost } = require('../src/store');
const mr = require('../src/memrank');
const ctx = require('../src/context');
const undo = require('../src/undo');
const fx = require('./fixtures/recall-w2.json');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
const DAY = 864e5; const NOW = Date.now();
const setUpdated = (st, id, ageDays) => { const f = st.fileOf(id); const iso = new Date(NOW - ageDays * DAY).toISOString(); fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/updated: "?[^"\r\n]+"?/, `updated: "${iso}"`)); };
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

function build(extraFillers = 0) {
  const v = fs.mkdtempSync(path.join(os.tmpdir(), 'w2-')); let st = new Store(v);
  st.create('project', { title: 'shop' }); st.create('project', { title: 'game' });
  const ids = {};
  for (const n of fx.notes) {
    const r = st.create('note', { title: n.title, body: n.body, project: n.project, type: n.type || 'note', pinned: n.pinned || undefined, shared: n.shared || undefined });
    ids[n.key] = r.id;
  }
  for (let i = 0; i < extraFillers; i++) st.create('note', { title: `Filler topic ${i} ${['alpha', 'beta', 'gamma', 'delta'][i % 4]}`, body: `Unrelated filler text number ${i} about gardening, weather and cooking ${i % 7}.`, project: i % 2 ? 'shop' : 'game' });
  st = new Store(v);
  for (const n of fx.notes) setUpdated(st, ids[n.key], n.age);
  st = new Store(v);
  for (const n of fx.notes) for (let k = 0; k < (n.reads || 0); k++) mr.recordAccess(v, ids[n.key], NOW - 2 * DAY);
  return { v, st, ids };
}
const rev = (ids) => Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
function run(st, q, project, mode) {
  const f = project ? { scope: 'project+system', projectScope: st.resolveProject(project) } : {};
  let hits = titleBoost(st.search(q, { limit: 12, ...f }), q);
  if (mode === 'new') hits = mr.rerank(st, hits, { now: NOW });
  return hits.slice(0, 6).map((h) => h.rec.id);
}
function metrics(st, ids, mode) {
  const R = rev(ids); let p1 = 0; let h3 = 0; let rr = 0; let cov = 0; let tot = 0;
  for (const q of fx.queries) {
    const got = run(st, q.q, q.project, mode).map((i) => R[i]);
    const exp = new Set(q.expect);
    if (exp.has(got[0])) p1++;
    if (got.slice(0, 3).some((k) => exp.has(k))) h3++;
    const first = got.findIndex((k) => exp.has(k)); if (first >= 0) rr += 1 / (first + 1);
    for (const e of exp) { tot++; if (got.includes(e)) cov++; }
  }
  const n = fx.queries.length;
  return { 'precision@1': +(p1 / n).toFixed(3), 'hit@3': +(h3 / n).toFixed(3), MRR: +(rr / n).toFixed(3), 'coverage@6': +(cov / tot).toFixed(3), queries: n };
}

{
  const { v, st, ids } = build();
  // 1) ranking
  const before = metrics(st, ids, 'base'); const after = metrics(st, ids, 'new');
  console.log('  recall fixture (raw):'); console.log('    baseline 2.5.0:', JSON.stringify(before)); console.log('    with memrank :', JSON.stringify(after));
  assert.ok(after['precision@1'] >= before['precision@1'] && after.MRR >= before.MRR && after['coverage@6'] >= before['coverage@6'], 'ranking must not be worse than the baseline on the frozen fixture');
  ok('re-ranking does not regress the frozen recall fixture');
  const hit = mr.rerank(st, titleBoost(st.search('deploy process', { limit: 12 }), 'deploy process'), { now: NOW })[0];
  assert.ok(hit.why && ['importance', 'recency', 'access', 'factor'].every((k) => k in hit.why) && hit.why.factor >= 0.85 && hit.why.factor <= 1.35, 'explainable and bounded');
  assert.strictEqual(JSON.stringify(mr.rerank(st, st.search('deploy', { limit: 12 }), { now: NOW }).map((h) => h.rec.id)), JSON.stringify(mr.rerank(st, st.search('deploy', { limit: 12 }), { now: NOW }).map((h) => h.rec.id)), 'deterministic');
  ok('ranking is explainable (why parts), bounded and deterministic');

  // 2) flags (advice only)
  const snap = fs.readFileSync(st.fileOf(ids['deploy-old']), 'utf8');
  const flags = mr.flagsFor(st, { now: NOW });
  const f = (id, kind) => flags.find((x) => x.id === ids[id] && (!kind || x.kind === kind));
  assert.ok(f('deploy-old', 'conflict'), 'old deploy note conflicts with the newer one that says "no longer"');
  assert.ok(f('css-old'), 'old layout superseded by the newer one');
  assert.ok(!f('deploy-new'), 'the newer note is not flagged');
  assert.ok(!flags.some((x) => x.id === ids['farm'] || x.id === ids['pay-decision']), 'current notes are not flagged');
  assert.strictEqual(fs.readFileSync(st.fileOf(ids['deploy-old']), 'utf8'), snap, 'flags never modify notes');
  ok('stale/superseded/conflicting notes are flagged, nothing is edited');

  // 3) consolidation: non-destructive + undo
  const pro = mr.proposals(st);
  const dup = st.create('note', { title: 'Database backup schedule copy', body: 'Postgres backups run nightly at 02:00 and are kept for 14 days in the backup bucket.', project: 'shop' });
  const pro2 = mr.proposals(st);
  assert.ok(pro2.length > pro.length && pro2.some((p) => p.sources.includes(dup.id) && p.sources.includes(ids['db-backup'])), 'near-duplicate group proposed');
  assert.ok(!pro2.some((p) => p.sources.some((s) => s.startsWith('notes/game/')) && p.sources.some((s) => s.startsWith('notes/shop/'))), 'never merges across projects');
  const origs = [dup.id, ids['db-backup']].map((i) => fs.readFileSync(st.fileOf(i), 'utf8'));
  const prop = pro2.find((p) => p.sources.includes(dup.id));
  const res = mr.applyProposal(st, prop.id, { by: 'test' });
  const merged = st.get(res.note.id);
  assert.ok(merged && merged.meta.consolidated_from.includes(dup.id) && /Provenance/.test(merged.body) && merged.body.includes(ids['db-backup']), 'merged note cites its sources');
  assert.deepStrictEqual([dup.id, ids['db-backup']].map((i) => fs.readFileSync(st.fileOf(i), 'utf8')), origs, 'originals untouched');
  assert.ok(res.undoId, 'undo id returned');
  assert.ok(!mr.proposals(st).some((p) => p.id === prop.id), 'applied proposal does not come back');
  undo.undo(st, res.undoId); assert.ok(!st.get(res.note.id), 'undo removes only the merged note'); assert.ok(st.get(dup.id) && st.get(ids['db-backup']));
  ok('consolidation creates one new note with provenance; originals untouched; undo works');

  // 4) scope safety
  const R = rev(ids);
  for (const lq of fx.leakQueries) {
    const got = new Set([...run(st, lq.q, lq.project, 'new'), ...mr.related(st, ids['deploy-new'], { limit: 50 }).map((x) => x.id)].map((i) => R[i]));
    for (const bad of lq.forbid) assert.ok(!got.has(bad), `${bad} leaked into ${lq.project}`);
  }
  assert.ok(run(st, 'what does hopper mean', 'shop', 'new').includes(ids['shared-glossary']), 'explicitly shared notes are reachable');
  assert.ok(run(st, 'commit messages imperative', 'shop', 'new').includes(ids['sys-commit']), 'system notes are reachable');
  assert.ok(!mr.related(st, ids['deploy-new'], { limit: 50 }).some((x) => x.project === 'game' && x.id !== ids['shared-glossary']), 'related() respects scope');
  assert.ok(mr.visible(st.get(ids['farm']), 'shop') === false && mr.visible(st.get(ids['farm']), 'game') === true);
  ok('project-scoped notes never leak; system and shared notes are reachable');
  const rl = mr.related(st, ids['refund']); assert.ok(rl.some((x) => x.id === ids['refund-old'] || x.id === ids['support']), 'related suggestions found'); ok('related-knowledge suggestions');

  // 5) overlap dedupe + budget
  const text = ['# Cortex brief', '', '## Your task: x (tasks/x)', 'do it', '', '### Project memories: notes/shop/', '',
    '- A (notes/shop/a): Postgres backups run nightly at 02:00 and are kept for 14 days in the backup bucket',
    '- B (notes/shop/b): Postgres backups run nightly at 02:00 and are kept for fourteen days in the backup bucket', '',
    '### System memories: notes/', '', '- C (notes/c): Postgres backups run nightly at 02:00 and are kept for 14 days in the backup bucket here', '- D (notes/d): something entirely different about commit message habits and style', ''].join('\n');
  const o = ctx.optimize(text, { budgetTokens: 6000 });
  assert.ok(o.stats.overlap >= 1 && !/\(notes\/c\)/.test(o.text) && /\(notes\/d\)/.test(o.text) && /do it/.test(o.text), JSON.stringify(o.stats));
  ok('overlapping passages are deduped, instructions and the task are kept');

  // 6) brief selection: task-relevant notes first
  const sel = mr.select(st, 'shop', 'database backups nightly retention', { limit: 3 }).map((r) => r.id);
  assert.strictEqual(sel[0], ids['db-backup'], 'relevant note leads the brief selection');
  const rel = (list) => list.filter((i) => [ids['db-backup'], ids['db-migrate']].includes(i)).length;
  const newestFirst = st.list('note', { project: 'shop', limit: 3 }).map((r) => r.id);
  console.log(`  brief relevance@3 (task "database backups nightly retention"): baseline(newest-first)=${rel(newestFirst)}/2 memrank=${rel(sel)}/2`);
  ok('brief note selection ranks by task relevance + prior');

  // 7) brief tokens and latency
  const brief = require('../src/brief'); st.create('task', { title: 'Check backups', body: 'Verify the nightly database backups. Done when retention is confirmed.', project: 'shop' });
  const b = brief.buildBrief(st, { project: 'shop', task: st.list('task')[0].id });
  console.log(`  brief tokens (fixture project, with memrank): ~${ctx.estimateTokens(b.text)}; stats ${JSON.stringify(b.contextStats)}`);
  const big = build(300);
  const time = (mode) => { const a = []; for (let i = 0; i < 40; i++) { const q = fx.queries[i % fx.queries.length]; const t0 = process.hrtime.bigint(); run(big.st, q.q, q.project, mode); a.push(Number(process.hrtime.bigint() - t0) / 1e6); } return med(a); };
  time('base'); const lb = time('base'); const ln = time('new');
  console.log(`  latency median over 40 searches on ${big.st.list('note').length} notes: baseline ${lb.toFixed(2)} ms, with memrank ${ln.toFixed(2)} ms`);
  assert.ok(ln < 250, 'search stays fast');
  ok('latency measured');
}
console.log(`\nAll ${passed} W2 memory checks passed.`);
