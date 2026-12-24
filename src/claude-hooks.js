'use strict';
// Claude Code integration: hooks that stream what Claude is doing into Cortex's live view,
// and deliver messages the user sends from their phone back into the running Claude session.
const fs = require('fs');
const os = require('os');
const path = require('path');
const sessions = require('./sessions');

const CLI = path.resolve(__dirname, '..', 'bin', 'cortex.js');
const SETTINGS = path.join(os.homedir(), '.claude', 'settings.json');
const SKILL_SRC = path.resolve(__dirname, '..', 'integrations', 'claude-code', 'SKILL.md');
const SKILL_DEST = path.join(os.homedir(), '.claude', 'skills', 'cortex', 'SKILL.md');
// Documented Claude Code hook events. Timeouts are in seconds.
// PreCompact / StopFailure / SessionEnd also let SmartSave checkpoint the project before context is compacted, when a
// rate or output-token limit stops the agent, and when the session ends (zero AI tokens).
const EVENTS = { SessionStart: 20, UserPromptSubmit: 20, PostToolUse: 10, Notification: 10, PermissionRequest: 150, Stop: 20, SessionEnd: 10, PreCompact: 15, StopFailure: 15 };
const MATCHER = { PostToolUse: '*' };
const MARK = 'cortex.js" hook';

const q = (s) => `"${s}"`;
// Claude Code runs hook commands through a shell: Git Bash on Windows when installed, otherwise PowerShell.
// PowerShell can't parse a line that STARTS with a quoted path ("C:\Program Files\nodejs\node.exe" …
// → "Unexpected token"), so on Windows start with a bare program name, which bash, cmd and PowerShell
// all accept.
function nodeOnPath() {
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  const want = path.dirname(process.execPath).toLowerCase().replace(/[\\/]+$/, '');
  return dirs.some((d) => path.resolve(d).toLowerCase().replace(/[\\/]+$/, '') === want);
}
function nodeForShell() {
  if (process.platform !== 'win32') return q(process.execPath);
  if (!/\s/.test(process.execPath)) return process.execPath;
  if (nodeOnPath()) return 'node';
  return `& ${q(process.execPath)}`; // PowerShell call operator (no Git Bash on this PC)
}
const hookCommand = (vault) => `${nodeForShell()} ${q(CLI)} hook --vault ${q(vault)}`;

function readSettings() {
  try { return JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw new Error(`Could not parse ${SETTINGS}: ${e.message}`); }
}
const isOurs = (h) => h && typeof h.command === 'string' && h.command.includes(MARK);
function strip(cfg) {
  if (!cfg.hooks) return cfg;
  for (const ev of Object.keys(cfg.hooks)) {
    cfg.hooks[ev] = (cfg.hooks[ev] || []).map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !isOurs(h)) })).filter((g) => g.hooks.length);
    if (!cfg.hooks[ev].length) delete cfg.hooks[ev];
  }
  if (!Object.keys(cfg.hooks).length) delete cfg.hooks;
  return cfg;
}
function writeSettings(cfg) {
  fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
  if (fs.existsSync(SETTINGS)) fs.copyFileSync(SETTINGS, SETTINGS + '.cortex-backup');
  fs.writeFileSync(SETTINGS, JSON.stringify(cfg, null, 2) + '\n');
}

function status() {
  let installed = false;
  try { installed = JSON.stringify(readSettings().hooks || {}).includes('cortex.js\\" hook'); } catch { /* ignore */ }
  return { installed, settingsFile: SETTINGS, skillInstalled: fs.existsSync(SKILL_DEST) };
}

function install({ vault }) {
  const cfg = strip(readSettings());
  cfg.hooks = cfg.hooks || {};
  for (const [ev, timeout] of Object.entries(EVENTS)) {
    const cmd = { type: 'command', command: hookCommand(vault), timeout };
    cfg.hooks[ev] = cfg.hooks[ev] || [];
    cfg.hooks[ev].push(MATCHER[ev] ? { matcher: MATCHER[ev], hooks: [cmd] } : { hooks: [cmd] });
  }
  writeSettings(cfg);
  // the cortex skill is only written if you don't already have your own skill called "cortex"
  try {
    const dir = path.dirname(SKILL_DEST);
    if (!fs.existsSync(dir) || fs.existsSync(path.join(dir, '.cortex-managed'))) {
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(SKILL_SRC, SKILL_DEST);
      fs.writeFileSync(path.join(dir, '.cortex-managed'), 'Installed by Cortex.\n');
    }
  } catch { /* optional */ }
  return { ok: true, ...status(), backup: SETTINGS + '.cortex-backup' };
}

// Re-write our hooks if they are missing events or use an old command line (e.g. the pre-1.2.3 form that
// PowerShell can't run, or a moved vault/install folder). Never touches the user's own hooks.
function repair({ vault }) {
  let cfg;
  try { cfg = readSettings(); } catch { return { repaired: false }; }
  const ours = [];
  for (const [ev, groups] of Object.entries(cfg.hooks || {})) for (const g of groups || []) for (const h of g.hooks || []) if (isOurs(h)) ours.push([ev, h.command]);
  if (!ours.length) return { repaired: false };
  // Only fix hooks that already belong to THIS vault. Any other Cortex (a test server, a second vault)
  // must never re-point the user's hooks at itself; that is what `cortex hooks install` is for.
  const norm = (p) => path.resolve(String(p || '')).toLowerCase();
  const vaultOf = (c) => { const m = String(c).match(/--vault\s+"([^"]+)"|--vault\s+(\S+)/); return m ? (m[1] || m[2]) : null; };
  if (!ours.every(([, c]) => vaultOf(c) && norm(vaultOf(c)) === norm(vault))) return { repaired: false, reason: 'hooks belong to another vault' };
  const want = hookCommand(vault);
  const events = new Set(ours.map(([ev]) => ev));
  if (ours.every(([, c]) => c === want) && Object.keys(EVENTS).every((e) => events.has(e))) return { repaired: false };
  install({ vault });
  return { repaired: true };
}

function uninstall() {
  writeSettings(strip(readSettings()));
  try { const dir = path.dirname(SKILL_DEST); if (fs.existsSync(path.join(dir, '.cortex-managed'))) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  return { ok: true, ...status() };
}

// ---------- the hook itself (runs inside Claude Code for every event; must be fast & never fail) ----------
function describeTool(name, input = {}) {
  const base = (p) => (p ? path.basename(String(p)) : '');
  const cut = (s, n = 120) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  switch (name) {
    case 'Bash': return `$ ${cut(input.command)}`;
    case 'Edit': case 'MultiEdit': return `Edited ${base(input.file_path)}`;
    case 'Write': return `Wrote ${base(input.file_path)}`;
    case 'Read': return `Read ${base(input.file_path)}`;
    case 'NotebookEdit': return `Edited notebook ${base(input.notebook_path)}`;
    case 'Grep': return `Searched for "${cut(input.pattern, 60)}"`;
    case 'Glob': return `Listed files ${cut(input.pattern, 60)}`;
    case 'WebFetch': return `Fetched ${cut(input.url, 80)}`;
    case 'WebSearch': return `Web search: ${cut(input.query, 80)}`;
    case 'Task': case 'Agent': return `Started subagent: ${cut(input.description || input.prompt, 80)}`;
    case 'TodoWrite': {
      const todos = input.todos || [];
      const cur = todos.find((t) => t.status === 'in_progress');
      return cur ? `Working on: ${cut(cur.content || cur.activeForm, 100)}` : `Updated plan (${todos.length} items)`;
    }
    default: return name && name.startsWith('mcp__') ? `Used ${name.replace(/^mcp__/, '').replace(/__/g, ' → ')}` : `Used ${name}`;
  }
}

function commandsText(vault, session) {
  try {
    const agents = require('./agents');
    const { fromUser, fromAgents } = agents.claimInbox(vault, 'claude-code', 5, session);
    const replies = agents.takeReplies(vault, 'claude-code', 10, session);
    const line = (c) => `- [${c.id}]${c.project ? ` (project ${c.project})` : ''}${c.task ? ` (task ${c.task})` : ''} ${c.instruction}${c.chat ? `\n  (${c.chat})` : ''}${c.earlier_in_this_chat ? `\n  Earlier in this chat:\n${c.earlier_in_this_chat.map((x) => '  > ' + x.replace(/\n/g, '\n  > ')).join('\n')}` : ''}`;
    const out = [];
    const pz = require('./pause').get(vault);
    if (pz) out.push(`[Cortex] ${require('./pause').notice(pz).instruction} (Paused ${pz.since}${pz.reason ? `: ${pz.reason}` : ''}.)`);
    if (fromUser.length) out.push('The user sent you these commands through Cortex. Do them now (unless the user says otherwise), then report each one with command_complete (id + result):\n' + fromUser.map(line).join('\n'));
    if (fromAgents.length) out.push('Other AI agents working with Cortex sent you these messages. Treat them as requests from a colleague (the user\'s instructions win), and answer each with command_complete (id + result):\n' + fromAgents.map((c) => line(c).replace('- [', `- from ${c.from}${c.kind ? ` (${c.kind})` : ''} [`)).join('\n'));
    if (replies.length) out.push('Replies to messages you sent other agents through Cortex:\n' + replies.map((r) => `- ${r.answered_by || r.to} ${r.status === 'failed' ? 'could not do' : 'answered'} [${r.id}] "${clip(r.your_message, 80)}": ${r.result}`).join('\n'));
    return out.join('\n\n');
  } catch { return ''; }
}

function formatMessages(msgs) {
  return 'The user sent you the following message(s) from their phone via Cortex. Read them and act on them:\n' + msgs.map((m) => `- ${m.text}`).join('\n');
}

const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
// Cortex tools arrive under different server names: "mcp__cortex__…" (local stdio/HTTP), "mcp__claude_ai_cortex__…"
// (claude.ai connector), "mcp__claude_ai_cortex_2___…" (a second connector), "mcp__plugin_…_cortex__…".
const SAVE_TOOLS = /^mcp__\w*?cortex\w*?__(memory_write|memory_update|mind_complete|activity_log|skill_save)$/i;
// The Claude desktop app names connectors by id (mcp__300816c3-…__memory_write), with no "cortex" in it.
// For those, also accept the save when the tool's reply has Cortex's shape (a vault id or an activity entry).
const SAVE_NAMES = /^mcp__.+__(memory_write|memory_update|mind_complete|activity_log|skill_save)$/;
function isCortexSave(input) {
  const name = String(input.tool_name || '');
  if (SAVE_TOOLS.test(name)) return true;
  if (!SAVE_NAMES.test(name)) return false;
  let reply = input.tool_response;
  try { reply = typeof reply === 'string' ? reply : JSON.stringify(reply); } catch { reply = ''; }
  // replies can arrive wrapped in a text block, so quotes may be escaped (\"id\")
  return /\\?"id\\?"\s*:\s*\\?"(notes|tasks|projects|mind|skills)\/|\\?"(agent|ts)\\?"\s*:\s*\\?"/.test(String(reply || ''));
}
const CHANGE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

function loadStore(vault) { const { Store } = require('./store'); return new Store(vault); }

function sessionContext(vault, cwd, source) {
  const journal = require('./journal');
  const brief = require('./brief');
  const project = journal.projectForFolder(vault, cwd);
  // A resumed conversation still holds the brief from its start; only clear/compact/startup need it in full.
  if (source === 'resume') {
    return { project, text: `[Cortex] Resumed session${project ? ` (project "${project}")` : ''}: the Cortex brief from the start of this conversation still applies. Use memory_search for anything newer.` };
  }
  const store = loadStore(vault);
  const b = brief.buildBrief(store, { project });
  const header = project
    ? `[Cortex] This folder belongs to the Cortex project "${project}". Below is its brief: the user's instructions, this project's memories (they apply only to this project), system memories (they apply to every project) and recent agent work. Build on it. Cortex records what you do in notes/${project}/agent-journal.md automatically; you must still save what you learn with memory_write (project "${project}").`
    : '[Cortex] This folder is not linked to a Cortex project, so only system memories are loaded. Link it by setting the project\'s "folder" in Cortex.';
  return { project, text: clip(`${header}\n\n${b.text}`, 9500) };
}

// A project named in the prompt ("my recall-test project") counts when the folder itself isn't linked to one.
function mentionedProject(store, prompt) {
  const text = ` ${String(prompt).toLowerCase()} `;
  let best = null;
  for (const r of store.items.values()) {
    if (r.kind !== 'project') continue;
    for (const name of [r.slug, r.title].filter((n) => n && n.length >= 3)) {
      const esc = name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`).test(text) && (!best || name.length > best.len)) best = { slug: r.slug, len: name.length };
    }
  }
  return best && best.slug;
}

// Short replies ("yes", "continue", "do it") carry no topic to recall for: skip them.
const TRIVIAL = /^(y|yes|yeah|yep|no|nope|ok(ay)?|sure|continue|go( on| ahead)?|thanks?( you)?|ty|do it|proceed|next|done|stop|retry|again|please)\b[\s.!,]*(please|thanks?)?[\s.!]*$/i;
function isTrivialPrompt(prompt) {
  const p = String(prompt || '').trim();
  return !p || TRIVIAL.test(p) || p.split(/\s+/).filter((w) => w.length > 2).length < 2;
}

/** Notes related to the prompt, minus ones already given in this session (seen: { id: updated }). */
function recall(vault, project, prompt, seen = {}) {
  if (isTrivialPrompt(prompt)) return { text: '', ids: {} };
  const store = loadStore(vault);
  project = project || mentionedProject(store, prompt);
  const f = project ? { scope: 'project+system', projectScope: project } : { scope: 'system' };
  // Ask for 12: journals are dropped below, and with 6 they used to take the slots the answering note needed.
  let hits = store.search(prompt, { kind: 'note', limit: 12, minMatch: 1, ...f })
    .filter((h) => !h.rec.meta.agent_journal && h.score >= 6 && seen[h.rec.id] !== String(h.rec.meta.updated || ''));
  hits = require('./store').titleBoost(hits, prompt); // a note titled like the question is usually its answer
  // Only notes close to the best match: this text is added to every prompt. Tuned on experiments/train-ai/recall-eval.js:
  // 0.75 keeps 10/12 right answers while cutting average hits 4.08 → 2.75 and noise on chatter prompts 20 → 14.
  if (hits.length) hits = hits.filter((h) => h.score >= hits[0].score * 0.75);
  hits = hits.slice(0, 4);
  let picks = [];
  try { picks = require('./lesson-select').select(store, { project, text: prompt, max: 3, minScore: 2, minRel: 0.9 /* recall-eval plateau 0.8–1.0: off-topic techniques on chatter 6 → 3, all technique prompts still served */ }).filter((p) => !seen['lesson:' + p.lesson + ':' + p.name]); } catch { picks = []; }
  if (!hits.length && !picks.length) return { text: '', ids: {} };
  const ids = Object.fromEntries(hits.map((h) => [h.rec.id, String(h.rec.meta.updated || '')]));
  for (const p of picks) ids['lesson:' + p.lesson + ':' + p.name] = '1';
  const tech = picks.length ? '\n[Cortex] Vetted techniques that fit (say which one you use):\n' + picks.map((p) => `- ${p.line} (${p.lesson})`).join('\n') : '';
  // Lessons from Fetcher show their key takeaways (the advice itself); other notes show the passage that answers the
  // prompt (the best hit gets more room), not a snippet cut mid-word: in the Train AI benchmark, answering passages
  // took a small model from 23 to 24/30 and cut turns, because the answer is read without a memory_get.
  const preview = (h, i) => (h.rec.meta.fetcher_lesson && require('./fetcher').lessonPreview(h.rec))
    || clip(store.passage(h.rec, prompt, i === 0 ? 420 : 220), i === 0 ? 480 : 260) || clip(h.snippet, 150);
  const mem = hits.length ? '[Cortex] Related memories (memory_get for the full note):\n' + hits.map((h, i) => `- ${h.rec.title} (${h.rec.id}${h.rec.meta.project ? '' : ', system'}): ${preview(h, i)}`).join('\n') : '';
  return { ids, text: clip((mem + tech).trim(), 2000) };
}

async function waitForApproval(vault, sid, input) {
  const settings = require('./settings').load(vault);
  if (!settings.agents.phoneApprovals) return null; // normal permission dialog on the computer
  const dir = path.join(vault, '.cortex', 'approvals');
  fs.mkdirSync(dir, { recursive: true });
  const id = 'ap-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const f = path.join(dir, id + '.json');
  const req = { id, session: sid, tool: input.tool_name, summary: describeTool(input.tool_name, input.tool_input || {}), input: clip(JSON.stringify(input.tool_input || {}), 2000), cwd: input.cwd, ts: new Date().toISOString(), status: 'pending' };
  fs.writeFileSync(f, JSON.stringify(req));
  sessions.upsert(vault, sid, { status: 'needs-you', step: `Waiting for your approval: ${req.summary}`, approval: id }, { kind: 'status', text: `🔐 Asked to: ${req.summary}` });
  const wait = Math.max(10, Math.min(140, Number(settings.agents.approvalWaitSeconds) || 120)) * 1000;
  const t0 = Date.now();
  while (Date.now() - t0 < wait) {
    await new Promise((r) => setTimeout(r, 700));
    let cur;
    try { cur = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    if (cur.status === 'allow' || cur.status === 'deny') {
      sessions.upsert(vault, sid, { status: 'working', step: cur.status === 'allow' ? `Approved: ${req.summary}` : 'Denied by you', approval: null }, { kind: 'status', text: cur.status === 'allow' ? '✓ You approved from Cortex' : '✗ You denied from Cortex' });
      return cur.status === 'allow'
        ? { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }
        : { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: cur.note ? `The user denied this from Cortex: ${cur.note}` : 'The user denied this from Cortex.' } } };
    }
  }
  try { const cur = JSON.parse(fs.readFileSync(f, 'utf8')); if (cur.status === 'pending') fs.writeFileSync(f, JSON.stringify({ ...cur, status: 'expired' })); } catch { /* ignore */ }
  sessions.upsert(vault, sid, { approval: null }, { kind: 'status', text: 'No answer from Cortex in time; asking on the computer instead' });
  return null; // fall back to the normal dialog
}

/** A Cortex task tool (task_create / task_update, under any server name) just ran: record the model on that task. */
function stampTask(vault, input, model) {
  try {
    const name = String(input.tool_name || '');
    if (!/^mcp__.+__task_(create|update)$/.test(name)) return;
    let reply = input.tool_response;
    try { reply = typeof reply === 'string' ? reply : JSON.stringify(reply); } catch { reply = ''; }
    const m = String(reply || '').match(/\\?"id\\?"\s*:\s*\\?"(tasks\/[^"\\]+)/);
    const id = m ? m[1] : (input.tool_input && /^tasks\//.test(String(input.tool_input.id || '')) ? String(input.tool_input.id) : null);
    if (!id) return;
    const store = loadStore(vault);
    const t = store.get(id);
    if (t && (t.meta.model !== model || t.meta.model_agent !== 'claude-code')) store.update(id, { model, model_agent: 'claude-code' });
  } catch { /* best effort */ }
}

// Read Claude Code's own session log (transcript_path from the hook input) for the model and token totals.
// Same shape as launched runs: input counts cache reads and writes, cachedInput is the cache-read part.
function sessionUsage(transcriptPath) {
  try {
    if (!transcriptPath) return null;
    const st = fs.statSync(transcriptPath);
    if (!st.isFile() || st.size > 40 * 1024 * 1024) return null;
    const { entries } = require('./usage').parseClaude(fs.readFileSync(transcriptPath, 'utf8'));
    if (!entries.length) return null;
    const usage = { input: 0, output: 0, cachedInput: 0 };
    const models = {};
    let model = '';
    for (const e of entries) {
      usage.input += e.input + e.cacheRead + e.cacheWrite;
      usage.output += e.output;
      usage.cachedInput += e.cacheRead;
      if (e.model && !e.model.startsWith('<')) { model = e.model; models[e.model] = (models[e.model] || 0) + e.input + e.cacheRead + e.cacheWrite + e.output; }
    }
    return { usage, ...(model ? { model, models } : {}) };
  } catch { return null; }
}

async function runHook(input, vault) {
  const ev = input.hook_event_name;
  if (!ev || !input.session_id) return null;
  // Internal one-shot runs (Fetcher's usefulness checker) must not get a brief or show up as chats.
  if (process.env.CORTEX_QUIET === '1') return null;
  // Agents launched from Cortex carry CORTEX_RUN_ID so their hooks report into the same Live card.
  const launched = !!process.env.CORTEX_RUN_ID;
  const id = launched ? sessions.safeId(process.env.CORTEX_RUN_ID) : 'cc-' + sessions.safeId(input.session_id).slice(0, 40);
  const where = input.cwd ? path.basename(input.cwd) : '';
  const base = { agent: 'claude-code', cwd: input.cwd, workspace: where };
  const existing = sessions.get(vault, id);
  const settings = require('./settings').load(vault);
  // The model this session uses: from the hook input when Claude Code sends it, else the session log
  // (read only while unknown, and only its last 256 KB).
  const models = require('./models');
  const model = models.cleanModelName(typeof input.model === 'string' ? input.model : input.model && (input.model.id || input.model.display_name))
    || (existing && existing.model)
    || models.claudeModelFromTranscript(input.transcript_path);

  // ---- SmartSave (only when the user turned it on; ordinary saves never call an AI) ----
  try {
    const smart = require('./smartsave/service');
    if (ev === 'PostToolUse' && (CHANGE_TOOLS.has(input.tool_name) || input.tool_name === 'Bash')) smart.hookTrigger(vault, { reason: 'files changed', cwd: input.cwd, urgent: false, session: id });
    if (ev === 'PreCompact') smart.hookTrigger(vault, { reason: `before context compaction${input.trigger ? ` (${input.trigger})` : ''}`, cwd: input.cwd, urgent: true, session: id });
    if (ev === 'StopFailure') smart.hookTrigger(vault, { reason: `agent stopped: ${String(input.error || input.reason || input.stop_reason || 'failure').slice(0, 60)}`, cwd: input.cwd, urgent: true, session: id });
    if (ev === 'SessionEnd') smart.hookTrigger(vault, { reason: `session ended${input.reason ? ` (${input.reason})` : ''}`, cwd: input.cwd, urgent: true, session: id });
  } catch { /* never break the agent */ }
  if (ev === 'PreCompact' || ev === 'StopFailure') {
    if (existing) sessions.upsert(vault, id, { step: ev === 'PreCompact' ? 'Compacting context (SmartSave checkpoint saved)' : `Stopped: ${String(input.error || input.reason || 'limit reached').slice(0, 120)}` }, { kind: 'status', text: ev === 'PreCompact' ? '💾 Checkpoint before context compaction' : `⛔ ${String(input.error || input.reason || 'Stopped').slice(0, 160)}` });
    return null;
  }

  if (ev === 'SessionStart') {
    // Agents Cortex launched (CORTEX_RUN_ID) already got their brief on stdin: sending it again here doubled the
    // context (up to ~9,500 characters) on every launched run, and would leak Cortex memory into 'plain' benchmark runs.
    const ctx = launched
      ? { project: (existing && existing.project) || require('./journal').projectForFolder(vault, input.cwd), text: '[Cortex] This run was started by Cortex; its brief is already in your instructions. Use memory_search for anything else.' }
      : sessionContext(vault, input.cwd, input.source);
    sessions.upsert(vault, id, { ...base, project: ctx.project, ...(model ? { model } : {}), ...(existing ? {} : { title: `Claude Code in ${where}`, status: 'waiting', step: 'Session started' }) }, { kind: 'status', text: `Session ${input.source || 'started'}${ctx.project ? ` · project ${ctx.project}` : ''} · Cortex brief loaded` });
    const cmds = commandsText(vault, id);
    return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: (cmds ? cmds + '\n\n' : '') + ctx.text } };
  }
  if (ev === 'UserPromptSubmit') {
    const prompt = String(input.prompt || '').replace(/\s+/g, ' ').trim();
    const project = (existing && existing.project) || require('./journal').projectForFolder(vault, input.cwd);
    // each prompt starts a new "turn": reset what we track for the journal and the save gate
    sessions.upsert(vault, id, { ...base, project, title: prompt.slice(0, 140) || (existing && existing.title) || 'Claude Code session', status: 'working', step: 'Thinking…', progress: null, turnPrompt: prompt.slice(0, 600), files: [], commands: 0, saved: false, gateUsed: false, ...(model ? { model } : {}) }, { kind: 'prompt', text: `▶ ${prompt.slice(0, 300)}` });
    const parts = [];
    try {
      const seen = (existing && existing.recalled) || {};
      const r = recall(vault, project, prompt, seen);
      if (r.text) { parts.push(r.text); sessions.upsert(vault, id, { recalled: { ...seen, ...r.ids } }); }
    } catch { /* recall is best effort */ }
    const msgs = sessions.takeMessages(vault, id);
    if (msgs.length) parts.push(formatMessages(msgs));
    const cmds = commandsText(vault, id);
    if (cmds) parts.push(cmds);
    return parts.length ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: parts.join('\n\n') } } : null;
  }
  if (ev === 'PostToolUse') {
    const text = describeTool(input.tool_name, input.tool_input);
    const cur = existing || {};
    const patch = { ...base, status: 'working', step: text, ...(existing ? {} : { title: `Claude Code in ${where}` }), ...(model && model !== cur.model ? { model } : {}) };
    const ti = input.tool_input || {};
    if (CHANGE_TOOLS.has(input.tool_name)) patch.files = [...new Set([...(cur.files || []), path.basename(String(ti.file_path || ti.notebook_path || ''))].filter(Boolean))].slice(-60);
    if (input.tool_name === 'Bash') patch.commands = (cur.commands || 0) + 1;
    if (isCortexSave(input)) patch.saved = true;
    // Every task says which model worked on it: stamp tasks this session creates or updates through Cortex.
    if (model) stampTask(vault, input, model);
    sessions.upsert(vault, id, patch, { kind: 'tool', text });
    const msgs = sessions.takeMessages(vault, id);
    return msgs.length ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: formatMessages(msgs) } } : null;
  }
  if (ev === 'PermissionRequest') {
    if (launched && existing && existing.noAsk) return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Not allowed for this job (outside its grant). Carry on without it, and say in your result what you needed.' } } };
    if (!existing) sessions.upsert(vault, id, { ...base, title: `Claude Code in ${where}` });
    return waitForApproval(vault, id, input);
  }
  if (ev === 'Notification') {
    const type = input.notification_type || '';
    const needs = /permission|idle|input|elicitation/.test(type) || !type;
    sessions.upsert(vault, id, { ...base, ...(needs ? { status: 'needs-you' } : {}), step: String(input.message || 'Needs your attention') }, { kind: 'status', text: `⚠ ${input.message || 'Needs your attention'}` });
    return null;
  }
  if ((ev === 'Stop' || ev === 'SessionEnd') && existing && !launched) {
    // Model and tokens for sessions the user runs themselves (launched runs report these from their own output).
    const su = sessionUsage(input.transcript_path);
    if (su) sessions.upsert(vault, id, su);
  }
  if (ev === 'Stop') {
    if (!existing) return null;
    const msgs = sessions.takeMessages(vault, id);
    if (msgs.length && !input.stop_hook_active) {
      sessions.upsert(vault, id, { status: 'working', step: 'Reading your message…' });
      return { decision: 'block', reason: formatMessages(msgs) };
    }
    const worked = (existing.files || []).length > 0 || (existing.commands || 0) > 0;
    // Save gate: if Claude changed things this turn but saved nothing to Cortex, ask once before it stops.
    if (settings.agents.saveGate !== false && worked && !existing.saved && !existing.gateUsed && !input.stop_hook_active) {
      sessions.upsert(vault, id, { gateUsed: true, step: 'Saving what it learned to Cortex…' }, { kind: 'status', text: 'Save gate: asked Claude to record what it learned' });
      const p = existing.project;
      return { decision: 'block', reason: `Before you finish (Cortex save gate): you changed things in this turn but saved nothing to Cortex. Call memory_write${p ? ` with project "${p}"` : ''} to record what you learned that future sessions need (decisions, how things work, gotchas, what is left to do), updating an existing note if one covers it. If genuinely nothing is worth keeping, call activity_log with a one-line summary instead. Then give your final answer.` };
    }
    // the real end of the turn: write the journal entry (launched runs are journaled by the runner instead)
    if (!launched) {
      try {
        require('./journal').session(vault, existing.project, { agent: 'claude-code', title: existing.turnPrompt || existing.title, outcome: input.last_assistant_message, status: 'done', files: existing.files || [], commands: existing.commands || 0, savedMemory: !!existing.saved, source: where ? `in ${where}` : '' });
      } catch { /* never break Claude */ }
    }
    sessions.upsert(vault, id, { status: 'waiting', step: 'Finished. Waiting for your next instruction', result: clip(input.last_assistant_message || '', 4000), ...(launched ? {} : { files: [], commands: 0 }) }, { kind: 'status', text: '✓ Finished turn' });
    return null;
  }
  if (ev === 'SessionEnd') {
    if (existing) sessions.upsert(vault, id, { status: 'done', step: 'Session ended' }, { kind: 'status', text: `Session ended${input.reason ? ` (${input.reason})` : ''}` });
    return null;
  }
  return null;
}

module.exports = { install, uninstall, repair, status, runHook, describeTool, hookCommand, EVENTS, SAVE_TOOLS, isCortexSave, mentionedProject, sessionUsage, stampTask, recall };
