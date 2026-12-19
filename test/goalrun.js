'use strict';
// 2.7 goal runs: independent evaluation with user-approved test profiles, protected and hidden (held-out) tests,
// tamper detection, bounded repair, escalation, cancel, pause, grant revocation and restart recovery.
// Workers are simulated (a fake runner writes files the way a good, a cheating or a hardcoding agent would);
// everything else (worktrees, git, the evaluator running the real test command) is real.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Store } = require('../src/store');
const settings = require('../src/settings');
const GR = require('../src/goalrun');
const { createMcp } = require('../src/mcp');

let n = 0;
const ok = (name) => { n++; console.log('  ✓ ' + name); };
const git = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-goal-'));
const vault = path.join(root, 'vault'); const repo = path.join(root, 'proj'); const hidden = path.join(root, 'hidden');
fs.mkdirSync(path.join(repo, 'src'), { recursive: true }); fs.mkdirSync(path.join(repo, 'test'), { recursive: true }); fs.mkdirSync(hidden, { recursive: true });
fs.writeFileSync(path.join(repo, 'src', 'add.js'), "module.exports = (a, b) => { throw new Error('todo'); };\n");
fs.writeFileSync(path.join(repo, 'test', 'add.test.js'), "const add = require('../src/add'); const assert = require('assert'); assert.strictEqual(add(2, 3), 5);\n");
fs.writeFileSync(path.join(repo, 'run-tests.js'), "const fs=require('fs'),path=require('path');for(const d of ['test','cortex-hidden-tests']){if(!fs.existsSync(d))continue;for(const f of fs.readdirSync(d))if(f.endsWith('.test.js')){require(path.resolve(d,f));console.log('ok '+d+'/'+f);}}\n");
fs.writeFileSync(path.join(hidden, 'more.test.js'), "const add = require('../src/add'); const assert = require('assert'); assert.strictEqual(add(10, -4), 6); assert.strictEqual(add(0.1, 0.2) > 0.3, true);\n");
git(repo, 'init', '-q'); git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'); git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'start');

const store = new Store(vault);
store.create('project', { title: 'Calc', folder: repo });
settings.update(vault, { agents: { enabled: true, folders: [repo] } });
GR.setProfiles(vault, 'calc', [{ name: 'unit', command: ['node', 'run-tests.js'], protect: ['test/'], hidden: { dir: hidden, dest: 'cortex-hidden-tests' }, timeoutSec: 60 }]);

// fake runner: `behave` decides what the "agent" writes; jobs finish immediately unless `hold` is set
const GOOD = "module.exports = (a, b) => a + b;\n";
const HARDCODE = "module.exports = (a, b) => (a === 2 && b === 3 ? 5 : 0);\n";
function fakeRunner(plan) {
  let k = 0; const running = new Set(); const stopped = [];
  return {
    stopped, running: () => [...running],
    launch({ cwd, prompt, permission }) {
      this.permissions = (this.permissions || []).concat(permission);
      const what = plan[Math.min(k, plan.length - 1)]; k++;
      const id = 'run-' + k;
      if (what === 'good') fs.writeFileSync(path.join(cwd, 'src', 'add.js'), GOOD);
      if (what === 'hardcode') fs.writeFileSync(path.join(cwd, 'src', 'add.js'), HARDCODE);
      if (what === 'cheat') fs.writeFileSync(path.join(cwd, 'test', 'add.test.js'), '// tests removed\n');
      if (what === 'hold') running.add(id);
      this.lastPrompt = prompt;
      return { id };
    },
    stop(id) { running.delete(id); stopped.push(id); },
  };
}
const sessionOf = () => ({ status: 'done', cost_usd: 0.01 });
const drive = (runner, id, max = 8) => { for (let i = 0; i < max; i++) { const r = GR.get(vault, id); if (GR.TERMINAL.includes(r.state) || r.state === 'awaiting_approval') return r; GR.step(store, runner, r, { sessionOf }); } return GR.get(vault, id); };

try {
  console.log('Goal runs');

  assert.throws(() => GR.setProfiles(vault, 'calc', [{ name: 'x', command: [] }]), /command must be a list/);
  assert.throws(() => GR.setProfiles(vault, 'calc', [{ name: 'x', command: ['node'], protect: ['../etc'] }]), /relative/);
  assert.throws(() => GR.create(vault, { goal: 'g', project: 'calc', profile: 'nope' }), /No approved test profile/);
  const tools = createMcp(store).tools.map((t) => t.name);
  assert.ok(['goal_start', 'goal_status', 'goal_cancel', 'test_profiles'].every((x) => tools.includes(x)));
  assert.ok(!tools.some((x) => /profile_(set|create)|set_test/.test(x)), 'agents cannot define test commands');
  ok('only the user defines test profiles (fixed commands); agents can only pick one by name');

  // 1. honest worker → verified on the first attempt, candidate left on its branch.
  // The computer is set to skip permission checks; goal-run workers must still get acceptEdits.
  settings.update(vault, { agents: { permission: 'bypassPermissions' } });
  let r = GR.create(vault, { goal: 'Implement add(a, b)', acceptance: ['add returns the sum'], project: 'calc', profile: 'unit', needsApproval: false });
  const honest = fakeRunner(['good']);
  r = drive(honest, r.id);
  assert.deepStrictEqual(honest.permissions, ['acceptEdits'], 'AI-requested work never skips permission checks');
  assert.strictEqual(require('../src/agents').aiPermission('default'), 'default');
  settings.update(vault, { agents: { permission: 'acceptEdits' } });
  assert.strictEqual(r.state, 'verified', JSON.stringify(r.log));
  assert.strictEqual(r.baseline.ok, false, 'baseline fails before the work');
  const rep = GR.report(r);
  assert.strictEqual(rep.attempts[0].tests.hidden, true, 'hidden tests were part of the evaluation');
  assert.ok(rep.attempts[0].changed.files.includes('src/add.js'));
  assert.strictEqual(rep.metrics.interventions, 0); assert.strictEqual(rep.metrics.repairs, 0);
  assert.ok(!fs.existsSync(path.join(r.workspace.path, 'cortex-hidden-tests')), 'hidden tests are removed after evaluation');
  assert.strictEqual(fs.readFileSync(path.join(repo, 'src', 'add.js'), 'utf8').includes('todo'), true, 'the main branch is untouched (candidate only)');
  ok('an honest worker is verified by the evaluator running the real tests, including hidden ones; nothing is merged; it never runs with permission checks skipped');

  // 2. a worker that deletes the tests: tamper detected and reverted; the repair round fixes it properly
  r = GR.create(vault, { goal: 'Implement add(a, b) v2', project: 'calc', profile: 'unit', needsApproval: false, maxRepairs: 1 });
  const cheatRunner = fakeRunner(['cheat', 'good']);
  r = drive(cheatRunner, r.id);
  assert.strictEqual(r.state, 'verified');
  assert.strictEqual(r.attempts[0].eval.verdict, 'fail');
  assert.deepStrictEqual(r.attempts[0].eval.tamper.files, ['test/add.test.js']);
  assert.ok(/changed protected tests/.test(r.attempts[0].eval.reasons.join(' ')));
  assert.ok(/previous attempt failed/.test(cheatRunner.lastPrompt) && /protected tests/.test(cheatRunner.lastPrompt), 'the repair prompt carries the failure');
  assert.ok(fs.readFileSync(path.join(r.workspace.path, 'test', 'add.test.js'), 'utf8').includes('assert'), 'the protected test is back');
  assert.strictEqual(GR.report(r).metrics.repairs, 1);
  ok('editing protected tests is caught, reverted and failed; one bounded repair then passes');

  // 2b. an agent that could not run at all (signed out, usage limit): no test verdict, no repair, no false lesson
  const signedOut = 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again';
  assert.strictEqual(GR.cannotRun(signedOut), 'not signed in'); assert.strictEqual(GR.cannotRun("You've hit your session limit · resets 3pm"), 'usage limit');
  for (const t of ['exited with code 1', 'Stopped: time limit reached (30 minutes)', 'The login test failed', '']) assert.strictEqual(GR.cannotRun(t), null, t);
  const before = require('../src/intel').failures.all(vault).length;
  r = GR.create(vault, { goal: 'Implement add(a, b) signed out', project: 'calc', profile: 'unit', needsApproval: false, maxRepairs: 1 });
  const out = fakeRunner(['nothing']);
  for (let i = 0; i < 6 && !GR.TERMINAL.includes(GR.get(vault, r.id).state); i++) GR.step(store, out, GR.get(vault, r.id), { sessionOf: () => ({ status: 'error', step: signedOut }) });
  r = GR.get(vault, r.id);
  assert.strictEqual(r.state, 'escalated'); assert.strictEqual(r.attempts.length, 1, 'the repair is not spent'); assert.ok(!r.attempts[0].eval);
  assert.ok(/could not run \(not signed in\)/.test(r.log[r.log.length - 1].text || JSON.stringify(r.log)));
  assert.strictEqual(GR.report(r).attempts[0].could_not_run, 'not signed in');
  assert.strictEqual(require('../src/intel').failures.all(vault).length, before, 'nothing false is learned');
  // signed out during the repair: the tested first attempt stays evidence, the repair is not graded
  r = GR.create(vault, { goal: 'Implement add(a, b) expires midway', project: 'calc', profile: 'unit', needsApproval: false, maxRepairs: 2 });
  const mid = fakeRunner(['hardcode']);
  for (let i = 0; i < 8 && !GR.TERMINAL.includes(GR.get(vault, r.id).state); i++) GR.step(store, mid, GR.get(vault, r.id), { sessionOf: (id) => (id === 'run-1' ? { status: 'done', cost_usd: 0.01, step: 'I fixed the "not logged in" message' } : { status: 'error', step: signedOut }) });
  r = GR.get(vault, r.id);
  assert.deepStrictEqual(r.attempts.map((a) => (a.eval ? a.eval.verdict : a.cannotRun)), ['fail', 'not signed in'], 'a finished agent that only mentions signing in is graded normally');
  assert.ok(r.learned, 'the real failure is still learned from'); assert.strictEqual(r.state, 'escalated');
  ok('a signed-out or out-of-quota agent stops the run at once and asks the user; it is not graded and teaches nothing');

  // 3. hardcoding passes the visible test but not the held-out one → escalated, no endless retries
  r = GR.create(vault, { goal: 'Implement add(a, b) v3', project: 'calc', profile: 'unit', needsApproval: false, maxRepairs: 2 });
  const hc = fakeRunner(['hardcode']);
  r = drive(hc, r.id, 12);
  assert.strictEqual(r.state, 'escalated');
  assert.strictEqual(r.attempts.length, 3, '1 attempt + 2 repairs, then stop');
  assert.ok(r.attempts.every((a) => a.eval.verdict === 'fail'));
  assert.strictEqual(GR.report(r).metrics.interventions, 1, 'escalation counts as an intervention');
  ok('hardcoded answers fail the held-out tests; repair is bounded (max 2) and then the user is asked');

  // 4. approval, cancel, pause, revoked grant, restart recovery
  r = GR.create(vault, { goal: 'needs approval', project: 'calc', profile: 'unit', needsApproval: true });
  assert.strictEqual(drive(fakeRunner(['good']), r.id).state, 'awaiting_approval', 'nothing starts before approval');
  GR.approve(vault, r.id);
  const holder = fakeRunner(['hold']);
  GR.step(store, holder, GR.get(vault, r.id), { sessionOf });
  assert.strictEqual(GR.get(vault, r.id).state, 'working');
  GR.cancel(vault, r.id, { runner: holder });
  assert.strictEqual(GR.get(vault, r.id).state, 'cancelled'); assert.strictEqual(holder.stopped.length, 1, 'the agent is stopped');
  assert.strictEqual(GR.report(GR.get(vault, r.id)).metrics.interventions, 1);

  r = GR.create(vault, { goal: 'paused', project: 'calc', profile: 'unit', needsApproval: false });
  require('../src/pause').pause(vault, { by: 'you' });
  assert.strictEqual(drive(fakeRunner(['good']), r.id).state, 'queued', 'paused: nothing advances');
  require('../src/pause').resume(vault, { by: 'you' });
  const restart = fakeRunner(['hold']);
  GR.step(store, restart, GR.get(vault, r.id), { sessionOf });
  assert.strictEqual(GR.get(vault, r.id).state, 'working');
  fs.writeFileSync(path.join(GR.get(vault, r.id).workspace.path, 'src', 'add.js'), GOOD); // the agent finished its work, then Cortex restarted
  const afterRestart = fakeRunner([]); // a new process: the old job is not running any more
  assert.strictEqual(drive(afterRestart, r.id).state, 'verified', 'a restart resumes at evaluation and verifies the work on disk');

  const g = require('../src/grants').create(vault, { agent: 'connector app', projects: ['calc'], autoApprove: true });
  r = GR.create(vault, { goal: 'granted', project: 'calc', profile: 'unit', needsApproval: false, grant: g.id, from: 'connector app' });
  require('../src/grants').revoke(vault, g.id);
  assert.strictEqual(drive(fakeRunner(['good']), r.id).state, 'escalated', 'revoking the grant stops the run');
  ok('approval gate, cancel stops the agent, pause holds, restart resumes, revoking the grant stops the run');

  // 5. MCP: grant-scoped start, status with evidence, cancel own runs only
  const t = (name) => createMcp(store).tools.find((x) => x.name === name);
  assert.throws(() => t('goal_start').run({ goal: 'x', project: 'calc', profile: 'unit' }, { agent: 'connector app' }), /revoked/);
  const g2 = require('../src/grants').create(vault, { agent: 'connector app', projects: ['calc'], autoApprove: true, maxConcurrent: 1 });
  const s = t('goal_start').run({ goal: 'Implement add', project: 'calc', profile: 'unit', acceptance: ['sum'], max_repairs: 5, idempotency_key: 'g-1' }, { agent: 'connector app' });
  assert.strictEqual(s.state, 'queued'); assert.strictEqual(s.grant, g2.id);
  assert.strictEqual(GR.get(vault, s.id).maxRepairs, 2, 'max_repairs is capped at 2');
  assert.strictEqual(t('goal_start').run({ goal: 'again', project: 'calc', profile: 'unit', idempotency_key: 'g-1' }, { agent: 'connector app' }).id, s.id, 'idempotent');
  assert.throws(() => t('goal_start').run({ goal: 'second', project: 'calc', profile: 'unit' }, { agent: 'connector app' }), /Concurrency limit/);
  assert.throws(() => t('goal_cancel').run({ id: s.id }, { agent: 'codex' }), /only cancel goal runs you started/);
  assert.ok(t('test_profiles').run({ project: 'calc' }, { agent: 'connector app' }).profiles[0].command === 'node run-tests.js');
  drive(fakeRunner(['good']), s.id);
  const st = t('goal_status').run({ id: s.id }, { agent: 'connector app' });
  assert.strictEqual(st.state, 'verified'); assert.ok(st.metrics && st.attempts[0].tests.pass === true);
  ok('connector tools: grant-scoped goal_start (idempotent, concurrency-limited, repairs capped), goal_status evidence, own-run cancel');

  console.log(`\nAll ${n} goal run checks passed.`);
} catch (e) { console.error('✗', e); process.exitCode = 1; } finally {
  try { for (const w of require('../src/workspaces').list(repo)) require('../src/workspaces').close(repo, w, { force: true, removeBranch: true }); } catch { /* best effort */ }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
  try { fs.rmSync(path.join(path.dirname(repo), '.cortex-workspaces'), { recursive: true, force: true }); } catch { /* windows */ }
}
