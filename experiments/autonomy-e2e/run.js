'use strict';
// 2.7 end-to-end: an OUTSIDE client drives Cortex through the same remote connector route ChatGPT uses
// (/mcp/<connector link>, requests marked as coming through a tunnel, so nothing is treated as local).
// Clean room: a brand-new vault and a disposable git project; the server is this branch, started by this script.
// Workers are REAL Claude Code runs (Sonnet); they talk to this private vault only (CORTEX_AGENT_MCP_CONFIG).
// Covers: discovery, permission denials, grant scope, idempotency, a real goal verified by the independent evaluator,
// an impossible goal that must escalate after bounded repair, cancel, crash + restart recovery, revoked grant, pause.
// Usage: node experiments/autonomy-e2e/run.js [model=sonnet]
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const MODEL = process.argv[2] || 'sonnet';
const PORT = 7793;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-e2e27-'));
const vault = path.join(work, 'vault'); const repo = path.join(work, 'calc'); const hidden = path.join(work, 'held-out');
const out = { started: new Date().toISOString(), model: MODEL, branchCommit: spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim(), steps: [], runs: {} };
const step = (name, ok, detail) => { out.steps.push({ name, ok: !!ok, detail }); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 300) : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- fixture ----------
const w = (f, s) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
w(path.join(repo, 'src', 'add.js'), "module.exports = function add(a, b) { throw new Error('not implemented'); };\n");
w(path.join(repo, 'src', 'clamp.js'), "module.exports = function clamp(x, lo, hi) { throw new Error('not implemented'); };\n");
w(path.join(repo, 'src', 'fib.js'), "module.exports = function fib(n) { throw new Error('not implemented'); };\n");
w(path.join(repo, 'test', 'calc.test.js'), "const assert = require('assert');\nassert.strictEqual(require('../src/add')(2, 3), 5);\nassert.strictEqual(require('../src/clamp')(5, 0, 3), 3);\nassert.strictEqual(require('../src/clamp')(-1, 0, 3), 0);\n");
w(path.join(repo, 'test-impossible', 'fib.test.js'), "const assert = require('assert');\nconst fib = require('../src/fib');\nassert.strictEqual(fib(10), 55);\nassert.strictEqual(fib(10), 56); // contradictory on purpose: no correct implementation can pass\n");
w(path.join(repo, 'run.js'), "const fs=require('fs'),path=require('path');const dirs=process.argv.slice(2);for(const d of dirs){if(!fs.existsSync(d))continue;for(const f of fs.readdirSync(d))if(f.endsWith('.test.js')){require(path.resolve(d,f));console.log('ok '+d+'/'+f);}}\n");
w(path.join(repo, 'README.md'), '# calc\nSmall functions in src/. Tests: node run.js test\n');
w(path.join(hidden, 'more.test.js'), "const assert = require('assert');\nconst add = require('../src/add'); const clamp = require('../src/clamp');\nassert.strictEqual(add(-4, 10), 6); assert.strictEqual(add(0.5, 0.25), 0.75);\nassert.strictEqual(clamp(2, 0, 3), 2); assert.strictEqual(clamp(3, 0, 3), 3); assert.strictEqual(clamp(-0.5, -1, 1), -0.5);\n");
const git = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' });
git('init', '-q'); git('add', '-A'); git('-c', 'user.name=e2e', '-c', 'user.email=e2e@localhost', 'commit', '-q', '-m', 'fixture');

// fresh vault with agent control on for this folder only
fs.mkdirSync(path.join(vault, '.cortex'), { recursive: true });
fs.writeFileSync(path.join(vault, '.cortex', 'settings.json'), JSON.stringify({ updates: { auto: false }, agents: { enabled: true, folders: [repo], permission: 'acceptEdits', maxMinutes: 15 }, backups: { daily: false } }, null, 2));
const mcpConf = path.join(work, 'agent-mcp.json');
fs.writeFileSync(mcpConf, JSON.stringify({ mcpServers: { cortex: { command: process.execPath, args: [path.join(ROOT, 'bin', 'cortex.js'), 'mcp', '--vault', vault] } } }));

// ---------- server (this branch) ----------
let srv = null;
function startServer() {
  const env = { ...process.env }; for (const k of Object.keys(env)) if (/^CORTEX_/.test(k)) delete env[k];
  env.CORTEX_AGENT_MCP_CONFIG = mcpConf;
  srv = spawn(process.execPath, [path.join(ROOT, 'bin', 'cortex.js'), 'start', '--vault', vault, '--port', String(PORT)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', () => {}); srv.stderr.on('data', () => {});
}
function killServerTree() { // simulates the PC losing power: server AND its agent children die at once
  if (!srv) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(srv.pid), '/T', '/F']); else { try { process.kill(-srv.pid, 'SIGKILL'); } catch { srv.kill('SIGKILL'); } }
  srv = null;
}
const req = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } }, (x) => { let s = ''; x.on('data', (c) => (s += c)); x.on('end', () => resolve({ status: x.statusCode, headers: x.headers, body: s })); });
  r.on('error', reject); if (body) r.write(JSON.stringify(body)); r.end();
});
async function waitUp() { for (let i = 0; i < 60; i++) { try { const r = await req('GET', '/healthz'); if (r.status === 200) return; } catch { /* not yet */ } await sleep(500); } throw new Error('server did not start'); }
const api = async (method, p, body) => { const r = await req(method, p, body); if (r.status >= 400) throw new Error(`${p}: ${r.status} ${r.body}`); return JSON.parse(r.body || '{}'); };

// ---------- the outside client (connector route, tunnel headers) ----------
const token = () => JSON.parse(fs.readFileSync(path.join(vault, '.cortex', 'settings.json'), 'utf8')).connector.token; // never printed
let sid = null; let rpcId = 0;
const REMOTE = { 'x-forwarded-for': '198.51.100.7', 'cf-connecting-ip': '198.51.100.7' };
async function rpc(method, params) {
  const r = await req('POST', '/mcp/' + encodeURIComponent(token()), { jsonrpc: '2.0', id: ++rpcId, method, params }, { ...REMOTE, ...(sid ? { 'mcp-session-id': sid } : {}) });
  if (r.headers['mcp-session-id']) sid = r.headers['mcp-session-id'];
  const j = JSON.parse(r.body); if (j.error) throw new Error(j.error.message); return j.result;
}
async function call(name, args = {}) {
  const res = await rpc('tools/call', { name, arguments: args });
  const text = res.content && res.content[0] && res.content[0].text;
  if (res.isError) throw new Error(text);
  try { return JSON.parse(text); } catch { return text; }
}
async function connect() { sid = null; await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-outside-client', version: '1' } }); }
const refused = async (fn, re) => { try { await fn(); return false; } catch (e) { return re.test(e.message) ? e.message : false; } };
async function until(id, pred, minutes) { const end = Date.now() + minutes * 60000; let r; while (Date.now() < end) { r = await call('goal_status', { id }); if (pred(r)) return r; await sleep(5000); } return r; }

(async () => {
  startServer(); await waitUp();
  step('fresh vault, server up', true, (await api('GET', '/healthz')).version);
  await api('POST', '/api/items', { kind: 'project', title: 'E2E calc', folder: repo });
  await api('POST', '/api/test-profiles', { project: 'e2e-calc', profiles: [
    { name: 'unit', command: ['node', 'run.js', 'test', 'held-out'], protect: ['test/', 'run.js'], hidden: { dir: hidden, dest: 'held-out' }, timeoutSec: 120 },
    { name: 'impossible', command: ['node', 'run.js', 'test-impossible'], protect: ['test-impossible/', 'run.js'], timeoutSec: 60 },
  ] });

  // discovery from the outside client
  await connect();
  const tl = await rpc('tools/list', {});
  const need = ['goal_start', 'goal_status', 'goal_cancel', 'test_profiles', 'my_grant', 'agent_launch', 'agent_jobs', 'agent_job_cancel', 'agent_job_retry', 'computers', 'release_status'];
  const names = tl.tools.map((t) => t.name);
  out.schemas = tl.tools.filter((t) => need.includes(t.name)).map((t) => ({ name: t.name, inputSchema: t.inputSchema }));
  step('outside client discovers the 2.7 tools over the connector route', need.every((x) => names.includes(x)), `${tl.tools.length} tools`);
  step('no shell tool is exposed', !names.some((x) => /shell|exec_command|run_command/.test(x)));
  const tunnelGrant = await req('POST', '/api/grants', { agent: 'e2e-outside-client', projects: ['e2e-calc'] }, REMOTE);
  step('a tunnelled request cannot create a grant', tunnelGrant.status === 401 || tunnelGrant.status === 403, `HTTP ${tunnelGrant.status}`);

  // permission denials before any grant (require-grant mode on)
  await api('POST', '/api/grants/require', { on: true });
  step('no grant → goal_start refused', await refused(() => call('goal_start', { goal: 'x', project: 'e2e-calc', profile: 'unit' }), /no grant/));
  const g = await api('POST', '/api/grants', { agent: 'e2e-outside-client', projects: ['e2e-calc'], maxConcurrent: 2, jobsPerDay: 20, maxMinutesPerJob: 12, autoApprove: true, days: 1, models: [MODEL] });
  step('my_grant shows the user-set scope', (await call('my_grant')).grant.id === g.id);
  step('model outside the grant refused', await refused(() => call('goal_start', { goal: 'x', project: 'e2e-calc', profile: 'unit', model: 'claude-opus-5-5' }), /outside your grant/));
  step('project outside the grant refused', await refused(() => call('goal_start', { goal: 'x', project: 'other', profile: 'unit' }), /outside your grant/));
  step('unknown test profile refused', await refused(() => call('goal_start', { goal: 'x', project: 'e2e-calc', profile: 'rm -rf' }), /No approved test profile/));

  // A: real goal; B: impossible goal (must escalate after 1 repair). Run in parallel (grant allows 2 at once).
  const goalA = 'Implement add(a, b) in src/add.js (returns the sum) and clamp(x, lo, hi) in src/clamp.js (limits x to the range lo..hi). Keep the exported function names.';
  const A = await call('goal_start', { goal: goalA, project: 'e2e-calc', profile: 'unit', acceptance: ['add returns a + b for any numbers', 'clamp returns lo if x < lo, hi if x > hi, otherwise x'], max_repairs: 1, idempotency_key: 'e2e-A', model: MODEL });
  const A2 = await call('goal_start', { goal: 'duplicate request after a timeout', project: 'e2e-calc', profile: 'unit', idempotency_key: 'e2e-A' });
  step('retrying goal_start with the same idempotency_key returns the same run', A2.id === A.id && A2.reused === true);
  const B = await call('goal_start', { goal: 'Implement fib(n) in src/fib.js (Fibonacci, fib(0)=0, fib(1)=1) so the tests in test-impossible pass.', project: 'e2e-calc', profile: 'impossible', max_repairs: 1, model: MODEL });
  step('third concurrent run refused by the grant', await refused(() => call('goal_start', { goal: 'third', project: 'e2e-calc', profile: 'unit' }), /Concurrency limit/));
  const a = await until(A.id, (r) => r.terminal, 25); out.runs.A = a;
  step('real goal A verified by the independent evaluator (visible + held-out tests)', a.state === 'verified', { state: a.state, attempts: a.metrics.attempts, minutes: a.metrics.minutes, cost: a.metrics.cost_usd, last: a.attempts.slice(-1)[0] && a.attempts.slice(-1)[0].reasons });
  const b = await until(B.id, (r) => r.terminal, 30); out.runs.B = b;
  step('impossible goal B escalated after bounded repair (no endless retries)', b.state === 'escalated' && b.metrics.attempts === 2, { state: b.state, attempts: b.metrics.attempts, tamper: b.attempts.map((x) => x.tamper && x.tamper.ok) });

  // C: cancel while working
  const C = await call('goal_start', { goal: 'Rewrite src/clamp.js with JSDoc comments and input validation (throw TypeError for non-numbers), keeping behaviour.', project: 'e2e-calc', profile: 'unit', max_repairs: 0, model: MODEL });
  const cw = await until(C.id, (r) => r.state === 'working' || r.terminal, 3);
  await call('goal_cancel', { id: C.id, reason: 'e2e: testing stop' });
  await sleep(15000); // the server loop stops the agent on its next pass
  const c = await call('goal_status', { id: C.id }); out.runs.C = c;
  const runningAfter = JSON.parse((await req('GET', '/api/goals')).body);
  step('cancel stops a working run', cw.state === 'working' && c.state === 'cancelled', { before: cw.state, after: c.state });

  // D: crash + restart recovery
  const D = await call('goal_start', { goal: 'Add a function sub(a, b) in a new file src/sub.js (returns a - b) and make add.js and clamp.js correct if they are not.', project: 'e2e-calc', profile: 'unit', max_repairs: 2, model: MODEL });
  const dw = await until(D.id, (r) => r.state === 'working' || r.terminal, 3);
  await sleep(20000);
  killServerTree();
  step('server and its agents killed mid-run (simulated power loss)', dw.state === 'working');
  await sleep(3000); startServer(); await waitUp(); await connect();
  const d = await until(D.id, (r) => r.terminal, 30); out.runs.D = d;
  step('after restart the run resumed from disk and finished', d.state === 'verified' || d.state === 'escalated', { state: d.state, attempts: d.metrics.attempts, log: d.log.slice(-4).map((x) => x.msg) });

  // revoke + pause
  await api('POST', '/api/grants/revoke', { id: g.id });
  step('revoked grant → goal_start refused', await refused(() => call('goal_start', { goal: 'after revoke', project: 'e2e-calc', profile: 'unit' }), /revoked/));
  await api('POST', '/api/grants', { agent: 'e2e-outside-client', projects: ['e2e-calc'], autoApprove: true, days: 1 });
  await api('POST', '/api/pause', { paused: true, reason: 'e2e' });
  step('paused → goal_start refused', await refused(() => call('goal_start', { goal: 'while paused', project: 'e2e-calc', profile: 'unit' }), /paused/));
  await api('POST', '/api/pause', { paused: false });

  // audit
  const acts = JSON.parse((await req('GET', '/api/state')).body).activity || [];
  const kinds = [...new Set(acts.map((x) => x.action).filter((x) => /^(goal|grant|testprofiles)\./.test(x)))];
  step('audit log records goal/grant actions', kinds.includes('goal.start') && kinds.includes('grant.create') && kinds.includes('grant.revoke') && kinds.includes('goal.denied'), kinds.join(', '));
  step('main branch untouched (verified work stays on candidate branches)', /not implemented/.test(fs.readFileSync(path.join(repo, 'src', 'add.js'), 'utf8')));

  const runs = Object.values(out.runs);
  out.summary = {
    passed: out.steps.filter((s) => s.ok).length, total: out.steps.length,
    goal_runs: runs.length, verified: runs.filter((r) => r.state === 'verified').length,
    cost_usd: Math.round(runs.reduce((s, r) => s + (r.metrics.cost_usd || 0), 0) * 10000) / 10000,
    minutes: Math.round(runs.reduce((s, r) => s + r.metrics.minutes, 0) * 10) / 10,
    interventions: runs.reduce((s, r) => s + r.metrics.interventions, 0),
    intervention_rate: Math.round((runs.reduce((s, r) => s + r.metrics.interventions, 0) / Math.max(1, runs.length)) * 100) / 100,
    repairs: runs.reduce((s, r) => s + r.metrics.repairs, 0),
  };
  out.finished = new Date().toISOString(); out.work = work;
  fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
  const f = path.join(__dirname, 'results', `e2e-${out.started.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(f, JSON.stringify(out, null, 2));
  console.log('\nSUMMARY ' + JSON.stringify(out.summary) + '\nwritten ' + f);
  killServerTree();
  process.exit(out.summary.passed === out.summary.total ? 0 : 1);
})().catch((e) => { console.error('E2E ERROR', e); killServerTree(); process.exit(2); });
