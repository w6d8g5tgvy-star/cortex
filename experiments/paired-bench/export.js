'use strict';
// Review export for the paired benchmark: every raw row from every results file, in one CSV, plus a manifest that
// lets an independent reviewer check the numbers without trusting the summaries:
//   - each source file with its SHA-256, commit, model, family and provenance (or that provenance was not recorded);
//   - the frozen task definitions (SHA-256 of tasks.js and of each task's text, visible and hidden cases);
//   - every row flagged as excluded or diagnostic, with the reason and the evidence, so nothing is dropped silently.
// Usage: node experiments/paired-bench/export.js   → writes experiments/paired-bench/review/{rows.csv,manifest.json}
// No model is run; this only reads files already on disk.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HERE = __dirname;
const RESULTS = path.join(HERE, 'results');
const OUT = path.join(HERE, 'review');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// Rows judged after the fact, with the evidence. Newer runs flag these themselves (row.invalid); older ones did not.
const REVIEW_NOTES = [
  { file: 'real-v2-2026-12-05T20-04-16-411Z.json', arm: 'plain', trial: 1, task: 'isbn', status: 'excluded',
    reason: 'The PC slept during this task (about 20:07–22:11 UTC); the row ran 7,422 s with no finished attempt.',
    evidence: 'Windows power log (Power-Troubleshooter) shows the sleep; trial 4 was run as the replacement.' },
  { file: 'real-v2-2026-12-05T22-42-32-991Z.json', status: 'diagnostic',
    reason: 'A single plain rerun of the temperature task to read the full checker output. Not part of any total.' },
  { family: 'v2', task: 'temperature', status: 'fixture-ambiguity', filesBefore: '2026-12-05T23:00:00Z',
    reason: 'The hidden case "21.5K" expected null, but the task text did not say only Celsius and Fahrenheit were allowed. Workers that supported Kelvin failed it. The task text was fixed afterwards; these runs used the old wording.' },
];

function noteFor(file, fam, row) {
  const stamp = (file.match(/(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d)/) || [])[1];
  const when = stamp ? new Date(stamp.replace(/T(\d\d)-(\d\d)-(\d\d)/, 'T$1:$2:$3') + 'Z') : null;
  return REVIEW_NOTES.filter((n) => (!n.file || n.file === file) && (!n.arm || n.arm === row.arm) && (n.trial === undefined || n.trial === row.trial)
    && (!n.task || n.task === row.task) && (!n.family || n.family === fam) && (!n.filesBefore || (when && when < new Date(n.filesBefore))));
}

const csvCell = (v) => { if (v === undefined || v === null) return ''; const s = typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

function build() {
  const files = fs.readdirSync(RESULTS).filter((f) => /^real-.*\.json$/.test(f)).sort();
  const manifest = { generated: new Date().toISOString(), how_to_rerun: ['node experiments/paired-bench/run.js --selfcheck', 'node experiments/paired-bench/export.js'], sources: [], criteria: {}, notes: REVIEW_NOTES, counts: {} };
  const tasksSrc = fs.readFileSync(path.join(HERE, 'tasks.js'));
  const T = require('./tasks');
  manifest.criteria = {
    tasks_js_sha256: sha(tasksSrc),
    note: 'Hashes are of the CURRENT tasks.js. The v2 temperature text changed after the v2 runs (see notes); everything else is as run.',
    families: Object.fromEntries(Object.entries(T.FAMILIES).map(([fam, ts]) => [fam, ts.map((t) => ({ id: t.id, convention: t.convention, text_sha256: sha(JSON.stringify([t.goal, t.acceptance])), visible_sha256: sha(JSON.stringify(t.visible)), hidden_sha256: sha(JSON.stringify(t.hidden)), hidden_cases: (t.hidden || []).length }))])),
    evaluator: 'Cortex goal-run evaluator (src/goalrun.js): runs the approved test profile in the isolated worktree, then the held-out tests copied in; reverts edits to protected tests (tamper); bounded repair.',
  };
  const header = ['source', 'family', 'model', 'commit', 'arm', 'trial', 'task', 'state', 'verified', 'attempts', 'first_attempt_pass', 'cost_usd', 'seconds', 'pitfalls_served', 'brief_tokens', 'tokens_input', 'tokens_output', 'tokens_cached_input', 'status', 'status_reason', 'reasons'];
  const lines = [header.join(',')];
  for (const f of files) {
    const buf = fs.readFileSync(path.join(RESULTS, f)); const r = JSON.parse(buf);
    const fam = r.family || 'v1';
    manifest.sources.push({ file: 'results/' + f, sha256: sha(buf), family: fam, commit: r.commit, model: r.model, trials: r.trials, started: r.started, finished: r.finished, rows: r.rows.length, provenance: r.provenance || 'not recorded in this file (it predates the provenance field); runs used Claude Code CLI under the user\'s existing subscription, and cost_usd is Claude Code\'s API-price equivalent' });
    for (const row of r.rows) {
      const notes = noteFor(f, fam, row);
      const status = row.invalid ? 'excluded' : (notes.find((n) => n.status === 'excluded') || notes.find((n) => n.status === 'diagnostic') || notes[0] || {}).status || 'counted';
      const why = [row.invalid, ...notes.map((n) => n.reason)].filter(Boolean).join(' | ');
      const tk = row.tokens || {};
      lines.push([`results/${f}`, fam, r.model, r.commit, row.arm, row.trial, row.task, row.state, row.verified, row.attempts, row.first_attempt_pass, row.cost_usd, row.seconds, row.pitfalls_served, row.brief_tokens, tk.input, tk.output, tk.cached_input, status, why, (row.reasons || []).join(' / ')].map(csvCell).join(','));
      manifest.counts[status] = (manifest.counts[status] || 0) + 1;
    }
  }
  manifest.token_accounting = 'tokens_* columns are empty for runs before per-attempt token recording was added; those runs kept cost_usd and brief_tokens only.';
  return { csv: lines.join('\n') + '\n', manifest };
}

if (require.main === module) {
  const { csv, manifest } = build();
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'rows.csv'), csv);
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`Wrote review/rows.csv (${csv.split('\n').length - 2} rows) and review/manifest.json`, JSON.stringify(manifest.counts));
}
module.exports = { build, REVIEW_NOTES };
