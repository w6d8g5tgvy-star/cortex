// Cortex 2.2 screens: notification bell, "Tell Cortex what to do" (typed or spoken), and the Intelligence panel
// (performance profiles, known pitfalls, improvements, model routing, emergency stop). Adds to existing pages only.
(() => {
  const css = `
  .ib-bell{position:relative;background:none;border:1px solid var(--edge,rgba(255,255,255,.1));border-radius:10px;color:var(--text-2,#aab);cursor:pointer;padding:6px 9px;margin-left:8px}
  .ib-bell b{position:absolute;top:-6px;right:-6px;background:#ff5d7a;color:#fff;border-radius:999px;font-size:10px;padding:1px 5px}
  .ib-pop{position:fixed;top:60px;right:16px;width:min(380px,92vw);max-height:70vh;overflow:auto;z-index:60;padding:12px;border-radius:14px;background:var(--panel,#0e1022);border:1px solid var(--edge-2,rgba(255,255,255,.15));box-shadow:0 20px 60px rgba(0,0,0,.5)}
  .ib-n{padding:9px 10px;border-radius:10px;margin-top:6px;border:1px solid var(--edge,rgba(255,255,255,.08))}.ib-n.unread{border-color:rgba(124,92,255,.55)}
  .ib-n .k{font-size:11px;color:var(--text-3,#889)}
  .cc-in{display:flex;gap:8px}.cc-in input{flex:1}
  .cc-out{margin-top:10px}
  .in-tbl{width:100%;border-collapse:collapse;font-size:12.5px}.in-tbl th,.in-tbl td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--edge,rgba(255,255,255,.06));vertical-align:top}
  .in-u{color:var(--text-3,#889);font-style:italic}.in-n{color:var(--text-3,#889);font-size:11px}
  .in-sec{margin-top:14px}.in-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .in-imp{padding:9px 10px;border-radius:10px;border:1px solid var(--edge,rgba(255,255,255,.08));margin-top:6px}
  .estop{background:linear-gradient(90deg,#ff4d6d,#ff7a59)!important;color:#fff!important;border:0!important}
  @media (max-width:640px){.in-tbl .hide-sm{display:none}}`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
  const pct = (m) => (m && m.source === 'measured' && m.value !== null ? `${Math.round(m.value * 100)}% <span class="in-n">n=${m.n}</span>` : `<span class="in-u" title="${esc((m && m.note) || '')}">unavailable</span>`);
  const val = (m, f) => (m && m.source === 'measured' && m.value !== null ? `${f(m.value)} <span class="in-n">n=${m.n}</span>` : `<span class="in-u" title="${esc((m && m.note) || '')}">unavailable</span>`);

  // ---------------- notification bell (polls cheaply; no background work when the tab is hidden) ----------------
  let lastSeen = null; let bell;
  async function pollNotes() {
    if (document.hidden) return;
    let d; try { d = await api('/api/notifications'); } catch { return; }
    if (!bell) {
      const bar = document.querySelector('.topbar, header, .top') || document.body;
      bell = document.createElement('button'); bell.className = 'ib-bell'; bell.title = 'Notifications'; bell.setAttribute('aria-label', 'Notifications');
      (bar.querySelector('.top-right, .row:last-child') || bar).appendChild(bell);
      bell.onclick = () => togglePop();
    }
    bell.innerHTML = `🔔${d.unread ? `<b>${d.unread}</b>` : ''}`;
    const newest = d.items.find((n) => !n.read);
    if (newest && lastSeen && newest.updated > lastSeen && 'Notification' in window && Notification.permission === 'granted') {
      try { new Notification(`Cortex · ${newest.label}`, { body: `${newest.title}${newest.count > 1 ? ` (×${newest.count})` : ''}`, tag: newest.key, icon: '/icon-192.png' }); } catch { /* not allowed here */ }
    }
    lastSeen = (d.items[0] || {}).updated || lastSeen || new Date().toISOString();
  }
  async function togglePop() {
    const old = document.getElementById('ib-pop'); if (old) return old.remove();
    const d = await api('/api/notifications');
    const p = document.createElement('div'); p.id = 'ib-pop'; p.className = 'ib-pop';
    p.innerHTML = `<div class="in-row"><b style="flex:1">Notifications</b>${'Notification' in window && Notification.permission !== 'granted' ? '<button class="btn sm" id="ib-allow">Show on this device</button>' : ''}<button class="btn sm ghost" id="ib-read">Mark all read</button></div>
      ${d.items.length ? d.items.map((n) => `<div class="ib-n ${n.read ? '' : 'unread'}"><div class="k">${esc(n.label)} · ${timeAgo(n.updated)}${n.count > 1 ? ` · ×${n.count}` : ''}</div><b style="font-size:13px">${esc(n.title)}</b>${n.body ? `<div class="small muted">${esc(n.body)}</div>` : ''}</div>`).join('') : '<div class="small muted" style="margin-top:8px">Nothing yet. Approvals, finished or failed work, quality checks, usage limits and backup problems show up here.</div>'}`;
    document.body.appendChild(p);
    const r = p.querySelector('#ib-read'); if (r) r.onclick = async () => { await api('/api/notifications/read', { method: 'POST', body: { ids: 'all' } }); p.remove(); pollNotes(); };
    const a = p.querySelector('#ib-allow'); if (a) a.onclick = async () => { try { await Notification.requestPermission(); } catch { /* ignored */ } p.remove(); };
  }
  setTimeout(pollNotes, 1500); setInterval(pollNotes, 30000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) pollNotes(); });

  // ---------------- "Tell Cortex what to do" (Home) ----------------
  function commandPanel() {
    const main = document.querySelector('#main');
    if (!main || main.querySelector('#cc-panel')) return;
    const p = document.createElement('div'); p.className = 'panel'; p.id = 'cc-panel'; p.style.marginBottom = '16px';
    const voice = 'webkitSpeechRecognition' in window || 'SpeechRecognition' in window;
    p.innerHTML = `<h3 style="margin-top:0">Tell Cortex what to do</h3>
      <form class="cc-in" id="cc-f"><input class="input" id="cc-q" placeholder="e.g. continue my work on Shop · launch an agent to fix the login bug · connect my phone · turn on phone access" autocomplete="off">${voice ? '<button type="button" class="btn" id="cc-mic" title="Speak">🎤</button>' : ''}<button class="btn primary">Go</button></form>
      <div class="cc-out" id="cc-out"></div>`;
    const head = main.querySelector('.page-head'); if (head && head.nextSibling) head.parentNode.insertBefore(p, head.nextSibling); else main.prepend(p);
    const out = p.querySelector('#cc-out');
    const run = async (text, confirm) => {
      let r; try { r = await api('/api/command', { method: 'POST', body: { text, confirm } }); } catch (e) { out.innerHTML = `<div class="small" style="color:var(--bad)">${esc(e.message)}</div>`; return; }
      uxPush({ type: 'command', ok: r.intent !== 'unknown' });
      if (r.intent === 'unknown') { out.innerHTML = `<div class="small muted">I didn't understand that. Try: ${r.suggestions.slice(0, 6).map((s) => `<a href="javascript:void 0" data-cc="${esc(s)}">${esc(s)}</a>`).join(' · ')}</div>`; out.querySelectorAll('[data-cc]').forEach((a) => (a.onclick = () => { p.querySelector('#cc-q').value = a.dataset.cc; })); return; }
      if (r.needsConfirm) { out.innerHTML = `<div class="ss-box"><b>${esc(r.summary)}</b><div class="row" style="gap:8px;margin-top:8px"><button class="btn primary sm" id="cc-yes">Confirm</button><button class="btn sm" id="cc-no">Cancel</button></div></div>`; out.querySelector('#cc-yes').onclick = () => run(text, true); out.querySelector('#cc-no').onclick = () => { out.innerHTML = ''; }; return; }
      out.innerHTML = `<div class="small">✓ ${esc(r.summary)}${r.note ? ' · ' + esc(r.note) : ''}${r.groups ? '<br>' + Object.entries(r.groups).filter(([, v]) => v.length).map(([g, v]) => `<b>${esc(g)}</b>: ${v.slice(0, 4).map((y) => esc(y.title)).join(' · ')}`).join('<br>') : ''}${r.results && !r.groups ? '<br>' + (r.results.map((x) => `<a href="#/${x.kind === 'note' ? 'memory/' + encodeURIComponent(x.id) : x.kind === 'project' ? 'projects/' + encodeURIComponent(x.id.split('/')[1]) : 'board'}">${esc(x.title)}</a>`).join(' · ') || 'no results') : ''}${r.route ? `<br><span class="muted">Model: ${esc(r.route.model || 'default')} (${esc((r.route.reasons || []).join('; '))})</span>` : ''}</div>`;
      if (r.reload) setTimeout(() => location.reload(), 600);
      else if (r.go && !r.results) setTimeout(() => { location.hash = r.go; }, 900);
    };
    p.querySelector('#cc-f').onsubmit = (e) => { e.preventDefault(); const q = p.querySelector('#cc-q').value.trim(); if (q) run(q, false); };
    const mic = p.querySelector('#cc-mic');
    if (mic) mic.onclick = () => {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition; const rec = new SR();
      rec.lang = navigator.language || 'en-US'; rec.interimResults = false; mic.textContent = '…';
      rec.onresult = (ev) => { const said = ev.results[0][0].transcript; p.querySelector('#cc-q').value = said; run(said, false); }; // sensitive actions still ask to confirm
      rec.onend = () => { mic.textContent = '🎤'; }; rec.onerror = () => { mic.textContent = '🎤'; };
      rec.start();
    };
  }

  // ---------------- Intelligence panel (Agents page) ----------------
  async function intelPanel() {
    const main = document.querySelector('#main');
    if (!main || main.querySelector('#in-panel')) return;
    const p = document.createElement('div'); p.className = 'panel'; p.id = 'in-panel'; p.style.marginBottom = '16px';
    const jb = main.querySelector('#jb-panel'); if (jb && jb.nextSibling) jb.parentNode.insertBefore(p, jb.nextSibling); else main.appendChild(p);
    const expBlock = (x) => { const e = (x.experiments || []).slice(-1)[0]; if (!e) return ''; const row = (n, v) => `${n}: p50 ${v.p50_ms} ms, p95 ${v.p95_ms} ms, ~${v.tokens} tokens, correct ${Math.round(v.correct_rate * 100)}%, rework ${Math.round(v.rework_rate * 100)}%`; return `<div class="small" style="margin-top:4px"><b>${e.verdict === 'recommend' ? 'Recommended' : 'Rejected'}</b> by experiment (${esc(e.benchmark)}, ${e.runs} runs, sandboxed)<br>${esc(row('Baseline', e.baseline))}<br>${esc(row('Candidate', e.candidate))}<br>${esc(e.reasons.join('; '))}<br>Cost: API-price-equivalent $${e.cost.api_price_equivalent_usd} (estimate, not billed); actual spend $${e.cost.actual_usd}. Undo: ${esc(e.rollback.how)}${e.verdict === 'recommend' ? '<br><i>Nothing has been applied. Applying needs your approval.</i>' : ''}</div>`; };
    const draw = async () => {
      let d; try { d = await api('/api/intel'); } catch (e) { p.innerHTML = `<h3>Intelligence</h3><div class="small muted">${esc(e.message)}</div>`; return; }
      const local = !!(await api('/api/settings').catch(() => ({}))).local;
      const imps = d.improvements;
      p.innerHTML = `<div class="in-row"><h3 style="margin:0;flex:1">🧠 Intelligence</h3><button class="btn sm estop" id="in-stop" title="Stops every running agent, job and research run">■ Emergency stop</button></div>
        <p class="small muted" style="margin:4px 0 0">How your agents perform, what goes wrong, and tested improvements. Numbers are measured from recorded runs (n = how many); "unavailable" means nothing was measured, never a guess.</p>
        <div class="in-sec"><b class="small">Performance by agent and model</b>
        ${d.profiles.length ? `<table class="in-tbl"><tr><th>Agent · model</th><th>Success</th><th class="hide-sm">Avg cost</th><th class="hide-sm">Avg minutes</th><th class="hide-sm">Output tokens</th><th>Quality checks</th></tr>${d.profiles.slice(0, 10).map((x) => `<tr><td>${esc(x.agent)}</td><td>${pct(x.successRate)}</td><td class="hide-sm">${val(x.avgCost, (v) => '$' + v.toFixed(3))}</td><td class="hide-sm">${val(x.avgMinutes, (v) => v.toFixed(1))}</td><td class="hide-sm">${val(x.avgOutputTokens, (v) => Math.round(v))}</td><td>${pct(x.qaPassRate)}</td></tr>`).join('')}</table>` : '<div class="small muted">No finished agent runs recorded yet.</div>'}</div>
        <div class="in-sec"><div class="in-row"><b class="small" style="flex:1">Known pitfalls (${d.failureStats.total}, ${d.failureStats.withFix} with a fix)</b><button class="btn sm" id="in-scan">Look for patterns</button><button class="btn sm" id="in-detect" title="Looks at measured metrics for weaknesses and proposes fixes. Nothing is applied.">Detect weaknesses</button></div>
        ${d.failures.slice(0, 6).map((f) => `<div class="in-imp"><b style="font-size:12.5px">${esc(f.type)}${f.count > 1 ? ` · ${f.count}×` : ''}</b> <span class="small">${esc(f.task)}</span>${f.fix ? `<div class="small muted">Fix: ${esc(f.fix)}</div>` : ''}</div>`).join('') || '<div class="small muted">None recorded. Cortex learns them from agent journals and from agents\' failure reports.</div>'}</div>
        <div class="in-sec"><b class="small">Improvements</b> <span class="small muted">(applied only after a test beats the baseline; can always be undone)</span>
        ${imps.slice(0, 8).map((x) => `<div class="in-imp"><div class="in-row"><b style="flex:1;font-size:13px">${esc(x.title)}</b><span class="small muted">${esc(x.status)}</span></div><div class="small muted">${esc(x.change.slice(0, 220))}</div>${expBlock(x)}${x.baseline ? `<div class="small">Baseline: ${esc(x.baseline.metric)} = ${x.baseline.value} (n=${x.baseline.n})${x.result ? ` · test: ${x.result.value} (n=${x.result.n})` : ''}${x.measured ? ` · measured after: ${x.measured.value} (n=${x.measured.n})` : ''}</div>` : ''}
          <div class="in-row" style="margin-top:6px">${x.status === 'verified' && local ? `<button class="btn sm primary" data-imp="apply" data-id="${x.id}">Apply</button>` : ''}${['proposed', 'testing'].includes(x.status) ? `<button class="btn sm" data-imp="experiment" data-id="${x.id}" title="Runs a sandboxed benchmark against the baseline. Nothing is applied.">Run experiment</button>` : ''}${['proposed', 'testing'].includes(x.status) && local ? `<button class="btn sm" data-imp="force" data-id="${x.id}">Try it as an experiment</button>` : ''}${x.status === 'applied' ? `<button class="btn sm" data-imp="rollback" data-id="${x.id}">Undo</button>` : ''}${['proposed', 'testing', 'verified'].includes(x.status) ? `<button class="btn sm ghost" data-imp="reject" data-id="${x.id}">Reject</button>` : ''}</div></div>`).join('') || '<div class="small muted">No proposals yet. Recurring problems with a known fix become proposals automatically.</div>'}</div>
        <div class="in-sec"><div class="in-row"><b class="small" style="flex:1">Model routing</b>${local ? `<select class="input" id="in-mode" style="width:auto"><option value="suggest" ${d.routing.settings.mode === 'suggest' ? 'selected' : ''}>Suggest only</option><option value="auto" ${d.routing.settings.mode === 'auto' ? 'selected' : ''}>Choose automatically</option><option value="manual" ${d.routing.settings.mode === 'manual' ? 'selected' : ''}>Always my default</option></select>` : `<span class="small">${esc(d.routing.settings.mode)}</span>`}</div>
        <form class="cc-in" id="in-rt" style="margin-top:6px"><input class="input" id="in-rq" placeholder="Try it: describe a task"><button class="btn sm">Which model?</button></form><div id="in-ro" class="small" style="margin-top:4px"></div></div>`;
      p.querySelector('#in-stop').onclick = async () => { if (!confirm('Stop every running agent, job and Fetcher research now?')) return; try { const r = await api('/api/emergency-stop', { method: 'POST' }); toast(`Stopped ${r.runs} runs, ${r.jobs} jobs, ${r.research} research`); } catch (e) { fail(e); } };
      p.querySelector('#in-scan').onclick = async () => { try { const r = await api('/api/intel/improvements', { method: 'POST', body: { action: 'scan' } }); toast(`${r.mined.added} new pitfalls, ${r.proposed} proposals`); draw(); } catch (e) { fail(e); } };
      p.querySelector('#in-detect').onclick = async () => { try { const r = await api('/api/intel/improvements', { method: 'POST', body: { action: 'detect' } }); toast(`${r.weaknesses.length} weaknesses found, ${r.proposed} proposals`); draw(); } catch (e) { fail(e); } };
      p.querySelectorAll('[data-imp]').forEach((b) => (b.onclick = async () => { const a = b.dataset.imp; if (a === 'experiment') { try { const r = await api('/api/intel/improvements', { method: 'POST', body: { action: 'experiment', id: b.dataset.id } }); toast(r.experiment.verdict === 'recommend' ? 'Recommended: review the numbers, then approve' : 'Rejected: see the numbers'); draw(); } catch (e) { fail(e); } return; } try { await api('/api/intel/improvements', { method: 'POST', body: { action: a === 'force' ? 'apply' : a, force: a === 'force', id: b.dataset.id } }); draw(); } catch (e) { fail(e); } }));
      const mode = p.querySelector('#in-mode'); if (mode) mode.onchange = async () => { try { await api('/api/intel/routing', { method: 'POST', body: { mode: mode.value } }); toast('Saved'); } catch (e) { fail(e); } };
      p.querySelector('#in-rt').onsubmit = async (e) => { e.preventDefault(); const q = p.querySelector('#in-rq').value.trim(); if (!q) return; try { const r = await api('/api/intel/route', { method: 'POST', body: { prompt: q } }); p.querySelector('#in-ro').innerHTML = `<b>${esc(r.tool === 'codex' ? 'Codex' : 'Claude ' + (r.model || 'default'))}</b> · ${esc((r.reasons || []).join('; ') || 'medium task')}`; } catch (err) { fail(err); } };
    };
    draw();
  }

  // ---------------- Skills → versions ----------------
  async function skillVersions() {
    const main = document.querySelector('#main'); if (!main) return;
    main.querySelectorAll('[data-sk-edit]').forEach((btn) => {
      const name = String(btn.dataset.skEdit).replace(/^skills\//, '');
      if (btn.parentNode.querySelector('[data-sk-ver]')) return;
      const v = document.createElement('button'); v.className = 'btn sm ghost'; v.dataset.skVer = name; v.textContent = 'Versions';
      btn.after(v);
      v.onclick = async () => {
        const box = btn.closest('.panel, .card, div').querySelector('.sk-ver') || Object.assign(document.createElement('div'), { className: 'sk-ver in-sec' });
        btn.closest('.row').after(box);
        try {
          const d = await api('/api/skills/versions?name=' + encodeURIComponent(name));
          box.innerHTML = d.versions.map((x) => `<div class="in-imp"><div class="in-row"><b style="flex:1;font-size:12.5px">v${x.version} · ${esc(x.status)}</b><span class="small muted">${esc(x.by || '')} · ${timeAgo(x.at)}</span></div><div class="small muted">used ${x.uses}× · helped ${x.helpedRate.n ? Math.round(x.helpedRate.value * 100) + '% of ' + x.helpedRate.n + ' reports' : 'no reports yet'}${x.models.length ? ' · works with ' + esc(x.models.join(', ')) : ''}${x.note ? ' · ' + esc(x.note) : ''}</div>${x.status !== 'default' ? `<button class="btn sm" data-sk-def="${x.version}">Make default</button>` : ''}</div>`).join('');
          box.querySelectorAll('[data-sk-def]').forEach((b2) => (b2.onclick = async () => { try { await api('/api/skills/versions', { method: 'POST', body: { name, version: Number(b2.dataset.skDef) } }); toast('Default changed'); v.click(); } catch (e) { fail(e); } }));
        } catch (e) { fail(e); }
      };
    });
  }

  // ---------------- Simple / Advanced mode + hidden panels ----------------
  const ADV_PAGES = ['graph', 'skills', 'fetcher'];
  const PANELS = { 'cc-panel': 'Tell Cortex what to do', 'gs-panel': 'Get set up', 'in-panel': 'Intelligence', 'jb-panel': 'Run on your computers', 'ss-panel': 'SmartSave (project page)' };
  let UI = { mode: 'advanced', hidePanels: [] };
  const uiCss = document.createElement('style'); document.head.appendChild(uiCss);
  function applyUi() {
    document.body.classList.toggle('mode-simple', UI.mode === 'simple');
    uiCss.textContent = (UI.mode === 'simple' ? ADV_PAGES.map((p) => `body.mode-simple [data-go="${p}"]`).join(',') + '{display:none!important} body.mode-simple #in-panel .in-tbl, body.mode-simple #in-panel #in-rt{display:none}' : '') + (UI.hidePanels || []).map((id) => `#${id}{display:none!important}`).join('');
  }
  api('/api/ui').then((u) => { UI = u; applyUi(); }).catch(() => {});
  async function uiPanel() {
    const grid = document.querySelector('.settings-grid'); if (!grid || grid.querySelector('#ui-set')) return;
    const p = document.createElement('div'); p.className = 'panel'; p.id = 'ui-set';
    let fc = null; try { fc = await api('/api/usage/forecast'); } catch { /* optional */ }
    p.innerHTML = `<h3>Interface</h3><div class="in-row"><span class="small" style="flex:1">Mode</span><span class="seg"><button type="button" data-ui-mode="simple" class="${UI.mode === 'simple' ? 'on' : ''}">Simple</button><button type="button" data-ui-mode="advanced" class="${UI.mode !== 'simple' ? 'on' : ''}">Advanced</button></span></div>
      <p class="small muted">Simple hides the Neural map, Skills and Fetcher pages and the detailed numbers. Nothing is removed; switch back any time.</p>
      <div class="small" style="margin-top:8px"><b>Show these panels</b></div>${Object.entries(PANELS).map(([id, label]) => `<label class="small" style="display:block;margin-top:4px"><input type="checkbox" data-ui-panel="${id}" ${(UI.hidePanels || []).includes(id) ? '' : 'checked'}> ${esc(label)}</label>`).join('')}
      ${fc ? `<div class="in-sec"><b class="small">Usage forecast</b>${Object.values(fc.tools).map((t) => `<div class="small" style="margin-top:4px">${esc(t.label)}: ${Math.round(t.tokensToday / 1000)}k tokens today · ~${Math.round(t.perHour / 1000)}k/hour · limit: ${t.limit && t.limit.usedPercent !== null ? `${Math.round(t.limit.usedPercent)}% used${t.limit.projectedFullAt ? `, full around ${new Date(t.limit.projectedFullAt).toLocaleTimeString()}` : ', lasts until it resets'}` : `<span class="in-u">${esc(t.limit ? t.limit.source : 'unknown')}</span>`}</div>`).join('')}${fc.warnings.map((w) => `<div class="small" style="color:var(--warn)">⚠ ${esc(w)}</div>`).join('')}${fc.suggestions.map((w) => `<div class="small muted">💡 ${esc(w)}</div>`).join('')}</div>` : ''}`;
    grid.prepend(p);
    p.querySelectorAll('[data-ui-mode]').forEach((b) => (b.onclick = async () => { UI = await api('/api/ui', { method: 'POST', body: { mode: b.dataset.uiMode } }); applyUi(); p.remove(); uiPanel(); }));
    p.querySelectorAll('[data-ui-panel]').forEach((c) => (c.onchange = async () => { const hide = [...p.querySelectorAll('[data-ui-panel]')].filter((x) => !x.checked).map((x) => x.dataset.uiPanel); UI = await api('/api/ui', { method: 'POST', body: { hidePanels: hide } }); applyUi(); }));
  }

  // ---------------- Settings → Health check (troubleshooting with one-click fixes) ----------------
  async function doctorPanel() {
    const grid = document.querySelector('.settings-grid'); if (!grid || grid.querySelector('#dr-set')) return;
    const p = document.createElement('div'); p.className = 'panel'; p.id = 'dr-set'; grid.prepend(p);
    const draw = async () => {
      p.innerHTML = '<h3>Health check</h3><div class="small muted">Checking…</div>';
      let d; try { d = await api('/api/doctor'); } catch (e) { p.innerHTML = `<h3>Health check</h3><div class="small">${esc(e.message)}</div>`; return; }
      const bad = d.checks.filter((c) => !c.ok);
      p.innerHTML = `<div class="in-row"><h3 style="margin:0;flex:1">Health check</h3><button class="btn sm ghost" id="dr-again">Check again</button></div>
        ${bad.length ? bad.map((c) => `<div class="in-imp"><b style="font-size:13px">${esc(c.area)}: ${esc(c.problem)}</b><div class="small muted">${esc(c.explain || '')}</div>${c.fix ? `<button class="btn sm primary" style="margin-top:6px" data-dr="${esc(c.fix.action)}">${esc(c.fix.label)}</button>` : ''}</div>`).join('') : `<div class="small">✓ All ${d.checks.length} checks passed: agents, integrations, connection, storage, backups, devices, updates.</div>`}`;
      p.querySelector('#dr-again').onclick = draw;
      p.querySelectorAll('[data-dr]').forEach((b) => (b.onclick = async () => { b.disabled = true; b.textContent = 'Fixing…'; try { await api('/api/doctor/fix', { method: 'POST', body: { action: b.dataset.dr } }); toast('Done'); } catch (e) { fail(e); } draw(); }));
    };
    draw();
  }

  // ---------------- Timeline (Live page), feedback on jobs, shortcuts, preferences ----------------
  async function timelinePanel() {
    const main = document.querySelector('#main'); if (!main || main.querySelector('#tl-panel')) return;
    const p = document.createElement('div'); p.className = 'panel'; p.id = 'tl-panel'; p.style.marginTop = '16px'; main.appendChild(p);
    const f = { project: '', agent: '', device: '', type: '', q: '' };
    const draw = async () => {
      const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
      let d; try { d = await api('/api/timeline?' + qs); } catch (e) { p.innerHTML = `<h3>Timeline</h3><div class="small">${esc(e.message)}</div>`; return; }
      const sel = (k, list, label) => `<select class="input" data-tl="${k}" style="width:auto"><option value="">${label}</option>${list.map((v) => `<option ${f[k] === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>`;
      p.innerHTML = `<h3 style="margin-top:0">Timeline</h3><div class="in-row">${sel('project', d.filters.projects, 'All projects')}${sel('agent', d.filters.agents, 'All agents')}${sel('device', d.filters.devices, 'All devices')}${sel('type', d.filters.types, 'All events')}<input class="input" data-tl="q" placeholder="Search" value="${esc(f.q)}" style="width:140px"></div>
        <div style="margin-top:8px">${d.items.slice(0, 60).map((e) => `<div class="in-row small" style="padding:5px 0;border-bottom:1px solid var(--edge)"><span class="in-n" style="width:72px">${timeAgo(e.ts)}</span><span style="color:${e.result === 'problem' ? 'var(--bad)' : 'var(--text-2)'}">${e.result === 'problem' ? '✗' : '•'}</span><b>${esc(e.agent)}</b><span style="flex:1">${esc(e.summary)}</span><span class="in-n">${esc(e.type)}${e.device ? ' · ' + esc(e.device) : ''}${e.project ? ' · ' + esc(e.project) : ''}</span></div>`).join('') || '<div class="small muted">Nothing matches.</div>'}</div>`;
      p.querySelectorAll('[data-tl]').forEach((el) => (el.onchange = () => { f[el.dataset.tl] = el.value; draw(); }));
    };
    draw();
  }
  function jobFeedback() {
    document.querySelectorAll('#jb-panel .jb').forEach((row) => {
      if (row.querySelector('.fb-btns')) return;
      const st = row.querySelector('.st'); if (!st || !/Done|Failed/.test(st.textContent)) return;
      const id = (row.querySelector('[data-jb-retry]') || {}).dataset?.jbRetry || row.dataset.id || '';
      const box = document.createElement('span'); box.className = 'fb-btns'; box.innerHTML = '<button class="btn sm ghost" title="Good result">👍</button><button class="btn sm ghost" title="Bad result">👎</button>';
      row.querySelector('.jb-btns').appendChild(box);
      box.querySelectorAll('button').forEach((b, i) => (b.onclick = async () => { const text = i ? prompt('What went wrong? (optional)') || '' : ''; try { await api('/api/feedback', { method: 'POST', body: { about: 'agent results', rating: i ? 'down' : 'up', text, ref: id } }); box.innerHTML = '<span class="small muted">Thanks</span>'; } catch (e) { fail(e); } }));
    });
  }
  async function shortcutsInto(panel) {
    if (!panel || panel.querySelector('#sc-row')) return;
    const row = document.createElement('div'); row.id = 'sc-row'; row.className = 'in-row'; row.style.marginTop = '8px'; panel.appendChild(row);
    const draw = async () => {
      const d = await api('/api/shortcuts').catch(() => ({ shortcuts: [] }));
      row.innerHTML = d.shortcuts.map((s, i) => `<button class="btn sm" data-sc="${esc(s.text)}" title="Alt+${i + 1}">${esc(s.name)}</button>`).join('') + '<button class="btn sm ghost" id="sc-add" title="Save what is typed above as a shortcut">+ Save as shortcut</button>';
      row.querySelectorAll('[data-sc]').forEach((b) => (b.onclick = () => { const q = panel.querySelector('#cc-q'); q.value = b.dataset.sc; panel.querySelector('#cc-f').requestSubmit(); }));
      row.querySelector('#sc-add').onclick = async () => { const text = panel.querySelector('#cc-q').value.trim(); if (!text) return toast('Type a command first', true); const name = prompt('Name for this shortcut', text.slice(0, 24)); if (!name) return; try { await api('/api/shortcuts', { method: 'POST', body: { name, text } }); draw(); } catch (e) { fail(e); } };
      window.__cortexShortcuts = d.shortcuts;
    };
    draw();
  }
  document.addEventListener('keydown', (e) => {
    const typing = /INPUT|TEXTAREA|SELECT/.test((document.activeElement || {}).tagName || '');
    if (e.key === '/' && !typing) { const q = document.querySelector('#cc-q'); if (q) { e.preventDefault(); q.focus(); } else { location.hash = '#/home'; } }
    if (e.altKey && /^[1-9]$/.test(e.key) && window.__cortexShortcuts && window.__cortexShortcuts[Number(e.key) - 1]) { e.preventDefault(); location.hash = '#/home'; setTimeout(() => { const q = document.querySelector('#cc-q'); if (q) { q.value = window.__cortexShortcuts[Number(e.key) - 1].text; document.querySelector('#cc-f').requestSubmit(); } }, 400); }
  });
  async function prefsPanel() {
    const grid = document.querySelector('.settings-grid'); if (!grid || grid.querySelector('#pf-set')) return;
    const p = document.createElement('div'); p.className = 'panel'; p.id = 'pf-set'; grid.appendChild(p);
    const draw = async () => {
      const d = await api('/api/preferences');
      p.innerHTML = `<h3>What Cortex knows about how you work</h3><p class="small muted">${esc(d.note)}</p>
        ${d.learned.map((l) => `<div class="in-imp"><div class="in-row"><b style="flex:1;font-size:12.5px">${esc(l.label)}</b><button class="btn sm ghost" data-pf="${esc(l.key)}">Forget</button></div><div class="small">${esc(l.value)}</div><div class="in-n">from ${esc(l.source)}</div></div>`).join('')}
        <div class="small" style="margin-top:8px"><b>Your saved preferences</b> (memories; edit or delete them in the Memory vault)</div>${d.explicit.map((n) => `<div class="small"><a href="#/memory/${encodeURIComponent(n.id)}">${esc(n.title)}</a></div>`).join('') || '<div class="small muted">None yet.</div>'}
        ${d.forgotten.length ? `<div class="small muted" style="margin-top:6px">Forgotten: ${d.forgotten.map((k) => `<a href="javascript:void 0" data-pf-r="${esc(k)}">${esc(k)} (show again)</a>`).join(', ')}</div>` : ''}
        <div class="in-sec"><b class="small">Feedback about Cortex</b><form class="cc-in" id="pf-fb" style="margin-top:4px"><input class="input" id="pf-fbt" placeholder="Optional: what's confusing, slow or missing?"><button class="btn sm">Send</button></form></div>`;
      p.querySelectorAll('[data-pf]').forEach((b) => (b.onclick = async () => { await api('/api/preferences/forget', { method: 'POST', body: { key: b.dataset.pf } }); draw(); }));
      p.querySelectorAll('[data-pf-r]').forEach((b) => (b.onclick = async () => { await api('/api/preferences/forget', { method: 'POST', body: { key: b.dataset.pfR, restore: true } }); draw(); }));
      p.querySelector('#pf-fb').onsubmit = async (e) => { e.preventDefault(); const t = p.querySelector('#pf-fbt').value.trim(); if (!t) return; try { await api('/api/feedback', { method: 'POST', body: { about: 'cortex', text: t } }); toast('Thanks: feedback saved'); p.querySelector('#pf-fbt').value = ''; } catch (err) { fail(err); } };
    };
    draw();
  }

  // ---------------- resume banner, grouped search, permissions, undo ----------------
  async function resumeBanner() {
    const main = document.querySelector('#main'); if (!main || main.querySelector('#rs-panel')) return;
    let d; try { d = await api('/api/recovery'); } catch { return; }
    if (!d.items.length || main.querySelector('#rs-panel')) return;
    const p = document.createElement('div'); p.className = 'panel warn-panel'; p.id = 'rs-panel'; p.style.marginBottom = '16px';
    p.innerHTML = `<b>Unfinished work</b>${d.items.map((r) => `<div class="in-row" style="margin-top:6px"><div style="flex:1" class="small"><b>${esc(r.project)}</b>: ${esc(r.why)} · ${timeAgo(r.at)}</div><button class="btn sm primary" data-rs="${esc(r.project)}">Continue</button></div>`).join('')}`;
    const head = main.querySelector('.page-head'); if (head && head.nextSibling) head.parentNode.insertBefore(p, head.nextSibling); else main.prepend(p);
    p.querySelectorAll('[data-rs]').forEach((b) => (b.onclick = async () => { if (!confirm(`Start an agent to continue ${b.dataset.rs} from where it stopped?`)) return; try { const r = await api('/api/command', { method: 'POST', body: { text: `continue my work on ${b.dataset.rs}`, confirm: true } }); toast(r.error || 'Continuing: see Live'); location.hash = '#/live'; } catch (e) { fail(e); } }));
  }
  // Durable pause: a banner on Home while paused (with Resume), and Pause/Resume next to the emergency stop.
  async function pauseBanner() {
    const main = document.querySelector('#main'); if (!main || main.querySelector('#pz-panel')) return;
    let d; try { d = await api('/api/pause'); } catch { return; }
    if (!d.pause || main.querySelector('#pz-panel')) return;
    const p = document.createElement('div'); p.className = 'panel warn-panel'; p.id = 'pz-panel'; p.style.marginBottom = '16px';
    p.innerHTML = `<div class="in-row"><div style="flex:1"><b>⏸ Cortex work is paused</b><div class="small muted">Since ${esc(new Date(d.pause.since).toLocaleString())}${d.pause.reason ? ` · ${esc(d.pause.reason)}` : ''}. Agents are told to stop, no agents can be started, and messages between agents are held.</div></div><button class="btn sm primary" id="pz-resume">▶ Resume work</button></div>`;
    const head = main.querySelector('.page-head'); if (head && head.nextSibling) head.parentNode.insertBefore(p, head.nextSibling); else main.prepend(p);
    p.querySelector('#pz-resume').onclick = async () => { if (!confirm('Resume Cortex work? Messages that agents sent each other during the pause will not be delivered (their senders are told to re-send).')) return; try { const r = await api('/api/pause', { method: 'POST', body: { paused: false } }); toast(`Work resumed${r.expired ? ` · ${r.expired} stale message(s) not delivered` : ''}`); p.remove(); } catch (e) { fail(e); } };
  }
  async function permsPanel() {
    const grid = document.querySelector('.settings-grid'); if (!grid || grid.querySelector('#pm-set')) return;
    const p = document.createElement('div'); p.className = 'panel'; p.id = 'pm-set'; grid.appendChild(p);
    const [d, un] = await Promise.all([api('/api/permissions'), api('/api/undo')]);
    let pzState = null; try { pzState = (await api('/api/pause')).pause; } catch { /* older server */ }
    p.innerHTML = `<div class="in-row"><h3 style="margin:0;flex:1">Security &amp; permissions</h3><button class="btn sm" id="pm-pause">${pzState ? '▶ Resume work' : '⏸ Pause all work'}</button> <button class="btn sm estop" id="pm-stop">■ Emergency stop</button></div><p class="small muted">${esc(d.rule)}</p>${pzState ? `<p class="small"><b>Paused</b> since ${esc(new Date(pzState.since).toLocaleString())}: agents are told to stop, none can start, agent messages are held.</p>` : ''}
      <div class="small"><b>Agents</b>: ${d.agents.canStart ? 'Cortex may start agents' : 'starting agents is off'} · folders: ${d.agents.folders.length ? d.agents.folders.map(esc).join(', ') : 'none'} · permission mode ${esc(d.agents.permissionMode)} · max ${d.agents.maxMinutes} min per run · AI launch requests ${esc(d.agents.aiLaunchRequests)} · phone approvals ${d.agents.phoneApprovals ? 'on' : 'off'}</div>
      <div class="small"><b>Research spending</b>: agent requests ${esc(d.research.agentRequests)} · $${d.research.perRunBudget} per run · $${d.research.dailyBudget} per day</div>
      <div class="small"><b>Devices</b>: phone access ${d.phoneAccess ? 'on' : 'off'} · ${d.devices.map((y) => `${esc(y.name)} (${y.kind}${y.online ? ', online' : ''})`).join(', ') || 'none paired'}</div>
      <div class="small"><b>Backups</b>: ${d.backups.map((y) => esc(y.name)).join(', ') || 'none'} · <b>Routing</b>: ${esc(d.routing)} · <b>Quality checks block "done"</b>: ${d.qaBlocks ? 'yes' : 'no'}</div>
      <div class="small muted" style="margin-top:4px">Change these in Agent control, Devices, SmartSave and Fetcher settings. Full audit trail: Live → Timeline → "system".</div>
      <div class="in-sec"><b class="small">Undo recent changes</b>${un.items.slice(0, 8).map((e) => `<div class="in-row small" style="margin-top:4px"><span style="flex:1">${esc(e.summary)} <span class="in-n">${timeAgo(e.at)}</span></span>${e.canUndo ? `<button class="btn sm ghost" data-un="${esc(e.id)}">Undo</button>` : '<span class="in-n">too large</span>'}</div>`).join('') || '<div class="small muted">Nothing yet.</div>'}
      <div class="in-n" style="margin-top:6px">Cannot be undone here: ${un.cannotUndo.map(esc).join('; ')}.</div></div>`;
    p.querySelector('#pm-pause').onclick = async () => {
      try {
        if (pzState) { if (!confirm('Resume Cortex work?')) return; const r = await api('/api/pause', { method: 'POST', body: { paused: false } }); toast(`Work resumed${r.expired ? ` · ${r.expired} stale message(s) not delivered` : ''}`); }
        else { const reason = prompt('Pause all Cortex work. Reason (optional):', 'Paused by me'); if (reason === null) return; const r = await api('/api/pause', { method: 'POST', body: { paused: true, reason } }); toast(`Work paused · stopped ${r.stopped.runs} runs and ${r.stopped.jobs} jobs`); }
        p.remove(); permsPanel();
      } catch (e) { fail(e); }
    };
    p.querySelector('#pm-stop').onclick = async () => { if (!confirm('Stop every running agent, job and research run now?')) return; const r = await api('/api/emergency-stop', { method: 'POST' }); toast(`Stopped ${r.runs} runs, ${r.jobs} jobs, ${r.research} research`); };
    p.querySelectorAll('[data-un]').forEach((b) => (b.onclick = async () => { try { const r = await api('/api/undo', { method: 'POST', body: { id: b.dataset.un } }); toast('Undone: ' + r.what); p.outerHTML = ''; permsPanel(); } catch (e) { fail(e); } }));
  }

  // ---------------- drag-and-drop files (project page, open task) ----------------
  document.addEventListener('dragover', (e) => { if (e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files')) { e.preventDefault(); document.body.classList.add('dz-on'); } });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dz-on'); });
  document.addEventListener('drop', async (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files.length) return; e.preventDefault(); document.body.classList.remove('dz-on');
    const taskId = (document.querySelector('[data-act="send-agent"][data-task]') || {}).dataset?.task;
    const project = S.route[0] === 'projects' ? S.route[1] : ((document.querySelector('#t-proj') || {}).value || '');
    for (const f of [...e.dataTransfer.files].slice(0, 10)) {
      if (f.size > 50 * 1024 * 1024) { toast(`${f.name}: files can be up to 50 MB`, true); continue; }
      toast(`Uploading ${f.name}…`);
      try { const r = await fetch('/api/upload', { method: 'POST', headers: { 'X-Filename': encodeURIComponent(f.name), ...(project ? { 'X-Project': project } : {}), ...(taskId ? { 'X-Task': taskId } : {}) }, body: f }); const j = await r.json(); if (!r.ok) throw new Error(j.error); toast(`Added ${j.name}${taskId ? ' to the task' : project ? ' to the project' : ''}`); } catch (err) { fail(err); }
    }
    if (typeof refresh === 'function') refresh();
  });
  const dz = document.createElement('style'); dz.textContent = 'body.dz-on::after{content:"Drop files to add them (up to 50 MB: text, code, images, PDF)";position:fixed;inset:12px;border:2px dashed rgba(124,92,255,.8);border-radius:18px;display:grid;place-items:center;font:600 18px system-ui;color:#fff;background:rgba(10,8,30,.75);z-index:90;pointer-events:none}'; document.head.appendChild(dz);

  // ---------------- welcome tour (first run; skippable) ----------------
  async function onboarding() {
    let ux; try { ux = await api('/api/ux'); } catch { return; }
    let seen = false; try { seen = localStorage.getItem('cortex.tourDone') === '1'; } catch { /* private */ }
    if (ux.onboarded || seen || document.getElementById('tour')) return;
    const steps = [
      ['Welcome to Cortex', 'Cortex is where your AI agents share memory, tasks and progress. This 4-step tour uses the real buttons. Skip it any time.', null],
      ['1 · Connect an AI', 'Agents → copy the connection for Claude, ChatGPT or Codex. Once connected they read and write Cortex memory.', '#/agents'],
      ['2 · Make a project', 'Type "start a project called …" in "Tell Cortex what to do", or use Projects → New.', '#/home'],
      ['3 · Use it from your phone', 'Settings → Devices → Add a phone, then scan the QR code.', '#/settings'],
      ['4 · Never lose work', 'On a project page, turn on SmartSave: files are saved automatically and can be restored on another computer.', '#/projects'],
    ];
    let i = 0;
    const box = document.createElement('div'); box.id = 'tour'; box.className = 'ib-pop'; box.style.cssText = 'top:auto;bottom:90px;right:16px';
    const draw = () => { const [t, d, go] = steps[i]; box.innerHTML = `<b>${esc(t)}</b><div class="small" style="margin:6px 0 10px">${esc(d)}</div><div class="in-row"><button class="btn sm ghost" id="tr-skip">Skip tour</button><span style="flex:1"></span>${go ? `<button class="btn sm" id="tr-go">Show me</button>` : ''}<button class="btn sm primary" id="tr-next">${i === steps.length - 1 ? 'Done' : 'Next'}</button></div>`; const g = box.querySelector('#tr-go'); if (g) g.onclick = () => { location.hash = go; }; box.querySelector('#tr-next').onclick = () => { if (i === steps.length - 1) end(); else { i++; draw(); } }; box.querySelector('#tr-skip').onclick = end; };
    const end = async () => { box.outerHTML = ''; try { localStorage.setItem('cortex.tourDone', '1'); } catch { /* private */ } try { await api('/api/ux/settings', { method: 'POST', body: { onboarded: true } }); } catch { /* phone */ } };
    draw(); document.body.appendChild(box);
  }
  setTimeout(onboarding, 2500);

  // ---------------- UX metrics (opt-in; counts only) ----------------
  let uxOn = false; const uxQ = [];
  api('/api/ux').then((u2) => { uxOn = !!u2.measure; }).catch(() => {});
  const uxPush = (ev) => { if (!uxOn) return; uxQ.push(ev); if (uxQ.length >= 20) uxFlush(); };
  const uxFlush = () => { if (!uxQ.length) return; const events = uxQ.splice(0); api('/api/ux', { method: 'POST', body: { events } }).catch(() => {}); };
  setInterval(uxFlush, 30000); window.addEventListener('beforeunload', uxFlush);
  window.addEventListener('hashchange', () => uxPush({ type: 'page', key: location.hash.split('/').slice(0, 2).join('/') }));
  document.addEventListener('click', (e) => { const el = e.target.closest('[id],[data-go]'); if (el) uxPush({ type: 'click', key: el.id || 'nav:' + el.dataset.go }); }, true);
  window.addEventListener('error', (e) => uxPush({ type: 'error', key: String(e.message || 'error').replace(/[^\w ]/g, '').slice(0, 50).replace(/ /g, '_') }));
  async function uxPanel() {
    const grid = document.querySelector('.settings-grid'); if (!grid || grid.querySelector('#ux-set')) return;
    const p = document.createElement('div'); p.className = 'panel'; p.id = 'ux-set'; grid.appendChild(p);
    const draw = async () => {
      const u2 = await api('/api/ux'); const r = u2.report || {};
      p.innerHTML = `<h3>Help improve Cortex (usability)</h3><label class="small"><input type="checkbox" id="ux-on" ${u2.measure ? 'checked' : ''}> Measure how I use the dashboard: pages, buttons, steps, errors. Only counts, never what you type.</label>
        ${r.measuring ? `<div class="small" style="margin-top:6px">Since ${new Date(r.since).toLocaleDateString()}: ${r.topPages.map(([k, n]) => `${esc(k)} ${n}×`).join(' · ')}</div>${(r.suggestions || []).map((s) => `<div class="small muted">💡 ${esc(s)}</div>`).join('')}` : ''}
        <div class="in-row" style="margin-top:8px"><button class="btn sm ghost" id="ux-tour">Show the welcome tour again</button></div>`;
      p.querySelector('#ux-on').onchange = async (e) => { await api('/api/ux/settings', { method: 'POST', body: { measure: e.target.checked } }); uxOn = e.target.checked; draw(); };
      p.querySelector('#ux-tour').onclick = async () => { try { localStorage.removeItem('cortex.tourDone'); } catch { /* private */ } await api('/api/ux/settings', { method: 'POST', body: { onboarded: false } }); location.hash = '#/home'; setTimeout(onboarding, 300); };
    };
    draw();
  }

  // ---------------- standby copy banner ----------------
  api('/api/standby').then((d) => {
    if (!d.standby || !d.standby.active) return;
    const bar = document.createElement('div');
    bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:70;padding:6px 14px;font:600 13px system-ui;color:#1b1300;background:linear-gradient(90deg,#ffc35c,#ff9f5c);text-align:center';
    bar.textContent = `Standby copy on ${d.standby.device}: your main computer is off (since ${new Date(d.standby.since).toLocaleString()}). Changes made here go back to it automatically when it returns.`;
    document.body.appendChild(bar);
  }).catch(() => {});

  const wrap = (name, after) => { const orig = window[name]; if (typeof orig !== 'function') return; window[name] = function (...a) { const r = orig.apply(this, a); Promise.resolve(r).then(() => after()).catch((e) => console.warn(name, e)); return r; }; };
  wrap('renderHome', () => { if (S.route[0] === 'home') { commandPanel(); shortcutsInto(document.querySelector('#cc-panel')); resumeBanner(); pauseBanner(); } });
  wrap('renderLive', () => { if (S.route[0] === 'live') return timelinePanel(); });
  wrap('renderAgents', () => { if (S.route[0] === 'agents') { setTimeout(jobFeedback, 1500); return intelPanel(); } });
  wrap('renderSkills', () => { if (S.route[0] === 'skills') return skillVersions(); });
  wrap('renderSettings', () => { if (S.route[0] === 'settings') { uiPanel(); prefsPanel(); permsPanel(); uxPanel(); return doctorPanel(); } });
})();
