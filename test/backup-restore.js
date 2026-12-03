'use strict';
// Backup / restore regression (W5): vault zip backup, version history, encrypted off-PC copy and updater rollback.
// Everything runs in temp dirs; the real vault and app are never touched.
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'bkr-'));
process.env.CORTEX_UPDATER_APP = path.join(T, 'app'); // must be set before requiring updater
const { Store } = require('../src/store');
const backup = require('../src/backup');
const updater = require('../src/updater');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };

const snap = (root) => { const out = {}; const w = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); const rel = path.relative(root, p).split(path.sep).join('/'); if (/^\.cortex(\/|$)/.test(rel)) continue; if (e.isDirectory()) w(p); else out[rel] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } }; w(root); return out; };

(async () => {
  // ---------- vault zip backup -> mutate -> restore -> byte-for-byte ----------
  const v = path.join(T, 'vault');
  const st = new Store(v);
  st.create('project', { title: 'Shop' });
  const n1 = st.create('note', { title: 'Decision', project: 'shop', body: 'Use Stripe.\r\nünïcode ✓ and CRLF\r\n' });
  const t1 = st.create('task', { title: 'Fix logo', project: 'shop' });
  fs.mkdirSync(path.join(v, 'attachments', 'shop'), { recursive: true });
  const bin = crypto.randomBytes(200 * 1024); fs.writeFileSync(path.join(v, 'attachments', 'shop', 'blob.bin'), bin);
  const before = snap(v);
  assert.ok(Object.keys(before).length >= 4);
  const b = backup.backupNow(v);
  assert.ok(fs.existsSync(b.file) && backup.unzip(fs.readFileSync(b.file)).filter((e) => !e.name.startsWith('.cortex/')).length === Object.keys(before).length, 'backup holds every vault file');
  // mutate + delete
  st.update(n1.id, { body: 'CHANGED' });
  st.delete ? st.delete(t1.id) : fs.rmSync(path.join(v, ...t1.id.split('/')) + '.md', { force: true });
  fs.rmSync(path.join(v, 'attachments', 'shop', 'blob.bin'));
  fs.writeFileSync(path.join(v, 'attachments', 'shop', 'extra.txt'), 'new');
  assert.notDeepStrictEqual(snap(v), before);
  // restore: wipe the mutated files, write everything back from the zip
  const entries = backup.unzip(fs.readFileSync(b.file));
  for (const rel of Object.keys(snap(v))) fs.rmSync(path.join(v, ...rel.split('/')), { force: true });
  for (const e of entries) { const o = path.join(v, ...e.name.split('/')); fs.mkdirSync(path.dirname(o), { recursive: true }); fs.writeFileSync(o, e.data); }
  assert.deepStrictEqual(snap(v), before, 'restored vault is byte-for-byte the backed-up one');
  assert.ok(fs.readFileSync(path.join(v, 'attachments', 'shop', 'blob.bin')).equals(bin));
  ok('vault zip backup: mutate + delete + restore gives byte-for-byte identical files (incl. binary and CRLF text)');

  // tampered zip is detected
  const z = Buffer.from(fs.readFileSync(b.file)); const nl = z.readUInt16LE(26); const xl = z.readUInt16LE(28); z[30 + nl + xl + 3] ^= 0xff; // a byte inside the first file's data
  assert.throws(() => backup.unzip(z), /./, 'damaged backup refused');
  ok('a damaged backup zip is refused, not silently restored');

  // ---------- version history: previous copy kept on every save ----------
  const vs = backup.versions(v, n1.id);
  assert.ok(vs.length >= 1, 'history exists after an edit');
  assert.ok(/Use Stripe/.test(backup.readVersion(v, n1.id, vs[vs.length - 1].version)), 'oldest version is the pre-edit text');
  ok('version history keeps the pre-edit copy');

  // ---------- encrypted off-PC copy -> restore into empty folder ----------
  const dest = path.join(T, 'offsite'); const restored = path.join(T, 'restored');
  const o = backup.offsiteCopy(v, dest);
  assert.ok(o.ok, o.error);
  const cxb = path.join(dest, o.file);
  const key = backup.vaultKey(v);
  const r = backup.restoreOffsite(cxb, key, restored);
  assert.strictEqual(r.files, Object.keys(snap(v)).length);
  assert.deepStrictEqual(snap(restored), snap(v), 'off-PC restore is byte-for-byte');
  assert.throws(() => backup.restoreOffsite(cxb, key, restored), /empty folder/, 'never restores over a non-empty folder');
  assert.throws(() => backup.restoreOffsite(cxb, crypto.randomBytes(32), path.join(T, 'r2')), /integrity|wrong recovery key/, 'wrong key refused');
  assert.ok(!offsiteHasCortex(restored), 'nothing from .cortex/ (keys, settings) in the copy');
  ok('encrypted off-PC copy: restores byte-for-byte into an empty folder; wrong key and non-empty target refused; no .cortex/ inside');

  // ---------- updater rollback (temp app dir) ----------
  const app = process.env.CORTEX_UPDATER_APP;
  fs.mkdirSync(path.join(app, 'src'), { recursive: true }); fs.mkdirSync(path.join(app, '.update', 'backup', 'src'), { recursive: true });
  fs.writeFileSync(path.join(app, 'package.json'), '{"version":"2.0.0"}');
  fs.writeFileSync(path.join(app, 'src', 'a.js'), 'NEW BROKEN');
  fs.writeFileSync(path.join(app, 'src', 'extra-new.js'), 'only in new');
  fs.writeFileSync(path.join(app, '.update', 'backup', 'src', 'a.js'), 'OLD GOOD');
  fs.writeFileSync(path.join(app, '.update', 'pending.json'), JSON.stringify({ from: '1.9.0', to: '2.0.0', mode: 'tarball', confirmed: false }));
  assert.strictEqual(await updater.rollback(), true);
  assert.strictEqual(fs.readFileSync(path.join(app, 'src', 'a.js'), 'utf8'), 'OLD GOOD');
  assert.ok(!fs.existsSync(path.join(app, 'src', 'extra-new.js')), 'files added by the failed update are removed');
  const p = updater.readPending(); assert.ok(p.rolledBack && p.confirmed && p.failedVersion === '2.0.0');
  assert.strictEqual(await updater.rollback(), false, 'a confirmed/rolled-back update is not rolled back again');
  // a confirmed (healthy) update is never rolled back
  fs.writeFileSync(path.join(app, 'src', 'a.js'), 'NEW GOOD');
  fs.writeFileSync(path.join(app, '.update', 'pending.json'), JSON.stringify({ from: '1.9.0', to: '2.0.0', mode: 'tarball', confirmed: true }));
  assert.strictEqual(await updater.rollback(), false);
  assert.strictEqual(fs.readFileSync(path.join(app, 'src', 'a.js'), 'utf8'), 'NEW GOOD');
  // keepBackup keeps the previous app and prunes to 3
  fs.writeFileSync(path.join(app, '.update', 'backup', 'KEEP-ME.txt'), 'x');
  const kept = updater.keepBackup('1.9.0'); assert.ok(fs.existsSync(path.join(kept, 'KEPT-BY-CORTEX.txt')) && fs.existsSync(path.join(kept, 'src', 'a.js')));
  ok('updater rollback: restores managed folders from the backup, removes files the failed update added, never rolls back a confirmed update; keepBackup keeps a copy (temp dirs only)');

  fs.rmSync(T, { recursive: true, force: true });
  console.log(`\n${passed} backup/restore checks passed`);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });

function offsiteHasCortex(d) { return fs.existsSync(path.join(d, '.cortex')); }
