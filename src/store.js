'use strict';
// Vault store: every project, task and note is a Markdown file on disk.
// The vault is a normal folder you can also open in Obsidian.
const fs = require('fs');
const path = require('path');
const { writeAll } = require('./durable-write');
const EventEmitter = require('events');
const { parse, stringify } = require('./frontmatter');

const DIRS = { project: 'projects', task: 'tasks', note: 'notes', mind: 'mind', skill: 'skills' };
const ENUMS = {
  task: { status: ['todo', 'doing', 'blocked', 'done'], priority: ['low', 'medium', 'high', 'urgent'] },
  project: { status: ['active', 'paused', 'done', 'archived'] },
  note: { type: ['note', 'memory', 'decision', 'plan', 'log', 'reference', 'idea'] },
  mind: { section: ['watch', 'read', 'write'], status: ['queued', 'fetched', 'processing', 'done', 'failed'] },
};
const SKIP = new Set(['id', 'kind', 'slug', 'title', 'body', 'append', 'links', 'backlinks', 'created', 'updated', 'allTags', 'excerpt', 'path', 'broken']);
const STATUS_ORDER = { doing: 0, blocked: 1, todo: 2, done: 3 };
const PRIO_ORDER = { urgent: 0, high: 1, medium: 2, low: 3 };
const PROJ_ORDER = { active: 0, paused: 1, done: 2, archived: 3 };

const now = () => new Date().toISOString();
const slugify = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
/** A file always ends with a line break. When that is the only difference, keep the text as it was written: reading it again is not an edit. */
const asWritten = (known, body) => (typeof known === 'string' && known && !known.endsWith('\n') && body === known + '\n' ? known : body);
const firstH1 = (body) => { const m = String(body).match(/^#\s+(.+)$/m); return m ? m[1].trim() : null; };
const asArray = (v) => {
  if (v === undefined || v === null || v === '') return [];
  if (Array.isArray(v)) return v.map((x) => String(x).trim().replace(/^#/, '')).filter(Boolean);
  return String(v).split(',').map((s) => s.trim().replace(/^#/, '')).filter(Boolean);
};
const STOP = new Set('the and for are but not you all any can had her was one our out has have him his how its may new now old see two who did get let say she too use with that this from they will what when your were been than them then into more some such only also just over very about would there their which could other after those these where while'.split(' '));
function stem(w) {
  if (w.length <= 4) return w;
  return w.replace(/(ational|ization|fulness|ousness|iveness)$/, (m) => ({ ational: 'ate', ization: 'ize', fulness: 'ful', ousness: 'ous', iveness: 'ive' }[m]))
    .replace(/(ments?|ings?|edly|ed|ly|ers?|ies|es|s)$/, (m) => (m === 'ies' ? 'y' : '')).replace(/(.)\1$/, '$1');
}
/** Write a file so that readers (and a crash or power cut) see either the old or the new content, never half a file:
 *  write a hidden temp file in the same folder, flush it to disk, then rename it over the target. On Windows the
 *  rename can briefly fail while antivirus, search indexing or Obsidian holds the file: retry, and only then fall back
 *  to a direct write (the previous version is already in history). Reliability brief A, 2026-11-29. */
const sleepMs = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { const u = Date.now() + ms; while (Date.now() < u) { /* fallback */ } } };

/** Run `fn` while holding a short cross-process lock on `file` (a hidden ".<name>.lock" beside it). The dashboard,
 *  every agent's MCP server and the Claude Code hooks are separate processes writing the same vault: without this,
 *  4 processes appending to one note lost 147 of 200 lines (experiments/reliability/check.js). A lock older than
 *  10 s is treated as left behind by a crashed process and removed. */
/**
 * fn gets { recovered, touch, held }: recovered = the lock of a crashed process was taken over; touch() keeps the lock
 * fresh during a long write; held() is false once another process took it over (this one was stalled, e.g. asleep).
 */
function withFileLock(file, fn, { timeoutMs = 15000, staleMs = 20000 } = {}) {
  const lock = path.join(path.dirname(file), `.${path.basename(file)}.lock`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const t0 = Date.now(); let wait = 2; let recovered = false; const mine = `${process.pid}.${Math.random().toString(36).slice(2)}`;
  for (;;) {
    try { claimLock(lock, mine); break; } catch (e) {
      // Windows answers EPERM/EACCES/EBUSY (not EEXIST) while another process is deleting the lock: also "taken".
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) { fs.unlinkSync(lock); recovered = true; continue; } } catch { /* being deleted: retry */ }
      if (Date.now() - t0 > timeoutMs) throw new Error(`"${path.basename(file)}" is busy (another Cortex process is writing it); try again`);
      sleepMs(wait); wait = Math.min(25, wait * 2);
    }
  }
  let at = Date.now();
  const held = () => { try { return fs.readFileSync(lock, 'utf8') === mine; } catch (e) { return e.code !== 'ENOENT'; } };
  const touch = () => { if (Date.now() - at < 2000) return; at = Date.now(); try { if (held()) fs.utimesSync(lock, new Date(), new Date()); } catch { /* next time */ } };
  try { return fn({ recovered, touch, held }); } finally { if (held()) { try { fs.unlinkSync(lock); } catch { /* already gone */ } } }
}
/** Create a lock file. If it cannot be written (disk full) it is removed again, or everyone would wait for nobody. */
function claimLock(lock, text) {
  const fd = fs.openSync(lock, 'wx'); let failed;
  try { writeAll(fd, text); } catch (e) { failed = e; } finally { fs.closeSync(fd); }
  if (failed) { try { fs.unlinkSync(lock); } catch { /* gone */ } throw failed; }
}

function writeFileAtomic(file, data) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'w');
    try { writeAll(fd, data); } finally { fs.closeSync(fd); }
  } catch (e) { try { fs.unlinkSync(tmp); } catch { /* none */ } throw e; } // e.g. disk full: the original is untouched
  for (let i = 0; i < 6; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) { try { fs.unlinkSync(tmp); } catch { /* gone */ } throw e; }
      sleepMs(15 * (i + 1)); // brief wait for the other program's handle to close
    }
  }
  try { fs.unlinkSync(tmp); } catch { /* gone */ }
  // still locked after ~300 ms: write in place as before; if that fails half-way, put the old content back
  let old = null; try { old = fs.readFileSync(file); } catch { /* new file */ }
  try { fs.writeFileSync(file, data); } catch (e) { if (old) { try { fs.writeFileSync(file, old); } catch { /* reported below */ } } throw e; }
}

/** Re-rank search hits by how much of the question their TITLE covers ("Cortex phone link" for "connect cortex to
 *  my phone"): plain BM25 favours long notes that mention the words everywhere. Returns new hit objects, sorted.
 *  Tuned on experiments/train-ai/recall-eval.js (hook: right note found 10/12 → 12/12). */
const TITLE_FILL = new Set(['to', 'my', 'me', 'do', 'is', 'it', 'in', 'on', 'of', 'or', 'an', 'we', 'so', 'up', 'does', 'get', 'can', 'please', 'help']);
function titleBoost(hits, q, strength = 2) {
  const pt = [...new Set(tokenize(q))].filter((t) => t.length > 1 && !TITLE_FILL.has(t));
  if (!pt.length) return hits;
  const near = (a, b) => a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)));
  return hits.map((h) => { const tt = tokenize(h.rec.title); const cov = pt.filter((t) => tt.some((x) => near(x, t))).length / pt.length; return { ...h, score: Math.round(h.score * (1 + strength * cov) * 10) / 10 }; })
    .sort((a, b) => b.score - a.score);
}
function tokenize(s) { return String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w)).map(stem); }
const WIKI = /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g;
const HASHTAG = /(^|\s)#([a-zA-Z][\w\-/]*)/g;

class Store extends EventEmitter {
  constructor(vault) {
    super();
    this.setMaxListeners(200);
    this.vault = path.resolve(vault);
    this.items = new Map();
    this.activity = [];
    this.actFile = path.join(this.vault, '.cortex', 'activity.jsonl');
    this.actSize = 0;
    for (const d of ['projects', 'tasks', 'notes', 'mind', 'skills', '.cortex/trash']) fs.mkdirSync(path.join(this.vault, d), { recursive: true });
    this.scan(true);
    this.loadActivity(true);
    if (this.items.size === 0 && !fs.existsSync(path.join(this.vault, '.cortex', 'seeded'))) this.seed();
    this.organizeMemories();
    this.timer = setInterval(() => { this.scan(false); this.loadActivity(false); }, 2000);
    this.timer.unref();
  }

  // ---------- disk sync ----------
  walk(dir, out) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      // Fetcher's full reports live in <vault>/fetcher/ for reading in Obsidian; they are not memories
      // (the lesson notes are), so agents never pay tokens for them.
      if (dir === this.vault && e.name === 'fetcher' && e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) this.walk(p, out);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(p);
    }
  }

  kindOf(id) {
    const top = id.split('/')[0];
    return top === 'projects' ? 'project' : top === 'tasks' ? 'task' : top === 'mind' ? 'mind' : top === 'skills' ? 'skill' : 'note';
  }

  fileOf(id) { return path.join(this.vault, ...id.split('/')) + '.md'; }

  scan(initial) {
    const files = [];
    this.walk(this.vault, files);
    const seen = new Set();
    let changed = false;
    for (const f of files) {
      const id = path.relative(this.vault, f).split(path.sep).join('/').replace(/\.md$/i, '');
      seen.add(id);
      let st;
      try { st = fs.statSync(f); } catch { continue; }
      const cur = this.items.get(id);
      // mtime AND size: Windows file times are coarse, so a quick second write can keep the same mtime (an undone edit
      // stayed stale in a test run); a size change still shows it.
      if (cur && cur.mtime === st.mtimeMs && cur.size === st.size) continue;
      try {
        const { meta, body } = parse(fs.readFileSync(f, 'utf8'));
        const rec = { id, kind: this.kindOf(id), slug: path.basename(id), meta, body: asWritten(cur && cur.body, body), mtime: st.mtimeMs, size: st.size, ctime: st.birthtimeMs || st.mtimeMs };
        if (rec.kind === 'note' && !meta.project) {
          const m = id.match(/^notes\/([^/]+)\/[^/]+$/);
          if (m && fs.existsSync(this.fileOf('projects/' + m[1]))) meta.project = m[1]; // a file dropped into a project folder belongs to it
        }
        if (rec.kind === 'project' && /^projects\/[^/]+$/.test(id)) this.ensureProjectMemory(rec.slug);
        this.index(rec);
        this.items.set(id, rec);
        changed = true;
      } catch { /* unreadable file; skip */ }
    }
    for (const id of [...this.items.keys()]) if (!seen.has(id)) { this.items.delete(id); changed = true; }
    if (changed) {
      this.relink();
      if (!initial) this.emit('change', { type: 'sync' });
    }
    return changed;
  }

  loadActivity(initial) {
    let st;
    try { st = fs.statSync(this.actFile); } catch { return; }
    if (st.size === this.actSize) return;
    if (st.size < this.actSize) { this.actSize = 0; this.activity = []; }
    const fd = fs.openSync(this.actFile, 'r');
    const buf = Buffer.alloc(st.size - this.actSize);
    fs.readSync(fd, buf, 0, buf.length, this.actSize);
    fs.closeSync(fd);
    const text = buf.toString('utf8');
    const lastNl = text.lastIndexOf('\n');
    if (lastNl < 0) return;
    this.actSize += Buffer.byteLength(text.slice(0, lastNl + 1));
    let added = 0;
    for (const line of text.slice(0, lastNl).split('\n')) {
      if (!line.trim()) continue;
      try { this.activity.push(JSON.parse(line)); added++; } catch { /* ignore */ }
    }
    if (this.activity.length > 5000) this.activity = this.activity.slice(-5000);
    if (added && !initial) this.emit('change', { type: 'activity' });
  }

  index(rec) {
    rec.title = String(rec.meta.title || rec.meta.name || firstH1(rec.body) || rec.slug.replace(/-/g, ' '));
    rec.tags = asArray(rec.meta.tags);
    const inline = [];
    String(rec.body).replace(HASHTAG, (_, __, t) => { inline.push(t); return _; });
    rec.allTags = [...new Set([...rec.tags, ...inline])];
    rec.created = rec.meta.created || new Date(rec.ctime || Date.now()).toISOString();
    rec.updated = rec.meta.updated || new Date(rec.mtime || Date.now()).toISOString();
  }

  relink() {
    const bySlug = new Map();
    const byTitle = new Map();
    for (const r of this.items.values()) {
      if (!bySlug.has(r.slug.toLowerCase())) bySlug.set(r.slug.toLowerCase(), r.id);
      if (!byTitle.has(r.title.toLowerCase())) byTitle.set(r.title.toLowerCase(), r.id);
    }
    this._bySlug = bySlug;
    this._byTitle = byTitle;
    for (const r of this.items.values()) {
      const links = new Set();
      const broken = new Set();
      String(r.body).replace(WIKI, (_, ref) => {
        const id = this.resolve(ref);
        if (id && id !== r.id) links.add(id); else if (!id) broken.add(ref.trim());
        return _;
      });
      r.links = [...links];
      r.broken = [...broken];
    }
  }

  resolve(ref) {
    if (!ref) return null;
    let s = String(ref).trim().replace(/\.md$/i, '').replace(/\\/g, '/');
    if (this.items.has(s)) return s;
    const low = s.toLowerCase();
    if (this._bySlug && this._bySlug.has(low)) return this._bySlug.get(low);
    if (this._byTitle && this._byTitle.has(low)) return this._byTitle.get(low);
    const base = low.split('/').pop();
    if (this._bySlug && this._bySlug.has(base)) return this._bySlug.get(base);
    const sl = slugify(s);
    if (this._bySlug && this._bySlug.has(sl)) return this._bySlug.get(sl);
    return null;
  }

  resolveProject(ref) {
    if (ref === undefined || ref === null || ref === '') return undefined;
    const s = String(ref).trim().replace(/^projects\//, '');
    if (this.items.has('projects/' + s)) return s;
    if (this.items.has('projects/' + slugify(s))) return slugify(s);
    for (const r of this.items.values()) if (r.kind === 'project' && r.title.toLowerCase() === s.toLowerCase()) return r.slug;
    throw new Error(`Unknown project "${ref}". Use project_list to see projects or project_create to make one.`);
  }

  // ---------- serialization ----------
  toJSON(rec, { body = true } = {}) {
    if (!rec) return null;
    const { title, ...meta } = rec.meta;
    const out = { ...meta, id: rec.id, kind: rec.kind, slug: rec.slug, title: rec.title, tags: rec.tags, allTags: rec.allTags, links: rec.links || [], created: rec.created, updated: rec.updated };
    delete out.name;
    if (body) out.body = rec.body;
    else {
      out.excerpt = String(rec.body).replace(/^#.*$/m, '').replace(/```[\s\S]*?```/g, ' ')
        .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, '$1').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[*`~>#]+/g, '').replace(/^\s*[-+]\s+(\[.\]\s+)?/gm, '').replace(/\s+/g, ' ').trim().slice(0, 180);
    }
    return out;
  }

  write(rec) {
    const file = this.fileOf(rec.id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    require('./backup').snapshot(this.vault, rec.id, file); // keep the previous version
    writeFileAtomic(file, stringify(rec.meta, rec.body));
    const st = fs.statSync(file);
    rec.mtime = st.mtimeMs; rec.size = st.size;
    this.index(rec);
    this.items.set(rec.id, rec);
    this.relink();
  }

  clean(kind, data) {
    const out = {};
    for (const [k, v] of Object.entries(data || {})) {
      if (SKIP.has(k) || !/^[A-Za-z0-9_\-]+$/.test(k)) continue;
      if (v === null || v === '') { out[k] = undefined; continue; }
      if (k === 'tags') { out.tags = asArray(v); continue; }
      if (k === 'project') { out.project = this.resolveProject(v); continue; }
      const allowed = ENUMS[kind] && ENUMS[kind][k];
      if (allowed && !allowed.includes(String(v))) throw new Error(`Invalid ${k} "${v}". Use one of: ${allowed.join(', ')}`);
      out[k] = typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v;
    }
    return out;
  }

  // ---------- CRUD ----------
  get(ref) {
    const id = this.items.has(ref) ? ref : this.resolve(ref);
    return id ? this.items.get(id) : null;
  }

  must(ref) {
    let r = this.get(ref);
    if (!r) { this.scan(false); r = this.get(ref); } // another process (an agent's MCP server, a hook) may have just written it
    if (!r) throw new Error(`Not found: "${ref}"`);
    return r;
  }

  create(kind, data = {}) {
    if (!DIRS[kind]) throw new Error(`Unknown kind "${kind}"`);
    const title = String(data.title || '').trim();
    if (!title) throw new Error('title is required');
    const cleaned = this.clean(kind, data);
    const dir = this.dirFor(kind, cleaned.project);
    const base = slugify(title) || kind;
    const defaults = kind === 'task' ? { status: 'todo', priority: 'medium' } : kind === 'project' ? { status: 'active' } : kind === 'mind' ? { section: 'watch', status: 'queued' } : kind === 'skill' ? {} : { type: 'note' };
    const meta = { title, ...defaults };
    for (const [k, v] of Object.entries(cleaned)) if (v !== undefined) meta[k] = v;
    if (kind === 'task' && meta.status === 'done') meta.completed = now();
    meta.created = meta.updated = now();
    // Pick the file name and write it under a lock on the base name, so two processes creating the same title
    // at once get two notes instead of one overwriting the other.
    const rec = withFileLock(this.fileOf(`${dir}/${base}`), () => {
      const slug = this.freeSlug(dir, base);
      const r = { id: `${dir}/${slug}`, kind, slug, meta, body: data.body ? String(data.body) : '', ctime: Date.now() };
      if (kind === 'project') this.ensureProjectMemory(slug);
      this.write(r);
      return r;
    });
    const id = rec.id;
    this.emit('change', { type: 'create', id, kind });
    const __created = rec;
    try { if (['task', 'note', 'project'].includes(kind)) require('./undo').record(this.vault, { op: 'create', kind, itemId: __created.id, summary: `Created ${kind} "${__created.title}"` }); } catch { /* optional */ }
    return __created;
  }

  // ---------- memory scopes ----------
  // Project memories live in notes/<project>/ and only apply to that project.
  // System memories live directly in notes/ and apply to every project.
  ensureProjectMemory(slug) { fs.mkdirSync(path.join(this.vault, 'notes', slug), { recursive: true }); }

  dirFor(kind, project) { return kind === 'note' && project ? `notes/${project}` : DIRS[kind]; }

  freeSlug(dir, base) {
    let slug = base;
    let n = 2;
    while (this.items.has(`${dir}/${slug}`) || fs.existsSync(this.fileOf(`${dir}/${slug}`))) slug = `${base}-${n++}`;
    return slug;
  }

  /** Move a note's file into the folder that matches its scope. Returns the (possibly new) record. */
  relocate(rec) {
    if (rec.kind !== 'note') return rec;
    const want = this.dirFor('note', rec.meta.project && this.items.has('projects/' + rec.meta.project) ? rec.meta.project : undefined);
    const curDir = rec.id.split('/').slice(0, -1).join('/');
    if (curDir === want) return rec;
    // notes in other sub-folders that aren't project folders (e.g. your own Obsidian folders) stay where they are
    if (curDir !== 'notes' && !/^notes\/[^/]+$/.test(curDir)) return rec;
    if (curDir !== 'notes' && !this.items.has('projects/' + curDir.split('/')[1]) && !rec.meta.project) return rec;
    const slug = this.freeSlug(want, rec.slug);
    const newId = `${want}/${slug}`;
    fs.mkdirSync(path.dirname(this.fileOf(newId)), { recursive: true });
    fs.renameSync(this.fileOf(rec.id), this.fileOf(newId));
    this.items.delete(rec.id);
    const moved = { ...rec, id: newId, slug };
    { const ms = fs.statSync(this.fileOf(newId)); moved.mtime = ms.mtimeMs; moved.size = ms.size; }
    this.items.set(newId, moved);
    this.relink();
    this.emit('change', { type: 'move', id: newId, from: rec.id, kind: 'note' });
    return moved;
  }

  /** One-time tidy: put project notes into their project folders and make sure every project has one. */
  organizeMemories() {
    for (const p of this.list('project')) fs.mkdirSync(path.join(this.vault, 'notes', p.slug), { recursive: true });
    for (const r of [...this.items.values()]) {
      if (r.kind !== 'note') continue;
      try { this.relocate(r); } catch { /* leave it */ }
    }
  }

  scopeOf(rec) { return rec.kind === 'note' && rec.meta.project ? 'project' : 'system'; }

  /** The record as it is on disk now: if another process (dashboard, an agent's MCP server, a hook, Obsidian)
   *  changed the file since this process loaded it, reload it first, so an update never overwrites their edit. */
  fresh(rec, { force = false } = {}) {
    let st;
    try { st = fs.statSync(this.fileOf(rec.id)); } catch { return rec; }
    // Under a write lock always re-read: Windows file times are coarse, so two writes in the same tick can share an
    // mtime and a stale copy would look current (the reliability stress test lost 1 line in 800 that way).
    if (!force && st.mtimeMs === rec.mtime && st.size === rec.size) return rec;
    try {
      const { meta, body } = parse(fs.readFileSync(this.fileOf(rec.id), 'utf8'));
      const next = { ...rec, meta: { ...meta, ...(rec.meta.project && !meta.project ? { project: rec.meta.project } : {}) }, body: asWritten(rec.body, body), mtime: st.mtimeMs, size: st.size };
      this.index(next);
      this.items.set(rec.id, next);
      return next;
    } catch { return rec; }
  }

  /** Update under a cross-process lock: reload → change → atomic write, so concurrent writers never lose an edit.
   *  `opts.ifUpdated` (the `updated` value the caller last read) turns on an explicit revision check: if the item
   *  changed since, nothing is written and a conflict error says so (for whole-content replacements). */
  update(ref, patch = {}, opts = {}) {
    const first = this.must(ref);
    return withFileLock(this.fileOf(first.id), () => this.updateLocked(first.id, patch, opts));
  }

  updateLocked(ref, patch = {}, opts = {}) {
    const rec = this.fresh(this.must(ref), { force: true }); // re-read from disk under the lock (no lost edits)
    // opts.precondition(rec): checked on the fresh copy INSIDE the lock; return a message to refuse (e.g. "owned by
    // another session"). This makes check-then-claim atomic across processes.
    if (opts.precondition) { const why = opts.precondition(rec); if (why) { const e = new Error(String(why)); e.code = 'PRECONDITION'; throw e; } }
    if (opts.ifUpdated && String(rec.meta.updated || '') !== String(opts.ifUpdated)) {
      const e = new Error(`Conflict: "${rec.meta.title || rec.id}" was changed (updated ${rec.meta.updated}) after the version you read (${opts.ifUpdated}). Read it again, merge your change, and retry.`);
      e.code = 'CONFLICT'; e.current = rec.meta.updated; throw e;
    }
    const origId = rec.id;
    let before = null; try { if (['task', 'note', 'project'].includes(rec.kind)) before = fs.readFileSync(this.fileOf(rec.id), 'utf8'); } catch { /* new */ }
    if (patch.title !== undefined) {
      const t = String(patch.title).trim();
      if (!t) throw new Error('title cannot be empty');
      rec.meta.title = t;
    }
    if (patch.body !== undefined && patch.body !== null) rec.body = String(patch.body);
    if (patch.append) {
      // Nothing already in the text is removed (two spaces at the end of a line are a Markdown line break): only the
      // line breaks still missing for one empty line in between are added.
      const cur = String(rec.body); const add = String(patch.append);
      const gap = /\n\r?\n$/.test(cur) ? '' : /\n$/.test(cur) ? '\n' : '\n\n';
      rec.body = (cur.trim() ? cur + gap : '') + add + (add.endsWith('\n') ? '' : '\n');
    }
    const prevStatus = rec.meta.status;
    // A task given to someone else no longer belongs to the previous owner's session.
    if (rec.kind === 'task' && patch.assignee !== undefined && (patch.assignee || '') !== (rec.meta.assignee || '')) for (const k of ['owner_session', 'claimed_at']) if (patch[k] === undefined) delete rec.meta[k];
    for (const [k, v] of Object.entries(this.clean(rec.kind, patch))) {
      if (v === undefined) delete rec.meta[k]; else rec.meta[k] = v;
    }
    if (rec.kind === 'task' && rec.meta.status !== prevStatus) {
      if (rec.meta.status === 'done') rec.meta.completed = now(); else delete rec.meta.completed;
    }
    // keep created/updated at the end of the front-matter
    const { created, updated, ...rest } = rec.meta;
    rec.meta = { ...rest, created: created || rec.created, updated: now() };
    this.write(rec);
    const out = this.relocate(rec);
    if (before !== null) require('./undo').record(this.vault, { op: 'update', kind: rec.kind, itemId: origId, afterId: out.id, before, summary: `Edited ${rec.kind} "${out.title}"${patch.status ? ` (status → ${patch.status})` : ''}` });
    this.emit('change', { type: 'update', id: out.id, kind: out.kind });
    return out;
  }

  remove(ref) {
    const rec = this.must(ref);
    const dest = path.join(this.vault, '.cortex', 'trash', `${rec.id.replace(/\//g, '__')}__${Date.now()}.md`);
    try { fs.renameSync(this.fileOf(rec.id), dest); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (['task', 'note', 'project', 'skill'].includes(rec.kind)) require('./undo').record(this.vault, { op: 'delete', kind: rec.kind, itemId: rec.id, trash: dest, summary: `Deleted ${rec.kind} "${rec.title}"` });
    this.items.delete(rec.id);
    this.relink();
    this.emit('change', { type: 'delete', id: rec.id, kind: rec.kind });
    return rec;
  }

  backlinks(id) {
    const out = [];
    for (const r of this.items.values()) if (r.links && r.links.includes(id)) out.push(r);
    return out;
  }

  // ---------- queries ----------
  list(kind, f = {}) {
    let arr = [...this.items.values()].filter((r) => !kind || r.kind === kind);
    if (f.project) { const p = String(f.project).replace(/^projects\//, ''); arr = arr.filter((r) => r.meta.project === p || r.meta.project === slugify(p)); }
    if (f.status) { const s = asArray(f.status); arr = arr.filter((r) => s.includes(r.meta.status)); }
    if (f.open) arr = arr.filter((r) => r.meta.status !== 'done');
    if (f.type) { const t = asArray(f.type); arr = arr.filter((r) => t.includes(r.meta.type || 'note')); }
    if (f.scope === 'system') arr = arr.filter((r) => r.kind !== 'note' || !r.meta.project);
    if (f.scope === 'project+system' && f.projectScope) arr = arr.filter((r) => r.kind !== 'note' || !r.meta.project || r.meta.project === f.projectScope || r.meta.shared === true);
    if (f.section) { const t = asArray(f.section); arr = arr.filter((r) => t.includes(r.meta.section)); }
    if (f.tag) { const t = String(f.tag).replace(/^#/, '').toLowerCase(); arr = arr.filter((r) => r.allTags.some((x) => x.toLowerCase() === t)); }
    if (f.assignee) arr = arr.filter((r) => String(r.meta.assignee || '').toLowerCase() === String(f.assignee).toLowerCase());
    const byUpdated = (a, b) => (a.updated < b.updated ? 1 : -1);
    if (kind === 'task') arr.sort((a, b) => (STATUS_ORDER[a.meta.status] ?? 9) - (STATUS_ORDER[b.meta.status] ?? 9) || (PRIO_ORDER[a.meta.priority] ?? 9) - (PRIO_ORDER[b.meta.priority] ?? 9) || byUpdated(a, b));
    else if (kind === 'project') arr.sort((a, b) => (PROJ_ORDER[a.meta.status] ?? 9) - (PROJ_ORDER[b.meta.status] ?? 9) || a.title.localeCompare(b.title));
    else arr.sort((a, b) => (b.meta.pinned === true) - (a.meta.pinned === true) || byUpdated(a, b));
    if (f.limit) arr = arr.slice(0, Number(f.limit));
    return arr;
  }

  search(q, f = {}) {
    // BM25 ranking over title (×3), tags (×2) and body, with light stemming and prefix matching,
    // so "deploying" finds "deployment" and partial words still hit. Results need ≥ half the words.
    const qt = [...new Set(tokenize(q))];
    if (!qt.length) return [];
    // `limit` caps the RESULTS, never the candidates: rank every matching record first.
    // (Before 2.1.1 it was passed to list(), so a search only saw the N most recently updated notes.)
    const pf = { ...f, limit: undefined };
    const pool = f.kind ? this.list(f.kind, pf) : [...this.list('note', pf), ...this.list('mind', pf), ...this.list('task', pf), ...this.list('project', pf)];
    const docs = pool.map((r) => {
      const c = require('./perf-cache').tokenized(r, tokenize); // cached per record, validated against its text
      return { r, tf: c.tf, len: c.len, hits: new Map() };
    });
    const N = docs.length || 1;
    const avg = docs.reduce((a, d) => a + d.len, 0) / N || 1;
    const termHits = (d, t) => { const m = d.hits.get(t); if (m !== undefined) return m; const v = termHits0(d, t); d.hits.set(t, v); return v; };
    const termHits0 = (d, t) => { let v = d.tf.get(t) || 0; if (!v && t.length >= 4) for (const [k, c] of d.tf) if ((k.length > t.length && k.startsWith(t)) || (k.length >= 5 && t.length > k.length && t.startsWith(k))) v += c * 0.6; return v; };
    const df = new Map(qt.map((t) => [t, docs.filter((d) => termHits(d, t) > 0).length]));
    const phrase = String(q).toLowerCase().trim();
    const hits = [];
    for (const d of docs) {
      let score = 0; let matched = 0;
      for (const t of qt) {
        const tf = termHits(d, t);
        if (!tf) continue;
        matched++;
        const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
        score += idf * ((tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (d.len / avg))));
      }
      if (!matched || matched < (f.minMatch || Math.ceil(qt.length / 2))) continue;
      if (d.r.title.toLowerCase().includes(phrase)) score += 3;
      else if (qt.length > 1 && String(d.r.body).toLowerCase().includes(phrase)) score += 1.5;
      score *= 1 + (matched / qt.length - 0.5) * 0.6;
      const body = String(d.r.body);
      const low = body.toLowerCase();
      const firstRaw = String(q).toLowerCase().split(/\s+/).find((w) => w.length > 2 && low.includes(w));
      const at = firstRaw ? low.indexOf(firstRaw) : -1;
      const snippet = at >= 0 ? body.slice(Math.max(0, at - 70), at + 130).replace(/\s+/g, ' ').trim() : body.replace(/^#.*$/m, '').slice(0, 160).replace(/\s+/g, ' ').trim();
      hits.push({ score: Math.round(score * 100) / 10, rec: d.r, snippet });
    }
    hits.sort((a, b) => b.score - a.score || (a.rec.updated < b.rec.updated ? 1 : -1));
    // Never answer "nothing" when some notes match part of the query: agents read [] as "Cortex has no record"
    // and guess. Retry with any-word matching and mark those results as partial.
    if (!hits.length && qt.length > 1 && !f.minMatch) return this.search(q, { ...f, minMatch: 1 }).map((h) => ({ ...h, partial: true }));
    return hits.slice(0, Number(f.limit) || 20);
  }

  /** The passage of a record that best answers `q`: the paragraph or list item with the most query terms,
   *  grown with its neighbours (and its section heading) up to `max` characters. Lets an agent read the
   *  answer straight from a search result instead of spending a turn on memory_get. */
  passage(rec, q, max = 700) {
    const qt = new Set(tokenize(q));
    const body = String(rec.body || '').replace(/^---[\s\S]*?---\s*/, '');
    const lines = body.split(/\r?\n/);
    const blocks = []; // paragraphs and list items, with their nearest heading
    let heading = ''; let headLine = ''; let cur = [];
    const flush = () => { if (cur.length) blocks.push({ heading, headLine, text: cur.join('\n') }); cur = []; };
    for (const ln of lines) {
      if (/^#{1,6}\s/.test(ln)) { flush(); heading = ln.replace(/^#+\s*/, '').trim(); headLine = ln.trim(); continue; }
      if (!ln.trim()) { flush(); continue; }
      if (/^\s*([-*+]|\d+\.)\s/.test(ln) && cur.length && !/^\s/.test(ln)) flush();
      cur.push(ln);
    }
    flush();
    if (!blocks.length) return '';
    // Score = query words in the paragraph, each weighted by how rare it is within this note (words that are
    // everywhere in the note, or in its title, say little). Wikilink text doesn't count ("Related: [[…]]" lines
    // repeat titles), the section heading counts half, and the note's # title not at all.
    // Prefix matching like search(): the light stemmer gives "removes" → "remov" but leaves "remove" as is.
    const qList = [...qt];
    const match = (t) => (qt.has(t) ? t : qList.find((q) => Math.min(q.length, t.length) >= 5 && (q.startsWith(t) || t.startsWith(q))));
    const hits = (text) => { const s = new Set(); for (const t of tokenize(String(text).replace(WIKI, ' '))) { const m = match(t); if (m) s.add(m); } return s; };
    const df = new Map();
    const blockHits = blocks.map((b) => { const h = hits(b.text); for (const t of h) df.set(t, (df.get(t) || 0) + 1); return h; });
    const titleWords = hits(rec.title);
    const w = (t) => Math.log(1 + blocks.length / (1 + (df.get(t) || 0))) * (titleWords.has(t) ? 0.3 : 1);
    const scoreAt = (i) => { const b = blocks[i]; let s = 0; for (const t of blockHits[i]) s += w(t); if (!/^#\s/.test(b.headLine)) for (const t of hits(b.heading)) if (!blockHits[i].has(t)) s += 0.5 * w(t); return s; };
    const score = (b) => scoreAt(blocks.indexOf(b));
    let best = 0; let bestS = -1;
    blocks.forEach((b, i) => { const s = score(b); if (s > bestS) { bestS = s; best = i; } });
    if (bestS <= 0) return '';
    let lo = best; let hi = best;
    let text = blocks[best].text;
    while (text.length < max) {
      const canUp = lo > 0 && blocks[lo - 1].heading === blocks[best].heading;
      const canDown = hi < blocks.length - 1 && blocks[hi + 1].heading === blocks[best].heading;
      if (!canUp && !canDown) break;
      const up = canUp ? score(blocks[lo - 1]) : -1; const down = canDown ? score(blocks[hi + 1]) : -1;
      if (down >= up && canDown) { if ((text + '\n' + blocks[hi + 1].text).length > max) break; text += '\n' + blocks[++hi].text; }
      else { if ((blocks[lo - 1].text + '\n' + text).length > max) break; text = blocks[--lo].text + '\n' + text; }
    }
    // The heading is shown as the note wrote it (e.g. "### 14:05 · codex · ✓ finished"): headings are often the
    // very format an agent must copy, so rewriting them (Train AI round 3 found "[…]" being copied) teaches it wrong.
    const head = blocks[best].headLine ? blocks[best].headLine + '\n' : '';
    return (head + text).slice(0, max + 80);
  }

  projectStats(slug) {
    const counts = { todo: 0, doing: 0, blocked: 0, done: 0, total: 0 };
    for (const r of this.items.values()) {
      if (r.kind === 'task' && r.meta.project === slug) { counts[r.meta.status] = (counts[r.meta.status] || 0) + 1; counts.total++; }
    }
    counts.notes = [...this.items.values()].filter((r) => r.kind === 'note' && r.meta.project === slug).length;
    counts.progress = counts.total ? Math.round((counts.done / counts.total) * 100) : 0;
    return counts;
  }

  stats() {
    const all = [...this.items.values()];
    const dayAgo = new Date(Date.now() - 864e5).toISOString();
    return {
      projects: all.filter((r) => r.kind === 'project' && r.meta.status === 'active').length,
      openTasks: all.filter((r) => r.kind === 'task' && r.meta.status !== 'done').length,
      doneTasks: all.filter((r) => r.kind === 'task' && r.meta.status === 'done').length,
      notes: all.filter((r) => r.kind === 'note').length,
      mindQueued: all.filter((r) => r.kind === 'mind' && ['queued', 'fetched'].includes(r.meta.status)).length,
      actions24h: this.activity.filter((a) => a.ts >= dayAgo).length,
      agents: [...new Set(this.activity.filter((a) => a.action !== 'connect' && !/^(you|cortex)/.test(a.agent)).map((a) => a.agent))].length,
    };
  }

  graph() {
    const nodes = [];
    const edges = [];
    for (const r of this.items.values()) {
      nodes.push({ id: r.id, kind: r.kind, title: r.title, status: r.meta.status, type: r.meta.type, project: r.meta.project, color: r.meta.color });
      for (const l of r.links || []) edges.push({ source: r.id, target: l, type: 'link' });
      if (r.meta.project && this.items.has('projects/' + r.meta.project)) edges.push({ source: r.id, target: 'projects/' + r.meta.project, type: 'project' });
    }
    return { nodes, edges };
  }

  // ---------- activity ----------
  log(entry) {
    const e = {
      ts: now(),
      agent: String(entry.agent || 'user').slice(0, 80),
      action: String(entry.action || 'note').slice(0, 60),
      summary: require('./redact').redact(String(entry.summary || ''), this.vault).slice(0, 2000),
    };
    if (entry.project) e.project = String(entry.project);
    if (entry.ref) e.ref = String(entry.ref);
    if (entry.device) e.device = String(entry.device).slice(0, 60);
    if (entry.model) e.model = String(entry.model).slice(0, 80);
    fs.mkdirSync(path.dirname(this.actFile), { recursive: true });
    fs.appendFileSync(this.actFile, JSON.stringify(e) + '\n');
    // every agent action on a project also lands in that project's agent journal
    if (e.project && !/^(you|cortex)\b/.test(e.agent) && !/^(run\.|connect|setup|settings)/.test(e.action)) {
      try { require('./journal').line(this.vault, e.project, e.agent, e.summary); } catch { /* never block logging */ }
    }
    this.loadActivity(false);
    return e;
  }

  recentActivity(f = {}) {
    let a = this.activity;
    if (f.agent) a = a.filter((x) => x.agent === f.agent);
    if (f.project) a = a.filter((x) => x.project === f.project);
    return a.slice(-(Number(f.limit) || 50)).reverse();
  }

  // ---------- first-run content ----------
  seed() {
    const p = this.create('project', { title: 'Getting Started', description: 'Learn how Cortex works and connect your first AI agent.', color: '#8b7cf6' });
    this.create('task', { title: 'Connect an AI agent over MCP', project: p.slug, status: 'doing', priority: 'high', tags: ['setup'], body: 'Open the **Agents** tab in the dashboard and copy the config for your tool (Claude Desktop, Claude Code, Cursor, Codex, VS Code...).' });
    this.create('task', { title: 'Write your first memory', project: p.slug, priority: 'medium', body: 'Go to **Memory**, click **New**, and link to another note with `[[Welcome to Cortex]]`.' });
    this.create('task', { title: 'Open the vault folder in Obsidian (optional)', project: p.slug, priority: 'low', tags: ['obsidian'] });
    this.create('task', { title: 'Explore the knowledge graph', project: p.slug, status: 'done', priority: 'low' });
    this.create('note', {
      title: 'Welcome to Cortex', type: 'reference', project: p.slug, tags: ['cortex', 'guide'], pinned: true,
      body: [
        '# Welcome to Cortex',
        '',
        'Cortex is a local **project manager + long-term memory** that both you and your AI agents share.',
        '',
        '## How it works',
        '- Everything is stored as plain Markdown files in your vault folder, so it works with Obsidian too.',
        '- Link notes together with wikilinks like [[Agent Memory Guide]]. Backlinks and the graph update automatically.',
        '- Tag things inline with #tags or in the tags field.',
        '- AI agents connect over **MCP** and can read and write projects, tasks and memories, and log what they did.',
        '',
        '## Next steps',
        '- [ ] Connect an agent from the **Agents** tab',
        '- [ ] Create a project for something you are working on',
        '- [x] Install Cortex',
      ].join('\n'),
    });
    this.create('note', {
      title: 'Agent Memory Guide', type: 'memory', tags: ['cortex', 'agents'],
      body: [
        '# Agent Memory Guide',
        '',
        'Rules agents follow when they use Cortex (also sent to them when they connect):',
        '',
        '1. Call `cortex_start` at the beginning of a session to load projects, open tasks and recent memories.',
        '2. Search memory with `memory_search` before asking the user something you might already know.',
        '3. Save durable knowledge (decisions, preferences, facts, how-tos) with `memory_write`.',
        '4. Keep tasks current with `task_update`, moving them todo → doing → done.',
        '5. Record meaningful work with `activity_log` so humans can see what happened.',
        '',
        'See also [[Welcome to Cortex]].',
      ].join('\n'),
    });
    fs.writeFileSync(path.join(this.vault, '.cortex', 'seeded'), now());
    this.log({ agent: 'cortex', action: 'setup', summary: 'Vault created with a Getting Started project.' });
  }
}

module.exports = { Store, ENUMS, slugify, tokenize, titleBoost, writeFileAtomic, claimLock, withFileLock };
