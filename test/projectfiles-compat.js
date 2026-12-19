'use strict';
// An updated computer syncing with an OLDER main Cortex: one request per batch, a 16 MiB cap, no upload in parts.
//   raw file size          before the parts change      now, older main         now, updated main
//   up to 8 MiB            accepted                     accepted                accepted
//   8 MiB to 12 MiB-64 KiB accepted (so 9 MB worked)    accepted, sent whole    accepted, in parts
//   up to the 12 MiB edge  accepted until about 200 B   refused by name         accepted, in parts
//   12 MiB and more        connection cut: the whole    refused by name, the    accepted, in parts, up to 25 MiB
//                          project stopped syncing      other files go on
// The "older main" here is the real request handler behind the old cap, without the part route.
// An OLDER computer with an updated main Cortex is NOT fully compatible: it puts up to five files in one request, so files
// that together pass about 12 MiB stop that project's sync, small files in the same or a later request included, until
// that computer is updated. The main cannot split the request and its cap stays; it answers with the reason (last test).
const assert = require('assert');
const crypto = require('crypto'); const http = require('http');
const fs = require('fs'); const os = require('os'); const path = require('path');
const pf = require('../src/projectfiles'); const sync = require('../src/projectfiles-sync');
const { Store } = require('../src/store');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
const MiB = 1024 * 1024; const CAP = 16 * MiB; const rnd = (n) => crypto.randomBytes(n);

(async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pfold-')); let hub; let hook = null; let log = []; let n = 0;
  const srv = http.createServer((q, s) => {
    const c = []; let size = 0; q.on('data', (x) => { size += x.length; if (size > CAP) { log.push({ route: 'OVER CAP' }); q.destroy(); } else c.push(x); });
    q.on('end', async () => {
      const route = q.url.split('/').pop(); log.push({ route, size }); const act = hook && hook(route);
      const send = (r, code, data) => { if (act === 'lose-reply') return q.socket.destroy(); s.writeHead(code, { 'Content-Type': 'application/json' }); s.end(JSON.stringify(data)); };
      if (act === 'drop') return q.socket.destroy();
      if (route === 'part') return send(s, 404, { error: 'Unknown route' });
      await sync.handleRunner(q, s, { p: q.url, m: q.method, store: hub.store, vault: hub.dir, send, body: JSON.parse(Buffer.concat(c).toString() || '{}') });
    });
  });
  await new Promise((d) => srv.listen(0, '127.0.0.1', d));
  const side = sync.remoteSide(`http://127.0.0.1:${srv.address().port}`);
  const fresh = () => { n++; const dir = path.join(T, 'hub' + n); const store = new Store(dir); store.create('project', { title: 'Shop' }); hub = { dir, store }; hook = null; log = []; return path.join(T, 'pc' + n); };
  const round = (R) => pf.syncSides(pf.localSide(R), side, 'shop', { author: 'pc' });
  const put = (v, p, size, o) => { const b = rnd(size); pf.put(v, 'shop', p, b, o); return b; };
  const at = (v, p) => pf.get(v, 'shop', p).content; const names = (v) => pf.list(v, 'shop').map((f) => f.path).sort();
  try {
    let R = fresh(); const L = sync.LIM; assert.equal(L.batch, 8 * MiB);
    const want = { a: put(R, 'a', L.batch + 1), b: put(R, 'b', 9 * MiB), c: put(R, 'c', L.single), z: put(R, 'z', 5) };
    let r = await round(R); assert.deepEqual(names(hub.dir), ['a', 'b', 'c', 'z']); assert.equal(r.rejected.length, 0);
    for (const k of Object.keys(want)) assert.ok(at(hub.dir, k).equals(want[k]), k + ' is byte-exact');
    assert.ok(Math.max(...log.map((x) => x.size)) <= CAP);
    ok('8 MiB + 1 byte, 9 MiB and the largest size allowed arrive whole and byte-exact');

    R = fresh(); put(R, 'a-over', L.single + 1); put(R, 'b-12', 12 * MiB); put(R, 'c-small', 5); put(R, 'd-9', 9 * MiB);
    r = await round(R); assert.deepEqual(names(hub.dir), ['c-small', 'd-9']);
    assert.deepEqual(r.rejected.map((x) => [x.path, x.code]), [['a-over', 'OLD_MAIN'], ['b-12', 'OLD_MAIN']]); assert.match(r.rejected[0].error, /Update it/);
    r = await round(R); assert.equal(r.sent.length, 0); assert.equal(r.rejected.length, 2, 'still reported next time'); assert.ok(!log.some((x) => x.route === 'OVER CAP'));
    ok('one byte over, and 12 MiB, are refused by name every time; the small file and the 9 MiB file after them arrive');

    R = fresh(); let b = put(R, 'f', 9 * MiB); let k = 0; hook = (route) => (route === 'apply' && k++ === 0 ? 'drop' : null);
    await assert.rejects(round(R)); assert.deepEqual(names(hub.dir), [], 'nothing half-written');
    await round(R); assert.ok(at(hub.dir, 'f').equals(b));
    b = put(R, 'f', 9 * MiB, { baseRevision: 1 }); k = 0; hook = (route) => (route === 'apply' && k++ === 0 ? 'lose-reply' : null);
    await assert.rejects(round(R)); r = await round(R); assert.equal(r.sent.length + r.conflicts.length, 0); assert.equal(pf.history(hub.dir, 'shop', 'f').length, 2, 'no extra version'); assert.ok(at(hub.dir, 'f').equals(b));
    ok('a 9 MiB upload that is cut off, or whose reply is lost, is finished by the next sync without an extra version');

    hook = null; const mine = put(R, 'f', 9 * MiB, { baseRevision: 2 }); const theirs = put(hub.dir, 'f', 9 * MiB, { baseRevision: 2 });
    r = await round(R); assert.equal(r.conflicts.length, 1); assert.equal(r.rejected.length, 0);
    for (const v of [R, hub.dir]) { const got = names(v).map((p) => at(v, p)); assert.ok(got.some((x) => x.equals(mine)) && got.some((x) => x.equals(theirs)), 'both versions are kept'); }
    r = await round(R); assert.equal(r.sent.length + r.received.length + r.conflicts.length, 0);
    ok('two edits of a 9 MiB file: both versions are kept on both computers');
    // the same requests a 2.7.1 computer sends, against a real updated main Cortex
    const main = path.join(T, 'newmain'); new Store(main).create('project', { title: 'Shop' }); const port = 49000 + Math.floor(Math.random() * 900); const base = `http://127.0.0.1:${port}`;
    const proc = require('child_process').spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'cortex.js'), 'serve', '--vault', main, '--port', String(port)], { stdio: 'ignore' });
    try {
      for (let i = 0; i < 80; i++) { try { if ((await fetch(base + '/api/state')).ok) break; } catch { /* starting */ } await new Promise((d) => setTimeout(d, 250)); }
      process.env.CORTEX_RUNNER_HOME = path.join(T, 'home'); const code = (await (await fetch(base + '/api/devices/code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"kind":"computer"}' })).json()).code;
      const conf = await require('../src/runner-client').pair({ hub: base, code, name: 'Old', folders: [T] });
      const send = async (items, key = conf.token) => { const x = await fetch(base + '/api/runner/projectfiles/apply', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify({ project: 'shop', opts: {}, entries: items }) }); return { s: x.status, b: await x.json() }; };
      const e = (p, buf) => ({ path: p, hash: crypto.createHash('sha256').update(buf).digest('hex'), seen: [], content: buf.toString('base64') });
      const two = [e('a.bin', rnd(9 * MiB)), e('b.bin', rnd(9 * MiB)), e('c.md', Buffer.from('small'))];
      let x = await send(two); assert.equal(x.s, 413); assert.equal(x.b.code, 'OLD_COMPUTER'); assert.match(x.b.error, /Update Cortex on this computer/); assert.deepEqual(names(main), [], 'nothing from the refused request is kept, the small file included');
      x = await send([two[0], two[2]]); assert.equal(x.s, 200); assert.deepEqual(names(main), ['a.bin', 'c.md'], 'one 9 MiB file and a small one fit');
      assert.equal((await fetch(base + '/api/state')).status, 200);
      ok('an older computer: two 9 MiB files and a small one in one request are refused with the reason and nothing is changed; what fits still arrives');
    } finally { proc.kill(); await new Promise((d) => setTimeout(d, 200)); }
    console.log(`\n${passed} checks passed`);
  } finally { srv.closeAllConnections(); srv.close(); try { fs.rmSync(T, { recursive: true, force: true }); } catch { /* temp */ } }
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
