'use strict';
// Central project file storage with version history (checklist sections A and C).
// Reuses SmartSave's Repo: content-addressed, gzip + AES-256-GCM objects, atomic temp->fsync->rename writes, and its
// privacy rules (scan.js: no .env, keys, credential folders, token-looking content). Nothing here competes with it.
// Layout:  <vault>/projectfiles/<project>/objects/..   encrypted chunks (identical chunks stored once)
//          <vault>/projectfiles/<project>/meta.json    encrypted index: per file the list of revisions
//          <vault>/.cortex/projectfiles.key            32-byte key (hex). Lose it and the stored files are unreadable: back it up.
// Crash safety: chunks are written first, meta.json is replaced atomically last. A crash in between leaves orphan
// chunks (harmless, reused by a retry) and the previous revision untouched: the meta never points at missing data.
// Big files are split with content-defined chunking so a small edit stores only the changed chunks, not a whole copy.
// Not safe for two PROCESSES writing the same project at once (single-writer: the Cortex server).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Repo, newKey, writeAtomic } = require('./smartsave/repo');
const { SECRET_NAME, SECRET_DIRS, secretIn } = require('./smartsave/scan');

const DEFAULTS = { maxFileBytes: 25 * 1024 * 1024, quotaBytes: 500 * 1024 * 1024 };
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
function saveMeta(h, meta) { writeAtomic(h.metaFile, h.repo.seal(Buffer.from(JSON.stringify(meta)))); }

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
function readRev(h, rev) {
  const parts = rev.chunks.map((id) => h.repo.get(id)); // each chunk is integrity-checked by Repo.get
  const buf = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  if (buf.length !== rev.size || sha(buf) !== rev.hash) throw fail('CORRUPT', `Stored content of revision ${rev.revision} failed its checksum`);
  return buf;
}

/** Write a new revision. Chunks first, meta last (atomic). */
function commit(h, meta, rel, buf, author, extra, limits) {
  const cs = chunks(buf); const ids = []; const seen = new Set();
  let fresh = 0; // raw bytes this revision adds (chunks not already stored)
  for (const c of cs) { const id = h.repo.idOf(c); if (!seen.has(id) && !h.repo.has(id)) fresh += c.length; seen.add(id); ids.push(id); }
  if (meta.used + fresh > limits.quotaBytes) throw fail('QUOTA', `Project storage quota of ${limits.quotaBytes} bytes would be exceeded`, { used: meta.used, quota: limits.quotaBytes });
  for (const c of cs) h.repo.put(c);
  for (const id of ids) if (!h.repo.has(id)) throw fail('CORRUPT', 'A stored chunk could not be read back');
  if (hooks.afterBlobs) hooks.afterBlobs(); // test hook: simulated crash point
  const hash = sha(buf);
  const entry = meta.files[rel] || (meta.files[rel] = { revs: [] });
  const revision = entry.revs.length + 1;
  entry.revs.push({ revision, hash, size: buf.length, chunks: ids, author: author || null, time: new Date().toISOString(), ...extra });
  meta.used += fresh;
  try { saveMeta(h, meta); } catch (e) { entry.revs.pop(); if (!entry.revs.length) delete meta.files[rel]; meta.used -= fresh; throw e; }
  return { revision, path: rel, hash, size: buf.length };
}

// ---------- API ----------
function put(vault, project, relPath, buffer, opts = {}) {
  const rel = checkPath(relPath);
  if (!Buffer.isBuffer(buffer)) throw fail('BAD_CONTENT', 'Content must be a Buffer');
  const limits = { ...DEFAULTS, ...(opts.limits || {}) };
  if (buffer.length > limits.maxFileBytes) throw fail('TOO_LARGE', `File is larger than the ${limits.maxFileBytes} byte limit`);
  const s = secretIn(buffer); if (s) throw fail('SECRET', `This file contains ${s}; it was not stored. Remove the secret first.`);
  const h = open(vault, project); const meta = loadMeta(h);
  const cur = current(meta.files[rel]); const curRev = cur ? cur.revision : 0;
  if (opts.baseRevision != null) {
    if (Number(opts.baseRevision) !== curRev) throw fail('CONFLICT', `CONFLICT: ${rel} is at revision ${curRev} but your change is based on revision ${opts.baseRevision}`, { path: rel, currentRevision: curRev, baseRevision: Number(opts.baseRevision) });
  } else if (cur && !opts.force) throw fail('CONFLICT', `CONFLICT: ${rel} already exists (revision ${curRev}); pass baseRevision to update it, or force`, { path: rel, currentRevision: curRev, baseRevision: null });
  return commit(h, meta, rel, buffer, opts.author, opts.restoredFrom ? { restoredFrom: opts.restoredFrom } : {}, limits);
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

function get(vault, project, relPath, { revision } = {}) {
  const rel = checkPath(relPath); const h = open(vault, project); const meta = loadMeta(h);
  const entry = meta.files[rel]; if (!entry) throw fail('NOT_FOUND', `${rel} does not exist`);
  const rev = revision == null ? current(entry) : entry.revs[Number(revision) - 1];
  if (!rev) throw fail('NOT_FOUND', `${rel} has no revision ${revision}`);
  return { path: rel, revision: rev.revision, content: readRev(h, rev), hash: rev.hash, size: rev.size, author: rev.author, time: rev.time, current: rev.revision === entry.revs.length };
}
function history(vault, project, relPath) {
  const rel = checkPath(relPath); const entry = loadMeta(open(vault, project)).files[rel];
  if (!entry) throw fail('NOT_FOUND', `${rel} does not exist`);
  return entry.revs.map((r) => ({ revision: r.revision, author: r.author, time: r.time, size: r.size, hash: r.hash, ...(r.restoredFrom ? { restoredFrom: r.restoredFrom } : {}) })).reverse();
}
/** Restore = a NEW revision holding the old bytes; nothing is rewritten, history stays complete. */
function restore(vault, project, relPath, revision, opts = {}) {
  const old = get(vault, project, relPath, { revision });
  const cur = history(vault, project, relPath)[0].revision;
  return put(vault, project, relPath, old.content, { ...opts, baseRevision: opts.baseRevision == null ? cur : opts.baseRevision, restoredFrom: old.revision });
}
function list(vault, project) {
  const meta = loadMeta(open(vault, project));
  return Object.keys(meta.files).sort().map((p) => { const r = current(meta.files[p]); return { path: p, revision: r.revision, size: r.size, updated: r.time, author: r.author, hash: r.hash }; });
}
function usage(vault, project) { return { used: loadMeta(open(vault, project)).used, quota: DEFAULTS.quotaBytes }; }

// ---------- device sync (section C) ----------
/** { path: { revision, hash } }: hash is a plain SHA-256 of the content so different devices (different keys) can compare. */
function manifest(vault, project) {
  const out = {}; for (const f of list(vault, project)) out[f.path] = { revision: f.revision, hash: f.hash }; return out;
}
/**
 * Compare two manifests. `base` (optional) is what both sides last agreed on; with it a one-sided change is
 * recognised and only real two-sided changes are conflicts. Without it, any difference on both sides is a conflict.
 * Returns { send: [paths local has newer/only], receive: [...], conflict: [...], same: [...] }.
 */
function diff(local = {}, remote = {}, base = {}) {
  const r = { send: [], receive: [], conflict: [], same: [] };
  for (const p of [...new Set([...Object.keys(local), ...Object.keys(remote)])].sort()) {
    const l = local[p]; const m = remote[p]; const b = base[p];
    if (l && !m) r.send.push(p);
    else if (!l && m) r.receive.push(p);
    else if (l.hash === m.hash) r.same.push(p);
    else if (b && b.hash === l.hash) r.receive.push(p);
    else if (b && b.hash === m.hash) r.send.push(p);
    else r.conflict.push(p);
  }
  return r;
}
/** Read files out as sync entries { path, hash, baseHash, author, content } for sending to another device. */
function entries(vault, project, paths, base = {}) {
  return paths.map((p) => { const g = get(vault, project, p); return { path: g.path, hash: g.hash, baseHash: base[p] ? base[p].hash : null, author: g.author, content: g.content }; });
}
function conflictName(rel, hash) {
  const i = rel.lastIndexOf('.'); const s = rel.lastIndexOf('/'); const tag = `.conflict-${hash.slice(0, 8)}`;
  return i > s + 1 ? rel.slice(0, i) + tag + rel.slice(i) : rel + tag;
}
/**
 * Apply entries from another device. Idempotent (same hash already present = no-op). A fast-forward is applied only
 * when the local file is still exactly what the sender based its change on (entry.baseHash); otherwise local
 * work is never overwritten: the remote version is kept next to it as "<name>.conflict-<hash8>.<ext>" and reported.
 */
function applyRemote(vault, project, items, opts = {}) {
  const res = { applied: [], unchanged: [], conflicts: [], rejected: [] };
  for (const e of items || []) {
    try {
      const rel = checkPath(e.path);
      if (!Buffer.isBuffer(e.content) || sha(e.content) !== e.hash) throw fail('CORRUPT', 'Received content does not match its checksum');
      const meta = loadMeta(open(vault, project)); const cur = current(meta.files[rel]);
      if (cur && cur.hash === e.hash) { res.unchanged.push(rel); continue; }
      const author = e.author || opts.author || 'sync';
      if (!cur || (e.baseHash && cur.hash === e.baseHash)) {
        const w = put(vault, project, rel, e.content, { ...opts, author, baseRevision: cur ? cur.revision : 0 });
        res.applied.push({ path: rel, revision: w.revision }); continue;
      }
      const cp = conflictName(rel, e.hash); const cc = current(meta.files[cp]);
      if (!cc || cc.hash !== e.hash) put(vault, project, cp, e.content, { ...opts, author, baseRevision: cc ? cc.revision : 0 });
      res.conflicts.push({ path: rel, conflictPath: cp, localRevision: cur.revision, localHash: cur.hash, remoteHash: e.hash });
    } catch (err) { res.rejected.push({ path: e && e.path, code: err.code, error: err.message }); }
  }
  return res;
}

module.exports = { put, putFromDisk, get, history, restore, list, usage, manifest, diff, entries, applyRemote, checkPath, DEFAULTS, hooks, chunks };
