'use strict';
// Performance helpers (2.6.0). Everything here is a pure cache with explicit invalidation; nothing changes results.
//  tokenized(rec, tokenize)  per-record token frequency cache for Store.search. Keyed by the record object and
//                            validated against title/tags/body, so an in-place edit (Store mutates records) can
//                            never serve stale tokens.
//  throttledScan(store, ms)  Store.scan() walks and stats every vault file (~60 ms at 2,300 files), and every MCP
//                            tool call used to do it. A burst of calls now shares one scan per `ms`. Writes made in
//                            this process update the index directly, and Store.get() already rescans on a miss, so
//                            only an out-of-process edit made within `ms` of the previous call can be seen late.
const cache = new WeakMap(); // rec -> { title, tags, body, tf, len }

function tokenized(rec, tokenize) {
  const tags = rec.allTags.join(' ');
  const c = cache.get(rec);
  if (c && c.title === rec.title && c.tags === tags && c.body === rec.body) return c;
  const tf = new Map();
  const add = (arr, w) => { for (const t of arr) tf.set(t, (tf.get(t) || 0) + w); };
  const title = tokenize(rec.title); const tg = tokenize(tags); const body = tokenize(rec.body);
  add(title, 3); add(tg, 2); add(body, 1);
  const out = { title: rec.title, tags, body: rec.body, tf, len: title.length * 3 + tg.length * 2 + body.length };
  cache.set(rec, out);
  return out;
}

const lastScan = new WeakMap(); // store -> ms
function throttledScan(store, ms = 250, nowFn = Date.now) {
  const t = nowFn(); const last = lastScan.get(store) || 0;
  if (t - last < ms) return false;
  lastScan.set(store, t);
  return store.scan(false);
}
/** Forget the throttle (tests, or after an out-of-band write the caller knows about). */
function resetScanThrottle(store) { lastScan.delete(store); }

module.exports = { tokenized, throttledScan, resetScanThrottle };

/**
 * Agent-facing compression for list results (task_list, memory_list, project_list, ...): drops keys whose value is
 * an empty array, an empty string or null, which cost tokens but carry no fact (a missing key reads as "none").
 * Only rows of a top-level array are touched, so documented always-present fields of object replies are kept.
 */
function squeezeRows(out) {
  if (!Array.isArray(out) || !out.length || !out.every((r) => r && typeof r === 'object' && !Array.isArray(r))) return out;
  return out.map((r) => {
    const o = {};
    for (const [k, v] of Object.entries(r)) {
      if (v === null || v === '' || (Array.isArray(v) && v.length === 0)) continue;
      o[k] = v;
    }
    return o;
  });
}
module.exports.squeezeRows = squeezeRows;
