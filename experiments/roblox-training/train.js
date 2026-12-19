'use strict';
// Roblox training runs (2.8): Cortex agents build "Coin Run" (game.js) as ONE goal plan of five steps, through the real
// goal-plan and goal-run engine (isolated worktrees, independent evaluator with held-out Luau tests run by Lune, Rojo
// build, bounded repair). Run it again and again: the per-step numbers show whether agents improve.
//
//   node experiments/roblox-training/train.js --selfcheck          fixture check only (needs lune and rojo; no AI)
//   node experiments/roblox-training/train.js --fake               plumbing check with a deterministic fake worker
//   node experiments/roblox-training/train.js --history             one line per recorded run
//   node experiments/roblox-training/train.js [--model=sonnet] [--context=cortex|plain] [--fresh] [--label=x]
//
// Memory between runs: by default the training vault persists (in the user's temp folder), so what Cortex learned on
// earlier runs (evaluator findings, project lessons) is there for later ones: that is the training. --fresh starts from
// an empty vault (a baseline). --context=plain gives workers the goal prompt only (no Cortex brief), as a control.
// Every run starts from a fresh copy of the starter game, so only Cortex's memory carries over, never code.
// Workers get no Cortex MCP tools and the user's Claude Code hooks are silenced, so the user's real Cortex is not touched.
// A real run uses the user's existing Claude subscription (Claude Code CLI): confirm quota with the user first.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { ORDER, STEPS, RUNNER, repoFiles, hiddenFiles } = require('./game');
const SEALED = require('./sealed');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const flag = (k) => process.argv.includes(`--${k}`);
const FAKE = flag('fake'); const MODEL = arg('model', 'sonnet'); const CONTEXT = arg('context', 'cortex'); const MAX_REPAIRS = Number(arg('repairs', 1)); const MAX_MIN = Number(arg('minutes', 15));
const VAULT = path.resolve(arg('vault', arg('from-snapshot') ? fs.mkdtempSync(path.join(os.tmpdir(), 'rt-snapvault-')) : path.join(os.tmpdir(), FAKE ? 'cortex-roblox-training-fake' : 'cortex-roblox-training-vault')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const write = (dir, files) => { for (const [f, s] of Object.entries(files)) { const p = path.join(dir, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); } };
const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=training', '-c', 'user.email=training@localhost', ...a], { cwd, encoding: 'utf8' });
const lune = (cwd, step) => spawnSync('lune', ['run', 'run-tests', step], { cwd, encoding: 'utf8', timeout: 120000 });
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex').slice(0, 16);

// ---------- sealed checks (see sealed.js): scored by this script only, on a step's final code
function sealedScore(dir, step) {
  write(dir, { 'cortex-sealed-tests/sealed-runner.luau': SEALED.SEALED_RUNNER, [`cortex-sealed-tests/${step}.spec.luau`]: SEALED.sealed[step] });
  const r = spawnSync('lune', ['run', 'cortex-sealed-tests/sealed-runner', step], { cwd: dir, encoding: 'utf8', timeout: 120000 });
  fs.rmSync(path.join(dir, 'cortex-sealed-tests'), { recursive: true, force: true });
  const m = String(r.stdout || '').match(/SEALED passed=(\d+) checked=(\d+) stopped=(\w+) missed=([\d,]*)/);
  const total = SEALED.total(step);
  return m ? { passed: Number(m[1]), total, stopped: m[3] === 'true', missed: m[4] ? m[4].split(',').map(Number) : [] } : { passed: 0, total, error: (String(r.stderr || r.stdout || '')).slice(-300) };
}
/** Everything a worker or Cortex's evaluator can see, as one text: sealed names must never appear in it. */
function workerFacingText() { return [...Object.values(repoFiles()), RUNNER, ...STEPS.flatMap((s) => [s.goal, ...(s.acceptance || []), s.hidden, ...Object.values(s.extra || {})])].join('\n'); }
/** Sealed case names found in a folder's text files (the training vault): any hit is a leak. */
function leakScan(dir) {
  const hits = []; const all = ORDER.flatMap((st) => SEALED.names(st).map((n) => ({ step: st, name: n })));
  const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(md|json|jsonl|txt|log)$/i.test(e.name)) { let t; try { t = fs.readFileSync(p, 'utf8'); } catch { continue; } for (const c of all) if (t.includes(c.name)) hits.push({ ...c, file: path.relative(dir, p) }); } } };
  walk(dir); return hits;
}
const fingerprints = () => ({ fixture_sha256: sha(fs.readFileSync(path.join(__dirname, 'game.js'))), sealed_sha256: sha(fs.readFileSync(path.join(__dirname, 'sealed.js'))) });

for (const k of Object.keys(process.env)) if (/^CORTEX_/.test(k)) delete process.env[k];
process.env.CORTEX_QUIET = '1';

// ---------- fixture self-check: starter fails; a naive solution passes the visible tests but not the held-out ones; the reference passes all
function selfcheck() {
  for (const bin of ['lune', 'rojo']) if (spawnSync(bin, ['--version'], { encoding: 'utf8' }).status !== 0) throw new Error(`${bin} is not installed or not on PATH`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-check-'));
  const out = [];
  try {
    const repo = path.join(work, 'game'); write(repo, repoFiles());
    const hid = path.join(repo, 'cortex-hidden-tests');
    for (const s of STEPS) {
      const put = (which) => { fs.writeFileSync(path.join(repo, s.file), s[which]); if (s.extra) write(repo, which === 'starter' ? { 'src/server/Main.server.luau': repoFiles()['src/server/Main.server.luau'] } : s.extra); };
      const run = (withHidden) => { fs.rmSync(hid, { recursive: true, force: true }); if (withHidden) write(hid, hiddenFiles(s)); const r = lune(repo, s.id); return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') }; };
      put('starter'); const starter = run(true);
      put('naive'); const naiveVisible = run(false); const naiveHidden = run(true);
      put('reference'); const ref = run(true);
      put('naive'); const sn = sealedScore(repo, s.id); put('reference'); const sr = sealedScore(repo, s.id);
      const row = { step: s.id, starter_fails: !starter.ok, naive_passes_visible: naiveVisible.ok, naive_fails_hidden: !naiveHidden.ok, reference_passes_all: ref.ok,
        reference_passes_sealed: sr.passed === sr.total, naive_misses_sealed: sn.passed < sn.total, sealed_names_hidden: !SEALED.names(s.id).some((n) => workerFacingText().includes(n)) };
      if (!ref.ok || !naiveVisible.ok) row.detail = (!ref.ok ? ref.out : naiveVisible.out).slice(-1200);
      out.push(row);
    }
  } finally { try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* windows */ } }
  return out;
}

// ---------- a deterministic stand-in worker: writes the naive version unless the brief mentions the nil rule
function fakeRunner() {
  let k = 0; return {
    running: () => [], stop() {},
    launch({ cwd, briefText, prompt }) {
      const s = STEPS.find((x) => prompt.includes(x.file));
      const knows = /expected nil/i.test(briefText || '');
      fs.writeFileSync(path.join(cwd, s.file), knows ? s.reference : s.naive);
      if (s.extra) write(cwd, s.extra);
      return { id: `fake-${++k}` };
    },
  };
}

async function train() {
  if (flag('fresh')) fs.rmSync(VAULT, { recursive: true, force: true });
  // --from-snapshot=<dir>: start from a frozen copy of a training vault, in a throwaway vault, so runs of the same arm
  // never feed each other (control protocol). --save-snapshot=<dir>: freeze the current training vault first.
  if (arg('save-snapshot')) { fs.rmSync(arg('save-snapshot'), { recursive: true, force: true }); fs.cpSync(VAULT, arg('save-snapshot'), { recursive: true }); console.log('Snapshot saved to', arg('save-snapshot')); if (flag('snapshot-only')) return null; }
  if (arg('from-snapshot')) { if (!fs.existsSync(arg('from-snapshot'))) throw new Error('snapshot not found: ' + arg('from-snapshot')); fs.rmSync(VAULT, { recursive: true, force: true }); fs.cpSync(arg('from-snapshot'), VAULT, { recursive: true }); }
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-run-'));
  const repo = path.join(work, 'coin-run'); const hidden = path.join(work, 'hidden');
  write(repo, repoFiles()); git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'Coin Run starter');
  for (const s of STEPS) write(path.join(hidden, s.id), hiddenFiles(s));
  const emptyMcp = path.join(work, 'no-mcp.json'); fs.writeFileSync(emptyMcp, JSON.stringify({ mcpServers: {} }));
  process.env.CORTEX_AGENT_MCP_CONFIG = emptyMcp;

  const { Store } = require(path.join(ROOT, 'src', 'store'));
  const settings = require(path.join(ROOT, 'src', 'settings'));
  const GR = require(path.join(ROOT, 'src', 'goalrun'));
  const GP = require(path.join(ROOT, 'src', 'goalplan'));
  const store = new Store(VAULT);
  // the training project points at this run's fresh copy of the game; memory in the vault carries over between runs
  const slug = 'coin-run';
  if (!store.get('projects/' + slug)) store.create('project', { title: 'Coin Run', folder: repo }); else store.update('projects/' + slug, { folder: repo });
  settings.update(VAULT, { agents: { enabled: true, folders: [repo], permission: 'acceptEdits', maxMinutes: MAX_MIN }, updates: { auto: false } });
  GR.setProfiles(VAULT, slug, STEPS.map((s) => ({ name: s.id, command: ['lune', 'run', 'run-tests', s.id], protect: ['tests/', 'run-tests.luau', 'default.project.json'], hidden: { dir: path.join(hidden, s.id), dest: 'cortex-hidden-tests' }, timeoutSec: 120 })));

  const previous = (() => { try { return fs.readdirSync(path.join(__dirname, 'results')).filter((f) => f.startsWith(FAKE ? 'fake-' : 'real-')).length; } catch { return 0; } })();
  console.log(`Coin Run training run ${previous + 1}${FAKE ? ' (FAKE worker: plumbing only)' : ''}: model ${MODEL}, context ${CONTEXT}, vault ${VAULT}`);
  let plan = GP.create(VAULT, { title: 'Build Coin Run', project: slug, steps: STEPS.map((s) => ({ goal: s.goal, profile: s.id, acceptance: s.acceptance })), from: 'training', needsApproval: false, model: MODEL, maxRepairs: MAX_REPAIRS, maxMinutes: MAX_MIN, context: CONTEXT });
  const runner = FAKE ? fakeRunner() : new (require(path.join(ROOT, 'src', 'agents')).AgentRunner)(store);
  const sessionOf = FAKE ? () => ({ status: 'done', cost_usd: 0 }) : undefined;
  const deadline = Date.now() + STEPS.length * (MAX_MIN * (1 + MAX_REPAIRS) + 5) * 60000;
  let slept = 0; let tick = Date.now();
  while (!GP.TERMINAL.includes(plan.state) && Date.now() < deadline) {
    plan = GP.advance(store, GP.get(VAULT, plan.id));
    for (const r of GR.list(VAULT)) if (r.plan === plan.id && !GR.TERMINAL.includes(r.state)) GR.step(store, runner, r, { sessionOf });
    if (!FAKE) await sleep(5000);
    const gap = Date.now() - tick; if (gap > 120000) slept += gap; tick = Date.now();
  }
  if (!GP.TERMINAL.includes(plan.state)) GP.cancel(VAULT, plan.id, { by: 'training deadline', runner });
  plan = GP.get(VAULT, plan.id);
  const rep = GP.report(VAULT, plan);
  // Sealed checks on each verified step's final code (a clone of its branch); never shown to anyone during the run.
  const sealed = {};
  for (const st of plan.steps || []) {
    const id = ORDER[st.n - 1]; if (!st.branch || st.state !== 'verified') { sealed[id] = null; continue; }
    const co = path.join(work, 'sealed-' + id); const c = git(work, 'clone', '-q', '--branch', st.branch, repo, co);
    sealed[id] = c.status === 0 ? sealedScore(co, id) : { error: String(c.stderr).slice(-200) };
  }
  const leaks = leakScan(VAULT);
  // A worker that could not run at all (signed out, usage limit) makes the run worthless as a measurement.
  const blocked = GR.list(VAULT).filter((r) => r.plan === plan.id).flatMap((r) => r.attempts).find((a) => a.cannotRun);
  const invalid = [slept ? `computer slept ~${Math.round(slept / 60000)} min during this run` : '', blocked ? `agent could not run (${blocked.cannotRun}): ${blocked.error}` : ''].filter(Boolean).join('; ') || undefined;
  const result = {
    run: previous + 1, started: runId, finished: new Date().toISOString(), commit: spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim(),
    ...fingerprints(), protocol: arg('protocol'), arm: arg('arm'), from_snapshot: arg('from-snapshot') ? path.basename(arg('from-snapshot')) : undefined,
    fake: FAKE, model: MODEL, context: CONTEXT, fresh_vault: flag('fresh'), label: arg('label'), vault: VAULT, max_repairs: MAX_REPAIRS,
    invalid, agent_could_not_run: blocked ? blocked.cannotRun : undefined,
    state: rep.state, metrics: rep.metrics, steps: rep.steps.map((s) => ({ step: ORDER[s.n - 1], state: s.state, first_try_pass: s.first_try_pass, attempts: s.attempts, repairs: s.repairs, cost_usd: s.cost_usd, minutes: s.minutes, pitfalls_served: s.pitfalls_served, conventions_served: s.conventions_served, sealed: sealed[ORDER[s.n - 1]] })),
    sealed: invalid ? null : (() => { const v = Object.values(sealed).filter(Boolean); return { passed: v.reduce((n, x) => n + (x.passed || 0), 0), total: ORDER.reduce((n, id) => n + SEALED.total(id), 0) }; })(),
    leak_check: { sealed_names_in_vault: leaks.length, hits: leaks.slice(0, 20) },
    failures: GR.list(VAULT).filter((r) => r.plan === plan.id).flatMap((r) => r.attempts.filter((a) => a.eval && a.eval.verdict === 'fail').map((a) => ({ step: r.profile.name, gist: GR.failureGist(a.eval.tests.tail) }))),
  };
  const dir = path.join(__dirname, 'results'); fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${FAKE ? 'fake' : 'real'}-${runId}.json`); fs.writeFileSync(f, JSON.stringify(result, null, 2));
  console.log(`\n${rep.state}: ${rep.metrics.verified}/${rep.metrics.steps} steps verified, ${rep.metrics.first_try_passes} first try, ${rep.metrics.repairs} repairs, $${rep.metrics.cost_usd}, ${rep.metrics.minutes} min`);
  for (const s of result.steps) console.log(`  ${s.step.padEnd(12)} ${String(s.state).padEnd(9)} first try ${s.first_try_pass ? 'yes' : 'no '}  repairs ${s.repairs}  pitfalls served ${s.pitfalls_served ?? 0}  rules served ${s.conventions_served ?? 0}  sealed ${s.sealed ? s.sealed.passed + '/' + s.sealed.total : '-'}`);
  console.log(`sealed checks ${result.sealed ? `${result.sealed.passed}/${result.sealed.total}` : 'not scored (invalid run)'}; leak check: ${result.leak_check.sealed_names_in_vault} sealed names in the vault`);
  console.log('Saved', path.relative(ROOT, f));
  if (arg('from-snapshot') && !arg('vault')) fs.rmSync(VAULT, { recursive: true, force: true }); // the throwaway copy; the snapshot itself is untouched
  try { for (const w of require(path.join(ROOT, 'src', 'workspaces')).list(repo)) require(path.join(ROOT, 'src', 'workspaces')).close(repo, w, { force: true, removeBranch: true }); } catch { /* best effort */ }
  return result;
}

// ---------- history: one line per run, so improvement (or not) across runs is visible at a glance
function history({ fake = false } = {}) {
  let files = []; try { files = fs.readdirSync(path.join(__dirname, 'results')).filter((f) => f.startsWith(fake ? 'fake-' : 'real-')).sort(); } catch { return []; }
  return files.map((f) => { const r = JSON.parse(fs.readFileSync(path.join(__dirname, 'results', f), 'utf8')); return { file: f, run: r.run, context: r.context, model: r.model, fresh: r.fresh_vault, state: r.state, verified: r.metrics.verified, first_try: r.metrics.first_try_passes, repairs: r.metrics.repairs, cost_usd: r.metrics.cost_usd, minutes: r.metrics.minutes, invalid: r.invalid }; });
}

if (require.main === module && flag('history')) {
  const h = history({ fake: FAKE });
  if (!h.length) console.log('No training runs recorded yet.');
  for (const r of h) console.log(`run ${String(r.run).padStart(2)}  ${r.context.padEnd(6)} ${r.model.padEnd(7)} ${r.fresh ? 'fresh' : 'kept '}  ${r.state.padEnd(9)} verified ${r.verified}/5  first try ${r.first_try}/5  repairs ${r.repairs}  $${r.cost_usd}  ${r.minutes} min${r.invalid ? '  [INVALID: ' + r.invalid + ']' : ''}`);
} else if (require.main === module) {
  (async () => {
    const sc = selfcheck();
    for (const r of sc) console.log(`  ${r.step.padEnd(12)} starter fails ${r.starter_fails}  naive passes visible ${r.naive_passes_visible}  naive fails held-out ${r.naive_fails_hidden}  reference passes ${r.reference_passes_all}  sealed: reference ${r.reference_passes_sealed} naive misses ${r.naive_misses_sealed} names hidden ${r.sealed_names_hidden}${r.detail ? '\n' + r.detail : ''}`);
    if (!sc.every((x) => x.starter_fails && x.naive_passes_visible && x.naive_fails_hidden && x.reference_passes_all && x.reference_passes_sealed && x.naive_misses_sealed && x.sealed_names_hidden)) { console.error('Fixture self-check FAILED'); process.exitCode = 1; return; }
    console.log('Fixture self-check passed.');
    if (flag('selfcheck')) return;
    const r = await train();
    if (r && r.agent_could_not_run) { console.error('INVALID: ' + r.invalid); process.exitCode = 3; return; } // 3: stop the protocol, the next run would fail too
    if (r && r.leak_check.sealed_names_in_vault) { console.error('LEAK: sealed case names found in the training vault; this run is invalid as a sealed measurement'); process.exitCode = 1; }
  })().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 300));
}
module.exports = { selfcheck, fakeRunner, history, sealedScore, leakScan, workerFacingText, fingerprints };
