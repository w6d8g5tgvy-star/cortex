'use strict';
// Integration QA for collaborative work: workspaces under real cross-process races, and the MCP tools that agents
// actually call (project_file, workspace, team_*) wired together on one vault and one git project.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { Store } = require('../src/store');
const { createMcp } = require('../src/mcp');

let passed = 0;
const ok = (name) => { passed++; console.log('  ✓ ' + name); };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });

(async () => {
  // 1. Race: N processes open workspaces with the SAME file scope for different tasks at the same moment.
  {
    const parent = tmp('cortex collab race ');
    const dir = path.join(parent, 'plain folder'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    const root = JSON.stringify(path.join(__dirname, '..', 'src').replace(/\\/g, '/'));
    const CHILD = `const ws = require(${root} + '/workspaces'); try { ws.open(process.argv[1], { taskId: 't' + process.argv[2], session: 's' + process.argv[2], files: ['a.txt'] }); console.log('WON'); } catch (e) { console.log('LOST ' + e.message.slice(0, 40)); }`;
    const N = 5;
    const outs = await Promise.all(Array.from({ length: N }, (_, i) => new Promise((res) => {
      const c = spawn(process.execPath, ['-e', CHILD, dir, String(i)], { windowsHide: true }); let o = '';
      c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { o += d; }); c.on('close', () => res(o.trim()));
    })));
    const won = outs.filter((o) => o.startsWith('WON')).length;
    assert.strictEqual(won, 1, 'exactly one process may own the scope: ' + JSON.stringify(outs));
    assert.strictEqual(outs.filter((o) => o.startsWith('LOST file scope overlaps')).length, N - 1, JSON.stringify(outs));
    const reg = JSON.parse(fs.readFileSync(path.join(parent, '.cortex-workspaces', 'plain folder', 'registry.json'), 'utf8'));
    assert.strictEqual(reg.workspaces.length, 1, 'registry has exactly the winner');
    ok(`${N} simultaneous processes, one file scope: exactly one workspace opened, ${N - 1} refused, registry consistent`);
  }

  // 2. The MCP tools agents use, end to end on one project with a real git folder.
  {
    const v = tmp('cortex-collab-vault-'); const s = new Store(v);
    const repo = path.join(tmp('cortex collab repo '), 'shop app'); fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'core.autocrlf', 'false');
    git(repo, 'config', 'user.name', 'test'); git(repo, 'config', 'user.email', 'test@example.com');
    fs.writeFileSync(path.join(repo, 'cart.js'), 'cart\n'); fs.writeFileSync(path.join(repo, 'pay.js'), 'pay\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'init');
    s.create('project', { title: 'Shop', folder: repo });
    const mcp = createMcp(s);
    const call = async (name, args, id = 'sess-alpha', agent = 'claude-code') => { const r = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { agent, id, transport: 'stdio' }); const t = r.result.content[0].text; let data; try { data = JSON.parse(t); } catch { data = t; } return { err: !!r.result.isError, data }; };

    // shared files: two agents, optimistic concurrency
    let r = await call('project_file', { action: 'put', project: 'shop', path: 'docs/plan.md', content: 'v1' });
    assert(!r.err, JSON.stringify(r.data)); assert.strictEqual(r.data.revision, 1);
    r = await call('project_file', { action: 'put', project: 'shop', path: 'docs/plan.md', content: 'alpha edit', base_revision: 1 });
    assert(!r.err); assert.strictEqual(r.data.revision, 2);
    r = await call('project_file', { action: 'put', project: 'shop', path: 'docs/plan.md', content: 'beta stale edit', base_revision: 1 }, 'sess-beta');
    assert(r.err && /CONFLICT|conflict|revision/i.test(JSON.stringify(r.data)), 'stale edit refused: ' + JSON.stringify(r.data));
    r = await call('project_file', { action: 'get', project: 'shop', path: 'docs/plan.md' }, 'sess-beta');
    assert.strictEqual(r.data.content, 'alpha edit');
    r = await call('project_file', { action: 'history', project: 'shop', path: 'docs/plan.md' });
    assert.strictEqual(r.data.history.length, 2);
    r = await call('project_file', { action: 'put', project: 'shop', path: '.env', content: 'X=1' });
    assert(r.err, '.env refused');
    r = await call('project_file', { action: 'put', project: 'shop', path: '../escape.txt', content: 'x' });
    assert(r.err, 'path escape refused');
    ok('project_file: put/get/history, stale base_revision refused (no overwrite), .env and ../ refused');

    // workspaces: two agents with the same NAME, different sessions, distinct scopes; overlap refused
    const a = await call('workspace', { action: 'open', project: 'shop', task: 'cart', files: ['cart.js'] }, 'sess-alpha');
    assert(!a.err, JSON.stringify(a.data));
    const b = await call('workspace', { action: 'open', project: 'shop', task: 'pay', files: ['pay.js'] }, 'sess-beta');
    assert(!b.err, JSON.stringify(b.data));
    const c = await call('workspace', { action: 'open', project: 'shop', task: 'refactor', files: ['cart.js'] }, 'sess-gamma');
    assert(c.err && /overlaps/.test(String(c.data)), 'overlap refused: ' + JSON.stringify(c.data));
    fs.writeFileSync(path.join(a.data.path, 'cart.js'), 'cart v2\n'); git(a.data.path, 'commit', '-qam', 'cart v2');
    fs.writeFileSync(path.join(b.data.path, 'pay.js'), 'pay v2\n'); git(b.data.path, 'commit', '-qam', 'pay v2');
    // beta may not integrate or close alpha's workspace even with the same agent name
    r = await call('workspace', { action: 'close', project: 'shop', id: a.data.id }, 'sess-beta');
    assert(r.err && /another session/.test(String(r.data)), 'other session refused: ' + JSON.stringify(r.data));
    r = await call('workspace', { action: 'integrate', project: 'shop', id: a.data.id }, 'sess-alpha');
    assert(!r.err && r.data.ok, JSON.stringify(r.data));
    r = await call('workspace', { action: 'integrate', project: 'shop', id: b.data.id }, 'sess-beta');
    assert(!r.err && r.data.ok, JSON.stringify(r.data));
    assert.strictEqual(fs.readFileSync(path.join(repo, 'cart.js'), 'utf8'), 'cart v2\n');
    assert.strictEqual(fs.readFileSync(path.join(repo, 'pay.js'), 'utf8'), 'pay v2\n');
    r = await call('workspace', { action: 'list', project: 'shop' });
    assert.strictEqual(r.data.workspaces.length, 2);
    for (const [w, sess] of [[a, 'sess-alpha'], [b, 'sess-beta']]) { r = await call('workspace', { action: 'close', project: 'shop', id: w.data.id }, sess); assert(!r.err && r.data.ok, JSON.stringify(r.data)); }
    assert.strictEqual((await call('workspace', { action: 'list', project: 'shop' })).data.workspaces.length, 0);
    ok('workspace: same agent name + different sessions get separate worktrees; overlap refused; foreign close refused; both integrated; closed');

    // the team supervisor plans over the same project (planning only through MCP)
    r = await call('team_create', { project: 'shop', workers: 2, tasks: [{ title: 'Cart totals', scope: ['cart.js'] }, { title: 'Payment retry', scope: ['pay.js'] }, { title: 'Release notes', depends_on: [0, 1] }] });
    assert(!r.err, JSON.stringify(r.data));
    const run = r.data.runId || r.data.id;
    r = await call('team_tick', { run });
    assert(!r.err, JSON.stringify(r.data));
    const would = r.data.wouldLaunch || [];
    assert.strictEqual(would.length, 2, 'two independent tasks for two slots: ' + JSON.stringify(r.data));
    r = await call('team_status', { run });
    assert(!r.err && r.data.running.length === 0, 'planning only: nothing running ' + JSON.stringify(r.data));
    ok('team_create/team_tick/team_status on the same project: 2 ready tasks planned for 2 slots, dependent task held, nothing launched');
  }

  // 3. The real server: Team page served, its APIs mounted, approval and stop work from this computer.
  {
    const settings = require('../src/settings');
    const v = tmp('cortex-collab-srv-'); const s = new Store(v);
    const code = tmp('cortex-collab-code-'); s.create('project', { title: 'Shop', folder: code });
    // agents OFF: the server's team loop must never start a real AI agent from a test
    settings.save(v, { ...settings.load(v), agents: { ...settings.load(v).agents, enabled: false, folders: [] } });
    const run = require('../src/team').createRun(s, { project: 'shop', workers: 1, tasks: [{ title: 'Cart totals' }] });
    const port = 41000 + Math.floor(Math.random() * 1000);
    const srv = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'cortex.js'), 'serve', '--vault', v, '--port', String(port)], { stdio: 'ignore', windowsHide: true });
    const base = `http://127.0.0.1:${port}`;
    try {
      for (let i = 0; i < 100; i++) { try { await fetch(base + '/api/health'); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
      const page = await fetch(base + '/'); const html = await page.text();
      assert(/collab-ui\.js/.test(html), 'Team page script included');
      assert.strictEqual((await fetch(base + '/collab-ui.js')).status, 200);
      const post = async (p, b) => { const x = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }); return { status: x.status, j: await x.json() }; };
      let r = await post('/api/projectfiles/put', { project: 'shop', path: 'notes.txt', content: Buffer.from('hello').toString('base64') });
      assert.strictEqual(r.status, 200, JSON.stringify(r.j));
      r = await post('/api/projectfiles/put', { project: 'shop', path: 'notes.txt', content: Buffer.from('stale').toString('base64'), base_revision: 0 });
      assert.strictEqual(r.status, 409, 'stale upload is a conflict: ' + JSON.stringify(r.j));
      const list = await (await fetch(base + '/api/projectfiles?project=shop')).json();
      assert.strictEqual(list.files.length, 1);
      const runs = await (await fetch(base + '/api/team/runs')).json();
      assert.strictEqual(runs.runs.length, 1); assert.strictEqual(runs.runs[0].approved, false);
      r = await post('/api/team/approve', { id: run.runId, permission: 'bypassPermissions' });
      assert.strictEqual(r.status, 400, 'no bypass for team runs');
      r = await post('/api/team/approve', { id: run.runId, model: 'sonnet' });
      assert.strictEqual(r.status, 200, JSON.stringify(r.j));
      r = await post('/api/team/stop', { id: run.runId });
      assert.strictEqual(r.status, 200); assert.strictEqual(r.j.stopped, true);
      ok('server: Team page served; /api/projectfiles (409 on stale upload), /api/team/runs, approve (bypass refused) and stop work');
    } finally { srv.kill(); }
  }

  console.log(`\nAll ${passed} collaboration checks passed.`);
})().catch((e) => { console.error('FAILED:', e && e.stack || e); process.exit(1); });
