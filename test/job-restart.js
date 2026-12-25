'use strict';
// Agent jobs across crashes, restarts and lost replies: a job is never started twice, approvals keep their meaning, and
// a job whose agent may still be running is held for the user instead of being restarted or marked done. Real Cortex
// server processes (stopped at fixed points with CORTEX_FAULT), a real paired runner process and a fake agent that
// writes one line per start, so starts are counted. No AI is used.
const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path');
const { freePort, spawnServer } = require('./helpers/server');
const { spawn } = require('child_process');
const jobs = require('../src/jobs');
const sessions = require('../src/sessions');

let passed = 0; const ok = (t) => { passed++; console.log('  ✓ ' + t); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, ms = 20000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for: ' + what); await sleep(120); } };
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-jobrestart-'));
const BIN = path.join(__dirname, '..', 'bin', 'cortex.js');
const procs = new Set();

(async () => {
  // ---- the fake agent: one line in starts.txt per start, then waits for gates/<word>; the file says how it ends ----
  const gates = path.join(T, 'gates'); const starts = path.join(T, 'starts.txt'); fs.mkdirSync(gates);
  const fakeBin = path.join(T, 'fake-claude');
  fs.writeFileSync(fakeBin, `#!/usr/bin/env node
let i='';process.stdin.on('data',d=>i+=d).on('end',()=>{const fs=require('fs');const w=(i.match(/gate-([a-z0-9]+)/)||[])[1]||'none';
if(w!=='pipe')process.stdout.on('error',()=>{}); // 'pipe' dies when Cortex stops, like an agent whose output breaks
fs.appendFileSync(${JSON.stringify(starts)},w+' '+process.pid+'\\n');const f=${JSON.stringify(gates)}+'/'+w;
try{console.log(JSON.stringify({type:'system',subtype:'init',model:'fake-model'}));}catch{}
const t=setInterval(()=>{if(!fs.existsSync(f))return;clearInterval(t);const bad=fs.readFileSync(f,'utf8')==='error';
try{console.log(JSON.stringify({type:'result',subtype:bad?'error_during_execution':'success',is_error:bad,result:bad?'It failed':'Finished '+w,total_cost_usd:0}));}catch{}process.exit(0);},100);});
`, { mode: 0o755 });
  const startsOf = (w) => (fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8') : '').split('\n').filter((l) => l.split(' ')[0] === w);
  const open = (w) => fs.writeFileSync(path.join(gates, w), 'done');
  const pidOf = (w) => Number(startsOf(w)[0].split(' ')[1]);
  const gone = (pid) => jobs.pidAlive(pid) === false;

  const vault = path.join(T, 'vault'); const work = path.join(T, 'work'); fs.mkdirSync(work); fs.mkdirSync(path.join(vault, '.cortex'), { recursive: true });
  fs.writeFileSync(path.join(vault, '.cortex', 'settings.json'), JSON.stringify({ agents: { enabled: true, folders: [work] }, updates: { auto: false } }));
  const port = freePort(); const base = `http://127.0.0.1:${port}`;
  let srv = null;
  const serve = async (fault) => {
    const env = { ...process.env, CORTEX_CLAUDE_BIN: fakeBin, CORTEX_REOFFER_MS: '1500' }; delete env.CORTEX_FAULT; if (fault) env.CORTEX_FAULT = fault;
    srv = spawnServer(['serve', '--vault', vault, '--port', String(port)], { env }); procs.add(srv);
    const me = srv; me.exited = new Promise((r) => me.once('exit', (code) => { me.code = code; r(code); }));
    await until('the server', async () => { if (me.code !== undefined) { if (!fault) throw new Error(`the server stopped by itself, exit ${me.code}. It printed:\n${me.said()}`); return true; } try { return (await fetch(base + '/api/state')).ok; } catch { return false; } });
    return me;
  };
  const stop = async () => { if (srv && srv.code === undefined) { srv.kill(); await srv.exited; } };
  const post = async (p, body, headers = {}) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body || {}) }); return { status: r.status, j: await r.json().catch(() => ({})) }; };
  const job = (id) => jobs.get(vault, id);
  const newJob = (w, more = {}) => jobs.create(vault, { prompt: `Wait for gate-${w}`, from: 'you', ...more });

  try {
    // ---------- 1. stopped after saving the intent, before the agent started ----------
    let s = await serve('job-after-intent');
    let j = newJob('intent');
    assert.equal(await s.exited, 86, 'the server stopped at the fault point');
    let x = job(j.id); assert.equal(x.status, 'running'); assert.ok(x.launch && x.launch.runId && !x.runId); assert.equal(startsOf('intent').length, 0);
    assert.equal(sessions.get(vault, x.launch.runId), null, 'no session: the agent never started');
    await serve();
    x = await until('the job to start once', () => { const y = job(j.id); return y.runId && startsOf('intent').length === 1 && y; });
    assert.equal(x.requeued, 1); assert.equal(x.runId, x.launch.runId, 'the same run id as intended');
    await sleep(3500); assert.equal(startsOf('intent').length, 1, 'never a second start');
    open('intent'); x = await until('it to finish', () => job(j.id).status === 'done' && job(j.id)); assert.equal(x.result, 'Finished intent');
    ok('stopped after saving the intent and before the start: after the restart it starts exactly once, with the intended run id');

    // ---------- 2. stopped after the agent started, before Cortex recorded it ----------
    // On Windows an agent always ends together with Cortex (Node puts child processes in a job that closes with it); on
    // macOS and Linux agents are detached and live on. Either way: no second start. Case 3 covers an agent that lives on.
    await stop(); s = await serve('job-after-spawn');
    j = newJob('spawn'); assert.equal(await s.exited, 87);
    await until('the agent to start', () => startsOf('spawn').length === 1);
    x = job(j.id); assert.ok(x.launch && !x.runId, 'the start was not recorded on the job'); assert.ok(sessions.get(vault, x.launch.runId).pid, 'its session has the process id');
    const p1 = pidOf('spawn'); const survived = !gone(p1);
    await serve();
    if (survived) { await until('held', () => job(j.id).unsure); await sleep(3500); assert.equal(startsOf('spawn').length, 1); open('spawn'); await until('the agent to end', () => gone(p1)); }
    x = await until('the job to end', () => job(j.id).status !== 'running' && job(j.id));
    assert.equal(x.status, 'error'); assert.match(x.step, /Ended when Cortex restarted/); assert.equal(x.runId, x.launch.runId); assert.ok(!x.result);
    await sleep(3500); assert.equal(startsOf('spawn').length, 1, 'no second start');
    const again = jobs.retry(vault, j.id, { from: 'claude-code', reason: 'restart test' }); assert.equal(again.status, 'needs-approval', 'a retry is a new attempt that needs approval');
    await sleep(3500); assert.equal(startsOf('spawn').length, 1); await post('/api/jobs/approve', { id: again.id });
    await until('the approved retry to start', () => startsOf('spawn').length === 2); open('spawn');
    await until('the retry to finish', () => job(again.id).status === 'done');
    ok(`stopped after the start (agent ${survived ? 'lived on' : 'ended with Cortex, as on Windows'}): the job ends as failed without a result once the agent is gone, never starts again by itself, and a retry needs a new approval`);

    // ---------- 3. an agent that lives on after Cortex stops (macOS, Linux): held for the user ----------
    const sleeper = () => { const p = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)'], { stdio: 'ignore', detached: true }); procs.add(p); return p; };
    const heldJob = (w, pid) => { const h = newJob(w); const runId = 'run-' + require('crypto').randomBytes(5).toString('hex');
      jobs.patch(vault, h.id, { status: 'running', startedAt: new Date().toISOString(), launch: { runId, at: new Date().toISOString() }, runId, pid });
      sessions.upsert(vault, runId, { agent: 'claude-code', title: w, status: 'working', step: 'Working', launched: true, pid }); return h; };
    await stop(); const sl1 = sleeper(); const sl2 = sleeper(); const h1 = heldJob('hold', sl1.pid); const h2 = heldJob('gone', sl2.pid);
    await serve(); await until('held', () => job(h1.id).unsure && job(h2.id).unsure);
    x = job(h1.id); assert.equal(x.status, 'running'); assert.match(x.step, /may still be running/); assert.equal(jobs.view(x).needs_check, true); assert.equal(jobs.view(x).terminal, false);
    assert.match(sessions.get(vault, x.runId).status, /needs-you/, 'the Live page says it needs the user, not that it failed');
    await sleep(7000); assert.ok(job(h1.id).unsure && job(h1.id).status === 'running'); assert.equal(startsOf('hold').length + startsOf('gone').length, 0, 'never started');
    assert.throws(() => jobs.retry(vault, h1.id, { from: 'claude-code' }), /Only a failed or cancelled job/, 'no retry while it may run');
    assert.equal((await post('/api/jobs/stop', { id: h1.id })).status, 200); await until('stopped', () => job(h1.id).status === 'stopped');
    assert.equal(jobs.retry(vault, h1.id, { from: 'claude-code' }).status, 'needs-approval');
    sl2.kill(); await until('its process to end', () => gone(sl2.pid));
    x = await until('ended', () => job(h2.id).status !== 'running' && job(h2.id)); assert.equal(x.status, 'error'); assert.match(x.step, /Ended when Cortex restarted/);
    sl1.kill();
    ok('an agent still alive after the restart: held as "needs a check" over 3 loop passes, never started or retried; the user can stop it; it ends as failed once its process is gone');

    // ---------- 4. approvals: replayed, concurrent, late and across restarts ----------
    const a1 = jobs.create(vault, { prompt: 'Wait for gate-appr', from: 'claude-code', needsApproval: true });
    await stop(); await serve();
    await sleep(3500); assert.equal(job(a1.id).status, 'needs-approval', 'a restart is not an approval'); assert.equal(startsOf('appr').length, 0);
    assert.equal(jobs.view(job(a1.id)).state, 'awaiting_approval');
    const replies = await Promise.all(Array.from({ length: 8 }, () => post('/api/jobs/approve', { id: a1.id })));
    assert.ok(replies.every((r) => r.status === 200));
    await until('one start', () => startsOf('appr').length === 1); await sleep(3500); assert.equal(startsOf('appr').length, 1, '8 approvals at once: one start');
    await post('/api/jobs/approve', { id: a1.id, reject: true }); assert.equal(job(a1.id).status, 'running', 'a late rejection does not undo it');
    await stop(); await serve(); await sleep(3500); assert.equal(startsOf('appr').length, 1, 'a restart while running does not start it again');
    open('appr'); x = await until('it to end', () => job(a1.id).status !== 'running' && job(a1.id)); assert.ok(['done', 'error'].includes(x.status), x.status); assert.equal(startsOf('appr').length, 1); // error on Windows: the agent ended with Cortex
    const a2 = jobs.create(vault, { prompt: 'Wait for gate-late', from: 'claude-code', needsApproval: true });
    await post('/api/jobs/stop', { id: a2.id }); await stop(); await serve();
    for (const b of [{}, { reject: true }, {}]) await post('/api/jobs/approve', { id: a2.id, ...b });
    await sleep(3500); assert.equal(job(a2.id).status, 'stopped'); assert.equal(startsOf('late').length, 0);
    const a3 = jobs.create(vault, { prompt: 'Wait for gate-rej', from: 'claude-code', needsApproval: true });
    await post('/api/jobs/approve', { id: a3.id, reject: true }); await stop(); await serve(); await post('/api/jobs/approve', { id: a3.id }); await sleep(3500);
    assert.equal(job(a3.id).status, 'rejected'); assert.equal(startsOf('rej').length, 0);
    ok('a restart is not an approval; 8 approvals at once start one run; a late or replayed approval cannot revive a cancelled or rejected job');

    // ---------- 5. paired computer: lost hand-out reply, replayed hand-out, runner restarts ----------
    const cc = (await post('/api/devices/code', { kind: 'computer' })).j;
    const rhome = path.join(T, 'runner');
    const renv = { ...process.env, CORTEX_RUNNER_HOME: rhome, CORTEX_CLAUDE_BIN: fakeBin }; delete renv.CORTEX_FAULT;
    const runCli = (args) => new Promise((resolve) => { const p = spawn(process.execPath, [BIN, 'runner', ...args], { env: renv, stdio: ['ignore', 'pipe', 'pipe'] }); procs.add(p); let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; }); p.once('exit', (code) => resolve({ code, out })); p.out = () => out; resolve.p = p; resolve.proc = p; runCli.last = p; });
    const paired = await runCli(['--hub', base, '--code', cc.code, '--folder', work, '--once']); assert.equal(paired.code, 0, paired.out);
    const conf = JSON.parse(fs.readFileSync(path.join(rhome, 'config.json'), 'utf8')); const dev = conf.device.id; const key = { Authorization: 'Bearer ' + conf.token };
    const remoteJob = (w) => jobs.create(vault, { device: dev, deviceName: 'Laptop', prompt: `Wait for gate-${w}`, from: 'you' });

    let r1 = remoteJob('lost');
    const lost = await post('/api/runner/next', { ledger: true }, key); assert.equal(lost.j.job.id, r1.id, 'handed out; the reply is thrown away');
    assert.equal((await post('/api/runner/next', { ledger: true }, key)).j.job, null, 'not offered again at once');
    assert.equal((await post('/api/runner/next', {}, key)).j.job, null);
    await sleep(1600);
    assert.equal((await post('/api/runner/next', {}, key)).j.job, null, 'never offered twice to a runner without a ledger (2.7.1 and older)');
    open('lost'); let out = await runCli(['--once']); assert.equal(out.code, 0, out.out);
    x = job(r1.id); assert.equal(x.status, 'done', out.out); assert.equal(x.offers, 2); assert.equal(startsOf('lost').length, 1);
    ok('a job whose hand-out reply was lost is offered again after 1.5 s, only to runners with a ledger, and runs once');

    const r2 = remoteJob('dup'); open('dup'); out = await runCli(['--once']); assert.equal(job(r2.id).status, 'done', out.out); assert.equal(startsOf('dup').length, 1);
    jobs.patch(vault, r2.id, { status: 'running', reportedAt: undefined, result: undefined, step: 'x', claimedAt: new Date(Date.now() - 5000).toISOString() }); // as if every report was lost
    out = await runCli(['--once']); x = job(r2.id);
    assert.equal(x.status, 'done'); assert.equal(x.result, 'Finished dup'); assert.equal(startsOf('dup').length, 1, out.out); assert.match(out.out, /already accepted here/);
    ok('a job the runner already ran is offered again: it reports the result it has instead of running it twice');

    for (const y of jobs.list(vault, { limit: 500 })) jobs.patch(vault, y.id, { created: new Date(Date.now() - 3600e3).toISOString() }); // the launch limit (10 in 10 minutes) is not under test here
    const r3 = remoteJob('crash');
    const long = spawn(process.execPath, [BIN, 'runner'], { env: renv, stdio: 'ignore' }); procs.add(long);
    await until('the runner to start the agent', () => startsOf('crash').length === 1);
    await until('the ledger entry', () => { const e = JSON.parse(fs.readFileSync(path.join(rhome, 'jobs-started.json'), 'utf8'))[r3.id]; return e && e.pid; });
    long.kill(); await new Promise((r) => long.once('exit', r));
    const p3 = pidOf('crash'); const lived = !gone(p3);
    if (lived) { out = await runCli(['--once']); assert.match(job(r3.id).step, /may still be running/); open('crash'); await until('the agent to end', () => gone(p3)); }
    out = await runCli(['--once']); x = job(r3.id);
    assert.equal(x.status, 'error'); assert.match(x.step, /runner on this computer restarted/); assert.equal(startsOf('crash').length, 1, out.out);
    // an agent that lives on after its runner stops: the ledger says the job was accepted, its process is still there
    const r4 = remoteJob('alive'); const sl3 = sleeper(); const run4 = 'run-' + require('crypto').randomBytes(5).toString('hex');
    jobs.patch(vault, r4.id, { status: 'running', claimedAt: new Date(Date.now() - 5000).toISOString(), startedAt: new Date().toISOString() });
    const led = JSON.parse(fs.readFileSync(path.join(rhome, 'jobs-started.json'), 'utf8')); led[r4.id] = { runId: run4, at: new Date().toISOString(), pid: sl3.pid }; fs.writeFileSync(path.join(rhome, 'jobs-started.json'), JSON.stringify(led));
    sessions.upsert(path.join(rhome, 'vault'), run4, { status: 'working', step: 'Working', launched: true, pid: sl3.pid });
    out = await runCli(['--once']); x = job(r4.id);
    assert.equal(x.status, 'running'); assert.match(x.step, /may still be running/, out.out); assert.equal(startsOf('alive').length, 0, 'not started here');
    sl3.kill(); await until('its process to end', () => gone(sl3.pid));
    out = await runCli(['--once']); x = job(r4.id); assert.equal(x.status, 'error', out.out); assert.match(x.step, /runner on this computer restarted/); assert.equal(startsOf('alive').length, 0);
    ok(`a runner that restarts mid-job never starts it again: ${lived ? 'the agent lived on and was reported as "may still be running"' : 'the agent ended with its runner (Windows) and the job is reported failed'}; an agent still alive is reported "may still be running" until its process ends`);

    const all = fs.readFileSync(starts, 'utf8').trim().split('\n').map((l) => l.split(' ')[0]);
    assert.deepEqual(Object.fromEntries([...new Set(all)].map((w) => [w, all.filter((y) => y === w).length])), { intent: 1, spawn: 2, appr: 1, lost: 1, dup: 1, crash: 1 });
    ok('every agent start counted: one each, two for the job that was retried with approval');
    console.log(`\n${passed} checks passed`);
  } finally {
    for (const p of procs) { try { if (p.exitCode === null) p.kill(); } catch { /* gone */ } }
    for (const w of ['intent', 'spawn', 'hold', 'gone', 'alive', 'appr', 'lost', 'dup', 'crash', 'late', 'rej']) { try { open(w); } catch { /* temp */ } }
    await sleep(600); try { fs.rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temp */ }
  }
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
