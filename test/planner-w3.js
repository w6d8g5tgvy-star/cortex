'use strict';
// W3: planner (goal -> graph, roles, QA, sizing), reviewer independence, recovery, escalation, budget, pause/stop.
// Fake launcher only: no agent is ever started.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const team = require('../src/team');
const pause = require('../src/pause');
const planner = require('../src/planner');
const orchestra = require('../src/orchestra');
const tl = require('../src/teamlaunch');

let passed = 0;
const ok = (n) => { passed++; console.log('  ✓', n); };
const mk = () => { const v = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-w3-')); const s = new Store(v); s.create('project', { title: 'Shop' }); return { v, s }; };
const rec = () => { const calls = []; return { calls, launch: (x) => { calls.push(x); } }; };
const cleanup = (v) => fs.rmSync(v, { recursive: true, force: true });

(async () => {
// 1. cycle detection: clear error with the path, nothing created
{
  assert.throws(() => planner.validateGraph([{ title: 'A', depends_on: ['C'] }, { title: 'B', depends_on: ['A'] }, { title: 'C', depends_on: ['B'] }]), /Dependency cycle: "A" -> "C" -> "B" -> "A"/);
  assert.throws(() => planner.planFromGoal({ goal: 'g', steps: [{ title: 'A', depends_on: ['A'] }] }), /depends on itself/);
  assert.throws(() => planner.planFromGoal({ goal: '', steps: [{ title: 'A' }] }), /goal is required/);
  assert.throws(() => planner.planFromGoal({ goal: 'g', steps: [] }), /steps are required/);
  const { v, s } = mk(); const n = s.list('task').length;
  assert.throws(() => team.createRun(s, { project: 'shop', tasks: [{ title: 'X', depends_on: ['Y'] }, { title: 'Y', depends_on: ['X'] }] }), /Dependency cycle/);
  assert.strictEqual(s.list('task').length, n); cleanup(v);
  ok('cycles, self-dependency, empty goal/steps give clear errors and create nothing');
}

// 2. planFromGoal: roles, tiers, a reviewer per builder, downstream waits for review
{
  const p = planner.planFromGoal({ goal: 'Add login', steps: [{ title: 'Research', role: 'researcher' }, { title: 'Build', role: 'builder', depends_on: ['Research'] }, { title: 'Docs', role: 'builder', depends_on: ['Build'] }] });
  const titles = p.tasks.map((t) => t.title);
  assert.deepStrictEqual(titles, ['Research', 'Build', 'Docs', 'Review: Build', 'Review: Docs']);
  assert.deepStrictEqual(p.tasks[2].depends_on, [3], 'Docs waits for the review of Build, not just the build');
  assert.strictEqual(p.tasks[3].role, 'reviewer'); assert.strictEqual(p.tasks[3].review_of, 1);
  assert.strictEqual(planner.tierOf('researcher'), 'light'); assert.strictEqual(planner.tierOf('nonsense'), 'standard');
  assert.strictEqual(planner.planFromGoal({ goal: 'g', qa: false, steps: [{ title: 'A' }] }).tasks.length, 1);
  const f = planner.fromShape('feature', 'Search'); assert.ok(f.tasks.some((t) => t.role === 'tester') && f.tasks.some((t) => t.role === 'reviewer'));
  assert.throws(() => planner.fromShape('nope', 'x'), /Unknown team shape/);
  ok('planFromGoal assigns roles/tiers, adds independent review steps and rewires dependents; shapes expand');
}

// 3. dynamic sizing: small work = 1 worker, wide work scales, budget is never exceeded
{
  const small = [{ title: 'A' }, { title: 'B' }, { title: 'C' }];
  assert.strictEqual(planner.suggestWorkers(small).workers, 1);
  const wide = Array.from({ length: 8 }, (_, i) => ({ title: 'T' + i }));
  assert.strictEqual(planner.suggestWorkers(wide).workers, 5, 'capped at 5');
  assert.strictEqual(planner.suggestWorkers(wide, { max: 3 }).workers, 3);
  assert.strictEqual(planner.suggestWorkers(wide, { budget: { maxRuns: 2 } }).workers, 2, 'never more workers than budgeted runs');
  assert.strictEqual(planner.suggestWorkers(wide, { budget: { maxRuns: 1 } }).workers, 1);
  assert.ok(planner.suggestWorkers(wide, { budget: { maxRuns: 10 } }).workers <= 5);
  const chain = Array.from({ length: 6 }, (_, i) => ({ title: 'S' + i, depends_on: i ? [i - 1] : [] }));
  assert.strictEqual(planner.suggestWorkers(chain).workers, 1, 'a serial chain gains nothing from a team');
  const { v, s } = mk();
  const r = team.createRun(s, { project: 'shop', workers: 'auto', budget: { maxRuns: 2 }, tasks: wide });
  assert.strictEqual(r.slots.length, 2); assert.ok(team.get(s, r.runId).workers_reason);
  cleanup(v);
  ok('suggestWorkers: small=1, serial=1, wide scales to cap, never above budget; workers:"auto" in createRun');
}

// 4. reviewer is never the builder's slot (2 slots) or session (1 slot)
{
  const { v, s } = mk();
  const p = planner.planFromGoal({ goal: 'g', steps: [{ title: 'Build', role: 'builder' }] });
  const r = team.createRun(s, { project: 'shop', workers: 2, tasks: p.tasks });
  const R = rec();
  team.tick(s, r.runId, { launch: R.launch });
  assert.strictEqual(R.calls.length, 1); assert.strictEqual(R.calls[0].task.role, 'builder');
  const builderSlot = R.calls[0].slot;
  team.report(s, r.runId, { taskId: r.tasks[0].id, ok: true, summary: 'built' });
  team.tick(s, r.runId, { launch: R.launch });
  assert.strictEqual(R.calls.length, 2); assert.strictEqual(R.calls[1].task.role, 'reviewer'); assert.strictEqual(R.calls[1].task.tier, 'standard');
  assert.notStrictEqual(R.calls[1].slot, builderSlot, 'reviewer runs on a different slot');
  assert.notStrictEqual(R.calls[1].session, R.calls[0].session);
  cleanup(v);
  const m = mk();
  const r1 = team.createRun(m.s, { project: 'shop', workers: 1, tasks: p.tasks }); const R1 = rec();
  team.tick(m.s, r1.runId, { launch: R1.launch }); team.report(m.s, r1.runId, { taskId: r1.tasks[0].id, ok: true });
  team.tick(m.s, r1.runId, { launch: R1.launch });
  assert.strictEqual(R1.calls[1].task.role, 'reviewer'); assert.ok(/-qa$/.test(R1.calls[1].session), 'single slot: separate -qa session'); assert.notStrictEqual(R1.calls[1].session, R1.calls[0].session);
  cleanup(m.v);
  ok('independent QA: reviewer never shares the builder slot/session');
}

// 5. lease race: two sessions claim one task, exactly one wins
{
  const { v, s } = mk();
  const t = s.create('task', { title: 'Race', project: 'shop' });
  const a = (() => { try { return orchestra.claim(s, t.id, 'claude-code', 'sess-a'); } catch (e) { return e; } })();
  const b = (() => { try { return orchestra.claim(s, t.id, 'claude-code', 'sess-b'); } catch (e) { return e; } })();
  assert.strictEqual([a, b].filter((x) => x instanceof Error).length, 1, 'exactly one claimer wins');
  assert.strictEqual(s.get(t.id).meta.owner_session, a instanceof Error ? 'sess-b' : 'sess-a');
  cleanup(v);
  ok('lease race: two claimers, one wins');
}

// 6. recovery: expired lease -> back to ready, attempts counted, escalate after N failures; survives restart (fresh Store)
{
  const { v, s } = mk();
  const r = team.createRun(s, { project: 'shop', workers: 1, leaseMs: 1000, maxRetries: 1, tasks: [{ title: 'Flaky' }] });
  const R = rec(); let now = 1e12;
  team.tick(s, r.runId, { launch: R.launch, now: () => now });
  now += 5000; // worker went silent; "process restarts" = a brand-new Store + module state from disk
  const s2 = new Store(v);
  const t2 = team.tick(s2, r.runId, { launch: R.launch, now: () => now });
  assert.strictEqual(t2.released.length, 1);
  assert.strictEqual(R.calls.length, 2, 'task relaunched after the lease expired');
  assert.strictEqual(team.get(s2, r.runId).tasks[0].fails, 1);
  now += 5000; team.tick(s2, r.runId, { launch: R.launch, now: () => now });
  const st = team.status(s2, r.runId);
  assert.strictEqual(st.blocked.length, 1, 'blocked after maxRetries+1 attempts'); assert.strictEqual(st.needs_user.length, 1);
  assert.strictEqual(R.calls.length, 2, 'no further attempts once escalated');
  assert.strictEqual(s2.get(r.tasks[0].id).meta.status, 'blocked');
  cleanup(v);
  ok('expired lease requeues with attempt counter, escalates to the user after maxRetries, safe across restart');
}

// 7. orphan: task marked running but no slot holds it (crash between writes) is requeued
{
  const { v, s } = mk();
  const r = team.createRun(s, { project: 'shop', workers: 1, tasks: [{ title: 'Orphan' }] });
  team.tick(s, r.runId, { launch: rec().launch });
  team.update(s, r.runId, (run) => { run.slots[0].task = null; });
  const R = rec(); team.tick(s, r.runId, { launch: R.launch });
  assert.strictEqual(R.calls.length, 1); assert.strictEqual(team.get(s, r.runId).tasks[0].fails, 1);
  cleanup(v);
  ok('orphaned running task is recovered on the next tick');
}

// 8. pause / stop / budget / usage limit
{
  const { v, s } = mk();
  const r = team.createRun(s, { project: 'shop', workers: 2, budget: { maxRuns: 1 }, tasks: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] });
  pause.pause(v, { by: 'you', reason: 'test' }); const R = rec();
  assert.strictEqual(team.tick(s, r.runId, { launch: R.launch }).paused, true); assert.strictEqual(R.calls.length, 0);
  pause.resume(v);
  team.tick(s, r.runId, { launch: R.launch }); assert.strictEqual(R.calls.length, 1, 'budget of 1 run');
  team.report(s, r.runId, { taskId: R.calls[0].task.id, ok: true });
  assert.strictEqual(team.tick(s, r.runId, { launch: R.launch }).budget_exhausted, true); assert.strictEqual(R.calls.length, 1);
  const r2 = team.createRun(s, { project: 'shop', workers: 1, tasks: [{ title: 'L' }] });
  team.stopRun(s, r2.runId); assert.strictEqual(team.tick(s, r2.runId, { launch: R.launch }).stopped, true); assert.strictEqual(R.calls.length, 1);
  const r3 = team.createRun(s, { project: 'shop', workers: 1, tasks: [{ title: 'U' }] }); let now = 1e12;
  team.tick(s, r3.runId, { launch: R.launch, now: () => now });
  team.report(s, r3.runId, { taskId: r3.tasks[0].id, ok: false, summary: "You've hit your 5-hour limit", now: () => now });
  assert.strictEqual(team.get(s, r3.runId).tasks[0].fails, 0, 'usage limit is not a failure');
  assert.ok(team.tick(s, r3.runId, { launch: R.launch, now: () => now + 60000 }).limited, 'waits');
  const before = R.calls.length; team.tick(s, r3.runId, { launch: R.launch, now: () => now + 31 * 60000 });
  assert.strictEqual(R.calls.length, before + 1, 'resumes after the wait');
  cleanup(v);
  ok('pause, stop, run budget and usage-limit wait/resume behave');
}

// 9. launcher: role tier model is opt-in; MCP team_plan
{
  const { v, s } = mk();
  const r = team.createRun(s, { project: 'shop', tasks: [{ title: 'Research', role: 'researcher' }] });
  tl.approve(s, r.runId, { by: 'you', tool: 'claude' });
  assert.strictEqual(team.get(s, r.runId).launcher.roleModels, false);
  assert.strictEqual(planner.modelForRole('researcher'), 'haiku');
  assert.ok(/Your role: researcher/.test(tl.prompt({ id: 'r1' }, { id: 't', title: 'x', role: 'researcher' }, 'w1', 's', 'd')));
  const { createMcp } = require('../src/mcp'); const mcp = createMcp(s);
  const call = async (name, args) => { const res = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { agent: 'claude-code', id: 'boss', transport: 'stdio' }); return { err: res.result.isError, data: res.result.content[0].text }; };
  const before = s.list('task').length;
  const pr = await call('team_plan', { goal: 'Ship it', shape: 'feature' }); assert.ok(!pr.err); assert.ok(JSON.parse(pr.data).tasks.length >= 4);
  assert.ok((await call('team_plan', { goal: 'g', steps: [{ title: 'A', depends_on: ['B'] }, { title: 'B', depends_on: ['A'] }] })).err, 'cycle is an error');
  assert.strictEqual(s.list('task').length, before, 'team_plan creates nothing');
  const cr = await call('team_create', { project: 'shop', workers: 'auto', tasks: JSON.parse(pr.data).tasks }); assert.ok(!cr.err, cr.data);
  cleanup(v);
  ok('role-based model is opt-in (off by default), prompt carries the role brief');
}
console.log(`All ${passed} planner-w3 checks passed.`);
})().catch((e) => { console.error(e); process.exit(1); });
