'use strict';
// node scripts/perf-summary.js before.json [after.json] : compact table (p50/p95 ms, ~tokens, cpu ms).
const [a, b] = process.argv.slice(2).map((f) => f && JSON.parse(require('fs').readFileSync(f, 'utf8')));
const m = b && new Map(b.results.map((x) => [x.name, x]));
for (const x of a.results) { const y = m && m.get(x.name); console.log(x.name.padEnd(38), String(x.p50_ms).padStart(8), String(x.p95_ms).padStart(8), String(x.approx_tokens).padStart(7), (x.error || ''), y ? `-> p50 ${y.p50_ms} p95 ${y.p95_ms} tok ${y.approx_tokens}` : ''); }
console.log('rss_mb', a.rss_mb, b ? '-> ' + b.rss_mb : '', 'cpu_ms', a.process_cpu_ms, b ? '-> ' + b.process_cpu_ms : '');
