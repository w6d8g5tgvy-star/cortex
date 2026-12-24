'use strict';
// Project-file sync between a paired computer (runner) and the main Cortex: thin HTTP wrapper around projectfiles.js.
// Server side: handleRunner() answers /api/runner/projectfiles/*; client side: remoteSide() is the adapter projectfiles.syncSides
// drives. Why plaintext entries are acceptable here: this rides the device-token authenticated runner channel (HTTPS when
// remote), and each device re-encrypts with its OWN key, so nothing about either meta.json or key ever travels.
// Every path, secret and size rule is projectfiles' own (checkPath/put/applyRemote): client input is never trusted.
const pf = require('./projectfiles');
const b64 = (buf) => (buf == null ? null : Buffer.from(buf).toString('base64'));
const unb64 = (s) => { if (typeof s !== 'string') throw Object.assign(new Error('Content must be base64'), { code: 'BAD_CONTENT', status: 400 }); return Buffer.from(s, 'base64'); };
const cleanOpts = (o = {}) => ({ author: typeof o.author === 'string' ? o.author.slice(0, 80) : undefined, baseRevision: o.baseRevision == null ? undefined : Number(o.baseRevision) }); // limits/force are never taken from the wire

const sha = (buf) => require('crypto').createHash('sha256').update(buf).digest('hex');

// One request body is capped (16 MB in server.js), so a bigger file travels in parts and the rest in batches by size.
// Parts wait in memory only: project files are encrypted on disk, and a half-sent file must not be readable there.
const LIM = {
  part: 2 * 1024 * 1024, // raw bytes per part; the main Cortex tells the sender, so this can change between versions
  batch: 8 * 1024 * 1024, // raw bytes per apply request (base64 adds a third)
  single: 12 * 1024 * 1024 - 64 * 1024, // the most an older main Cortex takes in one request: 12 MiB is 16 MiB as base64, less room for names and history
  ttlMs: 10 * 60 * 1000, // an upload nobody continues is dropped
  stageBytes: Math.max(64 * 1024 * 1024, 2 * pf.DEFAULTS.maxFileBytes), // all unfinished uploads together
};
const staged = new Map(); // device|project|hash -> { size, parts: [], bytes, at }
const stageKey = (device, project, hash) => `${device || ''}|${project}|${hash}`;
let sweep = null;
function stageClean() {
  for (const [k, s] of staged) if (Date.now() - s.at >= LIM.ttlMs) staged.delete(k);
  if (staged.size && !sweep) { sweep = setTimeout(() => { sweep = null; stageClean(); }, Math.max(20, LIM.ttlMs / 2)); sweep.unref(); }
}
const bad = (msg, code = 'BAD_CONTENT', status = 400) => Object.assign(new Error(msg), { code, status });
/** Store one part. Sending the same part again is harmless. Returns the part numbers still missing. */
function stagePart(key, b) {
  stageClean();
  const size = Number(b.size); const i = Number(b.index);
  if (!/^[0-9a-f]{64}$/.test(String(b.hash)) || !Number.isInteger(size) || size < 1) throw bad('Invalid upload');
  if (size > pf.DEFAULTS.maxFileBytes) throw bad(`File is too large (${size} bytes, limit ${pf.DEFAULTS.maxFileBytes})`, 'TOO_LARGE', 413);
  const count = Math.ceil(size / LIM.part); let s = staged.get(key);
  if (s && s.size !== size) throw bad('This upload was started with another size');
  if (b.content != null) {
    if (!Number.isInteger(i) || i < 0 || i >= count) throw bad('Invalid part number');
    const buf = unb64(b.content);
    if (buf.length !== Math.min(LIM.part, size - i * LIM.part) || sha(buf) !== b.partHash) throw bad('A part arrived damaged', 'CORRUPT');
    if (!s) {
      let used = 0; for (const x of staged.values()) used += x.size;
      if (used + size > LIM.stageBytes) throw bad('Too many uploads at once; this file is sent again at the next sync', 'BUSY', 503);
      s = { size, parts: new Array(count).fill(null), at: Date.now() }; staged.set(key, s); stageClean();
    }
    s.parts[i] = buf; s.at = Date.now();
  }
  return { partSize: LIM.part, missing: Array.from({ length: count }, (_, n) => n).filter((n) => !s || !s.parts[n]) };
}
/** The whole file once every part is there and the checksum fits; the waiting parts are dropped. */
function stageTake(key, hash) {
  stageClean(); const s = staged.get(key);
  if (!s || s.parts.some((x) => !x)) throw bad('The upload is not complete; it is sent again at the next sync', 'INCOMPLETE', 409);
  staged.delete(key); const buf = Buffer.concat(s.parts);
  if (sha(buf) !== hash) throw bad('Received content does not match its checksum', 'CORRUPT');
  return buf;
}

/** Server: returns true when the request was one of ours. `body` is the already-parsed JSON body. */
async function handleRunner(req, res, { p, m, store, vault, send, body, device }) {
  const pre = '/api/runner/projectfiles/';
  if (!p.startsWith(pre)) return false;
  const route = p.slice(pre.length); const b = body || {};
  try {
    if (route === 'projects' && m === 'GET') {
      return send(res, 200, { projects: store.list('project').map((r) => r.slug).filter((s) => /^[A-Za-z0-9][\w-]{0,79}$/.test(s)).sort() }), true;
    }
    if (m !== 'POST') return send(res, 405, { error: 'POST only' }), true;
    const project = pf.checkProject(b.project);
    if (!store.items.has('projects/' + project)) return send(res, 404, { error: 'Unknown project' }), true; // never create storage for names the store doesn't know
    if (route === 'manifest') return send(res, 200, { manifest: pf.manifest(vault, project, { history: !!b.history }), refused: pf.refused(vault, project) }), true;
    if (route === 'entries') {
      if (!Array.isArray(b.paths)) throw Object.assign(new Error('paths must be a list'), { code: 'BAD_PATH', status: 400 });
      return send(res, 200, { entries: pf.entries(vault, project, b.paths).map((e) => ({ ...e, content: b64(e.content) })) }), true;
    }
    if (route === 'part') return send(res, 200, stagePart(stageKey(device, project, b.hash), b)), true;
    if (route === 'apply') {
      const refused = [];
      const items = (Array.isArray(b.entries) ? b.entries : []).flatMap((e) => {
        let content = null;
        if (!e.deleted && e.staged) { try { content = stageTake(stageKey(device, project, e.hash), e.hash); } catch (err) { refused.push({ path: e.path, code: err.code, error: err.message }); return []; } } else if (!e.deleted) content = unb64(e.content);
        return [{ path: e.path, hash: e.hash, baseHash: e.baseHash, seen: e.seen, author: e.author, deleted: !!e.deleted, content }];
      });
      const r = pf.applyRemote(vault, project, items, { author: cleanOpts(b.opts).author }); r.rejected.push(...refused);
      return send(res, 200, r), true;
    }
    if (route === 'get') { const g = pf.get(vault, project, b.path); return send(res, 200, { ...g, content: b64(g.content) }), true; }
    if (route === 'put') return send(res, 200, pf.put(vault, project, b.path, b.staged ? stageTake(stageKey(device, project, b.staged), b.staged) : unb64(b.content), cleanOpts(b.opts))), true;
    if (route === 'list') return send(res, 200, { files: pf.list(vault, project, { includeDeleted: !!b.includeDeleted }) }), true;
    return send(res, 404, { error: 'Unknown route' }), true;
  } catch (e) { return send(res, e.status || 400, { error: e.message, code: e.code }), true; }
}

/** Client: a sync side that talks to the main Cortex. `headers` carry the device token. */
function remoteSide(baseUrl, headers = {}) {
  const root = baseUrl.replace(/\/+$/, ''); const url = (r) => root + '/api/runner/projectfiles/' + r;
  const call = async (route, body) => {
    const r = await require('./hublink').request(url(route), { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status, code: j.code });
    return j;
  };
  /** Send a big file in parts; asks first which parts are still there from an interrupted attempt. False: send it whole (older main Cortex). */
  const sendParts = async (project, buf, hash) => {
    const head = { project, hash, size: buf.length };
    let missing; let partSize;
    try { ({ missing, partSize } = await call('part', head)); } catch (e) {
      if (e.status === 404 && buf.length <= LIM.single) return false;
      if (e.status === 404) throw Object.assign(new Error('The main Cortex is an older version that cannot take files this big. Update it, then sync again.'), { code: 'OLD_MAIN', status: 404 });
      throw e;
    }
    for (const index of missing) { const part = buf.subarray(index * partSize, (index + 1) * partSize); await call('part', { ...head, index, partHash: sha(part), content: b64(part) }); }
    return true;
  };
  const apply = async (project, items, o = {}) => {
    const res = { applied: [], unchanged: [], conflicts: [], rejected: [] };
    let batch = []; let bytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      const sent = batch; batch = []; bytes = 0; let r;
      try { r = await call('apply', { project, opts: { author: o.author }, entries: sent }); } catch (err) {
        if (!err.status || err.status === 401) throw err;
        r = { rejected: sent.map((e) => ({ path: e.path, code: err.code, error: err.message })) };
      }
      for (const k of Object.keys(res)) res[k].push(...(r[k] || []));
    };
    for (const e of items) {
      const n = e.content ? e.content.length : 0;
      if (n > LIM.batch) {
        // One file the main refuses must not hold up the others. Lost connections and a refused key still stop the sync.
        let inParts;
        try { inParts = await sendParts(project, e.content, e.hash); } catch (err) { if (!err.status || err.status === 401) throw err; res.rejected.push({ path: e.path, code: err.code, error: err.message }); continue; }
        await flush(); batch.push(inParts ? { ...e, content: undefined, staged: true } : { ...e, content: b64(e.content) }); await flush(); continue;
      }
      if (bytes + n > LIM.batch) await flush();
      batch.push({ ...e, content: b64(e.content) }); bytes += n;
    }
    await flush(); return res;
  };
  const full = new Map(); // project -> what the main Cortex has no room for, as of its last manifest
  return {
    projects: async () => (await call('projects')).projects,
    manifest: async (project, o = {}) => { const r = await call('manifest', { project, history: !!o.history }); full.set(project, r.refused && typeof r.refused === 'object' ? r.refused : {}); return r.manifest; },
    refused: async (project) => full.get(project) || {},
    entries: async (project, paths) => (await call('entries', { project, paths })).entries.map((e) => ({ ...e, content: e.content == null ? null : Buffer.from(e.content, 'base64') })),
    apply,
    get: async (project, path) => { const g = await call('get', { project, path }); return { ...g, content: Buffer.from(g.content, 'base64') }; },
    put: async (project, path, buf, o = {}) => {
      const hash = sha(buf); const big = buf.length > LIM.batch && await sendParts(project, buf, hash);
      return call('put', { project, path, ...(big ? { staged: hash } : { content: b64(buf) }), opts: { author: o.author, baseRevision: o.baseRevision } });
    },
    list: async (project, o = {}) => (await call('list', { project, includeDeleted: !!o.includeDeleted })).files,
  };
}

module.exports = { handleRunner, remoteSide, LIM, staged };
