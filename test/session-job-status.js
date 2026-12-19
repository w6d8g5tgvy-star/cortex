'use strict';
// A job ends only when its agent run explicitly ends. Pausing for an approval ("needs-you"), sitting between turns
// ("waiting"), a missing or an unknown status keep it running, on this computer and on paired ones. Real Cortex server
// and real paired runner; the agent is a fake CLI that ends when the test says so (no AI).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { jobStatus, clipStep } = require('../src/session-job-status');
const jobs = require('../src/jobs');
const sessions = require('../src/sessions');

let n = 0; const ok = (t) => { n++; console.log('  ✓ ' + t); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, ms = 20000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for: ' + what); await sleep(150); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-jobstatus-'));
const lanIp = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;

(async () => {
  console.log('Job status follows the agent run');
  for (const s of ['needs-you', 'waiting', 'working', undefined, null, '', 'paused-someday']) assert.strictEqual(jobStatus(s), 'running', String(s));
  for (const s of ['done', 'error', 'stopped']) { assert.strictEqual(jobStatus(s), s); assert.strictEqual(jobStatus(s, { stopRequested: true }), 'stopped'); }
  assert.strictEqual(jobStatus('needs-you', { stopRequested: true }), 'running', 'a stop request alone does not end the run');
  assert.strictEqual(clipStep('x'.repeat(900)).length, 300); assert.strictEqual(clipStep(undefined), undefined);
  ok('only done, error and stopped end a job; everything else keeps it running; steps are capped at 300');

  // the fake agent runs until a file named after a word in its prompt appears; the file says how it ends
  const gate = path.join(tmp, 'gate'); fs.mkdirSync(gate);
  const fakeBin = path.join(tmp, 'fake-claude');
  fs.writeFileSync(fakeBin, `#!/usr/bin/env node
let i='';process.stdin.on('data',d=>i+=d).on('end',()=>{const fs=require('fs');const m=i.match(/gate-[a-z]+/);const f=${JSON.stringify(gate)}+'/'+(m?m[0]:'none');
console.log(JSON.stringify({type:'system',subtype:'init',model:'fake-model'}));
const t=setInterval(()=>{if(!fs.existsSync(f))return;clearInterval(t);const bad=fs.readFileSync(f,'utf8')==='error';console.log(JSON.stringify({type:'result',subtype:bad?'error_during_execution':'success',is_error:bad,result:bad?'It broke':'All finished',num_turns:1,total_cost_usd:0}));},100)});
`, { mode: 0o755 });
  const release = (g, how = 'done') => fs.writeFileSync(path.join(gate, g), how);

  const vault = path.join(tmp, 'vault'); const work = path.join(tmp, 'work'); fs.mkdirSync(work);
  fs.mkdirSync(path.join(vault, '.cortex'), { recursive: true });
  fs.writeFileSync(path.join(vault, '.cortex', 'settings.json'), JSON.stringify({ remote: { enabled: !!lanIp, token: 'test-token-123' }, agents: { enabled: true, folders: [work] }, updates: { auto: false } }));
  const port = 47000 + Math.floor(Math.random() * 1000); const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'cortex.js'), 'serve', '--vault', vault, '--port', String(port)], { stdio: 'ignore', env: { ...process.env, CORTEX_CLAUDE_BIN: fakeBin } });
  const post = async (url, body) => (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  const job = (id) => jobs.get(vault, id);
  const startJob = async (word) => { const j = await post(base + '/api/jobs', { prompt: `Wait for gate-${word}` }); return until(word + ' to start', () => { const x = job(j.id); return x.status === 'running' && x.runId && (sessions.get(vault, x.runId) || {}).model === 'fake-model' && x; }); };
  try {
    await until('the server', async () => { try { return (await fetch(base + '/api/state')).ok; } catch { return false; } });

    let j = await startJob('pause');
    sessions.upsert(vault, j.runId, { status: 'needs-you', step: 'Waiting for your approval: ' + 'y'.repeat(600) });
    await until('the pause to show on the job', () => /Waiting for your approval/.test(job(j.id).step));
    await sleep(3500); // at least one more pass of the job loop
    let x = job(j.id);
    assert.strictEqual(x.status, 'running', 'waiting for an approval is not finished'); assert.ok(!x.finishedAt && !x.result);
    assert.strictEqual(x.step.length, 300); assert.ok(x.heartbeatAt, 'still counted as alive');
    sessions.upsert(vault, j.runId, { status: 'waiting', step: 'Between turns' });
    await until('the next step', () => job(j.id).step === 'Between turns'); assert.strictEqual(job(j.id).status, 'running');
    release('gate-pause');
    x = await until('the job to finish', () => job(j.id).status !== 'running' && job(j.id));
    assert.strictEqual(x.status, 'done'); assert.strictEqual(x.result, 'All finished');
    ok('this computer: a job paused for an approval stays running, shows why, and finishes when the agent does');

    j = await startJob('fail'); release('gate-fail', 'error');
    x = await until('the failure', () => job(j.id).status !== 'running' && job(j.id)); assert.strictEqual(x.status, 'error'); assert.match(x.step, /It broke/);
    j = await startJob('stop'); sessions.upsert(vault, j.runId, { status: 'needs-you', step: 'Waiting for your approval' });
    await post(base + '/api/jobs/stop', { id: j.id });
    x = await until('the stop', () => job(j.id).status !== 'running' && job(j.id)); assert.strictEqual(x.status, 'stopped');
    ok('this computer: an error stays an error, and Stop works while the agent is paused');

    if (!lanIp) console.log('  (no LAN address: skipping the paired computer)');
    else {
      const cc = await post(base + '/api/devices/code', { kind: 'computer' });
      process.env.CORTEX_RUNNER_HOME = path.join(tmp, 'runner'); process.env.CORTEX_CLAUDE_BIN = fakeBin;
      const rc = require('../src/runner-client');
      const conf = await rc.pair({ hub: `http://${lanIp}:${port}`, code: cc.code, name: 'Laptop', folders: [work] });
      const rv = path.join(tmp, 'runner', 'vault');
      const far = async (word, during) => {
        const q = await post(base + '/api/jobs', { prompt: `Wait for gate-${word}`, device: conf.device.id });
        const loop = rc.start({ once: true }, () => {});
        const s = await until(word + ' to start there', () => job(q.id).status === 'running' && sessions.list(rv).find((y) => y.model === 'fake-model' && String(y.prompt).includes('gate-' + word)));
        await during(q.id, s.id); await loop; return job(q.id);
      };
      x = await far('farpause', async (id, sid) => {
        sessions.upsert(rv, sid, { status: 'needs-you', step: 'Waiting for your approval there' });
        await until('the pause to be reported', () => job(id).step === 'Waiting for your approval there');
        await sleep(3500); assert.strictEqual(job(id).status, 'running', 'paused there is not finished');
        release('gate-farpause');
      });
      assert.strictEqual(x.status, 'done'); assert.strictEqual(x.result, 'All finished');
      x = await far('farstop', async (id, sid) => { sessions.upsert(rv, sid, { status: 'needs-you', step: 'Waiting' }); await post(base + '/api/jobs/stop', { id }); });
      assert.strictEqual(x.status, 'stopped');
      x = await far('farfail', async () => release('gate-farfail', 'error')); assert.strictEqual(x.status, 'error');
      ok('a paired computer: the same for pause and resume, stop and error');
    }
    // the main computer decides: "done" from a computer that had not heard about the stop yet is still "stopped"
    const v2 = path.join(tmp, 'v2'); const D = require('../src/devices');
    const dev = D.redeem(v2, D.createCode(v2, { kind: 'computer' }).code, { ip: 'a', name: 'Laptop' }).device.id;
    const late = jobs.create(v2, { prompt: 'late', device: dev });
    jobs.claimNext(v2, dev); jobs.requestStop(v2, late.id);
    assert.strictEqual(jobs.report(v2, dev, late.id, { status: 'done', result: 'ok' }).status, 'stopped');
    ok('a run that ends after a stop request is recorded as stopped');
    // an approval is used once: repeating it, or approving after a decline, starts nothing new
    const ask = jobs.create(v2, { prompt: 'ask first', needsApproval: true, device: dev });
    assert.strictEqual(jobs.claimNext(v2, dev), null, 'nothing starts before the approval'); assert.strictEqual(jobs.get(v2, ask.id).status, 'needs-approval');
    jobs.approve(v2, ask.id); assert.strictEqual(jobs.claimNext(v2, dev).id, ask.id);
    assert.strictEqual(jobs.approve(v2, ask.id).status, 'running', 'a repeated approval does not queue it again'); assert.strictEqual(jobs.claimNext(v2, dev), null);
    const no = jobs.create(v2, { prompt: 'declined', needsApproval: true, device: dev }); jobs.reject(v2, no.id);
    assert.strictEqual(jobs.approve(v2, no.id).status, 'rejected'); assert.strictEqual(jobs.claimNext(v2, dev), null);
    ok('an approval starts a job exactly once; a declined job cannot be approved later');
    console.log(`\nAll ${n} job status checks passed`);
  } finally { srv.kill(); }
  await sleep(300); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
