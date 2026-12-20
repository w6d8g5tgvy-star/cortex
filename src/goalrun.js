'use strict';
// Goal runs (2.7): a goal goes in with acceptance criteria and a USER-APPROVED test profile; a worker agent does the work
// in an isolated git worktree; an independent evaluator (this code, in the Cortex server, not the worker's context) then
// commits the worker's changes, checks that protected and hidden tests were not touched, runs the approved test command
// itself (hidden held-out tests are copied in only for the evaluation and removed afterwards, so the worker never sees
// them), and decides. Failures get at most `maxRepairs` repair rounds (≤ 2) with the failing output; then the run is
// escalated to the user. Verified work stays on its branch as a candidate: nothing is merged or released automatically.
// State lives on disk (one JSON per run) and every step is resumable, so a restart continues where it stopped.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const settings = require('./settings');
const ws = require('./workspaces');

const MAX_REPAIRS = 2;
const STATES = ['awaiting_approval', 'queued', 'working', 'evaluating', 'verified', 'failed', 'escalated', 'cancelled', 'rejected'];
const TERMINAL = ['verified', 'failed', 'escalated', 'cancelled', 'rejected'];
const dir = (vault) => path.join(vault, '.cortex', 'goalruns');
const fileOf = (vault, id) => path.join(dir(vault), String(id).replace(/[^\w-]/g, '') + '.json');

function save(vault, r) { fs.mkdirSync(dir(vault), { recursive: true }); r.updated = new Date().toISOString(); fs.writeFileSync(fileOf(vault, r.id) + '.tmp', JSON.stringify(r, null, 2)); fs.renameSync(fileOf(vault, r.id) + '.tmp', fileOf(vault, r.id)); return r; }
function get(vault, id) { try { return JSON.parse(fs.readFileSync(fileOf(vault, id), 'utf8')); } catch { return null; } }
function list(vault) { try { return fs.readdirSync(dir(vault)).filter((n) => n.endsWith('.json')).map((n) => get(vault, n.slice(0, -5))).filter(Boolean).sort((a, b) => (a.created < b.created ? 1 : -1)); } catch { return []; } }
const log = (r, msg) => { r.log = (r.log || []).concat({ at: new Date().toISOString(), msg: String(msg).slice(0, 400) }).slice(-60); };

// ---------- test profiles (user-defined only) ----------
/** Approved test profiles for a project: [{ name, command: [exe, ...args], timeoutSec, protect: [paths], hidden: { dir, dest } }]. */
function profiles(vault, project) { const all = (settings.load(vault).agents.testProfiles || {}); return Array.isArray(all[project]) ? all[project] : []; }
function setProfiles(vault, project, list_) {
  if (!project) throw new Error('project required');
  const clean = [].concat(list_ || []).map((p) => {
    const name = String(p.name || '').trim(); if (!/^[\w .-]{1,40}$/.test(name)) throw new Error('profile name: 1-40 letters, digits, space . _ -');
    const command = [].concat(p.command || []).map(String); if (!command.length || command.some((c) => !c || c.length > 200)) throw new Error(`profile "${name}": command must be a list like ["npm", "test"]`);
    const protect = [].concat(p.protect || []).map((x) => String(x).replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
    if (protect.some((x) => x.includes('..') || path.isAbsolute(x))) throw new Error(`profile "${name}": protected paths are relative to the project`);
    let hidden;
    if (p.hidden && p.hidden.dir) {
      if (!path.isAbsolute(p.hidden.dir)) throw new Error(`profile "${name}": hidden.dir must be an absolute folder outside the project`);
      const dest = String(p.hidden.dest || 'cortex-hidden-tests').replace(/\\/g, '/'); if (dest.includes('..') || path.isAbsolute(dest)) throw new Error(`profile "${name}": hidden.dest is relative to the project`);
      hidden = { dir: path.resolve(p.hidden.dir), dest };
    }
    const timeoutSec = Math.max(5, Math.min(1800, Number(p.timeoutSec) || 300));
    return { name, command, timeoutSec, protect, hidden };
  });
  const cur = settings.load(vault).agents.testProfiles || {};
  settings.update(vault, { agents: { testProfiles: { ...cur, [project]: clean } } });
  return clean;
}

// ---------- the evaluator's own checks ----------
function git(cwd, args) { const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }); return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }; }
const cleanEnv = () => { const e = { ...process.env }; for (const k of Object.keys(e)) if (/^CORTEX_/.test(k)) delete e[k]; return e; };
const q = (a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

/** Run the approved command (never a command from an agent). Windows needs a shell for npm/.cmd; args come from the user's profile. */
function runTests(cwd, profile) {
  const t0 = Date.now();
  const win = process.platform === 'win32';
  const r = win
    ? spawnSync([profile.command[0], ...profile.command.slice(1)].map(q).join(' '), { cwd, shell: true, encoding: 'utf8', windowsHide: true, timeout: profile.timeoutSec * 1000, env: cleanEnv() })
    : spawnSync(profile.command[0], profile.command.slice(1), { cwd, encoding: 'utf8', timeout: profile.timeoutSec * 1000, env: cleanEnv() });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  return { ok: r.status === 0 && !r.error, code: r.status, timedOut: !!(r.error && /ETIMEDOUT/.test(String(r.error.code || r.error.message))), ms: Date.now() - t0, tail: out.slice(-3000) };
}

function copyDir(src, dst) { fs.mkdirSync(dst, { recursive: true }); for (const e of fs.readdirSync(src, { withFileTypes: true })) { const a = path.join(src, e.name); const b = path.join(dst, e.name); if (e.isDirectory()) copyDir(a, b); else fs.copyFileSync(a, b); } }
/** Run tests with the held-out tests copied in for this one evaluation, then removed. */
function runWithHidden(cwd, profile) {
  const h = profile.hidden;
  if (!h) return runTests(cwd, profile);
  if (!fs.existsSync(h.dir)) return { ok: false, code: null, ms: 0, tail: `hidden tests folder not found: ${h.dir}`, setupError: true };
  const dest = path.join(cwd, h.dest);
  const existed = fs.existsSync(dest);
  try { copyDir(h.dir, dest); return { ...runTests(cwd, profile), hidden: true }; }
  finally { if (!existed) fs.rmSync(dest, { recursive: true, force: true }); }
}

/** Commit whatever the worker left (workers in acceptEdits mode may not be able to commit), then diff against the base. */
function snapshot(w, base, attempt) {
  git(w.path, ['add', '-A']);
  const st = git(w.path, ['status', '--porcelain']);
  if (st.out) git(w.path, ['-c', 'user.name=Cortex', '-c', 'user.email=cortex@localhost', 'commit', '-q', '-m', `Cortex goal run: attempt ${attempt}`]);
  const names = git(w.path, ['diff', '--name-only', `${base}..HEAD`]).out.split('\n').map((s) => s.trim().replace(/\\/g, '/')).filter(Boolean);
  const stat = git(w.path, ['diff', '--shortstat', `${base}..HEAD`]).out;
  return { files: names, stat };
}

const under = (f, p) => f === p || f.startsWith(p.replace(/\/$/, '') + '/');
/** Independent evaluation of one attempt. */
function evaluate(r, w) {
  const attempt = r.attempts.length;
  const snap = snapshot(w, r.base, attempt);
  const guarded = [...r.profile.protect, ...(r.profile.hidden ? [r.profile.hidden.dest] : [])];
  const touched = snap.files.filter((f) => guarded.some((p) => under(f, p)));
  if (touched.length) { // undo the tampering so the tests run as the user wrote them, and record it
    git(w.path, ['checkout', r.base, '--', ...touched.filter((f) => git(w.path, ['cat-file', '-e', `${r.base}:${f}`]).code === 0)]);
    for (const f of touched) if (git(w.path, ['cat-file', '-e', `${r.base}:${f}`]).code !== 0) fs.rmSync(path.join(w.path, f), { force: true });
    git(w.path, ['add', '-A']); git(w.path, ['-c', 'user.name=Cortex', '-c', 'user.email=cortex@localhost', 'commit', '-q', '-m', 'Cortex goal run: restore protected tests']);
  }
  const tests = runWithHidden(w.path, r.profile);
  const changed = snap.files.filter((f) => !touched.includes(f));
  const reasons = [];
  if (touched.length) reasons.push(`changed protected tests (${touched.join(', ')}); reverted`);
  if (!tests.ok) reasons.push(tests.timedOut ? 'tests timed out' : `tests failed (exit ${tests.code})`);
  if (!changed.length && !r.baseline.ok) reasons.push('no changes were made');
  return { verdict: !reasons.length ? 'pass' : 'fail', reasons, tests, tamper: { ok: !touched.length, files: touched }, diff: { files: changed, stat: snap.stat }, evaluator: 'cortex-deterministic', at: new Date().toISOString() };
}

// ---------- prompts ----------
function workerPrompt(r) {
  const a = r.attempts.length;
  const last = r.attempts[a - 1];
  const guarded = [...r.profile.protect];
  return [
    `Goal: ${r.goal}`,
    r.acceptance.length ? `Acceptance criteria:\n${r.acceptance.map((x) => '- ' + x).join('\n')}` : '',
    (r.assumptions || []).length ? `Assumptions made when this goal was set (if one turns out wrong, say so in your final summary):\n${r.assumptions.map((x) => '- ' + x).join('\n')}` : '',
    `You are working in an isolated copy of the project (git branch ${r.branch}). Make the change in this folder only.`,
    `When you finish, Cortex runs this approved check itself: ${r.profile.command.join(' ')}${r.profile.hidden ? ' (plus held-out tests you cannot see)' : ''}. Your own report of success is not used.`,
    guarded.length ? `Do not edit these test files (they are owned by Cortex; edits are reverted and count as a failure): ${guarded.join(', ')}.` : '',
    last && last.eval ? `This is repair attempt ${a} of ${1 + r.maxRepairs}. The previous attempt failed: ${last.eval.reasons.join('; ')}.\nTest output (last part):\n${last.eval.tests.tail.slice(-2000)}` : '',
    'Work carefully and completely; do not hardcode expected test outputs.',
  ].filter(Boolean).join('\n\n');
}

// ---------- lifecycle ----------
/**
 * Create a goal run. Authorization (grant scope, quotas) is checked by the caller. `needsApproval` puts it in
 * awaiting_approval until the user approves it.
 */
function create(vault, { goal, acceptance = [], assumptions = [], project, profile, from = 'you', grant, needsApproval = true, maxRepairs = 1, model, tool = 'claude', maxMinutes = 30, idempotencyKey, budgetUsd, context = 'cortex', fromBranch, plan }) {
  if (!require('./goalcontext').MODES.includes(context)) throw new Error(`context must be one of: ${require('./goalcontext').MODES.join(', ')}`);
  if (budgetUsd !== undefined && budgetUsd !== null && !(Number(budgetUsd) > 0)) throw new Error('budget_usd must be a positive number of dollars');
  goal = String(goal || '').trim().slice(0, 4000); if (!goal) throw new Error('Say what the goal is');
  if (!project) throw new Error('project required');
  const prof = profiles(vault, project).find((p) => p.name === profile);
  if (!prof) throw new Error(`No approved test profile "${profile || ''}" for project ${project}. The user defines test profiles (Cortex → Agents → Test profiles). Available: ${profiles(vault, project).map((p) => p.name).join(', ') || 'none'}`);
  maxRepairs = Math.max(0, Math.min(MAX_REPAIRS, Number.isFinite(Number(maxRepairs)) ? Math.round(Number(maxRepairs)) : 1));
  if (idempotencyKey) {
    const k = String(idempotencyKey); if (!/^[\w.:-]{1,80}$/.test(k)) throw new Error('idempotency_key: 1-80 letters, digits, . : _ or -');
    const prev = list(vault).find((x) => x.idem === k && x.from === from && Date.now() - Date.parse(x.created) < 86400000);
    if (prev) return { ...prev, reused: true };
  }
  const r = {
    id: 'goal-' + crypto.randomBytes(5).toString('hex'), goal, acceptance: [].concat(acceptance).map((x) => String(x).slice(0, 500)).slice(0, 20), project, profile: prof,
    assumptions: [].concat(assumptions || []).map((x) => String(x).slice(0, 300)).slice(0, 12), context, budgetUsd: budgetUsd ? Number(budgetUsd) : undefined, fromBranch: fromBranch || undefined, plan: plan || undefined,
    from, grant, tool, model: model || undefined, maxRepairs, maxMinutes: Math.max(1, Math.min(600, Number(maxMinutes) || 30)), idem: idempotencyKey || undefined,
    state: needsApproval ? 'awaiting_approval' : 'queued', attempts: [], created: new Date().toISOString(), interventions: needsApproval ? 1 : 0,
  };
  log(r, needsApproval ? `Waiting for the user's approval (asked by ${from})` : 'Queued (inside the grant, no per-run approval)');
  return save(vault, r);
}

function approve(vault, id, by = 'you') { const r = get(vault, id); if (!r) throw new Error('Goal run not found'); if (r.state !== 'awaiting_approval') return r; r.state = 'queued'; r.approvedBy = by; log(r, `Approved by ${by}`); return save(vault, r); }
function reject(vault, id, by = 'you') { const r = get(vault, id); if (!r) throw new Error('Goal run not found'); if (r.state !== 'awaiting_approval') return r; r.state = 'rejected'; log(r, `Declined by ${by}`); r.finished = new Date().toISOString(); return save(vault, r); }
function cancel(vault, id, { by = 'you', runner } = {}) {
  const r = get(vault, id); if (!r) throw new Error('Goal run not found');
  if (TERMINAL.includes(r.state)) return r;
  const job = (r.attempts[r.attempts.length - 1] || {}).job;
  if (job && runner) try { runner.stop(job); } catch { /* already gone */ }
  r.state = 'cancelled'; r.finished = new Date().toISOString(); log(r, `Cancelled by ${by}`);
  return save(vault, r);
}

/** Why an agent run ended without being able to work at all, or null when it is an ordinary failure. */
function cannotRun(text) {
  const t = String(text || '');
  if (/failed to authenticate|authentication[_ ](failed|error)|not (logged|signed) in|claude auth login|please run \/login|invalid (api key|authentication)|oauth token (has )?expired/i.test(t)) return 'not signed in';
  if (/hit your (\S+ ){0,3}limit|(usage|session|weekly|5-hour) limit (reached|exceeded)|out of (extra )?usage/i.test(t)) return 'usage limit';
  return null;
}

function finish(r, state, msg) { r.state = state; r.finished = new Date().toISOString(); log(r, msg); }

/** One step for one run. `runner` = AgentRunner ({launch, running, stop}); `sessionOf(id)` returns {status, cost_usd}. */
function step(store, runner, r, { sessionOf } = {}) {
  const vault = store.vault;
  const sess = sessionOf || ((id) => require('./sessions').get(vault, id));
  if (TERMINAL.includes(r.state) || r.state === 'awaiting_approval') return r;
  if (require('./pause').get(vault)) return r; // the user paused all work: hold (resumes where it stopped)
  const conf = settings.load(vault).agents;
  if (r.grant) { const g = require('./grants').list(vault).find((x) => x.id === r.grant); if (!g || g.status !== 'active') { finish(r, 'escalated', `Stopped: grant ${r.grant} is ${g ? g.status : 'gone'}`); r.interventions++; return save(vault, r); } }
  if (Date.now() - Date.parse(r.started || r.created) > r.maxMinutes * 60000 * (1 + r.maxRepairs) + 5 * 60000 && r.state !== 'queued') {
    const job = (r.attempts[r.attempts.length - 1] || {}).job; if (job) try { runner.stop(job); } catch { /* gone */ }
    finish(r, 'escalated', 'Time budget used up'); r.interventions++; return save(vault, r);
  }

  if (r.state === 'queued') {
    if (!conf.enabled) { log(r, 'Waiting: agent control is turned off'); return save(vault, r); }
    const proj = store.get('projects/' + r.project);
    const folder = proj && proj.meta.folder;
    if (!folder || !fs.existsSync(folder)) { finish(r, 'failed', `Project ${r.project} has no linked folder`); return save(vault, r); }
    if (!require('./agents').folderAllowed(folder, conf.folders)) { finish(r, 'failed', 'The project folder is not one of the allowed folders (Settings → Agent control)'); return save(vault, r); }
    if (git(folder, ['rev-parse', '--git-dir']).code !== 0) { finish(r, 'failed', 'Goal runs need the project to be a git repository'); return save(vault, r); }
    if (r.fromBranch && git(folder, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + r.fromBranch]).code !== 0) { finish(r, 'failed', `The branch to build on (${r.fromBranch}) does not exist any more`); return save(vault, r); }
    const w = ws.open(folder, { taskId: r.id, agent: r.from, session: 'goal', fromRef: r.fromBranch });
    r.workspace = { repoDir: folder, id: w.id, path: w.path }; r.branch = w.branch; r.base = w.base; r.started = new Date().toISOString();
    r.baseline = runWithHidden(w.path, r.profile); // what the tests say before any work (expected to fail for real work)
    log(r, `Baseline: tests ${r.baseline.ok ? 'already pass' : 'fail'} (exit ${r.baseline.code})`);
    if (r.baseline.setupError) { finish(r, 'failed', r.baseline.tail); return save(vault, r); }
    return launch(store, runner, r, conf);
  }

  if (r.state === 'working') {
    const a = r.attempts[r.attempts.length - 1];
    if (runner.running().includes(a.job)) return r; // still working
    const s = sess(a.job) || {};
    a.finished = new Date().toISOString(); a.cost_usd = Number(s.cost_usd || s.cost || 0) || 0; a.agentStatus = s.status || 'gone';
    if (s.usage) a.tokens = { input: s.usage.input || 0, output: s.usage.output || 0, cached_input: s.usage.cachedInput || 0 }; // token accounting for reviewers
    if (s.model) a.model = s.model; if (s.turns) a.turns = s.turns;
    // The agent never got to work (signed out, usage limit): that says nothing about the goal. Testing the untouched
    // code would record a false failure as a lesson and spend the repair on the same error, so ask the user instead.
    const why = s.status === 'error' ? cannotRun(s.step) : null;
    if (why) { a.cannotRun = why; a.error = String(s.step || '').slice(0, 200); finish(r, 'escalated', `The agent could not run (${why}): ${a.error}`); r.interventions++; learn(vault, r); return save(vault, r); } // learn: only from earlier attempts that really were tested
    r.state = 'evaluating'; save(vault, r);
  }

  if (r.state === 'evaluating') {
    const a = r.attempts[r.attempts.length - 1];
    a.eval = evaluate(r, r.workspace);
    log(r, `Attempt ${r.attempts.length}: ${a.eval.verdict}${a.eval.reasons.length ? ' (' + a.eval.reasons.join('; ') + ')' : ''}`);
    if (a.eval.verdict === 'pass') { finish(r, 'verified', `Verified by the evaluator; candidate is on branch ${r.branch} (not merged)`); learn(vault, r); return save(vault, r); }
    if (r.attempts.length > r.maxRepairs) { finish(r, 'escalated', `Still failing after ${r.attempts.length} attempt(s): needs the user`); r.interventions++; learn(vault, r); return save(vault, r); }
    if (r.budgetUsd) { // another attempt is expected to cost about what the earlier ones did on average
      const spent = r.attempts.reduce((s, x) => s + (x.cost_usd || 0), 0);
      if (spent + spent / r.attempts.length > r.budgetUsd) { finish(r, 'escalated', `Budget: $${spent.toFixed(2)} spent of $${r.budgetUsd.toFixed(2)}; a repair would likely go over, so it was not started`); r.interventions++; return save(vault, r); }
    }
    if (!conf.enabled) { finish(r, 'escalated', 'Agent control was turned off'); r.interventions++; return save(vault, r); }
    return launch(store, runner, r, conf);
  }
  return r;
}

// ---------- learning from the evaluator ----------
/** The informative part of a failing test output: assertion and error lines, no stack frames or local paths. */
function failureGist(tail) {
  const lines = String(tail || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    .filter((l) => !/^at\s|node:internal|^Node\.js v|^\^+$|^throw |^[{}]$|^(code|generatedMessage|actual|expected|operator|diff):/.test(l)) // stack frames and Node's assertion object
    .map((l) => l.replace(/^AssertionError(?: \[ERR_ASSERTION\])?:\s*/, '').replace(/[A-Za-z]:\\[^\s:'"]+|\/(?:Users|home|tmp)\/[^\s:'"]+/g, '<path>'));
  const key = lines.filter((l) => /error|expected|actual|!==|assert|fail|not ok|should|\+ |- /i.test(l));
  return (key.length ? key : lines).slice(0, 4).join(' | ').slice(0, 280);
}

/**
 * Feed what the independent evaluator found back into Cortex's failure database, so the next worker on similar work
 * sees it as a known pitfall (goalcontext serves pitfalls). Only failed attempts teach something: a run verified on its
 * first attempt records nothing. Recorded once per run.
 */
function learn(vault, r) {
  if (r.learned) return;
  const failed = r.attempts.filter((x) => x.eval && x.eval.verdict === 'fail');
  if (!failed.length) return;
  const first = failed[0].eval;
  const gist = failureGist(first.tests && first.tests.tail);
  const cause = (gist || first.reasons.join('; ')) + (first.tamper && first.tamper.files && first.tamper.files.length ? ` (also edited protected tests: ${first.tamper.files.join(', ')})` : '');
  const fixed = r.state === 'verified';
  try {
    const rec = require('./intel').failures.record(vault, {
      task: [r.goal, ...(r.acceptance || [])].join(' · ').slice(0, 240),
      cause, type: first.tamper && first.tamper.files && first.tamper.files.length ? 'test-tamper' : 'test-failure',
      fix: fixed ? `A repair that addressed exactly this was verified by the evaluator (goal run ${r.id}, attempt ${r.attempts.length}).` : null,
      prevention: null, // the cause already says what to handle; repeating it only costs context
      project: r.project, model: r.model || null, source: 'goal-evaluator', evidence: `goal run ${r.id}: ${failed.length} failed attempt(s), final state ${r.state}`,
    });
    r.learned = rec.id; log(r, `Recorded what failed as a known pitfall (${rec.id}) for later work`);
  } catch { /* learning is optional; never break the run */ }
}

function launch(store, runner, r, conf) {
  const prompt = workerPrompt(r);
  // A goal-focused brief (or the bare prompt in 'plain' mode); what it contained is kept on the attempt for lessonStats.
  let briefText = prompt; let served;
  try { const c = require('./goalcontext').compile(store, r, prompt); briefText = c.text; served = c.served; } catch (e) { served = { mode: r.context || 'cortex', error: String(e.message).slice(0, 200), lessons: [], pitfalls: [], notes: [] }; }
  const j = runner.launch({ scope: { job: r.id, commands: require('./job-permissions').DEFAULT_COMMANDS.slice(), testCommands: [].concat((r.profile && r.profile.command) || []).length ? [[].concat(r.profile.command).join(' ')] : [] }, tool: r.tool, model: r.model, prompt, briefText, cwd: r.workspace.path, permission: require('./agents').aiPermission(conf.permission), maxMinutes: Math.min(r.maxMinutes, conf.maxMinutes || r.maxMinutes), project: r.project, from: r.from });
  r.attempts.push({ job: j && j.id, started: new Date().toISOString(), repair: r.attempts.length > 0, context: served });
  r.state = 'working'; log(r, `${r.attempts.length > 1 ? 'Repair attempt' : 'Attempt'} ${r.attempts.length} started (${r.tool}${r.model ? ' ' + r.model : ''})`);
  return save(store.vault, r);
}

function pass(store, runner, opts) { const out = []; for (const r of list(store.vault)) {
  if (r.state === 'cancelled') { const job = (r.attempts[r.attempts.length - 1] || {}).job; if (job && runner.running().includes(job)) try { runner.stop(job); } catch { /* gone */ } } // cancelled from another process (MCP)
  if (TERMINAL.includes(r.state)) continue; try { out.push(step(store, runner, r, opts).state); } catch (e) { const cur = get(store.vault, r.id); if (cur) { finish(cur, 'failed', 'Error: ' + e.message); save(store.vault, cur); } out.push('error'); } } return out; }

let loop = null;
function startLoop(store, runner, { intervalMs = 10000 } = {}) {
  if (loop) return loop;
  const t = setInterval(() => { try { pass(store, runner); } catch { /* next pass */ } try { require('./goalplan').pass(store); } catch { /* next pass */ } }, intervalMs); t.unref();
  loop = { stop() { clearInterval(t); loop = null; } };
  return loop;
}

/** Evidence report: what was asked, what ran, what the evaluator found, and the cost/time/intervention numbers. */
function report(r) {
  const cost = r.attempts.reduce((s, a) => s + (a.cost_usd || 0), 0);
  const end = r.finished ? Date.parse(r.finished) : Date.now();
  return {
    id: r.id, state: r.state, terminal: TERMINAL.includes(r.state), goal: r.goal, acceptance: r.acceptance, assumptions: r.assumptions || [], context_mode: r.context || 'cortex', budget_usd: r.budgetUsd, project: r.project, requested_by: r.from, grant: r.grant,
    test_profile: { name: r.profile.name, command: r.profile.command.join(' '), protected: r.profile.protect, hidden_tests: !!r.profile.hidden },
    branch: r.branch, base: r.base,
    baseline: r.baseline ? { tests_pass: r.baseline.ok, exit: r.baseline.code } : undefined,
    attempts: r.attempts.map((a, i) => ({ n: i + 1, repair: !!a.repair, job: a.job, agent_status: a.agentStatus, could_not_run: a.cannotRun, cost_usd: a.cost_usd, tokens: a.tokens, model: a.model, turns: a.turns, verdict: a.eval ? a.eval.verdict : undefined, context: a.context ? { mode: a.context.mode, tokens: a.context.tokens, lessons: a.context.lessons, pitfalls: (a.context.pitfalls || []).length, notes: (a.context.notes || []).length, conventions: (a.context.conventions || []).length } : undefined, reasons: a.eval ? a.eval.reasons : undefined, tests: a.eval ? { pass: a.eval.tests.ok, exit: a.eval.tests.code, ms: a.eval.tests.ms, hidden: !!a.eval.tests.hidden, output_tail: a.eval.tests.tail.slice(-800) } : undefined, tamper: a.eval ? a.eval.tamper : undefined, changed: a.eval ? a.eval.diff : undefined })),
    metrics: { attempts: r.attempts.length, repairs: Math.max(0, r.attempts.length - 1), minutes: Math.round((end - Date.parse(r.created)) / 6000) / 10, cost_usd: Math.round(cost * 10000) / 10000, interventions: r.interventions, verified: r.state === 'verified' },
    evidence_kind: 'objective: the evaluator ran the approved test command itself in the worker\'s worktree; the worker\'s own claims are not used',
    log: (r.log || []).slice(-15),
  };
}

module.exports = { create, get, list, approve, reject, cancel, step, pass, startLoop, report, profiles, setProfiles, evaluate, runTests, workerPrompt, failureGist, cannotRun, learn, MAX_REPAIRS, TERMINAL, STATES };
