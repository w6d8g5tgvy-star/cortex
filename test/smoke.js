'use strict';
// End-to-end smoke test: MCP over stdio, MCP over HTTP, and the REST API, against a temp vault.
const assert = require('assert');
const { freePort } = require('./helpers/server');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const CLI = path.join(__dirname, '..', 'bin', 'cortex.js');
const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-test-'));
const port = freePort();
let passed = 0;
const ok = (name) => { passed++; console.log('  ✓', name); };

function stdioClient() {
  const p = spawn(process.execPath, [CLI, 'mcp', '--vault', vault], { stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiting = new Map();
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const call = (method, params) => new Promise((res) => { const n = ++id; waiting.set(n, res); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
  return { call, close: () => p.kill(), notify: (method) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n') };
}
const tool = async (c, name, args) => {
  const r = await c.call('tools/call', { name, arguments: args });
  const text = r.result.content[0].text;
  if (r.result.isError) throw new Error(text);
  try { return JSON.parse(text); } catch { return text; }
};

(async () => {
  console.log('stdio MCP');
  const c = stdioClient();
  const init = await c.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-agent', version: '1.0' } });
  assert.equal(init.result.serverInfo.name, 'cortex');
  assert.ok(init.result.instructions.includes('cortex_start'));
  c.notify('notifications/initialized');
  ok('initialize');
  const list = await c.call('tools/list', {});
  assert.ok(list.result.tools.length >= 15);
  ok(`tools/list (${list.result.tools.length} tools)`);
  const start = await tool(c, 'cortex_start', {});
  assert.ok(start.projects.some((p) => p.slug === 'getting-started'));
  ok('cortex_start returns seeded project');
  const proj = await tool(c, 'project_create', { title: 'Website Redesign', description: 'New marketing site' });
  assert.equal(proj.slug, 'website-redesign');
  const task = await tool(c, 'task_create', { title: 'Design hero section', project: 'Website Redesign', priority: 'high', tags: ['design'] });
  assert.equal(task.project, 'website-redesign');
  await tool(c, 'task_update', { id: task.id, status: 'doing', append_note: 'Started wireframes' });
  const got = await tool(c, 'task_get', { id: 'Design hero section' });
  assert.equal(got.status, 'doing');
  assert.ok(got.body.includes('Started wireframes'));
  ok('project + task create/update/get');
  const mem = await tool(c, 'memory_write', { title: 'Brand colors', content: 'Primary is #5b4cf0. See [[Website Redesign]] and [[Missing Note]].', project: 'website-redesign', tags: ['brand'] });
  assert.deepEqual(mem.links, ['projects/website-redesign']);
  assert.deepEqual(mem.unresolved_links, ['Missing Note']);
  const hits = await tool(c, 'memory_search', { query: 'primary color' });
  assert.equal(hits[0].id, 'notes/website-redesign/brand-colors');
  await tool(c, 'memory_update', { id: 'Brand colors', append: 'Secondary is teal.' });
  const g = await tool(c, 'memory_get', { id: 'notes/website-redesign/brand-colors' });
  assert.ok(g.body.includes('Secondary is teal.'));
  const links = await tool(c, 'memory_links', { id: 'projects/website-redesign' });
  assert.ok(links.backlinks.some((b) => b.id === 'notes/website-redesign/brand-colors'));
  ok('memory write/search/update/get/links');
  const bad = await c.call('tools/call', { name: 'task_update', arguments: { id: task.id, status: 'nope' } });
  assert.equal(bad.result.isError, true);
  ok('invalid input returns isError');
  await tool(c, 'activity_log', { summary: 'Finished the smoke test', action: 'tested' });
  const acts = await tool(c, 'activity_list', { agent: 'test-agent' });
  assert.ok(acts.some((a) => a.summary === 'Finished the smoke test'));
  ok('activity log attributed to client name');
  c.close();

  const md = fs.readFileSync(path.join(vault, 'notes', 'website-redesign', 'brand-colors.md'), 'utf8');
  assert.ok(md.startsWith('---\ntitle: Brand colors\n'));
  ok('project memory stored as Markdown in its project folder');

  console.log('HTTP server + MCP');
  const srv = spawn(process.execPath, [CLI, 'start', '--vault', vault, '--port', String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res, rej) => { srv.stdout.on('data', (d) => String(d).includes('running') && res()); srv.once('exit', (c) => rej(new Error('the test server stopped before it was running, exit ' + c))); });
  const base = `http://127.0.0.1:${port}`;
  const post = (body, headers = {}) => fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify(body) });
  const r1 = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'http-agent' } } });
  const sid = r1.headers.get('mcp-session-id');
  assert.ok(sid);
  assert.equal((await r1.json()).result.protocolVersion, '2025-03-26');
  const r2 = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { 'Mcp-Session-Id': sid });
  assert.equal(r2.status, 202);
  const r3 = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'task_list', arguments: { project: 'website-redesign' } } }, { 'Mcp-Session-Id': sid });
  const tl = JSON.parse((await r3.json()).result.content[0].text);
  assert.equal(tl[0].title, 'Design hero section');
  ok('HTTP MCP initialize/session/tools');
  const evil = await fetch(base + '/api/state', { headers: { Origin: 'http://evil.example' } });
  assert.equal(evil.status, 403);
  assert.equal((await fetch(base + '/api/state', { headers: { Origin: 'null' } })).status, 403);
  assert.equal((await fetch(base + '/api/state', { headers: { Origin: 'http://127.0.0.1:1' } })).status, 403);
  const sameOrigin = await fetch(base + '/api/state', { headers: { Origin: base } });
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.headers.get('x-content-type-options'), 'nosniff');
  ok('cross-origin requests blocked');
  const state = await (await fetch(base + '/api/state')).json();
  assert.ok(state.tasks.length >= 5 && state.notes.length >= 3);
  const created = await (await fetch(base + '/api/items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'note', title: 'From dashboard', body: 'Hi [[Brand colors]]' }) })).json();
  const item = await (await fetch(base + '/api/item?id=' + encodeURIComponent('notes/website-redesign/brand-colors'))).json();
  assert.ok(item.backlinks.some((b) => b.id === created.id));
  ok('REST API + backlinks');
  // external edit (e.g. from Obsidian) is picked up
  fs.writeFileSync(path.join(vault, 'notes', 'obsidian-note.md'), '# Written in Obsidian\n\nLinks to [[From dashboard]] #external\n');
  await new Promise((r) => setTimeout(r, 2600));
  const s2 = await (await fetch(base + '/api/search?q=obsidian')).json();
  assert.ok(s2.some((h) => h.title === 'Written in Obsidian'));
  ok('external file edits are synced');
  // search ranks EVERY note, then caps the results: an old note must be found even when 15 newer notes exist
  {
    const { Store } = require('../src/store');
    const sv = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-search-'));
    const st = new Store(sv);
    st.create('note', { title: 'Updater rules', body: 'The new version confirms itself after 8 seconds of uptime under the supervisor.' });
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 15; i++) st.create('note', { title: `Newer note ${i}`, body: `Unrelated text number ${i}.` });
    for (const lim of [3, 5, 10]) assert.ok(st.search('supervisor uptime confirms', { limit: lim }).some((h) => h.rec.title === 'Updater rules'), `limit ${lim} hid an older note`);
    assert.strictEqual(st.search('unrelated text', { limit: 4 }).length, 4);
    fs.rmSync(sv, { recursive: true, force: true });
    ok('search limit caps results, not the notes searched (older notes stay findable)');
    // passage(): the paragraph that answers the query, with its heading
    const st2 = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-passage-')));
    const rec = st2.create('note', { title: 'Decisions', body: '# Decisions\n\n## Product\n- Vault is Markdown.\n- **Skills are add-only.** Cortex marks the skills it installs with `.cortex-managed`.\n\n## Updates\nThe new version confirms itself after 8 seconds of uptime; otherwise it is rolled back.\n' });
    const p = st2.passage(rec, 'update confirm rolled back uptime', 300);
    assert.ok(p.startsWith('## Updates\n') && p.includes('8 seconds'), p); // heading kept exactly as written
    assert.ok(st2.passage(rec, 'skills cortex-managed marker', 300).includes('.cortex-managed'));
    assert.strictEqual(st2.passage(rec, 'zebra giraffe', 300), '');
    ok('search passages: the paragraph that answers the query, with its section heading');
    // never empty when part of the query matches; truly unknown words still give nothing
    const loose = st2.search('decisions zebra marmalade quantum', { kind: 'note' });
    assert.ok(loose.length && loose.every((h) => h.partial), JSON.stringify(loose.map((h) => h.rec.title)));
    assert.deepStrictEqual(st2.search('zebra marmalade quantum', { kind: 'note' }), []);
    fs.rmSync(st2.vault, { recursive: true, force: true });
    ok('search falls back to partial matches (marked) instead of returning nothing');
    // two processes, one note: an update must not overwrite the other process's newer edit
    {
      const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-two-'));
      const p1 = new Store(shared);
      const n = p1.create('note', { title: 'Shared log', body: 'line one' });
      const p2 = new Store(shared); // a second process with its own cache
      await new Promise((r) => setTimeout(r, 30));
      p2.update(n.id, { append: 'line from process two' });
      await new Promise((r) => setTimeout(r, 30));
      p1.update(n.id, { append: 'line from process one' }); // p1's cache is stale
      const onDisk = fs.readFileSync(path.join(shared, n.id + '.md'), 'utf8');
      assert.ok(onDisk.includes('line one') && onDisk.includes('line from process two') && onDisk.includes('line from process one'), onDisk);
      fs.rmSync(shared, { recursive: true, force: true });
      ok('updates reload a note another process changed first, so neither edit is lost');
    }
    // memory_get: long notes come back as outline + start (or the sections for a query); short ones whole
    {
      const lv = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-long-'));
      const ls = new Store(lv);
      const big = Array.from({ length: 40 }, (_, i) => `## Day ${i}\n${'Routine work on the shop. '.repeat(20)}`).join('\n\n') + '\n\n## Deploy rules\nDeploys go out on Fridays at 10:00; roll back with make rollback.';
      const longNote = ls.create('note', { title: 'Shop history', body: big });
      const shortNote = ls.create('note', { title: 'Short', body: 'Just a short note.' });
      const get = require('../src/mcp').createMcp(ls).tools.find((t) => t.name === 'memory_get');
      const d = get.run({ id: longNote.id }, {});
      assert.ok(d.body.length < 3100 && d.outline.includes('## Deploy rules') && /Long note/.test(d.note));
      const q = get.run({ id: longNote.id, query: 'when do deploys go out, rollback' }, {});
      assert.ok(q.matching_sections.includes('Fridays at 10:00') && q.body === undefined, JSON.stringify(q).slice(0, 300));
      assert.strictEqual(get.run({ id: longNote.id, full: true }, {}).body, ls.get(longNote.id).body);
      assert.strictEqual(get.run({ id: shortNote.id }, {}).body, 'Just a short note.');
      fs.rmSync(lv, { recursive: true, force: true });
      ok('memory_get returns long notes as outline + start, or just the sections a query asks for; short notes whole');
      const lsDup = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-dup-')));
      const mw = require('../src/mcp').createMcp(lsDup).tools.find((t) => t.name === 'memory_write');
      mw.run({ title: 'How to run and test', content: 'npm test' }, { agent: 'a' });
      assert.ok((mw.run({ title: 'How to run and test the app', content: 'npm test again' }, { agent: 'b' }).similar_notes || []).some((n) => n.title === 'How to run and test'));
      assert.ok(!mw.run({ title: 'Deploy checklist', content: 'steps' }, { agent: 'b' }).similar_notes);
      fs.rmSync(lsDup.vault, { recursive: true, force: true });
      ok('memory_write points out near-duplicate notes so agents can merge them');
    }
  }
  srv.kill();
  fs.rmSync(vault, { recursive: true, force: true });
  console.log(`\nAll ${passed} checks passed.`);
  process.exit(0);
})().catch((e) => { console.error('\nFAILED:', e); process.exit(1); });
