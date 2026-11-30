#!/usr/bin/env node
'use strict';
// Reliability check for Cortex's vault (brief A). Runs ONLY on throwaway vaults in the temp folder.
//   node experiments/reliability/check.js [--sizes 100,1000,3000] [--procs 4] [--appends 50]
// Reports: CRUD correctness with SHA-256 checksums, restart persistence, index rebuild, duplicate titles,
// p50/p95 latency per operation, concurrent multi-process appends (lost lines), and a crash mid-write.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ROOT = path.resolve(__dirname, '..', '..');
const { Store } = require(path.join(ROOT, 'src', 'store'));
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };

// child mode: append N lines to one note from a separate process
if (process.argv[2] === '--child') {
  const [, , , vault, id, tag, n] = process.argv;
  const s = new Store(vault);
  let failed = 0; let firstError = '';
  for (let i = 0; i < Number(n); i++) { try { s.scan(false); s.update(id, { append: `line ${tag}-${i}` }); } catch (e) { failed++; firstError = firstError || e.message; } }
  process.stdout.write(JSON.stringify({ failed, firstError }));
  process.exit(0);
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const pct = (a, p) => { const b = [...a].sort((x, y) => x - y); return +(b[Math.min(b.length - 1, Math.floor(p * b.length))] || 0).toFixed(2); };
const time = (fn) => { const t = process.hrtime.bigint(); const r = fn(); return [Number(process.hrtime.bigint() - t) / 1e6, r]; };
const tmpVault = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `cortex-rel-${n}-`));
const words = 'deploy rollback supervisor pairing phone tunnel mesh triangle scope route backup restore sync conflict revision journal lesson fetcher token budget'.split(' ');
const body = (i) => `## Note ${i}\n${Array.from({ length: 40 }, (_, k) => words[(i * 7 + k * 3) % words.length]).join(' ')} unique-${i}-${crypto.randomBytes(3).toString('hex')}`;

const report = { date: new Date().toISOString(), node: process.version, platform: process.platform, sizes: [], concurrency: null, crash: null, duplicates: null };

(async () => {
  for (const n of String(arg('sizes', '100,1000,3000')).split(',').map(Number)) {
    const v = tmpVault(n); const s = new Store(v); s.create('project', { title: 'Rel' });
    const lat = { create: [], get: [], search: [], update: [], delete: [] };
    const want = new Map();
    for (let i = 0; i < n; i++) { const b = body(i); const [ms, r] = time(() => s.create('note', { title: `Rel note ${i}`, body: b, project: 'rel' })); lat.create.push(ms); want.set(r.id, b); }
    const ids = [...want.keys()];
    let readOk = 0;
    for (let i = 0; i < Math.min(300, n); i++) { const id = ids[(i * 37) % n]; const [ms, r] = time(() => s.get(id)); lat.get.push(ms); if (r && sha(r.body.trim()) === sha(want.get(id).trim())) readOk++; }
    let searchOk = 0;
    for (let i = 0; i < 50; i++) { const id = ids[(i * 53) % n]; const uniq = want.get(id).match(/unique-\S+/)[0]; const [ms, h] = time(() => s.search(uniq, { kind: 'note', limit: 5 })); lat.search.push(ms); if (h[0] && h[0].rec.id === id) searchOk++; }
    for (let i = 0; i < Math.min(200, n); i++) { const id = ids[(i * 41) % n]; const b2 = want.get(id) + `\nedited ${i}`; const [ms] = time(() => s.update(id, { body: b2 })); lat.update.push(ms); want.set(id, b2); }
    const del = ids.slice(0, Math.min(50, Math.floor(n / 10)));
    for (const id of del) { const [ms] = time(() => s.remove(id)); lat.delete.push(ms); want.delete(id); }
    // restart: a new process-like Store on the same folder must see exactly the same notes and bytes
    const [restartMs, s2] = time(() => new Store(v));
    let persisted = 0; let mismatched = 0; let resurrected = 0;
    for (const [id, b] of want) { const r = s2.get(id); if (r && sha(r.body.trim()) === sha(b.trim())) persisted++; else mismatched++; }
    for (const id of del) if (s2.get(id)) resurrected++;
    const leftoverTmp = []; (function w(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) w(p); else if (/\.tmp$/.test(e.name)) leftoverTmp.push(p); } })(path.join(v, 'notes'));
    report.sizes.push({ notes: n, read_ok: `${readOk}/${lat.get.length}`, search_finds_unique: `${searchOk}/${lat.search.length}`, after_restart: { persisted, mismatched, deleted_came_back: resurrected, load_ms: +restartMs.toFixed(1) }, leftover_temp_files: leftoverTmp.length,
      ms_p50_p95: Object.fromEntries(Object.entries(lat).map(([k, a]) => [k, [pct(a, 0.5), pct(a, 0.95)]])) });
    fs.rmSync(v, { recursive: true, force: true });
  }

  // duplicates: the same title twice must give two notes, neither overwriting the other
  { const v = tmpVault('dup'); const s = new Store(v); const a = s.create('note', { title: 'Same title', body: 'first' }); const b = s.create('note', { title: 'Same title', body: 'second' });
    const s2 = new Store(v); report.duplicates = { distinct_ids: a.id !== b.id, both_kept: s2.get(a.id)?.body.trim() === 'first' && s2.get(b.id)?.body.trim() === 'second' }; fs.rmSync(v, { recursive: true, force: true }); }

  // concurrency: P processes append K lines each to ONE note at the same time
  { const P = Number(arg('procs', 4)); const K = Number(arg('appends', 50)); const v = tmpVault('conc'); const s = new Store(v); const note = s.create('note', { title: 'Shared', body: 'start' });
    const t0 = Date.now();
    const outs = await Promise.all(Array.from({ length: P }, (_, p) => new Promise((res) => { let o = ''; const c = spawn(process.execPath, [__filename, '--child', v, note.id, 'p' + p, String(K)], { stdio: ['ignore', 'pipe', 'ignore'] }); c.stdout.on('data', (d) => { o += d; }); c.on('exit', () => { try { res(JSON.parse(o)); } catch { res({ failed: K, firstError: 'child crashed' }); } }); })));
    const final = new Store(v).get(note.id).body;
    const got = (final.match(/^line p\d+-\d+$/gm) || []).length;
    const refused = outs.reduce((a, o) => a + o.failed, 0);
    report.concurrency = { processes: P, appends_each: K, expected_lines: P * K, found_lines: got, refused_with_error: refused, lost_silently: P * K - got - refused, first_error: (outs.find((o) => o.firstError) || {}).firstError, seconds: (Date.now() - t0) / 1000 };
    fs.rmSync(v, { recursive: true, force: true }); }

  // crash: kill a writer mid-loop; every note must still parse (old or new content, never half)
  { const v = tmpVault('crash'); const s = new Store(v); const note = s.create('note', { title: 'Crash target', body: 'x'.repeat(200000) });
    const c = spawn(process.execPath, [__filename, '--child', v, note.id, 'k', '100000'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 1500)); c.kill('SIGKILL'); await new Promise((r) => c.on('exit', r));
    const raw = fs.readFileSync(path.join(v, note.id + '.md'), 'utf8');
    const s2 = new Store(v); const r = s2.get(note.id);
    report.crash = { killed_after_ms: 1500, note_readable: !!r, frontmatter_intact: raw.startsWith('---') && /\n---\n/.test(raw), body_starts_ok: !!r && r.body.includes('x'.repeat(1000)), file_bytes: raw.length };
    fs.rmSync(v, { recursive: true, force: true }); }

  console.log(JSON.stringify(report, null, 2));
})();
