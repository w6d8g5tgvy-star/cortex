'use strict';
// W1: source retry/error records, lesson schema + comprehension check, retrieval relevance on the frozen fixture.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('../src/source-retry');
const S = require('../src/lesson-schema');
const guard = require('../src/lesson-guard');
const fetcher = require('../src/fetcher');
const { Store } = require('../src/store');
const { evaluate } = require('./lessons-relevance-eval');

let n = 0; const ok = (m) => { n++; console.log('  ✓', m); };
const noSleep = { sleep: async () => {}, rand: () => 0.5 };

(async () => {
  // --- retry ---
  let calls = 0;
  assert.equal(await R.withRetry(async () => { if (++calls < 3) throw new Error('socket hang up'); return 'fine'; }, { ...noSleep, retries: 2 }), 'fine');
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(R.withRetry(async () => { calls++; throw new Error('HTTP 404 page unavailable'); }, noSleep), (e) => e.attempts === 1 && e.kind === 'gone');
  assert.equal(calls, 1, 'permanent errors are not retried');
  const waits = [];
  await assert.rejects(R.withRetry(async () => { throw new Error('request timed out'); }, { retries: 3, base: 100, jitter: 0, sleep: async (ms) => waits.push(ms) }), (e) => e.attempts === 4 && e.kind === 'timeout');
  assert.deepEqual(waits, [100, 200, 400], 'exponential backoff');
  ok('transient errors retry with exponential backoff; permanent ones fail at once; errors carry attempts + kind');

  // --- acquire never throws; empty is an error record ---
  const bad = await R.acquire('https://x.example/a', async () => { throw new Error('ENOTFOUND x.example'); }, { ...noSleep, retries: 1 });
  assert.equal(bad.ok, false); assert.equal(bad.kind, 'network'); assert.equal(bad.attempts, 2); assert.ok(bad.at && bad.source);
  const empty = await R.acquire('s', async () => '   ', noSleep);
  assert.equal(empty.ok, false); assert.equal(empty.kind, 'empty');
  const good = await R.acquire('s', async () => ['x'], noSleep);
  assert.equal(good.ok, true); assert.deepEqual(good.value, ['x']);
  assert.equal((await R.acquire('s', async () => { throw null; }, noSleep)).ok, false);
  ok('acquire() returns per-source error records (network/empty/unknown) and never throws');

  // --- schema ---
  const full = { name: 'Cache summaries', when: 'agent reopens the same files', do: 'Write a short summary once and reuse it', why: 'saves tokens', sources: [{ url: 'u1', score: 80, evidence: 'at 1:10' }, { url: 'u2', score: 70, evidence: 'at 3:00' }] };
  assert.ok(S.check(full).ok && S.check(full, { strict: true }).ok);
  for (const [k, v] of [['when', ''], ['do', ''], ['sources', []], ['name', '']]) assert.equal(S.check({ ...full, [k]: v }).ok, false, `missing ${k}`);
  assert.equal(S.check({ ...full, do: 'a long enough sentence without the instruction hint here' }, { strict: true }).ok, false);
  const p = S.toPortable(full);
  assert.deepEqual(Object.keys(p).sort(), ['confidence', 'evidence', 'name', 'single_source', 'sources', 'technique', 'thin', 'when_to_use', 'why']);
  assert.equal(p.single_source, false);
  const one = S.toPortable({ ...full, sources: [full.sources[0]] });
  assert.equal(one.single_source, true); assert.ok(one.confidence < p.confidence, 'two independent sources are more confident than one');
  assert.ok(S.confidence({ ...full, feedback: { helped: 3 } }) > S.confidence({ ...full, feedback: { failed: 3 } }));
  assert.equal(S.confidence({ ...full, sources: [] }), 0);
  assert.ok(/Confidence: .*single source/.test(S.toText({ ...full, sources: [full.sources[0]] })));
  ok('schema: trigger + action + source required; portable form carries evidence, sources, confidence, single-source flag');

  // --- guard carries confidence / single_source; teach rejects incomplete techniques ---
  const g = guard.guard([full, { ...full, name: 'Solo', sources: [full.sources[0]] }]);
  assert.equal(g.active[0].single_source, false); assert.equal(g.active[1].single_source, true); assert.ok(g.active[1].confidence > 0);
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-w1-'));
  const store = new Store(vault);
  const job = { topic: 'schema gate', threshold: 60, models: {}, plan: { topic: 'Schema gate lesson' }, videos: [{ id: 'g1', title: 'G1', score: 80, verdict: 'worth it', review: { techniques: [
    { name: 'Good one', when: 'building a form', do: 'check contrast on every control', why: 'a11y', evidence: '0:30' },
    { name: 'No action', when: 'whenever', do: '', why: 'x', evidence: '1:00' },
    { name: 'No trigger given', do: 'write the plan first', why: 'x', evidence: '2:00' },
  ] } }] };
  const l = fetcher.teach(store, job);
  const meta = store.get(l.id).meta;
  const kept = JSON.parse(meta.fetcher_lesson); const rej = JSON.parse(meta.fetcher_rejected);
  assert.deepEqual(kept.map((t) => t.name).sort(), ['Good one', 'No trigger given']);
  assert.ok(kept.find((t) => t.name === 'No trigger given').trigger_inferred, 'derived trigger is flagged');
  assert.equal(l.rejected, 1); assert.equal(rej[0].name, 'No action'); assert.ok(rej[0].problems.includes('missing action (what to do)'));
  assert.ok(kept.every((t) => typeof t.confidence === 'number' && t.single_source === true), 'single-source flagged');
  ok('teach: techniques carry confidence + single_source; empty-action rejected, missing trigger derived and flagged');
  const part = S.partition([{ name: 'No source', when: 'always', do: 'do the thing now', sources: [] }, full]);
  assert.equal(part.rejected.length, 1); assert.ok(part.rejected[0].problems.includes('missing source')); assert.equal(part.valid.length, 1);
  ok('partition rejects sourceless techniques with reasons');

  // --- retrieval relevance regression (frozen fixture; baseline P@3 0.531, P@1 0.75, MRR 0.844) ---
  const m3 = evaluate(3); const m1 = evaluate(1);
  console.log('   fixture P@1', m1.precision, 'P@3', m3.precision, 'R@3', m3.recall, 'MRR', m3.mrr);
  assert.ok(m3.precision >= 0.8, 'P@3 >= 0.8'); assert.ok(m1.precision >= 0.85, 'P@1 >= 0.85'); assert.ok(m3.mrr >= 0.9, 'MRR >= 0.9'); assert.ok(m3.recall >= 0.8, 'recall@3 >= 0.8'); assert.equal(m3.empty, 0);
  ok('retrieval meets the frozen-fixture floor');

  console.log(`All ${n} W1 lesson checks passed.`);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
