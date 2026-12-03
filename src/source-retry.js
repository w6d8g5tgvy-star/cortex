'use strict';
// Source acquisition robustness for Fetcher: retry transient failures with exponential backoff + jitter, and turn every
// failure into a clear per-source error record instead of a crash. Free (no AI, no dependencies).

const PERMANENT = /\b(not a valid link|only http\(s\)|passwords are not allowed|private|404|403|401|410|unavailable|not installed|private video|removed|copyright|sign in)\b/i;

/** Is this error worth retrying? Network blips, timeouts, 429/5xx, yes; bad links and missing pages, no. */
function isTransient(err) {
  const m = String((err && err.message) || err || '');
  if (PERMANENT.test(m)) return false;
  return /timed? ?out|timeout|etimedout|econnreset|econnrefused|enotfound|eai_again|socket hang up|network|429|too many|rate.?limit|5\d\d\b|temporar|try again|reset|aborted/i.test(m);
}

/** Short stable category for an error message. */
function classify(err) {
  const m = String((err && err.message) || err || '');
  if (/timed? ?out|timeout|etimedout/i.test(m)) return 'timeout';
  if (/429|too many|rate.?limit/i.test(m)) return 'rate_limited';
  if (/enotfound|eai_again|econnre|socket hang up|network/i.test(m)) return 'network';
  if (/not installed|enoent/i.test(m)) return 'tool_missing';
  if (/404|410|unavailable|removed|private/i.test(m)) return 'gone';
  if (/403|401|sign in|passwords/i.test(m)) return 'blocked';
  if (/not a valid|only http/i.test(m)) return 'bad_link';
  if (/empty|nothing|no .*found/i.test(m)) return 'empty';
  return 'error';
}

/**
 * Run `fn(attempt)`; on a transient error wait base*2^n (+jitter) and try again, up to `retries` extra times.
 * → value of fn. On final failure throws an Error carrying `.attempts` and `.kind`.
 * `sleep` is injectable so tests run instantly.
 */
async function withRetry(fn, { retries = 2, base = 500, max = 8000, jitter = 0.25, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), isRetryable = isTransient, rand = Math.random } = {}) {
  let attempt = 0;
  for (;;) {
    attempt++;
    try { return await fn(attempt); } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      if (attempt > retries || !isRetryable(err)) { err.attempts = attempt; err.kind = classify(err); throw err; }
      const wait = Math.min(max, base * 2 ** (attempt - 1));
      await sleep(Math.round(wait * (1 + jitter * (rand() * 2 - 1))));
    }
  }
}

/** A clear per-source error record: { source, ok:false, kind, error, attempts, at }. Never throws. */
function errorRecord(source, err) {
  return { source: String(source || ''), ok: false, kind: (err && err.kind) || classify(err), error: String((err && err.message) || err || 'unknown error').slice(0, 300), attempts: (err && err.attempts) || 1, at: new Date().toISOString() };
}

/** Try `fn` for one source: → { ok:true, value, attempts } or an error record. Empty results (null/''/[]) count as a failure of kind "empty". */
async function acquire(source, fn, opts = {}) {
  let attempts = 0;
  try {
    const value = await withRetry((a) => { attempts = a; return fn(a); }, opts);
    const empty = value == null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);
    if (empty && !opts.allowEmpty) return errorRecord(source, Object.assign(new Error('source returned nothing'), { kind: 'empty', attempts }));
    return { source: String(source || ''), ok: true, value, attempts };
  } catch (e) { return errorRecord(source, e); }
}

module.exports = { isTransient, classify, withRetry, errorRecord, acquire };
