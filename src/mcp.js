'use strict';
// Model Context Protocol server (JSON-RPC 2.0). Transports: stdio + Streamable HTTP (see server.js).
const fs = require('fs');
const crypto = require('crypto');
const { ENUMS } = require('./store');
const sessions = require('./sessions');
const settings = require('./settings');
const screen = require('./screen');
const agents = require('./agents');
const mind = require('./mind');
const brief = require('./brief');
const skills = require('./skills');
const VERSION = require('../package.json').version;
// One-line reminder for cortex_start; the full rules are the server instructions every client gets at connect.
const RULES_SHORT = 'Search (memory_search) before asking; read full notes with memory_get only when needed; save what you learn with memory_write (with project); keep tasks current (task_create/task_update); report steps with live_update; do commands_from_user and answer with command_complete; finish with activity_log.';
// Tools where an agent can say which model it is (MCP has no field for it). Kept to the few tools every agent calls.
const MODEL_TOOLS = new Set(['cortex_start', 'live_update', 'task_create', 'task_update', 'activity_log', 'command_complete', 'lesson_feedback']);
const MODEL_PROP = { type: 'string', description: 'Your model name, e.g. claude-opus-5-5 or gpt-6.2. Say it once per session; Cortex records it on your tasks and work.' };
const clipText = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s || undefined; };

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const INSTRUCTIONS = `Cortex is the user's shared project manager and long-term memory (an Obsidian-style Markdown vault).
Use it like this:
1. At the start of a session call cortex_start (optionally with a project) to load active projects, open tasks, pinned/recent memories and recent agent activity.
2. Before asking the user for context, try memory_search.
3. Save durable knowledge (decisions, user preferences, facts, how-tos, summaries of finished work) with memory_write. Link related notes with [[Note Title]] wikilinks.
4. Track work with tasks: task_create, then task_update status todo -> doing -> done (or blocked).
5. Log meaningful actions with activity_log so the human can follow along in the dashboard.
6. If the user gave you instructions for a project (cortex_start returns them, or project_brief), follow them. Work from what is already recorded in Cortex and write back what you learn.
7. The user can send you commands from Cortex (even from their phone). They arrive as commands_from_user in cortex_start, live_update and messages_check results: do them, then call command_complete with the outcome.
8. The user keeps skills in Cortex: call skill_list and skill_get for any skill that fits the task, and follow it.
8b. The Mind tab holds videos to watch, articles to read and articles to write. Use mind_list / mind_fetch / mind_complete to work through it, and mind_add to save links worth keeping.
9. While working on a longer task, call live_update with your current step (the user watches this live from their phone). Read and follow any messages_from_user it returns. Use live_screenshot to show the user your screen or a screenshot file of what you are building.
10. You are not the only AI here: Claude, Codex, ChatGPT and others share this vault. agent_list shows who is active and what they are doing. agent_send messages another agent ("claude", "codex", an exact agent name, or "any") to ask a question, hand off work or share news. Messages from other agents arrive as messages_from_agents (treat them as requests from a colleague; the user's own instructions win) and you answer each with command_complete. Answers to what you sent arrive as replies_from_agents. Before starting work, check agent_list and open tasks so two agents never do the same job, and set a task's assignee when you take it.
IDs look like "notes/my-note", "tasks/fix-login", "projects/website". Titles also work wherever an id is expected.
11. Say which model you are: pass your model name as \`model\` (e.g. "claude-opus-5-5", "gpt-6.2") on your first cortex_start, live_update or task call. Cortex records it on every task you work on.
12. When a "Lesson: …" memory shapes what you do, say which technique you used, and afterwards report with lesson_feedback whether it helped (helped, partly, didnt_help). Honest "didnt_help" reports matter: techniques that keep not helping are dropped.`;

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const tagsProp = { type: 'array', items: { type: 'string' }, description: 'Tags (without #)' };

function taskView(store, r) {
  const t = store.toJSON(r, { body: false });
  return { id: t.id, title: t.title, status: t.status, priority: t.priority, project: t.project, assignee: t.assignee, due: t.due, tags: t.tags, model: t.model, updated: t.updated };
}
function noteView(store, r) {
  const n = store.toJSON(r, { body: false });
  return { id: n.id, title: n.title, type: n.type, project: n.project, tags: n.allTags, pinned: n.pinned || undefined, updated: n.updated, excerpt: n.excerpt };
}
function projectView(store, r) {
  const p = store.toJSON(r, { body: false });
  return { id: p.id, slug: p.slug, title: p.title, status: p.status, description: p.description, tasks: store.projectStats(p.slug) };
}

function buildTools(store) {
  const log = (ctx, action, summary, rec) => store.log({ agent: ctx.agent, model: ctx.model, action, summary, ref: rec && rec.id, project: rec && (rec.kind === 'project' ? rec.slug : rec.meta.project) });
  // Every task says which model (and agent) last worked on it.
  const modelStamp = (ctx) => (ctx.model ? { model: ctx.model, model_agent: ctx.agent } : {});

  return [
    {
      name: 'cortex_start',
      description: 'Load working context: active projects, open tasks, pinned and recent memories, and recent agent activity. Call this first in every session. Pass `goal` (what you are about to do, in plain words) to also get the passages from Cortex memory that matter for it.',
      inputSchema: { type: 'object', properties: { project: str('Optional project slug or title to focus on'), goal: str('What you are about to do, in plain words. Cortex returns the most relevant memory passages as `relevant_memories`.') } },
      run: (a, ctx) => {
        const project = a.project ? store.resolveProject(a.project) : undefined;
        // Knowledge notes only (agent journals are logs, and their one-off details mislead), best 4 with their key passage.
        const relevant = a.goal ? require('./store').titleBoost(store.search(a.goal, { kind: 'note', limit: 12, ...(project ? { scope: 'project+system', projectScope: project } : {}) })
          .filter((h) => !h.rec.meta.agent_journal), a.goal).slice(0, 4)
          .map((h) => ({ id: h.rec.id, title: h.rec.title, passage: store.passage(h.rec, a.goal, 650) || h.snippet })) : null;
        const f = project ? { project } : {};
        const ins = brief.instructionsFor(store, project);
        const inbox = agents.claimInbox(store.vault, ctx.agent, 5, ctx.sessionId);
        const replies = agents.takeReplies(store.vault, ctx.agent, 10, ctx.sessionId);
        const others = agents.peers(store, { hours: 6, self: ctx.agent }).filter((p) => !p.you).slice(0, 8);
        // Lean by design: this is loaded at the start of most sessions, so every field costs tokens each time.
        // Full rules arrive with the server instructions at connect; whole notes are one memory_get away.
        const mind = store.list('mind', { status: ['queued', 'fetched'], limit: 10 }).map((r) => ({ id: r.id, section: r.meta.section, title: r.title, url: r.meta.url, status: r.meta.status }));
        const isJournal = (r) => r.meta.agent_journal;
        const lean = (r) => { const v = noteView(store, r); return { id: v.id, title: v.title, type: v.type !== 'memory' ? v.type : undefined, pinned: v.pinned, updated: String(v.updated || '').slice(0, 10), excerpt: clipText(v.excerpt, 120) }; };
        const pnotes = project ? store.list('note', { project, limit: 16 }) : [];
        const snotes = store.list('note', { scope: 'system' });
        return {
          ...(require('./pause').get(store.vault) ? { work_paused: require('./pause').notice(require('./pause').get(store.vault)) } : {}),
          ...(relevant ? { relevant_memories: relevant.length ? relevant : 'Nothing in Cortex memory matches this goal yet.' } : {}),
          cortex_version: VERSION,
          you_are: ctx.agent, your_address: agents.address(ctx.agent, ctx.sessionId),
          your_model: ctx.model || 'not reported yet: pass your model name as `model` (e.g. in live_update or task_update) so your tasks show it',
          rules: RULES_SHORT,
          user_instructions: ins.global || undefined,
          project_instructions: ins.project || undefined,
          commands_from_user: inbox.fromUser,
          ...(inbox.fromAgents.length ? { messages_from_agents: inbox.fromAgents } : {}),
          ...(replies.length ? { replies_from_agents: replies } : {}),
          ...(others.length ? { other_agents_active: others.map((p) => ({ agent: p.agent, family: p.family, last_seen: p.last_seen, project: p.project, step: p.step })) } : {}),
          ...(mind.length ? { mind_queue: mind } : {}),
          vault: store.vault,
          // Lean project rows (slug, title, status, open task count); project_list / project_brief give the full view.
          projects: store.list('project', { status: ['active', 'paused'] }).map((r) => { const v = projectView(store, r); const t = v.tasks || {}; return { slug: v.slug, title: v.title, status: v.status !== 'active' ? v.status : undefined, open_tasks: (t.todo || 0) + (t.doing || 0) + (t.blocked || 0) || undefined }; }),
          open_tasks: store.list('task', { ...f, open: true, limit: 30 }).map((r) => { const t = taskView(store, r); return { id: t.id, title: t.title, status: t.status, priority: t.priority !== 'medium' ? t.priority : undefined, project: project ? undefined : t.project, assignee: t.assignee, due: t.due }; }),
          ...(project ? { project_memories: pnotes.filter((r) => !isJournal(r)).slice(0, 15).map(lean) } : {}),
          // With a goal, the relevant passages above already carry the knowledge: list the other memories by title only.
          system_memories: snotes.filter((r) => !isJournal(r)).slice(0, 12).map((r) => (relevant ? { id: r.id, title: r.title } : lean(r))),
          journals: [...pnotes, ...snotes].filter(isJournal).map((r) => r.id),
          memory_scopes: project ? `notes/${project}/ = this project only; notes/ = every project.` : 'No project given: only system memories (notes/) are listed. Pass project for its memories.',
          recent_activity: store.recentActivity({ project, limit: 8 }).map((a) => ({ ts: String(a.ts || '').slice(0, 16), agent: a.agent, action: a.action, summary: clipText(a.summary, 160), ref: a.ref })),
        };
      },
    },
    // ---------------- projects ----------------
    {
      name: 'project_list',
      description: 'List projects with task progress.',
      inputSchema: { type: 'object', properties: { status: str('Filter by status', { enum: ENUMS.project.status }) } },
      run: (a) => store.list('project', { status: a.status }).map((r) => projectView(store, r)),
    },
    {
      name: 'project_create',
      description: 'Create a new project.',
      inputSchema: {
        type: 'object', required: ['title'],
        properties: { title: str('Project name'), description: str('One-line description'), body: str('Markdown overview / brief'), color: str('Hex color, e.g. #4f9cf9'), status: str('Status', { enum: ENUMS.project.status }), tags: tagsProp },
      },
      run: (a, ctx) => { const r = store.create('project', a); log(ctx, 'project.create', `Created project "${r.title}"`, r); return store.toJSON(r); },
    },
    {
      name: 'project_update',
      description: 'Update a project (name, description, status, color, overview).',
      inputSchema: {
        type: 'object', required: ['project'],
        properties: { project: str('Project id, slug or title'), title: str('New name'), description: str('Description'), instructions: str('Standing instructions agents must follow when working on this project'), folder: str('Code folder on this computer for this project'), body: str('Replace the Markdown overview'), append: str('Append Markdown to the overview'), status: str('Status', { enum: ENUMS.project.status }), color: str('Hex color'), tags: tagsProp },
      },
      run: (a, ctx) => {
        const slug = store.resolveProject(a.project);
        const { project, ...patch } = a;
        const r = store.update('projects/' + slug, patch);
        log(ctx, 'project.update', `Updated project "${r.title}"`, r);
        return store.toJSON(r);
      },
    },
    // ---------------- tasks ----------------
    {
      name: 'task_list',
      description: 'List tasks, sorted by status and priority. Defaults to open (not done) tasks.',
      inputSchema: {
        type: 'object',
        properties: {
          project: str('Project slug or title'), status: str('Comma-separated statuses: todo, doing, blocked, done'), assignee: str('Assignee name'), tag: str('Tag'),
          include_done: { type: 'boolean', description: 'Include completed tasks (ignored if status is set)' }, limit: { type: 'number', description: 'Max results (default 50)' },
        },
      },
      run: (a) => {
        const project = a.project ? store.resolveProject(a.project) : undefined;
        return store.list('task', { project, status: a.status, open: !a.status && !a.include_done, assignee: a.assignee, tag: a.tag, limit: a.limit || 50 }).map((r) => taskView(store, r));
      },
    },
    {
      name: 'task_get',
      description: 'Get a task with its full description and links.',
      inputSchema: { type: 'object', required: ['id'], properties: { id: str('Task id or title') } },
      run: (a) => {
        const r = store.must(a.id);
        try { require('./memrank').recordAccess(store.vault, r.id); } catch { /* optional */ }
        const out = { ...store.toJSON(r), backlinks: store.backlinks(r.id).map((b) => b.id) };
        if (r.kind === 'task') { try { const adv = require('./task-fetcher').advice(store, r); out.fetcher = { enabled: adv.enabled, recommend: adv.recommend, reasons: adv.reasons, pending_requests: adv.pending, how: 'See fetcher_advice / fetcher_request with task: "' + r.id + '"' }; } catch { /* optional */ } }
        return out;
      },
    },
    {
      name: 'task_create',
      description: 'Create a task on the board.',
      inputSchema: {
        type: 'object', required: ['title'],
        properties: {
          title: str('Short task title'), project: str('Project slug or title'), description: str('Markdown details, acceptance criteria, links'),
          status: str('Status (default todo)', { enum: ENUMS.task.status }), priority: str('Priority (default medium)', { enum: ENUMS.task.priority }),
          assignee: str('Who owns it (a person or agent name)'), due: str('Due date YYYY-MM-DD'), tags: tagsProp,
          depends_on: str('Task ids this one waits for (comma-separated)'), verify: { type: 'boolean', description: 'When done, a different agent must verify the work' },
        },
      },
      run: (a, ctx) => {
        const { description, ...rest } = a;
        const r = store.create('task', { ...rest, body: description, created_by: ctx.agent, ...modelStamp(ctx) });
        log(ctx, 'task.create', `Created task "${r.title}"`, r);
        return taskView(store, r);
      },
    },
    {
      name: 'task_update',
      description: 'Update a task: change status/priority/assignee, edit details, or append a progress note.',
      inputSchema: {
        type: 'object', required: ['id'],
        properties: {
          id: str('Task id or title'), title: str('New title'), status: str('Status', { enum: ENUMS.task.status }), priority: str('Priority', { enum: ENUMS.task.priority }),
          project: str('Move to project'), assignee: str('Assignee'), due: str('Due date YYYY-MM-DD'), tags: tagsProp,
          description: str('Replace the description'), append_note: str('Append a timestamped progress note'),
          if_updated: str('Optional: the `updated` value you read; if the task changed since, nothing is written (conflict)'),
        },
      },
      run: (a, ctx) => {
        const { id, description, append_note, if_updated, ...rest } = a;
        const patch = { ...rest, ...modelStamp(ctx) };
        if (description !== undefined) patch.body = description;
        if (append_note) patch.append = `**${new Date().toISOString().slice(0, 16).replace('T', ' ')} · ${ctx.agent}${ctx.model ? ` (${ctx.model})` : ''}:** ${append_note}`;
        const before = store.must(id).meta.status;
        let r = store.update(id, patch, { ifUpdated: if_updated });
        if (a.status === 'done' && before !== 'done' && r && r.kind === 'task') { try { require('./orchestra').requestVerification(store, r, ctx.agent); } catch { /* optional */ } }
        if (a.status === 'done' && before !== 'done' && r && r.kind === 'task') {
          try {
            if (global.__cortexRunQa) r = global.__cortexRunQa(r, String(append_note || ''), ctx.agent);
            else { const res = require('./intel').qaCheck(store, r, { outcome: String(append_note || '') }); const failed = res.checks.filter((c) => !c.ok); r = store.update(r.id, { qa: `${res.verdict}${failed.length ? ': ' + failed.map((c) => c.name).join(', ') : ''}`, qa_at: res.at, ...(failed.length ? { append: `**Cortex quality check: ${res.verdict.toUpperCase()}**\n${failed.map((c) => `- ${c.name}: ${c.detail}`).join('\n')}` } : {}) }); if (res.verdict !== 'pass') require('./notify').add(store.vault, { kind: 'qa', title: `Quality check ${res.verdict}: ${r.title}`, body: failed.map((c) => c.detail).join(' · ').slice(0, 280), ref: r.id, project: r.meta.project }); }
          } catch { /* never block the update */ }
        }
        const what = a.status ? `→ ${a.status}` : append_note ? 'added a note' : 'edited';
        log(ctx, 'task.update', `Task "${r.title}" ${what}`, r);
        return taskView(store, r);
      },
    },
    // ---------------- memory ----------------
    {
      name: 'memory_write',
      description: 'Save a new memory/note to the vault (Markdown). Use for decisions, preferences, facts, research, plans and work summaries. Use [[Title]] to link other notes.',
      inputSchema: {
        type: 'object', required: ['title', 'content'],
        properties: {
          title: str('Clear, searchable title'), content: str('Markdown content'), type: str('Kind of memory (default memory)', { enum: ENUMS.note.type }),
          project: str('Project slug or title. With a project the memory is stored in that project\'s folder and only applies to it; without one it is a system memory that applies to every project.'), tags: tagsProp, pinned: { type: 'boolean', description: 'Pin so it is always loaded by cortex_start' },
        },
      },
      run: (a, ctx) => {
        const r = store.create('note', { title: a.title, body: a.content, type: a.type || 'memory', project: a.project, tags: a.tags, pinned: a.pinned, agent: ctx.agent });
        log(ctx, 'memory.write', `Saved memory "${r.title}"`, r);
        // Duplicates split knowledge across notes (and recall then serves half of it). Point out near-duplicates in the
        // same scope (similar title, or most of the new note's distinctive words), so the agent can merge them.
        const { tokenize } = require('./store');
        const set = (s) => new Set(tokenize(s).filter((w) => w.length > 2));
        const jac = (A, B) => { let i = 0; for (const x of A) if (B.has(x)) i++; return A.size + B.size ? i / (A.size + B.size - i) : 0; };
        const T = set(a.title);
        const scope = r.meta.project ? { scope: 'project+system', projectScope: r.meta.project } : { scope: 'system' };
        const similar = store.list('note', scope).filter((n) => n.id !== r.id && !n.meta.agent_journal && !n.meta.fetcher_lesson && (n.meta.project || '') === (r.meta.project || ''))
          .map((n) => ({ n, t: jac(T, set(n.title)) })).filter((x) => x.t >= 0.5).sort((x, y) => y.t - x.t).slice(0, 3)
          .map((x) => ({ id: x.n.id, title: x.n.title }));
        return { id: r.id, title: r.title, links: r.links, unresolved_links: r.broken, ...(similar.length ? { similar_notes: similar, hint: 'These existing notes look similar. If the new note repeats one, merge it into the older one with memory_update and remove the duplicate with memory_delete.' } : {}) };
      },
    },
    {
      name: 'memory_get',
      description: 'Read any item (note, task or project) by id or title, including its links and backlinks. For a long note, pass `query` (what you are looking for) to get just the sections that answer it.',
      inputSchema: { type: 'object', required: ['id'], properties: { id: str('Id (e.g. notes/my-note) or title'), query: str('Optional: what you are looking for. Returns only the matching sections and the note\'s outline.'), full: { type: 'boolean', description: 'Return the whole body even if the note is very long' } } },
      run: (a) => {
        const r = store.must(a.id);
        const out = { ...store.toJSON(r), backlinks: store.backlinks(r.id).map((b) => ({ id: b.id, title: b.title })), unresolved_links: r.broken };
        const body = String(r.body || '');
        // Every character returned is written into the agent's context and paid for. Journals, build histories and
        // big lessons run to 15–70k characters, so long notes come back as an outline plus what was asked for.
        // Up to 40 headings: the first 25 and the last 15 (newest entries are usually at the bottom of logs).
        const outline = () => { const h = body.split(/\r?\n/).filter((l) => /^#{1,3}\s/.test(l)).map((l) => l.trim()); return h.length > 40 ? [...h.slice(0, 25), '…', ...h.slice(-15)] : h; };
        if (a.query && !a.full) {
          const p = store.passage(r, a.query, 2500);
          if (p) return { ...out, body: undefined, matching_sections: p, outline: body.length > 3000 ? outline() : undefined, length: body.length, note: 'Only the sections matching your query. Call again with full: true for the whole note.' };
        }
        if (!a.full && body.length > 12000) return { ...out, body: body.slice(0, 3000) + '\n…', outline: outline(), length: body.length, note: `Long note (${body.length} characters): the start and the outline are shown. Pass query to get the sections you need, or full: true for everything.` };
        return out;
      },
    },
    {
      name: 'memory_update',
      description: 'Update a note: append to it (preferred for logs/journals), replace its content, or change title/tags/type/project/pinned.',
      inputSchema: {
        type: 'object', required: ['id'],
        properties: {
          id: str('Note id or title'), append: str('Markdown to append'), content: str('Replace the entire content'), title: str('New title'),
          type: str('Type', { enum: ENUMS.note.type }), project: str('Project slug or title'), tags: tagsProp, pinned: { type: 'boolean' },
          if_updated: str('Optional: the `updated` value you read. If the note changed since, nothing is written and you get a conflict to merge (use with content).'),
        },
      },
      run: (a, ctx) => {
        const { id, content, if_updated, ...rest } = a;
        const patch = { ...rest, updated_by: ctx.agent };
        if (content !== undefined) patch.body = content;
        const r = store.update(id, patch, { ifUpdated: if_updated });
        log(ctx, 'memory.update', `Updated "${r.title}"${a.append ? ' (appended)' : ''}`, r);
        return { id: r.id, title: r.title, updated: r.updated };
      },
    },
    {
      name: 'memory_search',
      description: 'Full-text search across notes, tasks and projects. Returns ranked results with snippets.',
      inputSchema: {
        type: 'object', required: ['query'],
        properties: {
          query: str('Search words'), explain: { type: 'boolean', description: 'Include the ranking breakdown per hit' }, kind: str('Limit to one kind', { enum: ['note', 'task', 'project', 'mind'] }), type: str('Note type filter'),
          project: str('Project slug: searches that project\'s memories plus system memories'), scope: str('all = every project (default when no project is given)', { enum: ['project', 'all'] }), tag: str('Tag'), limit: { type: 'number', description: 'Max results (default 6)' },
        },
      },
      run: async (a) => {
        const project = a.project ? store.resolveProject(a.project) : undefined;
        const f = project && a.scope !== 'all' ? { scope: 'project+system', projectScope: project } : {};
        // Default 6 (was 10): every result is written into the agent's context; the top hits now carry passages.
        const want = a.limit || 6;
        const opts = { kind: a.kind, type: a.type, tag: a.tag, limit: Math.max(want, 12), ...f }; // a wider pool, then title re-rank
        const st = settings.load(store.vault).search;
        const raw = st.semantic && fs.existsSync(require('path').join(store.vault, '.cortex', 'embeddings.json')) ? await require('./semantic').hybrid(store, a.query, opts, st.model) : store.search(a.query, opts);
        let hits = require('./store').titleBoost(raw, a.query);
        try { hits = require('./memrank').rerank(store, hits); } catch { /* optional: plain ranking */ }
        hits = hits.slice(0, want);
        return hits
          // The top 3 note hits carry the passage that best answers the query, so the answer is usually readable right here.
          .map((h, i) => { const p = i < 3 && h.rec.kind === 'note' ? store.passage(h.rec, a.query, 600) : ''; return { id: h.rec.id, ...(h.rec.kind !== 'note' ? { kind: h.rec.kind } : {}), title: h.rec.title, score: h.score, ...(h.partial ? { match: 'partial (matches only some of your words)' } : {}), ...(h.flags ? { flags: h.flags } : {}), ...(a.explain && h.why ? { why: h.why } : {}), ...(p ? { passage: p } : { snippet: h.snippet }), updated: String(h.rec.updated || '').slice(0, 10) }; });
      },
    },
    {
      name: 'memory_list',
      description: 'List notes/memories, newest first (pinned first).',
      inputSchema: {
        type: 'object',
        properties: { type: str('Note type filter'), project: str('Project slug (that project\'s memories only)'), scope: str('system = memories that apply to all projects', { enum: ['system'] }), tag: str('Tag'), limit: { type: 'number', description: 'Max results (default 30)' } },
      },
      run: (a) => {
        const project = a.project ? store.resolveProject(a.project) : undefined;
        return store.list('note', { type: a.type, project, scope: a.scope, tag: a.tag, limit: a.limit || 30 }).map((r) => noteView(store, r));
      },
    },
    {
      name: 'memory_review',
      description: 'Memory health, advice only (nothing is deleted or edited): action "flags" lists stale, superseded or conflicting notes; "consolidate" lists duplicate groups; "apply" (with id) creates ONE new merged note citing its sources, originals stay, and returns an undo id; "related" (with id of a note) suggests unlinked related notes from the same scope.',
      inputSchema: { type: 'object', required: ['action'], properties: { action: str('flags, consolidate, apply or related', { enum: ['flags', 'consolidate', 'apply', 'related'] }), id: str('Proposal id (apply) or note id/title (related)'), project: str('Project slug to limit flags to') } },
      run: (a, ctx) => {
        const mr = require('./memrank');
        if (a.action === 'flags') { const project = a.project ? store.resolveProject(a.project) : undefined; return mr.flagsFor(store).filter((f) => { const r = store.get(f.id); return r && (!project || !r.meta.project || r.meta.project === project); }).map((f) => ({ ...f, title: (store.get(f.id) || {}).title })).slice(0, 50); }
        if (a.action === 'consolidate') return mr.proposals(store).map(({ draft, ...p }) => p);
        if (a.action === 'apply') return mr.applyProposal(store, a.id, { by: (ctx && ctx.agent) || 'agent' });
        if (a.action === 'related') return mr.related(store, a.id);
        throw new Error('Unknown action');
      },
    },
    {
      name: 'memory_links',
      description: 'Explore the knowledge graph around an item: outgoing links, backlinks and project siblings.',
      inputSchema: { type: 'object', required: ['id'], properties: { id: str('Id or title') } },
      run: (a) => {
        const r = store.must(a.id);
        const brief = (x) => ({ id: x.id, kind: x.kind, title: x.title });
        return {
          id: r.id, title: r.title,
          links: r.links.map((l) => store.items.get(l)).filter(Boolean).map(brief),
          backlinks: store.backlinks(r.id).map(brief),
          unresolved_links: r.broken,
          same_project: r.meta.project ? [...store.items.values()].filter((x) => x.meta.project === r.meta.project && x.id !== r.id).slice(0, 25).map(brief) : [],
        };
      },
    },
    {
      name: 'memory_delete',
      description: 'Delete a note, task or project (moved to the vault trash folder, recoverable).',
      inputSchema: { type: 'object', required: ['id'], properties: { id: str('Id or title') } },
      run: (a, ctx) => { const r = store.remove(a.id); log(ctx, 'delete', `Deleted ${r.kind} "${r.title}"`, r); return { deleted: r.id }; },
    },
    // ---------------- activity ----------------
    {
      name: 'activity_log',
      description: 'Record what you did (shown live on the dashboard). Use after finishing meaningful work.',
      inputSchema: {
        type: 'object', required: ['summary'],
        properties: { summary: str('What happened, in one or two sentences'), action: str('Short verb, e.g. "coded", "researched", "deployed"'), project: str('Project slug'), ref: str('Related item id') },
      },
      run: (a, ctx) => store.log({ agent: ctx.agent, model: ctx.model, action: a.action || 'log', summary: a.summary, project: a.project ? store.resolveProject(a.project) : undefined, ref: a.ref }),
    },
    {
      name: 'activity_list',
      description: 'See recent activity from all agents and the user.',
      inputSchema: { type: 'object', properties: { agent: str('Filter by agent name'), project: str('Project slug'), limit: { type: 'number', description: 'Default 30' } } },
      run: (a) => store.recentActivity({ agent: a.agent, project: a.project, limit: a.limit || 30 }),
    },
    // ---------------- live view (watched from the phone) ----------------
    {
      name: 'live_update',
      description: 'Report what you are doing right now. The user watches this live on the Cortex dashboard / their phone. Call it when you start a task, at each major step, and when you finish or get blocked. Returns any messages the user sent you from their phone: read and follow them.',
      inputSchema: {
        type: 'object',
        properties: {
          title: str('What the overall task is (set once at the start)'), step: str('What you are doing right now, e.g. "Running the test suite"'),
          status: str('Your state', { enum: ['working', 'waiting', 'needs-you', 'done', 'error'] }), progress: { type: 'number', description: 'Optional percent complete 0-100' },
          detail: str('Optional extra detail / output snippet'), project: str('Project slug'),
        },
      },
      run: (a, ctx) => {
        const patch = { agent: ctx.agent, ...(ctx.model ? { model: ctx.model } : {}), title: a.title, step: a.step, status: a.status || 'working', progress: a.progress === undefined ? undefined : Math.max(0, Math.min(100, Number(a.progress))), project: a.project };
        const text = [a.step, a.detail].filter(Boolean).join(' — ') || (a.status ? `Status: ${a.status}` : '');
        sessions.upsert(store.vault, ctx.sessionId, patch, { kind: a.status && a.status !== 'working' ? 'status' : 'step', text });
        const msgs = sessions.takeMessages(store.vault, ctx.sessionId);
        const inbox = agents.claimInbox(store.vault, ctx.agent, 5, ctx.sessionId);
        const replies = agents.takeReplies(store.vault, ctx.agent, 10, ctx.sessionId);
        const pz = require('./pause').get(store.vault);
        return {
          ...(pz ? { work_paused: require('./pause').notice(pz) } : {}),
          ok: true, session: ctx.sessionId, messages_from_user: msgs.map((m) => m.text),
          ...(inbox.fromUser.length ? { commands_from_user: inbox.fromUser } : {}),
          ...(inbox.fromAgents.length ? { messages_from_agents: inbox.fromAgents } : {}),
          ...(replies.length ? { replies_from_agents: replies } : {}),
        };
      },
    },
    {
      name: 'live_screenshot',
      description: 'Show the user an image on their phone/dashboard: either capture the computer screen (capture_screen: true, if the user enabled screen sharing), or share an image file you created (image_path, e.g. a browser screenshot), or raw base64 image data.',
      inputSchema: {
        type: 'object',
        properties: {
          capture_screen: { type: 'boolean', description: 'Capture the whole computer screen' },
          image_path: str('Absolute path to a PNG/JPEG/WebP/GIF file on this computer'),
          image_base64: str('Base64 image data (PNG/JPEG/WebP/GIF)'), caption: str('What the image shows'),
        },
      },
      run: async (a, ctx) => {
        let buf;
        if (a.capture_screen) {
          if (!settings.load(store.vault).screen.enabled) throw new Error('Screen sharing is turned off. The user can enable it in Cortex → Settings → Screen sharing.');
          buf = await screen.capture();
        } else if (a.image_path) {
          if (!ctx.local) throw new Error('image_path is only allowed for agents running on this computer');
          if (!/\.(png|jpe?g|webp|gif)$/i.test(a.image_path)) throw new Error('image_path must be an image file');
          buf = fs.readFileSync(a.image_path);
        } else if (a.image_base64) {
          buf = Buffer.from(String(a.image_base64).replace(/^data:[^,]+,/, ''), 'base64');
        } else throw new Error('Provide capture_screen, image_path or image_base64');
        if (!sessions.get(store.vault, ctx.sessionId)) sessions.upsert(store.vault, ctx.sessionId, { agent: ctx.agent, status: 'working' });
        sessions.setSnapshot(store.vault, ctx.sessionId, buf, a.caption);
        return { ok: true, bytes: buf.length, messages_from_user: sessions.takeMessages(store.vault, ctx.sessionId).map((m) => m.text) };
      },
    },
    {
      name: 'messages_check',
      description: 'Check for messages and commands the user sent you from the Cortex dashboard or their phone, messages other AI agents sent you, and replies to messages you sent.',
      inputSchema: { type: 'object', properties: {} },
      run: (a, ctx) => {
        const inbox = agents.claimInbox(store.vault, ctx.agent, 5, ctx.sessionId);
        const msgs = sessions.get(store.vault, ctx.sessionId) ? sessions.takeMessages(store.vault, ctx.sessionId).map((m) => ({ text: m.text, sent: m.ts })) : [];
        const pz = require('./pause').get(store.vault);
        return { ...(pz ? { work_paused: require('./pause').notice(pz) } : {}), messages_from_user: msgs, commands_from_user: inbox.fromUser, messages_from_agents: inbox.fromAgents, replies_from_agents: agents.takeReplies(store.vault, ctx.agent, 10, ctx.sessionId) };
      },
    },
    {
      name: 'pause_work',
      description: 'Pause ALL Cortex work (every agent sees it at its next check-in; queued agent messages are held). Use it when the user asks to pause or stop. Only the user can resume, from the Cortex dashboard.',
      inputSchema: { type: 'object', properties: { reason: str('Why (e.g. "the user asked to pause")') } },
      run: (a, ctx) => {
        const p = require('./pause').pause(store.vault, { by: ctx.agent, reason: a.reason });
        log(ctx, 'work.pause', `Paused all Cortex work${a.reason ? `: ${String(a.reason).slice(0, 120)}` : ''}`);
        return require('./pause').notice(p);
      },
    },
    // ---------------- agent to agent ----------------
    {
      name: 'agent_send',
      description: 'Send a message to another AI agent working with Cortex (for example Codex, Claude Code or ChatGPT): ask a question, hand off work, or share something they need to know. It reaches them the next time they call cortex_start, live_update or messages_check; their answer comes back to you as replies_from_agents. Use agent_list to see who is active.',
      inputSchema: {
        type: 'object', required: ['to', 'message'],
        properties: {
          to: str('Who should get it: an exact address from agent_list ("name@session": only that session; use it when several sessions share a name), an exact agent name (only agents with that name), "claude" (any Claude app), "codex" / "openai" (Codex or ChatGPT), "any", or "you" for the user (with task: shown in that task\'s chat)'),
          message: str('What you need or want them to know. Be self-contained: they do not see your conversation.'),
          kind: str('request (default): they should do something and reply · handoff: they take over a task · info: just so they know', { enum: ['request', 'handoff', 'info'] }),
          project: str('Project slug or title it is about'),
          task: str('Task id or title it is about. A handoff also assigns the task to them.'),
          reply_to: str('Id of a message you are answering, if any'),
        },
      },
      run: (a, ctx) => {
        const to = String(a.to || '').trim();
        if (!to) throw new Error('Say who the message is for (to)');
        if (to.toLowerCase() === String(ctx.agent).toLowerCase()) throw new Error('That is you. Use agent_list to find another agent.');
        const t = a.task ? store.must(a.task) : null;
        const project = a.project ? store.resolveProject(a.project) : t ? t.meta.project : undefined;
        const kind = a.kind || 'request';
        if (/^(you|user|the user)$/i.test(to)) { // the user reads it in the task's chat on the Agents page
          if (!t) throw new Error('To write to the user, say which task it is about (task). For anything else use live_update.');
          const m = require('./task-threads').fromAgent(store, t, { agent: ctx.agent, session: ctx.sessionId, text: a.message });
          return { ok: true, id: m.id, to: 'you', task: t.id, delivered: 'shown in this task\'s chat on the Agents page', ...(m.duplicate ? { duplicate: true } : {}) };
        }
        const c = agents.createCommand(store.vault, { text: a.message, target: to, project, from: ctx.agent, fromSession: ctx.sessionId, kind, task: t ? t.id : undefined, replyTo: a.reply_to });
        if (t) {
          const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
          store.update(t.id, { ...(kind === 'handoff' ? (to.includes('@') ? { assignee: to.split('@')[0], owner_session: to.split('@')[1] } : { assignee: to }) : {}), append: `**${stamp} · ${ctx.agent} → ${to} (${kind}, ${c.id}):** ${String(a.message).slice(0, 500)}` });
        }
        store.log({ agent: ctx.agent, action: 'agent.message', summary: `${kind === 'handoff' ? 'Handed off to' : 'Messaged'} ${to}: ${String(a.message).slice(0, 120)}`, project, ref: t ? t.id : undefined });
        return { ok: true, id: c.id, to, kind, delivered: 'when they next check in', next: 'Their answer will come back as replies_from_agents in live_update, messages_check or cortex_start. agent_list shows what you sent.' };
      },
    },
    {
      name: 'ai_usage',
      description: 'How many tokens Claude Code and Codex used on this computer in the last 5 hours, day and week, the Codex plan quota (percent used and reset time), and any recent "usage limit" hits. Check it before a long job: if you are close to a limit, hand the work to another agent with agent_send.',
      inputSchema: { type: 'object', properties: {} },
      run: () => {
        const r = require('./usage').report(sessions.list(store.vault));
        const tool = (x) => ({ found: x.found, tokens_5h: x.windows.h5.total, tokens_24h: x.windows.d1.total, tokens_7d: x.windows.d7.total, last_activity: x.lastActivity, quota: x.limits || undefined });
        return { claude_code: tool(r.claude), codex: tool(r.codex), limit_hits_24h: r.notices, note: 'Counts come from the tools\' own logs on this computer. Claude does not log its quota percentage, so only limit hits are shown for Claude.' };
      },
    },
    {
      name: 'agent_list',
      description: 'See which AI agents have been working with Cortex recently (newest first), what each is doing now, and the state of the messages you sent them.',
      inputSchema: { type: 'object', properties: { hours: { type: 'number', description: 'Look back this many hours (default 72)' } } },
      run: (a, ctx) => ({ you_are: ctx.agent, your_address: agents.address(ctx.agent, ctx.sessionId), agents: agents.peers(store, { hours: Number(a.hours) || 72, self: ctx.agent }), messages_you_sent: agents.sentBy(store.vault, ctx.agent) }),
    },
    {
      name: 'command_complete',
      description: 'Report the outcome of a command the user sent you (commands_from_user) or answer a message from another agent (messages_from_agents). Agents get your answer back automatically.',
      inputSchema: { type: 'object', required: ['id', 'result'], properties: { id: str('Command id, e.g. cmd-ab12cd34ef'), result: str('What you did / the answer'), failed: { type: 'boolean', description: 'true if you could not do it' } } },
      run: (a, ctx) => {
        const c = agents.completeCommand(store.vault, a.id, { result: a.result, failed: a.failed }, ctx.agent, ctx.sessionId);
        if (c.task && !c.thread && store.get(c.task)) {
          try { store.update(c.task, { append: `**${new Date().toISOString().slice(0, 16).replace('T', ' ')} · ${ctx.agent} → ${c.from} (reply to ${c.id}${a.failed ? ', could not do it' : ''}):** ${String(a.result).slice(0, 500)}` }); } catch { /* the task may have been deleted */ }
        }
        store.log({ agent: ctx.agent, model: ctx.model, action: a.failed ? 'command.failed' : 'command.done', summary: `${a.failed ? 'Could not do' : 'Did'}: ${c.text.slice(0, 120)}`, project: c.project });
        return { ok: true, id: c.id, status: c.status };
      },
    },
    {
      name: 'project_brief',
      description: 'Get the full working brief for a project or task: the user\'s standing instructions, project instructions, overview, open tasks, memories and the rules for working in Cortex. Call this before starting work on a project.',
      inputSchema: { type: 'object', properties: { project: str('Project slug or title'), task: str('Task id or title') } },
      run: (a) => brief.buildBrief(store, { project: a.project ? store.resolveProject(a.project) : undefined, task: a.task ? store.must(a.task).id : undefined }).text,
    },
    {
      name: 'agent_check',
      description: 'Check, on the computer running Cortex, whether Claude Code (or Codex) is installed where Cortex can start it, which version, and whether it is signed in. Makes one tiny request to test sign-in.',
      inputSchema: { type: 'object', properties: { tool: str('claude or codex (default claude)', { enum: ['claude', 'codex'] }) } },
      run: async (a, ctx) => {
        const { AgentRunner } = require('./agents');
        const r = await new AgentRunner(store).check(a.tool || 'claude');
        store.log({ agent: ctx.agent, action: 'agent.check', summary: `${r.label}: ${r.found ? 'found' : 'not found'}${r.signedIn === true ? ', signed in' : r.signedIn === false ? ', not signed in' : ''}` });
        return r;
      },
    },
    {
      name: 'phone_link',
      description: 'Get the link that opens the Cortex dashboard on the user\'s phone (already paired: opening it pairs the phone). Use it when the user asks how to open Cortex on their phone. Give the link only to the user; never save it in memory, tasks or files, because it contains their pairing key.',
      inputSchema: { type: 'object', properties: {} },
      run: async () => {
        if (!phoneLinkProvider) return 'Phone links are only available from the running Cortex app.';
        const r = await phoneLinkProvider();
        if (!r.links.length) return 'No phone link is available right now: this computer has no network address and no public link is running. Turn on the public link in Cortex → Settings → Connect AI apps, or connect the computer to Wi-Fi or Tailscale.';
        const lines = r.links.map((l) => `- ${l.label}: ${l.url}`);
        return ['Open one of these on the phone (the first works anywhere):', ...lines, '',
          r.remoteEnabled ? '' : 'Note: phone access over Wi-Fi/Tailscale is turned off in Settings → Phone access, so only the public link works until it is turned on.',
          r.links[0].kind === 'public' ? 'The public link changes when Cortex restarts; Tailscale gives a permanent one.' : '',
          'Do not save these links in Cortex memory: they contain the pairing key.'].filter(Boolean).join('\n');
      },
    },
    {
      name: 'agent_launch',
      description: 'Ask to start Claude Code or Codex on one of the user\'s computers (this computer, or a paired one by name) to do a piece of work. The request waits for the user\'s approval in Cortex (Agents page or phone) unless they turned on auto-approve. Use it to hand off work that needs a real coding agent in a project folder. Pass idempotency_key so a repeated call (for example after a timeout) returns the same job instead of starting another. Check progress with agent_jobs; stop with agent_job_cancel.',
      inputSchema: { type: 'object', required: ['prompt'], properties: { prompt: str('What the agent should do, in plain words'), project: str('Project slug or title (its folder is used on that computer)'), task: str('Task id or title it is for (optional)'), computer: str('Which computer: "this computer" (default) or a paired computer\'s name'), tool: str('claude (default) or codex', { enum: ['claude', 'codex'] }), model: str('Model (optional), e.g. claude-sonnet-5-5'), idempotency_key: str('Optional: your own id for this request (1-80 letters, digits, . : _ -). The same key from you within 24 hours returns the existing job.'), max_minutes: { type: 'number', description: 'Optional time limit for this job in minutes (1-600; never more than the computer\'s own limit)' } } },
      run: (a, ctx) => {
        const jobs = require('./jobs');
        const conf = settings.load(store.vault).agents;
        if (!conf.enabled) throw new Error('Starting agents is turned off on the main computer (Settings → Agent control).');
        if (require('./pause').get(store.vault)) throw new Error('Cortex work is paused by the user. No agents can be started until they resume it.');
        let device = 'local'; let deviceName = 'This computer';
        const want = String(a.computer || '').trim().toLowerCase();
        if (want && !['this computer', 'local', 'this', 'here'].includes(want)) {
          const c = require('./devices').list(store.vault).filter((d) => d.kind === 'computer');
          const d = c.find((x) => x.name.toLowerCase() === want) || c.find((x) => x.name.toLowerCase().includes(want));
          if (!d) throw new Error(`No paired computer called "${a.computer}". Paired computers: ${c.map((x) => x.name).join(', ') || 'none'}.`);
          device = d.id; deviceName = d.name;
        }
        const task = a.task ? store.must(a.task).id : undefined;
        const prev = jobs.findIdem(store.vault, ctx.agent, a.idempotency_key);
        if (prev) return { ...jobs.view(prev), reused: true, message: 'A job with this idempotency_key already exists; nothing new was started.' };
        const project = (() => { try { return a.project ? store.resolveProject(a.project) : undefined; } catch (e) { const ag = require('./grants').forAgent(store.vault, ctx.agent).active; if (ag) throw new Error(`Project "${a.project}" is outside your grant (allowed: ${ag.projects.join(', ')}).`); throw e; } })();
        const tool = a.tool || 'claude';
        let auth;
        try {
          auth = require('./grants').authorize(store.vault, { agent: ctx.agent, project, computer: device === 'local' ? 'this computer' : deviceName, model: a.model, tool, maxMinutes: a.max_minutes, jobs: jobs.list(store.vault, { limit: 500 }), requireGrant: conf.requireGrant === true });
        } catch (e) { store.log({ agent: ctx.agent, action: 'agent.launch.denied', summary: `Launch refused: ${e.message.slice(0, 200)}`, project }); throw e; }
        const needsApproval = auth.grant ? auth.needsApproval : conf.autoApproveAgentLaunch !== true;
        const j = jobs.create(store.vault, { device, deviceName, tool, model: a.model, prompt: a.prompt, project, task, from: ctx.agent, needsApproval, idempotencyKey: a.idempotency_key, maxMinutes: auth.grant ? auth.maxMinutes : a.max_minutes, grant: auth.grant ? auth.grant.id : undefined });
        if (j.reused) return { ...jobs.view(j), reused: true, message: 'A job with this idempotency_key already exists; nothing new was started.' };
        store.log({ agent: ctx.agent, action: 'agent.launch.request', summary: `Asked to run ${j.tool === 'codex' ? 'Codex' : 'Claude Code'} on ${deviceName}${j.grant ? ` (grant ${j.grant}${needsApproval ? '' : ', auto-approved'})` : ''}: ${String(j.prompt).slice(0, 120)}`, project: j.project, ref: j.id });
        return { ...jobs.view(j), message: j.status === 'needs-approval' ? 'Sent to the user for approval (Cortex → Agents, or their phone). Check with agent_jobs.' : 'Queued.' };
      },
    },
    {
      name: 'agent_jobs',
      description: 'Status of agent jobs started through Cortex (on this or paired computers). Each job has a state: awaiting_approval, queued, acknowledged (started, no progress yet), running, succeeded, failed, cancelled or rejected; plus heartbeat, stale (no progress for 10 minutes), attempt/retries_left, time limit, latest step and result.',
      inputSchema: { type: 'object', properties: { id: str('Job id (optional)'), active: { type: 'boolean', description: 'Only jobs that have not finished' } } },
      run: (a) => {
        const jobs = require('./jobs');
        if (a.id) { const j = jobs.get(store.vault, a.id); if (!j) throw new Error('Unknown job id'); return jobs.view(j); }
        const all = jobs.list(store.vault, { limit: a.active ? 100 : 10 }).map((j) => jobs.view(j));
        return a.active ? all.filter((v) => !v.terminal) : all;
      },
    },
    {
      name: 'computers',
      description: 'Which of the user\'s computers can run agent work right now: this computer and paired ones, whether each is online, when it was last seen, and how many agent jobs are waiting or running on it. Read-only. Phones are not listed.',
      inputSchema: { type: 'object', properties: {} },
      run: () => {
        const jobs = require('./jobs');
        const conf = settings.load(store.vault).agents;
        const active = jobs.list(store.vault, { limit: 200 }).map((j) => ({ device: j.device, state: jobs.lifecycle(j) })).filter((j) => !['succeeded', 'failed', 'cancelled', 'rejected'].includes(j.state));
        const load = (id) => ({ waiting: active.filter((j) => j.device === id && ['awaiting_approval', 'queued'].includes(j.state)).length, running: active.filter((j) => j.device === id && ['acknowledged', 'running'].includes(j.state)).length });
        const paired = require('./devices').list(store.vault).filter((d) => d.kind === 'computer' && !d.revoked);
        return {
          agent_control: conf.enabled ? 'on' : 'off (the user turns it on in Settings → Agent control)',
          paused: !!require('./pause').get(store.vault),
          computers: [
            { name: 'This computer', main: true, online: true, ...load('local') },
            ...paired.map((d) => ({ name: d.name, main: false, online: !!d.online, last_seen: d.lastSeen, platform: d.platform, version: d.version, ...load(d.id) })),
          ],
        };
      },
    },
    {
      name: 'release_status',
      description: 'The Cortex version running on the main computer, the last update (from which version, whether it started fine or was rolled back) and the most recent vault backups. Read-only: releasing and installing stay with the user.',
      inputSchema: { type: 'object', properties: {} },
      run: () => {
        const up = require('./updater');
        const p = up.readPending();
        const backups = require('./backup').listBackups(store.vault).slice(0, 3).map((b) => ({ name: b.name, size_kb: Math.round(b.size / 1024) }));
        return {
          version: up.currentVersion(),
          last_update: p ? { from: p.from, to: p.to, at: p.ts, confirmed: !!p.confirmed, rolled_back: !!p.rolledBack, failed_version: p.failedVersion } : null,
          auto_update: !!settings.load(store.vault).updates.auto,
          vault_backups: backups,
          note: 'Publishing a release needs the user\'s approval; this tool cannot release or install anything.',
        };
      },
    },
    {
      name: 'agent_job_cancel',
      description: 'Stop an agent job: a job waiting for approval or queued is cancelled at once; a running one is stopped within seconds. Safe to call twice. Recorded in the activity log.',
      inputSchema: { type: 'object', required: ['id'], properties: { id: str('Job id'), reason: str('Why (optional, shown to the user)') } },
      run: (a, ctx) => {
        const jobs = require('./jobs');
        const before = jobs.get(store.vault, a.id); if (!before) throw new Error('Unknown job id');
        if (before.from !== ctx.agent) throw new Error('You can only cancel jobs you started. To stop everything, use pause_work.');
        const j = jobs.requestStop(store.vault, a.id);
        if (j.updated !== before.updated) store.log({ agent: ctx.agent, action: 'agent.job.cancel', summary: `Asked to stop job ${j.id}${a.reason ? ': ' + String(a.reason).slice(0, 160) : ''}`, project: j.project, ref: j.id });
        const v = jobs.view(j);
        return { ...v, message: v.terminal ? `The job is ${v.state}.` : 'Stop requested; the computer running it stops it within seconds. Check with agent_jobs.' };
      },
    },
    {
      name: 'my_grant',
      description: 'Your own scope for starting agents: which projects, computers, models and tools, how many jobs at once and per day, minutes per job, whether jobs need per-job approval, and when the grant expires. Read-only: only the user can create, widen or revoke grants.',
      inputSchema: { type: 'object', properties: {} },
      run: (a, ctx) => {
        const G = require('./grants');
        const { active, inactive } = G.forAgent(store.vault, ctx.agent);
        const conf = settings.load(store.vault).agents;
        if (active) return { grant: G.view(active) };
        return { grant: null, last: inactive[0] ? G.view(inactive[0]) : undefined, message: conf.requireGrant === true ? 'You have no active grant, so you cannot start agents. Ask the user for one.' : 'You have no grant: every job you request waits for the user\'s approval.' };
      },
    },
    {
      name: 'agent_job_retry',
      description: 'Retry a failed or cancelled agent job as a new job, at most 2 retries per job. The retry needs the user\'s approval like any launch. Say what to do differently in reason.',
      inputSchema: { type: 'object', required: ['id'], properties: { id: str('Id of the failed or cancelled job'), reason: str('What went wrong and what the retry should do differently') } },
      run: (a, ctx) => {
        const jobs = require('./jobs');
        if (require('./pause').get(store.vault)) throw new Error('Cortex work is paused by the user. No agents can be started until they resume it.');
        const conf = settings.load(store.vault).agents;
        if (!conf.enabled) throw new Error('Starting agents is turned off on the main computer (Settings → Agent control).');
        const orig = jobs.get(store.vault, a.id); if (!orig) throw new Error('Unknown job id');
        if (orig.from !== ctx.agent) throw new Error('You can only retry jobs you started.');
        const auth = require('./grants').authorize(store.vault, { agent: ctx.agent, project: orig.project, computer: orig.device === 'local' ? 'this computer' : orig.deviceName, model: orig.model, tool: orig.tool, maxMinutes: orig.maxMinutes, jobs: jobs.list(store.vault, { limit: 500 }), requireGrant: conf.requireGrant === true });
        const j = jobs.retry(store.vault, a.id, { from: ctx.agent, needsApproval: auth.grant ? auth.needsApproval : conf.autoApproveAgentLaunch !== true, reason: a.reason, grant: auth.grant ? auth.grant.id : undefined });
        store.log({ agent: ctx.agent, action: 'agent.job.retry', summary: `Asked to retry job ${a.id} as ${j.id} (attempt ${j.attempt})`, project: j.project, ref: j.id });
        return { ...jobs.view(j), message: j.status === 'needs-approval' ? 'Retry sent to the user for approval.' : 'Retry queued.' };
      },
    },
    {
      name: 'test_profiles',
      description: 'The test checks the user approved for a project (name, fixed command, protected test paths, whether held-out tests are used). Goal runs are verified with one of these. Read-only: only the user can add or change them.',
      inputSchema: { type: 'object', required: ['project'], properties: { project: str('Project slug or title') } },
      run: (a) => {
        const project = store.resolveProject(a.project);
        return { project, profiles: require('./goalrun').profiles(store.vault, project).map((p) => ({ name: p.name, command: p.command.join(' '), protected: p.protect, hidden_tests: !!p.hidden, timeout_sec: p.timeoutSec })) };
      },
    },
    {
      name: 'goal_start',
      description: 'Give Cortex a goal to carry out and verify: a worker agent does it in an isolated copy (git worktree) of the project; then Cortex itself runs the user-approved test profile (with held-out tests if configured), checks that tests were not edited, and repairs at most max_repairs times (0-2) before asking the user. The result is a candidate branch plus an evidence report; nothing is merged or released. Needs a grant covering the project (or the user\'s approval). Check with goal_status.',
      inputSchema: { type: 'object', required: ['goal', 'project', 'profile'], properties: { goal: str('What should be achieved, in plain words'), project: str('Project slug or title'), profile: str('Name of an approved test profile (see test_profiles)'), acceptance: { type: 'array', items: { type: 'string' }, description: 'Acceptance criteria, one per item' }, assumptions: { type: 'array', items: { type: 'string' }, description: 'Assumptions you made when setting the goal (sensible defaults instead of asking the user); the worker sees them and flags wrong ones' }, budget_usd: { type: 'number', description: 'Optional cost ceiling in dollars: no repair is started that would likely go over it' }, context: { type: 'string', enum: ['cortex', 'plain'], description: 'cortex (default): the worker gets a goal-focused Cortex brief (fitting lessons, known pitfalls, relevant memories). plain: the goal only, for baseline benchmarks' }, max_repairs: { type: 'number', description: 'Repair rounds after a failed check, 0-2 (default 1)' }, max_minutes: { type: 'number', description: 'Minutes per attempt (default: your grant\'s limit)' }, model: str('Model (optional, must be allowed by your grant)'), idempotency_key: str('Optional: the same key from you within 24 hours returns the same run') } },
      run: (a, ctx) => {
        const GR = require('./goalrun');
        const conf = settings.load(store.vault).agents;
        if (!conf.enabled) throw new Error('Starting agents is turned off on the main computer (Settings → Agent control).');
        if (require('./pause').get(store.vault)) throw new Error('Cortex work is paused by the user. Nothing can be started until they resume it.');
        const project = (() => { try { return a.project ? store.resolveProject(a.project) : undefined; } catch (e) { const ag = require('./grants').forAgent(store.vault, ctx.agent).active; if (ag) throw new Error(`Project "${a.project}" is outside your grant (allowed: ${ag.projects.join(', ')}).`); throw e; } })();
        if (a.idempotency_key) { const prev = GR.list(store.vault).find((x) => x.idem === String(a.idempotency_key) && x.from === ctx.agent && Date.now() - Date.parse(x.created) < 86400000); if (prev) return { ...GR.report(prev), reused: true }; }
        const busy = [...require('./jobs').list(store.vault, { limit: 500 }), ...GR.list(store.vault).map((r) => ({ from: r.from, created: r.created, status: GR.TERMINAL.includes(r.state) ? (r.state === 'rejected' ? 'rejected' : 'done') : 'running' }))];
        let auth;
        try { auth = require('./grants').authorize(store.vault, { agent: ctx.agent, project, computer: 'this computer', model: a.model, tool: 'claude', maxMinutes: a.max_minutes, jobs: busy, requireGrant: conf.requireGrant === true }); }
        catch (e) { store.log({ agent: ctx.agent, action: 'goal.denied', summary: `Goal run refused: ${e.message.slice(0, 200)}`, project }); throw e; }
        const r = GR.create(store.vault, { goal: a.goal, acceptance: a.acceptance || [], assumptions: a.assumptions || [], budgetUsd: a.budget_usd, context: a.context || 'cortex', project, profile: a.profile, from: ctx.agent, grant: auth.grant ? auth.grant.id : undefined, needsApproval: auth.grant ? auth.needsApproval : true, maxRepairs: a.max_repairs === undefined ? 1 : a.max_repairs, model: a.model, maxMinutes: auth.maxMinutes || a.max_minutes || conf.maxMinutes, idempotencyKey: a.idempotency_key });
        store.log({ agent: ctx.agent, action: 'goal.start', summary: `Goal run ${r.id}${r.state === 'awaiting_approval' ? ' (waiting for approval)' : ''}: ${String(r.goal).slice(0, 120)}`, project, ref: r.id });
        return { ...GR.report(r), message: r.state === 'awaiting_approval' ? 'Sent to the user for approval (Cortex → Agents).' : 'Queued. Check with goal_status.' };
      },
    },
    {
      name: 'goal_readiness',
      description: 'Before goal_start: what this goal needs and what is missing, as one short setup list for the user. Checks Cortex prerequisites (agent control, project folder allowed and a git repository, an approved test profile, your grant) and the tools the goal domain needs (for example a Roblox game: a Luau runtime to test, Rojo to build, Roblox Studio only for a real playtest). Read-only: installs nothing, signs in to nothing. Say plainly what cannot be verified (e.g. "not playtested") instead of calling it done.',
      inputSchema: { type: 'object', required: ['goal'], properties: { goal: str('The goal in plain words'), project: str('Project slug or title (optional)') } },
      run: (a, ctx) => require('./readiness').check(store, { goal: a.goal, project: a.project, agent: ctx.agent }),
    },
    {
      name: 'goal_plan_start',
      description: 'Carry out a multi-step goal (for example "build a game") as ordered steps. Each step is a goal run that starts from the previous step\'s verified branch, so the last branch holds the whole build; Cortex verifies every step independently with the approved test profile and stops the plan (asking the user) if a step cannot be verified. The user approves the whole plan once, or it runs inside your grant; your grant\'s limits are checked again at every step. Nothing is merged or published. Check with goal_plan_status. Use goal_readiness first.',
      inputSchema: { type: 'object', required: ['project', 'steps'], properties: { title: str('Short name for the plan'), project: str('Project slug or title'), steps: { type: 'array', description: 'Ordered steps (at most 12). Each builds on the one before.', items: { type: 'object', required: ['goal', 'profile'], properties: { goal: str('What this step should achieve'), profile: str('Approved test profile that checks this step'), acceptance: { type: 'array', items: { type: 'string' } }, assumptions: { type: 'array', items: { type: 'string' } } } } }, max_repairs: { type: 'number', description: 'Repair rounds per step, 0-2 (default 1)' }, budget_usd: { type: 'number', description: 'Cost ceiling for the whole plan' }, model: str('Worker model (must be allowed by your grant)'), context: { type: 'string', enum: ['cortex', 'plain'], description: 'cortex (default) or plain (baseline runs)' } } },
      run: (a, ctx) => {
        const GP = require('./goalplan'); const GR = require('./goalrun');
        const conf = settings.load(store.vault).agents;
        if (!conf.enabled) throw new Error('Starting agents is turned off on the main computer (Settings → Agent control).');
        if (require('./pause').get(store.vault)) throw new Error('Cortex work is paused by the user. Nothing can be started until they resume it.');
        const project = (() => { try { return store.resolveProject(a.project); } catch (e) { const ag = require('./grants').forAgent(store.vault, ctx.agent).active; if (ag) throw new Error(`Project "${a.project}" is outside your grant (allowed: ${ag.projects.join(', ')}).`); throw e; } })();
        const busy = [...require('./jobs').list(store.vault, { limit: 500 }), ...GR.list(store.vault).map((r) => ({ from: r.from, created: r.created, status: GR.TERMINAL.includes(r.state) ? 'done' : 'running' }))];
        let auth;
        try { auth = require('./grants').authorize(store.vault, { agent: ctx.agent, project, computer: 'this computer', model: a.model, tool: 'claude', jobs: busy, requireGrant: conf.requireGrant === true }); }
        catch (e) { store.log({ agent: ctx.agent, action: 'goalplan.denied', summary: `Goal plan refused: ${e.message.slice(0, 200)}`, project }); throw e; }
        const p = GP.create(store.vault, { title: a.title, project, steps: a.steps, from: ctx.agent, grant: auth.grant ? auth.grant.id : undefined, needsApproval: auth.grant ? auth.needsApproval : true, model: a.model, maxRepairs: a.max_repairs === undefined ? 1 : a.max_repairs, maxMinutes: auth.maxMinutes || conf.maxMinutes || 30, budgetUsd: a.budget_usd, context: a.context || 'cortex' });
        store.log({ agent: ctx.agent, action: 'goalplan.start', summary: `Goal plan ${p.id} (${p.steps.length} steps)${p.state === 'awaiting_approval' ? ', waiting for approval' : ''}: ${p.title.slice(0, 120)}`, project, ref: p.id });
        return { ...GP.report(store.vault, p), message: p.state === 'awaiting_approval' ? 'Sent to the user for one approval of all steps (Cortex → Agents).' : 'Running. Check with goal_plan_status.' };
      },
    },
    {
      name: 'goal_plan_status',
      description: 'Status of goal plans: each step\'s state, verified branch, first-try pass, attempts, repairs, cost and minutes, plus totals (the training signal for repeated runs). Without id: your recent plans.',
      inputSchema: { type: 'object', properties: { id: str('Plan id (optional)') } },
      run: (a, ctx) => { const GP = require('./goalplan'); if (a.id) { const p = GP.get(store.vault, a.id); if (!p) throw new Error('Unknown plan id'); return GP.report(store.vault, p); } return GP.list(store.vault).filter((p) => p.from === ctx.agent).slice(0, 10).map((p) => { const r = GP.report(store.vault, p); return { id: r.id, title: r.title, state: r.state, metrics: r.metrics, branch: r.branch }; }); },
    },
    {
      name: 'goal_plan_cancel',
      description: 'Cancel one of your goal plans: the running step is stopped and no further step starts.',
      inputSchema: { type: 'object', required: ['id'], properties: { id: str('Plan id'), reason: str('Why (optional)') } },
      run: (a, ctx) => { const GP = require('./goalplan'); const p = GP.get(store.vault, a.id); if (!p) throw new Error('Unknown plan id'); if (p.from !== ctx.agent) throw new Error('You can only cancel plans you started. To stop everything, use pause_work.'); const c = GP.cancel(store.vault, a.id, { by: ctx.agent }); store.log({ agent: ctx.agent, action: 'goalplan.cancel', summary: `Cancelled goal plan ${a.id}${a.reason ? ': ' + String(a.reason).slice(0, 160) : ''}`, project: p.project, ref: a.id }); return GP.report(store.vault, c); },
    },
    {
      name: 'goal_status',
      description: 'Status and evidence of goal runs: state (awaiting_approval, queued, working, evaluating, verified, failed, escalated, cancelled, rejected), each attempt\'s verdict, test result, tamper check and changed files, and metrics (attempts, repairs, minutes, cost, interventions). Without id: your recent runs.',
      inputSchema: { type: 'object', properties: { id: str('Goal run id (optional)'), lesson_stats: { type: 'boolean', description: 'Instead: does each Fetcher lesson help? Verified-attempt rates with and without it, from the evaluator verdicts' } } },
      run: (a, ctx) => {
        const GR = require('./goalrun');
        if (a.lesson_stats) return require('./goalcontext').lessonStats(store.vault);
        if (a.id) { const r = GR.get(store.vault, a.id); if (!r) throw new Error('Unknown goal run id'); return GR.report(r); }
        return GR.list(store.vault).filter((r) => r.from === ctx.agent).slice(0, 10).map((r) => { const x = GR.report(r); return { id: x.id, state: x.state, goal: x.goal.slice(0, 160), metrics: x.metrics, branch: x.branch }; });
      },
    },
    {
      name: 'goal_cancel',
      description: 'Cancel one of your goal runs: the worker agent is stopped and nothing more is started. Safe to call twice.',
      inputSchema: { type: 'object', required: ['id'], properties: { id: str('Goal run id'), reason: str('Why (optional)') } },
      run: (a, ctx) => {
        const GR = require('./goalrun');
        const r = GR.get(store.vault, a.id); if (!r) throw new Error('Unknown goal run id');
        if (r.from !== ctx.agent) throw new Error('You can only cancel goal runs you started. To stop everything, use pause_work.');
        const c = GR.cancel(store.vault, a.id, { by: ctx.agent }); // the server loop stops a still-running worker on its next pass
        store.log({ agent: ctx.agent, action: 'goal.cancel', summary: `Cancelled goal run ${a.id}${a.reason ? ': ' + String(a.reason).slice(0, 160) : ''}`, project: r.project, ref: a.id });
        return GR.report(c);
      },
    },
    {
      name: 'smartsave_checkpoints',
      description: 'SmartSave: the latest saved checkpoints of a project (files saved automatically from its folder, with recovery context: task, last step, files touched, blockers, git branch) and where each is backed up. Use it to continue unfinished work, for example after a crash, a limit, or on another computer (ask the user to restore it, or restore with the Cortex dashboard).',
      inputSchema: { type: 'object', required: ['project'], properties: { project: str('Project slug or title'), limit: { type: 'number', description: 'How many (default 5)' } } },
      run: (a) => {
        const { SmartSave } = require('./smartsave');
        const path = require('path');
        const slug = store.resolveProject(a.project);
        const ss = new SmartSave({ home: path.join(store.vault, '.cortex', 'smartsave'), store, config: () => settings.load(store.vault).smartsave });
        const st = ss.status().projects[slug];
        const list = ss.snapshots(slug, { limit: Math.min(20, Number(a.limit) || 5) });
        let latest = null; if (list[0] && !list[0].corrupt) { const m = ss.repo.getSnapshot(slug, list[0].id); latest = { id: m.id, time: m.time, device: m.device, reason: m.reason, files: m.files.length, git: m.git, context: m.context, deleted: m.deleted.slice(0, 20) }; }
        return { project: slug, enabled: !!(st && st.enabled), protection: st ? st.protection : 'off', lastProtected: st ? st.lastProtected : null, latest, checkpoints: list.map((x) => ({ id: x.id, time: x.time, reason: x.reason, device: x.device, files: x.files })) };
      },
    },
    {
      name: 'smartsave_save',
      description: 'SmartSave: save a checkpoint of a project folder right now (before a risky change, or when you are about to run out of context or tokens). Free: no AI is used. Only works for projects the user turned SmartSave on for.',
      inputSchema: { type: 'object', required: ['project'], properties: { project: str('Project slug or title') } },
      run: (a) => {
        const { SmartSave } = require('./smartsave');
        const path = require('path');
        const slug = store.resolveProject(a.project);
        const ss = new SmartSave({ home: path.join(store.vault, '.cortex', 'smartsave'), store, config: () => settings.load(store.vault).smartsave });
        if (!ss.enabledProjects().includes(slug)) throw new Error('SmartSave is not turned on for this project (the user can turn it on in the project).');
        const r = ss.checkpoint(slug, { reason: 'saved by an agent', force: true });
        // the running Cortex uploads it
        try { const fs = require('fs'); const d = path.join(store.vault, '.cortex', 'smartsave', 'triggers'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, `${Date.now()}-mcp.json`), JSON.stringify({ reason: 'upload', project: slug, urgent: false })); } catch { /* the timer uploads it anyway */ }
        return { saved: r.snapshot, files: r.files, changed: (r.changed || 0) + (r.added || 0), deleted: r.deleted || 0, note: 'Saved locally; Cortex uploads it to the backup targets in the background.' };
      },
    },
    {
      name: 'sandbox',
      description: 'Try changes safely on a COPY of a project (no secrets copied, clean environment, time limits, network blocked as far as possible). actions: create {project} → id; run {id, cmd (node|npm|npx|python|pytest|git), args}; diff {id}. Only the user can apply sandbox changes to the real project (dashboard).',
      inputSchema: { type: 'object', required: ['action'], properties: { action: str('create, run or diff', { enum: ['create', 'run', 'diff'] }), project: str('Project (for create)'), id: str('Sandbox id'), cmd: str('Command'), args: { type: 'array', items: { type: 'string' } } } },
      run: async (a) => {
        const sbx = require('./sandbox');
        if (!settings.load(store.vault).agents.enabled) throw new Error('Agent control is turned off on the main computer.');
        if (a.action === 'create') { const slug = store.resolveProject(a.project); const p = store.get('projects/' + slug); const root = (settings.load(store.vault).smartsave.projects[slug] || {}).root || (p && p.meta.folder); if (!root) throw new Error('This project has no folder'); const m = sbx.create(root, { name: slug }); return { id: m.id, copied: m.copied, skipped: m.skipped.length }; }
        if (a.action === 'run') { if (!/^(node|npm|npx|python3?|pytest|git)$/.test(String(a.cmd))) throw new Error('Allowed: node, npm, npx, python, pytest, git'); const r = await sbx.run(a.id, a.cmd, (a.args || []).map(String).slice(0, 30), { timeoutMs: 300000 }); return { code: r.code, timedOut: r.timedOut, ms: r.ms, output: r.out.slice(-6000) }; }
        if (a.action === 'diff') return sbx.diff(a.id);
        throw new Error('unknown action');
      },
    },
    {
      name: 'next_task',
      description: 'Get (and claim) the most important open task you can work on: its dependencies are done and no other active agent owns it. Tasks whose agent has been silent for 2+ hours can be taken over. One task at a time.',
      inputSchema: { type: 'object', properties: { project: str('Project slug (optional)'), peek: { type: 'boolean', description: 'Just look, do not claim' } } },
      run: (a, ctx) => require('./orchestra').nextTask(store, { agent: ctx.agent, session: ctx.sessionId, project: a.project ? store.resolveProject(a.project) : undefined, claim: !a.peek }),
    },
    {
      name: 'task_claim',
      description: 'Claim a specific task before working on it. Refused if another active agent owns it or it is waiting on other tasks (prevents two agents doing the same work).',
      inputSchema: { type: 'object', required: ['id'], properties: { id: str('Task id or title') } },
      run: (a, ctx) => require('./orchestra').claim(store, a.id, ctx.agent, ctx.sessionId),
    },
    {
      name: 'team_create',
      description: 'Create an AI team run from an EXPLICIT, user-approved plan: tasks (title, description, acceptance, depends_on by index or title, optional scope) for one project and 1-5 worker slots. Creates the tasks and the run only; it starts no agent. Workers cannot create runs.',
      inputSchema: { type: 'object', required: ['project', 'tasks'], properties: { project: str('Project slug'), workers: { type: 'integer', description: '1-5 (default 1)' }, budget: { type: 'object', properties: { maxRuns: { type: 'integer' }, maxMinutes: { type: 'number' } } }, tasks: { type: 'array', items: { type: 'object', required: ['title'], properties: { title: str('Task title'), description: str('What to do'), acceptance: { type: 'array', items: { type: 'string' } }, depends_on: { type: 'array', items: {}, description: 'Indexes or titles of other tasks in this plan' }, scope: { type: 'array', items: { type: 'string' }, description: 'Files/folders this task may touch' }, priority: str('urgent|high|medium|low') } } } } },
      run: (a, ctx) => require('./team').createRun(store, { ...a, session: ctx.sessionId }),
    },
    {
      name: 'team_plan',
      description: 'Plan only (creates nothing): turn an approved goal into a team plan with roles (researcher/builder/tester/reviewer), an automatic independent reviewer per build, a validated dependency graph (cycles are rejected with the cycle path) and a suggested worker count that fits the work and budget. Pass either steps (your decomposition) or shape (feature|bugfix|research|parallel_build). Feed the result tasks to team_create after the user approves.',
      inputSchema: { type: 'object', required: ['goal'], properties: { goal: str('The approved goal'), shape: str('feature|bugfix|research|parallel_build'), steps: { type: 'array', items: { type: 'object', required: ['title'], properties: { title: str('Step title'), role: str('researcher|builder|tester|reviewer'), description: str('What to do'), acceptance: { type: 'array', items: { type: 'string' } }, depends_on: { type: 'array', items: {} }, scope: { type: 'array', items: { type: 'string' } } } } }, qa: { type: 'boolean', description: 'Add independent review steps (default true)' }, budget: { type: 'object', properties: { maxRuns: { type: 'integer' } } } } },
      run: (a) => { const pl = require('./planner'); return a.shape ? pl.fromShape(a.shape, a.goal, { qa: a.qa, budget: a.budget }) : pl.planFromGoal({ goal: a.goal, steps: a.steps, qa: a.qa !== false, budget: a.budget }); },
    },
    {
      name: 'team_status',
      description: 'Progress of a team run: running, queued, blocked, done, needs_user, budget.',
      inputSchema: { type: 'object', required: ['run'], properties: { run: str('Run id from team_create') } },
      run: (a) => require('./team').status(store, a.run),
    },
    {
      name: 'team_tick',
      description: 'Plan only: returns which tasks WOULD be assigned to which free worker slots right now. It never claims or launches anything (real launching needs the approved launcher).',
      inputSchema: { type: 'object', required: ['run'], properties: { run: str('Run id') } },
      run: (a) => require('./team').tick(store, a.run, {}),
    },
    {
      name: 'team_report',
      description: 'A team worker reports its task result: ok=true marks it done; ok=false retries it on another worker (up to 2 retries), then the user is asked.',
      inputSchema: { type: 'object', required: ['run', 'task', 'ok'], properties: { run: str('Run id'), task: str('Task id'), ok: { type: 'boolean' }, summary: str('What happened (or why it failed)') } },
      run: (a) => require('./team').report(store, a.run, { taskId: a.task, ok: a.ok === true, summary: a.summary }),
    },
    {
      name: 'team_heartbeat',
      description: 'A team worker says it is still alive (renews its slot lease; a silent slot is released and its task reassigned). The answer says if the run was stopped or paused: if so, stop working.',
      inputSchema: { type: 'object', required: ['run', 'slot'], properties: { run: str('Run id'), slot: str('Your slot, e.g. w1') } },
      run: (a) => require('./team').heartbeat(store, a.run, a.slot),
    },
    {
      name: 'team_stop',
      description: 'Emergency stop of a team run: nothing in it is ever started again.',
      inputSchema: { type: 'object', required: ['run'], properties: { run: str('Run id') } },
      run: (a) => require('./team').stopRun(store, a.run),
    },
    // Shared project files (central, versioned, encrypted; see projectfiles.js). Text in/out; binary goes through the API.
    {
      name: 'project_file',
      description: 'Shared project files with version history, so several agents and devices work on the same files. action: list | get (path, optional revision) | history (path) | put (path, content, base_revision: the revision you read; a stale one is refused as a CONFLICT instead of overwriting) | restore (path, revision, and base_revision, required: the newest revision you saw in history, so a newer edit by someone else is not replaced unseen). A conflict is reported with code CONFLICT and current_revision: read that revision, then decide. Secrets (.env, keys, tokens) are refused.',
      inputSchema: { type: 'object', required: ['action', 'project'], properties: { action: str('list|get|history|put|restore', { enum: ['list', 'get', 'history', 'put', 'restore'] }), project: str('Project slug or title'), path: str('Relative file path, e.g. docs/plan.md'), content: str('New file content (put)'), base_revision: { type: 'integer', description: 'Revision your edit is based on (put on an existing file); required for restore: the newest revision you saw' }, revision: { type: 'integer', description: 'Revision to read or restore' } } },
      run: (a, ctx) => {
        const pf = require('./projectfiles'); const slug = store.resolveProject(a.project); const who = ctx.agent || 'agent';
        if (a.action === 'list') return { files: pf.list(store.vault, slug), usage: pf.usage(store.vault, slug) };
        if (a.action === 'history') return { history: pf.history(store.vault, slug, a.path) };
        if (a.action === 'get') { const r = pf.get(store.vault, slug, a.path, { revision: a.revision }); const { content, ...meta } = r; const buf = Buffer.isBuffer(content) ? content : Buffer.from(content || ''); return { ...meta, content: buf.includes(0) ? '(binary file: ' + buf.length + ' bytes)' : buf.toString('utf8') }; }
        if (a.action === 'put') return pf.put(store.vault, slug, a.path, Buffer.from(String(a.content ?? ''), 'utf8'), { baseRevision: a.base_revision, author: who });
        if (a.action === 'restore') return pf.restoreSeen(store.vault, slug, a.path, a.revision, { author: who, baseRevision: a.base_revision });
        throw new Error('unknown action');
      },
    },
    // Isolated workspaces (one git worktree per task/agent, declared file scopes, reviewed merge; see workspaces.js).
    {
      name: 'workspace',
      description: "Your own isolated copy of the project's code folder for a task, so parallel agents don't overwrite each other. action: open (task, files: the paths/globs you will change; refused if another active task owns them) | changes (id) | renew (id) | integrate (id: merges your committed work into the main branch with git merge --no-ff; on conflict nothing changes and the conflicting files are listed) | close (id) | list. Commit in the workspace before integrate.",
      inputSchema: { type: 'object', required: ['action', 'project'], properties: { action: str('open|changes|renew|integrate|close|list', { enum: ['open', 'changes', 'renew', 'integrate', 'close', 'list'] }), project: str('Project slug or title (uses its linked code folder)'), task: str('Task id (open)'), files: { type: 'array', items: { type: 'string' }, description: 'File scope you will change, e.g. ["src/foo.js","src/foo/*"] (open)' }, id: str('Workspace id from open') } },
      run: (a, ctx) => {
        const ws = require('./workspaces'); const slug = store.resolveProject(a.project); const p = store.get('projects/' + slug);
        const root = p && p.meta.folder; if (!root) throw new Error('This project has no linked code folder (set it with project_update folder=...)');
        if (a.action === 'list') return { workspaces: ws.list(root) };
        if (a.action === 'open') return ws.open(root, { taskId: a.task, agent: ctx.agent, session: ctx.sessionId, files: a.files || [] });
        const w = ws.list(root).find((x) => x.id === a.id); if (!w) throw new Error('unknown workspace id (see action list)');
        if (a.action === 'changes') return ws.changes(w);
        if (a.action === 'renew') return ws.renew(root, w);
        // Only the owning session may merge or discard: another agent with the same name must not close your work.
        const mine = String(ctx.sessionId || 'main').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 8) || 'x'; if (w.session && w.session !== mine) throw new Error('This workspace belongs to another session');
        if (a.action === 'integrate') return ws.integrate(root, w, {});
        if (a.action === 'close') return ws.close(root, w, {});
        throw new Error('unknown action');
      },
    },
    {
      name: 'task_verify',
      description: 'Record an independent verification of another agent\'s finished task (only a different kind of agent may verify). passed=false reopens the task with your notes.',
      inputSchema: { type: 'object', required: ['id', 'passed'], properties: { id: str('The verification task id, or the task being verified'), passed: { type: 'boolean' }, notes: str('What you checked: tests run, acceptance items, problems found') } },
      run: (a, ctx) => require('./orchestra').verify(store, a.id, ctx.agent, { passed: a.passed, notes: a.notes }),
    },
    {
      name: 'failure_report',
      description: 'Record a mistake you hit and how it was solved, so Cortex can warn the next agent doing similar work (shown in their brief as a known pitfall). Keep it short and factual. Never include secrets, keys or private conversation text.',
      inputSchema: { type: 'object', required: ['task', 'cause'], properties: { task: str('What you were doing'), cause: str('What went wrong / the error'), fix: str('What fixed it (if solved)'), prevention: str('How to avoid it next time'), type: str('Optional type, e.g. test-failure, dependency, auth, rate-limit'), project: str('Project slug'), tools: { type: 'array', items: { type: 'string' } }, evidence: str('How you know (e.g. the test that now passes)') } },
      run: (a, ctx) => { const I = require('./intel'); const r = I.failures.record(store.vault, { ...a, project: a.project ? store.resolveProject(a.project) : null, model: ctx.model || ctx.agent, source: ctx.agent || 'agent' }); return { id: r.id, type: r.type, count: r.count, merged: !!r.merged }; },
    },
    {
      name: 'failures_lookup',
      description: 'Known pitfalls for a task: earlier agents\' mistakes on similar work, with the fix that worked and how to prevent it. Free. Check before starting tricky work.',
      inputSchema: { type: 'object', required: ['task'], properties: { task: str('What you are about to do'), project: str('Project slug') } },
      run: (a) => require('./intel').failures.lookup(store.vault, a.task, { project: a.project ? store.resolveProject(a.project) : undefined, max: 5 }),
    },
    {
      name: 'route_task',
      description: 'Which Claude model (or Codex) Cortex recommends for a task and why: task complexity, how each model did on this user\'s past work, verified usage limits and the user\'s preferences. Free. Cheaper models are chosen when they are enough.',
      inputSchema: { type: 'object', properties: { prompt: str('The task'), project: str('Project slug'), task: str('Task id') } },
      run: (a) => require('./intel').router.route(store, { prompt: a.prompt, project: a.project ? store.resolveProject(a.project) : undefined, task: a.task }),
    },
    {
      name: 'quality_check',
      description: 'Check your work before marking a task done: unchecked acceptance items, failures in your summary, missing test evidence, unmentioned deliverables. Cortex also runs this automatically when a task is marked done.',
      inputSchema: { type: 'object', required: ['task'], properties: { task: str('Task id or title'), summary: str('Your outcome summary (what you did, tests run and their results)') } },
      run: (a) => require('./intel').qaCheck(store, store.must(a.task), { outcome: a.summary || '' }),
    },
    {
      name: 'experience_digest',
      description: 'What earlier agent sessions on a project learned the hard way, worked out from its agent journal for free: files changed most, fail → fix pairs, recurring trouble, and who saves what they learn. Read it before starting work; turn real patterns into memory_write rules.',
      inputSchema: { type: 'object', required: ['project'], properties: { project: str('Project slug or title') } },
      run: (a) => {
        const exp = require('./experience');
        const slug = store.resolveProject(a.project);
        const r = exp.writeDigest(store, slug);
        return exp.markdown(r.digest, store.get('projects/' + slug).title) + `\n\n(Saved as ${r.id}.)`;
      },
    },
    {
      name: 'daily_briefing',
      description: 'Summary of what happened recently (agent work, completed tasks, new memories) and what needs the user (approvals, overdue and blocked tasks).',
      inputSchema: { type: 'object', properties: { hours: { type: 'number', description: 'Look back this many hours (default 24)' } } },
      run: (a) => require('./insights').briefing(store, Date.now() - (Number(a.hours) || 24) * 3600e3).markdown,
    },
    // ---------------- skills ----------------
    {
      name: 'skill_list',
      description: 'List the user\'s skills (reusable instructions for specific kinds of work). Use skill_get to read one that fits your task.',
      inputSchema: { type: 'object', properties: {} },
      run: () => store.list('skill').map((r) => ({ name: r.slug, title: r.title, description: r.meta.description || '' })),
    },
    {
      name: 'skill_get',
      description: 'Read a skill\'s full instructions and follow them.',
      inputSchema: { type: 'object', required: ['name'], properties: { name: str('Skill name from skill_list') } },
      run: (a, ctx) => {
        const r = store.get('skills/' + String(a.name).replace(/^skills\//, '')) || store.must(a.name); if (r.kind !== 'skill') throw new Error('Not a skill');
        // versioned: usually the default; a candidate version on alternate uses so it can earn its place
        let use = null; try { use = require('./skill-versions').forUse(store, r, { model: ctx && ctx.model }); } catch { /* unversioned */ }
        const md = use && use.status === 'candidate' ? skills.skillMd({ ...r, body: use.body, meta: { ...r.meta, description: use.description } }) : skills.skillMd(r);
        return use ? `${md}\n\n<!-- skill ${r.slug} version ${use.version} (${use.status}). After using it, report with skill_feedback: name "${r.slug}", version ${use.version}. -->` : md;
      },
    },
    {
      name: 'skill_save',
      description: 'Create or update a skill in the user\'s library (only when the user asks you to save a skill).',
      inputSchema: { type: 'object', required: ['title', 'description', 'instructions'], properties: { title: str('Skill name'), description: str('When to use it (one or two sentences)'), instructions: str('The skill instructions in Markdown'), note: str('What changed and why (for a new version)'), sources: { type: 'array', items: { type: 'string' }, description: 'Where the method comes from (links, notes)' } } },
      run: (a, ctx) => {
        // Agents' changes to an existing skill become a CANDIDATE version; it replaces the default only after it
        // proves at least as helpful (skill_feedback, ≥ 3 reports). New skills and the user's own edits apply directly.
        const r = require('./skill-versions').saveVersion(store, { title: a.title, description: a.description, instructions: a.instructions, by: ctx.agent || 'agent', note: a.note, sources: Array.isArray(a.sources) ? a.sources : [] });
        store.log({ agent: ctx.agent, action: 'skill.save', summary: `${r.created ? 'Created' : r.status === 'candidate' ? 'Proposed a new version of' : 'Updated'} skill "${r.rec.title}"${r.version ? ` (v${r.version}${r.status === 'candidate' ? ', candidate' : ''})` : ''}`, ref: r.rec.id });
        return { name: r.rec.slug, id: r.rec.id, version: r.version, status: r.status };
      },
    },
    {
      name: 'skill_feedback',
      description: 'Report how a skill version worked for you (helped, partly, didnt_help). Candidate versions become the default only when they do at least as well as the current one, so honest reports matter.',
      inputSchema: { type: 'object', required: ['name', 'result'], properties: { name: str('Skill name (slug)'), version: { type: 'number', description: 'Version you used (shown at the end of skill_get)' }, result: str('helped, partly or didnt_help', { enum: ['helped', 'partly', 'didnt_help'] }), note: str('What happened, briefly') } },
      run: (a, ctx) => require('./skill-versions').feedback(store, String(a.name).replace(/^skills\//, ''), { version: a.version, result: a.result, model: ctx.model || ctx.agent, note: a.note }),
    },
    {
      name: 'skill_versions',
      description: 'Version history of a skill: which version is the default, candidates being tested, how often each was used, how helpful it was, compatible models and sources.',
      inputSchema: { type: 'object', required: ['name'], properties: { name: str('Skill name (slug)') } },
      run: (a) => require('./skill-versions').list(store, String(a.name).replace(/^skills\//, '')),
    },
    // ---------------- mind ----------------
    {
      name: 'mind_list',
      description: 'List Mind items: videos to watch, articles to read, articles to write. Defaults to items still waiting to be processed.',
      inputSchema: { type: 'object', properties: { section: str('watch, read or write', { enum: ENUMS.mind.section }), status: str('Comma-separated: queued, fetched, processing, done, failed'), all: { type: 'boolean', description: 'Include done items' }, limit: { type: 'number' } } },
      run: (a) => store.list('mind', { section: a.section, status: a.status || (a.all ? undefined : ['queued', 'fetched', 'processing', 'failed']), limit: a.limit || 30 })
        .map((r) => ({ id: r.id, section: r.meta.section, title: r.title, url: r.meta.url, status: r.meta.status, notes: r.meta.notes, has_transcript: r.meta.has_transcript, added: r.created })),
    },
    {
      name: 'fetcher_request',
      description: 'Ask Cortex Fetcher to research a topic on YouTube: it finds videos, a usefulness checker scores how each would help agents do tasks, and worth-it techniques are saved as a "Lesson: <topic>" memory. First decide whether it is worth it: call fetcher_advice with your task (free), and only request when a proven technique would save more than the research costs. Pass your task id as `task`: the request then shows up on that task, and the user approves it there (it is refused if the user turned Fetcher off for the task). Carry on with your work; check fetcher_status and memory_search later.',
      inputSchema: { type: 'object', properties: { topic: str('What to research, in plain words, e.g. "my test runs take forever in a big Node repo"'), why: str('What you were doing and what you hope to improve'), task: str('The task this is for (id or title): the request shows up on that task'), project: str('Project slug (optional)'), max_videos: { type: 'number', description: 'Videos to review with AI (default 5, max 12)' }, depth: str('quick, normal (default) or deep', { enum: ['quick', 'normal', 'deep'] }), usage: str('How much it may spend: low (default for agents), medium or high', { enum: ['low', 'medium', 'high'] }) }, required: ['topic'] },
      run: (a, ctx) => {
        const { Fetcher } = require('./fetcher');
        const f = new Fetcher({ store, runner: null });
        const job = f.create({ topic: a.topic, why: a.why, task: a.task, project: a.project ? store.resolveProject(a.project) : undefined, maxVideos: a.max_videos, depth: a.depth, usage: a.usage || 'low', from: ctx.agent, byAgent: true }, { start: false });
        return { id: job.id, status: job.status, task: job.task, message: job.status === 'needs-approval' ? `Sent to the user for approval${job.task ? ' on the task ' + job.task : ' in Cortex → Fetcher'}. Carry on with your task; the lesson will be in memory if it is approved and worth it.` : 'Queued: Cortex will research it and save a lesson if anything is worth it. Carry on with your task.' };
      },
    },
    {
      name: 'fetcher_advice',
      description: 'Free check (no AI): is a Fetcher research request a good idea for this task? Returns whether Fetcher is turned on for the task, a recommendation with reasons, vetted lessons that already fit, and the task\'s earlier requests. Call it before fetcher_request.',
      inputSchema: { type: 'object', required: ['task'], properties: { task: str('Task id or title') } },
      run: (a) => {
        const tf = require('./task-fetcher');
        const t = store.must(a.task);
        const adv = tf.advice(store, t);
        return { task: t.id, ...adv, requests: tf.requests(store, t.id).slice(0, 8).map((j) => ({ id: j.id, topic: j.topic, status: j.status, lesson: j.lesson ? j.lesson.id : undefined })) };
      },
    },
    {
      name: 'fetcher_status',
      description: 'Status and results of Fetcher research (one id, or the latest requests): videos checked, worth-it count, top scores, and the lesson memory id. With audit: true, an offline audit of every lesson instead: where each technique came from (official documentation or not, how many sources) and whether goal runs served the lesson were verified more often than ones without it (held out, evaluator verdicts only).',
      inputSchema: { type: 'object', properties: { id: str('Fetcher job id (optional)'), audit: { type: 'boolean', description: 'Audit the lessons (provenance and held-out usefulness) instead of listing research' }, project: str('With audit: only lessons of this project (plus system ones)') } },
      run: (a) => {
        if (a.audit) return require('./lesson-audit').audit(store, { project: a.project });
        const { Fetcher } = require('./fetcher');
        const f = new Fetcher({ store, runner: null });
        if (a.id) { const j = f.get(a.id); if (!j) throw new Error('Unknown fetcher id'); return f.summary(j); }
        return f.list().slice(0, 8).map((j) => f.summary(j));
      },
    },
    {
      name: 'lesson_feedback',
      description: 'After you used a technique from a "Lesson: …" memory, say whether it helped. Lessons rank proven techniques first and drop ones that keep not helping, so report honestly, including "didnt_help".',
      inputSchema: { type: 'object', properties: { lesson: str('Lesson title or id, e.g. "Lesson: Writing AGENTS.md for Codex"'), technique: str('Technique name as written in the lesson'), result: str('helped, partly, didnt_help or not_applicable', { enum: ['helped', 'partly', 'didnt_help', 'not_applicable'] }), note: str('One sentence: what you did and what happened') }, required: ['lesson', 'technique', 'result'] },
      run: (a, ctx) => require('./fetcher').recordFeedback(store, { lesson: a.lesson, technique: a.technique, result: a.result, note: a.note, agent: ctx.agent, model: ctx.model }),
    },
    {
      name: 'mind_add',
      description: 'Add something to the user\'s Mind: a video link (watch), an article link (read), or an article to write (write: give a title/topic and notes). The section is guessed from the link if omitted.',
      inputSchema: { type: 'object', properties: { url: str('Link to the video or article'), title: str('Title (required for write items)'), section: str('watch, read or write', { enum: ENUMS.mind.section }), notes: str('Why it matters / instructions'), project: str('Project slug'), fetch: { type: 'boolean', description: 'Fetch the transcript / article text right away' } } },
      run: async (a, ctx) => {
        const { rec, duplicate } = mind.add(store, { ...a, added_by: ctx.agent });
        let fetched = null;
        if (a.fetch && rec.meta.section !== 'write') { try { fetched = await mind.fetchItem(store, rec.id); } catch (e) { fetched = { error: e.message }; } }
        if (!duplicate) store.log({ agent: ctx.agent, action: 'mind.add', summary: `Added to Mind (${rec.meta.section}): ${rec.title}`, ref: rec.id });
        return { id: rec.id, section: rec.meta.section, duplicate, ...(fetched ? { fetched: fetched.error ? { error: fetched.error } : { status: fetched.meta.status, title: fetched.title } } : {}) };
      },
    },
    {
      name: 'mind_fetch',
      description: '"Watch" a video or read an article: Cortex downloads the video\'s title, channel, description and transcript (or the article\'s text) into the item. Then read it with memory_get and save your summary with mind_complete.',
      inputSchema: { type: 'object', required: ['id'], properties: { id: str('Mind item id') } },
      run: async (a, ctx) => {
        const r = await mind.fetchItem(store, a.id);
        store.log({ agent: ctx.agent, action: 'mind.fetch', summary: `Fetched "${r.title}"`, ref: r.id });
        return { id: r.id, title: r.title, status: r.meta.status, has_transcript: r.meta.has_transcript, note: r.meta.fetch_note || undefined, characters: r.body.length, next: 'Read it with memory_get, then call mind_complete with your summary.' };
      },
    },
    {
      name: 'mind_complete',
      description: 'Save your summary of a watched video / read article (also saved as a memory note linked to the item), or your draft for a write item. Marks the item done.',
      inputSchema: { type: 'object', required: ['id'], properties: { id: str('Mind item id'), summary: str('Markdown summary: key points, takeaways, notable quotes with timestamps'), draft: str('For write items: the article draft in Markdown'), save_memory: { type: 'boolean', description: 'Also store the summary as a memory note (default true)' }, tags: tagsProp } },
      run: (a, ctx) => {
        const out = mind.complete(store, a.id, { ...a, agent: ctx.agent });
        store.log({ agent: ctx.agent, action: 'mind.done', summary: `${out.item.meta.section === 'write' ? 'Wrote' : 'Summarised'} "${out.item.title}"`, ref: out.item.id, project: out.item.meta.project });
        return { id: out.item.id, status: 'done', memory: out.memory ? out.memory.id : undefined };
      },
    },
  ];
}

// The server registers how to build phone links (it knows the port, tunnel and pairing key).
let phoneLinkProvider = null;
function setPhoneLinkProvider(fn) { phoneLinkProvider = fn; }

const JP = require('./job-permissions');
function createMcp(store) {
  const tools = buildTools(store);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  async function handleOne(msg, session) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg && (msg.result !== undefined || msg.error !== undefined)) return null; // response to us; ignore
      return fail(msg && msg.id !== undefined ? msg.id : null, -32600, 'Invalid Request');
    }
    const { id, method, params = {} } = msg;
    const isNotification = id === undefined || id === null;
    if (isNotification) return null;
    switch (method) {
      case 'initialize': {
        const ci = params.clientInfo || {};
        session.agent = session.agent || String(ci.name || 'agent').replace(/[^\w.\- ]/g, '').slice(0, 60) || 'agent';
        store.log({ agent: session.agent, action: 'connect', summary: `${session.agent}${ci.version ? ' ' + ci.version : ''} connected via ${session.transport || 'mcp'}` });
        return ok(id, {
          protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'cortex', title: 'Cortex', version: VERSION },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping': return ok(id, {});
      case 'tools/list': return ok(id, { tools: tools.filter((t) => !session.job || JP.JOB_TOOLS.has(t.name)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema: MODEL_TOOLS.has(name) ? { ...inputSchema, properties: { ...inputSchema.properties, model: MODEL_PROP } } : inputSchema })) });
      case 'resources/list': return ok(id, { resources: [] });
      case 'resources/templates/list': return ok(id, { resourceTemplates: [] });
      case 'prompts/list': return ok(id, { prompts: [] });
      case 'tools/call': {
        const tool = byName.get(params.name);
        if (!tool) return fail(id, -32602, `Unknown tool: ${params.name}`);
        let { model: saidModel, ...args } = params.arguments || {};
        // an agent running a job (cortex mcp --job): its own project only, nothing that starts, approves or widens work
        if (session.job) { try { args = JP.guard(store, session.job, tool.name, args); } catch (e) { store.log({ agent: session.agent || 'job', action: 'job.refused', summary: `Refused ${tool.name} for job ${session.job.id}: ${e.message.slice(0, 160)}`, project: session.job.project }); return ok(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true }); } }
        // Tools that start work (agent_launch, goal_start) have their OWN `model` field: the model for the worker. Pass it
        // through and do not record it as the caller's model (before 2.7 it was silently dropped, so a model limit in a
        // grant could not be checked).
        const ownModel = !MODEL_TOOLS.has(tool.name) && !!(tool.inputSchema && tool.inputSchema.properties && tool.inputSchema.properties.model);
        if (ownModel && saidModel !== undefined) args.model = saidModel;
        require('./perf-cache').throttledScan(store, Number(process.env.CORTEX_MCP_SCAN_THROTTLE_MS) || 0); // pick up anything the dashboard, hooks or other agents wrote since the last tick. Throttle is opt-in (default 0 = scan every call): a throttle let one agent miss another process's just-written item (test/features.js skills check).
        if (!session.id) session.id = 'mcp-' + crypto.randomBytes(6).toString('hex');
        // MCP has no field for the client's model, so agents say it (optional `model` on any tool); remembered per session.
        const m = ownModel ? null : require('./models').cleanModelName(saidModel);
        if (m && session.model !== m) { session.model = m; if (session.onModel) session.onModel(m); }
        const ctx = { agent: session.agent || 'agent', sessionId: session.id, local: session.local !== false, model: session.model };
        try {
          const out = await tool.run(args, ctx);
          // Compact JSON: indentation is pure token cost for the model reading it.
          const text = typeof out === 'string' ? out : JSON.stringify(require('./perf-cache').squeezeRows(out), (k, v) => (v === undefined ? undefined : v));
          return ok(id, { content: [{ type: 'text', text }], isError: false });
        } catch (e) {
          // Shared-file errors also say what happened in a form programs can read, so a conflict is not taken for bad input.
          const coded = ['CONFLICT', 'BASE_REQUIRED', 'NOT_FOUND', 'TOO_LARGE', 'QUOTA'].includes(e.code) ? { structuredContent: { error: { code: e.code, message: e.message, path: e.path, current_revision: e.currentRevision, base_revision: e.baseRevision } } } : {};
          return ok(id, { content: [{ type: 'text', text: `Error: ${e.message}` }], ...coded, isError: true });
        }
      }
      default: return fail(id, -32601, `Method not found: ${method}`);
    }
  }

  async function handle(msg, session) {
    if (Array.isArray(msg)) {
      const out = (await Promise.all(msg.map((m) => handleOne(m, session)))).filter(Boolean);
      return out.length ? out : null;
    }
    return handleOne(msg, session);
  }

  return { handle, tools };
}

function runStdio(store, { job } = {}) {
  const mcp = createMcp(store);
  const session = { transport: 'stdio' };
  if (job) { session.job = job; session.agent = `Claude job ${job.id}${job.from ? ' for ' + job.from : ''}`.replace(/[^\w.\- ]/g, '').slice(0, 80); }
  let buf = '';
  const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
      const res = await mcp.handle(msg, session);
      if (res) write(res);
    }
  });
  process.stdin.on('end', () => process.exit(0));
  process.stderr.write(`[cortex] MCP stdio server ready (vault: ${store.vault})\n`);
}

module.exports = { createMcp, runStdio, INSTRUCTIONS, VERSION, setPhoneLinkProvider };
