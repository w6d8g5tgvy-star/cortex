// Agents page (2.8): a list of tasks, each with its own conversation with the agent the task is assigned to.
// Only the parts that changed are redrawn, so typing, scrolling and an open log survive live updates. Every dynamic
// value that reaches innerHTML goes through esc() or md().
(() => {
  const css = `
  .ib{display:grid;grid-template-columns:minmax(260px,340px) minmax(0,1fr);gap:14px;flex:1 0 0;min-height:440px}.ib-top.page-head{margin-bottom:16px;flex-wrap:nowrap}.ib-top>div:first-child{min-width:0}.ib-top .actions{flex:none}
  #main:has(> .ib){display:flex;flex-direction:column;padding-bottom:18px}#main:has(> .ib)>:not(.ib){flex:none} /* the inbox takes the height that is left */
  .ib>.panel{padding:0;display:flex;flex-direction:column;min-height:0;overflow:hidden}
  .ib-tools{padding:12px;display:flex;flex-direction:column;gap:8px;border-bottom:1px solid var(--edge)}
  .ib-list{flex:1;overflow:auto;padding:6px}
  .ib-row{display:block;width:100%;text-align:left;border:1px solid transparent;background:none;border-radius:12px;padding:10px 11px;cursor:pointer;color:var(--text);font:inherit}
  .ib-row:hover{background:var(--glass-hover)}.ib-row.on{background:var(--accent-soft);border-color:var(--edge-2)}
  .ib-row .l{display:flex;gap:8px;align-items:center}.ib-row b{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
  .ib-row small,.ib-row p{display:block;margin:2px 0 0;font-size:12.5px;color:var(--text-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ib-row .m{display:flex;gap:8px;align-items:center;margin-top:3px}.ib-row .m small{flex:1;min-width:0;margin:0}.ib-row .m time{flex:none;font-size:12px;color:var(--text-3)}.ib-row .spill{flex:none;padding:1px 8px}
  .ib-new{flex:none;min-width:20px;padding:1px 6px;border-radius:99px;background:var(--badge);color:#fff;font-size:11px;font-weight:700;text-align:center}
  .ib-head{padding:14px 18px;border-bottom:1px solid var(--edge);display:flex;gap:10px;align-items:center}
  .ib-head .t{flex:1;min-width:0}.ib-head h2{margin:0;font-size:17px;line-height:1.35;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.ib-head .s{font-size:13px;color:var(--text-2);overflow-wrap:anywhere}
  .ib-info{display:flex;flex-wrap:wrap;column-gap:22px;border-bottom:1px solid var(--edge);padding:0 18px;font-size:13px;max-height:42%;overflow:auto;flex:none}.ib-info details[open]{flex-basis:100%}.ib-info summary{cursor:pointer;padding:9px 0;color:var(--text-2)}
  .ib-info .e{display:flex;gap:10px;padding:3px 0;color:var(--text-2);overflow-wrap:anywhere}.ib-info .e span:first-child{flex:none;color:var(--text-3)}
  .ib-log{flex:1;overflow:auto;padding:16px 18px;display:flex;flex-direction:column;gap:12px;min-height:0}
  .ib-m{max-width:82%;align-self:flex-start}.ib-m.me{align-self:flex-end}
  .ib-m .b{padding:10px 14px;border-radius:14px;border:1px solid var(--edge);background:var(--glass-2);line-height:1.55;overflow-wrap:anywhere}
  .ib-m.me .b{background:var(--accent-soft);white-space:pre-wrap}.ib-m.bad .b{border-color:var(--bad)}.ib-m .b.prose{overflow:auto}
  .ib-m .w{font-size:12px;color:var(--text-2);margin:0 4px 3px}.ib-m .st{font-size:12px;color:var(--text-2);margin:4px 4px 0;display:flex;gap:8px;flex-wrap:wrap;align-items:center}.ib-m.me .w,.ib-m.me .st{justify-content:flex-end;text-align:right}
  .ib-m .st.failed{color:var(--bad)}.ib-m .st.replied{color:var(--ok)}
  .ib-foot{border-top:1px solid var(--edge);padding:12px 18px;display:flex;flex-direction:column;gap:8px}
  .ib-foot form{display:flex;gap:10px;align-items:flex-end}.ib-foot textarea{flex:1;min-height:46px;max-height:180px;resize:none;font:inherit;line-height:1.45}
  .ib-hint{font-size:12.5px;color:var(--text-2);overflow-wrap:anywhere}
  .ib-warn{padding:10px 12px;border-radius:12px;border:1px solid rgba(255,195,92,.5);background:rgba(255,195,92,.08);font-size:13px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}.ib-warn span{flex:1;min-width:180px;overflow-wrap:anywhere}
  .ib-pick{max-height:240px;overflow:auto;display:flex;flex-direction:column;gap:4px;border:1px solid var(--edge);border-radius:12px;padding:6px}
  .ib [hidden]{display:none!important}.ib-back{display:none}
  .ib-row:focus-visible,.ib .btn:focus-visible,.ib-info summary:focus-visible{outline:2px solid var(--cyan);outline-offset:-2px}
  @media (max-width:900px){
    .ib{grid-template-columns:minmax(0,1fr)}.ib:not(.has-sel) .ib-chat,.ib.has-sel .ib-side{display:none}.ib-back{display:inline-flex;min-width:44px;min-height:44px}
    .ib-m{max-width:92%}.ib-row,.ib .btn,.ib-top .btn,.ib-warn .btn,.ib .seg button,.ib select.input,.ib input.input{min-height:44px}.ib-info summary{padding:13px 0}.ib textarea,.ib select.input,.ib input.input{font-size:16px}
  }
  @media (max-width:760px){.ib-top.page-head{flex-wrap:wrap}.ib-head h2{font-size:16px}#main:has(> .ib){padding-bottom:6px}.ib{min-height:320px}body.ib-open .page-head{display:none}body.ib-open .ib{min-height:280px}.ib-head,.ib-foot{padding:10px 12px}.ib-log{padding:12px}.ib-info{padding:0 12px}}`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  const I = { rows: [], task: '', d: null, filter: 'all', q: '', project: '', ack: {}, sending: new Set(), drawn: {}, loadNo: 0, problem: '' };
  const el = (id) => document.querySelector('#ib-' + id);
  const onPage = () => S.route[0] === 'agents' && S.route[1] !== 'control';
  const enc = encodeURIComponent;
  async function call(path, body) {
    const headers = { 'Content-Type': 'application/json' }; if (TOKEN) headers.Authorization = 'Bearer ' + TOKEN;
    const r = await fetch(path, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { status: r.status, code: j.code });
    return j;
  }
  // Drafts are kept per task on this device: { text, to, id, sent }. `id` belongs to the text in `sent`, so sending the
  // same text again after a lost connection (or a reload) cannot deliver it twice.
  const mem = {};
  const draft = (t) => mem[t] || (mem[t] = store.get('chatDraft.' + t, null) || { text: '' });
  const keep = (t, d) => { mem[t] = d; if (d.text) store.set('chatDraft.' + t, d); else { try { localStorage.removeItem('cortex.chatDraft.' + t); } catch { /* private window */ } } };
  const put = (id, html) => { const e = el(id); if (e && I.drawn[id] !== html) { I.drawn[id] = html; const f = e.contains(document.activeElement) && Object.entries(document.activeElement.dataset)[0]; e.innerHTML = html;
    if (f) { const b = [...e.querySelectorAll('button')].find((x) => x.dataset[f[0]] === f[1]); if (b) b.focus({ preventScroll: true }); } return true; // the keyboard stays where it was
   } return false; };

  const STATE = { working: 'Working', waiting: 'Open', 'needs-you': 'Needs you', quiet: 'Quiet', any: 'Next check-in', unknown: 'Not seen yet', ended: 'Ended', none: 'No agent', you: 'Yours' };
  const NAMES = [[/^claude-code(?= |$)/, 'Claude Code'], [/^openai-mcp Codex(?= |$)/, 'Codex'], [/^openai-mcp ChatGPT(?= |$)/i, 'ChatGPT']];
  const name = (s) => NAMES.reduce((x, [re, n]) => x.replace(re, n), String(s || ''));
  const who = (o) => (o.state === 'none' ? 'Nobody assigned' : o.state === 'you' ? 'Assigned to you' : name(o.agent));
  /** The session id is only shown where two sessions of the same agent could be mixed up. */
  const twins = (o) => !!I.d && (I.d.choices.filter((c) => c.agent === o.agent).length > 1 || I.d.messages.some((m) => m.from === 'you' && m.to.agent === o.agent && m.to.session && m.to.session !== (I.d.owner.agent === o.agent ? I.d.owner.session : o.session)));
  const short = (o) => name(o.agent) + (o.session && twins(o) ? ` (${String(o.session).slice(0, 12)})` : '');
  const allowed = (o) => !['none', 'you', 'ended'].includes(o.state);
  const explain = (o) => ({
    working: 'Working now. Gets this at its next step.', 'needs-you': 'Waiting for you. Gets this when it checks in.',
    waiting: 'Not working now. Gets this when it next checks in.', quiet: `Not active: last seen ${timeAgo(o.last_seen)}. Your message waits until it checks in.`,
    unknown: 'Not seen yet. Your message waits until it checks in.', any: `Goes to the next ${name(o.agent)} session that checks in.`,
    ended: 'This session has ended. Choose another agent to continue.', none: 'Choose an agent to start a conversation.', you: 'This task is yours. Choose an agent to talk to one about it.' }[o.state]);

  // ---------------- list ----------------
  function drawList() {
    const q = I.q.trim().toLowerCase();
    const rows = I.rows.filter((r) => (I.filter === 'all' || (I.filter === 'unread' ? r.unread || r.task === I.task : ['working', 'needs-you'].includes(r.owner.state))) && (!I.project || r.project === I.project)
      && (!q || `${r.title} ${r.owner.address} ${name(r.owner.agent)} ${(proj(r.project) || {}).title || ''} ${r.last ? r.last.text : ''}`.toLowerCase().includes(q)));
    put('rows', rows.map((r) => {
      const d = draft(r.task).text.trim(); const p = proj(r.project);
      return `<button class="ib-row ${r.task === I.task ? 'on' : ''}" data-ib="${esc(r.task)}" ${r.task === I.task ? 'aria-current="true"' : ''}><span class="l"><b>${esc(r.title)}</b>${r.unread ? `<span class="ib-new" aria-label="${Number(r.unread)} unread">${Number(r.unread)}</span>` : ''}</span>
        <span class="m">${['working', 'needs-you'].includes(r.owner.state) ? `<span class="spill ${esc(r.owner.state)}">${esc(STATE[r.owner.state])}</span>` : ''}<small>${esc(who(r.owner))}${['none', 'you', 'working', 'needs-you'].includes(r.owner.state) ? '' : ' · ' + esc(STATE[r.owner.state])} · ${esc(STATUS_LABEL[r.status] || r.status)}${p ? ' · ' + esc(p.title) : ''}</small>${r.last ? `<time datetime="${esc(r.last.ts)}">${esc(timeAgo(r.last.ts))}</time>` : ''}</span>
        ${d ? `<p>Draft: ${esc(d.slice(0, 120))}</p>` : r.last ? `<p>${r.failed ? 'Failed: ' : ''}${esc(r.last.from === 'you' ? 'You' : name(r.last.from))}: ${esc(r.last.text)}</p>` : ''}</button>`;
    }).join('') || `<div class="empty">${I.rows.length ? 'No matching tasks.<br><button class="btn sm" data-ibclear style="margin-top:12px">Show all tasks</button>' : I.down ? `${esc(I.down)}<br><button class="btn sm" data-ibretry style="margin-top:12px">Try again</button>` : I.loaded ? 'No open tasks.<br><button class="btn sm" data-go="board" style="margin-top:12px">Open the Board</button>' : 'Loading…'}</div>`);
    for (const b of document.querySelectorAll('#ib [data-ibf]')) { const on = b.dataset.ibf === I.filter; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); }
    S.unreadChats = I.rows.reduce((n, r) => n + r.unread, 0); renderNav();
  }

  // ---------------- conversation ----------------
  const status = (m) => ({ queued: 'Queued · not picked up yet', taken: `Picked up by ${name(m.takenBy) || 'the agent'}${m.takenAt ? ' ' + timeAgo(m.takenAt) : ''} · no answer yet`, replied: 'Answered', failed: `Failed${m.why ? ': ' + m.why : ''}`, cancelled: 'Withdrawn' }[m.status] || m.status);
  const bubble = (m) => (m.from === 'you'
    ? `<div class="ib-m me ${m.status === 'failed' ? 'bad' : ''}" data-mid="${esc(m.id)}"><div class="w">You to ${esc(short(m.to))} · ${esc(timeAgo(m.ts))}</div><div class="b">${esc(m.text)}</div>
        <div class="st ${esc(m.status)}"><span>${esc(status(m))}</span>${m.status === 'queued' ? `<button class="btn sm ghost" data-ibcancel="${esc(m.id)}">Withdraw</button>` : m.status === 'failed' ? `<button class="btn sm ghost" data-ibagain="${esc(m.id)}">Write again</button>` : ''}</div></div>`
    : `<div class="ib-m ${m.failed ? 'bad' : ''}" data-mid="${esc(m.id)}"><div class="w">${esc(name(m.agent))}${m.failed ? ' could not do it' : ''} · ${esc(timeAgo(m.ts))}</div><div class="b prose" style="padding:10px 14px">${md(m.text)}</div></div>`);
  /** The agent changed since the user opened or last confirmed this conversation. */
  function moved() {
    const o = I.d.owner; const seen = I.ack[I.d.task];
    return seen !== undefined && seen !== o.address && !(o.follows && seen === o.agent);
  }
  function drawChat() {
    const d = I.d; const box = document.querySelector('#ib'); if (!box) return;
    box.classList.toggle('has-sel', !!I.task); document.body.classList.toggle('ib-open', !!I.task);
    el('empty').hidden = !!d; for (const id of ['head', 'info', 'log', 'foot']) el(id).hidden = !d;
    if (!d) { put('empty', I.problem ? `${esc(I.problem)}${I.again ? '<br><button class="btn sm" data-ibretry style="margin-top:12px">Try again</button>' : ''}${I.task ? '<br><button class="btn sm" data-ibback style="margin-top:12px">Back to tasks</button>' : ''}` : I.task ? 'Loading…' : 'Choose a task to talk to its agent.'); return; }
    const o = d.owner;
    if (I.ack[d.task] === undefined) { const x = draft(d.task); I.ack[d.task] = x.text && x.to !== undefined ? x.to : o.address; } // a draft remembers who it was written to
    put('title', `<h2>${esc(d.title)}</h2><div class="s">${esc(who(o))}${['none', 'you'].includes(o.state) ? '' : ' · ' + esc(STATE[o.state])}${o.model ? ' · ' + esc(shortModel(o.model)) : ''}${o.step && !['ended', 'none', 'you'].includes(o.state) ? ' · ' + esc(o.step) : ''}</div>`);
    const p = proj(d.project);
    put('about', `<b style="overflow-wrap:anywhere">${esc(d.title)}</b><div class="s small muted">${esc(STATUS_LABEL[d.status] || d.status)}${d.priority ? ' · ' + esc(d.priority) : ''}${p ? ' · ' + esc(p.title) : ''}${o.address && allowed(o) ? ' · ' + esc(o.address) : ''}</div>${d.about ? `<div class="prose" style="padding:6px 0">${md(d.about)}</div>` : ''}<button class="btn sm" data-task="${esc(d.task)}" style="margin:4px 0 10px">Open task</button>`);
    put('events', d.log.slice().reverse().map((e) => `<div class="e"><span>${esc(new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</span><span>${esc(e.text)}</span></div>`).join('') || '<div class="e">No steps reported by this session.</div>');
    const log = el('log'); const atEnd = I.jump || log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    put('log', d.messages.map(bubble).join('') || `<div class="empty">${allowed(o) ? `No messages yet. Write to ${esc(name(o.agent))} below.` : 'No messages yet.'}</div>`);
    I.jump = false;
    const stale = moved(); const old = d.messages.filter((m) => m.from === 'you' && m.status === 'queued' && (m.to.session ? m.to.session !== o.session : m.to.agent !== o.agent)).length;
    const problem = I.err && I.err.task === d.task ? `<div class="ib-warn" role="alert"><span>${esc(I.err.text)}</span></div>` : '';
    put('note', problem + (stale && allowed(o) ? `<div class="ib-warn" role="alert"><span>This task is now with <b>${esc(short(o))}</b>. ${draft(d.task).text ? 'Your text is kept and has not been sent.' : ''}</span><button class="btn sm primary" data-ibok>Continue with ${esc(name(o.agent))}</button></div>`
      : old ? `<div class="ib-warn"><span>${Number(old)} earlier message(s) still wait for the previous agent. Withdraw them above if they are no longer needed.</span></div>` : ''));
    put('hint', esc(allowed(o) ? `${short(o)}: ${explain(o)}` : explain(o)));
    put('pickbtn', allowed(o) ? 'Change agent' : 'Choose agent');
    if (!el('pick').hidden) drawPick();
    const ta = el('text'); ta.disabled = !allowed(o); ta.placeholder = allowed(o) ? `Message ${name(o.agent)}` : 'No agent to write to'; buttons();
    if (atEnd) log.scrollTop = log.scrollHeight; // last: a notice below makes the room for messages smaller
  }
  function buttons() { const d = I.d; if (!d) return; const b = el('send'); b.disabled = !allowed(d.owner) || moved() || I.sending.has(d.task) || !el('text').value.trim(); b.textContent = I.sending.has(d.task) ? 'Sending…' : 'Send'; }
  function drawPick() {
    const c = I.d.choices; const names = [...new Set(c.map((x) => x.agent))];
    put('pick', (c.length ? c.map((x) => `<button type="button" class="ib-row" data-ibto="${esc(x.address)}"><span class="l"><b>${esc(name(x.agent))}</b><span class="spill ${esc(x.status)}">${esc(timeAgo(x.last_seen))}</span></span><small>${esc(x.title || x.step || x.session)}${x.project ? ' · ' + esc((proj(x.project) || {}).title || x.project) : ''}</small></button>`).join('')
      + names.map((n) => `<button type="button" class="ib-row" data-ibto="${esc(n)}"><span class="l"><b>Any ${esc(name(n))} session</b></span><small>The next one that checks in</small></button>`).join('')
      : '<div class="empty">No agent has checked in during the last 3 days. Start one under Start and manage.</div>'));
  }

  const plain = (e) => (e.status ? e.message : 'No connection to Cortex.');
  // ---------------- loading ----------------
  async function loadChat() {
    const task = I.task; if (!task) { I.d = null; return drawChat(); }
    const no = ++I.loadNo;
    try { const d = await call('/api/threads?task=' + enc(task)); if (no !== I.loadNo || task !== I.task || !onPage()) return; I.d = d; I.problem = ''; } catch (e) {
      if (no !== I.loadNo || task !== I.task) return;
      if (e.status === 404 || !I.d) { I.d = null; I.problem = plain(e); I.again = !e.status; } // otherwise keep showing what we have
    }
    drawChat(); markRead();
  }
  function markRead() {
    const d = I.d; if (!d || document.visibilityState !== 'visible' || !onPage()) return;
    const ids = d.messages.filter((m) => m.unread).map((m) => m.id); if (!ids.length) return;
    call('/api/threads/read', { task: d.task, ids }).then(() => { for (const m of d.messages) if (ids.includes(m.id)) m.unread = undefined; const r = I.rows.find((x) => x.task === d.task); if (r) { r.unread = d.messages.filter((m) => m.unread).length; drawList(); } }).catch(() => {});
  }
  async function loadList() { try { const r = await call('/api/threads'); I.rows = r.threads; I.loaded = true; I.down = ''; if (onPage()) { drawList(); put('alert', (r.approvals ? `<div class="ib-warn" style="margin-bottom:12px"><span>${Number(r.approvals)} agent start(s) wait for your OK.</span><button class="btn sm primary" data-go="agents/control">Review</button></div>` : '') + ((r.problems || []).length ? `<div class="ib-warn" style="margin-bottom:12px"><span>The saved conversation of ${esc(r.problems.join(', '))} could not be read. It was left as it is.</span></div>` : '')); } } catch (e) { I.down = plain(e); if (!I.rows.length && onPage()) drawList(); } }
  let timer = null;
  /** Something changed (a reply, a step, a task): refresh what is on the screen. */
  window.inboxChanged = () => { clearTimeout(timer); timer = setTimeout(() => { if (onPage()) { loadList(); loadChat(); } else call('/api/threads/unread').then((r) => { if (S.unreadChats !== r.unread) { S.unreadChats = r.unread; renderNav(); } }).catch(() => {}); }, 200); };

  // ---------------- actions ----------------
  async function send() {
    const d = I.d; const ta = el('text'); const text = ta.value.trim();
    if (!d || !text || I.sending.has(d.task) || !allowed(d.owner) || moved()) return;
    const task = d.task; const x = draft(task);
    if (!x.id || x.sent !== text) { x.id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join(''); x.sent = text; }
    x.text = ta.value; x.to = d.owner.address; keep(task, x); I.err = null; I.sending.add(task); buttons();
    try {
      await call('/api/threads/send', { task, project: d.project, to: d.owner.address, id: x.id, text });
      const now = draft(task); const same = now.text.trim() === text; keep(task, same ? { text: '' } : { text: now.text, to: now.to }); // typed more while it was sending? keep that
      if (I.task === task) { if (same) { ta.value = ''; grow(); } I.jump = true; }
    } catch (e) { I.err = { task, text: e.status ? e.message : 'Not confirmed: no connection to Cortex. Your text is kept, and sending it again is safe.' }; } // shown above the text: a pop-up would cover Send
    I.sending.delete(task); loadList(); if (I.task === task) { if (I.d) drawChat(); await loadChat(); }
  }
  const grow = () => { const t = el('text'); t.style.height = 'auto'; t.style.height = Math.min(180, t.scrollHeight + 2) + 'px'; };
  const open = (task) => { location.hash = '#/agents' + (task ? '/' + enc(task) : ''); };

  function frame() {
    main.innerHTML = `<div class="page-head ib-top"><div><h1>Agents</h1><p>Choose a task to talk to its agent. A message never starts an agent. Without a task, use <a href="#/chat">Chat</a>.</p></div><div class="actions"><button class="btn sm" data-go="agents/control">Start and manage agents</button></div></div>
      <div id="ib-alert"></div><div class="ib" id="ib">
        <div class="panel ib-side"><div class="ib-tools"><input class="input" id="ib-q" type="search" placeholder="Find a task or agent" aria-label="Find a task or agent" value="${esc(I.q)}">
          <div class="row" style="flex-wrap:wrap;gap:8px"><div class="seg"><button data-ibf="all">All</button><button data-ibf="unread">Unread</button><button data-ibf="working">Working</button></div><select class="input" id="ib-proj" aria-label="Project" style="flex:1;min-width:110px">${projectOptions(I.project, 'All projects')}</select></div></div>
          <div class="ib-list" id="ib-rows"></div></div>
        <section class="panel ib-chat" aria-label="Conversation"><div class="empty" id="ib-empty" style="margin:auto"></div>
          <div class="ib-head" id="ib-head" hidden><button class="btn ghost ib-back" data-ibback aria-label="Back to tasks">←</button><div class="t" id="ib-title"></div></div>
          <div class="ib-info" id="ib-info" hidden><details><summary>Task details</summary><div id="ib-about"></div></details><details><summary>Progress log</summary><div id="ib-events" style="padding-bottom:10px"></div></details></div>
          <div class="ib-log" id="ib-log" role="log" aria-live="polite" tabindex="0" aria-label="Messages" hidden></div>
          <div class="ib-foot" id="ib-foot" hidden><div id="ib-note"></div><div class="ib-pick" id="ib-pick" hidden></div>
            <form id="ib-form"><textarea class="input" id="ib-text" rows="1" maxlength="8000" aria-label="Message" aria-describedby="ib-hint"></textarea><button class="btn primary" id="ib-send">Send</button></form>
            <div class="row" style="gap:10px"><div class="ib-hint" id="ib-hint" style="flex:1"></div><button type="button" class="btn sm ghost" id="ib-pickbtn" aria-expanded="false"></button></div></div>
        </section></div>`;
    I.drawn = {};
    el('q').oninput = (e) => { I.q = e.target.value; drawList(); };
    el('proj').onchange = (e) => { I.project = e.target.value; drawList(); };
    el('text').oninput = (e) => { if (!I.d) return; const x = draft(I.d.task); x.text = e.target.value; if (x.to === undefined) x.to = I.ack[I.d.task]; keep(I.d.task, x.text ? x : { text: '' }); grow(); buttons(); clearTimeout(I.lt); I.lt = setTimeout(drawList, 300); };
    el('text').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches) { e.preventDefault(); send(); } };
    el('form').onsubmit = (e) => { e.preventDefault(); send(); };
    el('pickbtn').onclick = () => { const p = el('pick'); p.hidden = !p.hidden; el('pickbtn').setAttribute('aria-expanded', !p.hidden); if (!p.hidden) drawPick(); };
    el('rows').onkeydown = (e) => { // arrow keys move through the list
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key]; const at = e.target.closest('[data-ib]'); if (!step || !at) return;
      const to = step > 0 ? at.nextElementSibling : at.previousElementSibling; e.preventDefault(); if (to) to.focus();
    };
    document.querySelector('#ib').onclick = async (e) => {
      const b = e.target.closest('button'); if (!b) return; const v = b.dataset;
      try {
        if (v.ib) open(v.ib);
        else if (v.ibf) { I.filter = v.ibf; drawList(); }
        else if (v.ibback !== undefined) open('');
        else if (v.ibretry !== undefined) { loadList(); loadChat(); }
        else if (v.ibclear !== undefined) { I.q = ''; I.project = ''; I.filter = 'all'; el('q').value = ''; el('proj').value = ''; drawList(); }
        else if (v.ibok !== undefined) { I.ack[I.d.task] = I.d.owner.address; const x = draft(I.d.task); if (x.text) { x.to = I.d.owner.address; keep(I.d.task, x); } drawChat(); el('text').focus(); }
        else if (v.ibcancel) { await call('/api/threads/cancel', { task: I.d.task, id: v.ibcancel }); loadChat(); loadList(); }
        else if (v.ibagain) { const m = I.d.messages.find((x) => x.id === v.ibagain); if (m && !el('text').value.trim()) { el('text').value = m.text; el('text').oninput({ target: el('text') }); } else toast('Send or clear the text you have written first.'); el('text').focus(); }
        else if (v.ibto) {
          const task = I.d.task; const r = await call('/api/threads/assign', { task, to: v.ibto, from: I.d.owner.address });
          I.ack[task] = r.owner.address; const x = draft(task); if (x.text) { x.to = r.owner.address; keep(task, x); } // chosen by the user: no second question
          if (I.task === task) { el('pick').hidden = true; el('pickbtn').setAttribute('aria-expanded', false); } loadChat(); loadList();
        }
      } catch (er) { fail(er); loadChat(); }
    };
  }
  window.renderInbox = function renderInbox() {
    if (!document.querySelector('#ib')) { frame(); I.task = null; }
    const task = S.route[1] || '';
    if (task !== I.task) {
      I.task = task; I.d = null; I.problem = ''; I.jump = true; el('pick').hidden = true; el('pickbtn').setAttribute('aria-expanded', false);
      delete I.ack[task]; el('text').value = task ? draft(task).text : ''; grow(); drawChat();
      main.scrollTo({ top: 0, behavior: 'instant' }); // on a phone the list may have been scrolled
    }
    drawList(); loadList(); loadChat();
  };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && onPage()) window.inboxChanged(); });
  window.addEventListener('hashchange', () => { if (!onPage()) document.body.classList.remove('ib-open'); });
  window.inboxChanged();
})();
