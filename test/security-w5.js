'use strict';
// Security quick checks (W5), against a real app process on a temp vault and a random port:
//   - non-local requests (simulated: proxy header / foreign Host header on loopback; SIMULATION, no second device)
//     without a valid token are rejected, with a wrong token too
//   - path traversal on static files, upload names and shared project files cannot read or write outside their folders
//   - owner-only settings (backup, restart, update) refuse non-local requests
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path'); const http = require('http');
const { spawn } = require('child_process');
const { Store } = require('../src/store');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// raw request so we control the path bytes and the Host header (fetch normalises both)
const raw = (port, method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
    const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString('utf8'), headers: res.headers }));
  });
  req.on('error', reject); if (body) req.write(body); req.end();
});

(async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-')); const v = path.join(T, 'v');
  const st = new Store(v); st.create('project', { title: 'Shop' });
  const port = 41000 + Math.floor(Math.random() * 900);
  const srv = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'cortex.js'), 'serve', '--vault', v, '--port', String(port)], { stdio: 'ignore', env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CORTEX_/i.test(k))) });
  for (let i = 0; i < 80; i++) { try { if ((await raw(port, 'GET', '/api/state')).status === 200) break; } catch { /* starting */ } await sleep(250); }
  const NONLOCAL = { 'X-Forwarded-For': '203.0.113.9' };
  try {
    assert.strictEqual((await raw(port, 'GET', '/api/state')).status, 200, 'local request works without a token');
    ok('local requests need no token (baseline)');

    for (const p of ['/api/state', '/api/backups', '/api/activity', '/api/tasks']) {
      const r = await raw(port, 'GET', p, { headers: NONLOCAL });
      assert.ok(r.status === 401 || r.status === 403, `${p} via proxy without token -> ${r.status}`);
      assert.ok(!r.body.includes('shop'), 'no data leaked');
    }
    const bad = await raw(port, 'GET', '/api/state', { headers: { ...NONLOCAL, Authorization: 'Bearer not-the-token' } });
    assert.ok(bad.status === 401 || bad.status === 403, 'wrong token refused');
    const q = await raw(port, 'GET', '/api/state?token=wrong', { headers: NONLOCAL });
    assert.ok(q.status === 401 || q.status === 403, 'wrong ?token refused');
    const rebind = await raw(port, 'GET', '/api/state', { headers: { Host: 'evil.example.com' } });
    assert.ok(rebind.status === 401 || rebind.status === 403, 'DNS-rebinding style Host header refused: ' + rebind.status);
    const page = await raw(port, 'GET', '/', { headers: NONLOCAL });
    assert.strictEqual(page.status, 401, 'dashboard page itself needs pairing off-device');
    ok('SIMULATION of non-local access: no token / wrong token / foreign Host are rejected on data endpoints and the dashboard page');

    const writes = [['POST', '/api/upload'], ['POST', '/api/backups'], ['POST', '/api/restart'], ['POST', '/api/update/apply'], ['POST', '/api/projectfiles/put']];
    for (const [m, p] of writes) {
      const r = await raw(port, m, p, { headers: { ...NONLOCAL, 'Content-Type': 'application/json', 'X-Filename': 'a.txt' }, body: '{}' });
      assert.ok([401, 403].includes(r.status), `${m} ${p} non-local no token -> ${r.status}`);
    }
    ok('SIMULATION: write/owner endpoints (upload, backup, restart, update, project files) refuse non-local requests without a token');

    // static path traversal
    const pkg = fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8');
    for (const p of ['/../package.json', '/..%2fpackage.json', '/%2e%2e/package.json', '/..%5cpackage.json', '/%2e%2e%5cpackage.json', '/....//package.json', '/public/../../package.json', '/%00.js']) {
      let r; try { r = await raw(port, 'GET', p); } catch { continue; }
      assert.ok(!r.body.includes('"name": "cortex"') && r.body !== pkg && !r.body.includes('"scripts"'), `static traversal ${p} leaked a file (${r.status})`);
    }
    const vaultSecret = path.join(v, '.cortex'); fs.mkdirSync(vaultSecret, { recursive: true }); fs.writeFileSync(path.join(vaultSecret, 'probe.txt'), 'TOPSECRET');
    for (const p of ['/.cortex/probe.txt', '/../.cortex/probe.txt']) { const r = await raw(port, 'GET', p); assert.ok(!r.body.includes('TOPSECRET'), 'vault files are not served statically'); }
    ok('static file server: encoded and raw ../ traversal does not leak files outside public/');

    // upload names
    const evil = await raw(port, 'POST', '/api/upload', { headers: { 'X-Filename': encodeURIComponent('../../../evil.md'), 'Content-Type': 'application/octet-stream' }, body: 'x' });
    assert.strictEqual(evil.status, 201);
    const rel = JSON.parse(evil.body).path; assert.ok(rel.startsWith('attachments/') && !rel.includes('..'));
    assert.ok(!fs.existsSync(path.join(T, 'evil.md')) && !fs.existsSync(path.join(v, '..', 'evil.md')));
    const evil2 = await raw(port, 'POST', '/api/upload', { headers: { 'X-Filename': encodeURIComponent('a.txt'), 'X-Project': '../../etc', 'Content-Type': 'application/octet-stream' }, body: 'x' });
    assert.ok(![201].includes(evil2.status) || !JSON.parse(evil2.body).path.includes('..'), 'project header cannot steer the folder');
    const outside = fs.readdirSync(T).filter((f) => f !== 'v'); assert.deepStrictEqual(outside, [], 'nothing written outside the vault: ' + outside);
    ok('uploads: ../ in the file name or X-Project cannot write outside the vault attachments folder');

    // shared project files
    const b64 = (s) => Buffer.from(s).toString('base64');
    for (const bad of ['../x.txt', '..\\x.txt', '/abs.txt', 'C:/abs.txt', 'a/../../x.txt', 'a/./../../x', '.cortex/key']) {
      const r = await raw(port, 'POST', '/api/projectfiles/put', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: 'shop', path: bad, content: b64('x'), base_revision: 0 }) });
      assert.ok(r.status >= 400 && r.status < 500, `project file path ${bad} accepted (${r.status}): ${r.body.slice(0, 100)}`);
    }
    const g = await raw(port, 'GET', '/api/projectfiles/get?project=shop&path=' + encodeURIComponent('../../package.json'));
    assert.ok(g.status >= 400 && !g.body.includes('"scripts"'), 'reading outside via project files refused');
    ok('shared project files: absolute, drive-letter, ../ and dot-dir paths refused for write and read');
  } finally { srv.kill(); await sleep(300); try { fs.rmSync(T, { recursive: true, force: true }); } catch { /* windows lock */ } }
  console.log(`\n${passed} security checks passed`);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
