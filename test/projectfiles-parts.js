'use strict';
// The rules around big-file uploads, with tiny sizes so it runs fast: batch limits, failures in any batch, lost
// replies, retries, conflicts at the last step, memory limit and expiry. test/projectfiles-big.js uses real sizes.
const assert = require('assert');
const crypto = require('crypto'); const http = require('http');
const fs = require('fs'); const os = require('os'); const path = require('path');
const pf = require('../src/projectfiles'); const sync = require('../src/projectfiles-sync');
const { Store } = require('../src/store');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (n) => crypto.randomBytes(n); const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
Object.assign(sync.LIM, { part: 1000, batch: 4000, single: 5500, stageBytes: 30000 });
const CAP = 8000; // request cap of the test server, the same proportion as the real 8 MB batch and 16 MB cap

(async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pfparts-')); let n = 0; let hub; let hook = null; let log = [];
  const srv = http.createServer((q, s) => {
    const c = []; let size = 0; q.on('data', (x) => { size += x.length; if (size > CAP) { log.push('OVER CAP'); q.destroy(); } else c.push(x); });
    q.on('end', async () => {
      const b = JSON.parse(Buffer.concat(c).toString() || '{}'); const route = q.url.split('/').pop(); log.push({ route, size, b });
      const act = hook && hook(route, b); if (act === 'drop') return q.socket.destroy(); if (act && act.status) { s.writeHead(act.status); return s.end(JSON.stringify({ error: 'test failure' })); }
      const send = (r, code, data) => { if (act === 'lose-reply') return q.socket.destroy(); s.writeHead(code, { 'Content-Type': 'application/json' }); s.end(JSON.stringify(data)); };
      await sync.handleRunner(q, s, { p: q.url, m: q.method, store: hub.store, vault: hub.dir, send, body: b, device: q.headers['x-dev'] || 'd1' });
    });
  });
  await new Promise((d) => srv.listen(0, '127.0.0.1', d));
  const side = (dev = 'd1') => sync.remoteSide(`http://127.0.0.1:${srv.address().port}`, { 'x-dev': dev });
  const fresh = () => { n++; const dir = path.join(T, 'hub' + n); const store = new Store(dir); store.create('project', { title: 'Shop' }); hub = { dir, store }; hook = null; log = []; sync.staged.clear(); return path.join(T, 'pc' + n); };
  const round = (R) => pf.syncSides(pf.localSide(R), side(), 'shop', { author: 'pc' });
  const names = () => pf.list(hub.dir, 'shop').map((f) => f.path).sort();
  const put = (v, p, size, o) => { const b = typeof size === 'number' ? rnd(size) : size; pf.put(v, 'shop', p, b, o); return b; };
  const applies = () => log.filter((x) => x.route === 'apply').map((x) => x.b.entries.length);
  try {
    sync.LIM.ttlMs = 400; fresh(); const post = (dev, body) => fetch(`http://127.0.0.1:${srv.address().port}/api/runner/projectfiles/part`, { method: 'POST', headers: { 'x-dev': dev }, body: JSON.stringify({ project: 'shop', ...body }) }).then(async (x) => ({ s: x.status, b: await x.json() }));
    const first = (buf) => ({ hash: sha(buf), size: buf.length, index: 0, partHash: sha(buf.subarray(0, 1000)), content: buf.subarray(0, 1000).toString('base64') });
    const bufs = [rnd(15000), rnd(15000), rnd(5000)];
    assert.equal((await post('d1', first(bufs[0]))).s, 200); assert.equal((await post('d2', first(bufs[1]))).s, 200);
    const full = await post('d3', first(bufs[2])); assert.equal(full.s, 503); assert.equal(full.b.code, 'BUSY');
    for (let i = 0; i < 20; i++) await post('d4', { hash: sha(rnd(4)), size: 10 }); assert.equal(sync.staged.size, 2, 'asking reserves nothing');
    await sleep(450);
    assert.equal((await post('d3', first(bufs[2]))).s, 200, 'room again after expiry');
    await sleep(800); assert.equal(sync.staged.size, 0, 'dropped by the timer, without another request'); sync.LIM.ttlMs = 600000;
    ok('unfinished uploads have one shared memory limit and are dropped when nobody continues them');

    let R = fresh();
    put(R, 'a', 2000); put(R, 'b', 2000); put(R, 'c', 1); // exactly the batch limit, then one byte more
    let r = await round(R); assert.deepEqual(applies(), [2, 1]); assert.equal(r.sent.length, 3);
    for (const s of [3999, 4000, 4001]) { R = fresh(); const b = put(R, 'x', s); await round(R); assert.ok(pf.get(hub.dir, 'shop', 'x').content.equals(b)); assert.equal(log.some((x) => x.route === 'part'), s > 4000, s + ' bytes'); }
    R = fresh(); for (const [i, s] of [3000, 10, 12000, 3000, 4000, 1, 3999, 2].entries()) put(R, 'f' + i, s);
    r = await round(R); assert.equal(names().length, 8); assert.equal(r.rejected.length, 0); assert.ok(!log.includes('OVER CAP') && log.every((x) => x.size <= CAP));
    ok('batches stay under the request cap at limit-1, limit, limit+1 and with mixed sizes');

    for (const bad of [0, 1, 2]) {
      R = fresh(); for (let i = 0; i < 3; i++) put(R, 'f' + i, 3000);
      let k = 0; hook = (route) => (route === 'apply' && k++ === bad ? { status: 500 } : null);
      r = await round(R); assert.equal(names().length, 2, 'the other two arrive'); assert.equal(r.rejected.length, 1); assert.equal(r.rejected[0].path, 'f' + bad);
      hook = null; r = await round(R); assert.deepEqual(r.sent, ['f' + bad]); assert.equal(names().length, 3);
    }
    ok('a refused first, middle or last batch is reported, does not stop the others, and goes through on the next sync');

    R = fresh(); put(R, 'a-big', 26000); put(R, 'small', 5); const oldMax = pf.DEFAULTS.maxFileBytes; pf.DEFAULTS.maxFileBytes = 20000;
    try { r = await round(R); } finally { pf.DEFAULTS.maxFileBytes = oldMax; }
    assert.deepEqual(names(), ['small']); assert.equal(r.rejected[0].path, 'a-big'); assert.equal(r.rejected[0].code, 'TOO_LARGE'); assert.equal(log.filter((x) => x.route === 'part' && x.b.content).length, 0);
    ok('a file over the main Cortex limit is named and refused before any of it is sent; the small file after it arrives');

    const noParts = (route) => (route === 'part' ? { status: 404 } : null);
    R = fresh(); hook = noParts; const mid = put(R, 'mid', 5500); put(R, 'over', 5501); put(R, 'z', 3);
    r = await round(R); assert.deepEqual(names(), ['mid', 'z']); assert.ok(pf.get(hub.dir, 'shop', 'mid').content.equals(mid)); assert.equal(r.rejected[0].code, 'OLD_MAIN'); assert.ok(!log.includes('OVER CAP'));
    hook = null; r = await round(R); assert.deepEqual(r.sent, ['over'], 'goes through once the main Cortex is updated');
    for (const p of ['a-big', 'b-small']) for (const v of [R, hub.dir]) put(v, p, p === 'a-big' ? 9000 : 20);
    hook = noParts; r = await round(R); assert.deepEqual(r.rejected.map((x) => x.path), ['a-big']); assert.deepEqual(r.conflicts.map((x) => x.path), ['b-small']);
    hook = null; r = await round(R); assert.equal(r.rejected.length, 0); r = await round(R); assert.equal(r.sent.length + r.received.length + r.conflicts.length, 0);
    for (const v of [R, hub.dir]) assert.equal(new Set(pf.list(v, 'shop').filter((f) => /^[ab]-/.test(f.path)).map((f) => f.hash)).size, 4, 'both versions of both files');
    ok('an older main Cortex takes what it always took; a conflict it cannot take is reported and does not stop the next one');

    for (const lost of ['small', 'big']) {
      R = fresh(); const b = put(R, 'f', lost === 'big' ? 9000 : 50); let once = true; hook = (route) => (route === 'apply' && once ? (once = false, 'lose-reply') : null);
      await assert.rejects(round(R)); assert.deepEqual(names(), ['f'], 'saved, only the reply was lost');
      r = await round(R); assert.equal(r.sent.length + r.conflicts.length, 0); assert.equal(pf.history(hub.dir, 'shop', 'f').length, 1, 'no second version'); assert.ok(pf.get(hub.dir, 'shop', 'f').content.equals(b));
    }
    ok('a reply lost after saving: the next sync sees it is there, with no duplicate version or conflict');

    R = fresh(); let big = put(R, 'f', 9500); let k = 0; hook = (route, b) => (route === 'part' && b.content && k++ === 4 ? 'drop' : null);
    await assert.rejects(round(R)); assert.deepEqual(names(), []); hook = null; log = [];
    await round(R); assert.equal(log.filter((x) => x.route === 'part' && x.b.content).length, 6, 'only the missing parts'); assert.ok(pf.get(hub.dir, 'shop', 'f').content.equals(big));
    big = put(R, 'f', 9500, { baseRevision: 1 }); k = 0; hook = (route, b) => (route === 'part' && b.content && k++ === 4 ? 'drop' : null);
    await assert.rejects(round(R)); hook = null; sync.staged.clear(); // the main Cortex restarted
    await round(R); assert.ok(pf.get(hub.dir, 'shop', 'f').content.equals(big)); assert.equal(pf.history(hub.dir, 'shop', 'f').length, 2); assert.equal(sync.staged.size, 0);
    ok('a connection cut mid-upload continues with the missing parts; after a restart it starts over; never half a file');

    R = fresh(); put(R, 'f', 9000); await round(R); const mine = put(R, 'f', 9100, { baseRevision: 1 }); let theirs; let once2 = true;
    hook = (route) => { if (route === 'apply' && once2) { once2 = false; theirs = put(hub.dir, 'f', 9200, { baseRevision: 1 }); } return null; }; // saved on the main while the upload was under way
    await round(R); hook = null; await round(R); await round(R);
    for (const v of [hub.dir, R]) { const hs = [...new Set(pf.list(v, 'shop').map((f) => f.hash))].sort(); // a spare copy of the winning version is possible
      assert.deepEqual(hs, [sha(mine), sha(theirs)].sort(), 'both versions are kept'); }
    const s1 = side(); const nb = rnd(9300); const cur = pf.get(hub.dir, 'shop', 'f').revision;
    await assert.rejects(s1.put('shop', 'f', nb, { baseRevision: cur - 1 }), (e) => e.code === 'CONFLICT'); assert.equal(pf.get(hub.dir, 'shop', 'f').revision, cur);
    ok('someone else saves during the upload: the last step notices, nothing is overwritten, both versions are kept on both sides');

    R = fresh(); big = put(R, 'f', 9500); let once = true; hook = (route) => (route === 'apply' && once ? (once = false, 'drop') : null);
    await assert.rejects(round(R)); assert.deepEqual(names(), [], 'cut before the last step: nothing saved'); hook = null; log = [];
    await round(R); assert.equal(log.filter((x) => x.route === 'part' && x.b.content).length, 0, 'every part was still there'); assert.ok(pf.get(hub.dir, 'shop', 'f').content.equals(big)); assert.equal(pf.history(hub.dir, 'shop', 'f').length, 1);
    for (const act of ['drop', 'lose-reply']) for (const size of [60, 9000]) for (const nth of [0, 1]) for (let t = 0; t < 2; t++) {
      R = fresh(); const m1 = put(R, 'f', size); const m2 = put(hub.dir, 'f', size); let i = 0; hook = (route) => (route === 'put' && i++ === nth ? act : null);
      try { await round(R); } catch (e) { assert.equal(e.status, undefined); } hook = null;
      const all = () => [...new Set([R, hub.dir].flatMap((v) => pf.list(v, 'shop').map((f) => f.hash)))].sort();
      assert.deepEqual(all(), [sha(m1), sha(m2)].sort(), 'both versions visible right after the failure');
      await round(R); await round(R); r = await round(R); assert.equal(r.sent.length + r.received.length + r.conflicts.length, 0, 'settled');
      for (const v of [R, hub.dir]) { assert.deepEqual([...new Set(pf.list(v, 'shop').map((f) => f.hash))].sort(), [sha(m1), sha(m2)].sort()); assert.ok(pf.list(v, 'shop').length <= 3); }
    }
    ok('reset or lost reply, before or after each save, small and big, new file and conflict: nothing lost, saved twice or overwritten');

    // a server that resets every connection idle for 40 ms as soon as something is sent on it: the worst case, every time
    let resets = 0; let saves = []; const harsh = http.createServer((q, s) => { const c = []; q.on('data', (x) => c.push(x)); q.on('end', () => { q.socket.lastUse = Date.now(); if (q.url.endsWith('/put')) saves.push(JSON.parse(Buffer.concat(c)).path); s.end('{"projects":[]}'); }); });
    harsh.keepAliveTimeout = 60000; harsh.on('connection', (k) => { k.prependListener('data', () => { if (k.lastUse && Date.now() - k.lastUse > 40) { resets++; k.resetAndDestroy(); } }); });
    await new Promise((d) => harsh.listen(0, '127.0.0.1', d)); const hs = sync.remoteSide(`http://127.0.0.1:${harsh.address().port}`); const link = require('../src/hublink'); const was = link.LIMITS.idleMs;
    link.LIMITS.idleMs = 1e9; let failed = 0; for (let i = 0; i < 6; i++) { try { await hs.put('shop', 'x', rnd(5)); } catch { failed++; } await sleep(60); }
    assert.ok(failed >= 2, 'without the idle rule it does fail: ' + failed);
    link.LIMITS.idleMs = 20; saves = []; for (let i = 0; i < 10; i++) { await sleep(60); await hs.put('shop', 'n' + i, rnd(5)); }
    await sleep(60); resets = 0; saves = saves.slice(0, 10); await Promise.all([1, 2, 3, 4].map((i) => hs.put('shop', 'p' + i, rnd(5)))); await sleep(60); await Promise.all([5, 6, 7, 8].map((i) => hs.put('shop', 'p' + i, rnd(5))));
    link.LIMITS.idleMs = was; harsh.closeAllConnections(); harsh.close();
    assert.equal(resets, 0, 'no idle connection was used again'); assert.deepEqual(saves.slice(0, 10), Array.from({ length: 10 }, (_, i) => 'n' + i)); assert.deepEqual(saves.slice(10).sort(), [1, 2, 3, 4, 5, 6, 7, 8].map((i) => 'p' + i), 'every save arrived exactly once');
    ok('a server that resets every idle connection: none is used again, one at a time or four at once, and each save arrives exactly once');
    console.log(`\n${passed} checks passed`);
  } finally { srv.closeAllConnections(); srv.close(); try { fs.rmSync(T, { recursive: true, force: true }); } catch { /* temp */ } }
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
