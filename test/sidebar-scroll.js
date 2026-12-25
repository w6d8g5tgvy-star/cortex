'use strict';
// The sidebar in a real browser (Edge or Chrome, headless, its own temporary profile): every part can be reached with the
// wheel, by touch and with the keyboard at short and normal heights, several widths and zoom levels, and the page itself
// scrolls on its own. SIDEBAR_SHOW=1 prints what was measured for every size instead of stopping at the first problem.
// BROWSER_SLOW=20 slows the browser down 20 times, to find checks that depend on speed.
const assert = require('assert'); const fs = require('fs'); const os = require('os'); const path = require('path');
const { freePort, spawnServer, serverReady } = require('./helpers/server'); const { soon } = require('./helpers/soon');
const { spawn } = require('child_process');
const SHOW = !!process.env.SIDEBAR_SHOW; let passed = 0; const ok = (n) => { passed++; console.log('  ✓', n); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const env = process.env;
const browser = [env.CORTEX_TEST_BROWSER, ...[env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean).flatMap((d) => [path.join(d, 'Microsoft/Edge/Application/msedge.exe'), path.join(d, 'Google/Chrome/Application/chrome.exe')]),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'].find((f) => f && fs.existsSync(f));

// [window width, window height, zoom %]. Zooming in by 200% halves the room the page has, and that is how it is set here.
const SIZES = [];
for (const h of env.SIDEBAR_FEW ? [520, 1080] : [400, 520, 640, 768, 900, 1080]) SIZES.push([1280, h, 100]);
for (const w of [761, 800, 1024, 1920]) for (const h of [520, 1080]) SIZES.push([w, h, 100]);
for (const z of [50, 80, 90, 110, 125, 150, 175]) SIZES.push([1366, 768, z]);
if (env.SIDEBAR_FEW) SIZES.length = 2; else SIZES.push([1920, 1080, 150], [1920, 1080, 200], [2560, 1440, 250], [1141, 780, 150]);
const PHONE = [[375, 812, 100], [760, 500, 100], [1280, 720, 200], [1280, 1024, 400]];

(async () => {
  if (typeof WebSocket === 'undefined') { console.log('NOT TESTED: driving a browser needs Node 22 or newer, so the sidebar was not checked'); return; }
  if (!browser) { console.log('NOT TESTED: no Edge or Chrome on this computer, so the sidebar was not checked'); return; }
  const T = fs.mkdtempSync(path.join(os.tmpdir(), 'sidebar-')); const port = freePort(); const base = `http://127.0.0.1:${port}`;
  const srv = spawnServer(['serve', '--vault', path.join(T, 'v'), '--port', String(port)]);
  const br = spawn(browser, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${path.join(T, 'p')}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-features=BackForwardCache', 'about:blank'], { stdio: 'ignore' });
  let ws;
  try {
    await serverReady(srv, base + '/healthz');
    if (srv.exitCode !== null) throw new Error('the test server did not start (exit ' + srv.exitCode + ')'); // never test another program on the same port
    const pf = path.join(T, 'p', 'DevToolsActivePort'); const [dport, dpath] = await soon(() => fs.readFileSync(pf, 'utf8').trim().split('\n'), (x) => x.length === 2, 30000);
    ws = new WebSocket(`ws://127.0.0.1:${dport}${dpath}`); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0; const open = new Map(); ws.onmessage = (m) => { const d = JSON.parse(m.data); const p = open.get(d.id); if (p) { open.delete(d.id); if (d.error) p[1](new Error(d.error.message)); else p[0](d.result); } };
    const send = (method, params = {}, sessionId) => new Promise((r, j) => { const n = ++id; open.set(n, [r, j]); ws.send(JSON.stringify({ id: n, method, params, sessionId })); });

    const tab = async () => {
      // own context per tab: a browser allows six connections per address, and every Cortex page keeps one open
      const { browserContextId } = await send('Target.createBrowserContext'); const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId }); const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const c = (m, p) => send(m, p, sessionId); await c('Page.enable'); await c('Page.addScriptToEvaluateOnNewDocument', { source: "try { if (location.search.includes('tour')) localStorage.removeItem('cortex.tourDone'); else localStorage.setItem('cortex.tourDone', '1'); } catch { }" }); /* the welcome tour lies over the page: only shown where it is part of the check */ if (env.BROWSER_SLOW) await c('Emulation.setCPUThrottlingRate', { rate: Number(env.BROWSER_SLOW) }); await c('Network.enable'); await c('Network.setBypassServiceWorker', { bypass: true }); await c('Emulation.setFocusEmulationEnabled', { enabled: true });
      const js = async (e) => { const r = await c('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 300)); return r.result.value; };
      const t = { c, js };
      t.size = async ([w, h, z], touch, tour) => {
        await c('Emulation.setDeviceMetricsOverride', { width: Math.round(w * 100 / z), height: Math.round(h * 100 / z), deviceScaleFactor: z / 100, mobile: false }); await c('Emulation.setTouchEmulationEnabled', { enabled: !!touch });
        await c('Page.navigate', { url: base + (tour ? '/?tour=' : '/?r=') + Math.random() + '#/settings' });
        let ready = false; for (let i = 0; i < 300 && !ready; i++) { ready = await js(`document.readyState==='complete' && document.querySelectorAll('#nav [data-go]').length>10 && document.querySelector('#main').children.length>0`).catch(() => false); if (!ready) await wait(100); }
        if (!ready) throw new Error(`the page did not load at ${w}x${h} ${z}%: ` + await js(`[document.readyState, document.querySelectorAll('#nav [data-go]').length, document.querySelector('#main')&&document.querySelector('#main').scrollHeight, location.href].join(' ')`).catch(String));
        // a long page at every size, so scrolling it can be checked
        await js(`document.head.insertAdjacentHTML('beforeend', '<style>#main::after { content: ""; display: block; height: 3000px; }</style>'); document.fonts.ready.then(() => 1)`);
      };
      t.see = () => js(`(() => { const $=(s)=>document.querySelector(s), R=(e)=>{const r=e.getBoundingClientRect();return {l:r.left,t:r.top,r:r.right,b:r.bottom,w:r.width};}; const nav=$('#nav'), dock=R($('#dock')), n=R(nav), D=document.scrollingElement;
        const shown=(e)=>{const r=R(e); if(r.t<-0.6||r.b>innerHeight+0.6||r.t<dock.t-0.6||r.b>dock.b+0.6||r.l<dock.l-0.6||r.r>dock.r+0.6)return false; if(nav.contains(e)&&(r.t<n.t-0.6||r.b>n.b+0.6||r.l<n.l-0.6||r.r>n.r+0.6))return false; const x=document.elementFromPoint((r.l+r.r)/2,(r.t+r.b)/2); return !!x&&e.contains(x);};
        const b=[...nav.querySelectorAll('[data-go]')]; const a=document.activeElement;
        return {css:innerWidth+'x'+innerHeight, names:b.map(e=>e.dataset.go), shown:b.filter(shown).map(e=>e.dataset.go), top:nav.scrollTop, left:nav.scrollLeft, max:nav.scrollHeight-nav.clientHeight, maxX:nav.scrollWidth-nav.clientWidth, page:D.scrollTop+document.body.scrollTop, pageMax:D.scrollHeight-innerHeight, main:$('#main').scrollTop, theme:shown($('#theme-btn')), spill:Math.round(Math.max(0,...[...b,$('#theme-btn')].map(e=>(nav.contains(e)&&getComputedStyle(nav).overflowY!=='visible'?Math.min(R(e).b,n.b):R(e).b)-dock.b))), focus:a&&a.dataset?a.dataset.go||a.id:'', focusShown:!!a&&a!==document.body&&shown(a), focusRing:!!a&&a!==document.body&&(()=>{const r=R(a);return !nav.contains(a)||(r.t-4>=n.t-0.6&&r.b+4<=n.b+0.6&&r.l-4>=n.l-0.6&&r.r+4<=n.r+0.6);})(), marker:(()=>{const e=nav.querySelector('.active');return !e||n.l<=R(e).l-11.4;})(), cut:b.filter(e=>{const s=e.querySelector('span');return s.scrollWidth>s.clientWidth+1&&getComputedStyle(s).overflow!=='visible'||R(s).r>R(e).r+0.6;}).map(e=>e.dataset.go), w:R(b[0]).w, nx:(n.l+n.r)/2, ny:Math.min(innerHeight-8,(n.t+Math.min(n.b,dock.b))/2), mx:(R($('#main')).l+R($('#main')).r)/2, my:innerHeight/2, hash:location.hash}; })()`);
      // One turn of the wheel or drag of a finger (`go`). Where there is room to scroll, wait for it to begin (up to 5 s: a busy computer draws late), then until it rests.
      t.scroll = async (x, y, dy, go) => {
        const pos = () => js("JSON.stringify([document.querySelector('#nav').scrollTop,document.querySelector('#nav').scrollLeft,document.querySelector('#main').scrollTop])"); const before = await pos();
        const room = await js(`(()=>{const h=document.elementFromPoint(${x},${y}),e=h&&h.closest('#nav,#main');return !!e&&(${dy}>0?e.scrollHeight-e.clientHeight-e.scrollTop>1:${dy}<0&&e.scrollTop>0)})()`);
        await go();
        if (room) for (let i = 0; i < 100 && (await pos()) === before; i++) await wait(50);
        let last; let same = 0; for (let i = 0; i < 80 && same < 3; i++) { await wait(50); const s = await pos(); same = s === last ? same + 1 : 0; last = s; }
      };
      t.wheel = (x, y, dy) => t.scroll(x, y, dy, () => c('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy }));
      t.key = async (key, shift) => { const k = { Tab: 9, Enter: 13 }[key]; const p = { key, code: key, windowsVirtualKeyCode: k, modifiers: shift ? 8 : 0 }; await c('Input.dispatchKeyEvent', { type: key === 'Enter' ? 'keyDown' : 'rawKeyDown', ...p, ...(key === 'Enter' ? { text: '\r' } : {}) }); await c('Input.dispatchKeyEvent', { type: 'keyUp', ...p }); };
      return t;
    };
    const rows = [];
    const check = async (t, size) => {
      const bad = []; const need = (c, n) => { if (!c) { bad.push(n); if (!SHOW) assert.fail(`${size.join(' x ')}%: ${n}`); } };
      await t.size(size); const a = await soon(t.see, (x) => x.spill === 0 && x.pageMax <= 18 && x.theme && x.marker && !x.cut.length); const names = a.names; const lastName = names[names.length - 1]; const row = { size: `${size[0]}x${size[1]} @${size[2]}%`, css: a.css, shownAtStart: `${a.shown.length}/${names.length}`, spill: a.spill };
      need(a.spill === 0, `the menu spills ${a.spill} px out of its panel`); need(a.pageMax <= 18, `the whole document is ${a.pageMax} px too tall`); /* 18: the hidden icon sheet at the end of index.html, nothing to see or focus there */ need(a.theme, 'Theme is not visible'); need(a.marker, 'the active marker is cut off'); need(!a.cut.length, 'labels cut: ' + a.cut);
      // wheel over the sidebar: to the end and back, the page stays where it is
      const reach = new Set(a.shown); let s = a;
      for (let i = 0; i < 14; i++) { const was = s.top; await t.wheel(a.nx, a.ny, 160); s = await t.see(); s.shown.forEach((x) => reach.add(x)); if (s.top === was) break; }
      row.wheel = `${reach.size}/${names.length}`; need(reach.size === names.length, 'not reached with the wheel: ' + names.filter((x) => !reach.has(x))); need(s.shown.includes(lastName), 'the last part is not visible at the end'); need(s.main === 0 && s.page === 0, 'the wheel over the sidebar moved the page');
      await t.js('renderNav()'); const re = await t.see(); need(re.top === s.top, 'a refresh of the menu lost its place');
      await t.wheel(a.nx, a.ny, -4000); s = await t.see(); need(s.top === 0 && s.shown.includes(names[0]), 'could not scroll back up');
      // wheel over the page: the sidebar stays
      await t.wheel(a.mx, a.my, 300); s = await t.see(); row.main = Math.round(s.main); need(s.main > 0, 'the page does not scroll'); need(s.top === 0 && s.page === 0, 'scrolling the page moved the sidebar'); await t.wheel(a.mx, a.my, -4000);
      // keyboard: Tab through every part to Theme, and back
      await t.js(`document.querySelector('#nav [data-go]').focus()`); const seen = []; let hidden = []; let moved = 0; let ring = [];
      for (const [shift, n] of [[false, names.length], [true, names.length]]) for (let i = 0; i < n; i++) { const f = await soon(t.see, (x) => x.focusShown && x.focusRing, 5000); if (!shift) seen.push(f.focus); if (!f.focusShown) hidden.push(f.focus); if (!f.focusRing) ring.push(f.focus); moved = Math.max(moved, f.page); await t.key('Tab', shift); }
      s = await soon(t.see, (x) => x.focus === names[0]); row.tabMovesDocument = moved; row.hiddenFocus = [...new Set(hidden)].length;
      need(seen.join() === names.join(), 'Tab order: ' + seen); need(!hidden.length, 'focus went out of sight: ' + hidden); need(!ring.length, 'focus ring cut: ' + [...new Set(ring)]); need(moved === 0, `Tab scrolled the whole document by ${moved} px`); need(s.focus === names[0], 'Shift+Tab came back to ' + s.focus);
      for (let i = 0; i < names.length - 2; i++) await t.key('Tab'); const at = (await t.see()).focus; await t.key('Enter'); s = await soon(t.see, (x) => x.hash === '#/' + at); need(at === names[names.length - 2] && s.hash === '#/' + at, `Enter on ${at} opened ${s.hash}`);
      row.scrollbar = a.max > 0; row.width = Math.round(a.w); row.problems = bad; rows.push(row);
    };
    const queue = [...SIZES]; const run = async () => { const t = await tab(); while (queue.length) await check(t, queue.shift()); return t; };
    const tabs = await Promise.all([run(), run(), run(), run()]);
    if (SHOW) { for (const r of rows) console.log([r.size.padEnd(17), ('page ' + r.css).padEnd(14), `at start ${r.shownAtStart}`.padEnd(15), `wheel ${r.wheel}`.padEnd(12), `spill ${r.spill}`.padEnd(10), `Tab moves document ${r.tabMovesDocument}`.padEnd(24), `main ${r.main}`.padEnd(9), `width ${r.width}`, r.problems.length ? `PROBLEMS ${r.problems.length}${env.SIDEBAR_WHY ? ': ' + r.problems.join(' | ') : ''}` : 'ok'].join(' ')); }
    else ok(`${SIZES.length} window and zoom sizes (${rows.filter((r) => r.scrollbar).length} too short for the whole menu): wheel to the last part and back, the page scrolls on its own, Tab and Shift+Tab keep every part in sight inside the panel, Enter opens it`);

    const t = tabs[0]; const problems = [];
    const need = (c, n) => { if (!c) { if (SHOW) { problems.push(n); console.log('  problem:', n); } else assert.fail(n); } };
    await t.c('Page.bringToFront');
    for (const size of [[1280, 520, 100], [1366, 768, 150], [1024, 640, 100]]) {
      await t.size(size, true); const a = await t.see(); const drag = (x, y, d) => t.scroll(x, y, -d, async () => { // one finger, down, 12 moves, up
        await t.c('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }); for (let k = 1; k <= 12; k++) { await t.c('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + d * k / 12 }] }); await wait(16); }
        await t.c('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); await wait(250);
      });
      for (let i = 0; i < 4; i++) await drag(a.nx, a.ny, -Math.min(250, a.ny)); let s = await t.see(); need(s.shown.includes('settings') && s.main === 0 && s.page === 0, `touch ${size}: the last part is not reached`);
      for (let i = 0; i < 4; i++) await drag(a.nx, a.ny, Math.min(250, a.ny)); s = await t.see(); need(s.top === 0 && s.shown.includes('home'), `touch ${size}: not back at the top`);
      await drag(a.mx, a.my, -150); s = await t.see(); need(s.main > 0 && s.top === 0, `touch ${size}: the page does not scroll on its own`);
    }
    if (!SHOW) ok('a finger scrolls the menu to the last part and back, and the page on its own');
    // phones and high zoom: a bar with the main parts and More, which opens the whole menu
    const phone = [];
    for (const size of PHONE) {
      await t.size(size, false, true); need(await soon(() => t.js("!!document.querySelector('#tour')"), Boolean), 'the welcome tour is open, as for a new user'); const names = (await t.see()).names;
      const bar = await soon(() => t.js(`(()=>{const d=document.querySelector('#dock').getBoundingClientRect();return [...document.querySelectorAll('#tabs button')].map(e=>{const r=e.getBoundingClientRect(),s=e.querySelector('span');return {n:e.dataset.go||e.dataset.menu,in:r.left>=d.left&&r.right<=d.right+0.6&&r.bottom<=innerHeight,h:r.height,cut:s.scrollWidth>s.clientWidth+1}})})()`), (x) => x.length === 5 && x.every((b) => b.in && b.h >= 44 && !b.cut));
      need(bar.map((b) => b.n).join() === 'home,projects,board,agents,more', `phone bar ${size}: ${bar.map((b) => b.n)}`); need(bar.every((b) => b.in && b.h >= 44 && !b.cut), `phone bar ${size}: ${JSON.stringify(bar)}`);
      const click = async (sel) => { const p = await soon(() => t.js(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;return {x,y,hit:e.contains(document.elementFromPoint(x,y))}})()`), (x) => x.hit, 5000); if (!p.hit) return false; for (const type of ['mousePressed', 'mouseReleased']) await t.c('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 }); return true; };
      const isOpen = (want) => soon(() => t.js("document.querySelector('#nav').getBoundingClientRect().height>0"), (x) => x === want);
      need(!(await isOpen(false)), 'the menu starts closed'); const opened = [];
      for (const n of names) { need(await click('#tabs [data-menu=more]') && await isOpen(true), `${size}: More does not open`); need(await click(`#nav [data-go=${n}]`), `${size}: ${n} cannot be tapped in the menu`); if (await soon(() => t.js("render.last+' '+location.hash"), (x) => x === `${n} #/${n}`) === `${n} #/${n}` && !(await isOpen(false))) opened.push(n); /* the page is drawn: the bar is drawn again with it */ }
      need(opened.length === names.length, `phone menu ${size}: opened ${opened}`);
      await click('#tabs [data-menu=more]'); need(await isOpen(true), `${size}: More does not open again`); const top = await t.js("document.querySelector('#nav').getBoundingClientRect().top"); need(top >= 0, `${size}: the menu runs off the top (${top})`); need((await t.js("document.querySelector('#tabs [data-menu]').getAttribute('aria-expanded')")) === 'true', 'aria-expanded');
      await t.c('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }); need(!(await isOpen(false)), 'Escape closes the menu'); phone.push(`${size.join('x')} opened ${opened.length}/${names.length}`);
    }
    if (SHOW) console.log(phone.join('\n')); else ok(`phones and high zoom: the bar shows the main parts, and More opens every part (${PHONE.length} sizes)`);
    for (const w of [800, 1000, 1211, 1280]) { await t.size([w, 768, 100]); await t.js("location.hash='#/morning'"); need(await soon(() => t.js("(()=>{const c=document.querySelector('#crumbs'),r=document.createRange();r.selectNodeContents(c);return r.getBoundingClientRect().width<=c.getBoundingClientRect().width+0.01&&c.textContent.length>3&&!!document.querySelector('.ib-bell')})()"), Boolean), `${w}: the title in the top bar is cut off`); }
    if (!SHOW) ok('the title in the top bar is shown in full from 800 px up');
    if (env.SIDEBAR_SHOT) for (const [n, size] of [['short', [1280, 520, 100]], ['normal', [1280, 1080, 100]]]) { await t.size(size); await t.js(`document.querySelector('#nav').scrollTop=9999`); if (env.SIDEBAR_TAB) { await t.js(`document.querySelector('#nav [data-go=skills]').focus()`); for (let i = 0; i < 8; i++) await t.key('Tab'); } await wait(300); fs.writeFileSync(`${env.SIDEBAR_SHOT}-${n}.png`, Buffer.from((await t.c('Page.captureScreenshot', { format: 'png' })).data, 'base64')); }
    if (SHOW && (problems.length || rows.some((r) => r.problems.length))) process.exitCode = 1;
    console.log(`\n${passed} checks passed`);
  } finally {
    try { if (ws) { ws.send(JSON.stringify({ id: 1e9, method: 'Browser.close' })); await Promise.race([new Promise((r) => br.once('exit', r)), wait(4000)]); ws.close(); } } catch { /* closing */ }
    if (br.exitCode === null) br.kill(); srv.kill(); await wait(500); try { fs.rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* temp */ }
  }
})().catch((e) => { console.error('FAILED:', e); process.exitCode = 1; });
