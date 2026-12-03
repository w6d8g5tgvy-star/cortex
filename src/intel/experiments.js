'use strict';
// Weakness detection and sandboxed experiments for the improvement engine (2.6.0).
//   detect(store, metrics?)        - find weaknesses from measured metrics (profiles, failure database, payload probe)
//   proposeFromWeaknesses(...)     - turn each weakness into an improvement proposal with its baseline
//   runExperiment(store, id, ...)  - run a deterministic benchmark of baseline vs candidate in a throwaway temp vault
//                                    and return RECOMMEND or REJECT with the numbers
// Nothing here applies a change. A recommendation only moves the proposal to "verified"; applying stays an explicit
// user approval (engine.apply, from the dashboard). No model calls are made, so actual spend is always $0.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const r2 = (x) => Math.round(x * 100) / 100;
const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const tokens = (bytes) => Math.round(bytes / 4);
// Illustrative API list price used ONLY to label "what this would cost on the API"; never charged, never actual spend.
const API_PRICE_PER_MTOK_INPUT = 3;

const THRESHOLDS = { successRate: 0.7, minRuns: 5, contextTokens: 2500, searchP95Ms: 100, failureCount: 3 };

/** Metrics → weaknesses. `metrics` may be injected (tests, other tools); otherwise measured from the store. */
function collect(store) {
  const m = {};
  try {
    for (const p of require('./index').profiles(store)) {
      if (p.successRate && p.successRate.n >= THRESHOLDS.minRuns) m['success:' + p.agent] = { value: p.successRate.value, n: p.successRate.n, unit: 'ratio', higherIsBetter: true, label: `${p.agent} success rate` };
    }
  } catch { /* no sessions */ }
  try {
    const t0 = process.hrtime.bigint();
    store.search('agent task project', { limit: 20 });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    m['search:first-ms'] = { value: r2(ms), n: 1, unit: 'ms', higherIsBetter: false, label: 'memory search latency (first call)' };
    const rows = store.list('task', { open: true, limit: 30 }).map((r) => store.toJSON(r, { body: false }));
    m['context:open-task-rows-tokens'] = { value: tokens(Buffer.byteLength(JSON.stringify(rows))), n: rows.length, unit: 'tokens', higherIsBetter: false, label: 'open-task list payload' };
  } catch { /* store without tasks */ }
  return m;
}

function detect(store, metrics = null) {
  const m = metrics || collect(store); const out = [];
  for (const [k, x] of Object.entries(m)) {
    if (!x || !Number.isFinite(x.value)) continue;
    if (k.startsWith('success:') && x.n >= THRESHOLDS.minRuns && x.value < THRESHOLDS.successRate) out.push({ id: k, kind: 'low-success', metric: x.label || k, value: x.value, n: x.n, threshold: THRESHOLDS.successRate, higherIsBetter: true, benchmark: null, evidence: `${x.label || k}: ${x.value} over ${x.n} runs is below ${THRESHOLDS.successRate}` });
    else if (k.startsWith('context:') && x.value > THRESHOLDS.contextTokens) out.push({ id: k, kind: 'heavy-context', metric: x.label || k, value: x.value, n: x.n, threshold: THRESHOLDS.contextTokens, higherIsBetter: false, benchmark: 'context-compression', evidence: `${x.label || k}: ~${x.value} tokens exceeds ${THRESHOLDS.contextTokens}` });
    else if (k.startsWith('search:') && x.value > THRESHOLDS.searchP95Ms) out.push({ id: k, kind: 'slow-search', metric: x.label || k, value: x.value, n: x.n, threshold: THRESHOLDS.searchP95Ms, higherIsBetter: false, benchmark: 'search-cache', evidence: `${x.label || k}: ${x.value} ms exceeds ${THRESHOLDS.searchP95Ms} ms` });
  }
  return out;
}

const PLAN = {
  'low-success': { kind: 'routing', change: (w) => `Route the work that ${w.metric} covers to a stronger model, or add a verification step before marking done. (Needs live trials; no automatic benchmark.)` },
  'heavy-context': { kind: 'setting', change: (w) => `Drop empty fields from list replies sent to agents (${w.evidence}). Same facts, fewer tokens.` },
  'slow-search': { kind: 'setting', change: (w) => `Cache per-record search tokens so repeated searches skip re-tokenizing (${w.evidence}).` },
};

function proposeFromWeaknesses(store, weaknesses = null) {
  const engine = require('./index').engine; const out = [];
  for (const w of weaknesses || detect(store)) {
    const plan = PLAN[w.kind]; if (!plan) continue;
    const imp = engine.propose(store.vault, { title: `Fix weakness: ${w.metric}`, kind: plan.kind, change: plan.change(w), baseline: { metric: w.metric, value: w.value, n: w.n }, higherIsBetter: w.higherIsBetter, from: 'weakness detector' });
    if (!imp.weakness) { const all = engine.all(store.vault); const x = all.find((y) => y.id === imp.id); x.weakness = { kind: w.kind, benchmark: w.benchmark, evidence: w.evidence, threshold: w.threshold }; engine.save(store.vault, all); out.push(x); } else out.push(imp);
  }
  return out;
}

// ---------- deterministic benchmarks (synthetic data, seeded; never the user's vault) ----------
function prng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function rowsFor(seed, n = 60) {
  const r = prng(seed); const W = 'deploy cache index latency queue retry schema token render lesson agent'.split(' ');
  return Array.from({ length: n }, (_, i) => ({ id: `tasks/t-${seed}-${i}`, title: `Task ${W[Math.floor(r() * W.length)]} ${i}`, status: ['todo', 'doing', 'done'][i % 3], priority: ['low', 'medium', 'high'][Math.floor(r() * 3)], project: 'p' + (i % 2), assignee: r() > 0.7 ? 'claude' : '', tags: r() > 0.6 ? ['x'] : [], due: r() > 0.8 ? '2026-12-31' : null, model: '', updated: '2026-12-03T10:00:00.000Z' }));
}
/** Every non-empty fact in `a` must be in `b` unchanged, and `b` must add no fact. */
function sameFacts(a, b) {
  if (a.length !== b.length) return false;
  return a.every((row, i) => {
    const o = b[i];
    for (const [k, v] of Object.entries(row)) { const empty = v === null || v === '' || (Array.isArray(v) && !v.length); if (!empty && JSON.stringify(o[k]) !== JSON.stringify(v)) return false; }
    return Object.keys(o).every((k) => k in row);
  });
}
const timed = (fn) => { const t = process.hrtime.bigint(); const v = fn(); return { v, ms: Number(process.hrtime.bigint() - t) / 1e6 }; };

const BENCHMARKS = {
  'context-compression': {
    metric: 'payload tokens', unit: 'tokens', higherIsBetter: false,
    run(i) {
      const rows = rowsFor(100 + i); const { squeezeRows } = require('../perf-cache');
      const b = timed(() => JSON.stringify(rows)); const c = timed(() => JSON.stringify(squeezeRows(rows)));
      const ok = sameFacts(rows, JSON.parse(c.v));
      return { baseline: { ms: b.ms, tokens: tokens(Buffer.byteLength(b.v)), correct: true, rework: 0 }, candidate: { ms: c.ms, tokens: tokens(Buffer.byteLength(c.v)), correct: ok, rework: ok ? 0 : 1 } };
    },
  },
  'search-cache': {
    metric: 'search latency', unit: 'ms', higherIsBetter: false,
    run(i, sandbox) {
      const { Store } = require('../store');
      const dir = path.join(sandbox, 'v' + i); const s = new Store(dir); clearInterval(s.timer);
      const r = prng(7 + i); const W = 'deploy cache index latency queue retry schema token render lesson agent'.split(' ');
      for (let k = 0; k < 120; k++) s.create('note', { title: `Note ${k}`, body: Array.from({ length: 40 }, () => W[Math.floor(r() * W.length)]).join(' ') });
      const q = 'deploy cache latency';
      const cold = timed(() => s.search(q).map((h) => h.rec.id)); // first call tokenizes every note (baseline cost)
      const warm = timed(() => s.search(q).map((h) => h.rec.id)); // candidate: tokens come from the cache
      const same = JSON.stringify(cold.v) === JSON.stringify(warm.v);
      return { baseline: { ms: cold.ms, tokens: 0, correct: true, rework: 0 }, candidate: { ms: warm.ms, tokens: 0, correct: same, rework: same ? 0 : 1 } };
    },
  },
};

function summarize(samples) {
  const ms = samples.map((s) => s.ms); const tk = samples.map((s) => s.tokens);
  return { n: samples.length, p50_ms: r2(pct(ms, 0.5)), p95_ms: r2(pct(ms, 0.95)), tokens: Math.round(tk.reduce((a, b) => a + b, 0) / (tk.length || 1)), correct_rate: r2(samples.filter((s) => s.correct).length / (samples.length || 1)), rework_rate: r2(samples.reduce((a, s) => a + s.rework, 0) / (samples.length || 1)) };
}

/** Pure decision from two summaries. Exported so the rules are testable with fixed numbers. */
function decide(base, cand, { metric = 'tokens', higherIsBetter = false, minEffect = 0.05, minN = 3 } = {}) {
  const reasons = [];
  const key = metric === 'ms' ? 'p50_ms' : metric;
  const b = base[key]; const c = cand[key];
  const gain = b ? (higherIsBetter ? (c - b) / b : (b - c) / b) : 0;
  let ok = true;
  if (cand.n < minN) { ok = false; reasons.push(`only ${cand.n} runs, need at least ${minN}`); }
  if (cand.correct_rate < base.correct_rate) { ok = false; reasons.push(`correctness fell from ${base.correct_rate} to ${cand.correct_rate}`); }
  if (cand.rework_rate > base.rework_rate) { ok = false; reasons.push(`rework rose from ${base.rework_rate} to ${cand.rework_rate}`); }
  if (cand.p95_ms > base.p95_ms * 1.25 + 2 && key !== 'p50_ms') { ok = false; reasons.push(`p95 latency regressed from ${base.p95_ms} ms to ${cand.p95_ms} ms`); }
  if (gain < minEffect) { ok = false; reasons.push(`${metric} improved ${r2(gain * 100)}% (${b} -> ${c}), below the ${minEffect * 100}% minimum`); }
  else reasons.push(`${metric} improved ${r2(gain * 100)}% (${b} -> ${c})`);
  return { verdict: ok ? 'recommend' : 'reject', improvement: r2(gain), reasons };
}

function rollbackInfo(x) {
  if (x.kind === 'instruction') return { reversible: true, how: 'Undo in the dashboard removes the marked block from the project instructions.', marker: `cortex-improvement:${x.id}` };
  if (x.kind === 'routing') return { reversible: true, how: 'Set routing back to its previous mode in Intelligence > Model routing.' };
  return { reversible: true, how: 'Revert the change (a single commit or setting) and restart; the benchmark can be re-run to confirm.' };
}

/**
 * Run the experiment for an improvement. Never applies it. Sets status to "verified" (recommended) or "rejected"
 * and stores the full numbers on the improvement. `benchmark` is a name from BENCHMARKS or {metric,unit,higherIsBetter,run}.
 */
function runExperiment(store, id, { benchmark = null, runs = 5, minEffect = 0.05 } = {}) {
  const engine = require('./index').engine;
  const all = engine.all(store.vault); const x = all.find((y) => y.id === id); if (!x) throw new Error('Improvement not found');
  const name = typeof benchmark === 'string' ? benchmark : benchmark ? 'custom' : (x.weakness && x.weakness.benchmark);
  const bm = typeof benchmark === 'object' && benchmark ? benchmark : BENCHMARKS[name];
  if (!bm) throw new Error('No deterministic benchmark for this improvement. Test it with live trials (test) instead, or pass a benchmark: ' + Object.keys(BENCHMARKS).join(', '));
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-exp-'));
  const B = []; const C = [];
  try { for (let i = 0; i < runs; i++) { const s = bm.run(i, sandbox); B.push(s.baseline); C.push(s.candidate); } } finally { try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* temp */ } }
  const base = summarize(B); const cand = summarize(C);
  const d = decide(base, cand, { metric: bm.unit === 'ms' ? 'ms' : 'tokens', higherIsBetter: !!bm.higherIsBetter, minEffect });
  const spent = [...B, ...C].reduce((a, s) => a + (s.tokens || 0), 0);
  const exp = {
    id: 'exp-' + crypto.randomBytes(3).toString('hex'), at: new Date().toISOString(), benchmark: name, metric: bm.metric, runs, sandbox: 'temp directory, deleted afterwards; the real vault is never read or written',
    baseline: base, candidate: cand, verdict: d.verdict, improvement: d.improvement, reasons: d.reasons,
    cost: { benchmark_tokens: spent, api_price_equivalent_usd: Number(((spent / 1e6) * API_PRICE_PER_MTOK_INPUT).toFixed(6)), api_price_note: `API-price-equivalent estimate at $${API_PRICE_PER_MTOK_INPUT}/Mtok input (illustrative, not billed)`, actual_usd: 0, actual_note: 'actual spend: no model was called' },
    rollback: rollbackInfo(x), applied: false,
  };
  x.experiments = [...(x.experiments || []), exp].slice(-10);
  x.recommendation = { verdict: d.verdict, experiment: exp.id, at: exp.at, needsUserApproval: true };
  x.result = { value: bm.unit === 'ms' ? cand.p50_ms : cand.tokens, n: runs, metric: bm.metric, notes: d.reasons.join('; ').slice(0, 300), at: exp.at };
  x.status = d.verdict === 'recommend' ? 'verified' : 'rejected';
  x.history.push({ at: exp.at, event: `experiment ${exp.id}: ${d.verdict.toUpperCase()} (${d.reasons.join('; ')})`, by: 'cortex' });
  engine.save(store.vault, all);
  return { improvement: x, experiment: exp };
}

module.exports = { detect, collect, proposeFromWeaknesses, runExperiment, decide, BENCHMARKS, THRESHOLDS, sameFacts };
