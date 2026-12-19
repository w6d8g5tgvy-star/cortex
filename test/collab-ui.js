'use strict';
// Team page API + UI: shared files (list/history/get/put/restore, 409 conflict, traversal and secret refusal, size
// limit), agent workspaces (list, close refuses unintegrated work unless force:true), and the page script itself
// (loaded by index.html, no risky DOM APIs, and hostile text is escaped when the page is rendered against a stub DOM).
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const http = require('http'); const vm = require('vm');
const { Store } = require('../src/store');
const collab = require('../src/collab-api');
const pf = require('../src/projectfiles');
const ws = require('../src/workspaces');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };

(async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-')); const v = path.join(T, 'v'); const proj = path.join(T, 'proj');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true }); fs.writeFileSync(path.join(proj, 'src', 'a.js'), 'a\n');
  const st = new Store(v); st.create('project', { title: 'Shop', folder: proj }); st.create('project', { title: 'Bare' });
  const server = http.createServer(async (req, res) => {
    const handled = await collab.handle(req, res, { store: st, vault: v, local: req.headers['x-remote'] !== '1', agent: 'you' });
    if (!handled) { res.writeHead(404); res.end('{}'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, headers = {}) => { const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }); const buf = Buffer.from(await r.arrayBuffer()); let json = null; try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary */ } return { status: r.status, json, buf, headers: r.headers }; };
  const b64 = (s) => Buffer.from(s).toString('base64');

  try {
    console.log('shared files API');
    assert.equal((await call('GET', '/api/other')).status, 404, 'other paths are not handled');
    assert.equal((await call('GET', '/api/projectfiles?project=nope')).status, 404);
    let r = await call('GET', '/api/projectfiles?project=shop');
    assert.equal(r.status, 200); assert.deepEqual(r.json.files, []); assert.equal(r.json.used, 0); assert.ok(r.json.quota > 0 && r.json.maxFileBytes > 0);
    r = await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'notes/plan.md', content: b64('# v1\n'), base_revision: 0 });
    assert.equal(r.status, 200); assert.equal(r.json.revision, 1);
    r = await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'notes/plan.md', content: b64('# v2\n'), base_revision: 1 });
    assert.equal(r.json.revision, 2);
    r = await call('GET', '/api/projectfiles?project=shop');
    assert.equal(r.json.files.length, 1); assert.equal(r.json.files[0].revision, 2); assert.equal(r.json.files[0].author, 'you');
    ok('list and put (new file with base 0, update with current revision)');

    r = await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'notes/plan.md', content: b64('mine'), base_revision: 1 });
    assert.equal(r.status, 409); assert.equal(r.json.code, 'CONFLICT'); assert.equal(r.json.currentRevision, 2); assert.equal(r.json.baseRevision, 1);
    assert.equal(r.json.current.revision, 2); assert.equal(r.json.current.author, 'you'); assert.equal(r.json.mine.size, 4);
    assert.equal(pf.get(v, 'shop', 'notes/plan.md').revision, 2, 'a conflicting put changes nothing');
    r = await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'notes/plan.md', content: b64('mine') }); // no base for an existing file
    assert.equal(r.status, 409);
    r = await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'notes/plan.md', content: b64('mine'), base_revision: 2 }); // "keep mine": retry with the current revision
    assert.equal(r.status, 200); assert.equal(r.json.revision, 3);
    ok('conflict returns 409 with both revisions; retrying with the current revision succeeds');

    r = await call('GET', '/api/projectfiles/history?project=shop&path=notes/plan.md');
    assert.deepEqual(r.json.revisions.map((x) => x.revision), [3, 2, 1]);
    r = await call('POST', '/api/projectfiles/restore', { project: 'shop', path: 'notes/plan.md', revision: 1, base_revision: 3 });
    assert.equal(r.status, 200); assert.equal(r.json.revision, 4);
    assert.equal(pf.get(v, 'shop', 'notes/plan.md').content.toString(), '# v1\n');
    assert.equal((await call('POST', '/api/projectfiles/restore', { project: 'shop', path: 'notes/plan.md', revision: 99, base_revision: 4 })).status, 404);
    r = await call('POST', '/api/projectfiles/restore', { project: 'shop', path: 'notes/plan.md', revision: 2, base_revision: 3 }); // someone saved revision 4 meanwhile
    assert.equal(r.status, 409); assert.equal(r.json.code, 'CONFLICT'); assert.equal(r.json.currentRevision, 4); assert.equal(pf.get(v, 'shop', 'notes/plan.md').revision, 4, 'nothing was replaced');
    const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'collab-ui.js'), 'utf8');
    assert.match(uiSrc, /base_revision: h\.revisions\[0\]\.revision/, 'the page says which version it was showing');
    ok('history and restore (restore = new revision; refused when a newer version appeared meanwhile)');

    r = await call('GET', '/api/projectfiles/get?project=shop&path=notes/plan.md&revision=2');
    assert.equal(r.status, 200); assert.equal(r.buf.toString(), '# v2\n');
    assert.match(r.headers.get('content-disposition'), /^attachment; filename="plan\.r2\.md"/);
    assert.equal(r.headers.get('content-type'), 'application/octet-stream'); assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    r = await call('GET', '/api/projectfiles/get?project=shop&path=notes/plan.md&preview=1');
    assert.equal(r.json.text, '# v1\n'); assert.equal(r.json.binary, false);
    await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'x"\r\nSet-Cookie: a=b é.html', content: b64('<script>1</script>'), base_revision: 0 }); // refused (quote/CRLF) or safe
    await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'weird é"x.html', content: b64('<script>1</script>'), base_revision: 0 });
    const w = await call('GET', '/api/projectfiles/get?project=shop&path=' + encodeURIComponent('weird é"x.html'));
    if (w.status === 200) { assert.ok(!/[\r\n]/.test(w.headers.get('content-disposition'))); assert.equal(w.headers.get('content-type'), 'application/octet-stream', 'html is never served as html'); }
    await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'bin.dat', content: Buffer.from([0, 1, 2, 255]).toString('base64'), base_revision: 0 });
    assert.equal((await call('GET', '/api/projectfiles/get?project=shop&path=bin.dat&preview=1')).json.binary, true);
    ok('download: octet-stream + attachment + nosniff, header-safe names, text preview vs binary');

    for (const bad of ['../outside.md', '..\\outside.md', '/etc/passwd', 'C:\\x.txt', 'a/../../b', '.git/config', '.cortex/x', 'a\0b']) {
      r = await call('POST', '/api/projectfiles/put', { project: 'shop', path: bad, content: b64('x'), base_revision: 0 });
      assert.equal(r.status, 400, `path ${JSON.stringify(bad)} refused`);
      assert.equal((await call('GET', '/api/projectfiles/get?project=shop&path=' + encodeURIComponent(bad))).status, 400);
    }
    assert.equal((await call('GET', '/api/projectfiles?project=' + encodeURIComponent('../x'))).status, 404, 'project name cannot traverse');
    ok('path traversal / absolute / .git / NUL refused on put and get');

    r = await call('POST', '/api/projectfiles/put', { project: 'shop', path: '.env', content: b64('A=1'), base_revision: 0 });
    assert.equal(r.status, 400); assert.equal(r.json.code, 'SECRET');
    r = await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'id_rsa', content: b64('x'), base_revision: 0 }); assert.equal(r.json.code, 'SECRET');
    r = await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'notes/ok.txt', content: b64('key ghp_' + 'a'.repeat(36)), base_revision: 0 }); assert.equal(r.json.code, 'SECRET', 'secret content refused');
    assert.equal(pf.list(v, 'shop').some((f) => f.path === '.env' || f.path === 'notes/ok.txt'), false);
    ok('secret files and secret-looking content refused');

    assert.equal((await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'a.txt', content: 'not base64!!', base_revision: 0 })).status, 400);
    assert.equal((await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'a.txt', base_revision: 0 })).status, 400);
    const big = Buffer.alloc(pf.DEFAULTS.maxFileBytes + 1, 97);
    r = await call('POST', '/api/projectfiles/put', { project: 'shop', path: 'big.bin', content: big.toString('base64'), base_revision: 0 });
    assert.equal(r.status, 413, 'size limit enforced server side'); assert.equal(r.json.code, 'TOO_LARGE');
    ok('bad base64 refused; oversize file refused with 413');

    console.log('workspaces API');
    assert.equal((await call('GET', '/api/workspaces?project=bare')).status, 400, 'project without a folder');
    r = await call('GET', '/api/workspaces?project=shop'); assert.equal(r.status, 200); assert.deepEqual(r.json.workspaces, []);
    const h = ws.open(proj, { taskId: 't1', agent: 'claude', session: 's1', files: ['src/**'] });
    fs.writeFileSync(path.join(h.path, 'src', 'new.js'), 'work in progress\n');
    r = await call('GET', '/api/workspaces?project=shop');
    assert.equal(r.json.workspaces.length, 1); const w1 = r.json.workspaces[0];
    assert.equal(w1.agent, 'claude'); assert.equal(w1.taskId, 't1'); assert.deepEqual(w1.files, ['src/**']); assert.equal(w1.active, true); assert.ok(w1.leaseExpiresAt);
    assert.equal(w1.changes.added, 1); assert.deepEqual(w1.changes.files, ['src/new.js']);
    assert.equal((await call('POST', '/api/workspaces/close', { project: 'shop', id: w1.id }, { 'x-remote': '1' })).status, 403, 'remote devices cannot close');
    r = await call('POST', '/api/workspaces/close', { project: 'shop', id: w1.id });
    assert.equal(r.status, 409); assert.equal(r.json.ok, false); assert.deepEqual(r.json.changes, ['src/new.js']);
    r = await call('POST', '/api/workspaces/close', { project: 'shop', id: w1.id, force: 'true' });
    assert.equal(r.status, 409, 'only a literal true forces');
    assert.equal((await call('GET', '/api/workspaces?project=shop')).json.workspaces.length, 1, 'refusal keeps the workspace');
    r = await call('POST', '/api/workspaces/close', { project: 'shop', id: w1.id, force: true });
    assert.equal(r.status, 200); assert.equal(r.json.ok, true);
    assert.equal((await call('GET', '/api/workspaces?project=shop')).json.workspaces.length, 0);
    assert.equal((await call('POST', '/api/workspaces/close', { project: 'shop', id: 'nope' })).status, 404);
    ok('workspaces: list with changes summary; close refuses unintegrated work, force:true must be literal, remote refused');

    console.log('page script');
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'collab-ui.js'), 'utf8');
    assert.match(html, /<script src="\/collab-ui\.js"><\/script>/); assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8'), /'\/collab-ui\.js'/);
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8'), /\['team', 'Team'/);
    assert.ok(!/innerHTML\s*\+=|insertAdjacentHTML|document\.write|\beval\(|new Function/.test(src), 'no risky DOM/eval APIs');
    // every ${} that feeds markup must start with a safe helper, a nested template, or be a literal/ternary of those
    const markup = src.split('\n').filter((l) => !/toast\(|confirm\(/.test(l)).join('\n'); // toast/confirm take plain text, not markup
    const bare = [...markup.matchAll(/\$\{\s*([a-zA-Z_.]+)\s*\}/g)].map((m) => m[1]).filter((x) => !/^(raw|esc|num|kb|ago)$/.test(x));
    assert.deepEqual(bare, [], 'no bare values inside template strings: ' + bare);
    ok('collab-ui.js is loaded by index.html, cached by sw.js, in the nav, and has no bare template values');

    // Render against a stub DOM with hostile data: nothing hostile may reach innerHTML unescaped.
    const evil = '<img src=x onerror=alert(1)>';
    const sets = [];
    const mkEl = () => new Proxy({}, {
      get(t, k) { if (k in t) return t[k]; if (k === 'querySelector') return (sel) => (t['q' + sel] = t['q' + sel] || mkEl()); if (k === 'querySelectorAll') return () => []; if (k === 'classList') return { add() {}, remove() {} }; if (k === 'appendChild' || k === 'remove') return () => {}; return undefined; },
      set(t, k, val) { if (k === 'innerHTML') sets.push(String(val)); t[k] = val; return true; },
    });
    const mainEl = mkEl();
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const data = {
      '/api/projectfiles': { files: [{ path: evil, revision: 1, size: 5, updated: new Date().toISOString(), author: evil, hash: 'h' }], used: 5, quota: 1000, maxFileBytes: 100 },
      '/api/workspaces': { workspaces: [{ id: evil, taskId: evil, agent: evil, files: [evil], active: true, leaseExpiresAt: new Date().toISOString(), ahead: 1, behind: 0, changes: { added: 1, modified: 0, deleted: 0, uncommitted: 0, outsideScope: false, files: [] } }] },
      '/api/team/runs': { runs: [{ id: evil, project: 'shop', goal: evil, running: [1], queued: [], blocked: [], done: [], needs_user: [evil, { question: evil }] }] },
    };
    const sandbox = {
      document: { querySelector: (s) => (s === '#main' ? mainEl : mainEl.querySelector(s)), createElement: () => mkEl(), head: mkEl(), body: mkEl() },
      S: { projects: [{ slug: 'shop', title: evil }], route: ['team'] }, proj: () => ({}), esc, timeAgo: () => 'now', toast() {}, fail() {}, confirm: () => true, TOKEN: '',
      fetch: async (u) => { const k = String(u).split('?')[0]; return { ok: true, status: 200, statusText: 'OK', json: async () => data[k] || {} }; },
      setTimeout: () => 0, clearTimeout() {}, URL, FileReader: class {}, encodeURIComponent, Number, String, Math, Array, Object, JSON, Promise, window: {},
    };
    sandbox.window = sandbox; vm.createContext(sandbox); vm.runInContext(src, sandbox);
    await sandbox.renderTeam(); await new Promise((r) => setImmediate(r)); await new Promise((r) => setTimeout(r, 30));
    const all = sets.join('\n');
    assert.ok(sets.length >= 4, 'page, files, workspaces and runs all rendered (' + sets.length + ')');
    assert.ok(!all.includes(evil) && !all.includes('<img'), 'hostile text is never emitted as markup');
    assert.ok(all.includes(esc(evil)), 'hostile text is shown escaped');
    assert.ok(/Approve and start/.test(all) && /Stop/.test(all) && /1 running/.test(all) && /Needs you/.test(all), 'run card has counts, needs-you list, approve and stop');
    ok('rendering with hostile data: every value escaped; run cards show counts, needs-you, approve, stop');

    // A 404 from the team API (not mounted yet) must read "not available", not an error.
    const box = mkEl(); sets.length = 0; sandbox.fetch = async () => ({ ok: false, status: 404, statusText: 'Not Found', json: async () => ({ error: 'Not found' }) });
    mainEl['q#tm-runs'] = box; await sandbox.renderTeam(); await new Promise((r) => setTimeout(r, 30));
    assert.ok(sets.some((s) => /not available/.test(s)), 'team runs 404 shows "not available"');
    ok('AI team runs: 404 shows "not available"');
  } finally { server.close(); }
  console.log(`\ncollab-ui: ${passed} checks passed`);
})().catch((e) => { console.error(e); process.exit(1); });
