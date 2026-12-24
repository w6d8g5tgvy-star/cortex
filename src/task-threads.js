'use strict';
// One conversation per task between the user and the agent the task is assigned to (Agents page, 2.8).
//  - A message is delivered as a normal Cortex command (agents.js), so agents need nothing new: they receive it when
//    they check in and answer with command_complete. The conversation itself is kept in <vault>/.cortex/threads.
//  - It goes to exactly the agent (and session, when known) the user saw on the screen. If the task has another owner
//    by then, nothing is sent (OWNER_CHANGED): never rerouted silently, and sending never starts an agent.
//  - Every message has an id made by the page, so a repeated send (double click, retry after a lost reply) counts once.
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const agents = require('./agents'); const sessions = require('./sessions');
const { withFileLock, writeFileAtomic } = require('./store');

const MAX_TEXT = 8000; const MAX_REPLY = 20000; const QUIET_MS = 2 * 3600e3; const KNOWN_MS = 72 * 3600e3;
const FINAL = new Set(['replied', 'failed', 'cancelled']);
const now = () => new Date().toISOString();
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex');
const low = (s) => String(s || '').toLowerCase();
const dir = (vault) => path.join(vault, '.cortex', 'threads');
const err = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

// The creation time is part of the name: a new task that reuses a deleted task's id must not show the old conversation.
const keyOf = (t) => sha(`${t.id}\n${t.meta.created || t.created || ''}`).slice(0, 24);
const fileOf = (vault, key) => { if (!/^[a-f0-9]{24}$/.test(key)) throw err(400, 'BAD_THREAD', 'Unknown conversation'); return path.join(dir(vault), key + '.json'); };
function load(vault, key) {
  let text; try { text = fs.readFileSync(fileOf(vault, key), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { messages: [], read: '' }; throw e; }
  return JSON.parse(text); // a damaged file is an error, not an empty conversation that the next message would overwrite
}
const change = (vault, key, fn) => {
  fs.mkdirSync(dir(vault), { recursive: true }); const f = fileOf(vault, key);
  return withFileLock(f, () => { const th = load(vault, key); const before = JSON.stringify(th); const r = fn(th); if (JSON.stringify(th) !== before) writeFileAtomic(f, JSON.stringify(th)); return r; });
};

/** The conversation's name depends on the creation time: write it down for a task file made by hand without one. */
const dated = (store, t) => { if (!t.meta.created) { store.update(t.id, {}); return exactTask(store, t.id); } return t; };
/** The task with exactly this id, re-read from disk (another process may have reassigned it a moment ago). */
function exactTask(store, id) {
  let t = null; try { t = store.must(id); } catch { /* reported below */ }
  if (!t || t.kind !== 'task' || t.id !== id) throw err(404, 'NO_TASK', 'This task no longer exists');
  return store.fresh(t, { force: true }) || t;
}

// ---------------- who a task's messages go to ----------------
const split = (a) => { const i = String(a).indexOf('@'); return i < 0 ? [String(a), ''] : [a.slice(0, i), a.slice(i + 1)]; };
const ended = (s) => !!s.archived || (/^run-/.test(s.id) && ['done', 'error'].includes(s.status)) || s.step === 'Session ended';
const quiet = (s) => Date.now() - Date.parse(s.updated || s.started || 0) > QUIET_MS;
const isAgent = (s, name) => low(s.agent) === low(name) || agents.isFamily(name, s.agent);
const view = (s) => ({ address: agents.address(s.agent, s.id), agent: s.agent, session: s.id, title: s.title || undefined, project: s.project || undefined, status: s.status, step: s.step || undefined, model: s.model || undefined, last_seen: s.updated || s.started });

/**
 * { state, agent, session, address, ... }. state: none | you | ended (cannot be messaged) · working | waiting |
 * needs-you | quiet | unknown (that exact session) · any (named without a session: the next one that checks in).
 */
function owner(store, t, list = sessions.list(store.vault), messages = []) {
  const a = String(t.meta.assignee || '').trim();
  if (!a) return { state: 'none', address: '' };
  if (/^you\b/i.test(a)) return { state: 'you', address: 'you' };
  let [agent, session] = split(a);
  if (!session && t.meta.owner_session) { // recorded by an earlier owner? then it is not this agent's session
    const s = list.find((x) => x.id === t.meta.owner_session); if (!s || isAgent(s, agent)) session = t.meta.owner_session;
  }
  let follows;
  if (!session) { // named only: stay with the session that is already answering in this conversation
    const m = messages.filter((x) => x.from === 'you' && x.takenBySession && low(x.to.agent) === low(agent)).pop();
    const s = m && list.find((x) => x.id === m.takenBySession); if (s && !ended(s) && !quiet(s)) { session = s.id; follows = true; }
  }
  const s = session ? list.find((x) => x.id === session) : list.filter((x) => isAgent(x, agent) && !ended(x)).sort((x, y) => (x.updated < y.updated ? 1 : -1))[0];
  const state = !session ? 'any' : !s ? 'unknown' : ended(s) ? 'ended' : quiet(s) ? 'quiet' : ['working', 'needs-you'].includes(s.status) ? s.status : 'waiting';
  return { state, agent, session: session || undefined, address: agents.address(agent, session), follows, ...(s ? { step: s.step || undefined, model: s.model || undefined, last_seen: s.updated || s.started } : {}) };
}
const canSend = (o) => !['none', 'you', 'ended'].includes(o.state);
// The page may know the agent only by name while one of its sessions has picked the conversation up since: same agent.
const sameOwner = (seen, o) => low(seen) === low(o.address) || (!!o.follows && low(seen) === low(o.agent));

// ---------------- messages ----------------
const command = (vault, id) => { try { return JSON.parse(fs.readFileSync(path.join(vault, '.cortex', 'commands', id + '.json'), 'utf8')); } catch { return null; } };

/** Add an agent's answer to its message. Repeating the same answer changes nothing; a different later one is added. */
function addReply(th, c, { text, failed, agent, session, ts }) {
  const m = th.messages.find((x) => x.cmd === c.id); if (!m) return;
  const id = 'r-' + sha(`${c.id}\n${failed ? 1 : 0}\n${text}`).slice(0, 20);
  Object.assign(m, { takenBy: c.takenBy, takenBySession: c.takenBySession, takenAt: c.takenAt });
  if (!FINAL.has(m.status)) m.status = failed ? 'failed' : 'replied';
  if (!th.messages.some((x) => x.id === id)) th.messages.push({ id, from: 'agent', agent: agent || c.takenBy || c.target, session, text: String(text || '').slice(0, MAX_REPLY) || (failed ? 'Could not do it (no reason given).' : 'Done.'), failed: failed || undefined, re: m.id, ts: ts || now() });
}
/** Called by agents.completeCommand for commands that belong to a conversation. */
function reply(vault, c, answer) { change(vault, c.thread, (th) => addReply(th, c, answer)); }

/** Bring each open message up to date with its command (also after a crash between the two files). */
function settle(vault, th) {
  for (const m of th.messages) {
    if (m.from !== 'you' || FINAL.has(m.status)) continue;
    const c = command(vault, m.cmd);
    if (!c) { m.status = 'failed'; m.why = m.queued ? 'It was removed from the command list before it was answered.' : 'It could not be queued.'; continue; }
    if (['done', 'failed'].includes(c.status)) addReply(th, c, { text: c.result, failed: c.status === 'failed', ts: c.doneAt });
    else Object.assign(m, { queued: true, status: c.status === 'taken' ? 'taken' : c.status === 'cancelled' ? 'cancelled' : 'queued', takenBy: c.takenBy, takenBySession: c.takenBySession, takenAt: c.takenAt });
  }
  return th;
}
const read = (vault, key) => (fs.existsSync(fileOf(vault, key)) ? settle(vault, load(vault, key)) : { messages: [], read: '' });
const unread = (th) => th.messages.filter((m) => m.from === 'agent' && !(th.seen || []).includes(m.id)).length;

/** Send a message to a task's agent. `to` is the address the user saw; `id` is the page's own id for this message. */
function send(store, { task, project, to, id, text, from = 'you' }) {
  text = String(text || '').trim();
  if (!text) throw err(400, 'EMPTY', 'Write a message first');
  if (text.length > MAX_TEXT) throw err(400, 'TOO_LONG', `The message is too long (${text.length} of at most ${MAX_TEXT} characters)`);
  if (!/^[\w-]{8,64}$/.test(String(id || ''))) throw err(400, 'NO_ID', 'The message has no id');
  const first = dated(store, exactTask(store, task));
  return withFileLock(store.fileOf(first.id), () => { // the owner cannot change between the check and the send
    const t = exactTask(store, task);
    return change(store.vault, keyOf(t), (th) => {
      settle(store.vault, th);
      let m = th.messages.find((x) => x.id === id);
      if (m && m.text !== text) throw err(409, 'ID_USED', 'This message id was already used for another text');
      if (m && m.queued) return { id, status: m.status, duplicate: true, key: keyOf(t) };
      if ((project || '') !== (t.meta.project || '')) throw err(409, 'PROJECT_CHANGED', 'This task was moved to another project. Nothing was sent.');
      const o = owner(store, t, undefined, th.messages);
      if (!sameOwner(to, o)) throw err(409, 'OWNER_CHANGED', `This task now belongs to ${o.address || 'nobody'}. Nothing was sent.`, { owner: o });
      if (!canSend(o)) throw err(409, 'NO_AGENT', o.state === 'ended' ? 'That session has ended. Choose another agent.' : 'Choose an agent for this task first.', { owner: o });
      const cmd = 'cmd-' + crypto.randomBytes(5).toString('hex');
      if (m) Object.assign(m, { cmd, status: 'queued', why: undefined, to: { agent: o.agent, session: o.session } }); // an earlier try never reached the queue
      else { m = { id, from: 'you', by: from, text, ts: now(), to: { agent: o.agent, session: o.session }, cmd, status: 'queued' }; th.messages.push(m); }
      // Someone who was not part of the conversation so far gets its last messages along.
      const others = th.messages.slice(0, -1).filter((x) => x.status !== 'cancelled');
      const isNew = others.length && !others.some((x) => (x.from === 'you' ? x.takenBySession : x.session) === (o.session || '-'));
      const earlier = isNew ? others.slice(-6).map((x) => `${x.from === 'you' ? 'User' : x.agent}: ${x.text.slice(0, 400)}`) : undefined;
      agents.createCommand(store.vault, { id: cmd, thread: keyOf(t), text, target: o.address, project: t.meta.project, task: t.id, from, earlier });
      m.queued = true;
      return { id, status: 'queued', key: keyOf(t) };
    });
  });
}

/** Withdraw a message nobody has taken yet. */
function cancel(store, { task, id }) {
  const t = exactTask(store, task);
  return change(store.vault, keyOf(t), (th) => {
    settle(store.vault, th);
    const m = th.messages.find((x) => x.id === id && x.from === 'you'); if (!m) throw err(404, 'NO_MESSAGE', 'Message not found');
    if (m.status === 'cancelled') return { id, status: m.status };
    if (m.status !== 'queued' || !agents.cancelCommand(store.vault, m.cmd)) throw err(409, 'TAKEN', 'An agent already has this message');
    m.status = 'cancelled'; return { id, status: m.status };
  });
}

/** Mark exactly the shown messages as read: an answer that arrived a moment later stays unread. */
function markRead(store, { task, ids }) {
  const t = exactTask(store, task); if (!fs.existsSync(fileOf(store.vault, keyOf(t)))) return { unread: 0 };
  return change(store.vault, keyOf(t), (th) => {
    settle(store.vault, th); const seen = new Set(th.seen || []);
    for (const m of th.messages) if (m.from === 'agent' && [].concat(ids || []).includes(m.id)) seen.add(m.id);
    th.seen = [...seen]; return { unread: unread(th) };
  });
}

/** An agent writes in a task's conversation on its own (agent_send to "you" with a task). */
function fromAgent(store, t, { agent, session, text }) {
  text = String(text || '').trim().slice(0, MAX_REPLY); if (!text) throw new Error('The message is empty');
  return change(store.vault, keyOf(dated(store, t)), (th) => {
    const last = th.messages[th.messages.length - 1];
    if (last && last.from === 'agent' && last.agent === agent && last.session === session && last.text === text) return { id: last.id, duplicate: true };
    const m = { id: 'a-' + crypto.randomBytes(8).toString('hex'), from: 'agent', agent, session, text, ts: now() }; th.messages.push(m); return { id: m.id };
  });
}

/** Give the task to another agent. `from` is the owner the user saw. Messages already sent keep their addressee. */
function assign(store, { task, to, from }) {
  const t = dated(store, exactTask(store, task)); const [agent, session] = split(String(to || '').trim());
  if (!agent || /^you\b/i.test(agent)) throw err(400, 'NO_AGENT', 'Choose an agent');
  const s = session && sessions.get(store.vault, session);
  if (session && (!s || low(s.agent) !== low(agent) || ended(s))) throw err(409, 'ENDED', 'That session is no longer available. Choose another one.');
  const msgs = read(store.vault, keyOf(t)).messages; const cur = owner(store, t, undefined, msgs);
  if (!sameOwner(from, cur)) throw err(409, 'OWNER_CHANGED', `This task now belongs to ${cur.address || 'nobody'}.`, { owner: cur });
  const was = [t.meta.assignee || '', t.meta.owner_session || ''].join('\n');
  try {
    store.update(t.id, { assignee: agent, owner_session: session || null, claimed_at: session ? now() : null, append: `**${now().slice(0, 16).replace('T', ' ')} · you:** assigned to ${agents.address(agent, session)}${cur.address ? ` (was ${cur.address})` : ''}.` },
      { precondition: (r) => ([r.meta.assignee || '', r.meta.owner_session || ''].join('\n') === was ? '' : 'The task was reassigned at the same moment. Look again.') });
  } catch (e) { if (e.code === 'PRECONDITION') throw err(409, 'OWNER_CHANGED', e.message); throw e; }
  return { owner: owner(store, exactTask(store, task), undefined, msgs) };
}

// ---------------- what the page shows ----------------
const row = (store, t, th, list) => {
  const last = th.messages.filter((m) => m.status !== 'cancelled').pop();
  return { task: t.id, title: t.title, project: t.meta.project || '', status: t.meta.status || 'todo', priority: t.meta.priority, owner: owner(store, t, list, th.messages), unread: unread(th),
    waiting: th.messages.filter((m) => m.from === 'you' && ['queued', 'taken'].includes(m.status)).length, failed: !!last && last.status === 'failed',
    last: last ? { from: last.from === 'you' ? 'you' : last.agent, text: last.text.slice(0, 160), ts: last.ts } : null, updated: [t.meta.updated || '', last ? last.ts : ''].sort()[1] };
};
/** Every open task, plus finished ones that have a conversation, newest first. */
function inbox(store) {
  const list = sessions.list(store.vault); const out = []; const problems = [];
  for (const t of store.list('task')) {
    let th; try { th = read(store.vault, keyOf(t)); } catch { problems.push(t.title); th = { messages: [] }; }
    if (t.meta.status !== 'done' || th.messages.length) out.push(row(store, t, th, list));
  }
  return { threads: out.sort((a, b) => (a.updated < b.updated ? 1 : -1)), problems };
}
function detail(store, id) {
  const t = exactTask(store, id); const list = sessions.list(store.vault); const th = read(store.vault, keyOf(t)); const r = row(store, t, th, list);
  const s = list.find((x) => x.id === (r.owner.session || '')); // its log is shown only when the exact session is known
  const choices = list.filter((x) => !ended(x) && x.agent && !/^(you\b|cortex)/i.test(x.agent) && Date.now() - Date.parse(x.updated || 0) < KNOWN_MS).sort((a, b) => (a.updated < b.updated ? 1 : -1)).slice(0, 25).map(view);
  return { ...r, about: String(t.body || '').slice(0, 1500), can_send: canSend(r.owner), choices,
    log: s ? (s.events || []).slice(-30).map((e) => ({ ts: e.ts, kind: e.kind, text: e.text })) : [],
    messages: th.messages.map(({ cmd, queued, ...m }) => ({ ...m, unread: m.from === 'agent' && !(th.seen || []).includes(m.id) || undefined })) };
}
const unreadTotal = (store) => inbox(store).threads.reduce((n, x) => n + x.unread, 0);
const stamp = (vault) => { try { return fs.statSync(dir(vault)).mtimeMs; } catch { return 0; } };

module.exports = { send, cancel, markRead, assign, fromAgent, reply, inbox, detail, unreadTotal, owner, keyOf, stamp, QUIET_MS };
