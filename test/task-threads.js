'use strict';
// Conversations per task (Agents page): who gets a message, isolation, repeated sends, reassignment, stale sessions.
// Real store, command queue, MCP tools and HTTP routes on a temp vault. No agent is ever started.
const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path'); const { spawn } = require('child_process');
const { Store } = require('../src/store'); const agents = require('../src/agents'); const sessions = require('../src/sessions'); const T = require('../src/task-threads');
let passed = 0; const ok = (t) => { passed++; console.log('  ✓ ' + t); };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-threads-')); const V = path.join(root, 'v');
const store = new Store(V); const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let n = 0; const id = () => 'test-message-' + ++n;
const codeOf = (fn) => { try { fn(); return 'OK'; } catch (e) { return e.code || e.message; } };
const task = (title, meta = {}) => store.create('task', { title, project: 'shop', ...meta });
const send = (t, text, to, x = {}) => T.send(store, { task: t.id, project: 'shop', to, id: id(), text, ...x });
const claim = (agent, session) => agents.claimInbox(V, agent, 20, session).fromUser;
const msgs = (t) => T.detail(store, t.id).messages;
const age = (sid, ms) => { const f = path.join(V, '.cortex', 'live', sid + '.json'); const g = fs.existsSync(f) ? f : find(sid); const j = JSON.parse(fs.readFileSync(g, 'utf8')); j.updated = new Date(Date.now() - ms).toISOString(); fs.writeFileSync(g, JSON.stringify(j)); };
const find = (sid) => { const all = fs.readdirSync(path.join(V, '.cortex'), { recursive: true }).map(String); return path.join(V, '.cortex', all.find((x) => path.basename(x) === sid + '.json')); };

(async () => {
  let srv;
  try {
    store.create('project', { title: 'Shop' }); store.create('project', { title: 'Other' });
    for (const [s, a] of [['cc-aaa', 'claude-code'], ['cc-bbb', 'claude-code'], ['mcp-1', 'openai-mcp Codex'], ['mcp-2', 'openai-mcp ChatGPT']]) sessions.upsert(V, s, { agent: a, status: 'working', step: 'step of ' + s });

    // ---------- one task, one session ----------
    const a = task('Sync check', { assignee: 'claude-code', owner_session: 'cc-aaa' }); const b = task('Phone layout', { assignee: 'claude-code', owner_session: 'cc-bbb' });
    send(a, 'How is it going?', 'claude-code@cc-aaa'); send(b, 'How is it going?', 'claude-code@cc-bbb');
    assert.equal(msgs(a)[0].status, 'queued'); assert.equal(claim('claude-code', 'cc-ccc').length, 0, 'another session of the same name gets nothing'); assert.equal(claim('openai-mcp Codex', 'mcp-1').length, 0);
    const got = claim('claude-code', 'cc-aaa'); assert.deepEqual(got.map((x) => [x.instruction, x.task]), [['How is it going?', a.id]]); assert.match(got[0].chat, /command_complete/);
    assert.equal(msgs(a)[0].status, 'taken'); assert.equal(msgs(b)[0].status, 'queued');
    agents.completeCommand(V, got[0].id, { result: 'Half done.' }, 'claude-code', 'cc-aaa');
    assert.deepEqual(msgs(a).map((m) => [m.from, m.text, m.status]), [['you', 'How is it going?', 'replied'], ['agent', 'Half done.', undefined]]);
    assert.equal(msgs(b).length, 1); assert.equal(T.detail(store, a.id).log.some((e) => /cc-bbb/.test(e.text)), false);
    ok('the same text in two tasks stays two messages, each reaching only its own session; answers land in the right conversation');

    // ---------- persistence, unread ----------
    const again = new Store(V); assert.equal(T.detail(again, a.id).messages.length, 2); assert.equal(T.unreadTotal(again), 1);
    agents.completeCommand(V, got[0].id, { result: 'Half done.' }, 'claude-code', 'cc-aaa'); assert.equal(msgs(a).length, 2, 'the same answer twice is one answer');
    const firstReply = msgs(a)[1].id; agents.completeCommand(V, got[0].id, { result: 'Now all done.' }, 'claude-code', 'cc-aaa');
    assert.deepEqual(msgs(a).slice(1).map((m) => m.text), ['Half done.', 'Now all done.'], 'a later answer does not replace the first');
    T.markRead(store, { task: a.id, ids: [firstReply] }); assert.equal(T.unreadTotal(store), 1, 'only what was shown is read');
    T.markRead(store, { task: a.id, ids: msgs(a).map((m) => m.id) }); assert.equal(T.unreadTotal(new Store(V)), 0);
    assert.ok(!/Half done/.test(store.fresh(store.get(a.id), { force: true }).body), 'chat stays out of the task notes');
    ok('conversations and unread marks survive a restart; repeated answers count once, later answers are added');

    // ---------- repeated sends ----------
    const cmds = () => agents.listCommands(V, { limit: 500 }).length; let before = cmds(); const same = id();
    const one = send(a, 'Once', 'claude-code@cc-aaa', { id: same }); const two = send(a, 'Once', 'claude-code@cc-aaa', { id: same });
    assert.ok(!one.duplicate && two.duplicate); assert.equal(cmds(), before + 1); assert.equal(codeOf(() => send(a, 'Other text', 'claude-code@cc-aaa', { id: same })), 'ID_USED');
    send(a, 'continue', 'claude-code@cc-aaa'); send(a, 'continue', 'claude-code@cc-aaa'); assert.equal(cmds(), before + 3, 'writing the same words twice on purpose is two messages');
    const a2 = task('Second task, same session', { assignee: 'claude-code', owner_session: 'cc-aaa' }); send(a2, 'continue', 'claude-code@cc-aaa'); assert.equal(cmds(), before + 4, 'also in two tasks of one session');
    // the queue file could not be written: the message is shown as failed and the same send works afterwards
    const real = agents.createCommand; const lost = id(); agents.createCommand = () => { throw new Error('disk full'); }; assert.throws(() => send(a, 'Lost', 'claude-code@cc-aaa', { id: lost }), /disk full/); agents.createCommand = real;
    before = msgs(a).length; assert.ok(!msgs(a).some((m) => m.text === 'Lost' && m.status !== 'failed')); send(a, 'Lost', 'claude-code@cc-aaa', { id: lost }); assert.equal(msgs(a).filter((m) => m.text === 'Lost' && m.status === 'queued').length, 1);
    ok('a repeated send is delivered once; an interrupted send can be repeated; two equal messages on purpose stay two');

    // ---------- parallel processes ----------
    const par = id(); const script = `const {Store}=require(${JSON.stringify(path.join(__dirname, '../src/store'))});const T=require(${JSON.stringify(path.join(__dirname, '../src/task-threads'))});const s=new Store(${JSON.stringify(V)});
      const r=T.send(s,{task:${JSON.stringify(b.id)},project:'shop',to:'claude-code@cc-bbb',id:${JSON.stringify(par)},text:'Parallel'});T.send(s,{task:${JSON.stringify(b.id)},project:'shop',to:'claude-code@cc-bbb',id:'own-message-'+process.pid,text:'Mine '+process.pid});process.exit(r.duplicate?3:0)`;
    const codes = await Promise.all(Array.from({ length: 6 }, () => new Promise((r) => spawn(process.execPath, ['-e', script], { stdio: 'inherit' }).on('exit', r))));
    assert.deepEqual(codes.sort(), [0, 3, 3, 3, 3, 3]); assert.equal(msgs(b).filter((m) => m.text === 'Parallel').length, 1); assert.equal(msgs(b).filter((m) => /^Mine /.test(m.text)).length, 6);
    ok('six processes sending at once: one shared message once, and no message lost');

    // ---------- reassignment ----------
    assert.equal(codeOf(() => send(a, 'x', 'claude-code@cc-bbb')), 'OWNER_CHANGED'); before = cmds();
    const other = new Store(V); other.update(a.id, { assignee: 'openai-mcp Codex' }); // by another process, by name
    assert.equal(other.get(a.id).meta.owner_session, undefined, 'the previous session no longer owns it');
    assert.equal(codeOf(() => send(a, 'For Claude only', 'claude-code@cc-aaa')), 'OWNER_CHANGED'); assert.equal(cmds(), before, 'nothing was sent');
    assert.equal(codeOf(() => T.assign(store, { task: a.id, to: 'claude-code@cc-bbb', from: 'claude-code@cc-aaa' })), 'OWNER_CHANGED');
    send(a, 'Hello Codex', 'openai-mcp Codex'); assert.equal(claim('openai-mcp ChatGPT', 'mcp-2').length, 0, 'a relative of the named agent gets nothing');
    const cx = claim('openai-mcp Codex', 'mcp-1'); assert.equal(cx.length, 1); assert.ok(cx[0].earlier_in_this_chat.some((x) => /Now all done/.test(x)), 'a new agent gets the conversation so far');
    assert.equal(T.detail(store, a.id).owner.address, 'openai-mcp Codex@mcp-1', 'the conversation stays with the session that picked it up'); send(a, 'Next', 'openai-mcp Codex');
    assert.equal(claim('openai-mcp Codex', 'mcp-9').length, 0); assert.equal(claim('openai-mcp Codex', 'mcp-1').length, 1);
    const r = T.assign(store, { task: a.id, to: 'claude-code@cc-bbb', from: 'openai-mcp Codex@mcp-1' }); assert.equal(r.owner.address, 'claude-code@cc-bbb');
    assert.equal(codeOf(() => T.assign(store, { task: a.id, to: 'claude-code@nope', from: 'claude-code@cc-bbb' })), 'ENDED');
    store.update(b.id, { project: 'other' }); assert.equal(codeOf(() => send(b, 'x', 'claude-code@cc-bbb')), 'PROJECT_CHANGED'); store.update(b.id, { project: 'shop' });
    ok('after a reassignment or a move nothing is sent until the user sees the new agent; only the named agent receives it, with the earlier messages');

    // ---------- stale and ended sessions ----------
    const c = task('Stale', { assignee: 'claude-code', owner_session: 'cc-old' }); assert.equal(T.detail(store, c.id).owner.state, 'unknown');
    sessions.upsert(V, 'cc-old', { agent: 'claude-code', status: 'waiting', step: 'Idle' }); age('cc-old', 5 * 3600e3);
    assert.equal(T.detail(store, c.id).owner.state, 'quiet'); send(c, 'Still there?', 'claude-code@cc-old'); assert.ok(!claim('claude-code', 'cc-ddd').some((x) => x.task === c.id), 'not handed to another session');
    const took = claim('claude-code', 'cc-old').find((x) => x.task === c.id); const cf = path.join(V, '.cortex', 'commands', took.id + '.json');
    fs.writeFileSync(cf, JSON.stringify({ ...JSON.parse(fs.readFileSync(cf, 'utf8')), target: 'claude-code', takenAt: new Date(Date.now() - 9 * 3600e3).toISOString() }));
    assert.ok(!claim('claude-code', 'cc-ddd').some((x) => x.task === c.id), 'an unanswered chat message is not passed on after hours'); assert.equal(msgs(c)[0].status, 'taken');
    sessions.upsert(V, 'cc-old', { status: 'done', step: 'Session ended' }); assert.equal(T.detail(store, c.id).owner.state, 'ended'); before = cmds();
    assert.equal(codeOf(() => send(c, 'Hello?', 'claude-code@cc-old')), 'NO_AGENT'); assert.equal(cmds(), before);
    const d = task('Nobody'); assert.equal(codeOf(() => send(d, 'x', '')), 'NO_AGENT'); const y = task('Mine', { assignee: 'you' }); assert.equal(codeOf(() => send(y, 'x', 'you')), 'NO_AGENT');
    store.update(d.id, { assignee: 'openai-mcp Codex', owner_session: 'cc-aaa' }); assert.equal(T.detail(store, d.id).owner.session, undefined, 'a session of another agent is not used');
    ok('a quiet session keeps its messages; an ended one, nobody or the user cannot be messaged; nothing is passed to another session');

    // ---------- withdraw, failure, removed command ----------
    const e = task('Withdraw', { assignee: 'claude-code', owner_session: 'cc-aaa' }); const s1 = send(e, 'Never mind', 'claude-code@cc-aaa'); T.cancel(store, { task: e.id, id: s1.id });
    assert.equal(msgs(e)[0].status, 'cancelled'); assert.ok(!claim('claude-code', 'cc-aaa').some((x) => x.task === e.id));
    const s0 = send(e, 'Taken this moment', 'claude-code@cc-aaa'); const c0 = agents.listCommands(V).find((x) => x.text === 'Taken this moment'); const claimFile = path.join(V, '.cortex', 'commands', c0.id + '.claim');
    fs.writeFileSync(claimFile, ''); assert.equal(codeOf(() => T.cancel(store, { task: e.id, id: s0.id })), 'TAKEN', 'an agent is just taking it'); fs.unlinkSync(claimFile); T.cancel(store, { task: e.id, id: s0.id });
    const s2 = send(e, 'Do it', 'claude-code@cc-aaa'); const g2 = claim('claude-code', 'cc-aaa').find((x) => x.task === e.id); assert.equal(codeOf(() => T.cancel(store, { task: e.id, id: s2.id })), 'TAKEN');
    agents.completeCommand(V, g2.id, { result: 'No access', failed: true }, 'claude-code', 'cc-aaa'); assert.equal(msgs(e)[2].status, 'failed'); assert.ok(msgs(e)[3].failed && msgs(e)[3].text === 'No access');
    send(e, 'Gone', 'claude-code@cc-aaa'); const gc = agents.listCommands(V).find((x) => x.text === 'Gone'); agents.deleteCommand(V, gc.id); assert.match(msgs(e).pop().why, /removed/);
    // Cortex stopped between saving the answer and adding it to the conversation
    send(e, 'Crash', 'claude-code@cc-aaa'); const g3 = claim('claude-code', 'cc-aaa').find((x) => x.instruction === 'Crash'); const f3 = path.join(V, '.cortex', 'commands', g3.id + '.json');
    fs.writeFileSync(f3, JSON.stringify({ ...JSON.parse(fs.readFileSync(f3, 'utf8')), status: 'done', result: 'Saved before the crash', doneAt: new Date().toISOString() })); assert.equal(msgs(e).pop().text, 'Saved before the crash');
    ok('withdrawn, failed and removed messages say so; an answer saved just before a crash still appears');

    // ---------- a new task with an old id, damaged file, limits ----------
    store.remove(e.id); await wait(5); const e2 = task('Withdraw', { assignee: 'claude-code', owner_session: 'cc-aaa' }); assert.equal(e2.id, e.id); assert.equal(msgs(e2).length, 0);
    const tf = path.join(V, '.cortex', 'threads', T.keyOf(c) + '.json'); const good = fs.readFileSync(tf); fs.writeFileSync(tf, good.subarray(0, 40));
    assert.throws(() => T.detail(store, c.id)); assert.deepEqual(T.inbox(store).problems, ['Stale']); assert.throws(() => send(c, 'x', 'claude-code@cc-old')); assert.equal(fs.readFileSync(tf).length, 40, 'a damaged conversation is never overwritten'); fs.writeFileSync(tf, good);
    assert.equal(codeOf(() => send(a, 'x'.repeat(8001), 'claude-code@cc-bbb')), 'TOO_LONG'); assert.equal(codeOf(() => send(a, '  ', 'claude-code@cc-bbb')), 'EMPTY'); assert.equal(codeOf(() => T.detail(store, 'tasks/none')), 'NO_TASK'); assert.equal(codeOf(() => T.detail(store, 'Sync check')), 'NO_TASK', 'exact ids only');
    ok('a new task never shows a deleted task\'s conversation; a damaged file is reported and left alone; limits hold');

    // ---------- through the running server: HTTP and MCP ----------
    const port = 47700 + Math.floor(Math.random() * 90); const base = `http://127.0.0.1:${port}`;
    srv = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'cortex.js'), 'serve', '--vault', V, '--port', String(port)], { stdio: 'ignore' });
    for (let i = 0; i < 80; i++) { try { if ((await fetch(base + '/healthz')).ok) break; } catch { /* starting */ } await wait(200); }
    const http = async (p, body) => { const q = await fetch(base + p, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}); return { status: q.status, j: await q.json() }; };
    let sid; const rpc = async (method, params, nid = 1) => { const q = await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(sid ? { 'Mcp-Session-Id': sid } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: nid, method, params }) }); sid = q.headers.get('mcp-session-id') || sid; const x = await q.text(); const m = x.match(/\{.*\}/s); return m ? JSON.parse(m[0]) : null; };
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tester', version: '1' } });
    const tool = async (name, args = {}) => { const q = await rpc('tools/call', { name, arguments: args }); const x = q.result.content[0].text; try { return JSON.parse(x); } catch { return x; } };
    const me = (await tool('agent_list')).your_address; const live = (await tool('task_create', { title: 'Over HTTP', project: 'shop' })).id; await tool('live_update', { step: 'Working on it' }); await tool('task_claim', { task: live, id: live });
    let det = (await http('/api/threads?task=' + encodeURIComponent(live))).j; assert.equal(det.owner.address, me); assert.equal(det.owner.state, 'working');
    const body = { task: live, project: 'shop', to: me, id: id(), text: 'From the page' }; assert.equal((await http('/api/threads/send', body)).status, 201); assert.equal((await http('/api/threads/send', body)).status, 200);
    const stale = await http('/api/threads/send', { ...body, id: id(), to: 'claude-code@cc-aaa' }); assert.deepEqual([stale.status, stale.j.code, stale.j.owner.address], [409, 'OWNER_CHANGED', me]);
    const inb = await tool('messages_check'); const mine = inb.commands_from_user.filter((x) => x.task === live); assert.equal(mine.length, 1, 'delivered once'); await tool('command_complete', { id: mine[0].id, result: '**Done** over MCP' });
    await tool('agent_send', { to: 'you', task: live, message: 'Which colour?' }); await tool('agent_send', { to: 'you', task: live, message: 'Which colour?' });
    det = (await http('/api/threads?task=' + encodeURIComponent(live))).j; assert.deepEqual(det.messages.map((m) => m.text), ['From the page', '**Done** over MCP', 'Which colour?']); assert.equal((await http('/api/threads/unread')).j.unread >= 2, true);
    assert.ok(!('cmd' in det.messages[0])); assert.equal((await http('/api/threads?task=tasks%2Fnone')).status, 404);
    const ag = (await http('/api/agents')).j; assert.deepEqual(ag.running, [], 'nothing was started');
    const noauth = await fetch(base + '/api/threads', { headers: { 'X-Forwarded-For': '203.0.113.9', 'CF-Connecting-IP': '203.0.113.9' } }); assert.equal(noauth.status, 401, 'another device needs its own sign-in');
    ok('page to agent and back through the real HTTP and MCP interfaces: delivered once, answered, and no agent started');
    console.log(`\n${passed} checks passed`);
  } finally { if (srv) { srv.kill(); await wait(300); } fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); }
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
