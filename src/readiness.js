'use strict';
// Goal readiness (2.8): before a goal starts, say exactly what it needs and what is missing, in plain words, so a
// first-time user gets ONE short setup list instead of a failed run. Read-only: it never installs anything, never
// downloads, never opens accounts, and never asks for credentials. Setup steps point to the tools' official sites.
//
// Two layers:
//   - Cortex prerequisites for a goal run: agent control on, a project with a linked folder that is allowed and is a git
//     repository, an approved test profile, and (for another AI) an active grant covering the project.
//   - Domain tools, detected from the goal's words (e.g. a Roblox game needs a Luau runtime to test and Rojo to build
//     an importable project; Roblox Studio only for a real playtest). Generic goals need nothing extra.
const fs = require('fs');
const os = require('os');
const path = require('path');
const settings = require('./settings');

function which(bin, env = process.env) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const d of String(env.PATH || env.Path || '').split(path.delimiter)) for (const e of exts) { if (!d) continue; const f = path.join(d, bin + e); try { if (fs.statSync(f).isFile()) return f; } catch { /* next */ } }
  // Common per-user install folders that are often not on PATH yet (toolchain managers).
  const home = env.USERPROFILE || env.HOME || os.homedir();
  for (const d of [path.join(home, '.rokit', 'bin'), path.join(home, '.aftman', 'bin'), path.join(home, '.foreman', 'bin'), path.join(home, '.cargo', 'bin')]) for (const e of exts) { const f = path.join(d, bin + e); try { if (fs.statSync(f).isFile()) return f; } catch { /* next */ } }
  return null;
}

function robloxStudio(env = process.env) {
  const base = env.LOCALAPPDATA; if (!base) return null;
  for (const root of [path.join(base, 'Roblox', 'Versions'), path.join(base, 'Roblox Studio', 'Versions')]) {
    let dirs = []; try { dirs = fs.readdirSync(root); } catch { continue; }
    for (const d of dirs) { const f = path.join(root, d, 'RobloxStudioBeta.exe'); if (fs.existsSync(f)) return f; }
  }
  return null;
}

// Domain definitions. `need`: blocks a verified run. `playtest`: needed only for a real in-engine playtest.
const DOMAINS = {
  roblox: {
    label: 'Roblox game',
    match: /\broblox\b|\bluau\b|\brojo\b|roblox studio/i,
    tools: [
      { id: 'luau-runtime', label: 'A Luau runtime to run tests outside Studio (Lune, or the luau CLI)', need: 'test', find: (env) => which('lune', env) || which('luau', env), setup: 'Install Lune from its official site (lune-org.github.io) or the Luau CLI (luau.org), then reopen the terminal so it is on PATH.' },
      { id: 'rojo', label: 'Rojo, to turn the project files into a place you can open in Roblox Studio', need: 'build', find: (env) => which('rojo', env), setup: 'Install Rojo from its official site (rojo.space).' },
      { id: 'studio', label: 'Roblox Studio, for a real playtest (multiplayer test servers, the actual game engine)', need: 'playtest', find: (env) => robloxStudio(env), setup: 'Install Roblox Studio from create.roblox.com and sign in yourself. Cortex never signs in for you and never publishes a game.' },
    ],
    limits: 'Without Roblox Studio, game logic can be tested with a Luau runtime, but the game is not playtested in the real engine; Cortex will say "not playtested" rather than "playable".',
  },
  node: { label: 'JavaScript / Node.js project', match: /\bnode(\.js)?\b|\bjavascript\b|\btypescript\b|\bnpm\b/i, tools: [{ id: 'node', label: 'Node.js', need: 'test', find: (env) => which('node', env), setup: 'Install Node.js LTS from nodejs.org.' }] },
  python: { label: 'Python project', match: /\bpython\b|\bpytest\b|\bdjango\b|\bflask\b/i, tools: [{ id: 'python', label: 'Python 3', need: 'test', find: (env) => which('python', env) || which('python3', env), setup: 'Install Python 3 from python.org.' }] },
};

function domainsFor(text) { return Object.keys(DOMAINS).filter((k) => DOMAINS[k].match.test(String(text || ''))); }

/**
 * What a goal needs and what is missing. `agent` is who would start it (for the grant check); `env` is injectable for
 * tests. → { ready, can_verify, blockers: [...], steps: [...], checks: [...], domains, limits }
 */
function check(store, { goal = '', project, agent, env = process.env } = {}) {
  const vault = store.vault;
  const checks = [];
  const add = (id, ok, label, fix, level = 'need') => checks.push({ id, ok: !!ok, level, label, ...(ok ? {} : { fix }) });
  const conf = settings.load(vault).agents || {};
  add('agent-control', conf.enabled, 'Agents may be started on this computer', 'Turn on Cortex → Settings → Agent control.');
  add('git', which('git', env), 'Git is installed (goal runs work in isolated git copies)', 'Install Git from git-scm.com.');
  let slug;
  try { slug = project ? store.resolveProject(project) : undefined; } catch { slug = undefined; }
  add('project', slug, project ? `Cortex project "${project}" exists` : 'A Cortex project is chosen', project ? `Create the project "${project}" in Cortex (or ask your AI to with project_create).` : 'Pick or create a project for this goal.');
  const p = slug ? store.get('projects/' + slug) : null;
  const folder = p && p.meta.folder;
  if (slug) {
    add('folder', folder && fs.existsSync(folder), 'The project has a folder on this computer', 'Link a folder to the project in Cortex (project settings → folder).');
    if (folder && fs.existsSync(folder)) {
      add('folder-allowed', require('./agents').folderAllowed(folder, conf.folders), 'Agents are allowed to work in that folder', 'Add the folder in Cortex → Settings → Agent control → allowed folders. Only you can do this.');
      add('git-repo', fs.existsSync(path.join(folder, '.git')), 'The folder is a git repository', 'In the folder, run: git init, then make a first commit.');
    }
    const profs = require('./goalrun').profiles(vault, slug);
    add('test-profile', profs.length, 'An approved test profile exists (the command Cortex runs to check the work)', 'Add one in Cortex → Agents → Test profiles. Only you can define the command an agent\'s work is checked with.');
  }
  if (agent && agent !== 'you') {
    const g = require('./grants').forAgent(vault, agent).active;
    add('grant', g && (!slug || g.projects.includes(slug)), `${agent} has an active grant covering this project`, `Create a grant for "${agent}" in Cortex → Agents → Autonomous work (or approve each run when it is asked). Only you can create grants.`, 'optional');
  }
  const domains = domainsFor(goal);
  for (const d of domains) for (const t of DOMAINS[d].tools) {
    const where = t.find(env);
    checks.push({ id: `${d}:${t.id}`, ok: !!where, level: t.need === 'playtest' ? 'playtest' : 'need', label: t.label, ...(where ? { found: where } : { fix: t.setup }) });
  }
  const blockers = checks.filter((c) => !c.ok && c.level === 'need');
  const later = checks.filter((c) => !c.ok && c.level !== 'need');
  return {
    ready: blockers.length === 0,
    can_verify: blockers.length === 0,
    can_playtest: domains.length ? checks.filter((c) => c.level === 'playtest').every((c) => c.ok) : undefined,
    domains: domains.map((d) => DOMAINS[d].label),
    blockers: blockers.map((c) => c.label),
    steps: [...blockers, ...later].map((c, i) => `${i + 1}. ${c.fix}${c.level === 'playtest' ? ' (only for a real playtest)' : c.level === 'optional' ? ' (optional: without it, each run waits for your approval)' : ''}`),
    checks,
    limits: domains.map((d) => DOMAINS[d].limits).filter(Boolean),
    note: 'Read-only check: Cortex installed nothing, signed in to nothing and changed no settings.',
  };
}

module.exports = { check, domainsFor, which, robloxStudio, DOMAINS };
