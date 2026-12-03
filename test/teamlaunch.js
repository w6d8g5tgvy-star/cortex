'use strict';
// Team launcher: approval gate, prompt, folder refusal, silent exit -> failed -> retried, loop pause/stop. FAKE runner only.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const team = require('../src/team');
const tl = require('../src/teamlaunch');
const api = require('../src/team-api');
const settings = require('../src/settings');
const pause = require('../src/pause');

let passed = 0;
const ok = (n) => { passed++; console.log('  ✓', n); };
const fake = () => { const live = new Set(); let n = 0; return { calls: [], live, launch(o) { const id = 'run-' + (++n); this.calls.push({ ...o, id }); live.add(id); return { id }; }, running() { return [...live]; } }; };
const mk = ({ allowed = true } = {}) => {
  const v = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-tl-')); const code = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-code-'));
  const s = new Store(v); s.create('project', { title: 'Shop', folder: code });
  settings.save(v, { ...settings.load(v), agents: { ...settings.load(v).agents, enabled: true, folders: allowed ? [code] : [] } });
  return { v, s, code };
};
const plan = (s, workers = 2) => team.createRun(s, { project: 'shop', workers, tasks: [{ title: 'Build cart', description: 'Add a cart', acceptance: ['cart totals right'], scope: ['src/cart.js'] }] });

(async () => {
  {
    const { s } = mk(); const r = plan(s); const rn = fake();
    assert.deepStrictEqual(tl.pass(s, rn), [], 'unapproved run is not even looked at');
    assert.strictEqual(rn.calls.length, 0);
    assert.throws(() => tl.approve(s, r.runId, {}), /by/);
    assert.throws(() => tl.approve(s, r.runId, { by: 'you', permission: 'root' }), /permission/);
    const a = tl.approve(s, r.runId, { by: 'you' });
    assert.strictEqual(a.permission, 'acceptEdits'); assert.strictEqual(a.model, 'sonnet'); assert.ok(a.approvedAt);
    ok('unapproved launches nothing; approval needs `by`; default permission acceptEdits, model sonnet');
  }
  {
    const { s, code } = mk(); const r = plan(s); const rn = fake();
    tl.approve(s, r.runId, { by: 'you', model: 'haiku', maxMinutes: 10 });
    const t0 = Date.now(); tl.pass(s, rn); assert.ok(Date.now() - t0 < 2000, 'fast');
    assert.strictEqual(rn.calls.length, 1);
    const c = rn.calls[0];
    assert.ok(c.cwd.includes('.cortex-workspaces') && require('fs').existsSync(c.cwd), 'worker starts inside its own workspace: ' + c.cwd); assert.strictEqual(c.permission, 'acceptEdits'); assert.strictEqual(c.model, 'haiku'); assert.strictEqual(c.maxMinutes, 10);
    for (const x of ['src/cart.js', 'cart totals right', r.runId, 'w1', 'team_heartbeat', 'team_report', 'isolated copy', 'Build cart']) assert.ok(c.prompt.includes(x), 'prompt has ' + x);
    assert.ok(team.get(s, r.runId).tasks[0].workspace, 'workspace id recorded on the task');
    assert.strictEqual(team.get(s, r.runId).tasks[0].attempts[0].job, c.id, 'job id recorded on the attempt');
    tl.pass(s, rn); assert.strictEqual(rn.calls.length, 1, 'busy slot, live worker: nothing more launched');
    ok('prompt carries scope/acceptance/run/slot; job id recorded; cwd = project folder');
  }
  {
    const { s } = mk({ allowed: false }); const r = plan(s, 1); const rn = fake();
    tl.approve(s, r.runId, { by: 'you' }); tl.pass(s, rn);
    assert.strictEqual(rn.calls.length, 0);
    const st = team.get(s, r.runId); assert.strictEqual(st.tasks[0].fails, 1);
    assert.ok(/not one of the allowed folders/.test(s.get(r.tasks[0].id).body));
    ok('folder not allowed: refused, nothing launched, failure recorded');
  }
  {
    const { s } = mk(); const r = plan(s, 2); const rn = fake();
    tl.approve(s, r.runId, { by: 'you' }); tl.pass(s, rn);
    rn.live.clear(); // worker died without team_report
    tl.pass(s, rn);
    const st = team.get(s, r.runId).tasks[0];
    assert.strictEqual(st.fails, 1);
    assert.strictEqual(rn.calls.length, 2, 'retried');
    assert.ok(/w2/.test(rn.calls[1].prompt), 'on another slot');
    assert.ok(/exited without team_report/.test(s.get(r.tasks[0].id).body));
    team.report(s, r.runId, { taskId: r.tasks[0].id, ok: true, summary: 'done' });
    rn.live.clear(); tl.pass(s, rn); assert.strictEqual(rn.calls.length, 2, 'reported worker is not reaped, finished run ignored');
    ok('exit without report -> failed -> retried on another slot; reporting worker is left alone');
  }
  {
    const { v, s } = mk(); const r = plan(s, 1); const rn = fake(); const r2 = plan(s, 1);
    tl.approve(s, r.runId, { by: 'you' }); tl.approve(s, r2.runId, { by: 'you' });
    pause.pause(v, { by: 'you' });
    tl.pass(s, rn); assert.strictEqual(rn.calls.length, 0, 'paused: nothing launched');
    pause.resume(v);
    team.stopRun(s, r.runId); tl.pass(s, rn);
    assert.deepStrictEqual(rn.calls.map((c) => c.task), [r2.tasks[0].id], 'stopped run launches nothing, the other continues');
    const loop = tl.startLoop(s, rn, { intervalMs: 20 }); assert.strictEqual(tl.startLoop(s, rn), loop, 'one loop per process');
    loop.stop(); assert.notStrictEqual(tl.startLoop(s, rn, { intervalMs: 20 }), loop); 
    ok('pause and stop respected; one loop per process');
  }
  {
    const { v, s } = mk(); const r = plan(s, 1); const rn = fake(); tl.approve(s, r.runId, { by: 'you' });
    const out = []; const send = (res, code, obj) => out.push([code, obj]); const call = (p, m, b, extra = {}) => api.handle({ url: p }, {}, { p: p.split('?')[0], m, store: s, runner: rn, send, body: async () => b, url: new URL('http://x' + p), ...extra });
    assert.strictEqual(await call('/api/other', 'GET'), false);
    assert.strictEqual(await call('/api/team/runs', 'GET'), true); assert.strictEqual(out.pop()[1].runs[0].approved, true);
    assert.strictEqual(await call('/api/team/run?id=' + r.runId, 'GET'), true); assert.strictEqual(out.pop()[1].runId, r.runId);
    await call('/api/team/approve', 'POST', { id: r.runId }, { local: false }); assert.strictEqual(out.pop()[0], 403);
    await call('/api/team/stop', 'POST', { id: r.runId }, { local: false }); assert.strictEqual(out.pop()[0], 403);
    await call('/api/team/approve', 'POST', { id: r.runId, tool: 'codex', permission: 'bypassPermissions' }); assert.strictEqual(out.pop()[0], 400, 'no unattended team run without safety prompts');
    await call('/api/team/approve', 'POST', { id: r.runId, tool: 'codex', permission: 'plan' }); const ap = out.pop(); assert.strictEqual(ap[1].permission, 'plan'); assert.strictEqual(ap[1].model, null);
    await call('/api/team/stop', 'POST', { id: r.runId }); assert.strictEqual(out.pop()[1].stopped, true);
    await call('/api/team/approve', 'POST', { id: 'nope' }); assert.strictEqual(out.pop()[0], 400);
    ok('API: list/get/approve/stop; remote callers refused; unknown run -> 400');
  }
  {
    // machine busy: the runner refuses with BUSY -> the task is NOT charged a failed attempt and launches later
    const { s } = mk(); const r = plan(s, 1); tl.approve(s, r.runId, { by: 'you' });
    const rn = fake(); let busy = true; const real = rn.launch.bind(rn);
    rn.launch = (o) => { if (busy) throw Object.assign(new Error('Already running 6 agents.'), { code: 'BUSY' }); return real(o); };
    tl.pass(s, rn); tl.pass(s, rn);
    let run = team.get(s, r.runId); assert.strictEqual(run.tasks[0].fails, 0, 'busy is not a failure'); assert.strictEqual(run.tasks[0].status, 'queued'); assert.strictEqual(run.runs, 0, 'busy does not use budget');
    busy = false; tl.pass(s, rn);
    run = team.get(s, r.runId); assert.strictEqual(run.tasks[0].status, 'running'); assert.strictEqual(rn.calls.length, 1);
    ok('runner at capacity (BUSY): no failed attempt, no budget used; launched once capacity frees up');
  }
  {
    // a failure caused by a missing permission is not retried on other workers: it goes to the user at once
    const { s } = mk(); const r = plan(s, 2); tl.approve(s, r.runId, { by: 'you' }); const rn = fake();
    tl.pass(s, rn);
    const t = team.get(s, r.runId).tasks[0];
    team.report(s, r.runId, { taskId: t.id, ok: false, summary: 'I could not run node or git: the Bash command was denied pending approval.' });
    const after = team.get(s, r.runId);
    assert.strictEqual(after.tasks[0].status, 'blocked', 'blocked after ONE permission failure'); assert.strictEqual(after.tasks[0].attempts.length, 1);
    assert.ok(after.needs_user.some((x) => x.taskId === t.id));
    const before = rn.calls.length; tl.pass(s, rn); assert.strictEqual(rn.calls.length, before, 'no retry launched');
    ok('permission failure: blocked at once and the user asked (no wasted retries)');
  }
  {
    // the AI account hit its usage limit: not the task's fault -> requeued without a failure, run waits, then resumes
    const { s } = mk(); const r = plan(s, 2); tl.approve(s, r.runId, { by: 'you' }); const rn = fake();
    tl.pass(s, rn);
    const t = team.get(s, r.runId).tasks[0];
    team.report(s, r.runId, { taskId: t.id, ok: false, summary: "worker exited without team_report (error: You've hit your 5-hour limit · resets 3:40pm)" });
    let run = team.get(s, r.runId);
    assert.strictEqual(run.tasks[0].fails, 0, 'usage limit is not a task failure'); assert.strictEqual(run.tasks[0].status, 'queued'); assert.ok(run.limit_until > Date.now());
    const before = rn.calls.length; tl.pass(s, rn); assert.strictEqual(rn.calls.length, before, 'nothing launched while waiting out the limit');
    team.update(s, r.runId, (x) => { x.limit_until = Date.now() - 1; }); // limit window over
    tl.pass(s, rn); assert.strictEqual(rn.calls.length, before + 1, 'resumes after the wait');
    ok('usage limit: requeued without a failure, run waits, then resumes');
  }
  console.log(`\nteamlaunch: ${passed} passed`);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
