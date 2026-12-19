'use strict';
// Frozen-fixture control protocol for Coin Run (2.8). Three arms, interleaved, N runs each:
//   A plain  --context=plain, throwaway empty vault          the goal prompt only (baseline)
//   B fresh  --context=cortex, throwaway empty vault          Cortex learning within one run
//   C kept   --context=cortex, a copy of a frozen snapshot    carry-over from earlier training + inferred rules
// Every C run starts from the same snapshot copy, so runs never feed each other. Each run is scored on sealed checks
// (sealed.js) that no worker or Cortex memory ever sees, and leak-checked.
//
//   node experiments/roblox-training/protocol.js --snapshot=<dir>                 show the plan and budget (default; runs nothing)
//   node experiments/roblox-training/protocol.js --snapshot=<dir> --fake          execute with the deterministic fake worker (no AI)
//   node experiments/roblox-training/protocol.js --snapshot=<dir> --approved      execute REAL runs (the user's subscription)
//   node experiments/roblox-training/train.js --save-snapshot=<dir> --snapshot-only   freeze the current training vault first
//
// Real runs need --approved, which only the user may give after checking their remaining quota. The protocol refuses
// to start on a dirty git tree (results must be traceable to one commit) and checks afterwards that every run used the
// same fixture, sealed set and commit.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const flag = (k) => process.argv.includes(`--${k}`);

function plan({ runs = 3, snapshot, fake = false, model = 'sonnet', id }) {
  const arms = [
    { arm: 'A-plain', args: ['--context=plain', '--fresh'], throwaway: true },
    { arm: 'B-fresh', args: ['--context=cortex', '--fresh'], throwaway: true },
    { arm: 'C-kept', args: ['--context=cortex', `--from-snapshot=${snapshot}`], throwaway: false },
  ];
  const out = [];
  for (let i = 1; i <= runs; i++) {
    for (const a of arms) {
      const vault = a.throwaway ? [`--vault=${path.join(os.tmpdir(), `rt-proto-${id}-${a.arm}-${i}`)}`] : [];
      out.push({ arm: a.arm, i, argv: [path.join(__dirname, 'train.js'), ...a.args, ...vault, `--model=${model}`, `--protocol=${id}`, `--arm=${a.arm}`, `--label=${id}-${a.arm}-${i}`, ...(fake ? ['--fake'] : [])] });
    }
  }
  return out;
}

/** Observed real cost per run so far was $0.69 to $1.05; worst case is every step needing its repair. */
function budget(n) { return { runs: n, est_usd_low: +(n * 0.69).toFixed(2), est_usd_high: +(n * 1.05).toFixed(2), worst_usd: +(n * 2.5).toFixed(2), est_minutes: Math.round(n * 4) }; }

function dirtyTree() {
  const r = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : 'git status failed';
}

/** Is the claude command signed in? (The desktop app's sign-in does not count: the workers use the command.) */
function signedIn() {
  const r = spawnSync('claude', ['auth', 'status'], { encoding: 'utf8', windowsHide: true });
  try { return JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))).loggedIn !== false; } catch { return true; } // older CLI: let the first run tell
}

/** Results of one protocol, and whether they are comparable (same fixture, sealed set, commit; no leaks). */
function check(id, { fake = false, dir = path.join(__dirname, 'results') } = {}) {
  const rows = fs.readdirSync(dir).filter((f) => f.startsWith(fake ? 'fake-' : 'real-')).map((f) => ({ f, r: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) })).filter((x) => x.r.protocol === id);
  const uniq = (k) => [...new Set(rows.map((x) => x.r[k]))];
  const problems = [];
  for (const k of ['fixture_sha256', 'sealed_sha256', 'commit', 'model']) if (uniq(k).length > 1) problems.push(`runs differ in ${k}: ${uniq(k).join(', ')}`);
  for (const x of rows) { const nm = require('./export').notMeasured(x.r); if (nm) problems.push(`${x.f}: ${nm}`); if (x.r.leak_check && x.r.leak_check.sealed_names_in_vault) problems.push(`${x.f}: sealed names leaked into the vault`); }
  return { runs: rows.length, files: rows.map((x) => x.f), problems };
}

if (require.main === module) {
  const snapshot = arg('snapshot');
  const fake = flag('fake'); const runs = Number(arg('runs', 3));
  const id = arg('id', `p${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`);
  if (!snapshot || !fs.existsSync(snapshot)) { console.error('Give --snapshot=<dir>: a frozen training vault (make one with train.js --save-snapshot=<dir> --snapshot-only).'); process.exit(2); }
  const steps = plan({ runs, snapshot: path.resolve(snapshot), fake, model: arg('model', 'sonnet'), id });
  console.log(`Protocol ${id}: ${steps.length} runs (${runs} per arm, interleaved)${fake ? ' with the FAKE worker' : ''}`);
  for (const s of steps) console.log(`  ${s.arm.padEnd(8)} #${s.i}  node ${path.relative(ROOT, s.argv[0])} ${s.argv.slice(1).join(' ')}`);
  if (!fake) console.log('Budget (estimate, existing subscription):', JSON.stringify(budget(steps.length)));
  if (!fake && !flag('approved')) { console.log('\nNothing was run. Real runs need --approved, given by the user after checking their remaining quota.'); process.exit(0); }
  const dirty = dirtyTree(); if (dirty && !fake) { console.error('Refusing: the git tree has uncommitted changes, so results would not match a commit:\n' + dirty); process.exit(1); }
  if (!fake && !signedIn()) { console.error('Refusing: the claude command is not signed in, so every run would fail. Run "claude auth login" first.'); process.exit(1); }
  for (const s of steps) {
    console.log(`\n=== ${s.arm} #${s.i} ===`);
    const r = spawnSync(process.execPath, s.argv, { cwd: ROOT, stdio: 'inherit' });
    if (r.status !== 0) console.error(`run ${s.arm} #${s.i} exited with ${r.status}; continuing (it will show as a problem in the check)`);
    for (const a of s.argv) if (a.startsWith('--vault=')) fs.rmSync(a.slice(8), { recursive: true, force: true });
    if (r.status === 3) { console.error('Stopping here: the agent cannot run, so the remaining runs would fail the same way.'); break; }
  }
  const c = check(id, { fake });
  console.log(`\nProtocol ${id}: ${c.runs}/${steps.length} results recorded. ${c.problems.length ? 'Problems:\n  ' + c.problems.join('\n  ') : 'Comparable: same fixture, sealed set, commit and model; no leaks.'}`);
  const ex = spawnSync(process.execPath, [path.join(__dirname, 'export.js'), `--protocol=${id}`, ...(fake ? ['--fake'] : [])], { cwd: ROOT, stdio: 'inherit' });
  process.exitCode = c.problems.length || ex.status ? 1 : 0;
}
module.exports = { plan, budget, check, signedIn };
