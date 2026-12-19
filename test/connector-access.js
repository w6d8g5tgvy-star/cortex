'use strict';
// How AI apps get in, against a real server process: "not found" for sign-in (OAuth) lookups, the connector link as the
// only key (anything else refused), the MCP handshake, and a log of refused attempts that holds nothing the caller sent.
const assert = require('assert'); const fs = require('fs'); const http = require('http'); const os = require('os'); const path = require('path');
const { spawn } = require('child_process');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const V = fs.mkdtempSync(path.join(os.tmpdir(), 'caccess-')); const port = 47100 + Math.floor(Math.random() * 90); const logFile = path.join(V, '.cortex', 'connector-refused.json');
  let srv; let said = '';
  const raw = (p, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port, path: p, method, agent: false, headers: { ...headers, ...(body ? { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'content-length': Buffer.byteLength(body) } : {}) } }, (s) => { let d = ''; s.on('data', (x) => { d += x; }); s.on('end', () => resolve({ status: s.statusCode, h: s.headers, text: d, json: (() => { try { return JSON.parse(d); } catch { return null; } })() })); });
    q.on('error', reject); q.end(body);
  });
  const start = async () => {
    srv = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'cortex.js'), 'serve', '--vault', V, '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    srv.stdout.on('data', (d) => { said += d; }); srv.stderr.on('data', (d) => { said += d; });
    for (let i = 0; i < 80; i++) { try { if ((await raw('/healthz')).status === 200) return; } catch { /* starting */ } await wait(250); }
    throw new Error('the server did not start');
  };
  const stop = async () => { if (srv && srv.exitCode === null) { const done = new Promise((r) => srv.once('exit', r)); srv.kill(); await done; } };
  const log = async () => { await wait(700); try { return JSON.parse(fs.readFileSync(logFile, 'utf8')); } catch { return []; } };
  try {
    await start();
    const out = { 'x-forwarded-for': '203.0.113.77' }; // as it arrives through the public link
    const key = (await raw('/api/settings')).json.connector.token; assert.ok(key.length >= 20);
    const init = (v = '2025-06-18') => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: v, capabilities: {}, clientInfo: { name: 'test-app', version: '1' } } });
    const post = (p, body, headers = {}) => raw(p, { method: 'POST', headers: { ...out, ...headers }, body });

    // ---- sign-in lookups ----
    const kinds = ['oauth-protected-resource', 'oauth-authorization-server', 'openid-configuration'];
    const lookups = [...kinds.flatMap((k) => [`/.well-known/${k}`, `/.well-known/${k}/mcp`, `/.well-known/${k}/mcp/${key}`, `/.well-known/${k}/mcp/wrong`, `/mcp/.well-known/${k}`, `/mcp/${key}/.well-known/${k}`, `/mcp/wrong/.well-known/${k}`]), '/register', '/authorize', '/token', '/register/', '/authorize?client_id=x'];
    let first;
    for (const p of lookups) for (const method of ['GET', 'POST', 'HEAD']) for (const headers of [out, {}]) {
      const r = await raw(p, { method, headers, body: method === 'POST' ? '{}' : undefined }); assert.equal(r.status, 404, `${method} lookup`); assert.equal(r.h['www-authenticate'], undefined); assert.equal(r.h.location, undefined); assert.equal(r.h['set-cookie'], undefined);
      if (method !== 'HEAD') { assert.match(r.h['content-type'], /json/); first = first || r.text; assert.equal(r.text, first, 'the same answer with a right, wrong or missing link'); assert.ok(!r.text.includes(key)); }
    }
    ok(`${lookups.length} sign-in addresses, GET, POST and HEAD, from outside and from here: always the same "not found", which does not tell whether a link is right`);
    for (const p of ['/', '/index.html', '/.well-known/other', '/registered', '/register/x', '/tokens', '/%2e%2e/.well-known/x']) assert.equal((await raw(p, { headers: out })).status, 401, p);
    for (const p of ['/api/settings', '/api/state', '/api/projectfiles/list', '/api/runner/poll']) assert.equal((await raw(p, { headers: out })).status, 401, p);
    assert.equal((await raw('/')).status, 200);
    ok('every other page and all data still need a key from outside; the app still opens on this computer');

    // ---- who gets in ----
    const inside = [['full link', `/mcp/${key}`, {}], ['full link, percent-encoded', `/mcp/%${key.charCodeAt(0).toString(16)}${key.slice(1)}`, {}], ['Bearer key', '/mcp', { authorization: `Bearer ${key}` }]];
    for (const [n, p, h] of inside) assert.equal((await post(p, init(), h)).status, 200, n);
    const last = key.slice(-1) === 'A' ? 'B' : 'A';
    const refused = [['wrong link', '/mcp/wrong'], ['one letter off', `/mcp/${key.slice(0, -1)}${last}`], ['one letter short', `/mcp/${key.slice(0, -1)}`], ['one letter more', `/mcp/${key}x`], ['slash added', `/mcp/${key}/`], ['something after it', `/mcp/${key}/tools`], ['empty', '/mcp/'], ['a space', '/mcp/%20'], ['zero byte', `/mcp/${key}%00`], ['not readable', '/mcp/%E0%A4%A'], ['not readable after the key', `/mcp/${key}%`], ['other case', `/mcp/${key === key.toUpperCase() ? key.toLowerCase() : key.toUpperCase()}`],
      ['no key', '/mcp'], ['key as a query', `/mcp?token=${key}`], ['wrong Bearer', '/mcp', { authorization: 'Bearer wrong' }], ['empty Bearer', '/mcp', { authorization: 'Bearer ' }], ['other scheme', '/mcp', { authorization: `Basic ${key}` }], ['key as a cookie', '/mcp', { cookie: `cortex_token=${key}` }], ['base address', '/']];
    for (const [n, p, h] of refused) for (const body of [init(), '{"jsonrpc":"2.0","id":2,"method":"tools/list"}', 'not json']) { const r = await post(p, body, h); assert.equal(r.status, 401, n); assert.ok(!r.h['mcp-session-id'] && !/"result"/.test(r.text) && !r.text.includes(key), n); }
    assert.equal((await post(`/mcp/${key}`, init(), { origin: 'https://evil.example' })).status, 403); assert.equal((await post('/register', '{}', { origin: 'https://evil.example' })).status, 403);
    assert.equal((await post('/mcp', init())).h['www-authenticate'], 'Bearer', 'unchanged');
    ok(`${inside.length} right ways in work; ${refused.length} wrong ones are refused with 401 and no session, also with unreadable addresses; other websites get 403`);

    // ---- handshakes ----
    for (const [n, p, h] of [...inside, ['this computer', '/mcp', { local: true }]]) for (const v of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
      const go = (body, extra = {}) => (h.local ? raw(p, { method: 'POST', headers: extra, body }) : post(p, body, { ...h, ...extra }));
      const a = await go(init(v)); const sid = a.h['mcp-session-id']; assert.ok(a.status === 200 && sid && a.json.result.serverInfo, `${n} ${v}`); const s = { 'mcp-session-id': sid, 'mcp-protocol-version': a.json.result.protocolVersion };
      assert.equal((await go('{"jsonrpc":"2.0","method":"notifications/initialized"}', s)).status, 202);
      assert.ok((await go('{"jsonrpc":"2.0","id":2,"method":"tools/list"}', s)).json.result.tools.length > 50);
      const call = (await go('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"project_list","arguments":{}}}', s)).json; assert.ok(call.result && !call.result.isError, JSON.stringify(call).slice(0, 200));
    }
    assert.equal((await raw(`/mcp/${key}`, { headers: out })).status, 405);
    const mine = (await post(`/mcp/${key}`, init())).h['mcp-session-id']; assert.equal((await raw('/mcp', { method: 'POST', headers: { 'mcp-session-id': mine }, body: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' })).status, 403);
    // the order a standard MCP app uses when it starts from the base address, then with the full link
    const walk = []; for (const [m, p] of [['POST', '/'], ['GET', '/.well-known/oauth-protected-resource'], ['GET', '/.well-known/oauth-authorization-server'], ['POST', '/register'], ['POST', `/mcp/${key}`]]) walk.push((await raw(p, { method: m, headers: out, body: m === 'POST' ? init() : undefined })).status);
    assert.deepEqual(walk, [401, 404, 404, 404, 200]);
    ok('handshake, notice, tool list and a tool call work 4 ways in with 4 protocol versions; a session cannot be moved to another connection');

    // ---- the log ----
    const marks = { ua: 'SECRET-ua-91', auth: 'SECRET-auth-92', cookie: 'SECRET-cookie-93', link: 'SECRET-link-94', query: 'SECRET-query-95', session: 'SECRET-session-96', body: 'SECRET-body-97', method: 'PROPFIND' };
    const loud = { 'user-agent': `Claude-User ${marks.ua} ${key}`, authorization: `Bearer ${marks.auth}`, cookie: `cortex_token=${marks.cookie}`, 'mcp-session-id': marks.session, 'x-agent-name': marks.ua };
    for (const p of [`/mcp/${marks.link}?token=${marks.query}`, `/mcp?token=${marks.query}`, `/.well-known/oauth-protected-resource/mcp/${marks.link}?x=${marks.query}`, `/register?x=${marks.query}`]) await post(p, JSON.stringify({ x: marks.body }), loud);
    await post('/mcp', init(), { ...loud, origin: 'https://secret-origin.example' }); await raw(`/mcp/${marks.link}`, { method: marks.method, headers: out }); await post('/mcp/zz', init(), { 'user-agent': 'openai-mcp/1.0' });
    const l = await log(); const { WHY } = require('../src/connector-log');
    assert.deepEqual([...new Set(l.map((e) => e.why))].sort(), Object.keys(WHY).sort(), 'every reason is recorded');
    for (const e of l) { assert.deepEqual(Object.keys(e).sort(), ['app', 'count', 'first', 'from', 'last', 'means', 'method', 'status', 'why']); assert.ok(['Claude', 'ChatGPT', 'other'].includes(e.app) && ['outside', 'this computer'].includes(e.from) && ['GET', 'POST', 'HEAD', 'DELETE', 'OPTIONS', 'other'].includes(e.method) && e.means === WHY[e.why] && Number.isInteger(e.count) && [401, 403, 404].includes(e.status) && !isNaN(Date.parse(e.first)) && !isNaN(Date.parse(e.last))); }
    assert.ok(l.some((e) => e.app === 'Claude' && e.why === 'wrong-link' && e.from === 'outside') && l.some((e) => e.app === 'ChatGPT') && l.some((e) => e.method === 'other'));
    const places = { 'the log': fs.readFileSync(logFile, 'utf8'), 'what the server printed': said };
    const walkDir = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walkDir(p); else if (f.name !== 'settings.json') places[path.relative(V, p)] = fs.readFileSync(p, 'latin1'); } }; walkDir(V);
    for (const [where, text] of Object.entries(places)) for (const bad of [key, ...Object.values(marks), 'secret-origin', '203.0.113.77']) assert.ok(!text.includes(bad), `${where} contains something the caller sent`);
    ok(`the log has ${l.length} entries and all ${Object.keys(WHY).length} reasons, in fixed words only; no link, key, header, query, body or IP in any of ${Object.keys(places).length} places looked at`);
    const n0 = l.length; const before = l.filter((e) => e.why === 'wrong-link' && e.app === 'other' && e.method === 'POST').reduce((a, e) => a + e.count, 0);
    for (let i = 0; i < 20; i++) await Promise.all(Array.from({ length: 25 }, (_, j) => post(`/mcp/guess-${i}-${j}`, init())));
    const l2 = await log(); assert.equal(l2.length, n0, 'counted, not added'); assert.equal(l2.filter((e) => e.why === 'wrong-link' && e.app === 'other' && e.method === 'POST').reduce((a, e) => a + e.count, 0), before + 500); assert.ok(fs.statSync(logFile).size < 60000);
    await stop(); await start(); assert.deepEqual(await log(), l2); await post('/mcp/zz', init()); assert.equal((await log()).length, l2.length);
    ok('500 wrong guesses change one number, not the size; the log is kept after a restart');
    fs.rmSync(logFile, { force: true }); fs.mkdirSync(logFile); assert.equal((await post('/mcp/zz', init())).status, 401); await wait(700); assert.equal((await post(`/mcp/${key}`, init())).status, 200); assert.equal((await post('/mcp', init())).status, 401);
    ok('when the log cannot be written, wrong links are still refused and the right one still works');
    console.log(`\n${passed} checks passed`);
  } finally { await stop(); try { fs.rmSync(V, { recursive: true, force: true }); } catch { /* temp */ } }
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
