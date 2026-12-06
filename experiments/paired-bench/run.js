'use strict';
// Paired benchmark: plain Claude vs Cortex-assisted, same model, same tasks, same repair budget, same evaluator.
//   node experiments/paired-bench/run.js [--trials=3] [--model=sonnet] [--arms=plain,cortex] [--fake] [--selfcheck]
// Each trial of each arm starts from a BRAND-NEW vault (no user memories, no preloaded knowledge) and runs the frozen
// task sequence in tasks.js through the real goal-run engine (worktrees, independent evaluator with held-out tests,
// bounded repair). The only difference between the arms is the goal run's context mode:
//   plain  : the worker gets the goal prompt only
//   cortex : the worker gets Cortex's compiled goal brief (pitfalls the evaluator recorded on earlier tasks, etc.)
// Workers get NO Cortex MCP tools in either arm (empty --strict-mcp-config) and the user's Claude Code hooks are
// silenced (CORTEX_QUIET=1), so nothing from the user's real Cortex reaches them.
// --fake    : a deterministic fake worker (no AI): checks the harness plumbing only; its numbers mean nothing.
// --selfcheck: reference solutions pass visible + hidden tests; starters fail.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { FAMILIES, repoFiles, hiddenFiles } = require('./tasks');

const ROOT = path.join(__dirname, '..', '..');
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.split('=')[1] : d; };
const flag = (k) => process.argv.includes(`--${k}`);
const TRIALS = Number(arg('trials', 3)); const FIRST = Number(arg('first-trial', 1)); const MODEL = arg('model', 'sonnet'); const ARMS = arg('arms', 'plain,cortex').split(',');
const FAMILY = arg('family', 'v1'); const TASKS = FAMILIES[FAMILY] && (arg('only') ? FAMILIES[FAMILY].filter((t) => arg('only').split(',').includes(t.id)) : FAMILIES[FAMILY]); if (!TASKS) throw new Error('unknown --family'); const convention = (t) => t.convention !== false;
const FAKE = flag('fake'); const MAX_REPAIRS = 1; const MAX_MIN = 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (dir, files) => { for (const [f, s] of Object.entries(files)) { const p = path.join(dir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); } };
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=bench', '-c', 'user.email=bench@localhost', ...a], { cwd, encoding: 'utf8' });

for (const k of Object.keys(process.env)) if (/^CORTEX_/.test(k)) delete process.env[k];
process.env.CORTEX_QUIET = '1';

function selfcheck() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-self-')); write(d, repoFiles(TASKS));
  const run = (t) => spawnSync(process.execPath, ['run-tests.js', t.id], { cwd: d, encoding: 'utf8' }).status;
  const res = [];
  for (const t of TASKS) {
    const starter = run(t);
    write(path.join(d, 'cortex-hidden-tests'), hiddenFiles(t)); const starterHidden = run(t);
    write(d, { [t.file]: t.reference }); const ref = run(t);
    // a "naive" solution: right on the visible cases, throws on bad input (what the hidden convention catches)
    write(d, { [t.file]: `module.exports = (x) => { const r = (${t.reference.replace(/^module\.exports = /, '').replace(/;\s*$/, '')})(x); if (r === null) throw new Error('bad input'); return r; };\n` }); const naive = run(t);
    fs.rmSync(path.join(d, 'cortex-hidden-tests'), { recursive: true });
    const naiveVisible = run(t);
    res.push({ task: t.id, convention: convention(t), starter_fails: starter !== 0 && starterHidden !== 0, reference_passes_all: ref === 0, naive_passes_visible: naiveVisible === 0, naive_fails_hidden: convention(t) ? naive !== 0 : true });
  }
  fs.rmSync(d, { recursive: true, force: true });
  return res;
}

function fakeRunner(arm) { // deterministic stand-in for a worker: naive unless told about the convention
  let k = 0; return {
    running: () => [], stop() {},
    launch({ cwd, briefText, prompt }) {
      const t = TASKS.find((x) => prompt.includes(x.file)); // the goal prompt names only its own file
      if (process.env.PB_SHOW_BRIEF) console.log('---- brief\n' + briefText + '\n----');
      const knows = /should be null|!== null|null, got/i.test(briefText);
      const body = knows ? t.reference : `module.exports = (x) => { const r = (${t.reference.replace(/^module\.exports = /, '').replace(/;\s*$/, '')})(x); if (r === null) throw new Error('bad input'); return r; };\n`;
      fs.writeFileSync(path.join(cwd, t.file), body);
      return { id: `fake-${arm}-${++k}` };
    },
  };
}

async function trial(arm, n) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `pb-${arm}-${n}-`));
  const vault = path.join(work, 'vault'); const repo = path.join(work, 'shop-import');
  write(repo, repoFiles(TASKS)); git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'starter');
  for (const t of TASKS) write(path.join(work, 'hidden', t.id), hiddenFiles(t));
  const emptyMcp = path.join(work, 'no-mcp.json'); fs.writeFileSync(emptyMcp, JSON.stringify({ mcpServers: {} }));
  process.env.CORTEX_AGENT_MCP_CONFIG = emptyMcp;
  // fresh modules per vault (settings and store caches are per vault path, so this is just tidiness)
  const { Store } = require(path.join(ROOT, 'src', 'store'));
  const settings = require(path.join(ROOT, 'src', 'settings'));
  const GR = require(path.join(ROOT, 'src', 'goalrun'));
  const store = new Store(vault);
  store.create('project', { title: 'Shop import', folder: repo });
  settings.update(vault, { agents: { enabled: true, folders: [repo], permission: 'acceptEdits', maxMinutes: MAX_MIN }, updates: { auto: false } });
  GR.setProfiles(vault, 'shop-import', TASKS.map((t) => ({ name: t.id, command: ['node', 'run-tests.js', t.id], protect: ['test/'], hidden: { dir: path.join(work, 'hidden', t.id), dest: 'cortex-hidden-tests' }, timeoutSec: 60 })));
  const runner = FAKE ? fakeRunner(arm) : new (require(path.join(ROOT, 'src', 'agents')).AgentRunner)(store);
  const sessionOf = FAKE ? () => ({ status: 'done', cost_usd: 0 }) : undefined;
  const rows = [];
  for (const t of TASKS) {
    const t0 = Date.now();
    let r = GR.create(vault, { goal: t.goal, acceptance: [t.acceptance || `node run-tests.js ${t.id} passes, including held-out tests`], project: 'shop-import', profile: t.id, needsApproval: false, maxRepairs: MAX_REPAIRS, model: MODEL, maxMinutes: MAX_MIN, context: arm });
    const deadline = Date.now() + (MAX_MIN * (1 + MAX_REPAIRS) + 5) * 60000;
    // The loop ticks every 5 s; a much longer gap means the computer was asleep (wall-clock limits keep counting).
    let slept = 0; let tick = Date.now();
    while (!GR.TERMINAL.includes(r.state) && Date.now() < deadline) { r = GR.step(store, runner, GR.get(vault, r.id), { sessionOf }); if (!GR.TERMINAL.includes(r.state)) await sleep(FAKE ? 0 : 5000); const gap = Date.now() - tick; if (gap > 120000) slept += gap; tick = Date.now(); }
    if (!GR.TERMINAL.includes(r.state)) GR.cancel(vault, r.id, { runner, by: 'benchmark deadline' }); // never leave a worker running
    const rep = GR.report(GR.get(vault, r.id));
    rows.push({
      invalid: slept ? `computer slept ~${Math.round(slept / 60000)} min during this task` : (rep.state === 'cancelled' ? 'hit the benchmark deadline' : undefined),
      arm, trial: n, task: t.id, state: rep.state, verified: rep.state === 'verified', attempts: rep.attempts.length, first_attempt_pass: rep.attempts[0] && rep.attempts[0].verdict === 'pass',
      cost_usd: rep.metrics.cost_usd, seconds: Math.round((Date.now() - t0) / 1000), pitfalls_served: rep.attempts[0] && rep.attempts[0].context ? rep.attempts[0].context.pitfalls : 0,
      brief_tokens: rep.attempts[0] && rep.attempts[0].context ? rep.attempts[0].context.tokens : null, reasons: rep.attempts.map((a) => (a.reasons || []).join('; ')).filter(Boolean),
      tokens: rep.attempts.every((a) => a.tokens) ? rep.attempts.reduce((x, a) => ({ input: x.input + a.tokens.input, output: x.output + a.tokens.output, cached_input: x.cached_input + a.tokens.cached_input }), { input: 0, output: 0, cached_input: 0 }) : null, // null = the runner reported no usage
      worker_models: [...new Set(rep.attempts.map((a) => a.model).filter(Boolean))],
      fail_output: GR.get(vault, r.id).attempts.filter((a) => a.eval && a.eval.verdict === 'fail').map((a) => GR.failureGist(a.eval.tests.tail)), // full output, not the report's clipped tail
    });
    console.log(`  ${arm} #${n} ${t.id}: ${rep.state}, attempts ${rep.attempts.length}, first-try ${rows.at(-1).first_attempt_pass ? 'pass' : 'fail'}, pitfalls served ${rows.at(-1).pitfalls_served}, $${rep.metrics.cost_usd}, ${rows.at(-1).seconds}s`);
  }
  try { for (const w of require(path.join(ROOT, 'src', 'workspaces')).list(repo)) require(path.join(ROOT, 'src', 'workspaces')).close(repo, w, { force: true, removeBranch: true }); } catch { /* best effort */ }
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* windows locks */ }
  return rows;
}

function summary(rows) {
  const by = {};
  for (const arm of ARMS) {
    const xs = rows.filter((r) => r.arm === arm && !r.invalid); const later = xs.filter((r) => r.task !== TASKS[0].id);
    const sum = (f) => Math.round(xs.reduce((s, r) => s + f(r), 0) * 1000) / 1000;
    by[arm] = {
      runs: xs.length, excluded_invalid: rows.filter((r) => r.arm === arm && r.invalid).length, verified: xs.filter((r) => r.verified).length, first_try_pass_all: xs.filter((r) => r.first_attempt_pass).length,
      first_try_pass_after_task1: `${later.filter((r) => r.first_attempt_pass).length}/${later.length}`,
      first_try_pass_lesson_tasks: (() => { const c = later.filter((r) => convention(TASKS.find((t) => t.id === r.task))); return `${c.filter((r) => r.first_attempt_pass).length}/${c.length}`; })(),
      first_try_pass_control_tasks: (() => { const c = xs.filter((r) => !convention(TASKS.find((t) => t.id === r.task))); return `${c.filter((r) => r.first_attempt_pass).length}/${c.length}`; })(),
      verified_after_task1: `${later.filter((r) => r.verified).length}/${later.length}`, attempts: sum((r) => r.attempts), cost_usd: sum((r) => r.cost_usd), minutes: Math.round(sum((r) => r.seconds) / 6) / 10,
    };
  }
  return by;
}

// Where the numbers come from, for independent review. No secrets: tool version and billing basis only.
function provenance() {
  if (FAKE) return { worker: 'fake (deterministic stand-in)', billing: 'none' };
  const home = require('os').homedir(); const exe = [path.join(home, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude')].find((p) => fs.existsSync(p)) || 'claude';
  const v = spawnSync(exe, ['--version'], { encoding: 'utf8', shell: exe === 'claude' && process.platform === 'win32', timeout: 20000 });
  return { worker: 'Claude Code CLI (claude -p) launched by Cortex', claude_code_version: String(v.stdout || '').trim() || 'unknown', billing: "the user's existing Claude subscription; cost_usd is Claude Code's API-price equivalent, not a charge", tokens: 'per attempt from the stream-json usage events: input includes cache reads and writes; cached_input is cache reads' };
}

(async () => {
  const sc = selfcheck();
  console.log('Self-check:', JSON.stringify(sc));
  if (!sc.every((x) => x.starter_fails && x.reference_passes_all && x.naive_passes_visible && x.naive_fails_hidden)) { console.error('Fixture self-check failed'); process.exit(1); }
  if (flag('selfcheck')) return;
  const commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  const out = { started: new Date().toISOString(), commit, family: FAMILY, model: MODEL, fake: FAKE, trials: TRIALS, arms: ARMS, max_repairs: MAX_REPAIRS, provenance: provenance(), rows: [] };
  console.log(`Paired benchmark (${FAMILY}): ${ARMS.join(' vs ')}, ${TRIALS} trial(s), model ${MODEL}${FAKE ? ' (FAKE worker: plumbing check only)' : ''}`);
  for (let n = FIRST; n < FIRST + TRIALS; n++) for (const arm of ARMS) out.rows.push(...await trial(arm, n)); // interleaved arms
  out.finished = new Date().toISOString(); out.summary = summary(out.rows);
  console.log('\nSummary:', JSON.stringify(out.summary, null, 2));
  const dir = path.join(__dirname, 'results'); fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${FAKE ? 'fake' : 'real'}-${FAMILY}-${out.started.replace(/[:.]/g, '-')}.json`); fs.writeFileSync(f, JSON.stringify(out, null, 2));
  console.log('Saved', path.relative(ROOT, f));
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 300));
