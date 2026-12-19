'use strict';
// HTTP API for the "Team" page: shared project files (projectfiles.js) and agent workspaces (workspaces.js).
// Mounted from server.js with one call; every path/secret/size rule is enforced by projectfiles itself, so a client
// can never reach outside <vault>/projectfiles/<project> or store a credential, whatever it sends.
// NOTE: /api/files already belongs to the built-in file editor, so shared files live under /api/projectfiles.
const fs = require('fs');
const pf = require('./projectfiles');
const ws = require('./workspaces');

const BODY_MAX = Math.ceil(pf.DEFAULTS.maxFileBytes * 4 / 3) + 64 * 1024; // base64 of the biggest allowed file + envelope
const PREVIEW_MAX = 64 * 1024;

function send(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(obj === undefined ? '' : JSON.stringify(obj));
  return true;
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > BODY_MAX) { const e = new Error('File is too large to upload'); e.status = 413; reject(e); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { const t = Buffer.concat(chunks).toString('utf8'); resolve(t ? JSON.parse(t) : {}); } catch { const e = new Error('Invalid JSON'); e.status = 400; reject(e); } });
    req.on('error', reject);
  });
}
// ASCII fallback + RFC 5987 name: no quotes/CR/LF can ever end up in the header (header injection).
function disposition(rel, rev) {
  const base = rel.split('/').pop();
  const name = base.replace(/\.(?=[^.]*$)/, `.r${rev}.`);
  const ascii = name.replace(/[^\x20-\x7e]|["\\;%]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`;
}
const looksText = (buf) => !buf.subarray(0, 4096).includes(0);
const note = (ctx, entry) => { try { ctx.store.log(entry); } catch { /* best effort */ } };

/** Returns true if the request was handled. ctx: { store, vault, local, agent, u?, folderAllowed?(root) } */
async function handle(req, res, ctx) {
  const u = ctx.u || new URL(req.url, 'http://x');
  const p = u.pathname; const m = req.method;
  if (!p.startsWith('/api/projectfiles') && !p.startsWith('/api/workspaces')) return false;
  const { store, vault } = ctx;
  try {
    const body = m === 'POST' ? await readJson(req) : {};
    const q = m === 'GET' ? Object.fromEntries(u.searchParams) : body;
    const slug = String(q.project || '').replace(/[^\w-]/g, '');
    const proj = slug ? store.get('projects/' + slug) : null;
    if (!proj) return send(res, 404, { error: 'Project not found' });
    const author = ctx.agent || 'you';

    // ---------------- shared files ----------------
    if (p.startsWith('/api/projectfiles')) {
      const sub = p.slice('/api/projectfiles'.length);
      if (sub === '' && m === 'GET') return send(res, 200, { files: pf.list(vault, slug), ...pf.usage(vault, slug), maxFileBytes: pf.DEFAULTS.maxFileBytes });
      if (sub === '/history' && m === 'GET') return send(res, 200, { path: pf.checkPath(q.path), revisions: pf.history(vault, slug, q.path) });
      if (sub === '/get' && m === 'GET') {
        const g = pf.get(vault, slug, q.path, { revision: q.revision });
        if (q.preview) {
          const text = looksText(g.content);
          return send(res, 200, { path: g.path, revision: g.revision, size: g.size, text: text ? g.content.subarray(0, PREVIEW_MAX).toString('utf8') : null, binary: !text, truncated: g.content.length > PREVIEW_MAX });
        }
        // Always octet-stream + attachment + nosniff: an uploaded .html must never run inside the dashboard's origin.
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': g.content.length, 'Content-Disposition': disposition(g.path, g.revision), 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
        res.end(g.content);
        return true;
      }
      if (sub === '/put' && m === 'POST') {
        if (typeof body.content !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(body.content)) return send(res, 400, { error: 'content must be base64 text' });
        const buf = Buffer.from(body.content, 'base64');
        try {
          const r = pf.put(vault, slug, body.path, buf, { author, baseRevision: body.base_revision == null ? undefined : Number(body.base_revision) });
          note(ctx, { agent: author, action: 'projectfiles.put', summary: `Shared file ${r.path} saved as revision ${r.revision}`, project: slug });
          return send(res, 200, r);
        } catch (e) {
          if (e.code !== 'CONFLICT') throw e;
          // Give the UI both sides so the person can choose without a second round trip.
          const cur = pf.history(vault, slug, e.path)[0];
          return send(res, 409, { error: e.message, code: 'CONFLICT', path: e.path, currentRevision: e.currentRevision, baseRevision: e.baseRevision, current: cur ? { revision: cur.revision, size: cur.size, author: cur.author, time: cur.time } : null, mine: { size: buf.length } });
        }
      }
      if (sub === '/restore' && m === 'POST') {
        const r = pf.restore(vault, slug, body.path, Number(body.revision), { author, baseRevision: body.base_revision == null ? undefined : Number(body.base_revision) });
        note(ctx, { agent: author, action: 'projectfiles.restore', summary: `Shared file ${r.path} restored from revision ${body.revision}`, project: slug });
        return send(res, 200, r);
      }
      return send(res, 404, { error: 'Unknown route' });
    }

    // ---------------- workspaces ----------------
    const root = proj.meta && proj.meta.folder;
    if (!root || !fs.existsSync(root)) return send(res, 400, { error: 'This project has no folder yet. Set its folder on the project page first.' });
    if (ctx.folderAllowed && !ctx.folderAllowed(root)) return send(res, 403, { error: 'This project\'s folder isn\'t one of the allowed folders (Settings → Agent control on your main computer).' });
    if (p === '/api/workspaces' && m === 'GET') {
      const list = ws.list(root).map((w) => {
        let c = null;
        try { const ch = ws.changes({ repoDir: root, id: w.id }); c = { added: ch.added.length, modified: ch.modified.length, deleted: ch.deleted.length, uncommitted: ch.uncommitted.length, outsideScope: ch.outsideScope, files: ch.files.slice(0, 20).map((f) => f.file) }; } catch { /* folder gone: still list it */ }
        return { id: w.id, taskId: w.taskId, agent: w.agent, session: w.session, mode: w.mode, branch: w.branch, files: w.files || [], active: w.active, leaseExpiresAt: w.leaseExpiresAt, ahead: w.ahead, behind: w.behind, changes: c };
      });
      return send(res, 200, { workspaces: list });
    }
    if (p === '/api/workspaces/close' && m === 'POST') {
      // Discarding work is destructive: only on the main computer, and `force` must be literally true.
      if (!ctx.local) return send(res, 403, { error: 'Workspaces can only be closed on the computer running Cortex.' });
      const r = ws.close(root, String(body.id || ''), { force: body.force === true });
      if (!r.ok) return send(res, 409, { ...r, code: 'UNINTEGRATED' });
      note(ctx, { agent: author, action: 'workspace.close', summary: `Closed workspace ${body.id}${body.force === true ? ' (discarding its changes)' : ''}`, project: slug });
      return send(res, 200, r);
    }
    return send(res, 404, { error: 'Unknown route' });
  } catch (e) {
    const status = e.status || (/unknown workspace/.test(e.message) ? 404 : 500);
    return send(res, status, { error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.code === 'CONFLICT' ? { path: e.path, currentRevision: e.currentRevision, baseRevision: e.baseRevision } : {}) });
  }
}

module.exports = { handle };
