'use strict';
// 2.7 execution control plane: job lifecycle states, idempotent launch, cancel, bounded retry, heartbeat/stale,
// per-job time limit, pause and approval preserved. No real agents are started.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../src/store');
const settings = require('../src/settings');
const jobs = require('../src/jobs');
const { createMcp } = require('../src/mcp');

let n = 0;
const ok = (name) => { n++; console.log('  ✓ ' + name); };

const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-exec-'));
const store = new Store(vault);
const tool = (name) => createMcp(store).tools.find((t) => t.name === name);
const as = (agent) => ({ agent });

try {
  console.log('Execution control plane');

  assert.throws(() => tool('agent_launch').run({ prompt: 'Fix the login bug' }, as('chatgpt')), /turned off/);
  settings.update(vault, { agents: { enabled: true } });
  ok('launching stays off until the user turns agent control on');

  const a = tool('agent_launch').run({ prompt: 'Fix the login bug', idempotency_key: 'chatgpt-req-1', max_minutes: 20 }, as('chatgpt'));
  assert.strictEqual(a.state, 'awaiting_approval');
  assert.strictEqual(a.max_minutes, 20);
  assert.strictEqual(a.requested_by, 'chatgpt');
  assert.ok(!('key' in a) && !('idem' in a), 'internal fields are not exposed');
  ok('a launch from an AI waits for approval and reports state awaiting_approval');

  const again = tool('agent_launch').run({ prompt: 'Something else entirely', idempotency_key: 'chatgpt-req-1' }, as('chatgpt'));
  assert.strictEqual(again.id, a.id); assert.strictEqual(again.reused, true);
  assert.strictEqual(jobs.list(vault).length, 1, 'no second job');
  const other = tool('agent_launch').run({ prompt: 'Fix the login bug please', idempotency_key: 'chatgpt-req-1' }, as('codex'));
  assert.notStrictEqual(other.id, a.id, 'keys are per caller');
  assert.throws(() => tool('agent_launch').run({ prompt: 'x', idempotency_key: 'bad key!' }, as('chatgpt')), /idempotency_key/);
  assert.throws(() => tool('agent_launch').run({ prompt: 'x', max_minutes: 9999 }, as('chatgpt')), /max_minutes/);
  ok('the same idempotency_key from the same caller returns the same job (no duplicate run); bad input is refused');

  jobs.approve(vault, a.id);
  assert.strictEqual(tool('agent_jobs').run({ id: a.id }).state, 'queued');
  jobs.patch(vault, a.id, { status: 'running', startedAt: new Date().toISOString() });
  assert.strictEqual(tool('agent_jobs').run({ id: a.id }).state, 'acknowledged');
  jobs.heartbeat(vault, a.id);
  const running = tool('agent_jobs').run({ id: a.id });
  assert.strictEqual(running.state, 'running'); assert.ok(running.heartbeat); assert.ok(!running.stale);
  jobs.patch(vault, a.id, { heartbeatAt: new Date(Date.now() - jobs.STALE_MS - 1000).toISOString() });
  assert.strictEqual(tool('agent_jobs').run({ id: a.id }).stale, true);
  assert.ok(tool('agent_jobs').run({ active: true }).some((v) => v.id === a.id));
  ok('states move queued → acknowledged → running; a job with no heartbeat for 10 minutes is flagged stale');

  const c = tool('agent_job_cancel').run({ id: a.id, reason: 'user changed plans' }, as('chatgpt'));
  assert.strictEqual(c.stop_requested, true); assert.ok(!c.terminal);
  const c2 = tool('agent_job_cancel').run({ id: a.id }, as('chatgpt'));
  assert.strictEqual(c2.id, a.id, 'cancel twice is safe');
  assert.ok(store.recentActivity({ limit: 20 }).some((x) => x.action === 'agent.job.cancel' && x.ref === a.id), 'cancel is audited');
  const q = tool('agent_job_cancel').run({ id: other.id }, as('codex'));
  assert.throws(() => tool('agent_job_cancel').run({ id: a.id }, as('codex')), /only cancel jobs you started/);
  assert.strictEqual(q.state, 'cancelled'); assert.strictEqual(q.terminal, true);
  ok('cancel stops a running job (stop flag) and cancels a waiting one at once; idempotent and logged');

  jobs.patch(vault, a.id, { status: 'error', step: 'Tests failed', finishedAt: new Date().toISOString() });
  assert.strictEqual(tool('agent_jobs').run({ id: a.id }).state, 'failed');
  const r1 = tool('agent_job_retry').run({ id: a.id, reason: 'run the tests before finishing' }, as('chatgpt'));
  assert.strictEqual(r1.state, 'awaiting_approval', 'a retry needs approval too');
  assert.strictEqual(r1.attempt, 2); assert.strictEqual(r1.retry_of, a.id); assert.strictEqual(r1.max_minutes, 20);
  assert.ok(jobs.get(vault, r1.id).prompt.includes('run the tests before finishing'));
  assert.throws(() => tool('agent_job_retry').run({ id: a.id }, as('chatgpt')), /Already retried/);
  jobs.patch(vault, r1.id, { status: 'error' });
  const r2 = tool('agent_job_retry').run({ id: r1.id }, as('chatgpt'));
  assert.strictEqual(r2.attempt, 3); assert.strictEqual(r2.retries_left, 0);
  jobs.patch(vault, r2.id, { status: 'error' });
  assert.throws(() => tool('agent_job_retry').run({ id: r2.id }, as('chatgpt')), /already been retried 2 times/);
  const done = tool('agent_launch').run({ prompt: 'Write docs' }, as('chatgpt'));
  assert.throws(() => tool('agent_job_retry').run({ id: done.id }, as('chatgpt')), /Only a failed or cancelled job/);
  ok('retry is bounded: at most 2 per job, one retry per attempt, only after failure or cancel, and needs approval');

  require('../src/pause').pause(vault, { by: 'you', reason: 'test' });
  assert.throws(() => tool('agent_launch').run({ prompt: 'anything' }, as('chatgpt')), /paused/);
  jobs.patch(vault, other.id, { status: 'error' });
  assert.throws(() => tool('agent_job_retry').run({ id: other.id }, as('chatgpt')), /paused/);
  require('../src/pause').resume(vault, { by: 'you' });
  ok('while the user has paused Cortex no launch or retry is accepted');

  const pc = tool('computers').run({});
  assert.strictEqual(pc.agent_control, 'on'); assert.strictEqual(pc.paused, false);
  const here = pc.computers.find((c) => c.main);
  assert.ok(here && here.online, 'this computer is listed and online');
  assert.ok(typeof here.waiting === 'number' && typeof here.running === 'number');
  assert.ok(!JSON.stringify(pc).includes('dev-'), 'no internal device ids');
  const rs = tool('release_status').run({});
  assert.match(rs.version, /^\d+\.\d+\.\d+/); assert.ok(Array.isArray(rs.vault_backups)); assert.match(rs.note, /approval/);
  ok('computers and release_status are read-only views (online state, job load, version, backups)');

  const names = createMcp(store).tools.map((t) => t.name);
  assert.ok(!names.some((x) => /shell|exec_command|run_command/.test(x)), 'no shell endpoint');
  ok('no arbitrary shell tool is exposed');

  console.log(`\nAll ${n} execution control checks passed.`);
} catch (e) { console.error('✗', e); process.exitCode = 1; } finally { fs.rmSync(vault, { recursive: true, force: true }); }
