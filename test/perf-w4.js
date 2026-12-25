'use strict';
// W4: perf caches (correct invalidation, same facts) and the intelligence experiment engine (detect, propose,
// sandboxed experiment, recommend/reject with numbers, never auto-applied).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-w4-'));
process.env.USERPROFILE = path.join(tmp, 'home'); process.env.HOME = process.env.USERPROFILE;
const ok = (m) => console.log('  ✓ ' + m);

(async () => {
  console.log('W4 perf + experiments');
  const { Store } = require(path.join(ROOT, 'src', 'store.js'));
  const perf = require(path.join(ROOT, 'src', 'perf-cache.js'));
  const I = require(path.join(ROOT, 'src', 'intel'));
  const X = require(path.join(ROOT, 'src', 'intel', 'experiments.js'));
  const vault = path.join(tmp, 'vault');
  const store = new Store(vault); clearInterval(store.timer);
  store.create('project', { title: 'Shop', folder: path.join(tmp, 'shop') });

  // ---- search token cache: same results, invalidated by edits ----
  const a = store.create('note', { title: 'Alpha deploy', project: 'shop', body: 'We deploy with blue green.' });
  store.create('note', { title: 'Beta cache', project: 'shop', body: 'Redis cache for sessions.' });
  assert.deepEqual(store.search('deploy').map((h) => h.rec.id), [a.id]);
  assert.deepEqual(store.search('deploy').map((h) => h.rec.id), [a.id], 'second (cached) search is identical');
  store.update(a.id, { body: 'Now we ship with canary rollouts only.' });
  assert.equal(store.search('deploy').filter((h) => h.rec.id === a.id).length, 1, 'title still matches');
  assert.equal(store.search('canary')[0].rec.id, a.id, 'edited body is searchable at once (cache invalidated)');
  assert.ok(!store.search('green').some((h) => h.rec.id === a.id), 'removed text no longer matches');
  store.update(a.id, { title: 'Alpha rollout' });
  assert.ok(!store.search('deploy').some((h) => h.rec.id === a.id), 'renamed title drops the old term');
  // in-place mutation (no store.update) is also noticed because the cache validates the text
  const rec = store.get(a.id); rec.body = 'zebra crossing'; assert.equal(store.search('zebra')[0].rec.id, a.id);
  ok('search token cache: identical results, and edits, renames and in-place changes are never served stale');

  // ---- throttled scan ----
  let scans = 0; const fake = { scan: () => { scans++; return false; } };
  let t = 1000; const now = () => t;
  perf.throttledScan(fake, 250, now); perf.throttledScan(fake, 250, now); t += 100; perf.throttledScan(fake, 250, now);
  assert.equal(scans, 1, 'a burst shares one scan'); t += 300; perf.throttledScan(fake, 250, now); assert.equal(scans, 2, 'a later call scans again');
  perf.resetScanThrottle(fake); perf.throttledScan(fake, 250, now); assert.equal(scans, 3);
  // an out-of-process write is picked up once the window passes
  const file = path.join(vault, 'notes', 'outside.md'); fs.writeFileSync(file, '---\ntitle: Outside\n---\nwritten by a hook');
  perf.resetScanThrottle(store); perf.throttledScan(store, 250);
  assert.ok(store.get('notes/outside'), 'external file seen after a throttled scan');
  ok('scan throttle: bursts share one scan; external writes are still picked up');

  // ---- squeeze: same facts, fewer tokens ----
  const rows = [{ id: 'tasks/a', title: 'A', status: 'todo', tags: [], assignee: '', due: null, model: '' }, { id: 'tasks/b', title: 'B', status: 'doing', tags: ['x'], priority: 'high' }];
  const sq = perf.squeezeRows(rows);
  assert.ok(X.sameFacts(rows, sq), 'every non-empty fact is kept');
  assert.deepEqual(sq[0], { id: 'tasks/a', title: 'A', status: 'todo' }); assert.deepEqual(sq[1], rows[1]);
  assert.ok(JSON.stringify(sq).length < JSON.stringify(rows).length);
  assert.deepEqual(perf.squeezeRows({ commands_from_user: [] }), { commands_from_user: [] }, 'object replies keep always-present fields');
  assert.equal(perf.squeezeRows('text'), 'text');
  assert.ok(!X.sameFacts(rows, [{ id: 'tasks/a', title: 'A', status: 'done' }, rows[1]]), 'a changed fact is detected');
  // through MCP: task_list has the same facts
  const mcp = require(path.join(ROOT, 'src', 'mcp.js')).createMcp(store);
  const tl = async () => JSON.parse((await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_list', arguments: { project: 'shop' } } }, { local: true, agent: 't' })).result.content[0].text);
  store.create('task', { title: 'Ship it', project: 'shop', status: 'doing', priority: 'high' });
  const got = await tl(); assert.ok(got.some((x) => x.title === 'Ship it' && x.status === 'doing' && x.priority === 'high') && got.every((x) => !('tags' in x) || x.tags.length));
  ok('list compression: same facts, no empty fields; object replies untouched');

  // ---- weakness detection ----
  const w = I.engine.detect(store, { 'context:x': { value: 4000, n: 30, label: 'open-task list payload' }, 'search:first-ms': { value: 250, n: 1, label: 'search latency' }, 'success:claude · opus': { value: 0.4, n: 8, label: 'claude opus success' }, 'success:ok': { value: 0.95, n: 20 }, 'context:small': { value: 100, n: 3 } });
  assert.deepEqual(w.map((x) => x.kind).sort(), ['heavy-context', 'low-success', 'slow-search']);
  assert.equal(I.engine.detect(store, { 'success:few': { value: 0.1, n: 2 } }).length, 0, 'too few runs is not a weakness');
  const props = I.engine.proposeFromWeaknesses(store, w);
  assert.equal(props.length, 3); assert.ok(props.every((p) => p.status === 'proposed' && p.baseline && p.weakness));
  assert.equal(I.engine.proposeFromWeaknesses(store, w).length, 3); assert.equal(I.engine.all(vault).length, 3, 'proposals are not duplicated');
  ok('weakness detection: metrics over thresholds become proposals with baselines; healthy or thin data does not');

  // ---- experiments ----
  const vaultBefore = fs.readdirSync(vault).join(',');
  const heavy = props.find((p) => p.weakness.kind === 'heavy-context');
  let r = I.engine.experiment(store, heavy.id);
  // real stopwatch times: one hiccup on a busy computer is measured again, a real slowdown shows every time
  for (let i = 0; i < 2 && /p95 latency regressed/.test((r.experiment.reasons || []).join()); i++) r = I.engine.experiment(store, heavy.id);
  const e = r.experiment;
  assert.equal(e.verdict, 'recommend'); assert.equal(r.improvement.status, 'verified');
  assert.ok(e.baseline.tokens > e.candidate.tokens && e.candidate.correct_rate === 1 && e.candidate.rework_rate === 0);
  for (const k of ['p50_ms', 'p95_ms', 'tokens', 'correct_rate', 'rework_rate', 'n']) assert.ok(k in e.baseline && k in e.candidate, k);
  assert.equal(e.cost.actual_usd, 0); assert.ok(/API-price-equivalent/.test(e.cost.api_price_note) && /no model/.test(e.cost.actual_note));
  assert.ok(e.rollback && e.rollback.reversible && e.rollback.how); assert.equal(e.applied, false);
  assert.equal(r.improvement.recommendation.needsUserApproval, true);
  assert.notEqual(r.improvement.status, 'applied', 'a recommendation is never auto-applied');
  assert.equal(fs.readdirSync(vault).join(','), vaultBefore, 'the real vault is untouched');
  const slow = props.find((p) => p.weakness.kind === 'slow-search');
  const r2 = I.engine.experiment(store, slow.id); assert.equal(r2.experiment.verdict, 'recommend'); assert.ok(r2.experiment.candidate.p50_ms < r2.experiment.baseline.p50_ms);
  assert.throws(() => I.engine.experiment(store, props.find((p) => p.weakness.kind === 'low-success').id), /No deterministic benchmark/);
  // apply is still a separate user step
  assert.equal(I.engine.get(vault, heavy.id).status, 'verified');
  ok(`experiment recommends with numbers (tokens ${e.baseline.tokens} -> ${e.candidate.tokens}); nothing applied; vault untouched`);

  // ---- rejection paths (fixed numbers + a bad candidate) ----
  const base = { n: 5, p50_ms: 1, p95_ms: 2, tokens: 100, correct_rate: 1, rework_rate: 0 };
  assert.equal(X.decide(base, { ...base, tokens: 80 }).verdict, 'recommend');
  assert.equal(X.decide(base, { ...base, tokens: 99 }).verdict, 'reject', 'gain below the minimum effect');
  assert.ok(/correctness fell/.test(X.decide(base, { ...base, tokens: 50, correct_rate: 0.8 }).reasons.join()));
  assert.ok(/rework rose/.test(X.decide(base, { ...base, tokens: 50, rework_rate: 0.2 }).reasons.join()));
  assert.ok(/p95 latency regressed/.test(X.decide(base, { ...base, tokens: 50, p95_ms: 50 }).reasons.join()));
  assert.ok(/only 2 runs/.test(X.decide(base, { ...base, tokens: 50, n: 2 }).reasons.join()));
  const bad = I.engine.propose(vault, { title: 'Aggressive trimming', kind: 'setting', change: 'Truncate rows', baseline: { metric: 'payload tokens', value: 100, n: 5 }, higherIsBetter: false });
  const rr = I.engine.experiment(store, bad.id, { benchmark: { metric: 'payload tokens', unit: 'tokens', run: () => ({ baseline: { ms: 1, tokens: 100, correct: true, rework: 0 }, candidate: { ms: 1, tokens: 40, correct: false, rework: 1 } }) } });
  assert.equal(rr.experiment.verdict, 'reject'); assert.equal(rr.improvement.status, 'rejected'); assert.ok(/correctness fell/.test(rr.experiment.reasons.join()));
  assert.throws(() => I.engine.apply(store, bad.id), /Only verified/, 'a rejected proposal cannot be applied');
  ok('rejects when correctness or rework regress, latency regresses, the gain is too small, or runs are too few');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('All W4 checks passed.');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
