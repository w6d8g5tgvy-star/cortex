'use strict';
// Planner for team runs: approved goal -> task graph with roles, independent QA, and a worker count that fits the
// work and the budget. Pure functions only (no store, no launching): team.createRun consumes the result, and the
// approval boundaries (explicit plan, user approval before any agent starts) are unchanged.

// Role profiles. tier is a model TIER, not a model name; teamlaunch maps tier -> model only when the user approved
// per-role models. "light" is for read-only/bounded work, "strong" is never a default (cost).
const ROLES = {
  researcher: { tier: 'light', writes: false, brief: 'Collect source-grounded facts. Do not change project files.' },
  builder: { tier: 'standard', writes: true, brief: 'Implement the task inside its file scope and check your own work.' },
  tester: { tier: 'standard', writes: true, brief: 'Write and run tests for the work it depends on. Report real results, never guess.' },
  reviewer: { tier: 'standard', writes: false, brief: 'Independently verify the work against its acceptance criteria. You did not build it. Do not edit it; report ok:false with concrete findings if it falls short.' },
};
const TIER_MODEL = { light: 'haiku', standard: 'sonnet', strong: 'opus' };
const roleOf = (r) => (ROLES[r] ? r : 'builder');
const tierOf = (r) => ROLES[roleOf(r)].tier;
const modelForRole = (r) => TIER_MODEL[tierOf(r)];

/** Throws a clear error for unknown refs / self reference / duplicate titles / cycles. Returns dependency index lists. */
function validateGraph(tasks) {
  const titles = new Map();
  tasks.forEach((t, i) => { const k = String(t.title || '').trim(); if (!k) throw new Error(`Task #${i} has no title`); titles.set(k, titles.has(k) ? -1 : i); });
  const deps = tasks.map((t, i) => [].concat(t.depends_on === undefined ? [] : t.depends_on).map((d) => {
    const k = String(d).trim();
    const j = titles.has(k) ? titles.get(k) : (/^\d+$/.test(k) ? Number(k) : undefined);
    if (j === -1) throw new Error(`Task "${tasks[i].title}" depends on "${d}", which matches more than one task title; use an index`);
    if (j === undefined || j < 0 || j >= tasks.length) throw new Error(`Task "${tasks[i].title}" depends on unknown task "${d}"`);
    if (j === i) throw new Error(`Dependency cycle: "${tasks[i].title}" depends on itself`);
    return j;
  }));
  const state = tasks.map(() => 0); const stack = [];
  const visit = (i) => {
    if (state[i] === 2) return;
    if (state[i] === 1) throw new Error(`Dependency cycle: ${stack.slice(stack.indexOf(i)).concat(i).map((k) => `"${tasks[k].title}"`).join(' -> ')}`);
    state[i] = 1; stack.push(i); deps[i].forEach(visit); stack.pop(); state[i] = 2;
  };
  tasks.forEach((_, i) => visit(i));
  return deps;
}

/** Level of each task = longest dependency chain below it. Tasks on one level are independent of each other. */
function levels(deps) {
  const lv = deps.map(() => -1);
  const f = (i) => (lv[i] >= 0 ? lv[i] : (lv[i] = deps[i].length ? 1 + Math.max(...deps[i].map(f)) : 0));
  deps.forEach((_, i) => f(i));
  return lv;
}

/** Widest set of tasks that can run at the same time (largest level; a safe lower bound on useful parallelism). */
function width(tasks) {
  const lv = levels(validateGraph(tasks)); const c = {};
  lv.forEach((l) => { c[l] = (c[l] || 0) + 1; });
  return Math.max(0, ...Object.values(c));
}

/**
 * How many workers a plan deserves. Never above `max` (default 5), never above the usage budget (maxRuns: each
 * worker needs at least one run), 1 for small plans (a pilot showed teams can cost more than working solo).
 * Review steps are not counted as parallel width for sizing: they wait for their builder anyway.
 */
function suggestWorkers(tasks, { budget = {}, max = 5, smallPlan = 3 } = {}) {
  const real = tasks.length;
  if (!real) return { workers: 1, reason: 'empty plan' };
  if (real <= smallPlan) return { workers: 1, reason: `only ${real} task(s): one worker is cheaper and not slower` };
  let w = Math.min(width(tasks), max); let reason = `${w} independent task(s) can run together`;
  const runs = Number(budget.maxRuns) > 0 ? Number(budget.maxRuns) : Infinity;
  if (w > runs) { w = Math.max(1, Math.floor(runs)); reason = `limited to ${w} by the run budget (${runs})`; }
  else if (runs < real && w > 1) { w = Math.max(1, Math.min(w, Math.floor(runs / 2))); reason = `budget of ${runs} runs is tight for ${real} tasks: ${w} worker(s)`; }
  return { workers: Math.max(1, w), reason };
}

/**
 * Turn an approved goal's decomposition into a plan. `steps` is the explicit decomposition (title, role, depends_on,
 * description, acceptance, scope, priority). With qa (default true) every builder task that writes files gets a
 * reviewer task that depends on it; downstream tasks wait for the review, not just the build.
 */
function planFromGoal({ goal, steps, qa = true, budget, maxWorkers } = {}) {
  if (!String(goal || '').trim()) throw new Error('goal is required');
  if (!Array.isArray(steps) || !steps.length) throw new Error('steps are required: an explicit decomposition of the approved goal');
  validateGraph(steps); // early, clear error on cycles/unknown refs
  const tasks = steps.map((s) => ({ ...s, role: roleOf(s.role), depends_on: [].concat(s.depends_on === undefined ? [] : s.depends_on) }));
  const idx = new Map(); steps.forEach((s, i) => idx.set(String(s.title).trim(), i));
  const asIndex = (d) => { const k = String(d).trim(); return idx.has(k) ? idx.get(k) : Number(k); };
  const out = []; const reviewOf = new Map();
  if (qa) tasks.forEach((t, i) => { if (t.role === 'builder' || t.role === 'tester') reviewOf.set(i, tasks.length + reviewOf.size); });
  tasks.forEach((t) => out.push({ ...t, depends_on: t.depends_on.map((d) => { const j = asIndex(d); return reviewOf.has(j) ? reviewOf.get(j) : j; }) }));
  for (const [i] of reviewOf) {
    const t = tasks[i];
    out.push({ title: `Review: ${t.title}`, role: 'reviewer', review_of: i, depends_on: [i], priority: t.priority,
      description: `Independently verify "${t.title}". ${t.description || ''}`.trim(), acceptance: t.acceptance && t.acceptance.length ? t.acceptance : ['meets the task description'], ...(t.scope ? { scope: t.scope } : {}) });
  }
  validateGraph(out);
  const sized = suggestWorkers(out, { budget, max: maxWorkers || 5 });
  return { goal: String(goal).trim(), tasks: out, workers: sized.workers, workers_reason: sized.reason, roles: out.map((t) => ({ title: t.title, role: t.role, tier: tierOf(t.role) })) };
}

// Reusable team shapes. expand(goal-specific titles) -> steps for planFromGoal.
const SHAPES = {
  feature: { name: 'Feature: research, build, test', description: 'Research the approach, build, then test; every build is reviewed independently.',
    steps: (g) => [{ title: `Research: ${g}`, role: 'researcher' }, { title: `Build: ${g}`, role: 'builder', depends_on: [0] }, { title: `Test: ${g}`, role: 'tester', depends_on: [1] }] },
  bugfix: { name: 'Bug fix', description: 'Reproduce and diagnose, fix, verify.',
    steps: (g) => [{ title: `Diagnose: ${g}`, role: 'researcher' }, { title: `Fix: ${g}`, role: 'builder', depends_on: [0] }] },
  research: { name: 'Research sprint', description: 'Parallel researchers, then a synthesis.',
    steps: (g, n = 3) => [...Array.from({ length: n }, (_, k) => ({ title: `Research angle ${k + 1}: ${g}`, role: 'researcher' })), { title: `Synthesize findings: ${g}`, role: 'builder', depends_on: Array.from({ length: n }, (_, k) => k) }] },
  parallel_build: { name: 'Parallel build', description: 'Independent modules built side by side, then an integration test.',
    steps: (g, n = 3) => [...Array.from({ length: n }, (_, k) => ({ title: `Build part ${k + 1}: ${g}`, role: 'builder', scope: [`part${k + 1}/`] })), { title: `Integration test: ${g}`, role: 'tester', depends_on: Array.from({ length: n }, (_, k) => k) }] },
};
function fromShape(shape, goal, opts = {}) {
  const s = SHAPES[shape]; if (!s) throw new Error(`Unknown team shape "${shape}" (have: ${Object.keys(SHAPES).join(', ')})`);
  return planFromGoal({ goal, steps: s.steps(goal, opts.parts), qa: opts.qa !== false, budget: opts.budget, maxWorkers: opts.maxWorkers });
}

module.exports = { ROLES, TIER_MODEL, SHAPES, roleOf, tierOf, modelForRole, validateGraph, levels, width, suggestWorkers, planFromGoal, fromShape };
