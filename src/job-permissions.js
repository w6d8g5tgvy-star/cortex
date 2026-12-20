'use strict';
// What an AI-started agent may do on this computer without asking (2.8, docs/design-2.8-grant-permissions.md).
//
// Work an AI asked for (agent_launch jobs, grant jobs, goal runs, jobs on paired computers) used to stall: every Cortex
// call and every command asked for approval, waited 2 minutes for the phone and was then denied. Now:
//  - the job gets its own Cortex server (identity "job", its project only, no tools that start or widen work);
//  - the commands its grant names (presets below) run without asking; a fixed deny list always wins;
//  - anything else is refused at once (--permission-prompts none) and reported on the job as `blocked_on`.
// Only the user creates grants; nothing here lets an agent widen what it may do.
const fs = require('fs');
const path = require('path');

const both = (cmds) => cmds.flatMap((c) => [`Bash(${c}:*)`, `PowerShell(${c}:*)`]);

// Read-only commands. No cat/type/Get-Content: those read any file on the computer; the agent's Read tool already
// reads inside its folder and asks (so: refused) outside it.
const LOOK = ['git status', 'git diff', 'git log', 'git show', 'git branch', 'ls', 'dir', 'pwd', 'Get-ChildItem', 'Get-Location', 'node --version', 'npm --version', 'npm ls'];
const GIT_LOCAL = ['git add', 'git commit', 'git checkout -b', 'git switch -c', 'git stash', 'git restore'];
const PRESETS = ['look', 'test', 'build', 'git-local', 'inspect'];
const DEFAULT_COMMANDS = ['look', 'test'];

// Always refused for AI-started work, whatever a grant or the user's own Claude Code settings allow (deny wins).
const DENY = [
  ...both(['git push', 'git config', 'git remote', 'git credential', 'npm publish', 'npm install', 'npm i', 'npm ci', 'npm exec', 'npx', 'yarn add', 'pnpm add', 'pip install', 'pip3 install', 'winget', 'choco', 'scoop', 'curl', 'wget', 'ssh', 'scp', 'Invoke-WebRequest', 'iwr', 'Invoke-RestMethod', 'irm', 'Start-Process', 'Remove-Item', 'rm -rf', 'rm -r', 'rmdir', 'del', 'reg', 'setx', 'Set-ItemProperty', 'New-ItemProperty']),
  'Read(**/.env)', 'Read(**/.env.*)', 'Read(~/.claude/**)', 'Read(~/.claude.json)', 'Read(~/.ssh/**)', 'Read(~/.cortex-runner/**)',
  'Edit(~/.claude/**)', 'Edit(**/.git/config)', 'Write(~/.claude/**)',
  // the user's own Cortex connectors carry the user's full identity (agent_launch, deletes): a job uses its own server
  'mcp__claude_ai_cortex', 'mcp__claude_ai_cortex_real', 'mcp__claude_ai_Cortex', 'mcp__claude_ai_Cortex_Real',
];

const SAFE_CMD = /^[\w@.:/=+-]+(?: [\w@.:/=+-]+){0,5}$/; // a command prefix: words only, no shell operators or quotes

/** Validate a grant's `commands` (preset names) and `inspect` (extra read-only command prefixes the user lists). */
function validate({ commands, inspect } = {}) {
  const list = [...new Set([].concat(commands === undefined ? DEFAULT_COMMANDS : commands || []).map((c) => String(c).trim()).filter(Boolean))];
  const bad = list.filter((c) => !PRESETS.includes(c));
  if (bad.length) throw new Error(`Unknown command set: ${bad.join(', ')} (choose from ${PRESETS.join(', ')})`);
  const extra = [...new Set([].concat(inspect || []).map((c) => String(c).trim()).filter(Boolean))];
  for (const c of extra) if (c.length > 80 || !SAFE_CMD.test(c)) throw new Error(`"${c.slice(0, 80)}" is not a plain command (letters, digits and . / - : = only, up to 6 words)`);
  for (const c of extra) if (DENY.includes(`Bash(${c.split(' ').slice(0, 2).join(' ')}:*)`) || DENY.includes(`Bash(${c.split(' ')[0]}:*)`)) throw new Error(`"${c}" is never allowed for AI-started work`);
  return { commands: list, inspect: extra };
}

/** The project's own test / build commands, from its package.json scripts. */
function scripts(folder) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8')).scripts || {};
    return { test: s.test ? ['npm test', 'npm run test'] : [], build: s.build ? ['npm run build'] : [] };
  } catch { return { test: [], build: [] }; }
}

/** Claude Code permission rules for a job: { allow, deny }. `commands` are preset names, `inspect` extra prefixes. */
function rules({ commands = [], inspect = [], folder, testCommands = [] } = {}) {
  const s = folder ? scripts(folder) : { test: [], build: [] };
  const allow = ['mcp__cortex__*'];
  if (commands.includes('look')) allow.push(...both(LOOK));
  if (commands.includes('test')) allow.push(...both([...s.test, ...testCommands.filter((c) => SAFE_CMD.test(c))]));
  if (commands.includes('build')) allow.push(...both(s.build));
  if (commands.includes('git-local')) allow.push(...both(GIT_LOCAL));
  if (commands.includes('inspect')) allow.push(...both(inspect.filter((c) => SAFE_CMD.test(c))));
  return { allow: [...new Set(allow)], deny: DENY.slice() };
}

/** --mcp-config JSON giving the agent its own Cortex server, scoped to the job. */
function mcpConfig({ vault, job, project, from }) {
  const args = [path.join(__dirname, '..', 'bin', 'cortex.js'), 'mcp', '--vault', vault, '--job', job];
  if (project) args.push('--project', project);
  if (from) args.push('--from', String(from).replace(/[^\w.\- ]/g, '').slice(0, 60));
  return JSON.stringify({ mcpServers: { cortex: { type: 'stdio', command: process.execPath, args } } });
}

// ---- the job's own Cortex server ----------------------------------------------------------------------------------
// Read and record, in the job's project only. Nothing that starts work, approves, widens, deletes or reaches other projects.
const JOB_TOOLS = new Set(['project_brief', 'memory_search', 'memory_get', 'memory_write', 'memory_update', 'memory_links', 'task_get', 'task_list', 'task_create', 'task_update', 'live_update', 'activity_log', 'messages_check', 'command_complete', 'skill_list', 'skill_get', 'failure_report', 'failures_lookup']);
const BY_ID = new Set(['memory_get', 'memory_update', 'memory_links', 'task_get', 'task_update']);
const WRITES = new Set(['memory_write', 'memory_update', 'task_create', 'task_update']);
const FORCE_PROJECT = new Set(['project_brief', 'memory_search', 'task_list', 'task_create', 'memory_write', 'activity_log', 'live_update', 'failure_report', 'failures_lookup']);

/** Throws when a job's agent calls something outside its scope; otherwise returns the arguments (project filled in). */
function guard(store, job, name, args) {
  if (!JOB_TOOLS.has(name)) throw new Error(`${name} is not available to an agent running a job. Say in your result what you needed; the user decides.`);
  const P = job.project || null;
  const own = (p) => { try { return store.resolveProject(p); } catch { return null; } };
  const a = { ...args };
  if (a.project !== undefined && a.project !== null && a.project !== '') {
    if (!P || own(a.project) !== P) throw new Error(`This job may only use its own project${P ? ` (${P})` : ''}.`);
    a.project = P;
  } else if (FORCE_PROJECT.has(name)) {
    if (!P && WRITES.has(name)) throw new Error('This job has no project, so it cannot save notes or tasks. Put what you found in your result.');
    if (P) a.project = P;
  }
  if (name === 'memory_search') a.scope = 'project';
  if (BY_ID.has(name)) {
    const rec = a.id ? store.get(store.resolve(a.id)) : null;
    const rp = rec ? (rec.kind === 'project' ? rec.slug : rec.meta && rec.meta.project) || null : null;
    if (rec && rp !== P && (WRITES.has(name) || rp)) throw new Error(`This job may only use its own project${P ? ` (${P})` : ''}.`);
  }
  return a;
}

/** permission_denials from a Claude Code result: [{ tool, what }], short and without long arguments. */
function denials(list) {
  const out = [];
  for (const d of [].concat(list || [])) {
    if (!d || typeof d !== 'object') continue;
    const tool = String(d.tool_name || d.tool || '?').slice(0, 60);
    const i = d.tool_input || {};
    let what = i.command || i.file_path || i.url || i.pattern || '';
    what = String(what).replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!out.some((x) => x.tool === tool && x.what === what)) out.push({ tool, what });
    if (out.length >= 20) break;
  }
  return out;
}

const describeDenials = (list) => list.map((d) => (d.what ? `${d.tool}: ${d.what}` : d.tool)).join('; ').slice(0, 300);

module.exports = { PRESETS, DEFAULT_COMMANDS, DENY, LOOK, validate, rules, scripts, mcpConfig, JOB_TOOLS, guard, denials, describeDenials };
