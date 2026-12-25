'use strict';
// For tests that start a Cortex server: a port nobody else uses, and a clear error when the server does not come up.
const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawn, execFileSync } = require('child_process');
const CLI = path.join(__dirname, '..', '..', 'bin', 'cortex.js');

// Below 32768 on purpose: Linux (32768-60999) and Windows (49152-65535) give the ports above it to outgoing connections,
// so one that was free a moment ago can be taken before the server starts. Each candidate is opened once to check it.
const PICK = `const net=require('net');const open=(p,h)=>new Promise((r)=>{const s=net.createServer();s.once('error',()=>r(false));s.listen({port:p,host:h,exclusive:true},()=>s.close(()=>r(true)));});
(async()=>{for(let i=0;i<200;i++){const p=20000+Math.floor(Math.random()*12000);if(await open(p,'127.0.0.1')&&await open(p,'0.0.0.0')){console.log(p);return;}}process.exit(1);})();`;
// The port stays reserved for this test (a small file in the temp folder) until it ends: tests that run at the same time never get the same one.
function freePort() {
  for (let i = 0; i < 50; i++) {
    const p = Number(execFileSync(process.execPath, ['-e', PICK], { encoding: 'utf8', windowsHide: true })); const mine = path.join(os.tmpdir(), `cortex-test-port-${p}`);
    try { fs.closeSync(fs.openSync(mine, 'wx')); } catch (e) { if (e.code === 'EEXIST') continue; throw e; }
    process.on('exit', () => { try { fs.unlinkSync(mine); } catch { /* gone */ } });
    return p;
  }
  throw new Error('no free port found for the test server');
}

// Starts `cortex <args>`; what it prints goes to a file, read back by srv.said().
let n = 0;
function spawnServer(args, opts = {}) {
  const log = path.join(os.tmpdir(), `cortex-test-server-${process.pid}-${++n}.log`); const fd = fs.openSync(log, 'w');
  const srv = spawn(process.execPath, [CLI, ...args], { windowsHide: true, ...opts, stdio: ['ignore', fd, fd] }); fs.closeSync(fd);
  srv.on('error', (e) => { srv.failed = e; });
  srv.said = () => { try { return fs.readFileSync(log, 'utf8').trim(); } catch { return ''; } };
  process.on('exit', () => { try { fs.unlinkSync(log); } catch { /* still open or gone */ } });
  return srv;
}

// Waits until the server answers. `ask` is an address, or a function that gives true once it answers.
// Throws at once when the server has exited, and stops it when it never answers; both say what it printed.
async function serverReady(srv, ask, { ms = 30000 } = {}) {
  const t0 = Date.now(); const said = () => `. It printed:\n${srv.said() || '(nothing)'}`; let last = '';
  for (;;) {
    if (srv.failed) throw new Error('the test server could not start: ' + srv.failed.message);
    if (srv.exitCode !== null || srv.signalCode !== null) throw new Error(`the test server stopped before it answered (exit ${srv.exitCode === null ? srv.signalCode : srv.exitCode})${said()}`);
    try { if (typeof ask === 'function') { if (await ask()) return; last = 'not ready'; } else { const r = await fetch(ask, { signal: AbortSignal.timeout(5000) }); if (r.ok) return; last = 'HTTP ' + r.status; } } catch (e) { last = (e.cause && e.cause.code) || e.message; }
    if (Date.now() - t0 > ms) { srv.kill(); throw new Error(`the test server did not answer within ${ms / 1000} s (last try: ${last})${said()}`); }
    await new Promise((r) => setTimeout(r, 100));
  }
}
module.exports = { freePort, spawnServer, serverReady };
