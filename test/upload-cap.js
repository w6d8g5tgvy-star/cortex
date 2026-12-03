'use strict';
// Large-file caps are configurable (W5): uploads (CORTEX_MAX_UPLOAD_MB, default 50) and project files (CORTEX_MAX_FILE_MB, default 25).
const assert = require('assert'); const { spawnSync } = require('child_process'); const path = require('path');
const probe = (env, code) => spawnSync(process.execPath, ['-e', code], { cwd: path.join(__dirname, '..'), env: { ...process.env, ...env }, encoding: 'utf8' });
let r = probe({ CORTEX_MAX_UPLOAD_MB: '', CORTEX_MAX_FILE_MB: '' }, "const u=require('./src/uploads'),p=require('./src/projectfiles');console.log(u.MAX/1048576,p.DEFAULTS.maxFileBytes/1048576)");
assert.strictEqual(r.stdout.trim(), '50 25', 'defaults: 50 MB uploads (was 10), 25 MB project files');
r = probe({ CORTEX_MAX_UPLOAD_MB: '200', CORTEX_MAX_FILE_MB: '100' }, "const u=require('./src/uploads'),p=require('./src/projectfiles');console.log(u.MAX/1048576,p.DEFAULTS.maxFileBytes/1048576)");
assert.strictEqual(r.stdout.trim(), '200 100', 'env raises both caps');
// a 30 MB upload (above the old 10 MB cap) is accepted with the defaults
const fs = require('fs'), os = require('os');
const { Store } = require('../src/store'); const up = require('../src/uploads');
const v = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-')); const st = new Store(path.join(v, 'vault'));
const big = Buffer.alloc(30 * 1024 * 1024, 'a'); 
const res = up.save(st, { name: 'big.log', data: big });
assert.strictEqual(res.size, big.length); assert.ok(fs.readFileSync(path.join(st.vault, res.path)).equals(big));
fs.rmSync(v, { recursive: true, force: true });
console.log('  ✓ upload/file caps are configurable and a 30 MB upload now works\n\n1 upload-cap check passed');
