'use strict';
// Workspaces: isolated git worktrees / copies, scope leases, reviewed integration. Uses a temp repo in a folder WITH SPACES.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ws = require('../src/workspaces');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex ws test '));
let passed = 0;
const ok = (n) => { passed++; console.log('  ✓', n); };
const git = (cwd, ...a) => { const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...a], { cwd, encoding: 'utf8' }); assert.strictEqual(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const write = (dir, f, c) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); };
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
const commit = (dir, msg) => { git(dir, 'add', '-A'); git(dir, 'commit', '-m', msg); };

function newRepo(name) {
  const d = path.join(root, name, 'my repo');
  fs.mkdirSync(d, { recursive: true });
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'config', 'core.autocrlf', 'false'); git(d, 'config', 'user.name', 'test'); git(d, 'config', 'user.email', 'test@example.com');
  write(d, 'src/a.js', 'a\n'); write(d, 'src/b.js', 'b\n'); write(d, 'src/c.js', 'c\n'); write(d, 'shared.txt', 'one\ntwo\nthree\n');
  commit(d, 'init');
  return d;
}

try {
  console.log('parallel workspaces');
  {
    const repo = newRepo('par');
    const hs = ['a', 'b', 'c'].map((n, i) => ws.open(repo, { taskId: 't' + i, agent: 'agent' + i, session: 's' + i, files: [`src/${n}.js`] }));
    assert(hs[0].path.includes(' ') && !hs[0].path.startsWith(repo), 'outside repo, spaces in path');
    assert(fs.existsSync(path.join(hs[0].path, 'src/a.js')));
    ['a', 'b', 'c'].forEach((n, i) => { write(hs[i].path, `src/${n}.js`, `${n} edited\n`); commit(hs[i].path, 'edit ' + n); });
    for (const h of hs) { const r = ws.integrate(repo, h, { runTests: () => true }); assert.strictEqual(r.ok, true, JSON.stringify(r)); }
    for (const n of ['a', 'b', 'c']) assert.strictEqual(read(repo, `src/${n}.js`), `${n} edited\n`);
    assert.strictEqual(git(repo, 'status', '--porcelain'), '');
    ok('three tasks, distinct files, all integrated');

    for (const h of hs) { const r = ws.close(repo, h, { removeBranch: true }); assert.strictEqual(r.ok, true, JSON.stringify(r)); }
    assert.strictEqual(ws.list(repo).length, 0);
    ok('close after integration works (and removes branch)');
  }

  console.log('scope leases');
  {
    const repo = newRepo('lease');
    let t = 1000000;
    ws.setClock(() => t);
    const a = ws.open(repo, { taskId: 'x1', agent: 'alice', session: 's', files: ['src/*'] });
    assert.throws(() => ws.open(repo, { taskId: 'x2', agent: 'bob', session: 's', files: ['src/b.js'] }), /alice/);
    assert.strictEqual(ws.open(repo, { taskId: 'x3', agent: 'carol', session: 's', files: ['docs/*'] }).taskId, 'x3');
    ok('overlapping scope refused, error names owner; disjoint scope allowed');
    ws.close(repo, a);
    const b = ws.open(repo, { taskId: 'x2', agent: 'bob', session: 's', files: ['src/b.js'] });
    ok('allowed after the first closes');
    t += ws.DEFAULT_LEASE_MS + 1;
    const c = ws.open(repo, { taskId: 'x4', agent: 'dan', session: 's', files: ['src/b.js'] });
    assert.strictEqual(c.taskId, 'x4');
    ok('expired lease no longer blocks');
    const c2 = ws.renew(repo, c);
    assert(c2.leaseExpires > t);
    assert.throws(() => ws.open(repo, { taskId: 'x5', agent: 'eve', session: 's', files: ['src/b.js'] }), /dan/);
    ok('renew extends the lease and blocks again');
    ws.setClock(null);
    void b;
  }

  console.log('conflicts');
  {
    const repo = newRepo('conf');
    const a = ws.open(repo, { taskId: 'k1', agent: 'a', session: 's' });
    const b = ws.open(repo, { taskId: 'k2', agent: 'b', session: 's' });
    write(a.path, 'shared.txt', 'ONE\ntwo\nthree\n'); commit(a.path, 'a edit');
    write(b.path, 'shared.txt', 'uno\ntwo\nthree\n'); commit(b.path, 'b edit');
    assert.strictEqual(ws.integrate(repo, a).ok, true);
    const head = git(repo, 'rev-parse', 'HEAD');
    const r = ws.integrate(repo, b);
    assert.strictEqual(r.ok, false);
    assert.deepStrictEqual(r.conflicts, ['shared.txt']);
    assert.strictEqual(git(repo, 'rev-parse', 'HEAD'), head);
    assert.strictEqual(git(repo, 'status', '--porcelain'), '');
    assert.strictEqual(read(repo, 'shared.txt'), 'ONE\ntwo\nthree\n');
    assert(!fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')));
    ok('conflicting same-file edit: conflicts returned, target HEAD unchanged and clean');
    const cl = ws.close(repo, b);
    assert.strictEqual(cl.ok, false);
    ok('close refuses with unintegrated commits');
    assert.strictEqual(ws.close(repo, b, { force: true }).ok, true);
    ok('close force discards');
  }

  console.log('changes, tests gate, uncommitted, idempotence');
  {
    const repo = newRepo('misc');
    const h = ws.open(repo, { taskId: 'm1', agent: 'a', session: 'sess1', files: ['src/a.js'] });
    write(h.path, 'src/a.js', 'x\n'); write(h.path, 'other/new.js', 'n\n'); fs.rmSync(path.join(h.path, 'src/c.js'));
    const ch = ws.changes(h);
    assert.deepStrictEqual(ch.modified, ['src/a.js']);
    assert.deepStrictEqual(ch.added, ['other/new.js']);
    assert.deepStrictEqual(ch.deleted, ['src/c.js']);
    assert.strictEqual(ch.outsideScope, true);
    assert.deepStrictEqual(ch.outside.sort(), ['other/new.js', 'src/c.js']);
    ok('changes() reports added/modified/deleted and out-of-scope files');

    const u = ws.integrate(repo, h);
    assert.strictEqual(u.ok, false); assert(/commit/.test(u.error));
    ok('uncommitted workspace refused');
    commit(h.path, 'work');
    const head = git(repo, 'rev-parse', 'HEAD');
    const f = ws.integrate(repo, h, { runTests: () => false });
    assert.strictEqual(f.ok, false);
    assert.strictEqual(ws.integrate(repo, h, { runTests: () => { throw new Error('boom'); } }).ok, false);
    assert.strictEqual(git(repo, 'rev-parse', 'HEAD'), head);
    ok('failing runTests blocks integration');
    const g = ws.integrate(repo, h, { runTests: (p) => fs.existsSync(path.join(p, 'src/a.js')) });
    assert.strictEqual(g.ok, true);
    assert.strictEqual(read(repo, 'src/a.js'), 'x\n');
    const l = ws.list(repo);
    assert.strictEqual(l.length, 1); assert.strictEqual(l[0].agent, 'a'); assert.strictEqual(l[0].ahead, 0); assert.strictEqual(l[0].taskId, 'm1');
    ok('passing runTests integrates; list() reports owner/task/ahead');

    const h2 = ws.open(repo, { taskId: 'm1', agent: 'a', session: 'sess1', files: ['src/a.js'] });
    assert.strictEqual(h2.id, h.id); assert.strictEqual(h2.path, h.path);
    assert.strictEqual(ws.list(repo).length, 1);
    ok('reopening same task+session is idempotent');
  }

  console.log('non-git copy mode');
  {
    const dir = path.join(root, 'plain', 'no git here');
    write(dir, 'a.txt', 'a\n'); write(dir, 'b.txt', 'b\n'); write(dir, 'sub/c.txt', 'c\n');
    const h1 = ws.open(dir, { taskId: 'p1', agent: 'a', session: 's', files: ['a.txt'] });
    const h2 = ws.open(dir, { taskId: 'p2', agent: 'b', session: 's', files: ['b.txt'] });
    const h3 = ws.open(dir, { taskId: 'p3', agent: 'c', session: 's' });
    assert.strictEqual(h1.mode, 'copy'); assert(fs.existsSync(path.join(h1.path, 'sub/c.txt')));
    write(h1.path, 'a.txt', 'A\n'); write(h2.path, 'b.txt', 'B\n'); write(h2.path, 'new.txt', 'N\n');
    assert.deepStrictEqual(ws.changes(h2).added, ['new.txt']);
    assert.strictEqual(ws.integrate(dir, h1).ok, true);
    assert.strictEqual(ws.integrate(dir, h2).ok, true);
    assert.strictEqual(read(dir, 'a.txt'), 'A\n'); assert.strictEqual(read(dir, 'b.txt'), 'B\n'); assert.strictEqual(read(dir, 'new.txt'), 'N\n');
    ok('copy mode: distinct edits integrate');
    write(h3.path, 'a.txt', 'other A\n'); write(h3.path, 'sub/c.txt', 'C3\n');
    const r = ws.integrate(dir, h3);
    assert.strictEqual(r.ok, false); assert.deepStrictEqual(r.conflicts, ['a.txt']);
    assert(r.conflictPaths[0].target && r.conflictPaths[0].workspace);
    assert.strictEqual(read(dir, 'a.txt'), 'A\n'); assert.strictEqual(read(dir, 'sub/c.txt'), 'c\n');
    ok('copy mode: same-file edits conflict, target untouched');
    assert.strictEqual(ws.close(dir, h1).ok, true);
    assert.strictEqual(ws.close(dir, h3).ok, false);
    ok('copy mode close refuses with pending changes');
  }
  console.log(`\nworkspaces: ${passed} checks passed`);
} finally {
  ws.setClock(null);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
