'use strict';
// CI helper: runs every test file from package.json's "test" script one by one (instead of stopping at the first
// failure) and reports each failure as a GitHub annotation with the last lines of its output, so failures can be read
// from the public run summary without downloading logs.
const { spawnSync } = require('child_process');
const files = require('../package.json').scripts.test.match(/test\/[\w.-]+\.js/g);
let failed = 0;
for (const f of files) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [f], { encoding: 'utf8', timeout: 15 * 60000, maxBuffer: 64 * 1024 * 1024 });
  const ok = r.status === 0;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${f} (${Date.now() - t0} ms)`);
  if (!ok) {
    failed++;
    const tail = `${r.stdout || ''}\n${r.stderr || ''}${r.error ? '\n' + r.error.message : ''}`.trim().split('\n').slice(-25).join('%0A').replace(/::/g, ': :');
    console.log(`::error title=${f} failed (node ${process.version})::${tail}`);
  }
}
console.log(`${files.length - failed}/${files.length} test files passed`);
process.exit(failed ? 1 : 0);
