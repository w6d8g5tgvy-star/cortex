'use strict';
// Goal plans (2.8): a multi-step goal, such as "build a game", as an ordered list of steps. Each step is an ordinary goal
// run (isolated worktree, independent evaluator, bounded repair) that STARTS FROM THE PREVIOUS STEP'S VERIFIED BRANCH,
// so the last verified branch holds the whole build. Nothing is merged into the project's main branch.
//
// Approval and limits:
//   - The whole plan is approved once (or runs inside a grant with autoApprove); its steps then need no per-step approval.
//   - Every step is still authorized against the grant when it starts: revocation, daily quota and concurrency apply.
//   - A step that cannot be verified stops the plan and asks the user; later steps never build on unverified work.
//   - One budget for the whole plan; each step gets what is left.
// Training signal: per step, first-try pass, attempts, repairs, cost and minutes are kept, so repeated runs of the same
// plan (e.g. a game used to train agents) can be compared over time.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const GR = require('./goalrun');

const MAX_STEPS = 12;
const TERMINAL = ['done', 'blocked', 'cancelled', 'rejected'];
const dir = (vault) => path.join(vault, '.cortex', 'goal-plans');
const file = (vault, id) => path.join(dir(vault), `${String(id).replace(/[^\w-]/g, '')}.json`);
function save(vault, p) { fs.mkdirSync(dir(vault), { recursive: true }); p.updated = new Date().toISOString(); const tmp = file(vault, p.id) + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(p, null, 2)); fs.renameSync(tmp, file(vault, p.id)); return p; }
function get(vault, id) { try { return JSON.parse(fs.readFileSync(file(vault, id), 'utf8')); } catch { return null; } }
function list(vault) { let fsx = []; try { fsx = fs.readdirSync(dir(vault)).filter((f) => f.endsWith('.json')); } catch { return []; } return fsx.map((f) => get(vault, f.slice(0, -5))).filter(Boolean).sort((a, b) => String(b.created).localeCompare(String(a.created))); }
function log(p, msg) { (p.log = p.log || []).push({ t: new Date().toISOString(), msg }); }

function create(vault, { title, project, steps, from = 'you', grant, needsApproval = true, model, maxRepairs = 1, maxMinutes = 30, budgetUsd, context = 'cortex' }) {
  if (!project) throw new Error('project required');
  steps = [].concat(steps || []);
  if (!steps.length) throw new Error('A plan needs at least one step');
  if (steps.length > MAX_STEPS) throw new Error(`At most ${MAX_STEPS} steps per plan`);
  const profiles = GR.profiles(vault, project).map((x) => x.name);
  const norm = steps.map((s, i) => {
    const goal = String((s && s.goal) || '').trim().slice(0, 4000); if (!goal) throw new Error(`Step ${i + 1} has no goal`);
    const profile = String((s && s.profile) || ''); if (!profiles.includes(profile)) throw new Error(`Step ${i + 1}: no approved test profile "${profile}" for project ${project}. Available: ${profiles.join(', ') || 'none'}`);
    return { n: i + 1, goal, profile, acceptance: [].concat(s.acceptance || []).map((x) => String(x).slice(0, 500)).slice(0, 20), assumptions: [].concat(s.assumptions || []).map((x) => String(x).slice(0, 300)).slice(0, 12), state: 'pending' };
  });
  if (budgetUsd !== undefined && budgetUsd !== null && !(Number(budgetUsd) > 0)) throw new Error('budget_usd must be a positive number of dollars');
  const p = {
    id: 'plan-' + crypto.randomBytes(5).toString('hex'), title: String(title || norm[0].goal).slice(0, 200), project, from, grant, model: model || undefined,
    maxRepairs: Math.max(0, Math.min(GR.MAX_REPAIRS, Math.round(Number(maxRepairs) || 0))), maxMinutes, budgetUsd: budgetUsd ? Number(budgetUsd) : undefined, context,
    steps: norm, state: needsApproval ? 'awaiting_approval' : 'running', created: new Date().toISOString(), interventions: needsApproval ? 1 : 0,
  };
  log(p, needsApproval ? `Waiting for the user's approval of all ${norm.length} steps (asked by ${from})` : `Running (inside the grant): ${norm.length} steps`);
  return save(vault, p);
}

function approve(vault, id, by = 'you') { const p = get(vault, id); if (!p) throw new Error('Plan not found'); if (p.state !== 'awaiting_approval') return p; p.state = 'running'; p.approvedBy = by; log(p, `All ${p.steps.length} steps approved by ${by}`); return save(vault, p); }
function reject(vault, id, by = 'you') { const p = get(vault, id); if (!p) throw new Error('Plan not found'); if (p.state !== 'awaiting_approval') return p; p.state = 'rejected'; p.finished = new Date().toISOString(); log(p, `Declined by ${by}`); return save(vault, p); }
function cancel(vault, id, { by = 'you', runner } = {}) {
  const p = get(vault, id); if (!p) throw new Error('Plan not found');
  if (TERMINAL.includes(p.state)) return p;
  for (const s of p.steps) if (s.run && s.state === 'running') { try { GR.cancel(vault, s.run, { by, runner }); } catch { /* gone */ } s.state = 'cancelled'; }
  p.state = 'cancelled'; p.finished = new Date().toISOString(); log(p, `Cancelled by ${by}`);
  return save(vault, p);
}

const spent = (vault, p) => p.steps.reduce((sum, s) => { const r = s.run && GR.get(vault, s.run); return sum + (r ? r.attempts.reduce((x, a) => x + (a.cost_usd || 0), 0) : 0); }, 0);
function block(p, msg) { p.state = 'blocked'; p.finished = new Date().toISOString(); p.interventions++; log(p, msg); }

/** Move one plan forward: finish the running step's bookkeeping, then start the next step from the last verified branch. */
function advance(store, p) {
  const vault = store.vault;
  if (p.state !== 'running') return p;
  const cur = p.steps.find((s) => s.state !== 'verified');
  if (!cur) { p.state = 'done'; p.finished = new Date().toISOString(); p.branch = p.steps[p.steps.length - 1].branch; log(p, `All steps verified; the whole build is on branch ${p.branch} (not merged)`); return save(vault, p); }
  if (cur.state === 'running') {
    const r = GR.get(vault, cur.run);
    if (!r) { block(p, `Step ${cur.n}: its goal run is missing`); return save(vault, p); }
    if (!GR.TERMINAL.includes(r.state)) return p;
    if (r.state === 'verified') { cur.state = 'verified'; cur.branch = r.branch; log(p, `Step ${cur.n} verified (branch ${r.branch})`); save(vault, p); return advance(store, p); }
    cur.state = 'failed'; block(p, `Step ${cur.n} ended ${r.state}; the plan stopped so later steps do not build on unverified work. It needs the user.`);
    return save(vault, p);
  }
  // start the next step
  const prev = p.steps[cur.n - 2];
  const left = p.budgetUsd ? p.budgetUsd - spent(vault, p) : undefined;
  if (left !== undefined && left <= 0.01) { block(p, `Budget used up before step ${cur.n} ($${spent(vault, p).toFixed(2)} of $${p.budgetUsd.toFixed(2)})`); return save(vault, p); }
  const conf = require('./settings').load(vault).agents;
  let maxMinutes = p.maxMinutes;
  if (p.grant) { // every step is a job under the grant: revocation, quota and concurrency apply at each step
    const busy = [...require('./jobs').list(vault, { limit: 500 }), ...GR.list(vault).map((x) => ({ from: x.from, created: x.created, status: GR.TERMINAL.includes(x.state) ? 'done' : 'running' }))];
    try { const auth = require('./grants').authorize(vault, { agent: p.from, project: p.project, computer: 'this computer', model: p.model, tool: 'claude', maxMinutes: p.maxMinutes, jobs: busy, requireGrant: conf.requireGrant === true }); maxMinutes = auth.maxMinutes || maxMinutes; }
    catch (e) { if (/Concurrency limit/.test(e.message)) return p; block(p, `Step ${cur.n} could not start: ${e.message}`); return save(vault, p); }
  }
  const r = GR.create(vault, {
    goal: cur.goal, acceptance: cur.acceptance, assumptions: cur.assumptions, project: p.project, profile: cur.profile, from: p.from, grant: p.grant, needsApproval: false,
    maxRepairs: p.maxRepairs, model: p.model, maxMinutes, budgetUsd: left, context: p.context, fromBranch: prev ? prev.branch : undefined, plan: p.id,
  });
  cur.run = r.id; cur.state = 'running'; log(p, `Step ${cur.n} started as goal run ${r.id}${prev ? ` from step ${prev.n}'s verified branch` : ''}`);
  return save(vault, p);
}

function pass(store) { const out = []; for (const p of list(store.vault)) { if (p.state !== 'running') continue; try { out.push(advance(store, p).state); } catch (e) { const cur = get(store.vault, p.id); if (cur) { block(cur, 'Error: ' + e.message); save(store.vault, cur); } out.push('error'); } } return out; }

/** Status and the training signal: per step and in total. */
function report(vault, p) {
  const steps = p.steps.map((s) => {
    const r = s.run ? GR.get(vault, s.run) : null; const rep = r ? GR.report(r) : null;
    return { n: s.n, goal: s.goal, profile: s.profile, state: s.state, run: s.run, branch: s.branch, first_try_pass: rep ? !!(rep.attempts[0] && rep.attempts[0].verdict === 'pass') : undefined, attempts: rep ? rep.metrics.attempts : 0, repairs: rep ? rep.metrics.repairs : 0, cost_usd: rep ? rep.metrics.cost_usd : 0, minutes: rep ? rep.metrics.minutes : 0, pitfalls_served: rep && rep.attempts[0] && rep.attempts[0].context ? rep.attempts[0].context.pitfalls : undefined, conventions_served: rep && rep.attempts[0] && rep.attempts[0].context ? rep.attempts[0].context.conventions : undefined };
  });
  const sum = (k) => Math.round(steps.reduce((x, s) => x + (s[k] || 0), 0) * 1000) / 1000;
  return {
    id: p.id, title: p.title, state: p.state, terminal: TERMINAL.includes(p.state), project: p.project, requested_by: p.from, grant: p.grant, branch: p.branch, budget_usd: p.budgetUsd, context_mode: p.context,
    steps, metrics: { steps: steps.length, verified: steps.filter((s) => s.state === 'verified').length, first_try_passes: steps.filter((s) => s.first_try_pass).length, attempts: sum('attempts'), repairs: sum('repairs'), cost_usd: sum('cost_usd'), minutes: sum('minutes'), interventions: p.interventions },
    log: (p.log || []).slice(-15),
  };
}

module.exports = { create, get, list, approve, reject, cancel, advance, pass, report, MAX_STEPS, TERMINAL };
