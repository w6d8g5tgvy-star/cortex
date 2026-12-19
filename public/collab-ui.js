// Team page: shared project files (upload with conflict handling, history, restore, download), agent workspaces,
// and AI team runs (approve / stop). Plain language, mobile friendly. Every dynamic value that reaches innerHTML goes
// through esc() / num() / kb() / ago() (test/collab-ui.js checks this), so user and agent text can never inject markup.
(() => {
  const css = `
  .tm-sec{margin-top:14px}.tm-sec h3{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.tm-sec h3 .small{font-weight:400;text-transform:none;letter-spacing:0}
  .tm-drop{border:2px dashed var(--edge-2,rgba(255,255,255,.2));border-radius:14px;padding:16px;text-align:center;margin:8px 0}
  .tm-drop.over{border-color:#7c5cff;background:rgba(124,92,255,.08)}
  .tm-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:9px 10px;border-radius:10px;border:1px solid var(--edge,rgba(255,255,255,.08));margin-top:6px}
  .tm-row .grow{flex:1;min-width:180px;word-break:break-word}
  .tm-box{margin-top:10px;padding:12px;border-radius:12px;border:1px solid rgba(124,92,255,.4);background:rgba(124,92,255,.05)}
  .tm-box.warn{border-color:rgba(255,195,92,.5);background:rgba(255,195,92,.06)}
  .tm-box.bad{border-color:rgba(255,107,138,.55);background:rgba(255,107,138,.06)}
  .tm-pills{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0}
  .tm-need{margin-top:6px;padding:8px 10px;border-radius:10px;background:rgba(255,195,92,.1);border:1px solid rgba(255,195,92,.45)}
  .tm-pre{white-space:pre-wrap;word-break:break-word;max-height:240px;overflow:auto;font:12px ui-monospace,monospace;padding:8px;border-radius:8px;background:rgba(0,0,0,.3)}
  .btn.stop{background:#c62f4b;border-color:#c62f4b;color:#fff}
  @media (max-width:640px){.tm-row .btn{flex:1}}`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  // ---- tiny safe-output helpers: the ONLY things allowed inside ${} in innerHTML templates ----
  const num = (n) => String(Number(n) || 0);
  const kb = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n > 1024 ? Math.round(n / 1024) + ' KB' : num(n) + ' B');
  const ago = (iso) => (iso ? esc(timeAgo(iso)) : 'never');
  const raw = (s) => s; // pre-built fragment whose own pieces were escaped
  const T = { project: '', timer: null };

  // Like api() but keeps the HTTP status and JSON body, which the conflict flow and "not available" need.
  async function call(path, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (typeof TOKEN !== 'undefined' && TOKEN) headers.Authorization = 'Bearer ' + TOKEN;
    const r = await fetch(path, { ...opts, headers, body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body });
    if (opts.blob && r.ok) return r.blob();
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.error || r.statusText); e.status = r.status; e.body = j; throw e; }
    return j;
  }
  const q = (o) => Object.entries(o).filter(([, v]) => v != null && v !== '').map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
  const b64 = (file) => new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(',')[1] || ''); fr.onerror = () => no(new Error('Could not read that file')); fr.readAsDataURL(file); });
  const $$ = (root, sel) => root.querySelector(sel);

  window.renderTeam = async function renderTeam() {
    const mainEl = document.querySelector('#main');
    if (!T.project || !proj(T.project)) T.project = (S.projects[0] || {}).slug || '';
    if (!S.projects.length) { mainEl.innerHTML = '<div class="page-head"><h1>Team</h1></div><div class="panel muted">Create a project first: shared files and AI team work belong to a project.</div>'; return; }
    mainEl.innerHTML = `<div class="page-head"><h1>Team</h1><p class="muted small">Files you and your AI agents share, the private workspaces agents are working in, and AI team runs. Nothing here deletes your own project folder.</p></div>
      <div class="panel"><div class="field" style="margin:0"><label for="tm-proj">Project</label><select class="input" id="tm-proj">${raw(S.projects.map((p) => `<option value="${esc(p.slug)}" ${p.slug === T.project ? 'selected' : ''}>${esc(p.title)}</option>`).join(''))}</select></div></div>
      <div class="panel tm-sec" id="tm-files"></div><div class="panel tm-sec" id="tm-ws"></div><div class="panel tm-sec" id="tm-runs"></div>`;
    $$(mainEl, '#tm-proj').onchange = (e) => { T.project = e.target.value; renderTeam(); };
    drawFiles(); drawWorkspaces(); drawRuns();
    clearTimeout(T.timer);
    // Light auto-refresh of the live parts only; skip while the person has a form/drawer open so nothing jumps away.
    const tick = () => { if (S.route[0] !== 'team') return; if (!document.querySelector('#tm-ws .tm-box, #tm-runs .tm-box')) { drawWorkspaces(); drawRuns(); } T.timer = setTimeout(tick, 10000); };
    T.timer = setTimeout(tick, 10000);
  };

  // ---------------- shared files ----------------
  async function drawFiles() {
    const box = document.querySelector('#tm-files'); if (!box) return;
    const slug = T.project;
    let d; try { d = await call('/api/projectfiles?' + q({ project: slug })); } catch (e) { box.innerHTML = `<h3>Shared files</h3><div class="muted small">${esc(e.message)}</div>`; return; }
    if (slug !== T.project) return;
    const pct = d.quota ? Math.min(100, Math.round((d.used / d.quota) * 100)) : 0;
    box.innerHTML = `<h3>📁 Shared files <span class="small muted">One copy everyone can open, with every earlier version kept. Using ${raw(kb(d.used))} of ${raw(kb(d.quota))} (${num(pct)}%).</span></h3>
      <div class="tm-drop" id="tm-drop">Drop files here to share them<br><label class="btn sm primary" style="margin-top:8px;cursor:pointer">Choose files<input type="file" id="tm-pick" multiple hidden></label><div class="small muted" style="margin-top:6px">Up to ${raw(kb(d.maxFileBytes))} each. Passwords, keys and .env files are refused.</div></div>
      <div id="tm-out"></div>
      <div>${raw(d.files.map((f) => `<div class="tm-row"><div class="grow"><b>${esc(f.path)}</b><div class="small muted">revision ${num(f.revision)} · ${raw(kb(f.size))} · updated ${ago(f.updated)} · by ${esc(f.author || 'unknown')}</div></div><button class="btn sm" data-dl="${esc(f.path)}">Download</button><button class="btn sm" data-hist="${esc(f.path)}">History</button></div>`).join('')) || '<div class="small muted">No shared files yet.</div>'}</div>`;
    const out = $$(box, '#tm-out');
    const revOf = (p) => { const f = d.files.find((x) => x.path === p); return f ? f.revision : 0; };
    const doUpload = async (file, baseRev, force) => {
      let content; try { content = await b64(file); } catch (e) { return fail(e); }
      try {
        const r = await call('/api/projectfiles/put', { method: 'POST', body: { project: slug, path: file.name, content, base_revision: force != null ? force : baseRev } });
        toast(`${file.name} saved as revision ${r.revision}`); out.innerHTML = ''; drawFiles();
      } catch (e) {
        if (e.status !== 409 || !e.body || e.body.code !== 'CONFLICT') return fail(e);
        const c = e.body.current || {};
        out.innerHTML = `<div class="tm-box warn"><b>Someone changed ${esc(file.name)} while you were editing it</b>
          <div class="small" style="margin:6px 0">Latest shared version: revision ${num(c.revision)}, ${raw(kb(c.size))}, by ${esc(c.author || 'unknown')}, ${ago(c.time)}.<br>Your file: ${raw(kb(file.size))}, based on revision ${num(e.body.baseRevision)}.<br>If you keep yours, it becomes the newest revision. The other version stays in History, so nothing is lost.</div>
          <div class="row" style="gap:8px;flex-wrap:wrap"><button class="btn sm primary" id="tm-keep">Keep mine as a new revision</button><button class="btn sm" id="tm-cancel">Cancel</button></div></div>`;
        $$(out, '#tm-cancel').onclick = () => { out.innerHTML = ''; };
        $$(out, '#tm-keep').onclick = () => doUpload(file, null, e.body.currentRevision);
      }
    };
    const many = async (files) => { for (const f of files) await doUpload(f, revOf(f.name)); };
    $$(box, '#tm-pick').onchange = (e) => { many([...e.target.files]); e.target.value = ''; };
    const drop = $$(box, '#tm-drop');
    drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
    drop.ondragleave = () => drop.classList.remove('over');
    drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); many([...e.dataTransfer.files]); };
    box.querySelectorAll('[data-dl]').forEach((b) => (b.onclick = () => download(slug, b.dataset.dl)));
    box.querySelectorAll('[data-hist]').forEach((b) => (b.onclick = () => history(slug, b.dataset.hist, out)));
  }

  async function download(slug, p, rev) {
    try {
      const blob = await call('/api/projectfiles/get?' + q({ project: slug, path: p, revision: rev }), { blob: true });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = p.split('/').pop(); document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    } catch (e) { fail(e); }
  }

  async function history(slug, p, out) {
    try {
      const h = await call('/api/projectfiles/history?' + q({ project: slug, path: p }));
      out.innerHTML = `<div class="tm-box"><div class="row" style="align-items:center"><b style="flex:1">History of ${esc(p)}</b><button class="btn sm" id="tm-hx">Close</button></div>
        ${raw(h.revisions.map((r, i) => `<div class="tm-row"><div class="grow"><b>Revision ${num(r.revision)}</b>${i === 0 ? ' <span class="chip ok">current</span>' : ''}${r.restoredFrom ? ` <span class="chip">restored from ${num(r.restoredFrom)}</span>` : ''}<div class="small muted">${raw(kb(r.size))} · ${ago(r.time)} · by ${esc(r.author || 'unknown')}</div></div><button class="btn sm" data-pv="${num(r.revision)}">Preview</button><button class="btn sm" data-dlr="${num(r.revision)}">Download</button>${i === 0 ? '' : `<button class="btn sm" data-rs="${num(r.revision)}">Restore</button>`}</div>`).join(''))}<div id="tm-pvbox"></div></div>`;
      $$(out, '#tm-hx').onclick = () => { out.innerHTML = ''; };
      out.querySelectorAll('[data-dlr]').forEach((b) => (b.onclick = () => download(slug, p, b.dataset.dlr)));
      out.querySelectorAll('[data-pv]').forEach((b) => (b.onclick = async () => {
        try {
          const v = await call('/api/projectfiles/get?' + q({ project: slug, path: p, revision: b.dataset.pv, preview: 1 }));
          const pre = document.createElement('div'); pre.className = 'tm-pre'; // textContent: file text is never parsed as HTML
          pre.textContent = v.binary ? 'This is not a text file: download it to open it.' : v.text + (v.truncated ? '\n… (shortened)' : '');
          const holder = $$(out, '#tm-pvbox'); holder.textContent = ''; holder.appendChild(pre);
        } catch (e) { fail(e); }
      }));
      out.querySelectorAll('[data-rs]').forEach((b) => (b.onclick = async () => {
        if (!confirm(`Make revision ${b.dataset.rs} the newest version of ${p}? Nothing is deleted: the current version stays in the history.`)) return;
        try { const r = await call('/api/projectfiles/restore', { method: 'POST', body: { project: slug, path: p, revision: Number(b.dataset.rs), base_revision: h.revisions[0].revision } }); toast(`Restored as revision ${r.revision}`); drawFiles(); } catch (e) {
          if (e.status !== 409) return fail(e);
          toast(`Not restored: ${p} was changed while this history was open. Look at the newest version, then restore again if you still want to.`); history(slug, p, out);
        }
      }));
    } catch (e) { fail(e); }
  }

  // ---------------- workspaces ----------------
  async function drawWorkspaces() {
    const box = document.querySelector('#tm-ws'); if (!box) return;
    const slug = T.project;
    let d; try { d = await call('/api/workspaces?' + q({ project: slug })); } catch (e) { box.innerHTML = `<h3>Agent workspaces</h3><div class="muted small">${esc(e.message)}</div>`; return; }
    if (slug !== T.project) return;
    box.innerHTML = `<h3>🧪 Agent workspaces <span class="small muted">Each agent works in its own copy of the project so two agents never overwrite each other. Finished work is reviewed before it joins the project.</span></h3>
      <div id="tm-wsout"></div>
      ${raw(d.workspaces.map((w) => {
    const c = w.changes;
    return `<div class="tm-row"><div class="grow"><b>${esc(w.agent || 'agent')}</b> on task <b>${esc(w.taskId || '?')}</b> ${w.active ? '<span class="chip ok">active</span>' : '<span class="chip warn">lease expired</span>'}
        <div class="small muted">Works on: ${esc((w.files || []).join(', ') || 'the whole project')}<br>Lease ends ${esc(w.leaseExpiresAt ? new Date(w.leaseExpiresAt).toLocaleString() : 'unknown')} · ${num(w.ahead)} ahead, ${num(w.behind)} behind the main copy${c ? ` · ${num(c.added)} new, ${num(c.modified)} changed, ${num(c.deleted)} removed${c.outsideScope ? ' · <b>touched files outside its scope</b>' : ''}` : ''}</div></div><button class="btn sm danger" data-wsx="${esc(w.id)}">Close…</button></div>`;
  }).join('')) || '<div class="small muted">No agents are working in separate workspaces right now.</div>'}`;
    const out = $$(box, '#tm-wsout');
    const close = async (id, force) => {
      try { await call('/api/workspaces/close', { method: 'POST', body: { project: slug, id, force: force === true } }); toast('Workspace closed'); drawWorkspaces(); } catch (e) {
        if (e.status !== 409 || force) return fail(e);
        const left = (e.body.changes || e.body.uncommitted || []).slice(0, 8);
        out.innerHTML = `<div class="tm-box bad"><b>This workspace has work that was not added to the project yet</b><div class="small" style="margin:6px 0">${raw(left.length ? esc(left.join(', ')) : esc(e.body.error || ''))}<br>Closing anyway throws that work away. This cannot be undone.</div>
          <div class="row" style="gap:8px"><button class="btn sm stop" id="tm-force">Discard the work and close</button><button class="btn sm" id="tm-keepws">Keep it open</button></div></div>`;
        $$(out, '#tm-keepws').onclick = () => { out.innerHTML = ''; };
        $$(out, '#tm-force').onclick = () => { if (confirm('Really discard this workspace\'s unfinished work?')) close(id, true); };
      }
    };
    box.querySelectorAll('[data-wsx]').forEach((b) => (b.onclick = () => { if (confirm('Close this workspace? If the agent has finished and its work was added to the project, nothing is lost.')) close(b.dataset.wsx); }));
  }

  // ---------------- AI team runs ----------------
  const count = (x) => (Array.isArray(x) ? x.length : Number(x) || 0);
  async function drawRuns() {
    const box = document.querySelector('#tm-runs'); if (!box) return;
    const slug = T.project;
    let d;
    try { d = await call('/api/team/runs'); } catch (e) {
      if (slug === T.project) box.innerHTML = `<h3>🤖 AI team runs</h3><div class="muted small">${e.status === 404 ? 'AI team runs are not available on this version of Cortex yet.' : esc(e.message)}</div>`;
      return;
    }
    if (slug !== T.project) return;
    const all = Array.isArray(d) ? d : d.runs || [];
    const runs = all.filter((r) => !r.project || r.project === slug);
    box.innerHTML = `<h3>🤖 AI team runs <span class="small muted">A plan split into tasks that AI agents carry out. Nothing starts until you approve it.</span></h3><div id="tm-runout"></div>
      ${raw(runs.map((r) => {
    const id = r.id || r.runId; const need = Array.isArray(r.needs_user) ? r.needs_user : r.needs_user ? [r.needs_user] : [];
    const done = r.finished || r.stopped;
    return `<div class="tm-row" style="display:block"><div class="row" style="align-items:center;gap:8px;flex-wrap:wrap"><b style="flex:1">${esc(r.goal || r.title || (Array.isArray(r.tasks) && r.tasks.length ? r.tasks.slice(0, 3).map((t) => t.title).join(' · ') + (r.tasks.length > 3 ? ` +${r.tasks.length - 3} more` : '') : id))}</b>${r.stopped ? '<span class="chip warn">stopped</span>' : r.finished ? '<span class="chip ok">finished</span>' : ''}</div>
      <div class="tm-pills"><span class="chip">${num(count(r.running))} running</span><span class="chip">${num(count(r.queued))} waiting</span><span class="chip ${count(r.blocked) ? 'warn' : ''}">${num(count(r.blocked))} blocked</span><span class="chip ok">${num(count(r.done))} done</span></div>
      ${need.length ? `<div class="tm-need"><b>Needs you:</b><ul style="margin:4px 0 0 18px;padding:0">${need.map((n) => `<li>${esc(typeof n === 'string' ? n : n.why || n.question || n.title || JSON.stringify(n))}</li>`).join('')}</ul></div>` : ''}
      ${done ? '' : `<div class="row" style="gap:8px;flex-wrap:wrap;margin-top:8px">${r.approved === true ? '' : `<button class="btn sm primary" data-ap="${esc(id)}">Approve and start</button>`}<button class="btn sm stop" data-st="${esc(id)}">Stop</button></div>`}</div>`;
  }).join('')) || '<div class="small muted">No AI team runs for this project.</div>'}`;
    const out = $$(box, '#tm-runout');
    box.querySelectorAll('[data-st]').forEach((b) => (b.onclick = async () => {
      if (!confirm('Stop this AI team run? Agents stop picking up new tasks. Finished work is kept.')) return;
      try { await call('/api/team/stop', { method: 'POST', body: { id: b.dataset.st } }); toast('Stopped'); drawRuns(); } catch (e) { fail(e); }
    }));
    box.querySelectorAll('[data-ap]').forEach((b) => (b.onclick = () => {
      out.innerHTML = `<div class="tm-box warn"><b>Start this AI team?</b><div class="small" style="margin:6px 0">This will <b>launch AI agents on this computer</b> to carry out the plan's tasks. They use your AI subscription or API credit and can change files in the project folder (each in its own workspace). You can press Stop at any time.</div>
        <div class="grid2"><div class="field"><label for="tm-tool">AI tool</label><select class="input" id="tm-tool"><option value="claude">Claude Code</option><option value="codex">Codex</option></select></div>
        <div class="field"><label for="tm-model">Model (optional)</label><input class="input" id="tm-model" placeholder="leave empty for the default"></div>
        <div class="field"><label for="tm-min">Time limit (minutes)</label><input class="input" id="tm-min" type="number" min="1" max="480" value="30"></div></div>
        <div class="row" style="gap:8px"><button class="btn sm primary" id="tm-go">Yes, approve and start</button><button class="btn sm" id="tm-no">Cancel</button></div></div>`;
      $$(out, '#tm-no').onclick = () => { out.innerHTML = ''; };
      $$(out, '#tm-go').onclick = async () => {
        try {
          await call('/api/team/approve', { method: 'POST', body: { id: b.dataset.ap, tool: $$(out, '#tm-tool').value, model: $$(out, '#tm-model').value.trim() || undefined, maxMinutes: Math.max(1, Math.min(480, Number($$(out, '#tm-min').value) || 30)) } });
          toast('Approved: the agents are starting'); out.innerHTML = ''; drawRuns();
        } catch (e) { fail(e); }
      };
    }));
  }
})();
