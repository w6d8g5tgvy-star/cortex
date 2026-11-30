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

/** Server: returns true when the request was one of ours. `body` is the already-parsed JSON body. */
async function handleRunner(req, res, { p, m, store, vault, send, body }) {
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
    if (route === 'manifest') return send(res, 200, { manifest: pf.manifest(vault, project, { history: !!b.history }) }), true;
    if (route === 'entries') {
      if (!Array.isArray(b.paths)) throw Object.assign(new Error('paths must be a list'), { code: 'BAD_PATH', status: 400 });
      return send(res, 200, { entries: pf.entries(vault, project, b.paths).map((e) => ({ ...e, content: b64(e.content) })) }), true;
    }
    if (route === 'apply') {
      const items = (Array.isArray(b.entries) ? b.entries : []).map((e) => ({ path: e.path, hash: e.hash, baseHash: e.baseHash, seen: e.seen, author: e.author, deleted: !!e.deleted, content: e.deleted ? null : unb64(e.content) }));
      return send(res, 200, pf.applyRemote(vault, project, items, { author: cleanOpts(b.opts).author })), true;
    }
    if (route === 'get') { const g = pf.get(vault, project, b.path); return send(res, 200, { ...g, content: b64(g.content) }), true; }
    if (route === 'put') return send(res, 200, pf.put(vault, project, b.path, unb64(b.content), cleanOpts(b.opts))), true;
    if (route === 'list') return send(res, 200, { files: pf.list(vault, project, { includeDeleted: !!b.includeDeleted }) }), true;
    return send(res, 404, { error: 'Unknown route' }), true;
  } catch (e) { return send(res, e.status || 400, { error: e.message, code: e.code }), true; }
}

/** Client: a sync side that talks to the main Cortex. `headers` carry the device token. */
function remoteSide(baseUrl, headers = {}) {
  const url = (r) => baseUrl.replace(/\/+$/, '') + '/api/runner/projectfiles/' + r;
  const call = async (route, body) => {
    const r = await fetch(url(route), { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status, code: j.code });
    return j;
  };
  return {
    projects: async () => (await call('projects')).projects,
    manifest: async (project, o = {}) => (await call('manifest', { project, history: !!o.history })).manifest,
    entries: async (project, paths) => (await call('entries', { project, paths })).entries.map((e) => ({ ...e, content: e.content == null ? null : Buffer.from(e.content, 'base64') })),
    apply: (project, items, o = {}) => call('apply', { project, opts: { author: o.author }, entries: items.map((e) => ({ ...e, content: b64(e.content) })) }),
    get: async (project, path) => { const g = await call('get', { project, path }); return { ...g, content: Buffer.from(g.content, 'base64') }; },
    put: (project, path, buf, o = {}) => call('put', { project, path, content: b64(buf), opts: { author: o.author, baseRevision: o.baseRevision } }),
    list: async (project, o = {}) => (await call('list', { project, includeDeleted: !!o.includeDeleted })).files,
  };
}

module.exports = { handleRunner, remoteSide };
