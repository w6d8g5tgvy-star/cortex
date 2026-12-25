'use strict';
// 2.7 scoped revocable grants: user-only creation, project/computer/model/tool allowlists, concurrency and daily quota,
// time ceiling, expiry, revocation, require-grant mode, auto-approve inside scope, and the HTTP API's local-only rule.
const assert = require('assert');
const { freePort } = require('./helpers/server');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Store } = require('../src/store');
const settings = require('../src/settings');
const jobs = require('../src/jobs');
const G = require('../src/grants');
const { createMcp } = require('../src/mcp');

let n = 0;
const ok = (name) => { n++; console.log('  ✓ ' + name); };

const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-grants-'));
const store = new Store(vault);
store.create('project', { title: 'Demo' });
store.create('project', { title: 'Secret' });
settings.update(vault, { agents: { enabled: true } });
const tool = (name) => createMcp(store).tools.find((t) => t.name === name);
const launch = (args, agent = 'connector app') => tool('agent_launch').run(args, { agent });

(async () => {
  console.log('Grants');

  const names = createMcp(store).tools.map((t) => t.name);
  assert.ok(names.includes('my_grant'));
  assert.ok(!names.some((x) => /grant_(create|update|extend)|create_grant/.test(x)), 'no tool can create or widen a grant');
  assert.strictEqual(tool('my_grant').run({}, { agent: 'connector app' }).grant, null);
  const first = launch({ prompt: 'one', project: 'demo' });
  assert.strictEqual(first.state, 'awaiting_approval', 'no grant: old behaviour, the user approves each job');
  jobs.reject(vault, first.id);
  ok('agents cannot grant themselves anything; without a grant every job waits for the user');

  assert.throws(() => G.create(vault, { agent: 'connector app' }), /at least one project/);
  assert.throws(() => G.create(vault, { agent: '', projects: ['demo'] }), /which agent/);
  assert.throws(() => G.create(vault, { agent: 'x', projects: ['demo'], maxConcurrent: 99 }), /maxConcurrent/);
  const g = G.create(vault, { agent: 'connector app', projects: ['demo'], maxConcurrent: 2, jobsPerDay: 3, maxMinutesPerJob: 15, autoApprove: true, days: 1 });
  assert.deepStrictEqual(g.computers, ['this computer']); assert.deepStrictEqual(g.tools, ['claude']); assert.deepStrictEqual(g.models, []);
  const mine = tool('my_grant').run({}, { agent: 'connector app' }).grant;
  assert.strictEqual(mine.id, g.id); assert.strictEqual(mine.status, 'active');
  assert.strictEqual(tool('my_grant').run({}, { agent: 'codex' }).grant, null, 'grants are per agent');
  ok('the user creates a grant with safe defaults (this computer, Claude, default model); the agent can read its own');

  assert.throws(() => launch({ prompt: 'x', project: 'secret' }), /outside your grant/);
  assert.throws(() => launch({ prompt: 'x' }), /Say which one/);
  assert.throws(() => launch({ prompt: 'x', project: 'demo', model: 'claude-opus-5-5' }), /Model .* outside your grant/);
  assert.throws(() => launch({ prompt: 'x', project: 'demo', tool: 'codex' }), /codex is outside your grant/);
  assert.throws(() => launch({ prompt: 'x', project: 'demo', max_minutes: 60 }), /above your grant's limit of 15/);
  assert.ok(store.recentActivity({ limit: 20 }).some((x) => x.action === 'agent.launch.denied'), 'denials are audited');
  assert.throws(() => launch({ prompt: 'x', project: 'does-not-exist' }), /outside your grant/, 'unknown projects do not reveal which projects exist');
  // Through the real JSON-RPC path: `model` on agent_launch is the WORKER's model and must reach the grant check
  // (it used to be stripped as "the caller's own model", so a model limit could be bypassed).
  const m = createMcp(store); const sess = {};
  await m.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'connector app' } } }, sess);
  const viaRpc = await m.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agent_launch', arguments: { prompt: 'x', project: 'demo', model: 'claude-opus-5-5' } } }, sess);
  assert.ok(viaRpc.result.isError && /Model .* outside your grant/.test(viaRpc.result.content[0].text), 'worker model is checked over MCP: ' + JSON.stringify(viaRpc.result));
  assert.notStrictEqual(sess.model, 'claude-opus-5-5', 'the worker model is not recorded as the caller\'s model');
  ok('out-of-scope project, model, tool and time limit are refused and logged');

  const a = launch({ prompt: 'Build the thing', project: 'demo' });
  assert.strictEqual(a.state, 'queued', 'auto-approved inside the grant'); assert.strictEqual(a.grant, g.id); assert.strictEqual(a.max_minutes, 15);
  const b = launch({ prompt: 'Build the other thing', project: 'demo', max_minutes: 5 });
  assert.strictEqual(b.max_minutes, 5);
  assert.throws(() => launch({ prompt: 'third', project: 'demo' }), /Concurrency limit reached: 2 of 2/);
  ok('inside the grant jobs skip per-job approval, take its time limit, and stop at the concurrency limit');

  jobs.patch(vault, b.id, { status: 'done' });
  const c = launch({ prompt: 'third', project: 'demo' });
  jobs.patch(vault, c.id, { status: 'done' }); jobs.patch(vault, a.id, { status: 'error' });
  assert.throws(() => launch({ prompt: 'fourth', project: 'demo' }), /Daily quota reached: [34] of 3/);
  assert.throws(() => tool('agent_job_retry').run({ id: a.id }, { agent: 'connector app' }), /Daily quota/);
  assert.throws(() => tool('agent_job_retry').run({ id: a.id }, { agent: 'codex' }), /only retry jobs you started/);
  ok('the daily quota covers launches and retries; agents only retry their own jobs');

  G.revoke(vault, g.id);
  assert.throws(() => launch({ prompt: 'after revoke', project: 'demo' }), /is revoked/);
  assert.strictEqual(tool('my_grant').run({}, { agent: 'connector app' }).last.status, 'revoked');
  const g2 = G.create(vault, { agent: 'connector app', projects: ['demo'], days: 1 });
  const d = JSON.parse(fs.readFileSync(path.join(vault, '.cortex', 'grants.json'), 'utf8'));
  d.grants.find((x) => x.id === g2.id).expiresAt = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(path.join(vault, '.cortex', 'grants.json'), JSON.stringify(d));
  assert.throws(() => launch({ prompt: 'after expiry', project: 'demo' }), /is expired/);
  ok('a revoked or expired grant stops all launches at once');

  settings.update(vault, { agents: { requireGrant: true } });
  assert.throws(() => launch({ prompt: 'no grant', project: 'demo' }, 'codex'), /no grant/);
  const g3 = G.create(vault, { agent: 'codex', projects: ['demo'], tools: ['codex'] });
  const cx = launch({ prompt: 'codex job', project: 'demo', tool: 'codex' }, 'codex');
  assert.strictEqual(cx.state, 'awaiting_approval', 'without autoApprove each job still needs the user');
  assert.strictEqual(cx.grant, g3.id);
  settings.update(vault, { agents: { requireGrant: false } });
  ok('require-grant mode refuses agents without one; a grant without autoApprove still asks per job');

  // HTTP: creating a grant is local-only; a forwarded (tunnel) request is not local.
  const { startServer } = require('../src/server');
  const port = freePort();
  const srv = await startServer({ store, port, host: '127.0.0.1' });
  const req = (method, p, body, headers = {}) => new Promise((res, rej) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'content-type': 'application/json', ...headers } }, (x) => { let s = ''; x.on('data', (c) => (s += c)); x.on('end', () => res({ status: x.statusCode, body: s })); });
    r.on('error', rej); if (body) r.write(JSON.stringify(body)); r.end();
  });
  const tunnel = await req('POST', '/api/grants', { agent: 'connector app', projects: ['demo'] }, { 'x-forwarded-for': '203.0.113.9' });
  assert.ok(tunnel.status === 401 || tunnel.status === 403, 'a tunnelled request cannot create a grant (got ' + tunnel.status + ')');
  const here = await req('POST', '/api/grants', { agent: 'connector app', projects: ['demo'], days: 2 });
  assert.strictEqual(here.status, 201, here.body);
  const listed = JSON.parse((await req('GET', '/api/grants')).body);
  assert.ok(listed.grants.some((x) => x.id === JSON.parse(here.body).id && x.status === 'active'));
  const rv = await req('POST', '/api/grants/revoke', { id: JSON.parse(here.body).id });
  assert.strictEqual(rv.status, 200); assert.strictEqual(JSON.parse(rv.body).revoked, true);
  await new Promise((r) => (srv.close ? srv.close(r) : r()));
  ok('the dashboard API creates grants only from this computer, lists them, and revokes them');

  console.log(`\nAll ${n} grant checks passed.`);
})().catch((e) => { console.error('✗', e); process.exitCode = 1; }).finally(() => { try { fs.rmSync(vault, { recursive: true, force: true }); } catch { /* windows lock */ } setTimeout(() => process.exit(process.exitCode || 0), 200); });
