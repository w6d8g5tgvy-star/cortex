'use strict';
// Measures lesson retrieval: precision@k / recall@k / MRR on the frozen fixture. `node test/lessons-relevance-eval.js` prints numbers.
const path = require('path');
const ls = require('../src/lesson-select');
const fx = require('./fixtures/lesson-relevance.json');

function fakeStore() {
  const notes = fx.lessons.map((l, i) => ({ id: `notes/l${i}`, title: l.title, meta: { fetcher_lesson: JSON.stringify(l.techniques.map((t) => ({ ...t, sources: [{ url: `u${i}a`, score: 70 }, { url: `u${i}b`, score: 70 }] }))) } }));
  return { list: () => notes };
}

function evaluate(k = 3) {
  const store = fakeStore();
  let p = 0, r = 0, mrr = 0, empty = 0;
  const detail = [];
  for (const t of fx.tasks) {
    const picks = ls.select(store, { text: t.text, max: k });
    const names = picks.map((x) => x.name);
    const hits = names.filter((n) => t.relevant.includes(n)).length;
    p += names.length ? hits / names.length : 0;
    r += hits / t.relevant.length;
    const first = names.findIndex((n) => t.relevant.includes(n));
    mrr += first >= 0 ? 1 / (first + 1) : 0;
    if (!names.length) empty++;
    detail.push({ task: t.text, names, hits });
  }
  const n = fx.tasks.length;
  return { k, tasks: n, precision: +(p / n).toFixed(3), recall: +(r / n).toFixed(3), mrr: +(mrr / n).toFixed(3), empty, detail };
}

module.exports = { evaluate };
if (require.main === module) {
  for (const k of [1, 3]) { const { detail, ...m } = evaluate(k); console.log(JSON.stringify(m)); if (process.argv.includes('-v') && k === 3) for (const d of detail) console.log(d.hits, '|', d.task, '=>', d.names.join(', ')); }
}
