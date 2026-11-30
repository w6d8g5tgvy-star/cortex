'use strict';
// Team supervisor: planning, slots, retries, escalation, leases, pause/stop, restart, budget, parallel processes.
// A FAKE launcher is injected everywhere: no real agent is ever started.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Store } = require('../src/store');
const team = require('../src/team');
const pause = require('../src/pause');

let passed = 0;
const ok = (n) => { passed++; console.log('  ✓', n); };
const mk = () => { const v = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-team-')); const s = new Store(v); s.create('project', { title: 'Shop' }); return { v, s }; };
const recorder = () => { const calls = []; const launch = (x) => { calls.push(x); }; return { calls, launch }; };
const T = (title, extra = {}) => ({ title, description: `Do ${title}`, acceptance: ['it works'], ...extra });

(async () => {
  // 1. createRun: tasks, deps by index and title, persisted state, cycles rejected before anything is created
  {
    const { v, s } = mk();
    const r = team.createRun(s, { project: 'shop', workers: 2, tasks: [T('A'), T('B', { depends_on: [0] }), T('C', { depends_on: ['A', 'B'], scope: ['src/c.js'] })] });
    assert.ok(fs.existsSync(path.join(v, '.cortex', 'team', r.runId + '.json')));
    const [a, b, c] = r.tasks.map((t) => s.get(t.id));
    assert.strictEqual(b.meta.depends_on, a.id);
    assert.strictEqual(c.meta.depends_on, `${a.id}, ${b.id}`);
    assert.ok(/Acceptance criteria/.test(a.body) && /src\/c\.js/.test(c.body));
    assert.deepStrictEqual(r.slots, [`team-${r.runId}-w1`, `team-${r.runId}-w2`]);
    const before = s.list('task').length;
    assert.throws(() => team.createRun(s, { project: 'shop', tasks: [T('X', { depends_on: ['Y'] }), T('Y', { depends_on: ['X'] })] }), /Dependency cycle: "X" -> "Y" -> "X"/);
    assert.throws(() => team.createRun(s, { project: 'shop', tasks: [T('Z', { depends_on: [0] })] }), /cycle/);
    assert.throws(() => team.createRun(s, { project: 'shop', tasks: [T('Q', { depends_on: ['nope'] })] }), /unknown task/);
    assert.strictEqual(s.list('task').length, before, 'a rejected plan creates nothing');
    assert.throws(() => team.createRun(s, { project: 'shop', workers: 6, tasks: [T('W')] }), /workers must be 1-5/);
    assert.throws(() => team.createRun(s, { project: 'shop', session: 'team-rabc-w1', tasks: [T('W')] }), /no recursive spawning/);
    fs.rmSync(v, { recursive: true, force: true });
    ok('createRun wires depends_on by index/title, persists state, rejects cycles/unknowns/6 workers/worker callers before creating anything');
  }

  // 2. tick: respects dependencies and slot count, distinct sessions, same agent name
  {
    const { v, s } = mk();
    const r = team.createRun(s, { project: 'shop', workers: 2, tasks: [T('A'), T('B'), T('C'), T('D', { depends_on: ['A'] })] });
    const rec = recorder();
    const t1 = team.tick(s, r.runId, { launch: rec.launch });
    assert.strictEqual(t1.launched.length, 2, 'never more than the 2 slots');
    assert.deepStrictEqual(rec.calls.map((c) => c.task.title), ['A', 'B']);
    assert.notStrictEqual(rec.calls[0].session, rec.calls[1].session);
    assert.strictEqual(s.get(r.tasks[0].id).meta.owner_session, rec.calls[0].session);
    assert.strictEqual(s.get(r.tasks[0].id).meta.assignee, s.get(r.tasks[1].id).meta.assignee, 'same agent name on both slots');
    assert.strictEqual(team.tick(s, r.runId, { launch: rec.launch }).launched.length, 0, 'slots are full');
    team.report(s, r.runId, { taskId: r.tasks[1].id, ok: true, summary: 'b done' }); // w2 free: C (D waits for A)
    assert.strictEqual(team.tick(s, r.runId, { launch: rec.launch }).launched[0].taskId, r.tasks[2].id);
    assert.strictEqual(rec.calls.length, 3);
    team.report(s, r.runId, { taskId: r.tasks[0].id, ok: true, summary: 'a done' });
    team.tick(s, r.runId, { launch: rec.launch });
    assert.strictEqual(rec.calls[3].task.title, 'D', 'D starts once A is done');
    assert.strictEqual(s.get(r.tasks[0].id).meta.status, 'done');
    // dry run (no launcher): reports what would start, changes nothing
    const r2 = team.createRun(s, { project: 'shop', tasks: [T('P')] });
    const dry = team.tick(s, r2.runId, {});
    assert.strictEqual(dry.wouldLaunch.length, 1);
    assert.strictEqual(s.get(r2.tasks[0].id).meta.status, 'todo');
    assert.strictEqual(team.status(s, r2.runId).queued.length, 1);
    fs.rmSync(v, { recursive: true, force: true });
    ok('tick honours dependencies and the slot count, uses distinct sessions; without a launcher it only plans');
  }

  // 3. failures: retry on a different slot, then block + escalate, dependents held, others continue
  {
    const { v, s } = mk();
    const r = team.createRun(s, { project: 'shop', workers: 2, tasks: [T('Bad'), T('Child', { depends_on: ['Bad'] }), T('Other')] });
    const rec = recorder();
    team.tick(s, r.runId, { launch: rec.launch }); // w1 Bad, w2 Other
    assert.deepStrictEqual(rec.calls.map((c) => c.slot), ['w1', 'w2']);
    team.report(s, r.runId, { taskId: r.tasks[0].id, ok: false, summary: 'compile error' });
    assert.strictEqual(s.get(r.tasks[0].id).meta.status, 'todo');
    assert.ok(!s.get(r.tasks[0].id).meta.owner_session);
    team.report(s, r.runId, { taskId: r.tasks[2].id, ok: true, summary: 'ok' });
    team.tick(s, r.runId, { launch: rec.launch }); // w1 failed it, w2 is free -> w2 takes the retry
    assert.strictEqual(rec.calls[2].task.title, 'Bad');
    assert.strictEqual(rec.calls[2].slot, 'w2', 'retry runs on a different slot');
    team.report(s, r.runId, { taskId: r.tasks[0].id, ok: false, summary: 'still broken' });
    team.tick(s, r.runId, { launch: rec.launch }); // 3rd attempt: both slots failed it, so it may go to either
    assert.strictEqual(rec.calls.length, 4);
    const last = team.report(s, r.runId, { taskId: r.tasks[0].id, ok: false, summary: 'third failure' });
    assert.strictEqual(last.status, 'blocked');
    const st = team.status(s, r.runId);
    assert.deepStrictEqual(st.blocked.map((x) => x.title), ['Bad']);
    assert.strictEqual(st.needs_user.length, 1);
    assert.strictEqual(st.needs_user[0].taskId, r.tasks[0].id);
    assert.ok(/Blocked: needs the user/.test(s.get(r.tasks[0].id).body) && /compile error/.test(s.get(r.tasks[0].id).body));
    assert.strictEqual(s.get(r.tasks[0].id).meta.status, 'blocked');
    assert.strictEqual(team.tick(s, r.runId, { launch: rec.launch }).launched.length, 0, 'Child is held behind the blocked task');
    assert.strictEqual(st.queued.map((x) => x.title).join(), 'Child');
    assert.strictEqual(team.status(s, r.runId).finished, true);
    fs.rmSync(v, { recursive: true, force: true });
    ok('failed tasks retry on another slot, block after 2 retries with needs_user + a task note; dependents are held, others continue');
  }

  // 3b. a launch that throws counts as a failure and never wedges the slot
  {
    const { v, s } = mk();
    const r = team.createRun(s, { project: 'shop', tasks: [T('Boom')] });
    team.tick(s, r.runId, { launch: () => { throw new Error('cannot start'); } });
    assert.strictEqual(team.status(s, r.runId).queued.length, 1);
    assert.throws(() => team.report(s, r.runId, { taskId: r.tasks[0].id, ok: true }), /not running/);
    fs.rmSync(v, { recursive: true, force: true });
    ok('a launcher that throws is a failed attempt (slot freed, task queued again)');
  }

  // 4. heartbeats and leases (injected clock)
  {
    const { v, s } = mk();
    let clock = 1e12; const now = () => clock;
    const r = team.createRun(s, { project: 'shop', workers: 2, leaseMs: 60000, now, tasks: [T('Long'), T('Quick')] });
    const rec = recorder();
    team.tick(s, r.runId, { launch: rec.launch, now }); // w1 Long, w2 Quick
    clock += 50000; team.heartbeat(s, r.runId, 'w2', { now }); // only w2 stays alive
    team.report(s, r.runId, { taskId: r.tasks[1].id, ok: true, summary: 'q', now });
    clock += 20000; // w1 silent for 70 s > lease; w2 beat 20 s ago
    const tk = team.tick(s, r.runId, { launch: rec.launch, now });
    assert.deepStrictEqual(tk.released, [{ taskId: r.tasks[0].id, slot: 'w1' }]);
    assert.strictEqual(tk.launched.length, 1);
    assert.strictEqual(tk.launched[0].slot, 'w2', 'the offline slot is not given its own task back');
    assert.strictEqual(s.get(r.tasks[0].id).meta.owner_session, `team-${r.runId}-w2`);
    assert.ok(/no heartbeat/.test(s.get(r.tasks[0].id).body));
    assert.throws(() => team.heartbeat(s, r.runId, 'w9', { now }), /Unknown slot/);
    fs.rmSync(v, { recursive: true, force: true });
    ok('a slot with no heartbeat for the lease is offline: its task is released and reassigned to a live slot');
  }

  // 5. pause + emergency stop
  {
    const { v, s } = mk();
    const r = team.createRun(s, { project: 'shop', workers: 2, tasks: [T('A'), T('B')] });
    const rec = recorder();
    pause.pause(v, { by: 'you', reason: 'test' });
    const t = team.tick(s, r.runId, { launch: rec.launch });
    assert.strictEqual(t.paused, true); assert.strictEqual(rec.calls.length, 0);
    assert.strictEqual(team.status(s, r.runId).paused, true);
    pause.resume(v);
    assert.strictEqual(team.tick(s, r.runId, { launch: rec.launch }).launched.length, 2, 'continues after resume');
    team.report(s, r.runId, { taskId: r.tasks[0].id, ok: true });
    const hb = team.stopRun(s, r.runId);
    assert.strictEqual(hb.stopped, true);
    const t2 = team.tick(s, r.runId, { launch: rec.launch });
    assert.strictEqual(t2.stopped, true); assert.strictEqual(rec.calls.length, 2);
    assert.strictEqual(team.heartbeat(s, r.runId, 'w2').stopped, true);
    const r3 = team.createRun(s, { project: 'shop', tasks: [T('Z')] });
    team.stopRun(s, r3.runId);
    assert.strictEqual(team.tick(s, r3.runId, { launch: rec.launch }).launched.length, 0);
    fs.rmSync(v, { recursive: true, force: true });
    ok('paused: nothing starts and it continues after resume; a stopped run never starts anything again');
  }

  // 6. restart recovery with a fresh Store (new process): no task launched twice
  {
    const { v, s } = mk();
    const r = team.createRun(s, { project: 'shop', workers: 1, tasks: [T('A'), T('B', { depends_on: [0] })] });
    const rec = recorder();
    team.tick(s, r.runId, { launch: rec.launch });
    const s2 = new Store(v); // "restarted process"
    assert.strictEqual(team.tick(s2, r.runId, { launch: rec.launch }).launched.length, 0, 'A is already running');
    assert.strictEqual(team.status(s2, r.runId).running.length, 1);
    team.report(s2, r.runId, { taskId: r.tasks[0].id, ok: true, summary: 'done' });
    const s3 = new Store(v);
    team.tick(s3, r.runId, { launch: rec.launch });
    team.tick(new Store(v), r.runId, { launch: rec.launch });
    assert.deepStrictEqual(rec.calls.map((c) => c.task.title), ['A', 'B']);
    fs.rmSync(v, { recursive: true, force: true });
    ok('a new process continues from the persisted state: nothing is launched twice');
  }

  // 7. budget
  {
    const { v, s } = mk();
    const r = team.createRun(s, { project: 'shop', workers: 1, budget: { maxRuns: 2 }, tasks: [T('A'), T('B'), T('C')] });
    const rec = recorder();
    team.tick(s, r.runId, { launch: rec.launch }); team.report(s, r.runId, { taskId: r.tasks[0].id, ok: true });
    team.tick(s, r.runId, { launch: rec.launch }); team.report(s, r.runId, { taskId: r.tasks[1].id, ok: true });
    const t = team.tick(s, r.runId, { launch: rec.launch });
    assert.strictEqual(t.launched.length, 0); assert.strictEqual(t.budget_exhausted, true);
    const st = team.status(s, r.runId);
    assert.strictEqual(st.budget_exhausted, true);
    assert.deepStrictEqual(st.unfinished.map((x) => x.title), ['C']);
    assert.strictEqual(rec.calls.length, 2);
    // minutes budget with an injected clock
    let clock = 1e12; const now = () => clock;
    const r2 = team.createRun(s, { project: 'shop', budget: { maxMinutes: 10 }, now, tasks: [T('M1'), T('M2')] });
    team.tick(s, r2.runId, { launch: rec.launch, now }); team.report(s, r2.runId, { taskId: r2.tasks[0].id, ok: true, now });
    clock += 11 * 60e3;
    const t2 = team.tick(s, r2.runId, { launch: rec.launch, now });
    assert.strictEqual(t2.launched.length, 0); assert.strictEqual(team.status(s, r2.runId).budget_exhausted, true);
    fs.rmSync(v, { recursive: true, force: true });
    ok('maxRuns and maxMinutes stop launching, mark budget_exhausted and list the unfinished tasks');
  }

  // 8. two processes tick one run at once: every task launched exactly once
  {
    const { v, s } = mk();
    const tasks = Array.from({ length: 6 }, (_, i) => T('Job ' + i));
    const r = team.createRun(s, { project: 'shop', workers: 5, tasks });
    const log = path.join(v, 'launches.log');
    const root = JSON.stringify(path.join(__dirname, '..', 'src'));
    const CHILD = `const { Store } = require(${root} + '/store'); const team = require(${root} + '/team'); const fs = require('fs');
      const s = new Store(process.argv[1]); const out = team.tick(s, process.argv[2], { launch: (x) => fs.appendFileSync(process.argv[3], x.task.id + ' ' + x.session + '\\n') });
      process.stdout.write(JSON.stringify(out.launched.length));`;
    await Promise.all([1, 2, 3, 4].map(() => new Promise((res) => { const c = spawn(process.execPath, ['-e', CHILD, v, r.runId, log], { stdio: ['ignore', 'pipe', 'inherit'] }); c.stdout.on('data', () => {}); c.on('exit', res); })));
    const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
    const taskIds = lines.map((l) => l.split(' ')[0]); const sessions = lines.map((l) => l.split(' ')[1]);
    assert.strictEqual(lines.length, 5, 'exactly one launch per slot, no more');
    assert.strictEqual(new Set(taskIds).size, 5, 'no task twice');
    assert.strictEqual(new Set(sessions).size, 5);
    assert.strictEqual(team.status(new Store(v), r.runId).running.length, 5);
    fs.rmSync(v, { recursive: true, force: true });
    ok('4 processes ticking one run at once: no task is launched twice and never more than the 5 slots');
  }

  // 9. status shape
  {
    const { v, s } = mk();
    const r = team.createRun(s, { project: 'shop', tasks: [T('A'), T('B')], budget: { maxRuns: 9, maxMinutes: 30 } });
    team.tick(s, r.runId, { launch: () => {} });
    const st = team.status(s, r.runId);
    for (const k of ['running', 'queued', 'blocked', 'done', 'needs_user', 'budget']) assert.ok(k in st, k);
    assert.strictEqual(st.running.length, 1); assert.strictEqual(st.queued.length, 1);
    assert.strictEqual(st.budget.maxRuns, 9); assert.strictEqual(st.budget.runs, 1);
    assert.throws(() => team.status(s, 'rnope'), /Unknown team run/);
    fs.rmSync(v, { recursive: true, force: true });
    ok('status gives running/queued/blocked/done/needs_user/budget');
  }

  // 10. MCP tools
  {
    const { v, s } = mk();
    const { createMcp } = require('../src/mcp');
    const mcp = createMcp(s);
    const call = async (name, args, session = { agent: 'claude-code', id: 'boss', transport: 'stdio' }) => { const res = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, session); return { err: res.result.isError, data: res.result.content[0].text }; };
    const cr = await call('team_create', { project: 'shop', workers: 2, tasks: [T('A'), T('B', { depends_on: ['A'] })] });
    assert.ok(!cr.err, cr.data); const runId = JSON.parse(cr.data).runId;
    assert.ok((await call('team_create', { project: 'shop', workers: 9, tasks: [T('A')] })).err);
    assert.ok(/no recursive spawning/.test((await call('team_create', { project: 'shop', tasks: [T('A')] }, { agent: 'claude-code', id: 'team-' + runId + '-w1' })).data));
    const tk = JSON.parse((await call('team_tick', { run: runId })).data);
    assert.strictEqual(tk.wouldLaunch.length, 1);
    assert.strictEqual(team.status(s, runId).queued.length, 2, 'team_tick launches nothing');
    // drive the run by hand as the supervisor would, then a worker reports
    const rec = recorder(); team.tick(s, runId, { launch: rec.launch });
    const hb = JSON.parse((await call('team_heartbeat', { run: runId, slot: 'w1' })).data); assert.strictEqual(hb.slot, 'w1');
    const rp = JSON.parse((await call('team_report', { run: runId, task: rec.calls[0].task.id, ok: true, summary: 'fine' })).data); assert.strictEqual(rp.status, 'done');
    assert.strictEqual(JSON.parse((await call('team_status', { run: runId })).data).done.length, 1);
    assert.strictEqual(JSON.parse((await call('team_stop', { run: runId })).data).stopped, true);
    fs.rmSync(v, { recursive: true, force: true });
    ok('MCP: team_create (capped, no worker callers), team_tick plans only, team_heartbeat/report/status/stop work');
  }

  console.log(`All ${passed} team checks passed.`);
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
