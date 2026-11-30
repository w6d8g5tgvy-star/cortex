'use strict';
// Connects the team supervisor (team.js, deterministic) to real agent launching, behind an explicit USER approval.
//  - A run launches nothing until approve() recorded who approved it and with which launcher settings.
//  - The launcher refuses folders outside Settings -> Agent control, like every other launch path in Cortex.
//  - A worker that exits without calling team_report is reported as failed, so team.js retry logic applies.
const team = require('./team');
const agents = require('./agents');
const settings = require('./settings');
const sessions = require('./sessions');

// No bypassPermissions: these are unattended runs started by a scheduler; one click must not hand several agents a
// mode with no safety prompts at all. Someone who really wants that can still launch a single agent by hand.
const PERMISSIONS = ['default', 'acceptEdits', 'plan'];
const DEFAULT_MODEL = 'sonnet'; // workers do bounded tasks: a lower-cost model by default, configurable per approval

/** The USER approves a run for real launching. Never called from an AI-reachable path (see team-api.js). */
function approve(store, runId, { by, tool = 'claude', model, permission, maxMinutes } = {}) {
  by = String(by || '').trim();
  if (!by) throw new Error('approve needs `by`: who is approving this run');
  if (!agents.TOOLS[tool]) throw new Error(`Unknown agent tool "${tool}"`);
  if (permission !== undefined && !PERMISSIONS.includes(permission)) throw new Error(`permission must be one of ${PERMISSIONS.join(', ')}`);
  const mm = maxMinutes === undefined ? 30 : Number(maxMinutes);
  if (!(mm >= 1 && mm <= 600)) throw new Error('maxMinutes must be 1-600');
  const cleaned = agents.cleanModel(model === undefined ? (tool === 'claude' ? DEFAULT_MODEL : undefined) : model) || null;
  return team.update(store, runId, (run) => {
    if (run.stopped) throw new Error('This run was stopped; create a new one.');
    run.launcher = { approvedBy: by, approvedAt: Date.now(), tool, model: cleaned, permission: permission || 'acceptEdits', maxMinutes: mm };
    return { runId, ...run.launcher };
  });
}

const isApproved = (run) => !!(run && run.launcher && run.launcher.approvedBy);

function prompt(run, task, slot, session, detail) {
  return [
    `You are worker ${slot} (session ${session}) in AI team run ${run.id}. Do exactly ONE task, then report.`,
    '', `TASK ${task.id}: ${task.title}`, '', String(detail || '').trim() || '(no further description)', '',
    'How to work:',
    `- Call the MCP tool team_heartbeat {run: "${run.id}", slot: "${slot}"} every few minutes. If the answer says stopped or paused, stop working at once.`,
    '- For code changes call the MCP tool workspace {action: "open", task: "' + task.id + '", files: <the File scope above>} and work only inside that isolated workspace and inside that file scope. Commit there; do not touch other files.',
    `- When finished call team_report {run: "${run.id}", task: "${task.id}", ok: true, summary: "<what you did>"}. If you cannot meet the acceptance criteria call it with ok: false and the reason. Never leave without reporting.`,
    '- Do not create team runs, launch other agents, or change anything outside the task.',
  ].join('\n');
}

/** Returns the launch({task, slot, session}) function for team.tick. Quick: only builds a prompt and spawns. */
function makeLauncher(store, runner, run) {
  return ({ task, slot, session }) => {
    const cur = team.get(store, run.id); // approval and settings are re-read: revoking/changing takes effect at once
    if (!isApproved(cur)) throw new Error('Run is not approved for launching');
    const L = cur.launcher;
    const conf = settings.load(store.vault).agents;
    if (!conf.enabled) throw new Error('Starting agents is turned off (Settings -> Agent control)');
    const proj = store.get('projects/' + cur.project);
    const cwd = proj && proj.meta.folder;
    if (!cwd) throw new Error(`Project "${cur.project}" has no linked folder`);
    if (!agents.folderAllowed(cwd, conf.folders)) throw new Error(`The project folder is not one of the allowed folders (Settings -> Agent control): ${cwd}`);
    const r = runner.launch({ tool: L.tool, model: L.model || undefined, prompt: prompt(cur, task, slot, session, task.body), cwd, permission: L.permission, maxMinutes: Math.min(L.maxMinutes, conf.maxMinutes || L.maxMinutes), project: cur.project, task: task.id, from: session });
    return { job: r && r.id };
  };
}

/** Workers that exited without team_report are reported failed (called each loop pass; also works after a restart). */
function reap(store, runner, runId) {
  const run = team.get(store, runId); const live = new Set(runner.running()); const out = [];
  for (const ts of run.tasks) {
    if (ts.status !== 'running') continue;
    const a = ts.attempts[ts.attempts.length - 1];
    if (!a || !a.job || live.has(a.job)) continue;
    const s = (() => { try { return sessions.get(store.vault, a.job); } catch { return null; } })() || {};
    const why = `worker exited without team_report${s.status ? ` (${s.status}` + (s.step ? `: ${String(s.step).slice(0, 200)}` : '') + ')' : ''}`;
    try { team.report(store, runId, { taskId: ts.id, ok: false, summary: why }); out.push(ts.id); } catch { /* it reported meanwhile */ }
  }
  return out;
}

/** One supervisor pass over every approved, live run. Returns what happened (for tests/logging). */
function pass(store, runner) {
  const out = [];
  for (const run of team.list(store)) {
    if (!isApproved(run) || run.stopped || run.finished) continue;
    try { const reaped = reap(store, runner, run.id); out.push({ runId: run.id, reaped, tick: team.tick(store, run.id, { launch: makeLauncher(store, runner, run) }) }); } catch (e) { out.push({ runId: run.id, error: e.message }); }
  }
  return out;
}

let loop = null; // one per process
function startLoop(store, runner, { intervalMs = 15000 } = {}) {
  if (loop) return loop;
  const t = setInterval(() => { try { pass(store, runner); } catch { /* next pass retries */ } }, intervalMs); t.unref();
  loop = { stop() { clearInterval(t); loop = null; } };
  return loop;
}

/** Runs with a readable status for the dashboard. */
function runs(store) {
  return team.list(store).map((r) => ({
    ...team.status(store, r.id), approved: isApproved(r), launcher: r.launcher || null,
    slots: r.slots.map((s) => ({ slot: s.slot, task: s.task })), tasks: r.tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, fails: t.fails, job: (t.attempts[t.attempts.length - 1] || {}).job || null })),
  }));
}

module.exports = { approve, makeLauncher, reap, pass, startLoop, runs, isApproved, prompt, DEFAULT_MODEL };
