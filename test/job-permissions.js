'use strict';
// Work an AI asked for runs the commands its grant names without asking, refuses everything else at once and says what
// it needed (2.8, docs/design-2.8-grant-permissions.md). Real Cortex server, the job's own Cortex MCP server process,
// a fake agent that records the arguments it was started with and can end with permission_denials. No AI is used.
const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawn } = require('child_process');
const JP = require('../src/job-permissions');
const G = require('../src/grants');
const jobs = require('../src/jobs');
const sessions = require('../src/sessions');
const { Store } = require('../src/store');

let passed = 0; const ok = (t) => { passed++; console.log('  ✓ ' + t); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, ms = 20000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for: ' + what); await sleep(120); } };
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-jobperm-'));
const BIN = path.join(__dirname, '..', 'bin', 'cortex.js');
const procs = new Set();

(async () => {
  try {
    // ---------- 1. rules ----------
    const proj = path.join(T, 'work'); fs.mkdirSync(proj); fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ scripts: { test: 'node t.js', build: 'node b.js' } }));
    let r = JP.rules({ commands: JP.DEFAULT_COMMANDS, folder: proj });
    for (const rule of ['mcp__cortex__*', 'Bash(git status:*)', 'PowerShell(git diff:*)', 'Bash(npm test:*)', 'PowerShell(npm run test:*)']) assert.ok(r.allow.includes(rule), rule);
    for (const rule of ['Bash(npm run build:*)', 'Bash(git commit:*)']) assert.ok(!r.allow.includes(rule), 'not in the default: ' + rule);
    assert.ok(!r.allow.some((x) => /\((cat|type|head|tail|more|Get-Content|gc)[: ]/.test(x)), 'no command that reads any file');
    for (const rule of ['Bash(git push:*)', 'PowerShell(Invoke-WebRequest:*)', 'Bash(npm install:*)', 'Read(**/.env)', 'Read(~/.ssh/**)', 'mcp__claude_ai_cortex_real']) assert.ok(r.deny.includes(rule), rule);
    assert.ok(!r.allow.some((a) => r.deny.includes(a)), 'nothing both allowed and denied');
    assert.deepEqual(JP.rules({ commands: [], folder: proj }).allow, ['mcp__cortex__*'], 'a grant with no command sets (made before 2.8) allows no commands');
    r = JP.rules({ commands: ['look', 'test', 'build', 'git-local', 'inspect'], inspect: ['nvidia-smi', 'ollama list'], folder: proj });
    for (const rule of ['Bash(npm run build:*)', 'Bash(git commit:*)', 'Bash(nvidia-smi:*)', 'PowerShell(ollama list:*)']) assert.ok(r.allow.includes(rule), rule);
    assert.ok(!r.allow.some((x) => /push|config|remote/.test(x)), 'git-local has no push, config or remote');
    for (const bad of ['curl http://x', 'git status && curl x', 'ls; rm -rf /', 'echo "x"', 'a | b', '$(whoami)', 'ls `id`', 'npm install left-pad', 'x'.repeat(81)]) assert.throws(() => JP.validate({ commands: ['inspect'], inspect: [bad] }), /not a plain command|never allowed/, bad);
    assert.throws(() => JP.validate({ commands: ['everything'] }), /Unknown command set/);
    assert.deepEqual(JP.validate({}).commands, ['look', 'test']);
    ok('presets map to exact Claude Code rules; default look + test; the deny list is always there; extra commands must be plain words; old grants allow no commands');

    // ---------- 2. the job's own Cortex server ----------
    const vault = path.join(T, 'vault'); fs.mkdirSync(path.join(vault, '.cortex'), { recursive: true });
    fs.writeFileSync(path.join(vault, '.cortex', 'settings.json'), JSON.stringify({ agents: { enabled: true, folders: [proj], phoneApprovals: true }, updates: { auto: false } }));
    const store = new Store(vault);
    store.create('project', { title: 'Mine' }); store.create('project', { title: 'Other' });
    const otherTask = store.create('task', { title: 'Other task', project: 'other' });
    const otherNote = store.create('note', { title: 'Other secret', body: 'x', project: 'other' });
    const sysNote = store.create('note', { title: 'General rule', body: 'applies everywhere' });
    const mcp = spawn(process.execPath, [BIN, 'mcp', '--vault', vault, '--job', 'job-abc', '--project', 'mine', '--from', 'connector app'], { stdio: ['pipe', 'pipe', 'ignore'] }); procs.add(mcp);
    let buf = ''; const waiting = new Map(); let n = 0;
    mcp.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(line); if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } } catch { /* not json */ } } });
    const rpc = (method, params) => new Promise((res) => { const id = ++n; waiting.set(id, res); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
    const call = async (name, args) => { const m = await rpc('tools/call', { name, arguments: args }); const t = m.result.content[0].text; return { error: m.result.isError ? t : null, out: m.result.isError ? null : JSON.parse(t) }; };
    await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code' } });
    const names = (await rpc('tools/list', {})).result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...JP.JOB_TOOLS].sort());
    for (const t of ['agent_launch', 'agent_job_retry', 'goal_start', 'team_create', 'memory_delete', 'project_create', 'pause_work', 'fetcher_request', 'phone_link', 'cortex_start', 'agent_send']) {
      assert.ok(!names.includes(t), t); assert.match((await call(t, { prompt: 'x', project: 'mine' })).error, /not available to an agent running a job/, t);
    }
    let x = await call('memory_write', { title: 'Found it', content: 'job note' }); assert.equal(new Store(vault).get(x.out.id).meta.project, 'mine', 'saved in the job project');
    assert.match((await call('memory_write', { title: 'Sneak', content: 'x', project: 'other' })).error, /only use its own project \(mine\)/);
    assert.match((await call('task_create', { title: 'Sneak', project: 'Other' })).error, /only use its own project/);
    assert.match((await call('task_update', { id: otherTask.id, status: 'done' })).error, /only use its own project/);
    assert.match((await call('memory_get', { id: 'Other secret' })).error, /only use its own project/, 'by title too');
    assert.match((await call('memory_update', { id: sysNote.id, append: 'x' })).error, /only use its own project/, 'cannot change a note that applies to every project');
    assert.equal((await call('memory_get', { id: sysNote.id })).out.title, 'General rule', 'can read notes that apply to every project');
    x = await call('memory_search', { query: 'secret', scope: 'all' }); assert.ok(!JSON.stringify(x.out).includes(otherNote.id), 'search stays in its project');
    x = await call('task_create', { title: 'Follow-up' }); assert.equal(new Store(vault).get(x.out.id).meta.project, 'mine');
    assert.ok((await call('live_update', { step: 'working' })).out);
    const acts = fs.readFileSync(path.join(vault, '.cortex', 'activity.jsonl'), 'utf8');
    assert.match(acts, /Claude job job-abc for connector app/); assert.match(acts, /job\.refused/);
    mcp.kill();
    ok('the job\'s Cortex server: 18 read-and-record tools, nothing that starts, approves, widens or deletes; its own project only (writes, reads by id or title, search); refusals logged');

    // ---------- 3. launches: flags, scope, refusals reported ----------
    const argsLog = path.join(T, 'args'); fs.mkdirSync(argsLog);
    const fakeBin = path.join(T, 'fake-claude');
    fs.writeFileSync(fakeBin, `#!/usr/bin/env node
let i='';process.stdin.on('data',d=>i+=d).on('end',()=>{const fs=require('fs');const all=[...i.matchAll(/mode-([a-z]+)/g)];const w=all.length?all[all.length-1][1]:'none'; /* the brief also lists earlier jobs: the assignment comes last */
fs.writeFileSync(${JSON.stringify(argsLog)}+'/'+w+'.json',JSON.stringify({argv:process.argv.slice(2),run:process.env.CORTEX_RUN_ID}));
const deny=[{tool_name:'Bash',tool_use_id:'t1',tool_input:{command:'ollama list'}},{tool_name:'PowerShell',tool_use_id:'t2',tool_input:{command:'nvidia-smi --query-gpu=name '+'x'.repeat(200)}}];
const res=w==='blocked'?{type:'result',subtype:'success',is_error:false,result:'',permission_denials:deny}:w==='partly'?{type:'result',subtype:'success',is_error:false,result:'Did the part I could',permission_denials:deny.slice(0,1)}:{type:'result',subtype:'success',is_error:false,result:'Done '+w};
console.log(JSON.stringify({type:'system',subtype:'init',model:'fake-model'}));setTimeout(()=>{console.log(JSON.stringify(res));process.exit(0);},300);});
`, { mode: 0o755 });
    const port = 47900 + Math.floor(Math.random() * 90); const base = `http://127.0.0.1:${port}`;
    const srv = spawn(process.execPath, [BIN, 'serve', '--vault', vault, '--port', String(port)], { stdio: 'ignore', env: { ...process.env, CORTEX_CLAUDE_BIN: fakeBin } }); procs.add(srv);
    await until('server', async () => { try { return (await fetch(base + '/api/state')).ok; } catch { return false; } });
    const argvOf = (w) => JSON.parse(fs.readFileSync(path.join(argsLog, w + '.json'), 'utf8'));
    const after = (argv, flag) => { const i = argv.indexOf(flag); const out = []; for (let k = i + 1; k < argv.length && !argv[k].startsWith('--'); k++) out.push(argv[k]); return out; };
    const done = (id) => until('job end', () => { const j = jobs.get(vault, id); return ['done', 'error', 'stopped'].includes(j.status) && j; });

    let j = jobs.create(vault, { prompt: 'mode-plain', project: 'mine', from: 'connector app' }); // approved one by one: look + test
    let fin = await done(j.id); let a = argvOf('plain').argv;
    assert.equal(fin.status, 'done'); assert.equal(fin.result, 'Done plain');
    assert.deepEqual(after(a, '--permission-prompts'), ['none']); assert.deepEqual(after(a, '--permission-mode'), ['acceptEdits']);
    const allowed = after(a, '--allowedTools'); const denied = after(a, '--disallowedTools');
    for (const rule of ['mcp__cortex__*', 'Bash(git status:*)', 'Bash(npm test:*)']) assert.ok(allowed.includes(rule), rule);
    assert.ok(!allowed.includes('mcp__claude_ai_cortex'), 'the user\'s own Cortex connector is no longer allowed'); assert.ok(denied.includes('mcp__claude_ai_cortex_real') && denied.includes('Bash(git push:*)'));
    const conf = JSON.parse(after(a, '--mcp-config')[0]).mcpServers.cortex;
    assert.equal(conf.command, process.execPath); assert.deepEqual(conf.args.slice(1), ['mcp', '--vault', vault, '--job', j.id, '--project', 'mine', '--from', 'connector app']);
    assert.ok(!a.includes('--strict-mcp-config'), 'the user\'s other MCP servers stay available');
    assert.ok(sessions.get(vault, fin.runId).noAsk);

    const g = G.create(vault, { agent: 'connector app', projects: ['mine'], commands: ['look'], autoApprove: true });
    j = jobs.create(vault, { prompt: 'mode-grantlook', project: 'mine', from: 'connector app', grant: g.id });
    await done(j.id); a = after(argvOf('grantlook').argv, '--allowedTools');
    assert.ok(a.includes('Bash(git status:*)') && !a.includes('Bash(npm test:*)'), 'a grant with only "look" gets no test command');
    const old = G.create(vault, { agent: 'connector app', projects: ['mine'] });
    { const gf = path.join(vault, '.cortex', 'grants.json'); const d = JSON.parse(fs.readFileSync(gf, 'utf8')); for (const x of d.grants) if (x.id === old.id) { delete x.commands; delete x.inspect; } fs.writeFileSync(gf, JSON.stringify(d)); } // as written by 2.7 (no command sets)
    j = jobs.create(vault, { prompt: 'mode-oldgrant', project: 'mine', from: 'connector app', grant: old.id });
    await done(j.id); assert.deepEqual(after(argvOf('oldgrant').argv, '--allowedTools'), ['mcp__cortex__*']);
    ok('AI-started jobs launch with their own Cortex server, their grant\'s rules, the deny list and --permission-prompts none; approved jobs get look + test; old grants get no commands');

    j = jobs.create(vault, { prompt: 'mode-blocked', project: 'mine', from: 'connector app' });
    fin = await done(j.id); let v = jobs.view(fin);
    assert.equal(fin.status, 'error'); assert.match(fin.step, /Stopped without a result: it needed Bash: ollama list; PowerShell: nvidia-smi/);
    assert.deepEqual(v.blocked_on.map((s) => s.split(':')[0]), ['Bash', 'PowerShell']); assert.ok(v.blocked_on[1].length <= 95, 'long arguments are cut');
    assert.equal(v.needs_input, true); assert.equal(v.terminal, true);
    const retry = jobs.retry(vault, j.id, { from: 'connector app', reason: 'after the user widened the grant' }); assert.equal(retry.status, 'needs-approval');
    j = jobs.create(vault, { prompt: 'mode-partly', project: 'mine', from: 'connector app' });
    fin = await done(j.id); v = jobs.view(fin);
    assert.equal(fin.status, 'done'); assert.equal(fin.result, 'Did the part I could'); assert.deepEqual(v.blocked_on, ['Bash: ollama list']); assert.equal(v.needs_input, undefined);
    const tools = require('../src/mcp').createMcp(new Store(vault)).tools; const listed = tools.find((t) => t.name === 'agent_jobs').run({}, { agent: 'connector app' });
    assert.ok(JSON.stringify(listed).includes('ollama list') && JSON.stringify(listed).includes('needs_input'), 'agent_jobs tells the caller what was needed');
    ok('a job refused something says what (blocked_on, arguments cut); with no result it is "needs input" (failed, retryable after the user widens the grant), with a result it is done');

    // ---------- 4. the phone-approval hook refuses a job's agent at once ----------
    const hooks = require('../src/claude-hooks');
    sessions.upsert(vault, 'run-aaaaaaaaaa', { status: 'working', launched: true, noAsk: true, agent: 'claude-code' });
    sessions.upsert(vault, 'run-bbbbbbbbbb', { status: 'working', launched: true, agent: 'claude-code' });
    process.env.CORTEX_RUN_ID = 'run-aaaaaaaaaa';
    let t0 = Date.now(); let out = await hooks.runHook({ hook_event_name: 'PermissionRequest', session_id: 's1', cwd: proj, tool_name: 'Bash', tool_input: { command: 'ollama list' } }, vault);
    assert.equal(out.hookSpecificOutput.decision.behavior, 'deny'); assert.ok(Date.now() - t0 < 1500, 'at once, not after 2 minutes');
    assert.equal(fs.existsSync(path.join(vault, '.cortex', 'approvals')) ? fs.readdirSync(path.join(vault, '.cortex', 'approvals')).length : 0, 0, 'no phone request');
    process.env.CORTEX_RUN_ID = 'run-bbbbbbbbbb'; fs.writeFileSync(path.join(vault, '.cortex', 'settings.json'), JSON.stringify({ agents: { enabled: true, folders: [proj], phoneApprovals: true, approvalWaitSeconds: 10 }, updates: { auto: false } }));
    const pending = hooks.runHook({ hook_event_name: 'PermissionRequest', session_id: 's2', cwd: proj, tool_name: 'Bash', tool_input: { command: 'ls' } }, vault);
    await until('a phone request for the user\'s own run', () => fs.existsSync(path.join(vault, '.cortex', 'approvals')) && fs.readdirSync(path.join(vault, '.cortex', 'approvals')).length === 1);
    const f = path.join(vault, '.cortex', 'approvals', fs.readdirSync(path.join(vault, '.cortex', 'approvals'))[0]); fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), status: 'allow' }));
    out = await pending; assert.equal(out.hookSpecificOutput.decision.behavior, 'allow'); delete process.env.CORTEX_RUN_ID;
    ok('the approval hook refuses a job\'s agent at once with no phone request; runs the user started still ask on the phone as before');

    // ---------- 5. paired computers get the same rules ----------
    const cc = await (await fetch(base + '/api/devices/code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'computer' }) })).json();
    const rhome = path.join(T, 'runner'); const renv = { ...process.env, CORTEX_RUNNER_HOME: rhome, CORTEX_CLAUDE_BIN: fakeBin };
    const runCli = (args) => new Promise((resolve) => { const p = spawn(process.execPath, [BIN, 'runner', ...args], { env: renv, stdio: ['ignore', 'pipe', 'pipe'] }); procs.add(p); let o = ''; p.stdout.on('data', (d) => { o += d; }); p.stderr.on('data', (d) => { o += d; }); p.once('exit', (code) => resolve({ code, o })); });
    assert.equal((await runCli(['--hub', base, '--code', cc.code, '--folder', proj, '--once'])).code, 0);
    const dev = JSON.parse(fs.readFileSync(path.join(rhome, 'config.json'), 'utf8')).device.id;
    const rg = G.create(vault, { agent: 'connector app', projects: ['mine'], computers: ['Laptop'], commands: ['look', 'git-local'], autoApprove: true });
    j = jobs.create(vault, { device: dev, deviceName: 'Laptop', prompt: 'mode-remote', project: 'mine', from: 'connector app', grant: rg.id });
    let o = await runCli(['--once']); a = argvOf('remote').argv;
    assert.equal(jobs.get(vault, j.id).status, 'done', o.o); assert.deepEqual(after(a, '--permission-prompts'), ['none']);
    assert.ok(after(a, '--allowedTools').includes('Bash(git commit:*)') && !after(a, '--allowedTools').includes('Bash(npm test:*)'));
    assert.equal(JSON.parse(after(a, '--mcp-config')[0]).mcpServers.cortex.args[5], j.id, 'the runner\'s job server is scoped to the job');
    j = jobs.create(vault, { device: dev, deviceName: 'Laptop', prompt: 'mode-blocked', project: 'mine', from: 'connector app', grant: rg.id });
    fs.rmSync(path.join(argsLog, 'blocked.json')); o = await runCli(['--once']); v = jobs.view(jobs.get(vault, j.id));
    assert.equal(v.status, 'error', o.o); assert.equal(v.needs_input, true); assert.equal(v.blocked_on.length, 2);
    ok('paired computers launch with the same rules from the grant and report what was refused');

    // ---------- 6. the installed Claude Code accepts these flags (no model run: --version returns before any request) ----------
    const real = (() => { try { return require('child_process').execFileSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim(); } catch { return ''; } })();
    if (!real) console.log('  - installed Claude Code: NOT TESTED (not found)');
    else {
      const rr = JP.rules({ commands: JP.PRESETS, inspect: ['nvidia-smi'], folder: proj });
      const flags = ['--allowedTools', ...rr.allow, '--disallowedTools', ...rr.deny, '--permission-prompts', 'none', '--permission-mode', 'acceptEdits', '--mcp-config', JP.mcpConfig({ vault, job: 'job-x', project: 'mine' })];
      const res = require('child_process').spawnSync(real, [...flags, '--version'], { encoding: 'utf8', shell: /\.(cmd|bat)$/i.test(real), timeout: 30000, env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } });
      assert.equal(res.status, 0, String(res.stderr).slice(0, 300)); assert.match(res.stdout, /Claude Code/);
      const bogus = require('child_process').spawnSync(real, ['--permission-prompts', 'sometimes', '--version'], { encoding: 'utf8', shell: /\.(cmd|bat)$/i.test(real), timeout: 30000 });
      console.log(`    (installed ${res.stdout.trim()}; a wrong --permission-prompts value ${bogus.status === 0 ? 'is NOT checked with --version, so the value check is unproven' : 'is rejected'})`);
      ok('the installed Claude Code accepts every flag and rule a job is started with');
    }
    console.log(`\n${passed} checks passed`);
  } finally {
    for (const p of procs) { try { if (p.exitCode === null) p.kill(); } catch { /* gone */ } }
    await sleep(500); try { fs.rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temp */ }
  }
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
