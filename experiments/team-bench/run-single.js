'use strict';
// Arm: one model does all four tasks alone. Usage: node run-single.js <model> [label]
const { TASKS, freshRepo, grade, claude, sum, record } = require('./lib');

(async () => {
  const model = process.argv[2] || 'sonnet'; const label = process.argv[3] || `single-${model}`;
  const dir = freshRepo(label);
  const t0 = Date.now();
  const prompt = `You are working in a small Node.js project (this folder). Complete ALL four tasks in TASKS.md below. Write careful, correct implementations covering every rule in each task; write your own quick checks if useful (node -e ...). Do not change the exported names. Commit your work with git when done.\n\n${TASKS}`;
  const r = await claude(prompt, { cwd: dir, model, maxMinutes: 30 });
  const g = grade(dir);
  console.log(JSON.stringify(record({ arm: label, model, dir, wallMs: Date.now() - t0, runs: 1, ok: r.ok, score: `${g.passed}/${g.total}`, passed: g.passed, total: g.total, perTask: g.results, usage: sum([r]), modelUsage: r.modelUsage, failures: r.ok ? 0 : 1, note: r.ok ? '' : r.text.slice(0, 300) }), null, 1));
})();
