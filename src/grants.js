'use strict';
// Scoped, revocable grants: what one outside AI (for example "connector app" = ChatGPT) may start through Cortex.
// Only the user creates, changes or revokes grants (dashboard / local API). No MCP tool can create or widen one, so an
// agent can never extend its own authority. A grant limits projects, computers, models, how many jobs run at once,
// jobs per day, minutes per job, and when it expires. With autoApprove the jobs inside it skip per-job approval.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const fileOf = (vault) => path.join(vault, '.cortex', 'grants.json');
const LIMITS = { maxConcurrent: 10, jobsPerDay: 200, maxMinutesPerJob: 600, days: 90 };

function load(vault) { try { return JSON.parse(fs.readFileSync(fileOf(vault), 'utf8')); } catch { return { grants: [] }; } }
function save(vault, d) {
  fs.mkdirSync(path.dirname(fileOf(vault)), { recursive: true });
  fs.writeFileSync(fileOf(vault) + '.tmp', JSON.stringify(d, null, 2));
  fs.renameSync(fileOf(vault) + '.tmp', fileOf(vault));
}

const list_ = (v) => [...new Set([].concat(v || []).map((x) => String(x).trim()).filter(Boolean))].slice(0, 50);
function int(v, name, min, max, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be between ${min} and ${max}`);
  return Math.round(n);
}

function status(g, now = Date.now()) {
  if (g.revoked) return 'revoked';
  if (g.expiresAt && Date.parse(g.expiresAt) <= now) return 'expired';
  return 'active';
}

/** Create a grant (user only). `projects`, `computers` and `models` are allowlists; empty computers = this computer only. */
function create(vault, { agent, projects, computers, models, tools, maxConcurrent, jobsPerDay, maxMinutesPerJob, days, autoApprove = false, note, commands, inspect } = {}, by = 'you') {
  const cmd = require('./job-permissions').validate({ commands, inspect }); // what its jobs may run without asking (default look + test)
  agent = String(agent || '').trim();
  if (!agent || agent.length > 80) throw new Error('Say which agent this grant is for (its name as shown on the Agents page)');
  projects = list_(projects);
  if (!projects.length) throw new Error('A grant needs at least one project');
  const g = {
    id: 'grant-' + crypto.randomBytes(5).toString('hex'), agent, projects,
    computers: list_(computers).length ? list_(computers) : ['this computer'],
    models: list_(models), // empty = the computer's default model only
    tools: list_(tools).filter((t) => ['claude', 'codex'].includes(t)).length ? list_(tools).filter((t) => ['claude', 'codex'].includes(t)) : ['claude'],
    maxConcurrent: int(maxConcurrent, 'maxConcurrent', 1, LIMITS.maxConcurrent, 1),
    jobsPerDay: int(jobsPerDay, 'jobsPerDay', 1, LIMITS.jobsPerDay, 10),
    maxMinutesPerJob: int(maxMinutesPerJob, 'maxMinutesPerJob', 1, LIMITS.maxMinutesPerJob, 30),
    autoApprove: autoApprove === true,
    commands: cmd.commands, inspect: cmd.inspect.length ? cmd.inspect : undefined,
    created: new Date().toISOString(), by,
    expiresAt: new Date(Date.now() + int(days, 'days', 1, LIMITS.days, 7) * 86400000).toISOString(),
    note: note ? String(note).slice(0, 300) : undefined,
  };
  const d = load(vault); d.grants.push(g); save(vault, d);
  return g;
}

function revoke(vault, id, by = 'you') {
  const d = load(vault); const g = d.grants.find((x) => x.id === id);
  if (!g) throw new Error('Grant not found');
  if (!g.revoked) { g.revoked = true; g.revokedAt = new Date().toISOString(); g.revokedBy = by; save(vault, d); }
  return g;
}

function list(vault) { return load(vault).grants.map((g) => ({ ...g, status: status(g) })); }

/** The agent's grants: { active, inactive } (inactive = expired or revoked, newest first). */
function forAgent(vault, agent) {
  const mine = load(vault).grants.filter((g) => g.agent === agent).sort((a, b) => (a.created < b.created ? 1 : -1));
  return { active: mine.find((g) => status(g) === 'active') || null, inactive: mine.filter((g) => status(g) !== 'active') };
}

/**
 * Decide whether `agent` may start this job. Returns { grant, needsApproval, maxMinutes } or throws a plain reason.
 * `jobs` is the job list (to count concurrency and the daily quota). `requireGrant` refuses agents with no grant.
 * Agents with no grant at all keep the old behaviour (every job waits for the user) unless requireGrant is on.
 */
function authorize(vault, { agent, project, computer, model, tool = 'claude', maxMinutes, jobs = [], requireGrant = false, now = Date.now() }) {
  const { active, inactive } = forAgent(vault, agent);
  if (!active) {
    if (inactive.length) throw new Error(`Your grant ${inactive[0].id} is ${status(inactive[0], now)}. Only the user can give you a new one (Cortex → Agents → Grants).`);
    if (requireGrant) throw new Error('You have no grant to start agents. Only the user can give you one (Cortex → Agents → Grants).');
    return { grant: null, needsApproval: true, maxMinutes };
  }
  const g = active;
  if (!project) throw new Error(`Your grant only covers these projects: ${g.projects.join(', ')}. Say which one.`);
  if (!g.projects.includes(project)) throw new Error(`Project "${project}" is outside your grant (allowed: ${g.projects.join(', ')}).`);
  const comp = String(computer || 'this computer').toLowerCase();
  if (!g.computers.map((c) => c.toLowerCase()).includes(comp)) throw new Error(`Computer "${computer}" is outside your grant (allowed: ${g.computers.join(', ')}).`);
  if (!g.tools.includes(tool)) throw new Error(`${tool} is outside your grant (allowed: ${g.tools.join(', ')}).`);
  if (model && !g.models.includes(model)) throw new Error(`Model "${model}" is outside your grant (allowed: ${g.models.length ? g.models.join(', ') : 'the computer\'s default model only'}).`);
  const mine = jobs.filter((j) => j.from === agent);
  const activeNow = mine.filter((j) => ['needs-approval', 'queued', 'running'].includes(j.status)).length;
  if (activeNow >= g.maxConcurrent) throw new Error(`Concurrency limit reached: ${activeNow} of ${g.maxConcurrent} jobs already waiting or running. Wait for one to finish or cancel one.`);
  const today = mine.filter((j) => j.status !== 'rejected' && now - Date.parse(j.created) < 86400000).length; // jobs the user declined never ran
  if (today >= g.jobsPerDay) throw new Error(`Daily quota reached: ${today} of ${g.jobsPerDay} jobs in the last 24 hours.`);
  if (maxMinutes !== undefined && maxMinutes !== null && maxMinutes !== '' && Number(maxMinutes) > g.maxMinutesPerJob) throw new Error(`max_minutes ${maxMinutes} is above your grant's limit of ${g.maxMinutesPerJob}.`);
  return { grant: g, needsApproval: !g.autoApprove, maxMinutes: maxMinutes ? Number(maxMinutes) : g.maxMinutesPerJob };
}

/** What an agent may see about its own grant. */
function view(g) {
  if (!g) return null;
  const { by, ...rest } = g;
  return { ...rest, status: status(g) };
}

/** What a job may run without asking: its grant's command sets (grants from before 2.8 have none), or the default for
 * jobs the user approves one by one. */
function jobCommands(vault, j) {
  if (j.grant) { const g = load(vault).grants.find((x) => x.id === j.grant); return { commands: (g && g.commands) || [], inspect: (g && g.inspect) || [] }; }
  return { commands: require('./job-permissions').DEFAULT_COMMANDS.slice(), inspect: [] };
}

module.exports = { create, revoke, list, forAgent, authorize, view, status, jobCommands, LIMITS };
