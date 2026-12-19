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
  return patch(vault, j.id, { status: 'running', step: 'Starting on the computer…', startedAt: new Date().toISOString() });
}

/** Progress from the computer running the job. Only the device that owns the job may update it. */
function report(vault, deviceId, id, { status, step, result, cost_usd, error }) {
  const j = get(vault, id);
  if (!j || j.device !== deviceId) throw new Error('Job not found');
  if (!['running', 'done', 'error', 'stopped'].includes(status || 'running')) throw new Error('Invalid status');
  if (!['running'].includes(j.status)) return j; // already finished or cancelled
  status = require('./session-job-status').jobStatus(status, j); // ended after a stop request: stopped
  return patch(vault, id, { status: status || 'running', step: String(step || j.step || '').slice(0, 300), ...(result !== undefined ? { result: String(result).slice(0, 4000) } : {}), ...(cost_usd !== undefined ? { cost_usd: Number(cost_usd) || 0 } : {}), ...(error ? { error: String(error).slice(0, 500) } : {}), heartbeatAt: new Date().toISOString(), ...(status && status !== 'running' ? { finishedAt: new Date().toISOString() } : {}) });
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
    max_minutes: j.maxMinutes, grant: j.grant, cost_usd: j.cost_usd, stop_requested: !!j.stopRequested || undefined,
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

module.exports = { findIdem, create, get, list, patch, approve, reject, requestStop, claimNext, report, lifecycle, heartbeat, view, retry, TOOLS, RATE, MAX_RETRIES, STALE_MS };
