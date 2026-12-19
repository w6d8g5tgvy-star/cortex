'use strict';
// The text of a note: what is read after saving is what is in the file, a refused edit changes nothing, and adding to a
// note removes nothing that was there. Through the agent tools, in a throwaway vault, checked against the raw file.
const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path');
const { Store } = require('../src/store'); const { createMcp } = require('../src/mcp');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
(async () => {
  const V = fs.mkdtempSync(path.join(os.tmpdir(), 'ntext-'));
  try {
    const s = new Store(V); s.create('project', { title: 'Shop' }); const mcp = createMcp(s); let n = 0;
    const call = async (m, name, a) => { const r = (await m.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: a } }, { agent: 'claude-code', id: 's', transport: 'stdio' })).result; return { err: r.isError, d: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) }; };
    const make = async () => (await call(mcp, 'memory_write', { project: 'shop', title: 'Note ' + ++n, content: 'start', type: 'note' })).d.id;
    const file = (id) => fs.readFileSync(path.join(V, id + '.md')); const inFile = (id) => file(id).toString('utf8').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n\r?\n/, '');
    const read = async (id, m = mcp) => { const d = (await call(m, 'memory_get', { id })).d; return d.content !== undefined ? d.content : d.body; };
    const texts = ['plain', 'one break\n', 'two breaks\n\n', 'two spaces at the end  ', 'tab\t', 'é ü 漢字 🎮', 'windows\r\nlines\r\n', 'mixed\r\nlines\nhere  \r\n', '- list\n  - nested  \n'];
    for (const text of texts) {
      const id = await make(); await call(mcp, 'memory_update', { id, content: text });
      const want = text.endsWith('\n') ? text : text + '\n'; const bytes = file(id); const updated = s.items.get(id).meta.updated;
      assert.equal(inFile(id), want); assert.equal(await read(id), text, 'read exactly as written: ' + JSON.stringify(text));
      for (const change of [{ content: 'stale' }, { append: 'stale' }, { title: 'Stale' }]) {
        const r = await call(mcp, 'memory_update', { id, ...change, if_updated: '2020-01-01T00:00:00.000Z' }); assert.ok(r.err && /Conflict/.test(r.d));
        assert.equal(await read(id), text, 'same text after a refused edit'); assert.ok(file(id).equals(bytes), 'same file'); assert.equal(s.items.get(id).meta.updated, updated);
      }
      fs.utimesSync(path.join(V, id + '.md'), new Date(), new Date(Date.now() + 5000)); s.scan(); assert.equal(await read(id), text, 'same text after looking for changed files');
      assert.equal(await read(id, createMcp(new Store(V))), want, 'KNOWN LIMIT: after a restart the text is the file, which always ends with a line break');
      await call(mcp, 'memory_update', { id, append: 'added  ' }); let now = await read(id);
      assert.ok(now.startsWith(want), 'nothing that was there is removed: ' + JSON.stringify(now)); assert.match(now.slice(want.length), /^\n?added {2}\n$/); assert.equal(inFile(id), now);
      await call(mcp, 'memory_update', { id, append: 'again\n' }); const third = await read(id); assert.equal(third, now + '\nagain\n', 'one empty line in between, no extra ones'); assert.equal(inFile(id), third);
    }
    ok(texts.length + ' kinds of text (spaces, tabs, Windows line breaks, other scripts): read exactly as written, refused edits change nothing, adding keeps every character');
    const id = await make(); await call(mcp, 'memory_update', { id, content: '' }); await call(mcp, 'memory_update', { id, append: 'first' }); assert.equal(await read(id), 'first\n');
    const t = (await call(mcp, 'task_create', { project: 'shop', title: 'T', description: 'steps  ' })).d.id; await call(mcp, 'task_update', { id: t, append_note: 'note' }); assert.ok(inFile(t).startsWith('steps  \n\n**'), inFile(t));
    ok('adding to an empty note starts at the top; progress notes on a task keep its description as it was');
    console.log(`\n${passed} checks passed`);
  } finally { try { fs.rmSync(V, { recursive: true, force: true }); } catch { /* temp */ } }
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
