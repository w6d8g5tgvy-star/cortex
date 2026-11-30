'use strict';
// Task ownership by session with a lease: same-name sessions are different owners, a quiet owner's task can be
// taken over, and simultaneous claims from separate processes give exactly one owner.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Store } = require('../src/store');
const orchestra = require('../src/orchestra');
const sessions = require('../src/sessions');

let passed = 0;
const ok = (n) => { passed++; console.log('  ✓', n); };

(async () => {
  const v = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-lease-'));
  const s = new Store(v); s.create('project', { title: 'Shop' });
  const t1 = s.create('task', { title: 'Fix login', project: 'shop' });

  // desktop and cloud sessions share the name "claude-code"
  sessions.upsert(v, 'cc-desk', { agent: 'claude-code', status: 'working' });
  sessions.upsert(v, 'cc-cloud', { agent: 'claude-code', status: 'working' });
  const got = orchestra.nextTask(s, { agent: 'claude-code', session: 'cc-desk', project: 'shop' });
  assert.strictEqual(got.task.id, t1.id);
  assert.strictEqual(s.get(t1.id).meta.owner_session, 'cc-desk');
  const other = orchestra.nextTask(s, { agent: 'claude-code', session: 'cc-cloud', project: 'shop' });
  assert.strictEqual(other.task, null, 'the other claude-code session must not get the same task');
  assert.throws(() => orchestra.claim(s, t1.id, 'claude-code', 'cc-cloud'), /owned by claude-code \(claude-code@cc-desk\)/);
  assert.ok(orchestra.claim(s, t1.id, 'claude-code', 'cc-desk').claimed, 'the owner can re-claim its own task');
  ok('two sessions with the same name are different owners: the task is not handed to both');

  // the owner's session goes quiet for 2+ hours → another session can take it over (with a note)
  const sf = path.join(v, '.cortex', 'sessions');
  const desk = JSON.parse(fs.readFileSync(path.join(sf, 'cc-desk.json'), 'utf8'));
  desk.updated = desk.started = new Date(Date.now() - 3 * 3600e3).toISOString();
  fs.writeFileSync(path.join(sf, 'cc-desk.json'), JSON.stringify(desk));
  s.update(t1.id, { claimed_at: new Date(Date.now() - 3 * 3600e3).toISOString() }); // claimed 3 h ago, no activity since
  const take = orchestra.nextTask(s, { agent: 'claude-code', session: 'cc-cloud', project: 'shop' });
  assert.ok(take.task && take.task.takeover && s.get(t1.id).meta.owner_session === 'cc-cloud', JSON.stringify(take));
  assert.ok(/handed over from claude-code/.test(s.get(t1.id).body));
  ok("a task whose owner session went quiet for 2+ hours is handed over to another session, with a note");

  // 4 processes claim the same single task at once → exactly one owner
  const t2 = s.create('task', { title: 'Only one may take me', project: 'shop', priority: 'urgent' });
  const CHILD = `const { Store } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'store'))}); const o = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'orchestra'))});
    const s = new Store(process.argv[1]); let r; try { r = o.claim(s, process.argv[2], 'worker', process.argv[3]); } catch (e) { r = { error: e.message }; } process.stdout.write(JSON.stringify(r));`;
  const results = await Promise.all([1, 2, 3, 4].map((n) => new Promise((res) => { let o = ''; const c = spawn(process.execPath, ['-e', CHILD, v, t2.id, 'w' + n], { stdio: ['ignore', 'pipe', 'inherit'] }); c.stdout.on('data', (d) => { o += d; }); c.on('exit', () => res(JSON.parse(o || '{}'))); })));
  // the workers' sessions must look active so the losers are refused
  const winners = results.filter((r) => r.claimed);
  const owner = new Store(v).get(t2.id).meta.owner_session;
  assert.strictEqual(winners.length, 1, JSON.stringify(results));
  assert.ok(/^w[1-4]$/.test(owner));
  ok('4 processes claiming the same task at the same moment: exactly one wins, the others are refused');

  fs.rmSync(v, { recursive: true, force: true });
  console.log(`All ${passed} task lease checks passed.`);
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
