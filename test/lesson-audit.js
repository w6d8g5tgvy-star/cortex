'use strict';
// 2.8 lesson audit: provenance (official documentation or not, single source) and held-out usefulness from evaluator
// verdicts only, with no verdict when there is not enough data. Offline: no model runs.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const LA = require('../src/lesson-audit');
const { createMcp } = require('../src/mcp');

let n = 0;
const ok = (name) => { n++; console.log('  ✓ ' + name); };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-laudit-'));

try {
  console.log('Lesson audit');
  assert.strictEqual(LA.kindOf('https://nodejs.org/api/fs.html'), 'official');
  assert.strictEqual(LA.kindOf('https://create.roblox.com/docs/luau'), 'official');
  assert.strictEqual(LA.kindOf('https://www.youtube.com/watch?v=abc'), 'video');
  assert.strictEqual(LA.kindOf('https://nodejs.org.evil.example/x'), 'other', 'host match, not substring');
  assert.strictEqual(LA.kindOf('https://someblog.dev/nodejs.org'), 'other', 'path does not count');
  assert.strictEqual(LA.kindOf('not a url'), 'unknown');
  ok('official = the URL host is a documentation site; lookalike hosts and paths do not count');

  const store = new Store(path.join(root, 'vault'));
  store.create('project', { title: 'Game' });
  const yt = (id, score = 80) => ({ url: 'https://www.youtube.com/watch?v=' + id, title: 'video ' + id, score });
  const L1 = store.create('note', { title: 'Lesson: Testing parsers', project: 'game', body: 'x', fetcher_lesson: JSON.stringify([
    { name: 'Return null on bad input', when: 'parsers', do: 'return null', why: 'callers check', sources: [yt('a'), { url: 'https://nodejs.org/api/assert.html', title: 'assert', score: 90 }], feedback: { used: 4, helped: 4, partly: 0, failed: 0 } },
    { name: 'Table-driven tests', when: 'tests', do: 'use tables', why: 'coverage', sources: [yt('b')] },
  ]) });
  const L2 = store.create('note', { title: 'Lesson: Video only', project: 'game', body: 'y', fetcher_lesson: JSON.stringify([{ name: 'Tip', when: 'w', do: 'd', why: 'y', sources: [yt('c'), yt('d')], feedback: { used: 6, helped: 6, partly: 0, failed: 0 } }]) });

  const created = Date.parse(store.get(L1.id).created);
  const at = (mins) => new Date(created + mins * 60000).toISOString();
  const run = (project, attempts) => ({ id: 'g' + Math.random(), project, created: attempts[0].started, attempts });
  const att = (mins, pass, lessons, mode = 'cortex') => ({ started: at(mins), context: { mode, lessons }, eval: { verdict: pass ? 'pass' : 'fail' } });

  // too little data: no verdict
  let a = LA.audit(store, { runs: [run('game', [att(5, true, [L1.id]), att(6, false, [])])] });
  const l1 = a.lessons.find((x) => x.lesson === L1.id);
  assert.strictEqual(l1.verdict, 'not enough data');
  assert.deepStrictEqual(l1.provenance, { techniques: 2, official_backed: 1, single_source: 1 });
  assert.ok(l1.flags.some((f) => /1 of 2 techniques rest on a single source/.test(f)));
  const l2 = a.lessons.find((x) => x.lesson === L2.id);
  assert.ok(l2.flags.some((f) => /no official source/.test(f)), 'video-only lesson is flagged honestly');
  ok('provenance per technique: official-backed and single-source counted; video-only lessons flagged; no verdict on thin data');

  // held out: attempts BEFORE the lesson existed, plain-mode attempts and other projects never count
  const runs = [];
  for (let i = 0; i < 6; i++) runs.push(run('game', [att(10 + i, true, [L1.id])]));
  for (let i = 0; i < 6; i++) runs.push(run('game', [att(20 + i, i < 2, [])]));
  runs.push(run('game', [att(-60, false, [L1.id])])); // before the lesson: ignored
  runs.push(run('game', [att(30, false, [], 'plain')])); // plain mode: ignored
  runs.push(run('other', [att(31, false, [])])); // other project: ignored
  a = LA.audit(store, { runs });
  const h = a.lessons.find((x) => x.lesson === L1.id).held_out;
  assert.deepStrictEqual([h.attempts_with, h.attempts_without, h.pass_rate_with, h.pass_rate_without, h.enough_data], [6, 6, 1, 0.333, true]);
  assert.strictEqual(a.lessons.find((x) => x.lesson === L1.id).verdict, 'helped (evaluator)');
  ok('held-out usefulness: only Cortex-mode attempts after the lesson existed, in its project; verdict from evaluator pass rates');

  // agents say it helped, evaluator says it hurt → flagged, and self-reports never become the verdict
  const runs2 = [];
  for (let i = 0; i < 5; i++) runs2.push(run('game', [att(10 + i, false, [L2.id])]));
  for (let i = 0; i < 5; i++) runs2.push(run('game', [att(20 + i, true, [])]));
  const v2 = LA.audit(store, { runs: runs2 }).lessons.find((x) => x.lesson === L2.id);
  assert.strictEqual(v2.verdict, 'hurt (evaluator)'); assert.strictEqual(v2.self_reported.helped, 6);
  assert.ok(v2.flags.some((f) => /agents said it helped, but evaluated attempts did worse/.test(f)));
  ok('agent self-reports are shown separately; a contradiction with the evaluator is flagged');

  const viaTool = createMcp(store).tools.find((x) => x.name === 'fetcher_status').run({ audit: true, project: 'game' }, { agent: 'connector app' });
  assert.strictEqual(viaTool.totals.lessons, 2); assert.ok(/at least 5 attempts on each side/.test(viaTool.method));
  ok('fetcher_status audit: true returns the audit with its method stated');

  console.log(`\nAll ${n} lesson audit checks passed.`);
} catch (e) { console.error('✗', e); process.exitCode = 1; } finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
}
