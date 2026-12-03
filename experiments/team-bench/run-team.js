'use strict';
// Arm: an advanced supervisor model plans and reviews; N lower-cost workers do the tasks through the REAL Cortex team
// scheduler (team.js), launcher (teamlaunch.js + AgentRunner), isolated worktrees (workspaces.js) and supervisor merge.
// Usage: node run-team.js <workers> [supervisorModel=opus] [workerModel=sonnet] [label]
// Workers reach a private Cortex (this temp vault) over stdio MCP via CORTEX_AGENT_MCP_CONFIG, never the real one.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TASKS, freshRepo, grade, claude, sum, record } = require('./lib');
const ROOT = path.join(__dirname, '..', '..');
const { Store } = require(path.join(ROOT, 'src', 'store'));
const settings = require(path.join(ROOT, 'src', 'settings'));
const team = require(path.join(ROOT, 'src', 'team'));
const tl = require(path.join(ROOT, 'src', 'teamlaunch'));
const sessions = require(path.join(ROOT, 'src', 'sessions'));
const { AgentRunner } = require(path.join(ROOT, 'src', 'agents'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonIn = (text) => { const m = String(text).match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : null; };

(async () => {
  const workers = process.argv[2] === 'auto' ? 'auto' : Number(process.argv[2] || 2); const sup = process.argv[3] || 'opus'; const wm = process.argv[4] || 'sonnet';
  const label = process.argv[5] || `team-${sup}+${workers}x${wm}`;
  const dir = freshRepo(label); const t0 = Date.now();
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), `team-bench-vault-`)); const store = new Store(vault);
  store.create('project', { title: 'Bench', folder: dir });
  settings.save(vault, { ...settings.load(vault), agents: { ...settings.load(vault).agents, enabled: true, folders: [dir], maxMinutes: 30 } });
  const mcpConf = path.join(vault, 'mcp.json');
  fs.writeFileSync(mcpConf, JSON.stringify({ mcpServers: { cortex: { command: process.execPath, args: [path.join(ROOT, 'bin', 'cortex.js'), 'mcp', '--vault', vault] } } }));
  process.env.CORTEX_AGENT_MCP_CONFIG = mcpConf;

  // 1. supervisor plans (advanced model)
  const planRun = await claude(`You are the lead of a small AI coding team. Split the work below into independent tasks for ${workers} worker(s), one task per file, so workers never edit the same file. Answer with ONLY a JSON object: {"tasks":[{"title":"...","description":"precise spec copied/refined from the work (every rule)","acceptance":["..."],"scope":["src/<file>.js"]}]}. No prose.\n\nWORK:\n${TASKS}`, { cwd: dir, model: sup, maxMinutes: 10, permission: 'plan' });
  let plan; try { plan = jsonIn(planRun.text); } catch { plan = null; }
  if (!plan || !Array.isArray(plan.tasks) || !plan.tasks.length) { console.log(JSON.stringify(record({ arm: label, error: 'supervisor plan unusable', note: planRun.text.slice(0, 500) }))); return; }

  // 2. real scheduler + launcher + workspaces; workers are real Claude Code runs
  const run = team.createRun(store, { project: 'bench', workers, tasks: plan.tasks.map((t) => ({ title: t.title, description: t.description, acceptance: t.acceptance, scope: t.scope })), budget: { maxRuns: plan.tasks.length * 3, maxMinutes: 45 } });
  tl.approve(store, run.runId, { by: 'benchmark', model: wm, maxMinutes: 20 });
  const runner = new AgentRunner(store);
  const jobs = new Set(); const realLaunch = runner.launch.bind(runner); runner.launch = (o) => { const r = realLaunch(o); jobs.add(r.id); return r; };
  const deadline = Date.now() + 45 * 60000;
  for (;;) {
    tl.pass(store, runner);
    const st = team.get(store, run.runId);
    const settled = st.tasks.every((t) => t.status === 'blocked' || (t.status === 'done' && (t.integrated || t.integration_error)));
    if ((settled && !runner.running().length) || Date.now() > deadline || st.budget_exhausted) break;
    await sleep(5000);
  }
  const st = team.get(store, run.runId);
  const workerRuns = [...jobs].map((id) => { const s = sessions.get(vault, id) || {}; const u = s.usage || {}; return { ok: true, cost: s.cost || 0, turns: 0, tokens: { input: u.input || 0, output: u.output || 0, cacheRead: u.cachedInput || 0, cacheWrite: 0 }, model: s.model, status: s.status }; });

  // 3. supervisor reviews the merged result and fixes what is wrong (advanced model)
  const reviewRun = await claude(`You lead an AI team that just finished the work below; their results are merged in this folder. Review each file against its spec, fix any bugs or missed rules directly, run quick checks (node -e ...), and commit. Be efficient: only change what is wrong.\n\nWORK:\n${TASKS}`, { cwd: dir, model: sup, maxMinutes: 15 });
  const g = grade(dir);
  const retries = st.tasks.reduce((a, t) => a + Math.max(0, t.attempts.length - 1), 0);
  console.log(JSON.stringify(record({
    arm: label, supervisor: sup, workerModel: wm, workers, chosenWorkers: (st.budget || {}).workers, workersReason: st.workers_reason, dir, vault, wallMs: Date.now() - t0,
    score: `${g.passed}/${g.total}`, passed: g.passed, total: g.total, perTask: g.results,
    usage: { supervisor: sum([planRun, reviewRun]), workers: sum(workerRuns), total: sum([planRun, reviewRun, ...workerRuns]) },
    workerRuns: workerRuns.length, retries, blocked: st.tasks.filter((t) => t.status === 'blocked').length,
    mergeConflicts: st.tasks.filter((t) => t.integration_error).length, needsUser: st.needs_user,
    tasks: st.tasks.map((t) => ({ title: t.title, status: t.status, attempts: t.attempts.length, integrated: !!t.integrated, error: t.integration_error || undefined })),
    failures: [planRun, reviewRun].filter((r) => !r.ok).length,
  }), null, 1));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
