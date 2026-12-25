'use strict';
// The Agents page in a real browser (Edge or Chrome, headless, its own temporary profile) against a real Cortex on a
// temp vault, at desktop and phone size: reading, sending, drafts, reload, reassignment while typing, no connection.
// INBOX_SHOTS=<folder> saves screenshots.
const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path');
const { freePort, spawnServer, serverReady } = require('./helpers/server');
const { spawn } = require('child_process');
const { Store } = require('../src/store'); const agents = require('../src/agents'); const sessions = require('../src/sessions'); const threads = require('../src/task-threads');
let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const env = process.env;
const browser = [env.CORTEX_TEST_BROWSER, ...[env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean).flatMap((d) => [path.join(d, 'Microsoft/Edge/Application/msedge.exe'), path.join(d, 'Google/Chrome/Application/chrome.exe')]),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'].find((f) => f && fs.existsSync(f));

(async () => {
  if (typeof WebSocket === 'undefined') { console.log('NOT TESTED: driving a browser needs Node 22 or newer, so the Agents page was not checked'); return; }
  if (!browser) { console.log('NOT TESTED: no Edge or Chrome on this computer, so the Agents page was not checked'); return; }
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-')); const V = path.join(T, 'v'); const port = freePort(); const base = `http://127.0.0.1:${port}`;
  const store = new Store(V); store.create('project', { title: 'Shop' });
  sessions.upsert(V, 'cc-aaa', { agent: 'claude-code', status: 'working', step: 'Checking the small files', title: 'Sync work' }, { kind: 'step', text: 'Checking the small files' }); sessions.upsert(V, 'mcp-1', { agent: 'openai-mcp Codex', status: 'waiting', step: 'Idle', title: 'Codex chat' });
  const mk = (title, m = {}) => store.create('task', { title, project: 'shop', status: 'doing', ...m }).id;
  const A = mk('File sync', { assignee: 'claude-code', owner_session: 'cc-aaa', body: 'Check **both** directions. <img src=x onerror="window.pwned=1">' }); const B = mk('Phone layout <img src=x onerror="window.pwned=1">', { assignee: 'openai-mcp Codex' }); const N = mk('Nobody has this');
  for (let i = 0; i < 25; i++) mk('Other task ' + i);
  const srv = spawnServer(['serve', '--vault', V, '--port', String(port)]);
  const br = spawn(browser, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${path.join(T, 'p')}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-features=BackForwardCache', 'about:blank'], { stdio: 'ignore' });
  let ws;
  try {
    await serverReady(srv, base + '/healthz');
    if (srv.exitCode !== null) throw new Error('the test server did not start (exit ' + srv.exitCode + ')'); // never test another program on the same port
    const pf = path.join(T, 'p', 'DevToolsActivePort'); for (let i = 0; i < 80 && !fs.existsSync(pf); i++) await wait(250); await wait(200);
    const [dport, dpath] = fs.readFileSync(pf, 'utf8').trim().split('\n');
    ws = new WebSocket(`ws://127.0.0.1:${dport}${dpath}`); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0; const open = new Map(); ws.onmessage = (m) => { const d = JSON.parse(m.data); const p = open.get(d.id); if (p) { open.delete(d.id); if (d.error) p[1](new Error(d.error.message)); else p[0](d.result); } };
    const send = (method, params = {}, sessionId) => new Promise((r, j) => { const n = ++id; open.set(n, [r, j]); ws.send(JSON.stringify({ id: n, method, params, sessionId })); });
    const tab = async (w, h, phone) => {
      const { browserContextId } = await send('Target.createBrowserContext'); const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId }); const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const c = (m, p) => send(m, p, sessionId); await c('Page.enable'); await c('Page.addScriptToEvaluateOnNewDocument', { source: "try { localStorage.setItem('cortex.tourDone', '1'); } catch { }" }); await c('Network.enable'); await c('Network.setBypassServiceWorker', { bypass: true }); await c('Emulation.setFocusEmulationEnabled', { enabled: true });
      await c('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: !!phone }); await c('Emulation.setTouchEmulationEnabled', { enabled: !!phone });
      const t = { c }; t.js = async (e) => { const r = await c('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(e.slice(0, 120) + ' → ' + JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result.value; };
      t.until = async (e, what) => { for (let i = 0; i < 100; i++) { if (await t.js(e).catch(() => false)) return; await wait(80); } await t.shot('failed'); throw new Error('did not happen: ' + (what || e) + ' · page: ' + (await t.js('document.querySelector("#main").innerText.slice(0,900)'))); };
      t.go = async (hash) => { await c('Page.navigate', { url: base + '/?r=' + Math.random() + hash }); await t.until("document.readyState==='complete' && document.querySelectorAll('#ib-rows [data-ib]').length>2", 'page loads'); };
      t.tap = async (sel) => { let p; for (let i = 0; i < 25; i++) { await t.js(`document.querySelector(${JSON.stringify(sel)}).scrollIntoView({block:'nearest'})`); p = await t.js(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}),r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2,h=document.elementFromPoint(x,y);return {x,y,hit:!!h&&e.contains(h),over:h&&(h.id||h.className),h:innerHeight}})()`); if (p.hit) break; await wait(60); } if (!p.hit) await t.shot('covered'); assert.ok(p.hit, sel + ' is covered or off the screen: ' + JSON.stringify(p)); for (const type of ['mousePressed', 'mouseReleased']) await c('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 }); };
      t.type = (text) => c('Input.insertText', { text }); t.enter = async (shift) => { for (const type of ['keyDown', 'keyUp']) await c('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: shift ? 8 : 0, ...(type === 'keyDown' ? { text: '\r' } : {}) }); };
      t.shot = async (name) => { if (!env.INBOX_SHOTS) return; const r = await c('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(env.INBOX_SHOTS, name + '.png'), Buffer.from(r.data, 'base64')); };
      t.see = () => t.js("({text:document.querySelector('#ib').innerText, val:document.querySelector('#ib-text').value, send:!document.querySelector('#ib-send').disabled, me:[...document.querySelectorAll('.ib-m.me .b')].map(e=>e.textContent), wide:document.documentElement.scrollWidth-innerWidth, hash:location.hash})");
      return t;
    };
    // Contrast of every text on the screen against what is really behind it (see-through layers mixed over the page colour)
    const faint = (t) => t.js(`(()=>{const P=(s)=>{const m=s.match(/[\\d.]+/g).map(Number);return m.length>3?m:[...m,1]};const mix=(a,b)=>[0,1,2].map(i=>a[i]*a[3]+b[i]*(1-a[3]));const L=(c)=>{const f=c.map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4});return .2126*f[0]+.7152*f[1]+.0722*f[2]};
      const probe=document.createElement('i');document.body.append(probe);const col=(v)=>{probe.style.color=v;return P(getComputedStyle(probe).color)};const base=[col('var(--abyss-0)'),col('var(--abyss-1)')];const out=[];
      const w=document.createTreeWalker(document.querySelector('#app'),4);let n,seen=0;while(n=w.nextNode()){if(!n.data.trim())continue;const e=n.parentElement,r=e.getBoundingClientRect(),c=getComputedStyle(e);if(!e.checkVisibility()||!r.width||r.bottom<0||r.top>innerHeight||c.color==='rgba(0, 0, 0, 0)'||e.closest(':disabled'))continue;
        const up=[];let skip=false;for(let x=e;x&&x!==document.body;x=x.parentElement){const s=getComputedStyle(x);if(s.backgroundImage!=='none'&&x.tagName!=='SELECT')skip=true;up.unshift(P(s.backgroundColor));}if(skip)continue;seen++;
        const k=Math.min(...base.map(b=>{let bg=b.slice(0,3);for(const u of up)bg=mix(u,bg);const f=mix(P(c.color),bg);const [x,y]=[L(f),L(bg)].sort((p,q)=>q-p);return (x+.05)/(y+.05)}));if(k<4.5)out.push(n.data.trim().slice(0,30)+' '+k.toFixed(2)+' '+c.color);}probe.remove();return {seen,out:[...new Set(out)]}})()`);
    const legible = async (t, what) => { await wait(400); const r = await faint(t); assert.ok(r.seen > 12, what + ': texts measured ' + r.seen); assert.equal(r.out.join(' | '), '', what + ': text too faint'); };
    const light = async (t, on) => { await t.js(`document.documentElement.dataset.theme=${on ? "'light'" : "'dark'"}`); await wait(300); };
    const row = (t) => `[data-ib="${t}"]`; const url = (t) => '#/agents/' + encodeURIComponent(t);
    const queued = (text) => agents.listCommands(V, { limit: 500 }).filter((x) => x.text === text);
    const answer = (text, reply, session, agent) => { const c = agents.claimInbox(V, agent, 20, session).fromUser.find((x) => x.instruction === text); assert.ok(c, 'delivered to ' + agent); agents.completeCommand(V, c.id, { result: reply }, agent, session); };

    // ---------- desktop ----------
    const t = await tab(1280, 800); await t.go('#/agents'); await t.shot('desktop-list');
    await t.tap(row(A)); await t.until("document.querySelector('#ib-title h2')?.textContent==='File sync'"); let s = await t.see();
    assert.match(s.text, /Claude Code · Working/); assert.match(s.text, /Working now\. Gets this at its next step/); assert.ok(!/cc-aaa/.test(s.text), 'no session id where nothing can be mixed up'); assert.match(await t.js("document.querySelector('.page-head').innerText"), /never starts an agent/); assert.equal(s.send, false); assert.ok(s.wide <= 0, 'no sideways scrolling');
    await t.tap('#ib-text'); await t.type('First line'); await t.enter(true); await t.type('second line'); assert.equal((await t.see()).val, 'First line\nsecond line');
    await t.enter(); await t.until("document.querySelector('.ib-m.me .st')?.textContent.includes('Queued')"); s = await t.see(); assert.deepEqual(s.me, ['First line\nsecond line']); assert.equal(s.val, ''); assert.equal(queued('First line\nsecond line').length, 1);
    await t.tap('#ib-text'); await t.type('half a thou'); answer('First line\nsecond line', 'Small files are **done**. <img src=x onerror="window.pwned=1">', 'cc-aaa', 'claude-code');
    await t.until("document.querySelector('.ib-m:not(.me) strong')?.textContent==='done'", 'the answer appears by itself'); s = await t.see(); assert.equal(s.val, 'half a thou', 'typing is not disturbed'); assert.equal(await t.js("document.activeElement.id"), 'ib-text'); assert.match(s.text, /Answered/);
    await t.js("document.querySelectorAll('.ib-info details').forEach(d=>d.open=true)"); await wait(200); assert.match((await t.see()).text, /Checking the small files/); assert.equal(await t.js('window.pwned'), undefined, 'text from tasks and agents is never run'); await t.shot('desktop-chat'); await legible(t, 'desktop dark'); await light(t, true); await t.shot('desktop-chat-light'); await legible(t, 'desktop light'); assert.notEqual(await t.js("getComputedStyle(document.querySelector('#ib-proj')).backgroundImage"), 'none', 'the project list keeps its arrow in the light theme'); await light(t, false);
    ok('desktop: open a task, write several lines, send with Enter; the answer appears by itself and typing is not disturbed');

    const fits = (w) => t.js(`(()=>{const r=document.querySelector('.ib-chat').getBoundingClientRect(),b=document.querySelector('#ib-pickbtn').getBoundingClientRect();const y=document.querySelector('#main').scrollTop;return r.bottom+y<=innerHeight&&b.bottom+y<=innerHeight})()`).then((x) => assert.ok(x, w)); await fits('the conversation ends above the bottom of the window');

    // ---------- isolation, unread, drafts, reload ----------
    await t.tap(row(B)); await t.until("document.querySelector('#ib-title h2')?.textContent.startsWith('Phone layout')"); s = await t.see(); assert.deepEqual(s.me, []); assert.equal(s.val, ''); assert.ok(!/Small files are/.test(await t.js("document.querySelector('.ib-chat').innerText")));
    await t.tap('#ib-text'); await t.type('For Codex'); assert.match((await t.see()).text, /Draft: half a thou/);
    threads.fromAgent(store, store.get(A), { agent: 'claude-code', session: 'cc-aaa', text: 'One more question' }); await t.until(`document.querySelector('[data-ib="${A}"] .ib-new')?.textContent==='1'`, 'unread mark'); assert.equal(await t.js("document.querySelector('#nav [data-go=agents] .count')?.textContent"), '1');
    await t.go(url(B)); await t.until("document.querySelector('#ib-title h2')?.textContent.startsWith('Phone layout')"); assert.equal((await t.see()).val, 'For Codex', 'draft survives a reload'); assert.equal(await t.js(`document.querySelector('[data-ib="${A}"] .ib-new')?.textContent`), '1');
    await t.tap('[data-ibf=unread]'); assert.deepEqual(await t.js("[...document.querySelectorAll('[data-ib]')].map(e=>e.dataset.ib)").then((x) => x.sort()), [A, B].sort()); await t.tap('[data-ibf=all]');
    await t.tap(row(A)); await t.until("document.querySelector('#ib-log').innerText.includes('One more question')"); assert.equal((await t.see()).val, 'half a thou'); await t.until("!document.querySelector('.ib-new')", 'read marks'); assert.equal(threads.unreadTotal(new Store(V)), 0);
    await t.tap('#ib-q'); await t.type('codex'); await wait(100); assert.deepEqual(await t.js("[...document.querySelectorAll('[data-ib]')].map(e=>e.dataset.ib)"), [B]); await t.js("(()=>{const q=document.querySelector('#ib-q');q.value='';q.oninput({target:q})})()");
    ok('each task keeps its own conversation and draft, also after a reload; unread marks, filter and search work');

    // a slow answer for one task must not appear in another
    await t.js(`window.realFetch=fetch; window.fetch=async(u,o)=>{const r=await realFetch(u,o); if(String(u).includes(encodeURIComponent(${JSON.stringify(A)})))await new Promise(x=>setTimeout(x,900)); return r;}`); await t.tap(row(B)); await t.until("document.querySelector('#ib-title h2')?.textContent.startsWith('Phone layout')"); await t.tap(row(A)); await wait(100); await t.tap(row(B)); await wait(1500); s = await t.see(); assert.deepEqual(s.me, []); assert.equal(s.val, 'For Codex'); assert.match(await t.js("document.querySelector('#ib-title').innerText"), /Phone layout/); await t.js('window.fetch=realFetch'); await t.tap(row(A)); await t.until("document.querySelector('#ib-title h2')?.textContent==='File sync'");

    // ---------- reassigned while typing ----------
    new Store(V).update(A, { assignee: 'openai-mcp Codex' }); await t.until("document.querySelector('[data-ibok]')", 'the change is shown'); s = await t.see(); assert.equal(s.val, 'half a thou'); assert.equal(s.send, false); await t.tap('#ib-text'); await t.enter(); await wait(200); assert.equal(queued('half a thou').length, 0, 'nothing sent before the user confirms'); await t.shot('desktop-moved');
    await t.go(url(A)); await t.until("document.querySelector('[data-ibok]')", 'still asked after a reload'); await t.tap('[data-ibok]'); await t.until("!document.querySelector('#ib-send').disabled"); await t.tap('#ib-send'); await t.until("document.querySelectorAll('.ib-m.me').length===2"); assert.equal(queued('half a thou')[0].target, 'openai-mcp Codex');
    assert.equal(agents.claimInbox(V, 'claude-code', 20, 'cc-aaa').fromUser.length, 0); answer('half a thou', 'Codex here', 'mcp-1', 'openai-mcp Codex'); await t.until("document.querySelector('#ib-log').innerText.includes('Codex here')"); assert.equal(await t.js("!!document.querySelector('[data-ibok]')"), false, 'picked up by the named agent: no question');
    // race: the owner changes after the page last looked
    await t.js("window.realFetch=fetch; window.fetch=(u,o)=>String(u).startsWith('/api/threads?')?new Promise(()=>{}):realFetch(u,o)"); await t.tap('#ib-text'); await t.type('Too late'); new Store(V).update(A, { assignee: 'claude-code', owner_session: 'cc-aaa' }); await t.tap('#ib-send'); await t.until("document.querySelector('#ib-note').textContent.includes('Nothing was sent')"); assert.equal(queued('Too late').length, 0); assert.equal((await t.see()).val, 'Too late'); await t.js('window.fetch=realFetch; inboxChanged()'); await t.until("document.querySelector('[data-ibok]')");
    ok('a task that gets another agent while you type: the text is kept, and nothing is sent until you confirm the new agent');

    // ---------- lost answer, double send ----------
    await t.tap('[data-ibok]'); await t.until("!document.querySelector('#ib-send').disabled");
    await t.js("window.fetch=async(u,o)=>{const r=await realFetch(u,o); if(String(u)==='/api/threads/send')throw new TypeError('Failed to fetch'); return r;}"); await t.tap('#ib-send'); await t.until("document.querySelector('#ib-note').textContent.includes('Not confirmed')"); assert.equal((await t.see()).val, 'Too late');
    await t.go(url(A)); await t.until("!document.querySelector('#ib-send').disabled"); await t.js("document.querySelector('#ib-send').click();document.querySelector('#ib-send').click()"); await t.until("document.querySelector('#ib-text').value===''"); await wait(200); assert.equal(queued('Too late').length, 1, 'sent once');
    await t.until("document.querySelector('[data-ibcancel]')"); await t.tap('[data-ibcancel]'); await t.until("document.querySelector('#ib-log').innerText.includes('Withdrawn')"); assert.equal(queued('Too late')[0].status, 'cancelled');
    ok('a lost confirmation, a reload and a double click still send the message once; a queued message can be withdrawn');

    // ---------- choosing an agent ----------
    await t.tap(row(N)); await t.until("document.querySelector('#ib-hint').textContent.includes('Choose an agent')"); assert.equal(await t.js("document.querySelector('#ib-text').disabled"), true); await t.tap('#ib-pickbtn'); await t.until("document.querySelector('[data-ibto]')"); await t.shot('desktop-pick'); await t.tap('[data-ibto="claude-code@cc-aaa"]');
    await t.until("!document.querySelector('#ib-text').disabled"); assert.equal(new Store(V).get(N).meta.owner_session, 'cc-aaa'); assert.equal(await t.js("document.querySelector('#ib-pick').hidden"), true);
    sessions.upsert(V, 'cc-aaa', { status: 'done', step: 'Session ended' }); await t.until("document.querySelector('#ib-hint').textContent.includes('has ended')", 'ended session'); assert.equal(await t.js("document.querySelector('#ib-text').disabled"), true); sessions.upsert(V, 'cc-aaa', { status: 'working', step: 'Back' });
    await t.tap('[data-go="agents/control"]'); await t.until("document.querySelector('#hub-list')", 'management page'); assert.equal((await (await fetch(base + '/api/agents')).json()).running.length, 0, 'no agent was started'); await t.tap('.page-head [data-go=agents]'); await t.until("document.querySelector('#ib')");
    // the list: status pill, time of the last message, keyboard, no connection
    await t.until(`document.querySelector('[data-ib="${A}"] .spill')`, 'status pill');
    const cell = await t.js(`(()=>{const e=document.querySelector('[data-ib="${A}"]');return {pill:e.querySelector('.spill.working')?.textContent,time:!!e.querySelector('time')?.textContent}})()`); assert.deepEqual(cell, { pill: 'Working', time: true });
    const focused = () => t.js("document.activeElement.dataset.ib||document.activeElement.tagName"); await t.js("document.querySelector('[data-ib]').focus()"); const first = await focused();
    const key = async (k, code) => { for (const type of ['rawKeyDown', 'keyUp']) await t.c('Input.dispatchKeyEvent', { type, key: k, code: k, windowsVirtualKeyCode: code }); };
    await key('ArrowDown', 40); const second = await focused(); assert.notEqual(second, first); assert.ok(second.startsWith('tasks/'), second); await key('ArrowUp', 38); assert.equal(await focused(), first); await key('ArrowDown', 40);
    new Store(V).update(N, { title: 'Nobody has this, renamed' }); await t.until("document.querySelector('#ib-rows').innerText.includes('renamed')"); assert.equal(await focused(), second, 'an update does not take the keyboard away');
    await t.c('Page.navigate', { url: 'about:blank' }); const { identifier } = await t.c('Page.addScriptToEvaluateOnNewDocument', { source: "window.realFetch=fetch;window.fetch=(u,o)=>String(u).startsWith('/api/threads')?(window.down===false?realFetch(u,o):new Promise((r,j)=>setTimeout(()=>j(new TypeError('Failed to fetch')),700))):realFetch(u,o)" });
    await t.c('Page.navigate', { url: base + '/?r=off#/agents' }); await t.until("document.querySelector('#ib-rows')?.innerText.includes('Loading')", 'says it is loading, not that there are no tasks'); await t.until("document.querySelector('#ib-rows').innerText.includes('No connection to Cortex')"); await t.js('window.down=false'); await t.tap('#ib-rows [data-ibretry]'); await t.until("document.querySelectorAll('#ib-rows [data-ib]').length>2", 'Try again loads the list');
    await t.c('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    ok('the list shows status and time, works with the arrow keys, keeps the focus when it changes, and says when it is loading or has no connection');
    ok('an agent can be chosen for a task; an ended session cannot be written to; the management page is one click away; nothing starts');

    // ---------- phone ----------
    for (const [w, h] of [[375, 812], [360, 640], [820, 1180]]) {
      const m = await tab(w, h, true); await m.go('#/agents'); const at = (sel) => m.js(`(()=>{const e=document.querySelector(${JSON.stringify(sel)}),r=e.getBoundingClientRect();return {t:r.top,b:r.bottom,l:r.left,r:r.right,h:r.height,on:r.width>0}})()`);
      assert.equal((await at('.ib-chat')).on, false); assert.equal((await at('.ib-side')).on, true); await wait(400); await m.shot(`phone-${w}-list`); await legible(m, `${w} dark list`); await light(m, true); await m.shot(`phone-${w}-list-light`); await legible(m, `${w} light list`);
      if (w <= 760) { await m.tap('#tabs [data-menu=more]'); await legible(m, `${w} light menu`); await m.shot(`phone-${w}-menu-light`); await light(m, false); await legible(m, `${w} dark menu`); await m.shot(`phone-${w}-menu`); await m.tap('#tabs [data-menu=more]'); }
      const small = () => m.js("[...document.querySelectorAll('#ib button,#ib select,#ib input,#ib summary,.ib-top button,#ib-alert button')].filter(e=>e.getBoundingClientRect().width).map(e=>[e.textContent.trim().slice(0,20)||e.id,Math.round(e.getBoundingClientRect().height)]).filter(x=>x[1]<44)"); assert.deepEqual(await small(), [], `${w}: list buttons too small to tap`);
      await m.js(`document.querySelector('[data-ib="${A}"]').scrollIntoView()`); await m.tap(row(A)); await m.until("document.querySelector('#ib-title h2')?.textContent==='File sync'"); assert.equal((await at('.ib-side')).on, false); s = await m.see(); assert.ok(s.wide <= 0, `${w}: sideways scrolling ${s.wide}`);
      if (w <= 760) assert.equal((await at('.page-head')).on, false, 'on a phone the conversation gets the whole page');
      const send1 = await at('#ib-send'); const dock = await at('#dock'); const back = await at('.ib-back'); if (w <= 760) assert.ok(send1.b <= dock.t, `${w}x${h}: Send is behind the menu (${send1.b} > ${dock.t})`); assert.ok(send1.b <= h && send1.h > 43.5 && back.h > 43.5 && back.t >= 0, `${w}x${h}: buttons can be reached ${JSON.stringify({ send1, back, main: await m.js("[document.querySelector('#main').scrollTop,document.querySelector('#shell').scrollTop,document.documentElement.scrollTop,document.querySelector('#main').scrollHeight,document.querySelector('#main').clientHeight]") })}`); assert.ok((await at('#ib-log')).h >= 100, `${w}x${h}: room for messages`);
      assert.equal(await m.js("(()=>{const l=document.querySelector('#ib-log');return l.scrollHeight-l.scrollTop-l.clientHeight<5})()"), true, 'opens at the newest message'); await legible(m, `${w} light chat`); await m.shot(`phone-${w}-chat-light`); await light(m, false); await m.shot(`phone-${w}-chat`); await legible(m, `${w} dark chat`); assert.deepEqual(await small(), [], `${w}: conversation buttons too small to tap`); assert.equal(await m.js('document.documentElement.scrollHeight-innerHeight'), 0, 'the page around it does not scroll');
      const words = `From a ${w} phone`; await m.tap('#ib-text'); await m.type(words); await m.enter(); assert.equal(queued(words).length, 0, 'Enter is a new line on a touch screen'); await m.tap('#ib-send'); await m.until(`[...document.querySelectorAll('.ib-m.me .b')].some(e=>e.textContent===${JSON.stringify(words)})`); assert.equal(queued(words).length, 1);
      const logH = (await at('#ib-log')).h; if (w === 375) assert.ok(logH >= 390, 'room for messages on a phone: ' + logH);
      await m.tap('.ib-back'); await m.until("location.hash==='#/agents'"); await wait(100); assert.equal((await at('.ib-side')).on, true);
      const deep = await m.js("(()=>{const l=document.querySelector('#ib-rows');l.scrollTop=700;return [l.scrollTop,l.querySelectorAll('[data-ib]')[14].dataset.ib]})()"); assert.ok(deep[0] > 200, 'the list is long enough to scroll'); await m.tap(row(deep[1])); await m.until(`location.hash===${JSON.stringify(url(deep[1]))}`); const was = await m.js("document.querySelector('#ib-rows').scrollTop"); await wait(300); await m.tap('.ib-back'); await wait(400); const now = await m.js("document.querySelector('#ib-rows').scrollTop"); assert.ok(now > 200, `Back returns to the same place in the list (${deep[0]}, ${was}, ${now})`);
    }
    ok('phone and tablet: list, then conversation, then back; nothing is cut off or hidden behind the menu; sending works; every text has 4.5:1 contrast in both themes and every button is 44 px high');
    // ---------- a long conversation with every state ----------
    { const L = mk('Move the project-file sync to parts so that very large recordings and design files arrive on the other computer', { assignee: 'claude-code', owner_session: 'cc-aaa', priority: 'high' }); const say = (i, text) => threads.send(new Store(V), { task: L, project: 'shop', to: 'claude-code@cc-aaa', id: 'long-message-' + i, text });
      for (let i = 0; i < 12; i++) { say(i, `Question ${i}: how far is part ${i} of the upload, and does it continue after a restart?`); const c = agents.claimInbox(V, 'claude-code', 20, 'cc-aaa').fromUser.find((x) => x.instruction.startsWith(`Question ${i}:`)); agents.completeCommand(V, c.id, { result: i === 10 ? 'The test computer is switched off, so I could not check this.' : `Part ${i} is done. It **continues** after a restart.`, failed: i === 10 }, 'claude-code', 'cc-aaa'); }
      say(12, 'Please also check a file name with spaces.');
      for (const [w, h, phone] of [[1280, 800], [1024, 768], [375, 812, true]]) { const x = await tab(w, h, phone); await x.go(url(L)); await x.until("document.querySelectorAll('.ib-m').length===25", 'the whole conversation'); await x.until("document.querySelector('#ib-log').innerText.includes('Failed')"); assert.match((await x.see()).text, /Claude Code could not do it/); assert.ok((await x.see()).wide <= 0, w + ': sideways scrolling'); assert.ok(await x.js("document.querySelector('.ib-head').getBoundingClientRect().height") < 100, w + ': a long title leaves room for the messages');
        for (const on of [false, true]) { await light(x, on); await legible(x, `long ${w} ${on ? 'light' : 'dark'}`); await x.shot(`long-${w}-${on ? 'light' : 'dark'}`); } }
      ok('a long conversation with answered, failed and queued messages is readable at 1280, 1024 and 375 px in both themes'); }

    // ---------- every page, both themes ----------
    const PAGES = ['home', 'projects', 'board', 'memory', 'graph', 'mind', 'fetcher', 'skills', 'live', 'chat', 'agents/control', 'workflows', 'morning', 'team', 'settings'];
    const tour = async (on) => { const p = await tab(1280, 800); await p.go('#/agents'); await light(p, on); const bad = []; for (const x of PAGES) { await p.js(`location.hash='#/${x}'`); await wait(900); const r = await faint(p); if (r.seen < 12 || r.out.length) bad.push(`${on ? 'light' : 'dark'} ${x} (${r.seen}): ${r.out.join(' | ')}`); await p.shot(`page-${x.replace('/', '-')}-${on ? 'light' : 'dark'}`); } return bad; };
    assert.equal((await Promise.all([tour(true), tour(false)])).flat().join('\n'), '', 'text too faint'); ok(`all ${PAGES.length} other pages: every text has 4.5:1 contrast in both themes`);
    console.log(`\n${passed} checks passed`);
  } finally { try { ws.close(); } catch { /* not open */ } br.kill(); srv.kill(); await wait(600); try { fs.rmSync(T, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* the browser may still hold its profile */ } }
})().then(() => process.exit(0)).catch((e) => { console.error('FAILED:', e); process.exit(1); });
