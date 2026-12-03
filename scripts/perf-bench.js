#!/usr/bin/env node
'use strict';
// Reusable performance bench on a SYNTHETIC temp vault (never the live vault).
//   node scripts/perf-bench.js [--notes 2000] [--tasks 300] [--iters 30] [--out file.json] [--no-http]
// Prints a JSON report: per hot path p50/p95 latency (ms), payload bytes and ~tokens (bytes/4), plus RSS and CPU.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i >= 0 ? process.argv[i + 1] : d; };
const NOTES = +arg('notes', 2000); const TASKS = +arg('tasks', 300); const ITERS = +arg('iters', 30);
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-perf-'));
process.env.USERPROFILE = path.join(tmp, 'home'); process.env.HOME = process.env.USERPROFILE;
const vault = path.join(tmp, 'vault');

const WORDS = 'deploy checkout stripe webhook retry queue cache index latency memory vector schema migration auth token session render dashboard lesson agent task benchmark rollback proposal sandbox backup restore sync device project note search ranking passage context journal prompt model routing failure fix'.split(' ');
let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const pick = (n) => Array.from({ length: n }, () => WORDS[Math.floor(rnd() * WORDS.length)]).join(' ');
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const r2 = (x) => Math.round(x * 100) / 100;

function seedVault(Store) {
  const store = new Store(vault);
  for (let p = 0; p < 5; p++) store.create('project', { title: 'Perf Project ' + p, folder: path.join(tmp, 'f' + p) });
  for (let i = 0; i < NOTES; i++) store.create('note', { title: `Note ${i} ${pick(3)}`, project: i % 3 === 0 ? undefined : 'perf-project-' + (i % 5), tags: [WORDS[i % WORDS.length]], body: `# ${pick(4)}\n\n` + Array.from({ length: 6 }, () => pick(25) + '.').join('\n\n') });
  for (let i = 0; i < TASKS; i++) store.create('task', { title: `Task ${i} ${pick(4)}`, project: 'perf-project-' + (i % 5), status: ['todo', 'doing', 'done', 'blocked'][i % 4], priority: ['low', 'medium', 'high'][i % 3], body: pick(30) });
  return store;
}

async function timeit(name, fn, iters = ITERS) {
  const lat = []; let bytes = 0;
  const c0 = process.cpuUsage();
  for (let i = 0; i < iters; i++) {
    const t = process.hrtime.bigint();
    const out = await fn(i);
    lat.push(Number(process.hrtime.bigint() - t) / 1e6);
    if (i === 0) bytes = typeof out === 'string' ? Buffer.byteLength(out) : out == null ? 0 : Buffer.byteLength(JSON.stringify(out));
  }
  const c = process.cpuUsage(c0);
  return { name, iters, p50_ms: r2(pct(lat, 0.5)), p95_ms: r2(pct(lat, 0.95)), max_ms: r2(Math.max(...lat)), payload_bytes: bytes, approx_tokens: Math.round(bytes / 4), cpu_ms: r2((c.user + c.system) / 1000) };
}

const get = (port, p) => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: p }, (res) => { const b = []; res.on('data', (d) => b.push(d)); res.on('end', () => resolve(Buffer.concat(b).toString())); }).on('error', reject));

(async () => {
  const { Store } = require(path.join(ROOT, 'src', 'store.js'));
  const { createMcp } = require(path.join(ROOT, 'src', 'mcp.js'));
  const t0 = Date.now(); const seeded = seedVault(Store); const seedMs = Date.now() - t0;
  if (seeded.timer) clearInterval(seeded.timer);
  const results = [];
  // cold load of an existing vault
  const l = process.hrtime.bigint(); const store = new Store(vault); const loadMs = Number(process.hrtime.bigint() - l) / 1e6;
  results.push({ name: 'store.load (cold, whole vault)', iters: 1, p50_ms: r2(loadMs), p95_ms: r2(loadMs), payload_bytes: 0, approx_tokens: 0 });
  const queries = ['deploy checkout', 'stripe webhook retry', 'latency cache index', 'rollback proposal sandbox', 'agent routing failure fix'];
  results.push(await timeit('store.scan (nothing changed)', () => store.scan(false)));
  results.push(await timeit('store.list(note)', () => store.list('note').length));
  results.push(await timeit('store.list(task, open)', () => store.list('task', { open: true, limit: 30 }).length));
  results.push(await timeit('store.search (BM25, all kinds)', (i) => store.search(queries[i % queries.length], { limit: 20 }).map((h) => h.rec.id)));
  const mcp = createMcp(store); const session = { transport: 'http', local: true, agent: 'perf-bench' };
  let id = 0;
  const tool = async (name, args) => { const r = await mcp.handle({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }, session); return r.result.content[0].text; };
  results.push(await timeit('mcp cortex_start (project)', () => tool('cortex_start', { project: 'perf-project-1' })));
  results.push(await timeit('mcp cortex_start (project+goal)', (i) => tool('cortex_start', { project: 'perf-project-1', goal: queries[i % queries.length] })));
  results.push(await timeit('mcp project_brief', () => tool('project_brief', { project: 'perf-project-1' })));
  results.push(await timeit('mcp memory_search', (i) => tool('memory_search', { query: queries[i % queries.length] })));
  results.push(await timeit('mcp task_list', () => tool('task_list', { project: 'perf-project-2' })));
  results.push(await timeit('mcp tools/list', async () => JSON.stringify((await mcp.handle({ jsonrpc: '2.0', id: ++id, method: 'tools/list' }, session)).result)));
  let server = null;
  if (!process.argv.includes('--no-http')) {
    try {
      const { startServer } = require(path.join(ROOT, 'src', 'server.js'));
      const port = 21000 + Math.floor(Math.random() * 2000);
      server = await startServer({ store, port, host: '127.0.0.1' });
      for (const ep of ['/api/state', '/api/search?q=deploy%20checkout', '/api/graph', '/api/activity', '/api/health', '/api/intel']) results.push(await timeit('http GET ' + ep.split('?')[0], () => get(port, ep), Math.min(ITERS, 15)));
    } catch (e) { results.push({ name: 'http (skipped)', error: e.message }); }
  }
  const mem = process.memoryUsage(); const cpu = process.cpuUsage();
  const report = { when: new Date().toISOString(), node: process.version, platform: process.platform, dataset: { notes: NOTES, tasks: TASKS, projects: 5, seedMs }, results, rss_mb: r2(mem.rss / 1048576), heap_used_mb: r2(mem.heapUsed / 1048576), process_cpu_ms: r2((cpu.user + cpu.system) / 1000) };
  const out = JSON.stringify(report, null, 1);
  if (arg('out')) fs.writeFileSync(arg('out'), out);
  console.log(out);
  if (store.timer) clearInterval(store.timer);
  if (server) server.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* temp */ }
  setTimeout(() => process.exit(0), 100).unref();
})().catch((e) => { console.error(e); process.exit(1); });
