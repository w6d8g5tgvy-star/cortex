'use strict';
// Saving when the disk misbehaves: partial writes, a full disk, a stalled process, damaged chunks, no room for a sync.
// Real Cortex code on temp folders with failing fs calls injected; no disk is really filled. Goes with
// storage-gate.js (written independently by Codex), which covers project-file writes, crashes and quota.
const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const pf = require('../src/projectfiles'); const { Repo, newKey } = require('../src/smartsave/repo');
const { Store, writeFileAtomic, withFileLock } = require('../src/store');

let passed = 0; const ok = (t) => { passed++; console.log('  ✓ ' + t); };
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-faults-')); let n = 0;
const mk = () => { const d = path.join(T, 'v' + ++n); fs.mkdirSync(d); return d; };
const all = (d) => fs.readdirSync(d, { recursive: true }).map(String);
const left = (d) => all(d).filter((f) => /\.(tmp|lock)$/.test(f));
const objects = (v) => all(v).filter((f) => /[\\/][a-f0-9]{64}$/.test(f)).sort();
/** Run fn with some fs functions replaced: { name: (original, ...args) => result }. */
function withFs(patch, fn) {
  const real = {}; for (const [k, f] of Object.entries(patch)) { real[k] = fs[k]; fs[k] = (...a) => f(real[k], ...a); }
  try { return fn(); } finally { Object.assign(fs, real); }
}
const full = () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };
const short = { writeSync: (real, fd, b, off = 0, len = b.length - off) => real(fd, b, off, Math.max(1, Math.ceil(len / 2))) }; // every write takes only half
const code = (fn) => { try { fn(); return 'OK'; } catch (e) { return e.code || e.message; } };

(async () => {
  try {
    // ---------- notes and tasks ----------
    const V = mk(); const store = new Store(V); const body = 'Zeile äöü 漢字\n'.repeat(500) + 'the end';
    const t = withFs(short, () => store.create('task', { title: 'Short writes', body }));
    assert.equal(new Store(V).get(t.id).body.trim(), body.trim(), 'complete after partial writes');
    withFs(short, () => store.update(t.id, { append: 'one more line' })); assert.match(new Store(V).get(t.id).body, /the end[\s\S]*one more line/);
    const file = path.join(V, t.id + '.md'); const before = fs.readFileSync(file);
    let writes = 0;
    assert.throws(() => withFs({ writeSync: (real, fd, b, ...a) => { writes++; if (b.length < 200) return real(fd, b, ...a); real(fd, b, 0, 50); return full(); } }, () => writeFileAtomic(file, 'x'.repeat(5000))), { code: 'ENOSPC' });
    assert.ok(writes); assert.ok(fs.readFileSync(file).equals(before)); assert.deepEqual(left(V), []);
    assert.throws(() => withFs({ writeSync: () => 0 }, () => writeFileAtomic(file, 'x')), { code: 'EIO' }); assert.ok(fs.readFileSync(file).equals(before));
    assert.throws(() => withFs({ fstatSync: (real, fd) => ({ size: 1, real }) }, () => writeFileAtomic(file, 'xyz')), { code: 'EIO' }); assert.ok(fs.readFileSync(file).equals(before));
    ok('notes and tasks: partial writes are completed; a full disk is an error that leaves the old text and no temp file');

    assert.throws(() => withFs({ writeSync: full }, () => withFileLock(file, () => assert.fail('must not run without the lock'))), { code: 'ENOSPC' });
    const t0 = Date.now(); withFileLock(file, () => {}); assert.ok(Date.now() - t0 < 1000, 'the next save does not wait for a lock nobody holds'); assert.deepEqual(left(V), []);
    ok('a lock that could not be written (full disk) is removed again: later saves do not hang');

    const locked = { renameSync: (real, a, b) => { if (b === file) throw Object.assign(new Error('locked'), { code: 'EPERM' }); return real(a, b); } };
    let first = true;
    assert.throws(() => withFs({ ...locked, writeFileSync: (real, f, d, ...a) => { if (f === file && first) { first = false; real(f, 'half'); return full(); } return real(f, d, ...a); } }, () => writeFileAtomic(file, 'new text')), { code: 'ENOSPC' });
    assert.ok(!first && fs.readFileSync(file).equals(before), 'old text put back');
    withFs(locked, () => writeFileAtomic(file, 'new text')); assert.equal(fs.readFileSync(file, 'utf8'), 'new text'); assert.deepEqual(left(V), []);
    ok('a note held open by another program: written in place, and put back if that fails half-way');

    // ---------- project files ----------
    const P = 'proj'; const A = mk(); const big = crypto.randomBytes(700 * 1024); pf.put(A, P, 'keep.bin', Buffer.from('keep'));
    assert.ok(pf.chunks(big).length >= 4); const had = objects(A); let k = 0;
    const failing = { openSync: (real, f, ...a) => { if (/[\\/]objects[\\/].*\.tmp$/.test(f) && ++k === 3) full(); return real(f, ...a); } };
    assert.equal(withFs(failing, () => code(() => pf.put(A, P, 'big.bin', big))), 'ENOSPC');
    assert.deepEqual(objects(A), had, 'the chunks already stored are given back, so a full disk does not stay full'); assert.deepEqual(left(A), []);
    assert.equal(pf.usage(A, P).used, 4); assert.equal(pf.list(A, P).length, 1);
    pf.put(A, P, 'big.bin', big); assert.equal(pf.usage(A, P).used, 4 + big.length);
    // a failed save must not remove chunks an existing file uses
    k = 0; const more = Buffer.concat([big, crypto.randomBytes(300 * 1024)]);
    assert.equal(withFs(failing, () => code(() => pf.put(A, P, 'more.bin', more))), 'ENOSPC'); assert.ok(pf.get(A, P, 'big.bin').content.equals(big));
    ok('a file that fails half-way gives its space back; chunks other files use stay');

    // ---------- damaged chunk ----------
    const D = mk(); const text = Buffer.from('shared content '.repeat(20)); pf.put(D, P, 'one.txt', text);
    const obj = path.join(D, objects(D)[0]); fs.writeFileSync(obj, fs.readFileSync(obj).subarray(0, 60)); // as a cut-off write of 2.7.1 left it
    assert.throws(() => pf.get(D, P, 'one.txt'), /integrity/);
    pf.hooks.afterBlobs = full; assert.equal(code(() => pf.put(D, P, 'two.txt', text)), 'ENOSPC'); pf.hooks.afterBlobs = null;
    assert.ok(pf.get(D, P, 'one.txt').content.equals(text), 'repaired by a save that then failed: the chunk an older file uses stays'); fs.writeFileSync(obj, fs.readFileSync(obj).subarray(0, 60));
    pf.put(D, P, 'two.txt', text); assert.ok(pf.get(D, P, 'two.txt').content.equals(text)); assert.ok(pf.get(D, P, 'one.txt').content.equals(text), 'the older file is readable again');
    assert.equal(pf.usage(D, P).used, text.length, 'charged once');
    ok('a chunk that is damaged on disk is written again instead of reused; files sharing it are repaired');

    // ---------- stalled process ----------
    const L = mk(); pf.put(L, P, 'a.txt', Buffer.from('first')); const lock = path.join(L, 'projectfiles', P, '.meta.json.lock');
    pf.hooks.afterBlobs = () => fs.writeFileSync(lock, 'another process'); // it slept so long that another process took its lock
    assert.equal(code(() => pf.put(L, P, 'a.txt', Buffer.from('second'), { baseRevision: 1 })), 'BUSY'); pf.hooks.afterBlobs = null;
    assert.equal(fs.readFileSync(lock, 'utf8'), 'another process', 'the other process keeps its lock'); fs.unlinkSync(lock);
    assert.equal(pf.get(L, P, 'a.txt').content.toString(), 'first'); assert.equal(pf.put(L, P, 'a.txt', Buffer.from('second'), { baseRevision: 1 }).revision, 2);
    ok('a process that lost its lock while asleep saves nothing over the other one\'s work');

    // ---------- leftovers of a crash ----------
    const R = new Repo(mk(), newKey()); R.put(Buffer.from('x')); const dead = require('child_process').spawnSync(process.execPath, ['-e', '']).pid;
    const mkTmp = (pid, age = 0) => { const f = path.join(R.dir, `meta.json.${pid}.abc123.tmp`); fs.writeFileSync(f, 'x'); const d = new Date(Date.now() - age); fs.utimesSync(f, d, d); return f; };
    const mine = mkTmp(process.pid); const gone = mkTmp(dead); assert.equal(R.sweepTemps(), 1); assert.ok(fs.existsSync(mine) && !fs.existsSync(gone));
    mkTmp(process.pid, 2 * 3600e3); assert.equal(R.sweepTemps(), 1); assert.equal(R.get(R.idOf(Buffer.from('x'))).toString(), 'x');
    ok('leftover temp files of a dead process are removed; one that may be in use stays');

    // ---------- SmartSave backups ----------
    const { FolderTarget } = require('../src/smartsave/targets'); const data = crypto.randomBytes(5000);
    const key = 'objects/ab/' + 'ab'.repeat(32); const tg = new FolderTarget({ dir: mk() }); await withFs(short, () => tg.put(key, data)); assert.ok((await tg.get(key)).equals(data));
    ok('SmartSave writes backups through the same complete write');

    // ---------- syncing to a side without room ----------
    const counting = (v) => { const s = pf.localSide(v); const c = { read: 0, s }; const e = s.entries; const g = s.get; s.entries = (p, paths) => { const r = e(p, paths); for (const x of r) c.read += x.content ? x.content.length : 0; return r; }; s.get = (p, f) => { const r = g(p, f); c.read += r.content.length; return r; }; return c; };
    const small = Buffer.alloc(3000, 7); const tight = { limits: { quotaBytes: 2000 } };
    for (const dir of ['up', 'down']) { // an ordinary small file, in both directions
      const from = mk(); const to = mk(); pf.put(from, P, 's.txt', small); pf.put(from, P, 'ok.txt', Buffer.from('fits')); const c = counting(from); const o = counting(to);
      const round = (opts) => (dir === 'up' ? pf.syncSides(c.s, o.s, P, opts) : pf.syncSides(o.s, c.s, P, opts));
      let r = await round(tight); assert.deepEqual(r.rejected.map((x) => x.code), ['QUOTA']); assert.equal(c.read, 3004); assert.equal(pf.get(to, P, 'ok.txt').content.toString(), 'fits');
      c.read = 0; r = await round(tight); assert.deepEqual(r.rejected.map((x) => [x.path, x.code]), [['s.txt', 'QUOTA']], 'still reported'); assert.equal(c.read, 0, 'not read or sent again');
      pf.put(from, P, 's.txt', Buffer.alloc(500, 1), { baseRevision: 1 }); r = await round(tight); assert.deepEqual(r.rejected, [], 'a smaller version goes through at once');
      pf.put(from, P, 's2.txt', small); await round(tight); c.read = 0; r = await round({}); assert.deepEqual(r.rejected, []); assert.ok(pf.get(to, P, 's2.txt').content.equals(small), 'more room: sent at once');
    }
    const x = mk(); const y = mk(); pf.put(x, P, 'd.bin', small); const cx = counting(x);
    let r; const realOpen = fs.openSync; fs.openSync = (f, ...a) => { if (String(f).startsWith(y) && String(f).endsWith('.tmp')) full(); return realOpen(f, ...a); };
    try { r = await pf.syncSides(cx.s, pf.localSide(y), P); } finally { fs.openSync = realOpen; }
    assert.equal(r.rejected[0].code, 'ENOSPC'); cx.read = 0; r = await pf.syncSides(cx.s, pf.localSide(y), P); assert.equal(r.rejected[0].code, 'ENOSPC'); assert.equal(cx.read, 0);
    const wait = pf.RETRY.diskMs; pf.RETRY.diskMs = 0; r = await pf.syncSides(cx.s, pf.localSide(y), P); pf.RETRY.diskMs = wait; assert.deepEqual(r.sent, ['d.bin']); assert.ok(pf.get(y, P, 'd.bin').content.equals(small));
    ok('a side without room (quota or full disk) reports the file but is not sent it every round, up or down; it goes through once there is room');

    const e1 = mk(); const e2 = mk(); pf.put(e1, P, 'c.txt', Buffer.alloc(900, 1)); pf.put(e2, P, 'c.txt', Buffer.alloc(900, 2)); const c1 = counting(e1); const c2 = counting(e2); const lim = { limits: { quotaBytes: 1000 } };
    r = await pf.syncSides(c1.s, c2.s, P, lim); assert.equal(r.rejected[0].code, 'QUOTA'); c1.read = c2.read = 0;
    r = await pf.syncSides(c1.s, c2.s, P, lim); assert.equal(r.rejected[0].code, 'QUOTA'); assert.equal(c1.read + c2.read, 0);
    assert.equal(pf.get(e1, P, 'c.txt').content[0], 1); assert.equal(pf.get(e2, P, 'c.txt').content[0], 2);
    r = await pf.syncSides(c1.s, c2.s, P); await pf.syncSides(c1.s, c2.s, P); for (const v of [e1, e2]) assert.deepEqual(pf.list(v, P).map((f) => pf.get(v, P, f.path).content[0]).sort(), [1, 2]);
    const old = mk(); const os1 = pf.localSide(old); delete os1.refused; await pf.syncSides(pf.localSide(e1), os1, P); assert.equal(pf.list(old, P).length, 2);
    ok('two edited versions with no room for both: nothing replaced or resent, both kept once there is room; a side that cannot say so (2.7.1) still syncs');
    console.log(`\n${passed} checks passed`);
  } finally { fs.rmSync(T, { recursive: true, force: true, maxRetries: 5 }); }
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
