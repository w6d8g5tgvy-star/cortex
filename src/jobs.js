'use strict';
// Agent jobs: a request to run Claude Code or Codex on one of the user's computers ("local" = the computer running
// this Cortex, or a paired computer's device id). Requests from AI agents wait for the user's approval.
// Guards: allowlisted tools, duplicate prevention, a launch rate limit, and an audit trail in the activity log.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TOOLS = ['claude', 'codex'];
const ACTIVE = ['needs-approval', 'queued', 'running'];
const RATE = { max: 10, windowMs: 10 * 60 * 1000 };
const MAX_RETRIES = 2; // a failed job can be retried at most twice (bounded repair); each retry needs approval like a launch
const IDEM_WINDOW_MS = 24 * 3600 * 1000; // the same caller + idempotency key within 24 h returns the existing job
const STALE_MS = 10 * 60 * 1000; // a running job with no heartbeat for 10 minutes is reported as stale

const dir = (vault) => path.join(vault, '.cortex', 'jobs');
const fileOf = (vault, id) => path.join(dir(vault), String(id).replace(/[^\w-]/g, '') + '.json');

function save(vault, j) {
  fs.mkdirSync(dir(vault), { recursive: true });
  const f = fileOf(vault, j.id);
  fs.writeFileSync(f + '.tmp', JSON.stringify(j, null, 2));
  fs.renameSync(f + '.tmp', f);
  return j;
}
function get(vault, id) { try { return JSON.parse(fs.readFileSync(fileOf(vault, id), 'utf8')); } catch { return null; } }
function list(vault, { limit = 50 } = {}) {
  let names = [];
  try { names = fs.readdirSync(dir(vault)).filter((n) => n.endsWith('.json')); } catch { return []; }
  return names.map((n) => get(vault, n.slice(0, -5))).filter(Boolean).sort((a, b) => (a.created < b.created ? 1 : -1)).slice(0, limit);
}

/**
 * Create a job. `needsApproval` for requests from AI agents. Throws (with a plain reason) on bad input,
 * a duplicate of an active job, or too many launches in 10 minutes.
 */
/** The caller's job with this idempotency key from the last 24 hours, or null. Throws on a malformed key. */
function findIdem(vault, from, idempotencyKey) {
  if (idempotencyKey === undefined || idempotencyKey === null || idempotencyKey === '') return null;
  const k = String(idempotencyKey);
  if (!/^[\w.:-]{1,80}$/.test(k)) throw new Error('idempotency_key: 1-80 letters, digits, . : _ or -');
  return list(vault, { limit: 500 }).find((j) => j.idem === k && j.from === from && Date.now() - Date.parse(j.created) < IDEM_WINDOW_MS) || null;
}

function create(vault, { device = 'local', deviceName, tool = 'claude', model, prompt, project, task, from = 'you', needsApproval = false, restore, idempotencyKey, maxMinutes, retryOf, attempt, grant }) {
  if (idempotencyKey !== undefined && idempotencyKey !== null && idempotencyKey !== '') {
    const prev = findIdem(vault, from, idempotencyKey);
    if (prev) return { ...prev, reused: true };
    idempotencyKey = String(idempotencyKey);
  } else idempotencyKey = undefined;
  if (maxMinutes !== undefined && maxMinutes !== null && maxMinutes !== '') {
    maxMinutes = Number(maxMinutes);
    if (!Number.isFinite(maxMinutes) || maxMinutes < 1 || maxMinutes > 600) throw new Error('max_minutes must be between 1 and 600');
    maxMinutes = Math.round(maxMinutes);
  } else maxMinutes = undefined;
  if (!TOOLS.includes(tool)) throw new Error(`Unknown agent tool "${tool}". Use claude or codex.`);
  prompt = String(prompt || '').trim().slice(0, 8000);
  if (!prompt && !task) throw new Error('Say what the agent should do');
  if (model && !/^[\w.:\-[\]]{1,60}$/.test(String(model))) throw new Error('Invalid model name');
  if (!/^(local|dev-[a-f0-9]{10})$/.test(device)) throw new Error('Unknown computer');
  const all = list(vault, { limit: 500 });
  const now = Date.now();
  const recent = all.filter((j) => now - Date.parse(j.created) < RATE.windowMs && j.status !== 'rejected');
  if (recent.length >= RATE.max) throw new Error(`Too many agent launches (${RATE.max} in 10 minutes). Wait a few minutes.`);
  const key = `${device}|${tool}|${project || ''}|${task || ''}|${prompt.toLowerCase().replace(/\s+/g, ' ')}`;
  const dup = all.find((j) => ACTIVE.includes(j.status) && j.key === key);
  if (dup) { const e = new Error(`The same job is already ${dup.status === 'needs-approval' ? 'waiting for approval' : dup.status} (${dup.id}).`); e.code = 'DUPLICATE'; e.job = dup; throw e; }
  const j = {
    id: 'job-' + crypto.randomBytes(5).toString('hex'), key, device, deviceName: deviceName || (device === 'local' ? 'This computer' : device),
    tool, model: model || undefined, prompt, project: project || undefined, task: task || undefined, from, restore: restore || undefined,
    idem: idempotencyKey, maxMinutes, retryOf: retryOf || undefined, attempt: attempt || 1, grant: grant || undefined,
    status: needsApproval ? 'needs-approval' : 'queued', step: needsApproval ? `Waiting for your OK (asked by ${from})` : 'Queued',
    created: new Date().toISOString(),
  };
  save(vault, j);
  if (needsApproval) { try { require('./notify').add(vault, { kind: 'approval', title: `${from} wants to start ${tool === 'codex' ? 'Codex' : 'Claude Code'} on ${j.deviceName}`, body: prompt.slice(0, 200), ref: j.id, project }); } catch { /* optional */ } }
  return j;
}

function patch(vault, id, p) { const j = get(vault, id); if (!j) throw new Error('Job not found'); Object.assign(j, p, { updated: new Date().toISOString() }); return save(vault, j); }
function approve(vault, id) { const j = get(vault, id); if (!j) throw new Error('Job not found'); if (j.status !== 'needs-approval') return j; return patch(vault, id, { status: 'queued', step: 'Approved: queued', approvedAt: new Date().toISOString() }); }
function reject(vault, id) { const j = get(vault, id); if (!j) throw new Error('Job not found'); if (j.status !== 'needs-approval') return j; return patch(vault, id, { status: 'rejected', step: 'Declined by you' }); }
function requestStop(vault, id) {
  const j = get(vault, id); if (!j) throw new Error('Job not found');
  if (j.status === 'queued' || j.status === 'needs-approval') return patch(vault, id, { status: 'stopped', step: 'Cancelled by you' });
  if (j.status === 'running') return patch(vault, id, { stopRequested: true, step: 'Stopping…' });
  return j;
}

/** A paired computer asks for its next job: the oldest queued job for it, marked running. */
function claimNext(vault, deviceId) {
  const j = list(vault, { limit: 500 }).filter((x) => x.device === deviceId && x.status === 'queued').sort((a, b) => (a.created < b.created ? -1 : 1))[0];
  if (!j) return null;
  const at = new Date().toISOString();
  return patch(vault, j.id, { status: 'running', step: 'Starting on the computer…', startedAt: at, claimedAt: at });
}

// ---- restarts and lost replies: a job is never started twice --------------------------------------------------------
// This computer: the run id is saved with the job BEFORE the agent starts (beginLaunch), and the agent's session record
// is written before its process starts (agents.js). So after a restart: no session = it never started and can be
// queued again; a session = it may be running, and it is never started again by Cortex.
// Paired computers: a job handed out but never reported on is offered again (reoffer) only to runners that keep a
// ledger of the jobs they accepted (runner-client.js); such a runner reports on a job it already has instead of
// starting it again. Older runners are never offered a job twice.
const REOFFER_MS = Number(process.env.CORTEX_REOFFER_MS) || 30000;
const MAX_REQUEUE = 3;

/** Save the intent to start this queued job as run `runId`. Null when it is not queued any more (cancelled, started). */
function beginLaunch(vault, id, runId) {
  const j = get(vault, id);
  if (!j || j.status !== 'queued' || j.stopRequested) return null;
  return patch(vault, id, { status: 'running', step: 'Starting on this computer…', startedAt: new Date().toISOString(), launch: { runId, at: new Date().toISOString() } });
}

/** Is this process still there? true, false (definitely gone) or undefined (cannot tell). */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'ESRCH' ? false : e.code === 'EPERM' ? true : undefined; }
}

const UNSURE_STEP = 'Cortex restarted while this was running. The agent may still be running on this computer: check it, then stop or retry this job.';
/**
 * A local job marked running that this Cortex process did not start (it restarted). `session(runId)` reads the run's
 * session record, `alive(pid)` as pidAlive. Returns { job, changed, ended }. Never starts anything.
 */
function reconcileLocal(vault, j, { session, alive = pidAlive }) {
  let runId = j.runId; let changed = false;
  if (!runId) {
    const meant = j.launch && j.launch.runId;
    if (!meant || !session(meant)) { // stopped between saving the intent and starting the agent: it never ran
      const n = (j.requeued || 0) + 1;
      if (n > MAX_REQUEUE) return { job: patch(vault, j.id, { status: 'error', step: `Could not start the agent after ${MAX_REQUEUE} tries (Cortex stopped each time).`, launch: undefined, finishedAt: new Date().toISOString() }), changed: true, ended: true };
      return { job: patch(vault, j.id, { status: 'queued', step: 'Queued again: Cortex stopped before the agent started', launch: undefined, startedAt: undefined, requeued: n }), changed: true };
    }
    runId = meant; j = patch(vault, j.id, { runId }); changed = true;
  }
  const s = session(runId);
  if (!s || require('./session-job-status').jobStatus(s.status) !== 'running') return { job: j, changed }; // ended: the normal path records it
  const pid = Number.isInteger(j.pid) ? j.pid : s.pid;
  if (alive(pid) === false) return { job: patch(vault, j.id, { status: 'error', unsure: undefined, step: 'Ended when Cortex restarted: the agent stopped and its result was not received. Check its work, then retry.', finishedAt: new Date().toISOString() }), changed: true, ended: true };
  if (!j.unsure) return { job: patch(vault, j.id, { unsure: true, step: UNSURE_STEP }), changed: true };
  return { job: j, changed };
}

/** A job handed to this computer that it never reported on: offer the same job again (the runner's ledger decides). */
function reoffer(vault, deviceId, now = Date.now()) {
  const j = list(vault, { limit: 500 }).filter((x) => x.device === deviceId && x.status === 'running' && x.claimedAt && !x.reportedAt && !x.stopRequested && now - Date.parse(x.claimedAt) >= REOFFER_MS)
    .sort((a, b) => (a.claimedAt < b.claimedAt ? -1 : 1))[0];
  if (!j) return null;
  return { ...patch(vault, j.id, { claimedAt: new Date(now).toISOString(), offers: (j.offers || 1) + 1 }), again: true };
}

/** Progress from the computer running the job. Only the device that owns the job may update it. */
function report(vault, deviceId, id, { status, step, result, cost_usd, error, denied }) {
  const j = get(vault, id);
  if (!j || j.device !== deviceId) throw new Error('Job not found');
  if (!['running', 'done', 'error', 'stopped'].includes(status || 'running')) throw new Error('Invalid status');
  if (!['running'].includes(j.status)) return j; // already finished or cancelled
  status = require('./session-job-status').jobStatus(status, j); // ended after a stop request: stopped
  const blocked = Array.isArray(denied) ? require('./job-permissions').denials(denied.map((d) => ({ tool_name: d && d.tool, tool_input: { command: d && d.what } }))) : undefined;
  return patch(vault, id, { reportedAt: new Date().toISOString(), ...(blocked && blocked.length ? { blockedOn: blocked } : {}), status: status || 'running', step: String(step || j.step || '').slice(0, 300), ...(result !== undefined ? { result: String(result).slice(0, 4000) } : {}), ...(cost_usd !== undefined ? { cost_usd: Number(cost_usd) || 0 } : {}), ...(error ? { error: String(error).slice(0, 500) } : {}), heartbeatAt: new Date().toISOString(), ...(status && status !== 'running' ? { finishedAt: new Date().toISOString() } : {}) });
}

/**
 * One lifecycle word for callers outside Cortex (ChatGPT, other agents):
 * awaiting_approval → queued → acknowledged (started, no progress yet) → running → succeeded | failed | cancelled | rejected.
 */
function lifecycle(j) {
  switch (j.status) {
    case 'needs-approval': return 'awaiting_approval';
    case 'queued': return 'queued';
    case 'running': return j.heartbeatAt ? 'running' : 'acknowledged';
    case 'done': return 'succeeded';
    case 'error': return 'failed';
    case 'stopped': return 'cancelled';
    case 'rejected': return 'rejected';
    default: return String(j.status || 'unknown');
  }
}
const TERMINAL = ['succeeded', 'failed', 'cancelled', 'rejected'];

/** The computer running a job shows it is alive (progress seen). */
function heartbeat(vault, id, at) {
  const j = get(vault, id); if (!j || j.status !== 'running') return j;
  const t = at || new Date().toISOString();
  if (j.heartbeatAt === t) return j;
  j.heartbeatAt = t; return save(vault, j);
}

/** What an outside caller may see about a job: no internal key, no device ids beyond its name. */
function view(j, now = Date.now()) {
  const state = lifecycle(j);
  const beat = Date.parse(j.heartbeatAt || j.startedAt || j.created);
  return {
    id: j.id, state, status: j.status, computer: j.deviceName, tool: j.tool, model: j.model, project: j.project, task: j.task,
    prompt: String(j.prompt || '').slice(0, 200), step: j.step, result: j.result ? String(j.result).slice(0, 1500) : undefined,
    requested_by: j.from, attempt: j.attempt || 1, retry_of: j.retryOf, retries_left: Math.max(0, MAX_RETRIES - ((j.attempt || 1) - 1)),
    max_minutes: j.maxMinutes, grant: j.grant, needs_check: j.unsure ? true : undefined,
    blocked_on: j.blockedOn && j.blockedOn.length ? j.blockedOn.map((d) => (d.what ? `${d.tool}: ${d.what}` : d.tool)) : undefined,
    needs_input: j.blockedOn && j.blockedOn.length && !j.result && TERMINAL.includes(state) ? true : undefined, cost_usd: j.cost_usd, stop_requested: !!j.stopRequested || undefined,
    created: j.created, started: j.startedAt, heartbeat: j.heartbeatAt, finished: j.finishedAt,
    stale: (state === 'running' || state === 'acknowledged') && now - beat > STALE_MS ? true : undefined,
    terminal: TERMINAL.includes(state),
  };
}

/**
 * Retry a failed or cancelled job as a new job (bounded: at most MAX_RETRIES per chain). The retry goes through
 * the same approval as a launch. Throws with a plain reason when it is not allowed.
 */
function retry(vault, id, { from = 'you', needsApproval = true, reason, grant } = {}) {
  const j = get(vault, id); if (!j) throw new Error('Job not found');
  if (!['error', 'stopped'].includes(j.status)) throw new Error(`Only a failed or cancelled job can be retried (this one is ${lifecycle(j)}).`);
  const attempt = (j.attempt || 1) + 1;
  if (attempt > MAX_RETRIES + 1) throw new Error(`This job has already been retried ${MAX_RETRIES} times. Ask the user how to proceed.`);
  const later = list(vault, { limit: 500 }).find((x) => x.retryOf === j.id);
  if (later) throw new Error(`Already retried as ${later.id}.`);
  const prompt = reason ? `${j.prompt}\n\n(Retry ${attempt - 1}: the previous attempt ended with "${String(j.step || '').slice(0, 200)}". ${String(reason).slice(0, 500)})` : j.prompt;
  return create(vault, { device: j.device, deviceName: j.deviceName, tool: j.tool, model: j.model, prompt, project: j.project, task: j.task, from, needsApproval, maxMinutes: j.maxMinutes, retryOf: j.id, attempt, grant });
}

module.exports = { findIdem, create, get, list, patch, approve, reject, requestStop, claimNext, beginLaunch, reconcileLocal, reoffer, pidAlive, REOFFER_MS, MAX_REQUEUE, report, lifecycle, heartbeat, view, retry, TOOLS, RATE, MAX_RETRIES, STALE_MS };
