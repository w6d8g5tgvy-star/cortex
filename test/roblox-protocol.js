'use strict';
// 2.8 Coin Run control protocol, offline (no Lune, no AI): sealed checks stay sealed (their names appear nowhere a
// worker or Cortex's evaluator can see), the leak scan finds them in a vault, the protocol interleaves three arms with
// isolated vaults and refuses real runs without approval, and the export excludes non-comparable runs with a reason.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const dirX = path.join(__dirname, '..', 'experiments', 'roblox-training');
const SEALED = require(path.join(dirX, 'sealed'));
const { ORDER } = require(path.join(dirX, 'game'));
const T = require(path.join(dirX, 'train'));
const P = require(path.join(dirX, 'protocol'));
const E = require(path.join(dirX, 'export'));

let n = 0;
const ok = (name) => { n++; console.log('  ✓ ' + name); };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-rtproto-'));

try {
  console.log('Coin Run control protocol');
  const facing = T.workerFacingText();
  for (const st of ORDER) {
    assert.strictEqual(SEALED.names(st).length, SEALED.total(st), `${st}: every sealed check has a name`);
    for (const nm of SEALED.names(st)) assert.ok(!facing.includes(nm), `sealed name visible to workers: ${nm}`);
  }
  assert.ok(!/cortex-sealed-tests/.test(facing), 'the game repo does not mention the sealed folder');
  const prints = SEALED.SEALED_RUNNER.split('\n').filter((l) => /\bprint\(/.test(l));
  assert.deepStrictEqual(prints.map((l) => l.trim()), ['print(string.format("SEALED passed=%d checked=%d stopped=%s missed=%s", passed, checked, tostring(stopped), table.concat(missed, ",")))'], 'one print, counts only');
  assert.strictEqual((SEALED.SEALED_RUNNER.match(/_what/g) || []).length, 2, 'case names are accepted but never used');
  ok('sealed check names appear nowhere in the worker-facing fixture, and the sealed runner prints only counts');

  const vault = path.join(root, 'vault'); fs.mkdirSync(path.join(vault, 'intel'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'intel', 'failures.json'), JSON.stringify([{ cause: 'FAIL x: a missing coin id: expected nil' }]));
  assert.deepStrictEqual(T.leakScan(vault), []);
  const leaked = SEALED.names('round')[1];
  fs.writeFileSync(path.join(vault, 'note.md'), `worker said: ${leaked}`);
  const hits = T.leakScan(vault);
  assert.strictEqual(hits.length, 1); assert.strictEqual(hits[0].step, 'round'); assert.strictEqual(hits[0].file, 'note.md');
  ok('the leak scan finds a sealed name in any vault text file');

  const pl = P.plan({ runs: 2, snapshot: path.join(root, 'snap'), id: 'p1' });
  assert.deepStrictEqual(pl.map((s) => s.arm), ['A-plain', 'B-fresh', 'C-kept', 'A-plain', 'B-fresh', 'C-kept'], 'interleaved');
  const vaults = pl.filter((s) => s.arm !== 'C-kept').map((s) => s.argv.find((a) => a.startsWith('--vault=')));
  assert.strictEqual(new Set(vaults).size, 4, 'each A/B run has its own throwaway vault');
  assert.ok(pl.filter((s) => s.arm === 'C-kept').every((s) => s.argv.includes(`--from-snapshot=${path.join(root, 'snap')}`) && !s.argv.some((a) => a.startsWith('--vault='))), 'C runs start from the snapshot');
  assert.ok(pl.find((s) => s.arm === 'A-plain').argv.includes('--context=plain'));
  assert.ok(pl.every((s) => !s.argv.includes('--fake')) && P.plan({ runs: 1, snapshot: 's', id: 'x', fake: true }).every((s) => s.argv.includes('--fake')));
  assert.deepStrictEqual(P.budget(9), { runs: 9, est_usd_low: 6.21, est_usd_high: 9.45, worst_usd: 22.5, est_minutes: 36 });
  fs.mkdirSync(path.join(root, 'snap'));
  const dry = spawnSync(process.execPath, [path.join(dirX, 'protocol.js'), `--snapshot=${path.join(root, 'snap')}`, '--runs=1', '--id=dry'], { encoding: 'utf8' });
  assert.strictEqual(dry.status, 0); assert.ok(/Nothing was run\. Real runs need --approved/.test(dry.stdout), dry.stdout);
  ok('three interleaved arms with isolated vaults; real runs refuse to start without --approved');

  const res = path.join(root, 'results'); fs.mkdirSync(res);
  const run = (k, extra) => ({ run: k, protocol: 'p1', arm: extra.arm, context: 'cortex', model: 'sonnet', commit: 'abc', fixture_sha256: 'f1', sealed_sha256: 's1', metrics: { first_try_passes: extra.ft, repairs: 5 - extra.ft, cost_usd: 1 }, sealed: { passed: extra.sp, total: 29 },
    steps: ORDER.map((st, i) => ({ step: st, state: 'verified', first_try_pass: i < extra.ft, attempts: 1, repairs: 0, sealed: { passed: 1, total: 1 } })), leak_check: { sealed_names_in_vault: extra.leak || 0 }, ...extra.more });
  fs.writeFileSync(path.join(res, 'real-1.json'), JSON.stringify(run(1, { arm: 'A-plain', ft: 1, sp: 10 })));
  fs.writeFileSync(path.join(res, 'real-2.json'), JSON.stringify(run(2, { arm: 'C-kept', ft: 5, sp: 29 })));
  fs.writeFileSync(path.join(res, 'real-3.json'), JSON.stringify(run(3, { arm: 'C-kept', ft: 4, sp: 20, leak: 2 })));
  fs.writeFileSync(path.join(res, 'real-4.json'), JSON.stringify(run(4, { arm: 'B-fresh', ft: 3, sp: 25, more: { fixture_sha256: 'f0' } })));
  const x = E.exportRuns({ dir: res, protocol: 'p1', outDir: path.join(root, 'out') });
  assert.strictEqual(x.runs, 4); assert.strictEqual(x.rows, 20);
  const ex = Object.fromEntries(x.manifest.runs.map((r) => [r.file, r.excluded]));
  assert.strictEqual(ex['real-1.json'], null); assert.strictEqual(ex['real-2.json'], null);
  assert.ok(/leaked/.test(ex['real-3.json'])); assert.ok(/different fixture \(f0\)/.test(ex['real-4.json']));
  assert.deepStrictEqual(Object.entries(x.manifest.by_arm).map(([k, v]) => [k, v.runs, v.excluded]).sort(), [['A-plain', 1, 0], ['B-fresh', 0, 1], ['C-kept', 1, 1]]);
  assert.strictEqual(x.manifest.by_arm['B-fresh'].first_try.mean, null); assert.strictEqual(x.manifest.verdict.answer, 'incomplete');
  assert.strictEqual(x.manifest.by_arm['C-kept'].runs, 1); assert.strictEqual(x.manifest.by_arm['A-plain'].sealed_rate.mean, +(10 / 29).toFixed(3));
  assert.ok(x.manifest.runs.every((r) => /^[0-9a-f]{64}$/.test(r.sha256)) && /^[0-9a-f]{64}$/.test(x.manifest.sources['sealed.js']));
  assert.ok(fs.readFileSync(path.join(root, 'out', 'rows.csv'), 'utf8').split('\n')[0].includes('sealed_passed'));
  const c = P.check('p1', { dir: res });
  assert.ok(c.problems.some((p) => /differ in fixture_sha256/.test(p)) && c.problems.some((p) => /leaked/.test(p)));
  // a run whose agent never worked is not a zero score
  fs.writeFileSync(path.join(res, 'real-5.json'), JSON.stringify({ ...run(5, { arm: 'A-plain', ft: 0, sp: 0 }), protocol: 'p2', fake: false, metrics: { first_try_passes: 0, repairs: 1, cost_usd: 0 } }));
  fs.writeFileSync(path.join(res, 'real-6.json'), JSON.stringify({ ...run(6, { arm: 'C-kept', ft: 0, sp: 0 }), protocol: 'p2', fake: false, invalid: 'agent could not run (not signed in): x' }));
  const y = E.exportRuns({ dir: res, protocol: 'p2', outDir: path.join(root, 'out2') });
  assert.ok(y.manifest.runs.every((r) => /^invalid: /.test(r.excluded))); for (const a of ['A-plain', 'C-kept']) { assert.strictEqual(y.manifest.by_arm[a].runs, 0); assert.strictEqual(y.manifest.by_arm[a].excluded, 1); assert.strictEqual(y.manifest.by_arm[a].first_try.mean, null, 'no valid run: no mean, not 0'); }
  assert.strictEqual(E.notMeasured({ fake: false, metrics: { cost_usd: 0.9, first_try_passes: 0 } }), '', 'a real run that failed everything is a real zero');
  assert.strictEqual(P.check('p2', { dir: res }).problems.filter((p) => /invalid/.test(p)).length, 2);
  ok('runs where no agent worked (signed out) are excluded with a reason, never counted as zero scores');
  const V = (arm, ft, sp, more) => ({ arm, commit: 'c', fixture_sha256: 'f', sealed_sha256: 's', model: 'm', metrics: { first_try_passes: ft }, sealed: { passed: sp, total: 29 }, ...more });
  const nine = [...[0, 2, 2].map((f) => V('A-plain', f, 20)), ...[2, 3, 3].map((f) => V('B-fresh', f, 20)), ...[3, 5, 5].map((f) => V('C-kept', f, 29))];
  const v = E.verdict(nine); assert.deepStrictEqual(v['C-kept vs A-plain'], { first_try: 'better', sealed: 'better' });
  assert.deepStrictEqual(v['B-fresh vs A-plain'], { first_try: 'better', sealed: 'no clear difference' });
  assert.strictEqual(E.verdict([...nine.slice(0, 8), V('C-kept', 1, 29)])['C-kept vs A-plain'].first_try, 'no clear difference', 'one bad run overlaps the other arm');
  assert.strictEqual(E.verdict(nine.slice(1)).answer, 'incomplete'); assert.strictEqual(E.verdict([...nine.slice(1), V('A-plain', 0, 0, { commit: 'other' })]).answer, 'not comparable');
  const dup = path.join(root, 'dup'); fs.mkdirSync(dup); for (const f of ['real-1.json', 'real-1b.json']) fs.writeFileSync(path.join(dup, f), JSON.stringify({ ...run(1, { arm: 'A-plain', ft: 0, sp: 0 }), started: 't1' }));
  const dx = E.exportRuns({ dir: dup, protocol: 'p1', outDir: path.join(root, 'out3') }); assert.strictEqual(dx.manifest.by_arm['A-plain'].runs, 1); assert.strictEqual(dx.manifest.by_arm['A-plain'].first_try.mean, 0, 'a valid zero stays zero');
  ok('the win rule fixed in advance is applied per run; incomplete, mixed or duplicate results give no false answer');
  ok('export hashes every result, keeps excluded runs with a reason (leak, other fixture), and check() flags them');

  console.log(`\n${n} protocol checks passed`);
} finally { fs.rmSync(root, { recursive: true, force: true }); }
