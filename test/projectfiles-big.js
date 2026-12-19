'use strict';
// Big project files between a paired computer and the main Cortex: the request cap stays, files above it travel in
// checked parts, several medium files never share one oversized request, and one refused file does not hold up the rest.
const assert = require('assert');
const crypto = require('crypto'); const http = require('http');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawn } = require('child_process');
const pf = require('../src/projectfiles');
const sync = require('../src/projectfiles-sync');
const { Store } = require('../src/store');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = 1024 * 1024; const rnd = (n) => crypto.randomBytes(n); const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

(async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pfbig-'));
  const main = path.join(T, 'main'); const R = path.join(T, 'runner-sync');
  new Store(main).create('project', { title: 'Shop' });
  const port = 48000 + Math.floor(Math.random() * 1000); const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'cortex.js'), 'serve', '--vault', main, '--port', String(port)], { stdio: 'ignore' });
  process.env.CORTEX_RUNNER_HOME = path.join(T, 'runner-home');
  const rc = require('../src/runner-client'); const realFetch = global.fetch;
  try {
    for (let i = 0; i < 80; i++) { try { if ((await fetch(base + '/api/state')).ok) break; } catch { /* starting */ } await sleep(250); }
    const pair = async (name) => rc.pair({ hub: base, code: (await (await fetch(base + '/api/devices/code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"kind":"computer"}' })).json()).code, name, folders: [T] });
    const conf = await pair('Laptop'); const other = await pair('Other');
    const doSync = async () => (await rc.syncOnce(conf, R, () => {})).projectFiles;
    const same = (p) => pf.get(main, 'shop', p).content.equals(pf.get(R, 'shop', p).content);
    let biggest = 0; let parts = 0;
    global.fetch = (u, o) => { if (o && typeof o.body === 'string' && String(u).includes('/projectfiles/')) { biggest = Math.max(biggest, o.body.length); if (String(u).endsWith('/part') && JSON.parse(o.body).content) parts++; } return realFetch(u, o); };

    for (let i = 0; i < 5; i++) pf.put(R, 'shop', `m${i}.bin`, rnd(3 * MB));
    pf.put(R, 'shop', 'big13.bin', rnd(13 * MB)); pf.put(R, 'shop', 'max25.bin', rnd(25 * MB)); pf.put(R, 'shop', 'small.md', Buffer.from('hello'));
    pf.put(main, 'shop', 'down13.bin', rnd(13 * MB));
    let r = await doSync(); assert.deepEqual([r.up, r.down, r.errors], [8, 1, 0]);
    for (const f of pf.list(R, 'shop')) assert.ok(same(f.path), f.path + ' is byte-exact');
    assert.ok(biggest < 12 * MB, 'largest request ' + biggest); assert.ok(parts >= 20, 'sent in parts: ' + parts);
    parts = 0; r = await doSync(); assert.deepEqual([r.up, r.down, r.errors, parts], [0, 0, 0, 0]);
    ok('five 3 MB files, 13 MB and 25 MB files arrive byte-exact both ways; no request nears the cap; next round sends nothing');

    const bR = rnd(13 * MB); const bM = rnd(13 * MB);
    pf.put(main, 'shop', 'big13.bin', bM, { baseRevision: 1 }); pf.put(R, 'shop', 'big13.bin', bR, { baseRevision: 1 });
    r = await doSync(); assert.equal(r.conflicts, 1); assert.equal(r.errors, 0);
    const vers = (v) => pf.list(v, 'shop').filter((f) => f.path.startsWith('big13')).map((f) => f.hash).sort();
    assert.deepEqual(vers(main), [sha(bR), sha(bM)].sort()); assert.deepEqual(vers(R), vers(main));
    ok('two different edits of a 13 MB file: both versions kept on both computers');

    const raw = async (c, route, body) => { const x = await realFetch(base + '/api/runner/projectfiles/' + route, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.token }, body: JSON.stringify({ project: 'shop', ...body }) }); return { s: x.status, b: await x.json() }; };
    const buf = rnd(9 * MB); const hash = sha(buf); const head = { hash, size: buf.length };
    const part = (i, x = {}) => { const p = buf.subarray(i * sync.LIM.part, (i + 1) * sync.LIM.part); return { ...head, index: i, partHash: sha(p), content: p.toString('base64'), ...x }; };
    assert.deepEqual((await raw(conf, 'part', part(3))).b.missing, [0, 1, 2, 4], 'any order'); assert.deepEqual((await raw(conf, 'part', part(3))).b.missing, [0, 1, 2, 4], 'twice is harmless');
    assert.equal((await raw(conf, 'part', part(0, { partHash: sha(Buffer.from('x')) }))).b.code, 'CORRUPT');
    assert.equal((await raw(conf, 'part', part(0, { index: 99 }))).s, 400); assert.equal((await raw(conf, 'part', { ...part(0), size: 9 * MB + 1 })).s, 400);
    assert.equal((await raw(conf, 'part', { ...part(0), hash: sha(Buffer.from('y')), size: 26 * MB })).b.code, 'TOO_LARGE');
    r = await raw(conf, 'apply', { entries: [{ path: 'part.bin', hash, staged: true }, { path: 'ok.md', hash: sha(Buffer.from('ok')), content: Buffer.from('ok').toString('base64') }] });
    assert.equal(r.b.rejected[0].code, 'INCOMPLETE'); assert.equal(r.b.applied[0].path, 'ok.md'); assert.ok(!pf.list(main, 'shop').some((f) => f.path === 'part.bin'), 'nothing half-written');
    ok('parts: any order, repeats harmless, damaged, misnumbered and oversized ones refused; an unfinished file is never visible');

    parts = 0; await sync.remoteSide(base, { Authorization: 'Bearer ' + conf.token }).put('shop', 'part.bin', buf, { baseRevision: 0 });
    assert.equal(parts, 4, 'only the missing parts were sent'); assert.ok(pf.get(main, 'shop', 'part.bin').content.equals(buf));
    for (let i = 0; i < 5; i++) await raw(conf, 'part', part(i));
    assert.equal((await raw(other, 'put', { path: 'stolen.bin', staged: hash, opts: { baseRevision: 0 } })).b.code, 'INCOMPLETE');
    assert.equal((await realFetch(base + '/api/runner/projectfiles/part', { method: 'POST', body: '{}' })).status, 401);
    ok('an interrupted upload continues where it stopped; another computer cannot use it; no key, no access');
    global.fetch = realFetch;

    // an older main Cortex (no parts): small files still sync, the big one is refused with a clear reason
    const got = []; const old = http.createServer((q, s) => { const c = []; q.on('data', (x) => c.push(x)); q.on('end', () => { const b = JSON.parse(Buffer.concat(c)); const hit = q.url.endsWith('/apply'); if (hit) got.push(...b.entries.map((e) => e.path)); s.writeHead(hit ? 200 : 404, { 'Content-Type': 'application/json' }); s.end(JSON.stringify(hit ? { applied: b.entries.map((e) => ({ path: e.path })), unchanged: [], conflicts: [], rejected: [] } : { error: 'Unknown route' })); }); });
    await new Promise((d) => old.listen(0, '127.0.0.1', d));
    const item = (p, c) => ({ path: p, content: c, hash: sha(c) });
    r = await sync.remoteSide(`http://127.0.0.1:${old.address().port}`).apply('shop', [item('a.md', Buffer.from('a')), item('big.bin', rnd(12 * MB)), item('b.md', Buffer.from('b'))]);
    old.close(); assert.deepEqual(got, ['a.md', 'b.md']); assert.equal(r.applied.length, 2); assert.equal(r.rejected[0].code, 'OLD_MAIN'); assert.match(r.rejected[0].error, /Update it/);
    ok('an older main Cortex still gets the small files, and the big one says to update it');

    console.log(`\n${passed} checks passed`);
  } finally { global.fetch = realFetch; srv.kill(); await sleep(200); try { fs.rmSync(T, { recursive: true, force: true }); } catch { /* temp */ } }
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
