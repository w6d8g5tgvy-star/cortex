'use strict';
// Central project file storage with version history (checklist sections A and C).
// Reuses SmartSave's Repo: content-addressed, gzip + AES-256-GCM objects, atomic temp->fsync->rename writes, and its
// privacy rules (scan.js: no .env, keys, credential folders, token-looking content). Nothing here competes with it.
// Layout:  <vault>/projectfiles/<project>/objects/..   encrypted chunks (identical chunks stored once)
//          <vault>/projectfiles/<project>/meta.json    encrypted index: per file the list of revisions
//          <vault>/.cortex/projectfiles.key            32-byte key (hex). Lose it and the stored files are unreadable: back it up.
// Crash safety: chunks are written first, meta.json is replaced atomically last. A crash in between leaves orphan
// chunks (harmless, reused by a retry) and the previous revision untouched: the meta never points at missing data.
// A failed write (disk full) cleans up after itself: no temp files, no unused chunks, nothing charged to the quota.
// Big files are split with content-defined chunking so a small edit stores only the changed chunks, not a whole copy.
// Many writers: every read-modify-write of meta.json (put, remove, restore, applyRemote, prune) runs under withFileLock and
// re-reads the index INSIDE the lock, so several processes (server, MCP, runner) never lose each other's revisions.
// Deletes are tombstone revisions (deleted: true) so history, restore and device sync all see them.
// The vault-level file sync never copies this folder (each device has its own key and meta.json); devices converge
// through syncSides/manifest/entries/applyRemote instead (runner <-> main over projectfiles-sync.js).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Repo, newKey, writeAtomic } = require('./smartsave/repo');
const { withFileLock } = require('./store');
const { SECRET_NAME, SECRET_DIRS, secretIn } = require('./smartsave/scan');

// CORTEX_MAX_FILE_MB raises/lowers the per-file cap (default 25 MB)
const DEFAULTS = { maxFileBytes: (Number(process.env.CORTEX_MAX_FILE_MB) > 0 ? Math.min(1024, Number(process.env.CORTEX_MAX_FILE_MB)) : 25) * 1024 * 1024, quotaBytes: 500 * 1024 * 1024 };
const CHUNK = { min: 16 * 1024, mask: 0xffff, max: 256 * 1024 }; // ~64 KB average
const hooks = {}; // test-only fault injection: hooks.afterBlobs() runs after chunks are stored, before the meta commit

function fail(code, msg, extra = {}) {
  const e = new Error(msg); e.code = code;
  e.status = code === 'CONFLICT' ? 409 : (code === 'TOO_LARGE' || code === 'QUOTA') ? 413 : code === 'NOT_FOUND' ? 404 : 400;
  return Object.assign(e, extra);
}
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---------- safety ----------
function checkProject(p) { if (!/^[A-Za-z0-9][\w-]{0,79}$/.test(String(p || ''))) throw fail('BAD_PROJECT', 'Invalid project name'); return p; }
/** Validate a virtual relative path; returns it normalised with forward slashes. */
function checkPath(rel) {
  const r = String(rel == null ? '' : rel);
  if (!r || r.length > 400) throw fail('BAD_PATH', 'Empty or too long path');
  if (r.includes('\0')) throw fail('BAD_PATH', 'Path contains a NUL byte');
  if (/^[\\/]/.test(r) || path.isAbsolute(r) || /^[a-zA-Z]:/.test(r)) throw fail('BAD_PATH', 'Absolute paths and drive letters are not allowed');
  const parts = r.split(/[\\/]/);
  for (const s of parts) {
    if (s === '' || s === '.' || s === '..') throw fail('BAD_PATH', 'Path must not contain empty, "." or ".." parts');
    if (/[:*?"<>|]/.test(s) || /[. ]$/.test(s)) throw fail('BAD_PATH', 'Path contains characters that are not portable to every device');
    if (/^(\.git|\.cortex)$/i.test(s)) throw fail('BAD_PATH', 'Paths into .git and .cortex are not allowed');
    if (SECRET_DIRS.has(s)) throw fail('SECRET', 'Credential folders are never stored');
  }
  const name = parts[parts.length - 1];
  const secret = SECRET_NAME.find(([re]) => re.test(name));
  if (secret) throw fail('SECRET', `This looks like a ${secret[1]}: secrets are never stored`);
  return parts.join('/');
}

// ---------- storage ----------
function dirOf(vault, project) { return path.join(vault, 'projectfiles', checkProject(project)); }
function keyOf(vault) {
  const f = path.join(vault, '.cortex', 'projectfiles.key');
  try { const k = Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex'); if (k.length === 32) return k; } catch { /* create */ }
  const k = newKey(); fs.mkdirSync(path.dirname(f), { recursive: true });
  try { fs.writeFileSync(f, k.toString('hex'), { mode: 0o600, flag: 'wx' }); } catch { return Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex'); } // lost a creation race: use the winner's key
  return k;
}
function open(vault, project) { const dir = dirOf(vault, project); return { repo: new Repo(dir, keyOf(vault)), dir, metaFile: path.join(dir, 'meta.json') }; }
function loadMeta(h) {
  let sealed;
  try { sealed = fs.readFileSync(h.metaFile); } catch (e) { if (e.code === 'ENOENT') return { files: {}, used: 0 }; throw e; }
  return JSON.parse(h.repo.open(sealed).toString('utf8')); // a corrupt/tampered meta throws: never silently treated as empty
}
function saveMeta(h, meta) {
  if (!h.lock.held()) throw fail('BUSY', 'Another Cortex process took over while this one was stalled; nothing was changed, try again');
  writeAtomic(h.metaFile, h.repo.seal(Buffer.from(JSON.stringify(meta))));
}

/** Content-defined chunking (gear hash): an insert early in a file only changes the chunks around it. */
const GEAR = (() => { const t = new Uint32Array(256); let x = 0x9e3779b9; for (let i = 0; i < 256; i++) { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; t[i] = x; } return t; })();
function chunks(buf) {
  if (buf.length <= CHUNK.min) return [buf];
  const out = []; let start = 0; let h = 0;
  for (let i = 0; i < buf.length; i++) {
    h = ((h << 1) + GEAR[buf[i]]) >>> 0;
    const len = i - start + 1;
    if ((len >= CHUNK.min && (h & CHUNK.mask) === 0) || len >= CHUNK.max) { out.push(buf.subarray(start, i + 1)); start = i + 1; h = 0; }
  }
  if (start < buf.length) out.push(buf.subarray(start));
  return out;
}

function current(entry) { return entry && entry.revs[entry.revs.length - 1]; }
const live = (r) => r && !r.deleted;
const revOf = (entry, n) => entry && entry.revs.find((r) => r.revision === Number(n)); // revisions can have gaps after prune()
const lastLive = (entry) => { for (let i = entry.revs.length - 1; i >= 0; i--) if (!entry.revs[i].deleted) return entry.revs[i]; return null; };
/** Run fn holding the project's write lock (one lock file per project, next to meta.json). */
const swept = new Set(); // folders whose leftover temp files were cleaned by this process
const locked = (h, fn) => withFileLock(h.metaFile, (lock) => {
  h.lock = lock;
  if (lock.recovered || !swept.has(h.dir)) { swept.add(h.dir); h.repo.sweepTemps(); } // a crash while writing leaves its lock behind
  return fn();
});

// Files refused for lack of space (project quota or disk), so a sync does not send the whole file again every round.
// In memory only: after a restart a file is tried once more.
const refusals = new Map(); // folder|content hash -> { code, error, need, used, at }
const DISK_FULL = new Set(['ENOSPC', 'EDQUOT']); const RETRY = { diskMs: 10 * 60e3, quotaMs: 3600e3 };
function refuse(h, hash, r) {
  const k = h.dir + '|' + hash; refusals.delete(k); refusals.set(k, { ...r, at: Date.now() });
  if (refusals.size > 2000) refusals.delete(refusals.keys().next().value);
}
/** { content hash: { code, error } } of files that would be refused again now. Room, a bigger quota or time lets them through. */
function refused(vault, project, { limits } = {}) {
  const h = open(vault, project); const out = {}; const mine = [...refusals].filter(([k]) => k.startsWith(h.dir + '|'));
  if (!mine.length) return out;
  const quota = { ...DEFAULTS, ...(limits || {}) }.quotaBytes; const { used } = loadMeta(h);
  for (const [k, r] of mine) {
    const age = Date.now() - r.at;
    const still = r.code === 'QUOTA' ? used + r.need > quota && (used === r.used || age < RETRY.quotaMs) : age < RETRY.diskMs;
    if (still) out[k.slice(h.dir.length + 1)] = { code: r.code, error: r.error }; else refusals.delete(k);
  }
  return out;
}
function readRev(h, rev) {
  const parts = rev.chunks.map((id) => h.repo.get(id)); // each chunk is integrity-checked by Repo.get
  const buf = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  if (buf.length !== rev.size || sha(buf) !== rev.hash) throw fail('CORRUPT', `Stored content of revision ${rev.revision} failed its checksum`);
  return buf;
}

/** Chunks any kept revision uses: exactly what counts towards the quota. */
function referenced(meta) { const ids = new Set(); for (const e of Object.values(meta.files)) for (const r of e.revs) for (const id of r.chunks) ids.add(id); return ids; }
/** Give back the space of a revision that could not be saved. Only chunks this attempt stored and the saved index does not use. */
function undoChunks(h, added) {
  if (!added.length || !h.lock.held()) return;
  let used; try { used = referenced(loadMeta(h)); } catch { return; }
  for (const id of added) if (!used.has(id)) { try { fs.unlinkSync(h.repo.objPath(id)); } catch { /* prune() collects it */ } }
}

/** Write a new revision. Chunks first, meta last (atomic). A failure leaves files, history and quota as they were. */
function commit(h, meta, rel, buf, author, extra, limits) {
  const ids = []; const parts = new Map(); const hash = sha(buf);
  for (const c of chunks(buf)) { const id = h.repo.idOf(c); parts.set(id, c); ids.push(id); }
  const charged = referenced(meta); // not "is it on disk": a chunk left by an interrupted attempt was never charged
  let fresh = 0; for (const [id, c] of parts) if (!charged.has(id)) fresh += c.length; // raw bytes this revision adds
  if (meta.used + fresh > limits.quotaBytes) refuse(h, hash, { code: 'QUOTA', error: `Project storage quota of ${limits.quotaBytes} bytes would be exceeded`, need: fresh, used: meta.used });
  if (meta.used + fresh > limits.quotaBytes) throw fail('QUOTA', `Project storage quota of ${limits.quotaBytes} bytes would be exceeded`, { used: meta.used, quota: limits.quotaBytes });
  const added = []; let revision;
  try {
    for (const c of parts.values()) { const r = h.repo.put(c); if (r.stored) added.push(r.id); h.lock.touch(); }
    if (hooks.afterBlobs) hooks.afterBlobs(); // test hook: a failure at this point
    const entry = meta.files[rel] || (meta.files[rel] = { revs: [] });
    revision = (current(entry) ? current(entry).revision : 0) + 1;
    entry.revs.push({ revision, hash, size: buf.length, chunks: ids, author: author || null, time: new Date().toISOString(), ...extra });
    meta.used += fresh;
    try { saveMeta(h, meta); } catch (e) { entry.revs.pop(); if (!entry.revs.length) delete meta.files[rel]; meta.used -= fresh; throw e; }
  } catch (e) {
    undoChunks(h, added);
    if (DISK_FULL.has(e.code)) refuse(h, hash, { code: e.code, error: 'The disk is full there; tried again in a few minutes' });
    throw e;
  }
  refusals.delete(h.dir + '|' + hash);
  return { revision, path: rel, hash, size: buf.length };
}

// ---------- API ----------
/** Optimistic-concurrency check shared by put and remove. A tombstone counts as "no file" when no baseRevision is given. */
function checkBase(rel, cur, opts) {
  const curRev = cur ? cur.revision : 0;
  if (opts.baseRevision != null) {
    if (Number(opts.baseRevision) !== curRev) throw fail('CONFLICT', `CONFLICT: ${rel} is at revision ${curRev} but your change is based on revision ${opts.baseRevision}`, { path: rel, currentRevision: curRev, baseRevision: Number(opts.baseRevision) });
  } else if (live(cur) && !opts.force) throw fail('CONFLICT', `CONFLICT: ${rel} already exists (revision ${curRev}); pass baseRevision to update it, or force`, { path: rel, currentRevision: curRev, baseRevision: null });
}
/** put on an already-loaded meta; the caller holds the lock and loaded meta inside it. */
function putIn(h, meta, rel, buffer, opts, limits) {
  checkBase(rel, current(meta.files[rel]), opts);
  return commit(h, meta, rel, buffer, opts.author, opts.restoredFrom ? { restoredFrom: opts.restoredFrom } : {}, limits);
}
function put(vault, project, relPath, buffer, opts = {}) {
  const rel = checkPath(relPath);
  if (!Buffer.isBuffer(buffer)) throw fail('BAD_CONTENT', 'Content must be a Buffer');
  const limits = { ...DEFAULTS, ...(opts.limits || {}) };
  if (buffer.length > limits.maxFileBytes) throw fail('TOO_LARGE', `File is larger than the ${limits.maxFileBytes} byte limit`);
  const s = secretIn(buffer); if (s) throw fail('SECRET', `This file contains ${s}; it was not stored. Remove the secret first.`);
  const h = open(vault, project);
  return locked(h, () => putIn(h, loadMeta(h), rel, buffer, opts, limits));
}

/** Tombstone revision: history keeps everything, the file just stops being current. Same concurrency rules as put. */
function removeIn(h, meta, rel, opts) {
  const entry = meta.files[rel]; const cur = current(entry);
  if (!live(cur)) throw fail('NOT_FOUND', `${rel} does not exist`);
  checkBase(rel, cur, opts);
  const rev = { revision: cur.revision + 1, hash: null, size: 0, chunks: [], deleted: true, author: opts.author || null, time: new Date().toISOString() };
  entry.revs.push(rev);
  try { saveMeta(h, meta); } catch (e) { entry.revs.pop(); throw e; }
  return { revision: rev.revision, path: rel, deleted: true };
}
function remove(vault, project, relPath, opts = {}) {
  const rel = checkPath(relPath); const h = open(vault, project);
  return locked(h, () => removeIn(h, loadMeta(h), rel, opts));
}

/** Store a file from disk, refusing links (a link could point at a secret outside the project). */
function putFromDisk(vault, project, relPath, absFile, opts = {}) {
  const st = fs.lstatSync(absFile);
  if (st.isSymbolicLink()) throw fail('BAD_PATH', 'Links are not stored');
  if (!st.isFile()) throw fail('BAD_PATH', 'Not a regular file');
  const limits = { ...DEFAULTS, ...(opts.limits || {}) };
  if (st.size > limits.maxFileBytes) throw fail('TOO_LARGE', `File is larger than the ${limits.maxFileBytes} byte limit`);
  return put(vault, project, relPath, fs.readFileSync(absFile), opts);
}

function getIn(h, meta, rel, revision) {
  const entry = meta.files[rel]; if (!entry) throw fail('NOT_FOUND', `${rel} does not exist`);
  const rev = revision == null ? current(entry) : revOf(entry, revision);
  if (!rev) throw fail('NOT_FOUND', `${rel} has no revision ${revision}`);
  if (rev.deleted) throw fail('NOT_FOUND', revision == null ? `${rel} was deleted (revision ${rev.revision}); older revisions can be restored` : `${rel} revision ${rev.revision} is a deletion`);
  return { path: rel, revision: rev.revision, content: readRev(h, rev), hash: rev.hash, size: rev.size, author: rev.author, time: rev.time, current: rev.revision === current(entry).revision };
}
function get(vault, project, relPath, { revision } = {}) {
  const rel = checkPath(relPath); const h = open(vault, project);
  return getIn(h, loadMeta(h), rel, revision);
}
function history(vault, project, relPath) {
  const rel = checkPath(relPath); const entry = loadMeta(open(vault, project)).files[rel];
  if (!entry) throw fail('NOT_FOUND', `${rel} does not exist`);
  return entry.revs.map((r) => ({ revision: r.revision, author: r.author, time: r.time, size: r.size, hash: r.hash, ...(r.deleted ? { deleted: true } : {}), ...(r.restoredFrom ? { restoredFrom: r.restoredFrom } : {}) })).reverse();
}
/** Restore = a NEW revision holding the old bytes; nothing is rewritten, history stays complete. Also undeletes. */
function restore(vault, project, relPath, revision, opts = {}) {
  const rel = checkPath(relPath); const h = open(vault, project);
  return locked(h, () => {
    const meta = loadMeta(h); const old = getIn(h, meta, rel, revision);
    const cur = current(meta.files[rel]).revision;
    return putIn(h, meta, rel, old.content, { ...opts, baseRevision: opts.baseRevision == null ? cur : opts.baseRevision, restoredFrom: old.revision }, { ...DEFAULTS, ...(opts.limits || {}) });
  });
}
/** Restore asked for by an agent or a person: they must say which version they saw, or a newer edit could be replaced unseen. */
function restoreSeen(vault, project, relPath, revision, opts = {}) {
  const b = opts.baseRevision;
  if (b == null || b === '' || !Number.isInteger(Number(b))) throw fail('BASE_REQUIRED', 'Nothing was restored: base_revision is missing. Look at the history of this file, then restore again with base_revision set to the newest revision you saw there. (On the Team page: reload the page first.)', { path: relPath });
  return restore(vault, project, relPath, revision, opts);
}
/** Current files (deleted ones hidden unless { includeDeleted: true }, then they carry deleted: true and hash null). */
function list(vault, project, { includeDeleted = false } = {}) {
  const meta = loadMeta(open(vault, project));
  return Object.keys(meta.files).sort().map((p) => ({ p, r: current(meta.files[p]) })).filter((x) => includeDeleted || live(x.r))
    .map(({ p, r }) => ({ path: p, revision: r.revision, size: r.size, updated: r.time, author: r.author, hash: r.hash, ...(r.deleted ? { deleted: true } : {}) }));
}
function usage(vault, project) { return { used: loadMeta(open(vault, project)).used, quota: DEFAULTS.quotaBytes }; }

/**
 * Drop revisions that are BOTH older than keepDays AND not among the newest keepRevisions, then delete chunks no
 * revision references any more. Never drops a file's current revision; if a kept tombstone exists, the live revision
 * before it is kept too so a restore inside the window still works. Runs under the lock, so no put is mid-flight and
 * orphan chunks left by a crash are collected as well.
 */
function prune(vault, project, { keepRevisions = 20, keepDays = 30, now = Date.now() } = {}) {
  const h = open(vault, project); const cutoff = now - keepDays * 86400000;
  return locked(h, () => {
    const meta = loadMeta(h); let revisionsRemoved = 0;
    for (const entry of Object.values(meta.files)) {
      const n = entry.revs.length; const win = entry.revs.map((r, i) => i >= n - keepRevisions || Date.parse(r.time) >= cutoff); const keep = win.map((w, i) => w || i === n - 1);
      for (let i = n - 1; i > 0; i--) if (Date.parse(entry.revs[i].time) >= cutoff && entry.revs[i].deleted) { for (let j = i - 1; j >= 0; j--) if (!entry.revs[j].deleted) { keep[j] = true; break; } }
      const kept = entry.revs.filter((r, i) => keep[i]); revisionsRemoved += n - kept.length; entry.revs = kept;
    }
    const used = referenced(meta);
    let bytes = 0; for (const id of used) { bytes += h.repo.get(id).length; h.lock.touch(); } // raw size of what is still stored: keeps the quota honest
    const before = meta.used; meta.used = bytes;
    if (revisionsRemoved || bytes !== before) { try { saveMeta(h, meta); } catch (e) { meta.used = before; throw e; } } // meta first: a crash leaves only orphan chunks
    h.repo.sweepTemps(); let chunksRemoved = 0; let bytesFreed = 0;
    for (const id of h.repo.objectIds()) {
      if (used.has(id)) continue;
      const f = h.repo.objPath(id);
      try { bytesFreed += fs.statSync(f).size; fs.rmSync(f, { force: true }); chunksRemoved++; } catch { /* gone */ }
    }
    return { revisionsRemoved, chunksRemoved, bytesFreed };
  });
}

// ---------- device sync (section C) ----------
/**
 * { path: { revision, hash } } with hash a plain SHA-256 of the content, so devices with different keys can compare.
 * A deleted file is { revision, hash: null, deleted: true }. { history: true } adds `seen`: every hash the file ever had
 * on this device (null = a deletion), which lets diff() tell "they are ahead" from "we both changed" without a saved base.
 */
function manifest(vault, project, { history = false } = {}) {
  const out = {}; const meta = loadMeta(open(vault, project));
  for (const p of Object.keys(meta.files).sort()) {
    const e = meta.files[p]; const r = current(e);
    out[p] = r.deleted ? { revision: r.revision, hash: null, deleted: true } : { revision: r.revision, hash: r.hash };
    if (history) out[p].seen = [...new Set(e.revs.map((x) => x.hash))];
  }
  return out;
}
/**
 * Compare two manifests. `base` (optional) is what both sides last agreed on; with it a one-sided change is
 * recognised and only real two-sided changes are conflicts. Without it, history (`seen`, from manifest({history:true}))
 * is used the same way; with neither, any difference on both sides is a conflict.
 * A deletion is just another version (hash null): delete vs edit is a conflict. A deletion of a file the other
 * side never had is nothing to send.
 * Returns { send: [paths local has newer/only], receive: [...], conflict: [...], same: [...] }.
 */
function diff(local = {}, remote = {}, base = {}) {
  const r = { send: [], receive: [], conflict: [], same: [] };
  for (const p of [...new Set([...Object.keys(local), ...Object.keys(remote)])].sort()) {
    const l = local[p]; const m = remote[p]; const b = base[p];
    if (!l || !m) { const o = l || m; if (o.deleted) r.same.push(p); else (l ? r.send : r.receive).push(p); }
    else if (l.hash === m.hash) r.same.push(p);
    else if (b && b.hash === l.hash) r.receive.push(p);
    else if (b && b.hash === m.hash) r.send.push(p);
    else if (m.seen && m.seen.includes(l.hash)) r.receive.push(p);
    else if (l.seen && l.seen.includes(m.hash)) r.send.push(p);
    else r.conflict.push(p);
  }
  return r;
}
/** Read files out as sync entries { path, hash, baseHash, seen, author, content } (deleted: true, content null for a deletion). */
function entries(vault, project, paths, base = {}) {
  const h = open(vault, project); const meta = loadMeta(h);
  return paths.map((p) => {
    const rel = checkPath(p); const e = meta.files[rel]; if (!e) throw fail('NOT_FOUND', `${rel} does not exist`);
    const r = current(e); const common = { path: rel, baseHash: base[p] ? base[p].hash : null, seen: [...new Set(e.revs.map((x) => x.hash))], author: r.author };
    if (r.deleted) return { ...common, hash: null, deleted: true, content: null };
    const g = getIn(h, meta, rel); return { ...common, hash: g.hash, content: g.content };
  });
}
function conflictName(rel, hash) {
  const i = rel.lastIndexOf('.'); const s = rel.lastIndexOf('/'); const tag = `.conflict-${hash.slice(0, 8)}`;
  return i > s + 1 ? rel.slice(0, i) + tag + rel.slice(i) : rel + tag;
}
/**
 * Apply entries from another device. Idempotent (same hash already present, or a deletion of an absent file = no-op).
 * A change is applied only when the sender built on what we have (entry.baseHash, or our hash is in entry.seen);
 * otherwise local work is never overwritten: a differing edit is kept next to it as "<name>.conflict-<hash8>.<ext>",
 * a remote deletion of a locally edited file is refused, and a remote edit of a locally deleted file brings the file
 * back. Edits always beat deletions, so nothing is lost silently. Every item runs under the project lock.
 */
function applyRemote(vault, project, items, opts = {}) {
  const res = { applied: [], unchanged: [], conflicts: [], rejected: [] };
  for (const e of items || []) {
    try {
      const rel = checkPath(e.path);
      if (!e.deleted && (!Buffer.isBuffer(e.content) || sha(e.content) !== e.hash)) throw fail('CORRUPT', 'Received content does not match its checksum');
      const h = open(vault, project); const author = e.author || opts.author || 'sync';
      const knows = (hash) => e.baseHash === hash || (e.seen || []).includes(hash); // did the sender build on our version?
      locked(h, () => {
        const meta = loadMeta(h); const entry = meta.files[rel]; const cur = current(entry);
        const limits = { ...DEFAULTS, ...(opts.limits || {}) };
        const put2 = (p, buf, base) => putIn(h, meta, p, buf, { ...opts, author, baseRevision: base }, limits);
        if (e.deleted) {
          if (!live(cur)) { res.unchanged.push(rel); return; }
          if (knows(cur.hash)) { const w = removeIn(h, meta, rel, { author, baseRevision: cur.revision }); res.applied.push({ path: rel, revision: w.revision, deleted: true }); return; }
          res.conflicts.push({ path: rel, conflictPath: null, kind: 'edit-vs-delete', localRevision: cur.revision, localHash: cur.hash, remoteHash: null }); return; // keep the local edit
        }
        if (live(cur) && cur.hash === e.hash) { res.unchanged.push(rel); return; }
        if (!cur) { const w = put2(rel, e.content, 0); res.applied.push({ path: rel, revision: w.revision }); return; }
        if (cur.deleted) {
          const prior = lastLive(entry);
          if (prior && prior.hash === e.hash && !(e.seen || []).includes(null)) { res.unchanged.push(rel); return; } // stale copy from a sender that never saw the deletion: it stands
          const w = put2(rel, e.content, cur.revision); res.applied.push({ path: rel, revision: w.revision });
          if (prior && knows(prior.hash)) res.conflicts.push({ path: rel, conflictPath: null, kind: 'delete-vs-edit', localRevision: cur.revision, localHash: null, remoteHash: e.hash, resolved: 'edited file kept' });
          return;
        }
        if (knows(cur.hash)) { const w = put2(rel, e.content, cur.revision); res.applied.push({ path: rel, revision: w.revision }); return; }
        const cp = conflictName(rel, e.hash); const cc = current(meta.files[cp]);
        if (!live(cc) || cc.hash !== e.hash) put2(cp, e.content, cc ? cc.revision : 0);
        res.conflicts.push({ path: rel, conflictPath: cp, kind: 'edit-vs-edit', localRevision: cur.revision, localHash: cur.hash, remoteHash: e.hash });
      });
    } catch (err) { res.rejected.push({ path: e && e.path, code: err.code, error: err.message }); }
  }
  return res;
}

/** A sync side backed by a vault in this process. Other transports (projectfiles-sync.remoteSide) offer the same methods; any may return promises. */
function localSide(vault) {
  return {
    manifest: (project, o) => manifest(vault, project, o),
    entries: (project, paths) => entries(vault, project, paths),
    apply: (project, items, o) => applyRemote(vault, project, items, o),
    get: (project, p) => get(vault, project, p),
    put: (project, p, buf, o) => put(vault, project, p, buf, o),
    list: (project, o) => list(vault, project, o),
    refused: (project, o) => refused(vault, project, o),
  };
}
/**
 * Converge two devices' copies of one project through side adapters (see localSide). One-sided changes and deletions
 * are copied; two-sided ones are resolved the same way on BOTH sides so the next round finds nothing to do:
 *   edit vs edit    -> the larger hash becomes the file on both devices, the other version is kept on both as
 *                      "<name>.conflict-<hash8>.<ext>"
 *   delete vs edit  -> the edit wins on both devices (never a silent loss)
 * Each device re-encrypts with its OWN key, so keys may differ. Entries hold plaintext: that is only acceptable
 * because the sides are trusted by the caller; a network side must be encrypted (the runner/hub channel is) and
 * authenticated before it carries manifest/entries/apply payloads.
 * Returns { sent, received, conflicts: [{ path, kind, conflictPath?, winner? }], rejected }.
 */
async function syncSides(A, B, project, opts = {}) {
  const mA = await A.manifest(project, { history: true }); const mB = await B.manifest(project, { history: true });
  const d = diff(mA, mB); const out = { sent: [], received: [], conflicts: [], rejected: [] };
  const o = { author: opts.author || 'sync', limits: opts.limits };
  const BATCH = 5; // small batches keep each request body well under the server's JSON limit
  // What each side has no room for (an older main Cortex does not say): reported, but not read or sent again.
  const full = new Map(); for (const v of [A, B]) full.set(v, (v.refused && await v.refused(project, o)) || {});
  const noRoom = (to, hash) => (hash && Object.hasOwn(full.get(to), hash) ? full.get(to)[hash] : null);
  const flow = async (from, to, all, bucket) => {
    const paths = all.filter((p) => { const r = noRoom(to, (from === A ? mA : mB)[p].hash); if (r) out.rejected.push({ path: p, ...r }); return !r; });
    for (let i = 0; i < paths.length; i += BATCH) {
      const r = await to.apply(project, await from.entries(project, paths.slice(i, i + BATCH)), o);
      bucket.push(...r.applied.map((a) => a.path)); out.rejected.push(...r.rejected);
    }
  };
  await flow(A, B, d.send, out.sent); await flow(B, A, d.receive, out.received);
  const settle = async (p) => {
    const a = mA[p]; const b = mB[p];
    if (a.deleted || b.deleted) { // edit beats delete: copy the live version over the deleted one
      const [from, to, bucket] = a.deleted ? [B, A, out.received] : [A, B, out.sent];
      const nr = noRoom(to, (from === A ? a : b).hash); if (nr) { out.rejected.push({ path: p, ...nr }); return; }
      const r = await to.apply(project, await from.entries(project, [p]), o); bucket.push(...r.applied.map((x) => x.path)); out.rejected.push(...r.rejected);
      out.conflicts.push({ path: p, kind: 'delete-vs-edit', winner: 'edit' }); return;
    }
    const aWins = a.hash > b.hash; const [win, lose] = aWins ? [A, B] : [B, A];
    const nr = noRoom(win, aWins ? b.hash : a.hash) || noRoom(lose, aWins ? a.hash : b.hash); if (nr) { out.rejected.push({ path: p, ...nr }); return; }
    const wc = (await win.get(project, p)).content; const lg = await lose.get(project, p); const lh = lg.hash;
    const cp = conflictName(p, lh);
    // The losing version is kept under its new name on both sides first: if anything fails here, nothing was replaced yet.
    for (const v of [win, lose]) { const c = (await v.list(project, { includeDeleted: true })).find((f) => f.path === cp); if (!c || c.deleted || c.hash !== lh) await v.put(project, cp, lg.content, { ...o, baseRevision: c ? c.revision : 0 }); }
    await lose.put(project, p, wc, { ...o, baseRevision: lg.revision });
    (aWins ? out.sent : out.received).push(p);
    out.conflicts.push({ path: p, kind: 'edit-vs-edit', conflictPath: cp, winner: aWins ? 'A' : 'B' });
  };
  for (const p of d.conflict) { // one that is refused is reported and tried again next time; the others go on
    try { await settle(p); } catch (e) { if (!e.status || e.status === 401) throw e; out.rejected.push({ path: p, code: e.code, error: e.message }); }
  }
  return out;
}
/** Converge two vaults reachable from this process (async since syncSides is). */
const syncPair = (vaultA, vaultB, project, opts) => syncSides(localSide(vaultA), localSide(vaultB), project, opts);

module.exports = { put, putFromDisk, get, history, restore, restoreSeen, remove, prune, syncPair, syncSides, localSide, list, usage, manifest, diff, entries, applyRemote, refused, checkPath, checkProject, DEFAULTS, RETRY, hooks, chunks };
