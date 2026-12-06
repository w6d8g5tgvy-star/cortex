'use strict';
// 2.8 goal plans: ordered steps, each a verified goal run that starts from the previous step's verified branch; one
// approval for the whole plan; grant re-checked at every step; a failed step stops the plan; one budget; cancel;
// connector tools. Workers are simulated; worktrees, git and the evaluator running the real test command are real.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Store } = require('../src/store');
const settings = require('../src/settings');
const GR = require('../src/goalrun');
const GP = require('../src/goalplan');
const { createMcp } = require('../src/mcp');

let n = 0;
const ok = (name) => { n++; console.log('  ✓ ' + name); };
const git = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-plan-'));
const vault = path.join(root, 'vault'); const repo = path.join(root, 'game');
fs.mkdirSync(path.join(repo, 'checks'), { recursive: true });
// step 1 must create world.js; step 2 must create score.js AND world.js must still work (proves it built on step 1)
fs.writeFileSync(path.join(repo, 'checks', 'world.js'), "require('assert').strictEqual(require('../src/world').size(), 10); console.log('world ok');\n");
fs.writeFileSync(path.join(repo, 'checks', 'score.js'), "require('./world'); require('assert').strictEqual(require('../src/score').add(2, 3), 5); console.log('score ok');\n");
fs.writeFileSync(path.join(repo, 'README.md'), '# game\n');
git(repo, 'init', '-q', '-b', 'main'); git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'); git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'start');

const store = new Store(vault);
store.create('project', { title: 'Game', folder: repo });
settings.update(vault, { agents: { enabled: true, folders: [repo] } });
GR.setProfiles(vault, 'game', [{ name: 'world', command: ['node', 'checks/world.js'], protect: ['checks/'] }, { name: 'score', command: ['node', 'checks/score.js'], protect: ['checks/'] }]);

const WORLD = "module.exports = { size: () => 10 };\n"; const SCORE = "module.exports = { add: (a, b) => a + b };\n";
function fakeRunner(behave = {}) {
  let k = 0; return { seen: [], running: () => [], stop() {}, launch({ cwd, prompt }) {
    k++; this.seen.push({ cwd, hadWorld: fs.existsSync(path.join(cwd, 'src', 'world.js')) });
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    if (/world/i.test(prompt) && behave.world !== 'bad') fs.writeFileSync(path.join(cwd, 'src', 'world.js'), WORLD);
    if (/score/i.test(prompt) && behave.score !== 'bad') fs.writeFileSync(path.join(cwd, 'src', 'score.js'), SCORE);
    return { id: 'job-' + k + '-' + Math.random().toString(36).slice(2, 6) };
  } };
}
const sessionOf = () => ({ status: 'done', cost_usd: 0.2, usage: { input: 1000, output: 200, cachedInput: 600 }, model: 'claude-sonnet-test', turns: 3 });
function drive(runner, id, max = 40) { for (let i = 0; i < max; i++) { let p = GP.get(vault, id); if (GP.TERMINAL.includes(p.state) || p.state === 'awaiting_approval') return p; GP.advance(store, p); for (const r of GR.list(vault)) if (!GR.TERMINAL.includes(r.state) && r.plan === id) GR.step(store, runner, r, { sessionOf }); } return GP.get(vault, id); }
const STEPS = [{ goal: 'Create the world module (src/world.js, size() = 10)', profile: 'world' }, { goal: 'Add the score module (src/score.js, add(a, b))', profile: 'score', acceptance: ['the world still works'] }];

try {
  console.log('Goal plans');
  assert.throws(() => GP.create(vault, { project: 'game', steps: [] }), /at least one step/);
  assert.throws(() => GP.create(vault, { project: 'game', steps: [{ goal: 'x', profile: 'nope' }] }), /no approved test profile/);
  assert.throws(() => GP.create(vault, { project: 'game', steps: Array.from({ length: 13 }, () => ({ goal: 'x', profile: 'world' })) }), /At most 12/);
  ok('a plan needs steps, each with an approved test profile; at most 12 steps');

  let p = GP.create(vault, { title: 'Tiny game', project: 'game', steps: STEPS });
  const rn = fakeRunner();
  assert.strictEqual(drive(rn, p.id).state, 'awaiting_approval'); assert.strictEqual(GR.list(vault).length, 0, 'nothing starts before approval');
  GP.approve(vault, p.id);
  p = drive(rn, p.id);
  assert.strictEqual(p.state, 'done', JSON.stringify(p.log));
  assert.strictEqual(rn.seen.length, 2); assert.strictEqual(rn.seen[1].hadWorld, true, 'step 2 started from step 1\'s verified branch');
  const s1 = GR.get(vault, p.steps[0].run); const s2 = GR.get(vault, p.steps[1].run);
  assert.strictEqual(s2.fromBranch, s1.branch);
  assert.strictEqual(p.branch, s2.branch);
  const files = git(repo, 'ls-tree', '-r', '--name-only', p.branch).split('\n');
  assert.ok(files.includes('src/world.js') && files.includes('src/score.js'), 'the final branch holds the whole build');
  assert.ok(!fs.existsSync(path.join(repo, 'src')), 'main is untouched');
  const rep = GP.report(vault, p);
  assert.deepStrictEqual([rep.metrics.steps, rep.metrics.verified, rep.metrics.first_try_passes, rep.metrics.interventions], [2, 2, 2, 1]);
  assert.strictEqual(rep.metrics.cost_usd, 0.4);
  const a0 = GR.report(s1).attempts[0]; assert.deepStrictEqual([a0.tokens, a0.model, a0.turns], [{ input: 1000, output: 200, cached_input: 600 }, 'claude-sonnet-test', 3], 'token accounting per attempt');
  assert.deepStrictEqual(s2.attempts[0].eval.diff.files, ['src/score.js'], 'step 2 is evaluated against step 1\'s result, so only its own change counts');
  ok('one approval runs all steps; each builds on the previous verified branch; the last branch holds the whole build; main untouched; per-step metrics');

  // a step that cannot be verified stops the plan; later steps never start
  p = GP.create(vault, { project: 'game', steps: [...STEPS, { goal: 'Never reached: score bonus', profile: 'score' }], needsApproval: false, maxRepairs: 1 });
  p = drive(fakeRunner({ world: 'bad' }), p.id);
  assert.strictEqual(p.state, 'blocked'); assert.strictEqual(p.steps[0].state, 'failed'); assert.ok(!p.steps[1].run && !p.steps[2].run);
  assert.strictEqual(GR.get(vault, p.steps[0].run).attempts.length, 2, 'the step used its repair first');
  ok('a step that cannot be verified (after its repair) stops the plan and asks the user; later steps never build on it');

  // budget for the whole plan
  p = GP.create(vault, { project: 'game', steps: STEPS, needsApproval: false, budgetUsd: 0.2 });
  p = drive(fakeRunner(), p.id);
  assert.strictEqual(p.state, 'blocked'); assert.ok(/Budget used up before step 2/.test(p.log.slice(-1)[0].msg), JSON.stringify(p.log.slice(-1)));
  ok('one budget covers the whole plan: no step starts once it is used up');

  // grant re-checked at every step: revoking it mid-plan stops the next step
  const grants = require('../src/grants');
  const g = grants.create(vault, { agent: 'connector app', projects: ['game'], autoApprove: true, jobsPerDay: 50 });
  p = GP.create(vault, { project: 'game', steps: STEPS, from: 'connector app', grant: g.id, needsApproval: false });
  GP.advance(store, GP.get(vault, p.id));
  GR.step(store, fakeRunner(), GR.get(vault, GP.get(vault, p.id).steps[0].run), { sessionOf }); GR.step(store, fakeRunner(), GR.get(vault, GP.get(vault, p.id).steps[0].run), { sessionOf });
  grants.revoke(vault, g.id);
  p = drive(fakeRunner(), p.id);
  assert.strictEqual(p.state, 'blocked'); assert.ok(/revoked/.test(JSON.stringify(p.log)), JSON.stringify(p.log.slice(-2)));
  ok('the grant is checked again at every step: revoking it stops the plan');

  // cancel
  p = GP.create(vault, { project: 'game', steps: STEPS, needsApproval: false });
  GP.advance(store, GP.get(vault, p.id));
  const running = GP.get(vault, p.id).steps[0].run;
  p = GP.cancel(vault, p.id);
  assert.strictEqual(p.state, 'cancelled'); assert.strictEqual(GR.get(vault, running).state, 'cancelled');
  assert.strictEqual(GP.advance(store, GP.get(vault, p.id)).state, 'cancelled', 'nothing starts after cancel');
  ok('cancel stops the running step and starts nothing more');

  // connector tools
  const t = (name) => createMcp(store).tools.find((x) => x.name === name);
  assert.throws(() => t('goal_plan_start').run({ project: 'game', steps: STEPS }, { agent: 'connector app' }), /revoked/);
  const g2 = grants.create(vault, { agent: 'connector app', projects: ['game'], autoApprove: true, jobsPerDay: 50 });
  const s = t('goal_plan_start').run({ title: 'via connector', project: 'game', steps: STEPS, max_repairs: 9 }, { agent: 'connector app' });
  assert.strictEqual(s.state, 'running'); assert.strictEqual(s.grant, g2.id); assert.strictEqual(GP.get(vault, s.id).maxRepairs, 2, 'repairs capped');
  assert.throws(() => t('goal_plan_cancel').run({ id: s.id }, { agent: 'codex' }), /only cancel plans you started/);
  drive(fakeRunner(), s.id);
  const st = t('goal_plan_status').run({ id: s.id }, { agent: 'connector app' });
  assert.strictEqual(st.state, 'done'); assert.strictEqual(st.metrics.verified, 2);
  const nog = t('goal_plan_start').run({ project: 'game', steps: STEPS }, { agent: 'someone-without-grant' });
  assert.strictEqual(nog.state, 'awaiting_approval', 'without a grant the user approves the plan once');
  ok('connector tools: grant-scoped goal_plan_start (repairs capped), status with per-step metrics, own-plan cancel; no grant → one user approval');

  console.log(`\nAll ${n} goal plan checks passed.`);
} catch (e) { console.error('✗', e); process.exitCode = 1; } finally {
  try { for (const w of require('../src/workspaces').list(repo)) require('../src/workspaces').close(repo, w, { force: true, removeBranch: true }); } catch { /* best effort */ }
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
}
