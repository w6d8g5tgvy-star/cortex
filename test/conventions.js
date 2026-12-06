'use strict';
// 2.8 convention distilling: a rule shared by several separate evaluator findings is stated once in the goal brief.
// Generic (no language or game knowledge), needs agreement across goals, ignores non-sentinel values. Offline.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const C = require('../src/conventions');
const GC = require('../src/goalcontext');
const I = require('../src/intel');

let n = 0;
const ok = (name) => { n++; console.log('  ✓ ' + name); };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-conv-'));

try {
  console.log('Convention distilling');
  assert.deepStrictEqual(C.cases('15 checks, 2 failed | FAIL a (held-out): a missing id: expected nil, got 1 | FAIL a: a big total: expected 3, got 4'),
    [{ case: 'a missing id', outcome: 'nil' }]);
  assert.deepStrictEqual(C.cases('AssertionError: parse(""): expected null, but got 0'), [{ case: 'parse("")', outcome: 'null' }]);
  assert.deepStrictEqual(C.cases('negative amount: expected an error, got 5'), [{ case: 'negative amount', outcome: 'an error' }]);
  ok('reads "<case>: expected <outcome>, got <actual>" from Lua- and Node-style output; plain values are not conventions');

  const f = (id, cause) => ({ id, cause });
  assert.deepStrictEqual(C.distil([f('f1', 'x: expected nil, got 1 | y: expected nil, got 2')]), [], 'one finding is not enough');
  const d = C.distil([f('f1', 'a missing id: expected nil, got 1 | text id: expected nil, got 1'), f('f2', 'a negative value: expected nil, got 10'), f('f3', 'x: expected 7, got 8'), f('f4', 'y: expected 7, got 9')]);
  assert.strictEqual(d.length, 1); assert.strictEqual(d[0].outcome, 'nil'); assert.strictEqual(d[0].support, 2);
  assert.deepStrictEqual(d[0].examples, ['a missing id', 'a negative value', 'text id'], 'examples alternate between findings');
  ok('a convention needs 2+ separate findings that agree on a sentinel outcome');

  const store = new Store(path.join(root, 'vault'));
  store.create('project', { title: 'Game' }); store.create('project', { title: 'Other' });
  const goal = { project: 'game', goal: 'Build the shop', acceptance: ['Buying works'], context: 'cortex' };
  const before = GC.compile(store, goal, 'Do it');
  assert.ok(!/conventions inferred/.test(before.text)); assert.deepStrictEqual(before.served.conventions, []);
  I.failures.record(store.vault, { task: 'checkpoints', cause: '7 checks, 1 failed | FAIL cp (held-out): a missing index: expected nil, got 1', type: 'test-failure', project: 'game', source: 'goal-evaluator' });
  I.failures.record(store.vault, { task: 'score', cause: '9 checks, 1 failed | FAIL sc (held-out): a coin value given as text: expected nil, got 10', type: 'test-failure', project: 'game', source: 'goal-evaluator' });
  I.failures.record(store.vault, { task: 'unrelated agent report', cause: 'thing: expected nil, got 2', type: 'bug', project: 'game' });
  const after = GC.compile(store, goal, 'Do it');
  assert.ok(/conventions inferred from repeated check failures/.test(after.text) && /expected \*\*nil\*\*/.test(after.text) && /a coin value given as text/.test(after.text));
  assert.strictEqual(after.served.conventions.length, 1); assert.strictEqual(after.served.conventions[0].support, 2);
  assert.ok(after.text.indexOf('conventions inferred') < after.text.indexOf('## Your goal'), 'the goal stays last');
  ok('the goal brief states the convention once 2 evaluator findings agree, and records it as served');

  // A similar later failure is merged into the earlier record: its new cases must not be lost (seen in Coin Run run 2).
  const task = 'Create the round timer · tests pass';
  const r1 = I.failures.record(store.vault, { task, cause: '29 checks, 1 failed | FAIL round (held-out): a zero duration: expected nil, got { state = "waiting" }', type: 'test-failure', project: 'game', source: 'goal-evaluator' });
  const r2 = I.failures.record(store.vault, { task, cause: '29 checks, 2 failed | FAIL round (held-out): a negative tick: expected nil, got 20 | FAIL round (held-out): a missing tick: expected nil, got 20', type: 'test-failure', project: 'game', source: 'goal-evaluator' });
  assert.ok(r2.merged && r2.id === r1.id && r2.count === 2, 'similar failure merged');
  assert.ok(/a negative tick/.test(r2.cause) && /a missing tick/.test(r2.cause) && /a zero duration/.test(r2.cause), 'merged cause keeps old and new cases: ' + r2.cause);
  assert.ok(r2.cause.indexOf('a negative tick') < r2.cause.indexOf('a zero duration'), 'newest cases first');
  assert.strictEqual(r2.causes.length, 2);
  const r3 = I.failures.record(store.vault, { task, cause: r2.causes[1], type: 'test-failure', project: 'game', source: 'goal-evaluator' });
  assert.strictEqual(r3.causes.length, 2, 'a repeated cause is not stored twice');
  assert.ok(C.distil(I.failures.all(store.vault).filter((f) => f.source === 'goal-evaluator'))[0].examples.includes('a missing tick'));
  ok('merging a similar failure keeps the new cases (newest first) and the rule sees them');

  assert.ok(!/conventions inferred/.test(GC.compile(store, { ...goal, project: 'other' }, 'Do it').text), 'other projects do not get it');
  assert.ok(!/conventions inferred/.test(GC.compile(store, { ...goal, context: 'plain' }, 'Do it').text), 'plain context gets nothing');
  ok('only the same project, and never in plain mode');

  console.log(`\n${n} convention checks passed`);
} finally { fs.rmSync(root, { recursive: true, force: true }); }
