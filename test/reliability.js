'use strict';
// Vault reliability: concurrent writers in separate processes lose nothing, writes are atomic, revision checks
// report conflicts instead of overwriting, and same-title creates never collide. (Reliability brief A.)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Store } = require('../src/store');
const { createMcp } = require('../src/mcp');

let passed = 0;
const ok = (n) => { passed++; console.log('  ✓', n); };
const CHILD = `
const { Store } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'store'))});
const [vault, mode, arg, tag, n] = process.argv.slice(1);
const s = new Store(vault); let failed = 0;
for (let i = 0; i < Number(n); i++) {
  try { s.scan(false); if (mode === 'append') s.update(arg, { append: 'line ' + tag + '-' + i }); else s.create('note', { title: arg, body: tag + '-' + i }); } catch (e) { failed++; }
}
process.stdout.write(String(failed));`;
const run = (vault, mode, arg, tag, n) => new Promise((res) => { let o = ''; const c = spawn(process.execPath, ['-e', CHILD, vault, mode, arg, tag, String(n)], { stdio: ['ignore', 'pipe', 'inherit'] }); c.stdout.on('data', (d) => { o += d; }); c.on('exit', () => res(Number(o) || 0)); });

(async () => {
  const v = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-rel-test-'));
  const s = new Store(v);
  const note = s.create('note', { title: 'Shared log', body: 'start' });

  // 4 processes × 25 appends to ONE note
  const failed = (await Promise.all([0, 1, 2, 3].map((p) => run(v, 'append', note.id, 'p' + p, 25)))).reduce((a, b) => a + b, 0);
  const body = new Store(v).get(note.id).body;
  assert.strictEqual(failed, 0, 'no write refused');
  assert.strictEqual((body.match(/^line p\d-\d+$/gm) || []).length, 100, 'all 100 lines present');
  ok('4 processes appending to one note at once lose nothing (was: most lines lost)');

  // same title created by 3 processes at once → 30 distinct notes
  await Promise.all([0, 1, 2].map((p) => run(v, 'create', 'Same title', 'c' + p, 10)));
  const same = new Store(v).list('note', {}).filter((r) => r.title === 'Same title');
  assert.strictEqual(same.length, 30, `30 distinct notes (got ${same.length})`);
  assert.strictEqual(new Set(same.map((r) => r.body.trim())).size, 30, 'none overwritten');
  ok('same-title notes created by several processes at once never overwrite each other');

  // atomic: no temp or lock files left behind, and a write never leaves a partial file
  const leftovers = []; (function w(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) w(p); else if (/\.(tmp|lock)$/.test(e.name)) leftovers.push(e.name); } })(path.join(v, 'notes'));
  assert.deepStrictEqual(leftovers, []);
  ok('writes go through a temp file + rename; no temp or lock files are left behind');

  // revision check: a stale whole-content replace is refused with a conflict, a fresh one works
  const s2 = new Store(v);
  const read = s2.get(note.id).meta.updated;
  await new Promise((r) => setTimeout(r, 15));
  new Store(v).update(note.id, { append: 'someone else edited' });
  assert.throws(() => s2.update(note.id, { body: 'my stale full replacement' }, { ifUpdated: read }), (e) => e.code === 'CONFLICT' && /changed/.test(e.message));
  assert.ok(new Store(v).get(note.id).body.includes('someone else edited'), 'the other edit survived');
  const now = new Store(v).get(note.id).meta.updated;
  assert.ok(s2.update(note.id, { body: 'merged replacement' }, { ifUpdated: now }));
  const upd = createMcp(new Store(v)).tools.find((t) => t.name === 'memory_update');
  assert.throws(() => upd.run({ id: note.id, content: 'x', if_updated: read }, { agent: 't' }), /Conflict/);
  ok('if_updated (store and memory_update): a stale replacement is refused as a conflict instead of overwriting');

  // a stale lock left by a crashed process doesn't block writes forever
  const lock = path.join(v, 'notes', '.shared-log.md.lock');
  fs.writeFileSync(lock, '99999'); const old = new Date(Date.now() - 60000); fs.utimesSync(lock, old, old);
  assert.ok(new Store(v).update(note.id, { append: 'after stale lock' }));
  ok('a lock left behind by a crashed process is cleared, so writes continue');

  // disk full (SIMULATED by injecting ENOSPC into the write): the error surfaces and the original note is intact
  {
    const target = new Store(v).create('note', { title: 'Disk full target', body: 'original content' });
    const file = path.join(v, target.id + '.md');
    const before = fs.readFileSync(file, 'utf8');
    const realWrite = fs.writeSync;
    fs.writeSync = (fd, data, ...rest) => { if (String(data).includes('new content that does not fit')) { const e = new Error('ENOSPC: no space left on device, write'); e.code = 'ENOSPC'; throw e; } return realWrite(fd, data, ...rest); };
    try { assert.throws(() => new Store(v).update(target.id, { body: 'new content that does not fit' }), /ENOSPC/); } finally { fs.writeSync = realWrite; }
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'original file unchanged');
    assert.ok(!fs.readdirSync(path.dirname(file)).some((f) => /\.tmp$|\.lock$/.test(f)), 'no temp or lock file left');
    ok('disk full (simulated): the save fails with a clear error and the original note is untouched');
  }

  // health: no off-PC copy and missing/damaged daily backups are reported
  {
    const doctor = require('../src/doctor');
    const deps = (conf) => ({ vault: v, store: new Store(v), conf: () => conf, runner: { available: async () => ({}) }, tunnel: { status: () => ({}) }, smart: { ss: { state: () => ({ targets: {} }) } }, claudeHooks: { status: () => ({ installed: true }) }, updater: { readPending: () => null } });
    const base = { agents: {}, connector: {}, smartsave: { enabled: false, targets: [] }, cloudSync: { enabled: false, remote: '' }, backups: { daily: true } };
    let d = await doctor.diagnose(deps(base));
    const get = (id) => d.checks.find((c) => c.id === id);
    assert.ok(get('backup-offsite') && !get('backup-offsite').ok && /off this computer/.test(get('backup-offsite').problem));
    assert.ok(!get('backup-daily').ok && /No daily backup/.test(get('backup-daily').problem));
    fs.mkdirSync(path.join(v, '.cortex', 'backups'), { recursive: true });
    fs.writeFileSync(path.join(v, '.cortex', 'backups', 'cortex-broken.zip'), 'not a zip');
    d = await doctor.diagnose(deps(base));
    assert.ok(/damaged/.test(get('backup-daily').problem));
    const zip = Buffer.concat([Buffer.from('PK\x03\x04dummy'), Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]);
    const brokenF = path.join(v, '.cortex', 'backups', 'cortex-broken.zip'); const older = new Date(Date.now() - 3600e3); fs.utimesSync(brokenF, older, older); // newest must be the good one
    fs.writeFileSync(path.join(v, '.cortex', 'backups', 'cortex-good.zip'), zip);
    d = await doctor.diagnose(deps({ ...base, cloudSync: { enabled: true, remote: 'git@example:me/vault.git' } }));
    assert.ok(get('backup-daily').ok && get('backup-offsite').ok, JSON.stringify(d.checks.filter((c) => /backup/.test(c.id))));
    d = await doctor.diagnose(deps({ ...base, smartsave: { enabled: true, targets: [{ id: 't', type: 'folder' }] } }));
    assert.ok(!get('backup-offsite').ok, 'SmartSave (project code folders) does not count as a copy of the vault');
    ok('health check reports "nothing backed up off this computer" and missing, old or damaged daily backups');
  }

  // encrypted off-PC copy of the vault: settings/keys excluded, verified, restores byte-for-byte, wrong key refused
  {
    const backup = require('../src/backup');
    const sv = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-off-src-'));
    const ss = new Store(sv); ss.create('project', { title: 'Shop' });
    const n1 = ss.create('note', { title: 'Deploy rules', body: 'Fridays 10:00, roll back with make rollback.', project: 'shop' });
    fs.mkdirSync(path.join(sv, '.cortex'), { recursive: true });
    fs.writeFileSync(path.join(sv, '.cortex', 'settings.json'), JSON.stringify({ remote: { token: 'SECRET-PAIRING-TOKEN-123' } }));
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-off-dst-'));
    const st = backup.offsiteCopy(sv, folder);
    assert.ok(st.ok, JSON.stringify(st));
    const cxb = path.join(folder, st.file);
    const raw = fs.readFileSync(cxb);
    assert.ok(!raw.includes(Buffer.from('Fridays 10:00')) && !raw.includes(Buffer.from('SECRET-PAIRING')), 'encrypted: no plain text in the copy');
    const key = backup.vaultKey(sv);
    const dest = path.join(os.tmpdir(), 'cortex-off-restore-' + Date.now());
    const r = backup.restoreOffsite(cxb, 'CSK1-' + key.toString('base64url'), dest);
    assert.ok(r.files >= 2);
    assert.strictEqual(fs.readFileSync(path.join(dest, n1.id + '.md'), 'utf8'), fs.readFileSync(path.join(sv, n1.id + '.md'), 'utf8'), 'restored byte-for-byte');
    assert.ok(!fs.existsSync(path.join(dest, '.cortex', 'settings.json')), 'settings and keys are never in the copy');
    assert.throws(() => backup.restoreOffsite(cxb, 'CSK1-' + Buffer.alloc(32, 7).toString('base64url'), dest + '-x'), /integrity check/);
    const bad = Buffer.from(raw); bad[bad.length - 5] ^= 0xff; fs.writeFileSync(cxb + '.bad', bad);
    assert.throws(() => backup.restoreOffsite(cxb + '.bad', key, dest + '-y'), /integrity check/);
    assert.throws(() => backup.restoreOffsite(cxb, key, dest), /empty folder/);
    for (const d2 of [sv, folder, dest]) fs.rmSync(d2, { recursive: true, force: true });
    ok('encrypted off-PC vault copy: no secrets, verified, restores byte-for-byte; wrong key or damaged file is refused');
  }

  {
    // another process rewrites a note within the same file-time tick: same mtime, different size -> must be noticed
    const v2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-rel-tick-')); const s2 = new Store(v2);
    const t = s2.create('task', { title: 'Tick', body: 'short' }); const f = s2.fileOf(t.id);
    const T = new Date(Math.floor(Date.now() / 1000) * 1000); fs.utimesSync(f, T, T); s2.scan(false); // cache holds time T
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('short', 'a much longer body written by another process'));
    fs.utimesSync(f, T, T); // same timestamp, as happens on Windows within one tick
    s2.scan(false);
    assert.ok(s2.get(t.id).body.includes('much longer'), 'same-mtime rewrite is picked up by scan');
    ok('a rewrite with the same file time (coarse Windows clock) is still noticed');
    fs.rmSync(v2, { recursive: true, force: true });
  }
  fs.rmSync(v, { recursive: true, force: true });
  console.log(`All ${passed} reliability checks passed.`);
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
