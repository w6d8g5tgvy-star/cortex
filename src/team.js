'use strict';
// Autonomous AI team supervisor (deterministic core). A "team run" executes an APPROVED plan: tasks with
// dependencies for one project, handed to 1-5 worker slots. This file only PLANS and BOOKKEEPS: starting a real
// agent is the injected `launch` function (tests use a fake; real launching stays behind the approval flow).
//  - Assignment reuses orchestra claims (by SESSION, atomic via the task note's lock): slots are distinct sessions
//    (team-<run>-w1), so two slots with the same agent name never get the same task.
//  - The run state lives in <vault>/.cortex/team/<runId>.json. Every operation takes a per-run cross-process lock,
//    re-reads the file, changes it and writes it atomically, so two processes ticking one run never double-launch,
//    and a restarted process simply continues from the file.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomic } = require('./store');
const orchestra = require('./orchestra');
const pause = require('./pause');
const planner = require('./planner');

const MAX_WORKERS = 5;
const MAX_RETRIES = 2;              // a failed task is retried twice (3 attempts), then blocked and escalated
const DEFAULT_LEASE_MS = 20 * 60e3; // no heartbeat for this long = slot offline

const dir = (vault) => path.join(vault, '.cortex', 'team');
const fileOf = (vault, id) => path.join(dir(vault), `${String(id).replace(/[^A-Za-z0-9_-]/g, '')}.json`);
const nowOf = (o) => (o && typeof o.now === 'function' ? o.now() : Date.now());
const iso = (ms) => new Date(ms).toISOString();
const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* no wait available */ } };

/** Per-run cross-process lock (exclusive-create file). A lock older than 30 s belongs to a crashed process. */
function withRunLock(vault, id, fn) {
  const lock = fileOf(vault, id) + '.lock';
  fs.mkdirSync(dir(vault), { recursive: true });
  const t0 = Date.now(); let wait = 2;
  for (;;) {
    try { const fd = fs.openSync(lock, 'wx'); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); break; } catch (e) {
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e; // Windows reports a lock being deleted as EPERM
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 30000) { fs.unlinkSync(lock); continue; } } catch { /* being deleted */ }
      if (Date.now() - t0 > 20000) throw new Error('The team run is busy (another process is working on it); try again');
      sleep(wait); wait = Math.min(25, wait * 2);
    }
  }
  try { return fn(); } finally { try { fs.unlinkSync(lock); } catch { /* gone */ } }
}
function load(vault, id) {
  try { return JSON.parse(fs.readFileSync(fileOf(vault, id), 'utf8')); } catch { throw new Error(`Unknown team run "${id}"`); }
}
const save = (vault, run) => { fs.mkdirSync(dir(vault), { recursive: true }); writeFileAtomic(fileOf(vault, run.id), JSON.stringify(run, null, 1)); };

/** Resolve each task's depends_on (indexes or titles) to indexes; reject unknown refs and cycles (see planner). */
const resolveDeps = (tasks) => planner.validateGraph(tasks);
const resolveRef = (plan, r) => { const k = String(r).trim(); const j = plan.findIndex((t) => String(t.title).trim() === k); const n = j >= 0 ? j : Number(k); if (!Number.isInteger(n) || n < 0 || n >= plan.length) throw new Error(`review_of "${r}" is not a task in this plan`); return n; };

/** Create the plan's tasks in the vault and the persisted run. A worker session (team-...) cannot create runs. */
function createRun(store, spec = {}) {
  if (/^team-/.test(String(spec.session || ''))) throw new Error('A team worker cannot create a team run (no recursive spawning).');
  if (!spec.project) throw new Error('project is required');
  const plan = Array.isArray(spec.tasks) ? spec.tasks : [];
  if (!plan.length) throw new Error('A team run needs an explicit plan: at least one task');
  const deps = resolveDeps(plan); // cycles/unknown refs fail first, with a clear error, before anything is created
  const reviewIdx = plan.map((t) => (t.review_of === undefined ? undefined : resolveRef(plan, t.review_of)));
  const auto = spec.workers === 'auto' ? planner.suggestWorkers(plan, { budget: spec.budget || {} }) : null;
  const workers = auto ? auto.workers : (spec.workers === undefined ? 1 : Number(spec.workers));
  if (!Number.isInteger(workers) || workers < 1 || workers > MAX_WORKERS) throw new Error(`workers must be 1-${MAX_WORKERS}`);
  const project = store.resolveProject(spec.project);
  const id = 'r' + crypto.randomBytes(4).toString('hex');
  // create in dependency order so each task's depends_on can hold real ids
  const ids = []; const placed = new Set(); const order = [];
  while (order.length < plan.length) for (let i = 0; i < plan.length; i++) if (!placed.has(i) && deps[i].every((d) => placed.has(d))) { placed.add(i); order.push(i); }
  for (const i of order) {
    const t = plan[i];
    const body = [t.description, t.acceptance ? `**Acceptance criteria:** ${[].concat(t.acceptance).join('; ')}` : '', t.scope ? `**File scope:** ${[].concat(t.scope).join(', ')}` : ''].filter(Boolean).join('\n\n');
    const rec = store.create('task', { title: String(t.title).trim(), project, priority: t.priority || 'medium', depends_on: deps[i].map((d) => ids[d]).join(', ') || undefined, team_run: id, role: planner.roleOf(t.role), ...(t.scope ? { scope: [].concat(t.scope).join(', ') } : {}), body });
    ids[i] = rec.id;
  }
  const b = spec.budget || {};
  const run = {
    id, project, agent: String(spec.agent || 'claude-code'), workers, lease_ms: Number(spec.leaseMs) > 0 ? Number(spec.leaseMs) : DEFAULT_LEASE_MS,
    budget: { maxRuns: Number(b.maxRuns) > 0 ? Number(b.maxRuns) : null, maxMinutes: Number(b.maxMinutes) > 0 ? Number(b.maxMinutes) : null },
    max_retries: Number.isInteger(spec.maxRetries) && spec.maxRetries >= 0 ? Math.min(spec.maxRetries, 10) : MAX_RETRIES,
    workers_reason: auto ? auto.reason : undefined,
    started: nowOf(spec), runs: 0, stopped: false, budget_exhausted: false, finished: false, needs_user: [],
    slots: Array.from({ length: workers }, (_, k) => ({ slot: `w${k + 1}`, session: `team-${id}-w${k + 1}`, task: null, last_beat: 0 })),
    tasks: ids.map((tid, i) => ({ id: tid, title: String(plan[i].title).trim(), deps: deps[i].map((d) => ids[d]), role: planner.roleOf(plan[i].role), status: 'queued', fails: 0, bad_slots: [], attempts: [], ...(reviewIdx[i] !== undefined ? { review_of: ids[reviewIdx[i]] } : {}) })),
  };
  save(store.vault, run);
  return { runId: id, tasks: run.tasks.map((t) => ({ id: t.id, title: t.title })), slots: run.slots.map((s) => s.session) };
}

const slotOfTask = (run, taskId) => run.slots.find((s) => s.task === taskId);
const byId = (run, id) => run.tasks.find((t) => t.id === id);
// ready = still queued and every dependency done (a blocked dependency holds its dependents; others continue)
const readyTasks = (run) => run.tasks.filter((t) => t.status === 'queued' && t.deps.every((d) => (byId(run, d) || {}).status === 'done'));
const builtBy = (run, id) => ((byId(run, id) || {}).attempts || []).map((a) => a.slot);
const unfinished = (run) => run.tasks.filter((t) => t.status !== 'done');
const finishCheck = (run) => { run.finished = !run.tasks.some((t) => t.status === 'running') && !readyTasks(run).length; };

/** Put a task back in the queue (or block + escalate after too many failures). Caller holds the lock. */
// Retrying on another worker cannot fix a missing permission (found in the first real benchmark: 4 tasks x 3 attempts
// all failed with "command needs approval"), so such failures go to the user at once instead of using up retries.
const NEEDS_PERMISSION = /\b(approval|permission|not allowed|denied)\b.*\b(command|bash|shell|tool|git|node|run)|\b(command|bash|shell|tool|git|node)\b.*\b(approval|permission|denied|not allowed)\b/i;
// The AI account ran out of usage ("You've hit your 5-hour limit", rate limits): every worker would fail the same way,
// so this is not the task's fault. Seen in the real benchmark: 12 instant failures blocked all 4 tasks. Instead the
// task goes back to the queue unchanged and the whole run waits (LIMIT_WAIT_MS), then tries again.
const USAGE_LIMIT = /hit your .{0,20}limit|usage limit|rate limit|limit reached|quota exceeded|overloaded|resets? (at )?\d{1,2}(:\d\d)?\s*(am|pm)/i;
const LIMIT_WAIT_MS = 30 * 60000;
function failTask(store, run, ts, slotName, why, at) {
  if (USAGE_LIMIT.test(String(why || ''))) {
    const s = run.slots.find((x) => x.slot === slotName); if (s && s.task === ts.id) s.task = null;
    ts.status = 'queued'; run.limit_until = Number(at) + LIMIT_WAIT_MS; run.limit_why = String(why).slice(0, 300);
    store.update(ts.id, { status: 'todo', assignee: null, owner_session: null, append: `**${iso(at).slice(0, 16).replace('T', ' ')} · Team run ${run.id}:** the AI account hit a usage limit (${String(why).slice(0, 160)}). Not counted as a failure; the run waits and tries again.` });
    return;
  }
  const maxRetries = run.max_retries === undefined ? MAX_RETRIES : run.max_retries;
  const s = run.slots.find((x) => x.slot === slotName); if (s && s.task === ts.id) s.task = null;
  ts.fails++; if (slotName && !ts.bad_slots.includes(slotName)) ts.bad_slots.push(slotName);
  const stamp = `**${iso(at).slice(0, 16).replace('T', ' ')} · Team run ${run.id}:**`;
  // assignee/owner_session are cleared so orchestra's lease logic (real clock) does not keep the dead owner "active"
  if (NEEDS_PERMISSION.test(String(why || ''))) ts.fails = Math.max(ts.fails, maxRetries + 1);
  if (ts.fails > maxRetries) {
    ts.status = 'blocked';
    run.needs_user.push({ taskId: ts.id, why: `Failed ${ts.fails} times (last: ${why}). Needs your decision.` });
    store.update(ts.id, { status: 'blocked', assignee: null, owner_session: null, append: `${stamp} failed ${ts.fails} times (${why}). Blocked: needs the user. Tasks that depend on it are held; the rest continue.` });
  } else {
    ts.status = 'queued';
    store.update(ts.id, { status: 'todo', assignee: null, owner_session: null, append: `${stamp} attempt ${ts.fails} failed (${why}). Will retry on another worker (${maxRetries + 1 - ts.fails} attempt(s) left).` });
  }
}

/** Plan and assign. With `launch` (function({task, slot, session})) it claims and launches; without it NOTHING is
 *  changed and the result lists what WOULD be launched (`wouldLaunch`). */
function tick(store, runId, opts = {}) {
  const vault = store.vault; const dry = typeof opts.launch !== 'function';
  const body = () => {
    const run = load(vault, runId); const at = nowOf(opts);
    store.scan(false);
    const out = { runId, launched: [], released: [], paused: false, stopped: !!run.stopped, budget_exhausted: !!run.budget_exhausted };
    if (run.stopped) return out;
    if (pause.get(vault)) { out.paused = true; return out; } // paused: start nothing, release nothing
    // a slot that went quiet is offline: its task goes back to the queue for another slot
    for (const s of run.slots) {
      if (!s.task || at - s.last_beat < run.lease_ms) continue;
      out.released.push({ taskId: s.task, slot: s.slot });
      if (!dry) failTask(store, run, byId(run, s.task), s.slot, `worker ${s.slot} sent no heartbeat for ${Math.round(run.lease_ms / 60000)} min`, at);
    }
    // restart safety: a task marked running that no slot holds (crash between two writes) goes back to the queue
    if (!dry) for (const t of run.tasks) if (t.status === 'running' && !slotOfTask(run, t.id)) failTask(store, run, t, (t.attempts[t.attempts.length - 1] || {}).slot, 'interrupted: no worker holds this task any more', at);
    const isSpent = (n) => n >= (run.budget.maxRuns || Infinity) || !!(run.budget.maxMinutes && at - run.started >= run.budget.maxMinutes * 60e3);
    if (run.limit_until && at < run.limit_until) { out.limited = { until: new Date(run.limit_until).toISOString(), why: run.limit_why }; if (!dry) save(vault, run); return out; }
    const want = []; let n = run.runs;
    for (const s of run.slots) {
      if (s.task && !out.released.some((r) => r.slot === s.slot)) continue; // busy
      if (isSpent(n)) break;
      const taken = new Set(want.map((w) => w.ts.id));
      const cand = readyTasks(run).filter((t) => !taken.has(t.id));
      // prefer a task this slot has not failed yet; with a single slot (or every slot failed it) retry anyway
      // an independent reviewer is never the slot that built the work (with one slot it runs as a separate -qa session)
      const okFor = (t) => !t.review_of || run.slots.length === 1 || !builtBy(run, t.review_of).includes(s.slot);
      const ts = cand.filter(okFor).find((t) => !t.bad_slots.includes(s.slot)) || cand.filter(okFor).find((t) => run.slots.every((x) => t.bad_slots.includes(x.slot)));
      if (!ts) continue;
      n++;
      if (dry) { want.push({ ts, s }); continue; }
      const session = ts.review_of && builtBy(run, ts.review_of).includes(s.slot) ? s.session + '-qa' : s.session; // reviewer never shares the builder's session
      try { orchestra.claim(store, ts.id, run.agent, session); } catch { n--; continue; } // someone else owns it
      ts.status = 'running'; s.task = ts.id; s.last_beat = at; ts.attempts.push({ slot: s.slot, session, at }); run.runs++;
      save(vault, run); // persisted BEFORE launching: a crash can lose a launch but never repeat one
      const t = store.get(ts.id);
      try { const lr = opts.launch({ task: { id: ts.id, title: ts.title, body: t ? t.body : '', project: run.project, role: ts.role || 'builder', tier: planner.tierOf(ts.role) }, slot: s.slot, session }); if (lr && lr.job) ts.attempts[ts.attempts.length - 1].job = lr.job; if (lr && lr.workspace) ts.workspace = lr.workspace; /* runner job id, used to notice a worker that exited silently */ out.launched.push({ taskId: ts.id, slot: s.slot, session, role: ts.role }); } catch (e) {
        // the computer is already running as many agents as allowed: undo this assignment and try on a later tick
        // (counting it as a failed attempt would block healthy tasks just because the machine was busy)
        if (e && e.code === 'BUSY') { s.task = null; ts.status = 'queued'; ts.attempts.pop(); run.runs--; store.update(ts.id, { status: 'todo', assignee: null, owner_session: null }); out.busy = true; break; }
        failTask(store, run, ts, s.slot, `launch failed: ${e.message}`, at);
      }
    }
    if (dry) { out.wouldLaunch = want.map((w) => ({ taskId: w.ts.id, title: w.ts.title, slot: w.s.slot, session: w.s.session })); return out; }
    // budget reached with work still queued: stop launching and say what is left
    if (!run.budget_exhausted && isSpent(run.runs) && run.tasks.some((t) => t.status === 'queued')) run.budget_exhausted = true;
    if (run.budget_exhausted) run.unfinished = unfinished(run).map((t) => ({ id: t.id, title: t.title, status: t.status }));
    out.budget_exhausted = !!run.budget_exhausted;
    finishCheck(run); save(vault, run);
    return out;
  };
  return dry ? body() : withRunLock(vault, runId, body);
}

/** A worker's result for its task. Failure re-queues (on a different slot when possible) up to 2 retries, then blocks. */
function report(store, runId, { taskId, ok, summary, now } = {}) {
  return withRunLock(store.vault, runId, () => {
    const run = load(store.vault, runId); const at = nowOf({ now }); store.scan(false);
    const ts = run.tasks.find((t) => t.id === taskId || t.title === taskId);
    if (!ts) throw new Error(`Task "${taskId}" is not part of run ${runId}`);
    const s = slotOfTask(run, ts.id);
    if (ts.status !== 'running' || !s) throw new Error(`"${ts.title}" is not running (status ${ts.status}); a report from a released worker is ignored.`);
    const note = String(summary || '').slice(0, 1000);
    if (ok) { ts.status = 'done'; s.task = null; store.update(ts.id, { status: 'done', append: `**Team run ${run.id}, ${s.slot}:** done. ${note}` }); }
    else failTask(store, run, ts, s.slot, note || 'worker reported failure', at);
    finishCheck(run); save(store.vault, run);
    return { taskId: ts.id, status: ts.status, fails: ts.fails, needs_user: run.needs_user };
  });
}

/** A worker is alive: renews its slot's lease. Tells the worker if the run was stopped or paused. */
function heartbeat(store, runId, slot, opts = {}) {
  return withRunLock(store.vault, runId, () => {
    const run = load(store.vault, runId);
    const s = run.slots.find((x) => x.slot === slot || x.session === slot);
    if (!s) throw new Error(`Unknown slot "${slot}"`);
    s.last_beat = nowOf(opts); save(store.vault, run);
    return { slot: s.slot, task: s.task, stopped: !!run.stopped, paused: !!pause.get(store.vault) };
  });
}

/** Emergency stop for this run: nothing is ever started again. Workers see `stopped` on their next heartbeat. */
function stopRun(store, runId) {
  return withRunLock(store.vault, runId, () => { const run = load(store.vault, runId); run.stopped = true; save(store.vault, run); return { runId, stopped: true }; });
}

function status(store, runId) {
  const run = load(store.vault, runId);
  const by = (st) => run.tasks.filter((t) => t.status === st).map((t) => ({ id: t.id, title: t.title, ...(slotOfTask(run, t.id) ? { slot: slotOfTask(run, t.id).slot } : {}), ...(t.fails ? { fails: t.fails } : {}) }));
  return {
    runId, project: run.project, stopped: !!run.stopped, paused: !!pause.get(store.vault), finished: !!run.finished, budget_exhausted: !!run.budget_exhausted,
    running: by('running'), queued: by('queued'), blocked: by('blocked'), done: by('done'), needs_user: run.needs_user,
    budget: { runs: run.runs, maxRuns: run.budget.maxRuns, minutes: Math.round((Date.now() - run.started) / 6000) / 10, maxMinutes: run.budget.maxMinutes, workers: run.workers },
    ...(run.unfinished ? { unfinished: run.unfinished } : {}),
  };
}

/** All runs (raw state) in the vault, newest first. */
function list(store) {
  let names = []; try { names = fs.readdirSync(dir(store.vault)); } catch { /* none yet */ }
  return names.filter((n) => n.endsWith('.json')).map((n) => { try { return JSON.parse(fs.readFileSync(path.join(dir(store.vault), n), 'utf8')); } catch { return null; } }).filter(Boolean).sort((a, b) => b.started - a.started);
}
/** Change a run's raw state under its lock (used by the launcher for approval; fn may mutate and returns a value). */
function update(store, runId, fn) {
  return withRunLock(store.vault, runId, () => { const run = load(store.vault, runId); const r = fn(run); save(store.vault, run); return r; });
}
const get = (store, runId) => load(store.vault, runId);

module.exports = { list, update, get, createRun, tick, report, heartbeat, stopRun, status, MAX_WORKERS, MAX_RETRIES };
