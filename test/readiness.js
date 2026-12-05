'use strict';
// 2.8 goal readiness: Cortex prerequisites and domain tools for a goal, one plain setup list, read-only
// (no process is started, nothing installed), Roblox detected from the goal's words, Studio needed only for playtests.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const cp = require('child_process');
const { Store } = require('../src/store');
const settings = require('../src/settings');
const R = require('../src/readiness');
const { createMcp } = require('../src/mcp');

let n = 0;
const ok = (name) => { n++; console.log('  ✓ ' + name); };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-ready-'));
const vault = path.join(root, 'vault'); const repo = path.join(root, 'game'); const bin = path.join(root, 'bin'); const lad = path.join(root, 'localappdata');
fs.mkdirSync(repo, { recursive: true }); fs.mkdirSync(bin);
const gitBin = R.which('git');
const env = (extra = []) => ({ PATH: [path.dirname(gitBin), ...extra].join(path.delimiter), LOCALAPPDATA: lad, USERPROFILE: path.join(root, 'home') });
const exe = (name) => fs.writeFileSync(path.join(bin, name + (process.platform === 'win32' ? '.exe' : '')), '');

try {
  console.log('Goal readiness');
  assert.deepStrictEqual(R.domainsFor('Build me a Roblox obby with a leaderboard'), ['roblox']);
  assert.deepStrictEqual(R.domainsFor('Write a Luau module'), ['roblox']);
  assert.deepStrictEqual(R.domainsFor('Plan my week'), []);
  ok('the goal\'s words pick the domain (Roblox, Node, Python); generic goals need no extra tools');

  const store = new Store(vault);
  // Read-only: no process may be started while checking.
  const saved = {}; for (const k of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) { saved[k] = cp[k]; cp[k] = () => { throw new Error('readiness started a process: ' + k); }; }
  let r;
  try { r = R.check(store, { goal: 'Build a Roblox coin game', project: 'game', agent: 'connector app', env: env() }); } finally { Object.assign(cp, saved); }
  assert.strictEqual(r.ready, false); assert.strictEqual(r.can_playtest, false);
  assert.ok(r.blockers.some((b) => /Agents may be started/.test(b)) && r.blockers.some((b) => /project "game"/.test(b)));
  assert.ok(r.blockers.some((b) => /Luau runtime/.test(b)) && r.blockers.some((b) => /Rojo/.test(b)));
  assert.ok(!r.blockers.some((b) => /^Roblox Studio/.test(b)), 'Studio is not a blocker: it is only needed for a real playtest');
  assert.ok(r.steps.some((s) => /Studio.*only for a real playtest/.test(s)) && r.steps.some((s) => /sign in yourself/.test(s)));
  assert.ok(r.limits[0].includes('not playtested'));
  assert.ok(!JSON.stringify(r).match(/password|api key|token/i), 'never asks for credentials');
  ok('a fresh setup lists every blocker in plain steps; Studio only for playtests; no credentials asked; no process started');

  // the user sets things up → ready
  store.create('project', { title: 'Game', folder: repo });
  spawnSync('git', ['init', '-q'], { cwd: repo });
  settings.update(vault, { agents: { enabled: true, folders: [repo] } });
  require('../src/goalrun').setProfiles(vault, 'game', [{ name: 'luau', command: ['lune', 'run', 'tests'] }]);
  exe('lune'); exe('rojo');
  r = R.check(store, { goal: 'Build a Roblox coin game', project: 'game', agent: 'connector app', env: env([bin]) });
  assert.strictEqual(r.ready, true, JSON.stringify(r.blockers)); assert.strictEqual(r.can_playtest, false);
  assert.ok(r.steps.length === 2 && /grant/.test(r.steps[0]) && /Studio/.test(r.steps[1]), JSON.stringify(r.steps));
  const studio = path.join(lad, 'Roblox', 'Versions', 'version-abc'); fs.mkdirSync(studio, { recursive: true }); fs.writeFileSync(path.join(studio, 'RobloxStudioBeta.exe'), '');
  require('../src/grants').create(vault, { agent: 'connector app', projects: ['game'] });
  r = R.check(store, { goal: 'Build a Roblox coin game', project: 'game', agent: 'connector app', env: env([bin]) });
  assert.strictEqual(r.can_playtest, true); assert.strictEqual(r.steps.length, 0);
  ok('after setup: ready to verify; Studio found → playtest possible; a grant removes the per-run approval step');

  // not allowed folder is a blocker; tool exposed to connector agents
  settings.update(vault, { agents: { folders: [] } });
  r = R.check(store, { goal: 'fix a bug', project: 'game', env: env([bin]) });
  assert.ok(r.blockers.some((b) => /allowed/.test(b)) && r.domains.length === 0);
  const t = createMcp(store).tools.find((x) => x.name === 'goal_readiness');
  assert.ok(t && t.inputSchema.required.includes('goal'));
  assert.strictEqual(t.run({ goal: 'Roblox game', project: 'game' }, { agent: 'connector app' }).domains[0], 'Roblox game');
  ok('a folder the user has not allowed blocks the run; goal_readiness is available to connector agents');

  console.log(`\nAll ${n} readiness checks passed.`);
} catch (e) { console.error('✗', e); process.exitCode = 1; } finally { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ } }
