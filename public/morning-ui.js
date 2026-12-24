// Cortex 2.6: Morning report + project timeline. Read-only and in-dashboard only: nothing is sent anywhere, and
// nothing on this page applies a suggestion. Advanced intelligence metrics are hidden until "Advanced" is switched on.
(() => {
  const css = `
  .mr-wrap{display:grid;gap:14px}
  .mr-bar{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
  .mr-bar .grow{flex:1}
  .mr-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px}
  .mr-stat{padding:12px 14px;border-radius:14px;border:1px solid var(--edge);background:var(--glass)}
  .mr-stat b{display:block;font-size:26px;line-height:1.1}
  .mr-stat span{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--text-3,#889)}
  .mr-stat.bad b{color:var(--bad)}.mr-stat.good b{color:var(--ok)}
  .mr-cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px}
  .mr-item{padding:8px 0;border-bottom:1px solid var(--edge);font-size:13px}
  .mr-item:last-child{border:0}.mr-item .sub{font-size:11.5px;color:var(--text-3,#889);margin-top:2px}
  .mr-empty{font-size:12.5px;color:var(--text-3,#889);padding:6px 0}
  .mr-tl{position:relative;margin-left:8px;padding-left:18px;border-left:2px solid var(--edge-2,rgba(150,170,255,.2))}
  .mr-day{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:var(--text-3,#889);margin:14px 0 6px;font-weight:650}
  .mr-ev{position:relative;padding:5px 0;font-size:13px}
  .mr-ev::before{content:"";position:absolute;left:-25px;top:11px;width:9px;height:9px;border-radius:50%;background:#7c5cff;border:2px solid var(--abyss-1,#080a1a)}
  .mr-ev.task-done::before{background:#3ee08f}.mr-ev.task-blocked::before{background:#ff8c8c}.mr-ev.activity::before{background:#47e3ff}
  .mr-ev small{color:var(--text-3,#889);margin-left:6px}
  .mr-adv{border-style:dashed}
  @media (max-width:640px){.mr-cols{grid-template-columns:1fr}.mr-stat b{font-size:22px}}`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
  const M = { hours: 24, project: '', advanced: false };
  const when = (s) => { const d = new Date(s); return Number.isNaN(+d) ? '' : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }); };
  const list = (items, row, empty) => (items.length ? items.map(row).join('') : `<div class="mr-empty">${esc(empty)}</div>`);

  window.renderMorning = async function renderMorning() {
    const main = document.querySelector('#main');
    let projects = [], d;
    try {
      projects = (typeof S !== 'undefined' && S.projects) || [];
      d = await api(`/api/morning?hours=${M.hours}${M.project ? '&project=' + encodeURIComponent(M.project) : ''}${M.advanced ? '&advanced=1' : ''}`);
    } catch (e) { main.innerHTML = `<div class="panel">Couldn't load the morning report: ${esc(e.message)}</div>`; return; }
    const r = d.report, t = r.totals;
    const opts = (Array.isArray(projects) ? projects : []).map((p) => `<option value="${esc(p.slug)}"${M.project === p.slug ? ' selected' : ''}>${esc(p.title)}</option>`).join('');
    main.innerHTML = `<div class="page-head"><h1>Morning report</h1><p class="muted small">What happened in the last ${r.hours} hours, from your tasks and agent activity. Read-only: nothing is sent anywhere and nothing is applied for you.</p></div>
    <div class="mr-wrap">
      <div class="mr-bar">
        <select id="mr-hours" aria-label="Period"><option value="24"${M.hours === 24 ? ' selected' : ''}>Last 24 hours</option><option value="72"${M.hours === 72 ? ' selected' : ''}>Last 3 days</option><option value="168"${M.hours === 168 ? ' selected' : ''}>Last 7 days</option></select>
        <select id="mr-proj" aria-label="Project"><option value="">All projects</option>${opts}</select>
        <span class="grow"></span>
        <label class="small"><input type="checkbox" id="mr-adv"${M.advanced ? ' checked' : ''}> Advanced</label>
        <button class="btn sm" id="mr-refresh">Refresh</button>
      </div>
      <div class="mr-stats">
        <div class="mr-stat good"><b>${t.done}</b><span>Done</span></div>
        <div class="mr-stat"><b>${t.doing}</b><span>In progress</span></div>
        <div class="mr-stat${t.blocked ? ' bad' : ''}"><b>${t.blocked}</b><span>Blocked</span></div>
        <div class="mr-stat"><b>${t.agentActions}</b><span>Agent actions</span></div>
        <div class="mr-stat${t.failingTests ? ' bad' : ''}"><b>${t.failingTests}</b><span>Failing tests recorded</span></div>
      </div>
      <div class="mr-cols">
        <div class="panel"><h3>Done</h3>${list(r.done, (x) => `<div class="mr-item">${esc(x.title)}<div class="sub">${esc(x.project || 'no project')} · ${esc(when(x.when))}</div></div>`, 'Nothing finished in this period.')}</div>
        <div class="panel"><h3>Blocked</h3>${list(r.blocked, (x) => `<div class="mr-item">${esc(x.title)}<div class="sub">${esc(x.project || 'no project')}${x.reason ? ' · ' + esc(x.reason) : ''}</div></div>`, 'No blocked tasks.')}</div>
        <div class="panel"><h3>Agent journal</h3>${list(r.journal, (a) => `<div class="mr-item"><b>${esc(a.agent)}</b> · ${a.actions} action${a.actions === 1 ? '' : 's'}${a.last.map((l) => `<div class="sub">${esc(when(l.ts))} · ${esc(l.summary)}</div>`).join('')}</div>`, 'No agent activity recorded.')}</div>
        <div class="panel"><h3>Failing tests</h3>${list(r.failingTests, (x) => `<div class="mr-item">${esc(x.summary)}<div class="sub">${esc(x.source)}${x.agent ? ' · ' + esc(x.agent) : ''}${x.project ? ' · ' + esc(x.project) : ''}</div></div>`, 'None recorded. (Only failures an agent or Cortex wrote down appear here; this is not a live test run.)')}</div>
      </div>
      ${M.advanced ? `<div class="panel mr-adv"><h3>Advanced: recorded failures and intelligence metrics</h3>${list(r.failures, (f) => `<div class="mr-item">${esc(f.task || f.cause || f.type)}<div class="sub">${esc(f.type)} · seen ${f.count || 1}x${f.project ? ' · ' + esc(f.project) : ''}</div></div>`, 'No new failures recorded.')}<pre class="small" style="white-space:pre-wrap;margin:8px 0 0">${esc(JSON.stringify((r.advanced || {}).failureStats || {}, null, 2))}</pre><div class="small muted">Information only. Suggestions are never applied from this page.</div></div>` : ''}
      <div class="panel"><h3>Project timeline</h3><div class="mr-tl">${d.timeline.days.length ? d.timeline.days.map((day) => `<div class="mr-day">${esc(day.date)}</div>${day.events.map((e) => `<div class="mr-ev ${esc(e.kind)}">${esc(e.title)}<small>${esc(e.kind.replace('-', ' '))}${e.agent ? ' · ' + esc(e.agent) : ''}${!M.project && e.project ? ' · ' + esc(e.project) : ''}</small></div>`).join('')}`).join('') : '<div class="mr-empty">No events in the last 30 days.</div>'}</div></div>
    </div>`;
    const go = () => window.renderMorning();
    main.querySelector('#mr-hours').onchange = (e) => { M.hours = Number(e.target.value); go(); };
    main.querySelector('#mr-proj').onchange = (e) => { M.project = e.target.value; go(); };
    main.querySelector('#mr-adv').onchange = (e) => { M.advanced = e.target.checked; go(); };
    main.querySelector('#mr-refresh').onclick = go;
  };
})();
