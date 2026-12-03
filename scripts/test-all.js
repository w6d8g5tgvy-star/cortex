'use strict';
// Release-readiness runner: runs every test file from package.json's "test" script separately (own process, own
// timeout), prints a PASS/FAIL table with durations, exits non-zero on any unexpected failure.
// Known environment failures can be allow-listed per platform (they are shown as KNOWN, not FAIL, with the reason).
// Usage: node scripts/test-all.js [--timeout=<seconds>] [--only=a,b] [--strict] [--extra=test/x.js,test/y.js]
const { spawnSync } = require('child_process');
const path = require('path');
const root = path.join(__dirname, '..');
const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith('--' + n + '=')); return a ? a.split('=').slice(1).join('=') : d; };
const strict = process.argv.includes('--strict'); // ignore the allow-list
const timeoutMs = Number(arg('timeout', 300)) * 1000;
const only = arg('only', '') ? arg('only').split(',') : null;

// test name -> reason (only applied on the listed platform; keep honest and short)
const KNOWN = {
  win32: {
    // filled in after verification on v2.5.0 + W5 diagnosis; see docs/qa-known-failures.md
  },
};

let files = require(path.join(root, 'package.json')).scripts.test.match(/test\/[\w.-]+\.js/g);
const extra = arg('extra', '');
if (extra) files = files.concat(extra.split(',').filter((f) => !files.includes(f)));
if (only) files = files.filter((f) => only.some((o) => f.includes(o)));
const known = strict ? {} : (KNOWN[process.platform] || {});

// Clean environment: drop CORTEX_* vars inherited from a parent Claude/Cortex session (they change hook identity) and,
// on Windows, put System32 first so Git Bash's GNU tar does not shadow tar.exe.
const env = Object.assign({}, process.env);
for (const k of Object.keys(env)) if (/^CORTEX_/i.test(k)) delete env[k];
if (process.platform === 'win32') {
  const sys32 = path.join(process.env.SystemRoot || 'C:\Windows', 'System32');
  const pk = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'Path';
  env[pk] = sys32 + path.delimiter + (env[pk] || '');
}
const rows = [];
for (const f of files) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [f], { cwd: root, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  const ms = Date.now() - t0;
  const timedOut = !!(r.error && r.error.code === 'ETIMEDOUT');
  const ok = r.status === 0 && !r.error;
  const name = path.basename(f, '.js');
  const status = ok ? 'PASS' : known[name] ? 'KNOWN' : timedOut ? 'TIMEOUT' : 'FAIL';
  rows.push({ f, name, status, ms, reason: !ok && known[name] ? known[name] : '', tail: ok ? '' : `${r.stdout || ''}\n${r.stderr || ''}`.trim().split('\n').slice(-12).join('\n') });
  process.stdout.write(`${status.padEnd(7)} ${f} (${ms} ms)\n`);
}
const w = Math.max(...rows.map((r) => r.f.length));
console.log('\n' + 'TEST'.padEnd(w) + '  STATUS   TIME');
for (const r of rows) console.log(r.f.padEnd(w) + '  ' + r.status.padEnd(7) + '  ' + (r.ms / 1000).toFixed(1) + 's' + (r.reason ? '  - ' + r.reason : ''));
const bad = rows.filter((r) => r.status === 'FAIL' || r.status === 'TIMEOUT');
const kn = rows.filter((r) => r.status === 'KNOWN');
for (const r of bad) console.log(`\n--- ${r.f} (${r.status}) last output ---\n${r.tail}`);
console.log(`\n${rows.filter((r) => r.status === 'PASS').length} passed, ${kn.length} known-env failures, ${bad.length} failed of ${rows.length}`);
process.exit(bad.length ? 1 : 0);
