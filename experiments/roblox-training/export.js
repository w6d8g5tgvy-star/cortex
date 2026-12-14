'use strict';
// Paired evidence export for Coin Run training runs: one CSV row per run and step, plus a manifest with SHA-256 of
// every source result file, the fixture and the sealed set, per-arm summaries, and explicit exclusions with reasons.
//
//   node experiments/roblox-training/export.js                    all real runs   -> results/review/
//   node experiments/roblox-training/export.js --protocol=<id>    one protocol    -> results/review/<id>/
//   node experiments/roblox-training/export.js --fake [...]        fake runs       -> a temp folder (never committed)
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d; };
const flag = (k) => process.argv.includes(`--${k}`);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const csvCell = (v) => { const s = v === undefined || v === null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

function exportRuns({ fake = false, protocol, outDir, dir = path.join(__dirname, 'results') } = {}) {
  const files = fs.readdirSync(dir).filter((f) => f.startsWith(fake ? 'fake-' : 'real-') && f.endsWith('.json')).sort();
  const runs = files.map((f) => { const buf = fs.readFileSync(path.join(dir, f)); return { f, sha256: sha(buf), r: JSON.parse(buf.toString('utf8')) }; })
    .filter((x) => !protocol || x.r.protocol === protocol);
  const fixtures = [...new Set(runs.map((x) => x.r.fixture_sha256 || 'unrecorded'))];
  // A run is excluded from comparisons when it is invalid, leaked sealed names, or used a different fixture than the
  // most common one (it is still exported, with the reason).
  const common = fixtures.map((h) => [h, runs.filter((x) => (x.r.fixture_sha256 || 'unrecorded') === h).length]).sort((a, b) => b[1] - a[1])[0];
  const exclusion = (r) => (r.invalid ? `invalid: ${r.invalid}` : r.leak_check && r.leak_check.sealed_names_in_vault ? 'sealed names leaked into the vault'
    : (r.fixture_sha256 || 'unrecorded') !== (common && common[0]) ? `different fixture (${r.fixture_sha256 || 'unrecorded'})` : '');
  // Runs outside a protocol are grouped only with runs of the same Cortex commit (code changes between them matter).
  const arm = (r) => r.arm || `${r.context}-${r.fresh_vault ? 'fresh' : r.from_snapshot ? 'snapshot' : 'kept'}@${r.commit}`;

  const head = ['file', 'run', 'protocol', 'arm', 'context', 'vault', 'model', 'commit', 'fixture_sha256', 'sealed_sha256', 'step', 'state', 'first_try_pass', 'attempts', 'repairs', 'cost_usd', 'minutes', 'pitfalls_served', 'rules_served', 'sealed_passed', 'sealed_total', 'excluded'];
  const lines = [head.join(',')];
  for (const { f, r } of runs) for (const s of r.steps || []) {
    lines.push([f, r.run, r.protocol, arm(r), r.context, r.fresh_vault ? 'fresh' : r.from_snapshot ? `snapshot:${r.from_snapshot}` : 'kept', r.model, r.commit, r.fixture_sha256, r.sealed_sha256, s.step, s.state, s.first_try_pass, s.attempts, s.repairs, s.cost_usd, s.minutes, s.pitfalls_served, s.conventions_served, s.sealed ? s.sealed.passed : '', s.sealed ? s.sealed.total : '', exclusion(r)].map(csvCell).join(','));
  }

  const byArm = {};
  for (const { r } of runs) {
    if (exclusion(r)) continue;
    const a = (byArm[arm(r)] = byArm[arm(r)] || { runs: 0, first_try: [], repairs: [], cost_usd: [], sealed_rate: [] });
    a.runs++; a.first_try.push(r.metrics.first_try_passes); a.repairs.push(r.metrics.repairs); a.cost_usd.push(r.metrics.cost_usd);
    if (r.sealed && r.sealed.total) a.sealed_rate.push(+(r.sealed.passed / r.sealed.total).toFixed(3));
  }
  const mean = (xs) => (xs.length ? +(xs.reduce((n, x) => n + x, 0) / xs.length).toFixed(3) : null);
  for (const a of Object.values(byArm)) for (const k of ['first_try', 'repairs', 'cost_usd', 'sealed_rate']) a[k] = { values: a[k], mean: mean(a[k]) };

  const src = (p) => sha(fs.readFileSync(path.join(__dirname, p)));
  const manifest = {
    generated: new Date().toISOString(), protocol: protocol || null, fake,
    sources: { 'game.js': src('game.js'), 'sealed.js': src('sealed.js'), 'train.js': src('train.js'), 'protocol.js': src('protocol.js') },
    comparison_fixture: common ? common[0] : null,
    runs: runs.map(({ f, sha256, r }) => ({ file: f, sha256, run: r.run, arm: arm(r), commit: r.commit, fixture_sha256: r.fixture_sha256 || null, sealed_sha256: r.sealed_sha256 || null, excluded: exclusion(r) || null })),
    by_arm: byArm,
    notes: [
      'Costs are Claude Code estimates on the user\'s existing subscription, not charges.',
      'sealed_* = checks no worker or Cortex memory ever saw; scored on each verified step\'s final code. Runs before the sealed set existed have no sealed score.',
      'Runs with different fixtures are exported but excluded from by_arm; n per arm is small, so read means as descriptive only.',
    ],
  };
  const out = outDir || (fake ? fs.mkdtempSync(path.join(os.tmpdir(), 'rt-export-fake-')) : path.join(dir, 'review', protocol || ''));
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'rows.csv'), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return { out, rows: lines.length - 1, runs: runs.length, manifest };
}

if (require.main === module) {
  const r = exportRuns({ fake: flag('fake'), protocol: arg('protocol') });
  console.log(`Exported ${r.runs} runs, ${r.rows} step rows to ${r.out}`);
  for (const [a, s] of Object.entries(r.manifest.by_arm)) console.log(`  ${a.padEnd(16)} runs ${s.runs}  first try ${s.first_try.mean}/5  repairs ${s.repairs.mean}  sealed ${s.sealed_rate.mean ?? '-'}  $${s.cost_usd.mean}`);
  for (const x of r.manifest.runs.filter((y) => y.excluded)) console.log(`  excluded ${x.file}: ${x.excluded}`);
}
module.exports = { exportRuns };
