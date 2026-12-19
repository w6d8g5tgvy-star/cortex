'use strict';
// Project files with many writers and many devices: parallel processes on one project, racing baseRevision,
// tombstone sync, and two vaults (different keys) that both change files and converge.
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const { spawn } = require('child_process');
const pf = require('../src/projectfiles');

if (process.argv[2] === 'child') { // worker process: node projectfiles-sync.js child put <vault> <project> <tag> <count> | race <vault> <project> <tag>
  const [, , , mode, vault, project, tag, count] = process.argv;
  if (mode === 'put') { for (let i = 0; i < Number(count); i++) pf.put(vault, project, `w${tag}/f${i}.txt`, Buffer.from(`writer ${tag} file ${i}`), { author: 'w' + tag }); process.exit(0); }
  if (mode === 'race') { try { pf.put(vault, project, 'race.txt', Buffer.from('from ' + tag), { baseRevision: 1, author: tag }); console.log('WON'); } catch (e) { console.log(e.code); } process.exit(0); }
  process.exit(2);
}

let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'pfs-')); let n = 0;
const mk = () => { const v = path.join(T, 'v' + (n++)); fs.mkdirSync(v, { recursive: true }); return v; };
const run = (...args) => new Promise((res, rej) => { let out = ''; const c = spawn(process.execPath, [__filename, 'child', ...args], { stdio: ['ignore', 'pipe', 'inherit'] }); c.stdout.on('data', (d) => { out += d; }); c.on('exit', (code) => (code === 0 ? res(out.trim()) : rej(new Error('child exit ' + code)))); });
const hashes = (v, p) => Object.fromEntries(pf.list(v, p).map((f) => [f.path, f.hash]));
const E = (s) => Buffer.from(s);

(async () => {
  try {
    // ---------- many processes, one project ----------
    const V = mk();
    pf.put(V, 'p', 'seed.txt', E('seed')); // create the key and project before the writers start
    await Promise.all(['a', 'b', 'c', 'd'].map((t) => run('put', V, 'p', t, '25')));
    const ls = pf.list(V, 'p'); assert.equal(ls.length, 101, 'every file from 4 writers is present (+seed)');
    for (const t of ['a', 'b', 'c', 'd']) for (let i = 0; i < 25; i++) assert.equal(pf.get(V, 'p', `w${t}/f${i}.txt`).content.toString(), `writer ${t} file ${i}`);
    for (const f of ls) assert.equal(pf.history(V, 'p', f.path).length, 1, 'no lost or duplicated revision');
    assert.deepEqual(fs.readdirSync(path.join(V, 'projectfiles', 'p')).filter((x) => x.endsWith('.tmp') || x.endsWith('.lock')), [], 'no temp or lock files left');
    ok('4 processes x 25 puts into one project at once: all 100 present, index decrypts, no lost revision');

    pf.put(V, 'p', 'race.txt', E('base'));
    const out = await Promise.all([run('race', V, 'p', 'X'), run('race', V, 'p', 'Y')]);
    assert.deepEqual(out.sort(), ['CONFLICT', 'WON'], 'exactly one racing writer wins');
    assert.equal(pf.history(V, 'p', 'race.txt').length, 2);
    ok('two processes racing a put on the same baseRevision: exactly one wins, the other gets CONFLICT');

    // ---------- deletion sync ----------
    const A = mk(); const B = mk(); const P = 'sync';
    pf.put(A, P, 'x', E('1'));
    pf.put(A, P, 'doc.md', E('v1')); pf.put(A, P, 'del.md', E('to delete')); pf.put(A, P, 'edit.md', E('e1'));
    let r = await pf.syncPair(A, B, P);
    assert.equal(r.sent.length, 4); assert.equal(r.conflicts.length, 0);
    assert.notEqual(fs.readFileSync(path.join(A, '.cortex', 'projectfiles.key'), 'utf8'), fs.readFileSync(path.join(B, '.cortex', 'projectfiles.key'), 'utf8'), 'devices use different keys');
    assert.deepEqual(hashes(A, P), hashes(B, P));
    // delete on A reaches B
    pf.remove(A, P, 'del.md', { baseRevision: 1, author: 'A' });
    let m = pf.manifest(A, P); assert.deepEqual(m['del.md'], { revision: 2, hash: null, deleted: true });
    r = await pf.syncPair(A, B, P); assert.deepEqual(r.sent, ['del.md']);
    assert.throws(() => pf.get(B, P, 'del.md'), (e) => e.code === 'NOT_FOUND');
    assert.equal(pf.get(B, P, 'del.md', { revision: 1 }).content.toString(), 'to delete', 'history survives the synced delete');
    assert.deepEqual(hashes(A, P), hashes(B, P));
    // re-apply is idempotent
    const ents = pf.entries(A, P, ['del.md']); const before = pf.history(B, P, 'del.md').length;
    const again = pf.applyRemote(B, P, ents); assert.deepEqual(again.unchanged, ['del.md']); assert.equal(pf.history(B, P, 'del.md').length, before);
    assert.deepEqual(await pf.syncPair(A, B, P), { sent: [], received: [], conflicts: [], rejected: [] }, 'second round is a no-op');
    // restore on B travels back to A
    pf.restore(B, P, 'del.md', 1, { author: 'B' });
    r = await pf.syncPair(A, B, P); assert.deepEqual(r.received, ['del.md']); assert.equal(pf.get(A, P, 'del.md').content.toString(), 'to delete');
    ok('delete on one device reaches the other (tombstone in manifest/entries), history kept, idempotent, restore syncs back');

    // diff semantics for tombstones
    assert.deepEqual(pf.diff({ f: { revision: 2, hash: null, deleted: true } }, {}).same, ['f'], 'a tombstone for a file the other side never had is nothing to send');
    assert.deepEqual(pf.diff({ f: { hash: null, deleted: true } }, { f: { hash: 'h' } }).conflict, ['f']);
    assert.deepEqual(pf.diff({ f: { hash: null, deleted: true } }, { f: { hash: 'h' } }, { f: { hash: 'h' } }).send, ['f'], 'remote unchanged since base: our delete wins');

    // ---------- both devices change files concurrently ----------
    pf.put(A, P, 'only-a.md', E('a only')); pf.put(B, P, 'only-b.md', E('b only'));
    pf.put(A, P, 'doc.md', E('A edit'), { baseRevision: 1, author: 'A' }); pf.put(B, P, 'doc.md', E('B edit'), { baseRevision: 1, author: 'B' }); // edit vs edit
    pf.remove(A, P, 'edit.md', { baseRevision: 1, author: 'A' }); pf.put(B, P, 'edit.md', E('e2 from B'), { baseRevision: 1, author: 'B' }); // delete vs edit
    pf.remove(B, P, 'x', { baseRevision: 1 }); // delete only on B
    r = await pf.syncPair(A, B, P);
    assert.equal(r.rejected.length, 0);
    const kinds = Object.fromEntries(r.conflicts.map((c) => [c.path, c]));
    assert.equal(kinds['doc.md'].kind, 'edit-vs-edit'); assert.match(kinds['doc.md'].conflictPath, /^doc\.conflict-[a-f0-9]{8}\.md$/);
    assert.equal(kinds['edit.md'].kind, 'delete-vs-edit');
    assert.deepEqual(hashes(A, P), hashes(B, P), 'both devices hold the same files after one round');
    const winner = pf.get(A, P, 'doc.md').content.toString(); const loser = winner === 'A edit' ? 'B edit' : 'A edit';
    assert.equal(pf.get(B, P, 'doc.md').content.toString(), winner);
    for (const v of [A, B]) assert.equal(pf.get(v, P, kinds['doc.md'].conflictPath).content.toString(), loser, 'losing version kept on both devices');
    for (const v of [A, B]) assert.equal(pf.get(v, P, 'edit.md').content.toString(), 'e2 from B', 'an edit is never lost to a delete');
    for (const v of [A, B]) { assert.equal(pf.get(v, P, 'only-a.md').content.toString(), 'a only'); assert.equal(pf.get(v, P, 'only-b.md').content.toString(), 'b only'); assert.throws(() => pf.get(v, P, 'x'), (e) => e.code === 'NOT_FOUND'); }
    assert.deepEqual(await pf.syncPair(A, B, P), { sent: [], received: [], conflicts: [], rejected: [] }, 'converged: the next round does nothing');
    ok('two devices (different keys) both change files: one round converges, conflicts reported, edits beat deletes, next round is a no-op');

    // applyRemote alone: edit locally, remote deletes (stale) -> kept and reported
    const C = mk(); const D = mk();
    pf.put(C, 'q', 'k.txt', E('k1')); await pf.syncPair(C, D, 'q');
    pf.put(D, 'q', 'k.txt', E('k2 local edit'), { baseRevision: 1 }); pf.remove(C, 'q', 'k.txt', { baseRevision: 1 });
    const ap = pf.applyRemote(D, 'q', pf.entries(C, 'q', ['k.txt']));
    assert.equal(ap.conflicts[0].kind, 'edit-vs-delete'); assert.equal(pf.get(D, 'q', 'k.txt').content.toString(), 'k2 local edit');
    ok('applyRemote refuses to delete a locally edited file and reports the conflict');

    // ---------- the vault-level syncs must not copy projectfiles ----------
    const cs = require('../src/cloudsync'); assert(cs.IGNORE.split('\n').includes('projectfiles/'), 'cloudsync ignores projectfiles/');
    assert(/!r\.startsWith\('projectfiles\/'\)/.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'runner-client.js'), 'utf8')), 'runner --sync skips projectfiles/');
    ok('git cloud sync and runner --sync skip projectfiles/ (per-device encrypted index; syncPair is the device sync)');

  // ---------- a failure at any step of settling a conflict hides no version ----------
  for (const winner of ['A', 'B']) for (let failAt = 1; failAt <= 4; failAt++) {
    const FA = path.join(T, 'fa' + winner + failAt); const FB = path.join(T, 'fb' + winner + failAt); const h = (x) => require('crypto').createHash('sha256').update(x).digest('hex');
    const [hi, lo] = h('one') > h('two') ? ['one', 'two'] : ['two', 'one'];
    pf.put(FA, 'p', 'f.md', Buffer.from(winner === 'A' ? hi : lo)); pf.put(FB, 'p', 'f.md', Buffer.from(winner === 'A' ? lo : hi));
    let n = 0; const cut = (s) => ({ ...s, put: (...a) => { if (++n === failAt) throw new Error('connection lost'); return s.put(...a); } });
    const visible = (v) => new Set(pf.list(v, 'p').map((f) => pf.get(v, 'p', f.path).content.toString()));
    try { await pf.syncSides(cut(pf.localSide(FA)), cut(pf.localSide(FB)), 'p'); } catch (e) { assert.equal(e.message, 'connection lost'); }
    assert.equal(new Set([...visible(FA), ...visible(FB)]).size, 2, `both versions are still visible (${winner} wins, step ${failAt} fails)`);
    for (let i = 0; i < 3; i++) await pf.syncPair(FA, FB, 'p');
    assert.equal(visible(FA).size, 2); assert.equal(visible(FB).size, 2);
  }
  ok('losing the connection at any step of a conflict hides no version, and the next sync finishes it');

    console.log(`\nprojectfiles-sync: ${passed} checks passed`);
  } finally { fs.rmSync(T, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
