'use strict';
// Central project files (checklist A + C): byte-exact round trips, history/restore, dedupe, optimistic concurrency,
// path and secret refusal, limits, two-device sync with conflicts, idempotent re-apply, crash safety, and speed.
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const pf = require('../src/projectfiles');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
const throwsCode = (fn, code, re) => { try { fn(); } catch (e) { assert.strictEqual(e.code, code, `${code} expected, got ${e.code}: ${e.message}`); if (re) assert.match(e.message, re); return e; } assert.fail('expected ' + code); };
const dirSize = (d) => fs.readdirSync(d, { withFileTypes: true }).reduce((s, e) => s + (e.isDirectory() ? dirSize(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0);
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-')); let n = 0;
const mk = () => { const v = path.join(T, 'v' + (n++)); fs.mkdirSync(v, { recursive: true }); return v; };
const P = 'shop';

try {
  // ---------- round trip: text and binary, byte-exact ----------
  const V = mk();
  const text = Buffer.from('# Plan\nline 1\r\nünïcode ✓\n');
  const bin = crypto.randomBytes(300 * 1024); bin[0] = 0; bin[1] = 255;
  const r1 = pf.put(V, P, 'docs/plan.md', text, { author: 'claude' });
  assert.equal(r1.revision, 1); assert.equal(r1.path, 'docs/plan.md'); assert.equal(r1.size, text.length); assert.match(r1.hash, /^[a-f0-9]{64}$/);
  const b1 = pf.put(V, P, 'img/logo.bin', bin, { author: 'codex' });
  assert(pf.get(V, P, 'docs/plan.md').content.equals(text), 'text byte-exact');
  assert(pf.get(V, P, 'img/logo.bin').content.equals(bin), 'binary byte-exact (multi-chunk)');
  ok('put/get round trip, text and binary, byte-exact');

  const text2 = Buffer.from('# Plan v2\n'); const r2 = pf.put(V, P, 'docs/plan.md', text2, { baseRevision: 1, author: 'codex' });
  assert.equal(r2.revision, 2);
  const h = pf.history(V, P, 'docs/plan.md');
  assert.deepEqual(h.map((x) => x.revision), [2, 1]); assert.equal(h[0].author, 'codex'); assert.equal(h[1].author, 'claude'); assert.equal(h[0].size, text2.length); assert(h[0].time && h[0].hash);
  assert(pf.get(V, P, 'docs/plan.md', { revision: 1 }).content.equals(text), 'historical revision readable');
  assert.equal(pf.get(V, P, 'docs/plan.md', { revision: 1 }).current, false);
  const rs = pf.restore(V, P, 'docs/plan.md', 1, { author: 'me' });
  assert.equal(rs.revision, 3);
  assert(pf.get(V, P, 'docs/plan.md').content.equals(text), 'restore brings old bytes back');
  assert.deepEqual(pf.history(V, P, 'docs/plan.md').map((x) => x.revision), [3, 2, 1], 'history kept after restore');
  assert.equal(pf.history(V, P, 'docs/plan.md')[0].restoredFrom, 1);
  const ls = pf.list(V, P); assert.deepEqual(ls.map((x) => x.path), ['docs/plan.md', 'img/logo.bin']);
  assert.equal(ls[0].revision, 3); assert.equal(ls[0].author, 'me'); assert(ls[0].updated && ls[0].size === text.length);
  ok('history newest-first with author/time/size/hash, restore makes a new revision, list manifest');

  // ---------- dedupe ----------
  const V2 = mk(); const same = crypto.randomBytes(100 * 1024);
  pf.put(V2, P, 'a.bin', same); const before = dirSize(path.join(V2, 'projectfiles', P, 'objects'));
  pf.put(V2, P, 'b.bin', same);
  assert.equal(dirSize(path.join(V2, 'projectfiles', P, 'objects')), before, 'identical content stored once');
  assert.equal(pf.get(V2, P, 'b.bin').hash, pf.get(V2, P, 'a.bin').hash);
  ok('identical content is stored once');

  // ---------- optimistic concurrency ----------
  const e1 = throwsCode(() => pf.put(V, P, 'docs/plan.md', Buffer.from('x'), { baseRevision: 1 }), 'CONFLICT', /revision 3.*revision 1/);
  assert.equal(e1.currentRevision, 3); assert.equal(e1.baseRevision, 1);
  throwsCode(() => pf.put(V, P, 'docs/plan.md', Buffer.from('x')), 'CONFLICT');
  throwsCode(() => pf.put(V, P, 'brand-new.md', Buffer.from('x'), { baseRevision: 4 }), 'CONFLICT');
  assert(pf.get(V, P, 'docs/plan.md').content.equals(text), 'refused writes changed nothing');
  assert.equal(pf.put(V, P, 'docs/plan.md', Buffer.from('forced'), { force: true }).revision, 4);
  ok('stale baseRevision and missing baseRevision are refused with CONFLICT (force overrides)');

  // ---------- malicious paths, secrets ----------
  for (const bad of ['../x.md', 'a/../../x.md', '/etc/passwd', 'C:\\Windows\\x.txt', 'c:x.txt', '\\\\srv\\share\\x', '.git/config', 'a/.git/x', '.cortex/ux.json', '.CORTEX/x', 'a\0b.txt', '', 'a//b', 'dir/', 'a/./b'])
    throwsCode(() => pf.put(V, P, bad, Buffer.from('x')), 'BAD_PATH');
  throwsCode(() => pf.put(V, '../evil', 'a.txt', Buffer.from('x')), 'BAD_PROJECT');
  ok('malicious paths refused (.., absolute, drive letters, UNC, .git, .cortex, NUL, empty parts)');
  throwsCode(() => pf.put(V, P, '.env', Buffer.from('A=1')), 'SECRET');
  throwsCode(() => pf.put(V, P, 'deploy/id_rsa', Buffer.from('x')), 'SECRET');
  throwsCode(() => pf.put(V, P, '.aws/config', Buffer.from('x')), 'SECRET');
  throwsCode(() => pf.put(V, P, 'notes.txt', Buffer.from('key: ghp_' + 'a'.repeat(36))), 'SECRET', /GitHub token/);
  throwsCode(() => pf.put(V, P, 'k.txt', Buffer.from('-----BEGIN RSA PRIVATE KEY-----\nabc')), 'SECRET');
  assert.equal(pf.list(V, P).length, 2, 'nothing secret or malicious was stored');
  ok('secret files and secret content refused');
  // symlinks (skipped where the OS forbids them)
  const real = path.join(T, 'real.txt'); fs.writeFileSync(real, 'hi'); const lnk = path.join(T, 'lnk.txt');
  let linked = true; try { fs.symlinkSync(real, lnk); } catch { linked = false; }
  if (linked) throwsCode(() => pf.putFromDisk(V, P, 'lnk.txt', lnk), 'BAD_PATH', /Links/); else console.log('  - symlink check skipped (no symlink privilege)');
  assert.equal(pf.putFromDisk(V, P, 'from-disk.txt', real).revision, 1);
  ok('symlinks refused when storing from disk');

  // ---------- limits ----------
  const V3 = mk();
  throwsCode(() => pf.put(V3, P, 'big.bin', Buffer.alloc(2048), { limits: { maxFileBytes: 1024 } }), 'TOO_LARGE');
  assert.equal(pf.DEFAULTS.maxFileBytes, 25 * 1024 * 1024); assert.equal(pf.DEFAULTS.quotaBytes, 500 * 1024 * 1024);
  const lim = { quotaBytes: 150 * 1024 };
  pf.put(V3, P, 'q1.bin', crypto.randomBytes(100 * 1024), { limits: lim });
  throwsCode(() => pf.put(V3, P, 'q2.bin', crypto.randomBytes(100 * 1024), { limits: lim }), 'QUOTA');
  pf.put(V3, P, 'q1-copy.bin', pf.get(V3, P, 'q1.bin').content, { limits: lim }); // dedupe adds nothing, so it fits
  assert.equal(pf.list(V3, P).length, 2);
  ok('per-file size limit and per-project quota (deduped bytes do not count twice)');

  // ---------- two devices ----------
  const A = mk(); const B = mk(); const SP = 'sync';
  pf.put(A, SP, 'readme.md', Buffer.from('v1'), { author: 'phone' }); pf.put(A, SP, 'data/x.bin', crypto.randomBytes(80 * 1024), { author: 'phone' });
  let d = pf.diff(pf.manifest(A, SP), pf.manifest(B, SP));
  assert.deepEqual(d.send, ['data/x.bin', 'readme.md']); assert.deepEqual(d.receive, []);
  let res = pf.applyRemote(B, SP, pf.entries(A, SP, d.send));
  assert.equal(res.applied.length, 2); assert.equal(res.conflicts.length, 0);
  assert(pf.get(B, SP, 'data/x.bin').content.equals(pf.get(A, SP, 'data/x.bin').content), 'binary synced byte-exact');
  d = pf.diff(pf.manifest(A, SP), pf.manifest(B, SP)); assert.deepEqual(d.same, ['data/x.bin', 'readme.md']);
  const base = pf.manifest(B, SP); // both agree here
  // one-sided change fast-forwards
  pf.put(A, SP, 'readme.md', Buffer.from('v2 from A'), { baseRevision: 1, author: 'A' });
  d = pf.diff(pf.manifest(B, SP), pf.manifest(A, SP), base); assert.deepEqual(d.receive, ['readme.md']);
  res = pf.applyRemote(B, SP, pf.entries(A, SP, ['readme.md'], base));
  assert.equal(res.applied.length, 1); assert.equal(pf.get(B, SP, 'readme.md').content.toString(), 'v2 from A');
  ok('two devices: manifest/diff/applyRemote transfer new and changed files (binary byte-exact)');

  // concurrent change on both sides
  const base2 = pf.manifest(B, SP);
  pf.put(A, SP, 'readme.md', Buffer.from('A edit'), { baseRevision: 2, author: 'A' });
  pf.put(B, SP, 'readme.md', Buffer.from('B edit'), { baseRevision: 2, author: 'B' });
  d = pf.diff(pf.manifest(B, SP), pf.manifest(A, SP), base2); assert.deepEqual(d.conflict, ['readme.md']);
  const ents = pf.entries(A, SP, ['readme.md'], base2);
  res = pf.applyRemote(B, SP, ents);
  assert.equal(res.applied.length, 0); assert.equal(res.conflicts.length, 1);
  assert.equal(pf.get(B, SP, 'readme.md').content.toString(), 'B edit', 'local change not overwritten');
  const cf = res.conflicts[0]; assert.match(cf.conflictPath, /^readme\.conflict-[a-f0-9]{8}\.md$/);
  assert.equal(pf.get(B, SP, cf.conflictPath).content.toString(), 'A edit', 'remote version kept as conflict copy');
  assert.equal(cf.localRevision, 3);
  ok('concurrent edit to the same file: both versions kept, conflict reported');

  const nBefore = pf.list(B, SP).length; const hBefore = pf.history(B, SP, 'readme.md').length; const cBefore = pf.history(B, SP, cf.conflictPath).length;
  const again = pf.applyRemote(B, SP, ents);
  assert.equal(pf.list(B, SP).length, nBefore); assert.equal(pf.history(B, SP, 'readme.md').length, hBefore); assert.equal(pf.history(B, SP, cf.conflictPath).length, cBefore, 'conflict copy not duplicated');
  assert.equal(again.applied.length, 0);
  const res2 = pf.applyRemote(B, SP, pf.entries(A, SP, ['data/x.bin']));
  assert.deepEqual(res2.unchanged, ['data/x.bin']); assert.equal(pf.history(B, SP, 'data/x.bin').length, 1);
  const bad = pf.applyRemote(B, SP, [{ path: 'evil.txt', hash: 'f'.repeat(64), content: Buffer.from('x') }, { path: '../up.txt', hash: crypto.createHash('sha256').update('x').digest('hex'), content: Buffer.from('x') }]);
  assert.equal(bad.rejected.length, 2); assert.equal(pf.list(B, SP).find((f) => f.path === 'evil.txt'), undefined);
  ok('applyRemote is idempotent; corrupt or malicious entries are rejected, not stored');

  // ---------- crash safety ----------
  const C = mk(); const CP = 'crash';
  const v1 = crypto.randomBytes(120 * 1024); pf.put(C, CP, 'doc.bin', v1, { author: 'x' });
  const v2 = Buffer.concat([v1.subarray(0, 1000), Buffer.from('CHANGED'), v1.subarray(1007)]);
  pf.hooks.afterBlobs = () => { throw new Error('simulated crash'); };
  assert.throws(() => pf.put(C, CP, 'doc.bin', v2, { baseRevision: 1 }), /simulated crash/);
  assert.throws(() => pf.put(C, CP, 'fresh.bin', v2), /simulated crash/);
  pf.hooks.afterBlobs = null;
  assert.equal(pf.list(C, CP).length, 1, 'no half-registered new file'); assert.equal(pf.history(C, CP, 'doc.bin').length, 1);
  assert(pf.get(C, CP, 'doc.bin').content.equals(v1), 'previous revision intact and readable');
  assert.deepEqual(fs.readdirSync(path.join(C, 'projectfiles', CP)).filter((x) => x.endsWith('.tmp')), [], 'no temp files left');
  assert.equal(pf.put(C, CP, 'doc.bin', v2, { baseRevision: 1 }).revision, 2, 'retry works after the crash');
  assert(pf.get(C, CP, 'doc.bin').content.equals(v2));
  // torn/tampered meta is detected, not read as empty
  fs.appendFileSync(path.join(C, 'projectfiles', CP, 'meta.json'), 'junk');
  assert.throws(() => pf.list(C, CP), /integrity|corrupt|not a SmartSave/i);
  ok('injected crash between blob write and manifest commit: previous revision intact, retry succeeds, corruption detected');

  // ---------- deletion with history ----------
  const D = mk(); const DP = 'del';
  pf.put(D, DP, 'a.txt', Buffer.from('one'), { author: 'x' }); pf.put(D, DP, 'a.txt', Buffer.from('two'), { baseRevision: 1 }); pf.put(D, DP, 'keep.txt', Buffer.from('k'));
  throwsCode(() => pf.remove(D, DP, 'a.txt', { baseRevision: 1 }), 'CONFLICT');
  throwsCode(() => pf.remove(D, DP, 'a.txt'), 'CONFLICT');
  throwsCode(() => pf.remove(D, DP, 'nope.txt', { baseRevision: 1 }), 'NOT_FOUND');
  const rm = pf.remove(D, DP, 'a.txt', { baseRevision: 2, author: 'del-er' });
  assert.equal(rm.revision, 3); assert.equal(rm.deleted, true);
  throwsCode(() => pf.get(D, DP, 'a.txt'), 'NOT_FOUND'); throwsCode(() => pf.get(D, DP, 'a.txt', { revision: 3 }), 'NOT_FOUND');
  assert.equal(pf.get(D, DP, 'a.txt', { revision: 2 }).content.toString(), 'two'); assert.equal(pf.get(D, DP, 'a.txt', { revision: 2 }).current, false);
  assert.deepEqual(pf.list(D, DP).map((f) => f.path), ['keep.txt']);
  const withDel = pf.list(D, DP, { includeDeleted: true }); assert.equal(withDel.length, 2); assert.equal(withDel[0].deleted, true);
  const hd = pf.history(D, DP, 'a.txt'); assert.deepEqual(hd.map((x) => x.revision), [3, 2, 1]); assert.equal(hd[0].deleted, true); assert.equal(hd[0].author, 'del-er');
  throwsCode(() => pf.remove(D, DP, 'a.txt', { baseRevision: 3 }), 'NOT_FOUND', /does not exist/);
  assert.equal(pf.restore(D, DP, 'a.txt', 1).revision, 4); assert.equal(pf.get(D, DP, 'a.txt').content.toString(), 'one');
  throwsCode(() => pf.restore(D, DP, 'a.txt', 3), 'NOT_FOUND'); // a deletion is not restorable content
  pf.remove(D, DP, 'a.txt', { baseRevision: 4 }); // re-creating a deleted path needs no baseRevision, a stale one still conflicts
  assert.equal(pf.put(D, DP, 'a.txt', Buffer.from('reborn')).revision, 6);
  const revsBefore = pf.history(D, DP, 'a.txt').length; const cr = pf.get(D, DP, 'a.txt').revision;
  throwsCode(() => pf.restore(D, DP, 'a.txt', 1, { baseRevision: cr - 1 }), 'CONFLICT'); assert.equal(pf.history(D, DP, 'a.txt').length, revsBefore, 'a refused restore changes nothing');
  ok('remove writes a tombstone: history keeps it, get is NOT_FOUND, old revision readable, restore undeletes, list hides it, same CONFLICT rules');

  // ---------- prune / garbage collection ----------
  const G = mk(); const GP = 'gc'; const DAY = 86400000;
  let cur = Buffer.alloc(0); const vers = [];
  for (let i = 0; i < 12; i++) { cur = crypto.randomBytes(40 * 1024); vers.push(cur); pf.put(G, GP, 'big.bin', cur, i ? { baseRevision: i } : {}); }
  pf.put(G, GP, 'gone.bin', crypto.randomBytes(30 * 1024)); pf.remove(G, GP, 'gone.bin', { baseRevision: 1 });
  const footBefore = dirSize(path.join(G, 'projectfiles', GP, 'objects'));
  assert.deepEqual(pf.prune(G, GP, { keepRevisions: 3, keepDays: 30 }), { revisionsRemoved: 0, chunksRemoved: 0, bytesFreed: 0 }, 'everything is inside the day window');
  const pr = pf.prune(G, GP, { keepRevisions: 3, keepDays: 30, now: Date.now() + 40 * DAY });
  assert.equal(pr.revisionsRemoved, 9 + 0); // big.bin keeps its newest 3; gone.bin keeps tombstone + its predecessor (2 revisions, both inside "newest 3")
  assert(pr.chunksRemoved >= 9); assert(pr.bytesFreed > 9 * 40 * 1024 * 0.9);
  assert.equal(dirSize(path.join(G, 'projectfiles', GP, 'objects')), footBefore - pr.bytesFreed, 'bytes freed matches the disk');
  assert.deepEqual(pf.history(G, GP, 'big.bin').map((x) => x.revision), [12, 11, 10]);
  for (const r of [10, 11, 12]) assert(pf.get(G, GP, 'big.bin', { revision: r }).content.equals(vers[r - 1]), 'remaining revision byte-exact');
  throwsCode(() => pf.get(G, GP, 'big.bin', { revision: 5 }), 'NOT_FOUND');
  assert.equal(pf.put(G, GP, 'big.bin', Buffer.from('after'), { baseRevision: 12 }).revision, 13, 'revision numbers keep counting after a prune');
  assert.equal(pf.usage(G, GP).used, 3 * 40 * 1024 + 30 * 1024 + 5, 'quota accounting recomputed from what is stored');
  // a tombstone inside the window keeps its predecessor; an old tombstone drops the old history but stays as the current state
  const P2 = pf.prune(G, GP, { keepRevisions: 1, keepDays: 0, now: Date.now() + DAY });
  assert.deepEqual(pf.history(G, GP, 'gone.bin').map((x) => x.revision), [2], 'old tombstone kept as the current revision');
  assert.equal(pf.get(G, GP, 'big.bin').content.toString(), 'after'); assert(P2.revisionsRemoved >= 3);
  assert.deepEqual(pf.list(G, GP).map((f) => f.path), ['big.bin']);
  const G2 = mk(); pf.put(G2, GP, 'x.txt', Buffer.from('v1')); pf.put(G2, GP, 'x.txt', Buffer.from('v2'), { baseRevision: 1 }); pf.remove(G2, GP, 'x.txt', { baseRevision: 2 });
  pf.prune(G2, GP, { keepRevisions: 1, keepDays: 30 }); // tombstone is recent: v2 stays restorable
  assert.equal(pf.restore(G2, GP, 'x.txt', 2).revision, 4); assert.equal(pf.get(G2, GP, 'x.txt').content.toString(), 'v2');
  ok('prune drops revisions beyond both limits, frees unreferenced chunks (bytes match disk), keeps current + tombstone predecessors, remaining revisions byte-exact');

  // ---------- measurements ----------
  const M = mk();
  const mb = crypto.randomBytes(1024 * 1024);
  pf.put(M, 'big', 'f.bin', mb);
  const m2 = Buffer.from(mb); m2.write('EDIT-ONE-0123456789', 400000); pf.put(M, 'big', 'f.bin', m2, { baseRevision: 1 });
  const m3 = Buffer.from(m2); m3.write('EDIT-TWO-9876543210', 800000); pf.put(M, 'big', 'f.bin', m3, { baseRevision: 2 });
  assert(pf.get(M, 'big', 'f.bin', { revision: 1 }).content.equals(mb)); assert(pf.get(M, 'big', 'f.bin').content.equals(m3));
  const foot = dirSize(path.join(M, 'projectfiles', 'big'));
  console.log(`  MEASURED footprint: 3 revisions of a 1 MB (incompressible) file with small edits = ${(foot / 1024).toFixed(0)} KB on disk (${(foot / mb.length).toFixed(2)}x one copy; naive full copies would be 3.00x)`);
  assert(foot < 2 * mb.length, 'small edits must not store whole copies');
  ok('storage footprint after 3 revisions of a 1 MB file with small changes is well under 3 full copies');

  const S = mk(); const tp = []; const tg = [];
  const files = Array.from({ length: 200 }, (_, i) => ({ p: `src/f${i}.txt`, b: Buffer.from(`file ${i} `.repeat(40)) }));
  for (const f of files) { const t = process.hrtime.bigint(); pf.put(S, 'perf', f.p, f.b, { author: 'bench' }); tp.push(Number(process.hrtime.bigint() - t) / 1e6); }
  for (const f of files) { const t = process.hrtime.bigint(); const g = pf.get(S, 'perf', f.p); tg.push(Number(process.hrtime.bigint() - t) / 1e6); assert(g.content.equals(f.b)); }
  console.log(`  MEASURED 200 small files (~350 B): put p50 ${pct(tp, 0.5).toFixed(2)} ms, p95 ${pct(tp, 0.95).toFixed(2)} ms | get p50 ${pct(tg, 0.5).toFixed(2)} ms, p95 ${pct(tg, 0.95).toFixed(2)} ms`);
  ok('200 small files stored and read back');

  console.log(`\nprojectfiles: ${passed} checks passed`);
} finally { fs.rmSync(T, { recursive: true, force: true }); }
