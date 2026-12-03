'use strict';
// Morning progress report + project timeline (read-only, in-dashboard only: nothing is sent anywhere and nothing is
// applied automatically). Built from what Cortex already records: tasks, agent activity/journal and, if present,
// recorded failures. Advanced intelligence metrics are only included when asked for (advanced: true).
const DAY = 24 * 3600 * 1000;
const ts = (s) => { const t = Date.parse(s); return Number.isFinite(t) ? t : 0; };
const taskView = (r) => ({ id: r.id, title: r.title, status: r.meta.status, project: r.meta.project || null, priority: r.meta.priority || null, assignee: r.meta.assignee || null, when: r.meta.completed || r.updated });
const TEST_FAIL = /\b(tests?|suite|spec)\b.{0,40}\b(fail|failed|failing|red)\b|\b\d+ failing\b|npm test.{0,20}fail/i;

function report(store, { hours = 24, project, advanced = false, now = Date.now() } = {}) {
  hours = Math.max(1, Math.min(24 * 14, Number(hours) || 24));
  const since = now - hours * 3600 * 1000;
  const inProject = (r) => !project || r.meta.project === project;
  const tasks = store.list('task').filter(inProject);
  const done = tasks.filter((t) => t.meta.status === 'done' && ts(t.meta.completed || t.updated) >= since).sort((a, b) => ts(b.meta.completed || b.updated) - ts(a.meta.completed || a.updated)).map(taskView);
  const blocked = tasks.filter((t) => t.meta.status === 'blocked').map((t) => ({ ...taskView(t), reason: String(t.meta.blocked_reason || t.meta.blocker || '').slice(0, 200) || null }));
  const doing = tasks.filter((t) => t.meta.status === 'doing').map(taskView);
  const act = (store.activity || []).filter((e) => ts(e.ts) >= since && (!project || e.project === project));
  const byAgent = {};
  for (const e of act) {
    if (e.agent === 'you' || e.agent === 'user') continue;
    const a = (byAgent[e.agent] = byAgent[e.agent] || { agent: e.agent, actions: 0, last: [] });
    a.actions++; a.last.push({ ts: e.ts, action: e.action, summary: String(e.summary).slice(0, 160), project: e.project || null });
  }
  const journal = Object.values(byAgent).map((a) => ({ ...a, last: a.last.slice(-4).reverse() })).sort((a, b) => b.actions - a.actions);
  // failing tests: only what was actually recorded (activity text or recorded failures of type test-failure); never guessed
  const failingTests = act.filter((e) => TEST_FAIL.test(`${e.action} ${e.summary}`)).slice(-8).reverse().map((e) => ({ ts: e.ts, agent: e.agent, summary: String(e.summary).slice(0, 200), project: e.project || null, source: 'activity' }));
  let failures = [];
  try {
    const I = require('./intel');
    failures = I.failures.all(store.vault).filter((f) => ts(f.last) >= since && (!project || f.project === project)).slice(-10).reverse().map((f) => ({ id: f.id, type: f.type, task: f.task, cause: f.cause, count: f.count, project: f.project }));
    if (advanced) var advancedData = { failureStats: I.failures.stats(store.vault) };
  } catch { /* intel is optional */ }
  for (const f of failures.filter((x) => x.type === 'test-failure')) failingTests.push({ ts: null, agent: null, summary: f.task || f.cause || 'recorded test failure', project: f.project, source: 'failure log' });
  const out = {
    generatedAt: new Date(now).toISOString(), hours, project: project || null,
    totals: { done: done.length, blocked: blocked.length, doing: doing.length, agentActions: act.filter((e) => e.agent !== 'you' && e.agent !== 'user').length, failingTests: failingTests.length },
    done, blocked, doing, journal, failingTests, failures,
    note: 'Read-only summary of recorded activity. Nothing here is applied automatically.',
  };
  if (advanced && typeof advancedData !== 'undefined') out.advanced = advancedData;
  return out;
}

/** Simple per-project timeline: newest first, grouped by day. Tasks created/completed, notes, agent activity. */
function timeline(store, { project, days = 30, limit = 150 } = {}) {
  days = Math.max(1, Math.min(365, Number(days) || 30));
  const since = Date.now() - days * DAY; const ev = [];
  for (const t of store.list('task')) {
    if (project && t.meta.project !== project) continue;
    if (ts(t.meta.created) >= since) ev.push({ ts: t.meta.created, kind: 'task-created', title: t.title, ref: t.id, project: t.meta.project || null });
    if (t.meta.status === 'done' && ts(t.meta.completed) >= since) ev.push({ ts: t.meta.completed, kind: 'task-done', title: t.title, ref: t.id, project: t.meta.project || null });
    if (t.meta.status === 'blocked' && ts(t.updated) >= since) ev.push({ ts: t.updated, kind: 'task-blocked', title: t.title, ref: t.id, project: t.meta.project || null });
  }
  for (const n of store.list('note')) {
    if (project && n.meta.project !== project || n.meta.agent_journal) continue;
    if (ts(n.meta.created) >= since) ev.push({ ts: n.meta.created, kind: 'note', title: n.title, ref: n.id, project: n.meta.project || null });
  }
  for (const e of store.activity || []) {
    if (ts(e.ts) < since || (project && e.project !== project)) continue;
    if (/^(task\.|note\.|memory\.|project\.)/.test(e.action) && !/fail|error/i.test(e.summary)) continue; // already shown as tasks/notes
    ev.push({ ts: e.ts, kind: 'activity', title: String(e.summary).slice(0, 140), agent: e.agent, project: e.project || null });
  }
  ev.sort((a, b) => ts(b.ts) - ts(a.ts));
  const days_ = {};
  for (const e of ev.slice(0, Math.min(500, Number(limit) || 150))) (days_[String(e.ts).slice(0, 10)] = days_[String(e.ts).slice(0, 10)] || []).push(e);
  return { project: project || null, days: Object.entries(days_).map(([date, events]) => ({ date, events })) };
}

module.exports = { report, timeline };
