'use strict';
// Isolated workspaces per agent/task: a git worktree on its own branch (or, for a folder that is not a
// git repo, a versioned copy), with file-scope leases so two agents don't edit the same files, and a
// reviewed integration step that never overwrites anybody's work: conflicts abort and leave the target as it was.
// No dependencies. Everything outside the repo lives in <repoDir>/../.cortex-workspaces/<repo-name>/.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const DEFAULT_LEASE_MS = 2 * 60 * 60 * 1000;
const SKIP = new Set(['.git', 'node_modules', '.cortex-workspaces']);
let clock = () => Date.now();
// WHY injectable: lease expiry must be testable without sleeping for two hours.
function setClock(fn) { clock = typeof fn === 'function' ? fn : () => Date.now(); }

// ---- git helper: always an argument array + explicit cwd, never a shell string ----
function git(cwd, args, { allowFail = false, env } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout || '').trim()}`);
  return { status: r.status, out: r.stdout || '', err: r.stderr || '' };
}
const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const same = (a, b) => real(a).toLowerCase() === real(b).toLowerCase();

function isGitRoot(dir) {
  const r = git(dir, ['rev-parse', '--show-toplevel'], { allowFail: true });
  return r.status === 0 && same(r.out.trim(), dir);
}
// A merge commit needs an identity; only fill one in when the repo has none, so we never override the user's.
function identityEnv(dir) {
  if (git(dir, ['config', 'user.email'], { allowFail: true }).out.trim()) return {};
  return { GIT_AUTHOR_NAME: 'Cortex', GIT_AUTHOR_EMAIL: 'cortex@localhost', GIT_COMMITTER_NAME: 'Cortex', GIT_COMMITTER_EMAIL: 'cortex@localhost' };
}
const currentBranch = (dir) => git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).out.trim();

// ---- registry (atomic write: temp file + rename) ----
function regPaths(repoDir) {
  const root = path.resolve(repoDir);
  const base = path.join(path.dirname(root), '.cortex-workspaces', path.basename(root));
  return { base, file: path.join(base, 'registry.json') };
}
function load(repoDir) {
  const { file } = regPaths(repoDir);
  try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); if (Array.isArray(d.workspaces)) return d; } catch { /* first use or corrupt: start fresh */ }
  return { workspaces: [] };
}
function save(repoDir, data) {
  const { base, file } = regPaths(repoDir);
  fs.mkdirSync(base, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}
const findEntry = (data, h) => { const id = typeof h === 'string' ? h : h && h.id; return data.workspaces.find((w) => w.id === id); };
const isActive = (w) => w.leaseExpires > clock();
// Read-modify-write of the registry under a cross-process lock: two agents opening workspaces at the same moment must
// not both pass the scope check, and an integrate/close must not overwrite an entry another process just added.
function locked(repoDir, fn) { const { withFileLock } = require('./store'); return withFileLock(regPaths(repoDir).file, fn, { timeoutMs: 60000, staleMs: 120000 }); }
function mutate(repoDir, id, fn) { return locked(repoDir, () => { const d = load(repoDir); const w = d.workspaces.find((x) => x.id === id); if (w) fn(w, d); save(repoDir, d); return w; }); }
function mustFind(repoDir, handle) {
  const data = load(repoDir);
  const w = findEntry(data, handle);
  if (!w) throw new Error('unknown workspace (already closed?)');
  return { data, w };
}
const pub = (w) => ({ ...w, active: isActive(w) });

// ---- scopes: paths, dirs, or simple globs (* within a folder, ** across folders) ----
const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
function toRegex(pat) {
  const esc = norm(pat).replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '.*');
  return new RegExp(`^${esc}(/.*)?$`); // a plain path also claims everything under it when it is a folder
}
const inScope = (file, scope) => scope.some((p) => toRegex(p).test(norm(file)));
// Conservative overlap: compare the literal part before the first wildcard. A false "overlap" only costs a retry;
// a missed one would let two agents edit the same file.
function scopesOverlap(a, b) {
  for (const x of a.map(norm)) for (const y of b.map(norm)) {
    const px = x.split('*')[0], py = y.split('*')[0];
    const wx = x.includes('*'), wy = y.includes('*');
    if (!wx && !wy) { if (x === y || x.startsWith(y + '/') || y.startsWith(x + '/')) return true; continue; }
    if (px.startsWith(py) || py.startsWith(px)) return true;
  }
  return false;
}

const slug = (s, n) => String(s || '').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, n) || 'x';

// ---- copy mode helpers ----
function walk(dir, rel = '', out = []) {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) walk(dir, r, out); else if (e.isFile()) out.push(r);
  }
  return out;
}
const hashFile = (p) => { try { return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } };
function copyChanges(w) {
  const now = {};
  for (const f of walk(w.path)) now[f] = hashFile(path.join(w.path, f));
  const files = [];
  for (const f of Object.keys(now)) {
    if (!(f in w.baseHashes)) files.push({ file: f, status: 'added' });
    else if (w.baseHashes[f] !== now[f]) files.push({ file: f, status: 'modified' });
  }
  for (const f of Object.keys(w.baseHashes)) if (!(f in now)) files.push({ file: f, status: 'deleted' });
  return files;
}

function gitChanges(w) {
  const files = [];
  const tracked = git(w.path, ['diff', '--name-status', '-z', '--no-renames', w.base]).out.split('\0').filter(Boolean);
  for (let i = 0; i + 1 < tracked.length; i += 2) files.push({ file: tracked[i + 1], status: { A: 'added', M: 'modified', D: 'deleted' }[tracked[i][0]] || 'modified' });
  for (const f of git(w.path, ['ls-files', '--others', '--exclude-standard', '-z']).out.split('\0').filter(Boolean)) files.push({ file: f, status: 'added' });
  return files;
}
const dirtyFiles = (w) => git(w.path, ['status', '--porcelain', '-z']).out.split('\0').filter(Boolean).map((l) => l.slice(3));

// ---- API ----
function open(repoDir, opts = {}) {
  if (!opts.taskId) throw new Error('taskId required');
  repoDir = path.resolve(repoDir);
  if (!fs.existsSync(repoDir)) throw new Error(`no such folder: ${repoDir}`);
  return locked(repoDir, () => openLocked(repoDir, opts));
}
function openLocked(repoDir, { taskId, agent, session, files = [], leaseMs = DEFAULT_LEASE_MS, fromRef } = {}) {
  const scope = [].concat(files).map(norm);
  const data = load(repoDir);
  const now = clock();
  const sess = slug(session || 'main', 8);

  // Same task + session: hand back the same workspace (idempotent) and refresh its lease.
  const again = data.workspaces.find((w) => w.taskId === String(taskId) && w.session === sess && fs.existsSync(w.path));
  if (again) { again.leaseExpires = now + leaseMs; save(repoDir, data); return pub(again); }

  for (const o of data.workspaces) {
    if (o.taskId !== String(taskId) && isActive(o) && scope.length && scopesOverlap(scope, o.files)) {
      throw new Error(`file scope overlaps workspace ${o.branch} owned by ${o.agent || 'unknown agent'} (task ${o.taskId}, lease until ${new Date(o.leaseExpires).toISOString()}); scope: ${o.files.join(', ')}`);
    }
  }

  const branch = `cortex/${slug(taskId, 40)}-${sess}`;
  const wsPath = path.join(regPaths(repoDir).base, ...branch.split('/'));
  const entry = { id: crypto.randomBytes(6).toString('hex'), mode: 'git', repoDir, branch, path: wsPath, taskId: String(taskId), agent: agent || null, session: sess, files: scope, created: new Date(now).toISOString(), leaseExpires: now + leaseMs };
  fs.mkdirSync(path.dirname(wsPath), { recursive: true });
  if (isGitRoot(repoDir)) {
    // fromRef: start from another branch (a goal plan's step builds on the previous step's verified branch)
    if (fromRef && !/^[\w./-]{1,200}$/.test(fromRef)) throw new Error('bad fromRef');
    entry.base = git(repoDir, ['rev-parse', '--verify', (fromRef || 'HEAD') + '^{commit}']).out.trim();
    entry.target = currentBranch(repoDir);
    const exists = git(repoDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true }).status === 0;
    git(repoDir, exists ? ['worktree', 'add', wsPath, branch] : ['worktree', 'add', '-b', branch, wsPath, entry.base]);
    if (exists) entry.base = git(repoDir, ['merge-base', entry.target, branch]).out.trim() || entry.base;
  } else {
    entry.mode = 'copy';
    entry.baseHashes = {};
    for (const f of walk(repoDir)) {
      const dst = path.join(wsPath, f);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(repoDir, f), dst);
      entry.baseHashes[f] = hashFile(dst);
    }
    fs.mkdirSync(wsPath, { recursive: true });
  }
  data.workspaces.push(entry);
  save(repoDir, data);
  return pub(entry);
}

function renew(repoDir, handle, { leaseMs = DEFAULT_LEASE_MS } = {}) {
  const { w } = mustFind(repoDir, handle);
  return pub(mutate(repoDir, w.id, (x) => { x.leaseExpires = clock() + leaseMs; }));
}

function changes(handle) {
  const { w } = mustFind(handle.repoDir, handle);
  const list = w.mode === 'copy' ? copyChanges(w) : gitChanges(w);
  const outside = w.files.length ? list.filter((c) => !inScope(c.file, w.files)).map((c) => c.file) : [];
  const by = (s) => list.filter((c) => c.status === s).map((c) => c.file);
  return { files: list, added: by('added'), modified: by('modified'), deleted: by('deleted'), outsideScope: outside.length > 0, outside, uncommitted: w.mode === 'git' ? dirtyFiles(w) : [] };
}

function runCallback(runTests, w) {
  if (!runTests) return null;
  try {
    const r = runTests(w.path);
    if (r === false || (r && typeof r === 'object' && r.ok === false)) return { ok: false, error: 'tests failed, not integrated', tests: r };
  } catch (e) { return { ok: false, error: `tests failed, not integrated: ${e.message}` }; }
  return null;
}

function integrate(repoDir, handle, { target, runTests } = {}) {
  repoDir = path.resolve(repoDir);
  const { data, w } = mustFind(repoDir, handle);
  if (w.mode === 'copy') return integrateCopy(repoDir, data, w, runTests);

  const dirty = dirtyFiles(w);
  if (dirty.length) return { ok: false, error: 'workspace has uncommitted changes; commit them first', uncommitted: dirty };
  const failed = runCallback(runTests, w);
  if (failed) return failed;

  target = target || w.target || currentBranch(repoDir);
  if (git(repoDir, ['status', '--porcelain', '--untracked-files=no']).out.trim()) return { ok: false, error: `target checkout ${repoDir} has uncommitted changes; refusing to merge into it` };
  if (currentBranch(repoDir) !== target) git(repoDir, ['checkout', target]);
  const before = git(repoDir, ['rev-parse', 'HEAD']).out.trim();
  if (git(repoDir, ['rev-list', '--count', `${target}..${w.branch}`]).out.trim() === '0') return { ok: true, merged: false, head: before, note: 'nothing to integrate' };

  const m = git(repoDir, ['merge', '--no-ff', '--no-edit', '-m', `Integrate ${w.branch} (task ${w.taskId})`, w.branch], { allowFail: true, env: identityEnv(repoDir) });
  if (m.status !== 0) {
    const conflicts = git(repoDir, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true }).out.split('\n').map((s) => s.trim()).filter(Boolean);
    git(repoDir, ['merge', '--abort'], { allowFail: true });
    // Belt and braces: if abort somehow left HEAD moved, put it back rather than leave a half-merge.
    if (git(repoDir, ['rev-parse', 'HEAD']).out.trim() !== before) git(repoDir, ['reset', '--hard', before]);
    return { ok: false, conflicts, error: conflicts.length ? 'merge conflict; target left untouched' : `merge failed: ${(m.err || m.out).trim()}`, head: before };
  }
  mutate(repoDir, w.id, (x) => { x.target = target; });
  return { ok: true, merged: true, head: git(repoDir, ['rev-parse', 'HEAD']).out.trim(), previous: before };
}

function integrateCopy(repoDir, data, w, runTests) {
  const failed = runCallback(runTests, w);
  if (failed) return failed;
  const list = copyChanges(w);
  const conflicts = [];
  for (const c of list) {
    const t = path.join(repoDir, c.file), th = hashFile(t), wh = hashFile(path.join(w.path, c.file)), bh = w.baseHashes[c.file];
    const bad = c.status === 'added' ? th !== null && th !== wh : th !== bh && th !== null && th !== wh; // identical result on both sides is not a conflict
    if (bad) conflicts.push({ file: c.file, target: t, workspace: path.join(w.path, c.file) });
  }
  // All or nothing: one conflict and the target is not touched at all.
  if (conflicts.length) return { ok: false, error: 'files changed in both places; nothing copied', conflicts: conflicts.map((c) => c.file), conflictPaths: conflicts };
  for (const c of list) {
    const t = path.join(repoDir, c.file);
    if (c.status === 'deleted') fs.rmSync(t, { force: true });
    else { fs.mkdirSync(path.dirname(t), { recursive: true }); fs.copyFileSync(path.join(w.path, c.file), t); }
  }
  const hashes = {};
  for (const f of walk(w.path)) hashes[f] = hashFile(path.join(w.path, f));
  mutate(repoDir, w.id, (x) => { x.baseHashes = hashes; });
  return { ok: true, merged: list.length > 0, files: list };
}

function close(repoDir, handle, { removeBranch = false, force = false } = {}) {
  repoDir = path.resolve(repoDir);
  const { data, w } = mustFind(repoDir, handle);
  const drop = () => locked(repoDir, () => { const d = load(repoDir); d.workspaces = d.workspaces.filter((x) => x.id !== w.id); save(repoDir, d); });
  if (w.mode === 'copy') {
    const pending = copyChanges(w);
    if (pending.length && !force) return { ok: false, error: 'workspace has changes that were not integrated', changes: pending.map((c) => c.file) };
    fs.rmSync(w.path, { recursive: true, force: true });
    drop();
    return { ok: true };
  }
  const dirty = fs.existsSync(w.path) ? dirtyFiles(w) : [];
  const target = w.target || currentBranch(repoDir);
  const ahead = Number(git(repoDir, ['rev-list', '--count', `${target}..${w.branch}`], { allowFail: true }).out.trim() || 0);
  if ((dirty.length || ahead) && !force) return { ok: false, error: 'workspace has unintegrated commits or uncommitted changes (use force to discard)', uncommitted: dirty, ahead };
  if (fs.existsSync(w.path)) git(repoDir, ['worktree', 'remove', '--force', w.path], { allowFail: true });
  fs.rmSync(w.path, { recursive: true, force: true });
  git(repoDir, ['worktree', 'prune']);
  if (removeBranch) git(repoDir, ['branch', force ? '-D' : '-d', w.branch], { allowFail: true });
  drop();
  return { ok: true, branchRemoved: !!removeBranch };
}

function list(repoDir) {
  repoDir = path.resolve(repoDir);
  return load(repoDir).workspaces.map((w) => {
    const o = pub(w);
    o.leaseExpiresAt = new Date(w.leaseExpires).toISOString();
    if (w.mode === 'git') {
      const lr = git(repoDir, ['rev-list', '--left-right', '--count', `${w.target || currentBranch(repoDir)}...${w.branch}`], { allowFail: true }).out.trim().split(/\s+/);
      o.behind = Number(lr[0]) || 0; o.ahead = Number(lr[1]) || 0;
    } else { o.ahead = copyChanges(w).length; o.behind = 0; }
    return o;
  });
}

module.exports = { open, renew, changes, integrate, close, list, setClock, scopesOverlap, inScope, DEFAULT_LEASE_MS };
