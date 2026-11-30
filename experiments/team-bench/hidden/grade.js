'use strict';
// Hidden grader: node grade.js <repoDir> → prints JSON {task: {passed, total}}, never shown to agents.
const path = require('path'); const assert = require('assert');
const dir = path.resolve(process.argv[2]);
const load = (m) => { const p = path.join(dir, 'src', m + '.js'); delete require.cache[p]; return require(p); };
const results = {};
function grade(name, cases) {
  let passed = 0; let mod;
  try { mod = load(name); } catch (e) { results[name] = { passed: 0, total: cases.length, error: 'load: ' + e.message }; return; }
  for (const c of cases) { try { c(mod); passed++; } catch { /* failed case */ } }
  results[name] = { passed, total: cases.length };
}
const throws = (fn) => assert.throws(fn);
grade('slugify', [
  (s) => assert.strictEqual(s('Hello World'), 'hello-world'),
  (s) => assert.strictEqual(s('  Crème Brûlée!  '), 'creme-brulee'),
  (s) => assert.strictEqual(s('Straße & Æsir'), 'strasse-aesir'),
  (s) => assert.strictEqual(s('a---b___c'), 'a-b-c'),
  (s) => assert.strictEqual(s('!!!'), ''),
  (s) => assert.strictEqual(s(''), ''),
  (s) => assert.strictEqual(s('abc def ghi', { maxLength: 7 }), 'abc-def'),
  (s) => assert.strictEqual(s('abcd efgh', { maxLength: 5 }), 'abcd'),
  (s) => assert.strictEqual((s.slugify || s)('Ünïcödé 2026'), 'unicode-2026'),
]);
grade('duration', [
  (d) => assert.strictEqual(d('1h30m'), 5400),
  (d) => assert.strictEqual(d('2d 4h'), 187200),
  (d) => assert.strictEqual(d('1.5h'), 5400),
  (d) => assert.strictEqual(d('90s'), 90),
  (d) => assert.strictEqual(d('45'), 45),
  (d) => assert.strictEqual(d('30M 1H'), 5400),
  (d) => throws(() => d('')),
  (d) => throws(() => d('5x')),
  (d) => throws(() => d('1h 2h')),
  (d) => throws(() => d('-5m')),
]);
grade('lru', [
  (L) => { const c = new L(2); c.set('a', 1).set('b', 2); assert.strictEqual(c.get('a'), 1); c.set('c', 3); assert.strictEqual(c.has('b'), false); assert.deepStrictEqual([...c.keys()], ['a', 'c']); },
  (L) => { const c = new L(2); c.set('a', 1).set('b', 2); c.has('a'); c.set('c', 3); assert.strictEqual(c.has('a'), false); },
  (L) => { const c = new L(1); c.set('a', 1); c.set('a', 2); assert.strictEqual(c.size, 1); assert.strictEqual(c.get('a'), 2); },
  (L) => { const c = new L(3); c.set(1, 'x'); c.delete(1); assert.strictEqual(c.size, 0); assert.strictEqual(c.get(1), undefined); },
  (L) => { throws(() => new L(0)); throws(() => new L(1.5)); },
  (L) => { const c = new L(1000); for (let i = 0; i < 200000; i++) c.set(i, i); assert.strictEqual(c.size, 1000); const t = Date.now(); for (let i = 0; i < 200000; i++) c.get(i % 1000 + 199000); assert(Date.now() - t < 1500); },
  (L) => { const c = new L(3); c.set('a', 1).set('b', 2).set('c', 3); c.get('a'); c.set('b', 9); assert.deepStrictEqual([...c.keys()], ['c', 'a', 'b']); },
]);
grade('csv', [
  (p) => assert.deepStrictEqual(p('a,b,c'), ['a', 'b', 'c']),
  (p) => assert.deepStrictEqual(p('"a,b",c'), ['a,b', 'c']),
  (p) => assert.deepStrictEqual(p('"say ""hi""",x'), ['say "hi"', 'x']),
  (p) => assert.deepStrictEqual(p('a,,b'), ['a', '', 'b']),
  (p) => assert.deepStrictEqual(p(','), ['', '']),
  (p) => assert.deepStrictEqual(p(' a , b '), [' a ', ' b ']),
  (p) => assert.deepStrictEqual(p('a;"b;c"', { delimiter: ';' }), ['a', 'b;c']),
  (p) => throws(() => p('"abc')),
  (p) => assert.deepStrictEqual(p('""'), ['']),
]);
const total = Object.values(results).reduce((a, r) => a + r.total, 0); const passed = Object.values(results).reduce((a, r) => a + r.passed, 0);
console.log(JSON.stringify({ results, passed, total }));
