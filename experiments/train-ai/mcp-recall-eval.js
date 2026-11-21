#!/usr/bin/env node
'use strict';
// Free (no AI) evaluation of what agents get through MCP: cortex_start(goal).relevant_memories and the top
// memory_search hits, on the same labeled questions as recall-eval.js (not the Train AI suite's tasks).
//   node experiments/train-ai/mcp-recall-eval.js --vault <snapshot dir>
const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.resolve(__dirname, '..', '..');
const { Store } = require(path.join(ROOT, 'src', 'store'));
const { createMcp } = require(path.join(ROOT, 'src', 'mcp'));
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const POS = require('./recall-eval-cases').POS;

(async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-eval-'));
  fs.cpSync(arg('vault'), vault, { recursive: true });
  const store = new Store(vault);
  const mcp = createMcp(store);
  const tool = (n) => mcp.tools.find((t) => t.name === n);
  let start1 = 0; let start4 = 0; let search1 = 0; let search3 = 0; let chars = 0;
  const rows = [];
  for (const [project, q, want] of POS) {
    const s = tool('cortex_start').run({ goal: q, project }, { agent: 'eval', sessionId: 'e-' + Math.random() });
    const rel = (Array.isArray(s.relevant_memories) ? s.relevant_memories : []).map((r) => r.id);
    const h = (await tool('memory_search').run({ query: q, project }, { agent: 'eval', sessionId: 'e2' })).map((x) => x.id);
    const a1 = want.includes(rel[0]); const a4 = rel.some((r) => want.includes(r));
    const b1 = want.includes(h[0]); const b3 = h.slice(0, 3).some((r) => want.includes(r));
    start1 += a1; start4 += a4; search1 += b1; search3 += b3; chars += JSON.stringify(s.relevant_memories || '').length;
    rows.push(`${a1 ? 1 : a4 ? 4 : '-'} ${b1 ? 1 : b3 ? 3 : '-'} | ${q}`);
  }
  if (!process.argv.includes('--quiet')) console.log('start search | question\n' + rows.join('\n'));
  console.log(JSON.stringify({ cortex_start_top1: `${start1}/${POS.length}`, cortex_start_top4: `${start4}/${POS.length}`, search_top1: `${search1}/${POS.length}`, search_top3: `${search3}/${POS.length}`, avg_relevant_chars: Math.round(chars / POS.length) }));
  fs.rmSync(vault, { recursive: true, force: true });
})();
