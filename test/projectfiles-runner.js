'use strict';
// Project files between a paired computer (runner) and a real main Cortex server: create/edit/delete on either side
// converge, an edit-vs-edit conflict keeps both versions on both sides, round two is a no-op, only computer keys get in,
// and client paths are never trusted.
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawn } = require('child_process');
const pf = require('../src/projectfiles');
const { Store } = require('../src/store');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const E = (s) => Buffer.from(s);

(async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pfr-'));
  const main = path.join(T, 'main'); const R = path.join(T, 'runner-sync');
  new Store(main).create('project', { title: 'Shop' }); // slug: shop
  const port = 42000 + Math.floor(Math.random() * 1000); const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'cortex.js'), 'serve', '--vault', main, '--port', String(port)], { stdio: 'ignore' });
  process.env.CORTEX_RUNNER_HOME = path.join(T, 'runner-home');
  const rc = require('../src/runner-client');
  try {
    for (let i = 0; i < 80; i++) { try { if ((await fetch(base + '/api/state')).ok) break; } catch { /* starting */ } await sleep(250); }
    const code = async (kind) => (await (await fetch(base + '/api/devices/code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind }) })).json()).code;
    const conf = await rc.pair({ hub: base, code: await code('computer'), name: 'Laptop', folders: [T] });
    const sync = async () => (await rc.syncOnce(conf, R, () => {})).projectFiles;
    const same = (p) => pf.get(main, 'shop', p).content.toString() === pf.get(R, 'shop', p).content.toString();
    const has = (v, p) => pf.list(v, 'shop').some((f) => f.path === p);

    // ---------- creates on either side ----------
    pf.put(main, 'shop', 'from-main.md', E('main wrote this')); pf.put(R, 'shop', 'docs/from-runner.md', E('runner wrote this'));
    let r = await sync();
    assert.deepEqual([r.up, r.down, r.errors], [1, 1, 0]);
    assert.ok(same('from-main.md') && same('docs/from-runner.md'));
    assert.ok(!fs.readFileSync(path.join(R, 'projectfiles', 'shop', 'meta.json')).equals(fs.readFileSync(path.join(main, 'projectfiles', 'shop', 'meta.json'))), 'each device keeps its own encrypted index');
    ok('files created on either side appear on both (each device re-encrypts with its own key)');

    // ---------- edits and deletes travel ----------
    pf.put(R, 'shop', 'from-main.md', E('edited on runner'), { baseRevision: 1 }); pf.remove(main, 'shop', 'docs/from-runner.md', { baseRevision: 1 });
    await sync();
    assert.equal(pf.get(main, 'shop', 'from-main.md').content.toString(), 'edited on runner');
    assert.ok(!has(main, 'docs/from-runner.md') && !has(R, 'docs/from-runner.md'), 'a delete on the main reaches the runner');
    pf.put(main, 'shop', 'del.md', E('x')); await sync(); assert.ok(has(R, 'del.md'));
    pf.remove(R, 'shop', 'del.md', { baseRevision: 1 }); await sync();
    assert.ok(!has(main, 'del.md'), 'a delete on the runner reaches the main');
    ok('edits and deletes on one side reach the other');

    // ---------- edit vs edit ----------
    pf.put(main, 'shop', 'c.md', E('base')); await sync();
    pf.put(main, 'shop', 'c.md', E('main version'), { baseRevision: 1 }); pf.put(R, 'shop', 'c.md', E('runner version'), { baseRevision: 1 });
    r = await sync(); assert.equal(r.conflicts, 1);
    const names = (v) => pf.list(v, 'shop').map((f) => f.path).filter((p) => p.startsWith('c.')).sort();
    assert.deepEqual(names(main), names(R)); assert.equal(names(R).length, 2);
    assert.ok(same('c.md'));
    const texts = (v) => names(v).map((p) => pf.get(v, 'shop', p).content.toString()).sort();
    assert.deepEqual(texts(main), ['main version', 'runner version']); assert.deepEqual(texts(R), ['main version', 'runner version']);
    ok('edit vs edit keeps both versions on both sides, one of them as the file');

    // ---------- converged ----------
    r = await sync(); assert.deepEqual([r.up, r.down, r.conflicts, r.errors], [0, 0, 0, 0]);
    ok('the next round is a no-op');

    // ---------- access ----------
    const url = base + '/api/runner/projectfiles/projects';
    assert.equal((await fetch(url)).status, 401, 'no token');
    const phone = await (await fetch(base + '/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: await code('phone'), name: 'Pixel' }) })).json();
    const pt = phone.token || phone.key || phone.deviceKey;
    if (pt) { const x = await fetch(url, { headers: { Authorization: 'Bearer ' + pt } }); assert.ok(x.status === 401 || x.status === 403, 'phone key refused: ' + x.status); }
    assert.equal((await fetch(url, { headers: { Authorization: 'Bearer ' + 'f'.repeat(40) } })).status, 401, 'unknown token');
    assert.equal((await fetch(url, { headers: { Authorization: 'Bearer ' + conf.token } })).status, 200);
    ok('unpaired, unknown and phone keys are refused; the computer key works');

    // ---------- never trust client paths ----------
    const { remoteSide } = require('../src/projectfiles-sync');
    const rs = remoteSide(base, { Authorization: 'Bearer ' + conf.token });
    for (const bad of ['../evil.txt', '..\\evil.txt', '/abs.txt', 'a/../../evil.txt', '.cortex/x', 'C:\\x.txt', '.env']) {
      await assert.rejects(rs.put('shop', bad, E('x'), { author: 't' }), (e) => e.status === 400, 'refused: ' + bad);
    }
    await assert.rejects(rs.put('../shop', 'a.txt', E('x')), (e) => e.status === 400 || e.status === 404);
    await assert.rejects(rs.put('nope', 'a.txt', E('x')), (e) => e.status === 404, 'unknown project');
    await assert.rejects(rs.get('shop', '../../.cortex/projectfiles.key'), (e) => e.status === 400);
    await assert.rejects(rs.entries('shop', ['../x']), (e) => e.status === 400);
    assert.ok(!fs.existsSync(path.join(T, 'evil.txt')) && !fs.existsSync(path.join(main, 'evil.txt')));
    const ap = await rs.apply('shop', [{ path: '../evil.txt', hash: 'x', content: E('x') }], { author: 't' });
    assert.equal(ap.rejected.length, 1, 'apply refuses a bad path per item');
    ok('path traversal, drive letters, secrets and unknown projects are refused by the server');

    // ---------- a long busy spell ----------
    await sync(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7500); // longer than the main keeps an idle connection open
    pf.put(R, 'shop', 'after-busy.md', E('x')); r = await sync(); assert.deepEqual([r.up, r.errors], [1, 0]); assert.ok(has(main, 'after-busy.md'));
    await rs.manifest('shop'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7500); await rs.manifest('shop');
    ok('after seconds of work the next request does not fail on a connection the main Cortex has closed');

    console.log(`\nprojectfiles-runner: ${passed} checks passed`);
  } finally { try { srv.kill(); } catch { /* gone */ } await sleep(300); fs.rmSync(T, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
