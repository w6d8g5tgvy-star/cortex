'use strict';
// Morning report + timeline (W5): data from tasks/activity, 24h window, advanced data only on request, UI is wired in,
// escapes hostile text, and applies nothing automatically.
const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path'); const vm = require('vm');
const { Store } = require('../src/store'); const morning = require('../src/morning');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'morn-')); const st = new Store(path.join(T, 'v'));
st.create('project', { title: 'Shop' });
const evil = '<img src=x onerror=alert(1)>';
const d1 = st.create('task', { title: 'Fix logo ' + evil, project: 'shop' }); st.update(d1.id, { status: 'done' });
const old = st.create('task', { title: 'Old done', project: 'shop' }); st.update(old.id, { status: 'done' });
const b1 = st.create('task', { title: 'Blocked deploy', project: 'shop' }); st.update(b1.id, { status: 'blocked' });
st.log({ agent: 'claude', action: 'task.update', summary: 'npm test failed: 3 failing in checkout', project: 'shop' });
st.log({ agent: 'codex', action: 'note', summary: 'Refactored cart', project: 'shop' });
st.log({ agent: 'you', action: 'note', summary: 'user did a thing', project: 'shop' });
// make "Old done" completed 3 days ago
const rec = st.must(old.id); rec.meta.completed = new Date(Date.now() - 3 * 86400000).toISOString();
const r = morning.report(st, { project: 'shop' });
assert.ok(r.done.some((x) => x.title.startsWith('Fix logo'))); assert.ok(!r.done.some((x) => x.title === 'Old done'), 'a task finished 3 days ago is not in the last 24h');
assert.strictEqual(r.totals.blocked, 1); assert.ok(r.blocked[0].title === 'Blocked deploy');
assert.deepStrictEqual(r.journal.map((j) => j.agent).sort(), ['claude', 'codex'], 'agent journal groups agent activity, not the user');
assert.strictEqual(r.failingTests.length >= 1 && /3 failing/.test(r.failingTests[0].summary), true, 'recorded failing tests shown');
assert.ok(!('advanced' in r), 'advanced metrics are absent unless asked');
assert.ok('advanced' in morning.report(st, { project: 'shop', advanced: true }), 'advanced metrics present when asked');
const w = morning.report(st, { project: 'shop', now: Date.now() + 3 * 86400000 });
assert.strictEqual(w.totals.done, 0, 'window is respected (everything is older than 24h three days later)');
ok('report: done/blocked/journal/failing tests for the window, user activity excluded, advanced hidden by default');
const tl = morning.timeline(st, { project: 'shop' });
assert.ok(tl.days.length >= 1 && tl.days[0].events.some((e) => e.kind === 'task-done') && tl.days[0].events.some((e) => e.kind === 'task-blocked'));
ok('timeline: events grouped by day with task and activity kinds');

// wiring
const root = path.join(__dirname, '..');
assert.ok(/morning-ui\.js/.test(fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8')));
const app = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
assert.ok(/\['morning', 'Morning report'/.test(app) && /morning: \(\) => \(window\.renderMorning/.test(app));
assert.ok(/\/api\/morning/.test(fs.readFileSync(path.join(root, 'src', 'server.js'), 'utf8')));
const src = fs.readFileSync(path.join(root, 'public', 'morning-ui.js'), 'utf8');
assert.ok(!/innerHTML\s*\+=|insertAdjacentHTML|document\.write|\beval\(|new Function|\/api\/[a-z]+['"`]\s*,\s*\{\s*method:\s*['"]POST/.test(src), 'UI only reads: no POST / risky DOM APIs');
ok('wired into index.html, nav, route and server; the page only reads (no POST, nothing applied)');

// render with hostile data against a stub DOM
const sets = [];
const mkEl = () => new Proxy({}, { get(t, k) { if (k in t) return t[k]; if (k === 'querySelector') return (s) => (t['q' + s] = t['q' + s] || mkEl()); if (k === 'querySelectorAll') return () => []; if (k === 'classList') return { add() {}, remove() {} }; return () => mkEl(); }, set(t, k, v) { if (k === 'innerHTML') sets.push(String(v)); t[k] = v; return true; } });
const mainEl = mkEl();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const payload = { report: morning.report(st, { project: 'shop', advanced: true }), timeline: tl };
const sb = { document: { querySelector: () => mainEl, createElement: () => mkEl(), head: mkEl() }, S: { projects: [{ slug: 'shop', title: evil }] }, esc, api: async () => payload, window: {}, Date, Number, String, JSON, Array, Object, Promise, Math };
sb.window = sb; vm.createContext(sb); vm.runInContext(src, sb);
sb.M = undefined;
(async () => {
  await sb.renderMorning();
  const all = sets.join('\n');
  assert.ok(sets.length >= 1 && /Morning report/.test(all) && /Blocked deploy/.test(all) && /Project timeline/.test(all));
  assert.ok(!all.includes(evil) && !all.includes('<img'), 'hostile text never emitted as markup');
  assert.ok(all.includes(esc(evil)), 'hostile text shown escaped');
  assert.ok(!/Advanced: recorded failures/.test(all), 'advanced panel hidden until the toggle is on');
  ok('renders (stub DOM): counts, blocked list, timeline; hostile text escaped; Advanced panel hidden by default');
  fs.rmSync(T, { recursive: true, force: true });
  console.log(`\n${passed} morning-report checks passed`);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
