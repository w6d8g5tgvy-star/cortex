'use strict';
// Restoring an old version of a shared file, through the two real ways in: the agent tool (project_file over /mcp) and
// the Team page's request (/api/projectfiles/restore), against a real server process.
// base_revision is required: without it the restore is refused, and with it, refused when someone saved a newer version.
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawn } = require('child_process');
const { Store } = require('../src/store');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };

(async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'rguard-')); const V = path.join(T, 'v'); new Store(V).create('project', { title: 'Shop' });
  const port = 46900 + Math.floor(Math.random() * 90); const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'cortex.js'), 'serve', '--vault', V, '--port', String(port)], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 80; i++) { try { if ((await fetch(base + '/healthz')).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 250)); }
    const H = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }; let id = 1;
    const rpc = async (method, params, sid) => { const r = await fetch(base + '/mcp', { method: 'POST', headers: { ...H, ...(sid ? { 'mcp-session-id': sid } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }) }); const t = await r.text(); const m = t.match(/data: (.*)/); return { sid: r.headers.get('mcp-session-id'), j: JSON.parse(m ? m[1] : t) }; };
    const sid = (await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } })).sid;
    const tool = async (args) => { const r = (await rpc('tools/call', { name: 'project_file', arguments: { project: 'shop', ...args } }, sid)).j.result; return r.isError ? { refused: r.structuredContent && r.structuredContent.error.code, current: r.structuredContent && r.structuredContent.error.current_revision } : JSON.parse(r.content[0].text); };
    const page = async (p, body) => { const r = await fetch(base + p, body ? { method: 'POST', headers: H, body: JSON.stringify({ project: 'shop', ...body }) } : {}); return { s: r.status, b: await r.json() }; };
    const ways = {
      agent: { save: (p, text, rev) => tool({ action: 'put', path: p, content: text, base_revision: rev }), restore: (p, revision, base_revision) => tool({ action: 'restore', path: p, revision, base_revision }) },
      team: { save: async (p, text, rev) => (await page('/api/projectfiles/put', { path: p, content: Buffer.from(text).toString('base64'), base_revision: rev })).b, restore: async (p, revision, base_revision) => { const r = await page('/api/projectfiles/restore', { path: p, revision, base_revision }); return r.s === 200 ? r.b : { refused: r.b.code, current: r.b.currentRevision, status: r.s }; } },
    };
    // everything about the file as seen through BOTH ways, so a difference between them shows too
    const state = async (p) => {
      const viaTool = (await tool({ action: 'history', path: p })).history; const viaPage = (await page('/api/projectfiles/history?project=shop&path=' + encodeURIComponent(p))).b.revisions; assert.deepEqual(viaTool, viaPage);
      const texts = {}; for (const h of viaTool) texts[h.revision] = (await tool({ action: 'get', path: p, revision: h.revision })).content;
      return { now: (await tool({ action: 'get', path: p })).content, texts, history: viaTool };
    };
    for (const [name, me] of Object.entries(ways)) for (const [other, them] of Object.entries(ways)) {
      const p = `docs/${name}-${other}.md`; await me.save(p, 'one é\n', 0); await me.save(p, 'two  \n', 1); await them.save(p, 'newer edit', 2);
      const before = await state(p);
      for (const stale of [2, 1, 0, 99]) { const r = await me.restore(p, 1, stale); assert.equal(r.refused, 'CONFLICT', `${name}: base ${stale}`); assert.equal(r.current, 3); assert.deepEqual(await state(p), before, 'a refused restore changes nothing'); }
      assert.equal((await me.restore(p, 42, 3)).refused, 'NOT_FOUND'); assert.deepEqual(await state(p), before);
      const r = await me.restore(p, 1, 3); assert.equal(r.revision, 4); const after = await state(p);
      assert.equal(after.now, 'one é\n'); assert.deepEqual(after.history.slice(1), before.history, 'older entries untouched'); assert.equal(after.history[0].restoredFrom, 1);
      assert.deepEqual(after.texts, { ...before.texts, 4: 'one é\n' }); assert.equal((await me.restore(p, 2, 3)).refused, 'CONFLICT', 'the same view cannot be used twice');
      ok(`${name} restores after a newer edit by ${other}: outdated view refused with nothing changed, current view works, history and every old text intact`);
    }
    for (let i = 0; i < 10; i++) {
      const p = `race${i}.md`; await ways.agent.save(p, 'a', 0); await ways.agent.save(p, 'b', 1);
      const rs = await Promise.all([ways.agent.restore(p, 1, 2), ways.team.restore(p, 1, 2), ways.team.save(p, 'c', 2)]);
      assert.equal(rs.filter((x) => x.revision === 3).length, 1, 'exactly one wins'); assert.equal((await state(p)).history.length, 3);
    }
    ok('an agent restore, a Team restore and a save from the same view at once: exactly one wins, ten times out of ten');

    for (const [name, me] of Object.entries(ways)) {
      const p = `legacy-${name}.md`; await me.save(p, 'one', 0); await me.save(p, 'newer edit', 1); const before = await state(p);
      for (const none of [undefined, null, '', 'latest', 1.5]) { const r = await me.restore(p, 1, none); assert.equal(r.refused, 'BASE_REQUIRED', `${name}: ${none}`); if (name === 'team') assert.equal(r.status, 400); assert.deepEqual(await state(p), before, 'nothing changed'); }
      assert.equal((await me.restore(p, 1, 2)).revision, 3, 'works once the version is given');
    }
    const asked = (await rpc('tools/call', { name: 'project_file', arguments: { project: 'shop', action: 'restore', path: 'legacy-agent.md', revision: 1 } }, sid)).j.result;
    assert.equal(asked.isError, true); assert.match(asked.content[0].text, /history.*base_revision/, 'the error says what to do');
    ok('a restore that does not say which version was seen (agents and pages from 2.7.1) is refused with what to do, and nothing changes');
    const ui = fs.readFileSync(path.join(__dirname, '..', 'public', 'collab-ui.js'), 'utf8'); const calls = ui.match(/projectfiles\/restore'[^\n]*/g);
    assert.equal(calls.length, 1); assert.match(calls[0], /base_revision: h\.revisions\[0\]\.revision/);
    ok('the Team page has one restore button request, and it is always guarded');
    console.log(`\n${passed} checks passed`);
  } finally { srv.kill(); await new Promise((r) => setTimeout(r, 300)); try { fs.rmSync(T, { recursive: true, force: true }); } catch { /* temp */ } }
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
