// Agents → "Autonomous work" (2.7): goal runs with their evidence, the grants that let an outside AI (for example
// ChatGPT) start work inside a scope you set, and the test profiles (fixed commands) that verify the work.
// Creating grants and test profiles works only on the computer running Cortex; revoking, approving and cancelling work anywhere.
(() => {
  const css = `
  .au-sec{margin-top:14px}.au-sec h4{margin:0 0 6px;font-size:13px}
  .au-row{padding:10px 12px;border-radius:12px;border:1px solid var(--edge,rgba(255,255,255,.08));background:rgba(255,255,255,.02);margin:6px 0}
  .au-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.au-head b{flex:1;min-width:180px}
  .au-st{font-size:11px;padding:2px 8px;border-radius:99px;background:rgba(255,255,255,.08)}
  .au-st.verified,.au-st.active{background:rgba(62,224,143,.18);color:var(--ok)}.au-st.escalated,.au-st.failed,.au-st.revoked,.au-st.expired{background:rgba(255,140,140,.16);color:var(--bad)}
  .au-st.working,.au-st.evaluating,.au-st.queued{background:rgba(71,227,255,.14);color:var(--cyan)}.au-st.awaiting_approval{background:rgba(245,184,75,.18);color:var(--warn)}
  .au-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-top:8px}
  .au-form label{font-size:12px;display:grid;gap:3px}
  .au-ok{color:var(--ok)}.au-no{color:var(--bad)}.au-later{color:var(--warn)}
  .au-pre{white-space:pre-wrap;font:11.5px ui-monospace,monospace;max-height:160px;overflow:auto;background:rgba(0,0,0,.25);padding:8px;border-radius:8px;margin:6px 0 0}`;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
  const E = (s) => (typeof esc === 'function' ? esc(s) : String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const label = { awaiting_approval: 'waiting for you', queued: 'queued', working: 'working', evaluating: 'checking', verified: 'verified', failed: 'failed', escalated: 'needs you', cancelled: 'cancelled', rejected: 'declined' };
  const splitCmd = (s) => (String(s).match(/"[^"]*"|\S+/g) || []).map((x) => x.replace(/^"|"$/g, ''));

  async function panel() {
    const main = document.querySelector('#main');
    if (!main || main.querySelector('#au-panel')) return;
    const p = document.createElement('div'); p.className = 'panel'; p.id = 'au-panel'; p.style.marginBottom = '16px';
    const jb = main.querySelector('#jb-panel'); if (jb && jb.nextSibling) jb.parentNode.insertBefore(p, jb.nextSibling); else main.appendChild(p);
    let proj = ''; let rgoal = 'Build a Roblox game'; let ragent = 'connector app';
    const draw = async () => {
      let goals, grants, local, profs, ready, plans;
      try {
        [goals, grants, local] = await Promise.all([api('/api/goals'), api('/api/grants'), api('/api/settings').then((s) => !!s.local).catch(() => false)]);
        const projects = (S.projects || []);
        if (!proj && projects.length) proj = projects[0].slug;
        profs = proj ? await api('/api/test-profiles?project=' + encodeURIComponent(proj)) : { profiles: [] };
        [ready, plans] = await Promise.all([api('/api/readiness?' + new URLSearchParams({ goal: rgoal, project: proj, agent: ragent })).catch(() => null), api('/api/goal-plans').catch(() => ({ plans: [] }))]);
      } catch (e) { p.innerHTML = `<h3>Autonomous work</h3><div class="small muted">${E(e.message)}</div>`; return; }
      const projOpts = (S.projects || []).map((x) => `<option value="${E(x.slug)}"${x.slug === proj ? ' selected' : ''}>${E(x.title)}</option>`).join('');
      const runRow = (r) => {
        const last = r.attempts[r.attempts.length - 1];
        return `<div class="au-row"><div class="au-head"><b>${E(r.goal.slice(0, 140))}</b><span class="au-st ${E(r.state)}">${E(label[r.state] || r.state)}</span></div>
          <div class="small muted">${E(r.project)} · asked by ${E(r.requested_by)} · check: ${E(r.test_profile.name)} (${E(r.test_profile.command)})${r.test_profile.hidden_tests ? ' + hidden tests' : ''} · ${r.metrics.attempts} attempt(s), ${r.metrics.repairs} repair(s), ${r.metrics.minutes} min, $${r.metrics.cost_usd}${r.branch ? ` · branch <code>${E(r.branch)}</code>` : ''}</div>
          ${last && last.verdict ? `<details><summary class="small" style="cursor:pointer">Evidence: attempt ${last.n} ${E(last.verdict)}${last.reasons && last.reasons.length ? ' — ' + E(last.reasons.join('; ')) : ''}</summary><div class="small">Tests ${last.tests.pass ? 'passed' : 'failed'} (exit ${E(last.tests.exit)}, ${last.tests.ms} ms${last.tests.hidden ? ', with hidden tests' : ''}) · tests untouched: ${last.tamper.ok ? 'yes' : 'NO (' + E(last.tamper.files.join(', ')) + ', reverted)'} · changed: ${E((last.changed.files || []).join(', ') || 'nothing')}</div><pre class="au-pre">${E(last.tests.output_tail)}</pre></details>` : ''}
          <div class="au-head" style="margin-top:6px">${r.state === 'awaiting_approval' ? `<button class="btn sm primary" data-g="approve" data-id="${r.id}">Approve</button><button class="btn sm ghost" data-g="reject" data-id="${r.id}">Decline</button>` : ''}${!r.terminal && r.state !== 'awaiting_approval' ? `<button class="btn sm" data-g="cancel" data-id="${r.id}">Cancel</button>` : ''}</div></div>`;
      };
      const readyBox = (r) => {
        const mark = (c) => c.ok ? '<span class="au-ok">✓</span>' : c.level === 'need' ? '<span class="au-no">✗</span>' : '<span class="au-later">○</span>';
        const head = r.ready ? '<b class="au-ok">Ready: Cortex can start and verify this goal.</b>' : `<b class="au-no">Not ready: ${r.blockers.length} thing${r.blockers.length === 1 ? '' : 's'} to set up first.</b>`;
        return `<div class="au-row"><div>${head}${r.domains.length ? ` <span class="small muted">(${E(r.domains.join(', '))})</span>` : ''}</div>
          ${r.checks.map((c) => `<div class="small" style="margin-top:4px">${mark(c)} ${E(c.label)}${c.ok ? '' : ` <span class="muted">→ ${E(c.fix)}${c.level === 'playtest' ? ' (only for a real playtest)' : c.level === 'optional' ? ' (optional: without it you approve each run)' : ''}</span>`}</div>`).join('')}
          ${r.limits.length ? `<div class="small muted" style="margin-top:6px">${E(r.limits.join(' '))}</div>` : ''}</div>`;
      };
      const planRow = (x) => `<div class="au-row"><div class="au-head"><b>${E(x.title)}</b><span class="au-st ${E(x.state)}">${E(label[x.state] || x.state)}</span></div>
        <div class="small muted">${E(x.project)} · asked by ${E(x.requested_by)} · ${x.metrics.verified}/${x.metrics.steps} steps verified, ${x.metrics.first_try_passes} first try, ${x.metrics.repairs} repair(s), $${x.metrics.cost_usd}${x.branch ? ` · branch <code>${E(x.branch)}</code>` : ''}</div>
        ${x.steps.map((st) => `<div class="small">${st.n}. ${E(st.goal.slice(0, 120))} · <span class="au-st ${E(st.state)}">${E(st.state)}</span></div>`).join('')}
        <div class="au-head" style="margin-top:6px">${x.state === 'awaiting_approval' ? `<button class="btn sm primary" data-pl="approve" data-id="${x.id}">Approve all steps</button><button class="btn sm ghost" data-pl="reject" data-id="${x.id}">Decline</button>` : ''}${!x.terminal && x.state !== 'awaiting_approval' ? `<button class="btn sm" data-pl="cancel" data-id="${x.id}">Cancel</button>` : ''}</div></div>`;
      const grantRow = (g) => `<div class="au-row"><div class="au-head"><b>${E(g.agent)}</b><span class="au-st ${E(g.status)}">${E(g.status)}</span>${g.status === 'active' ? `<button class="btn sm" data-r="${g.id}">Revoke</button>` : ''}</div>
        <div class="small muted">Projects: ${E(g.projects.join(', '))} · computers: ${E(g.computers.join(', '))} · ${E(g.tools.join('/'))}${g.models.length ? ' (' + E(g.models.join(', ')) + ')' : ''} · ${g.maxConcurrent} at once, ${g.jobsPerDay}/day, ${g.maxMinutesPerJob} min/job · ${g.autoApprove ? 'no per-job approval' : 'each job needs your OK'} · until ${E(String(g.expiresAt).slice(0, 10))}</div></div>`;
      p.innerHTML = `<h3>Autonomous work</h3>
        <p class="small muted" style="margin:4px 0 0">Give an AI a goal; a worker does it in a separate copy of the project and Cortex checks it with your own test command (the worker's claims are not trusted). Verified work waits on its own branch for you; nothing is merged or released by itself.</p>
        <div class="au-sec"><h4>Get ready</h4>
          <div class="small muted">What a goal in the project chosen under Test profiles needs before an AI can start it, checked on this computer. Read-only: nothing is installed or changed.</div>
          <form class="au-form" id="au-rf"><label>Goal<input class="input" name="goal" value="${E(rgoal)}"></label><label>Asked by<input class="input" name="agent" value="${E(ragent)}"></label><button class="btn sm" style="align-self:end">Check again</button></form>
          ${ready ? readyBox(ready) : '<div class="small muted">Readiness check unavailable.</div>'}</div>
        ${plans.plans.length ? `<div class="au-sec"><h4>Goal plans</h4>${plans.plans.slice(0, 5).map(planRow).join('')}</div>` : ''}
        <div class="au-sec"><h4>Goal runs</h4>${goals.runs.length ? goals.runs.slice(0, 8).map(runRow).join('') : '<div class="small muted">None yet. An AI with a grant starts one with goal_start.</div>'}</div>
        <div class="au-sec"><h4>Grants: what outside AIs may start</h4>${grants.grants.filter((g) => g.status === 'active').map(grantRow).join('') || '<div class="small muted">No active grants: every job an AI asks for waits for your approval.</div>'}
          ${local ? `<label class="small" style="display:flex;gap:6px;align-items:center;margin-top:6px"><input type="checkbox" id="au-req"${grants.requireGrant ? ' checked' : ''}> Refuse AIs that have no grant</label>
          <details style="margin-top:6px"><summary class="small" style="cursor:pointer">Give an AI a grant…</summary><form class="au-form" id="au-gf">
            <label>Agent name<input class="input" name="agent" placeholder="connector app" required></label>
            <label>Project<select class="input" name="projects">${projOpts}</select></label>
            <label>At once<input class="input" name="maxConcurrent" type="number" min="1" max="10" value="1"></label>
            <label>Per day<input class="input" name="jobsPerDay" type="number" min="1" max="200" value="10"></label>
            <label>Minutes per job<input class="input" name="maxMinutesPerJob" type="number" min="1" max="600" value="30"></label>
            <label>Days valid<input class="input" name="days" type="number" min="1" max="90" value="7"></label>
            <label style="display:flex;gap:6px;align-items:center"><input type="checkbox" name="autoApprove"> Skip per-job approval inside this grant</label>
            <button class="btn sm primary">Create grant</button></form></details>` : '<div class="small muted">Grants can only be created on the computer running Cortex.</div>'}</div>
        <div class="au-sec"><h4>Test profiles <select class="input" id="au-proj" style="width:auto;margin-left:6px">${projOpts}</select></h4>
          ${profs.profiles.map((x) => `<div class="au-row small"><b>${E(x.name)}</b>: <code>${E(x.command.join(' '))}</code>${x.protect.length ? ` · protected: ${E(x.protect.join(', '))}` : ''}${x.hidden ? ` · hidden tests from ${E(x.hidden.dir)}` : ''} · ${x.timeoutSec}s</div>`).join('') || '<div class="small muted">No test profiles for this project. Goal runs need one.</div>'}
          ${local && proj ? `<details style="margin-top:6px"><summary class="small" style="cursor:pointer">Add a test profile…</summary><form class="au-form" id="au-pf">
            <label>Name<input class="input" name="name" placeholder="unit" required></label>
            <label>Command<input class="input" name="command" placeholder="npm test" required></label>
            <label>Protected paths (comma)<input class="input" name="protect" placeholder="test/"></label>
            <label>Hidden tests folder (optional)<input class="input" name="hidden" placeholder="C:\\tests\\held-out"></label>
            <label>Timeout (s)<input class="input" name="timeoutSec" type="number" min="5" max="1800" value="300"></label>
            <button class="btn sm primary">Save profile</button></form></details>` : ''}</div>`;
      p.querySelectorAll('[data-g]').forEach((b) => (b.onclick = async () => { try { if (b.dataset.g === 'cancel') { if (!confirm('Cancel this goal run and stop its agent?')) return; await api('/api/goals/cancel', { method: 'POST', body: { id: b.dataset.id } }); } else await api('/api/goals/approve', { method: 'POST', body: { id: b.dataset.id, reject: b.dataset.g === 'reject' } }); draw(); } catch (e) { fail(e); } }));
      p.querySelectorAll('[data-r]').forEach((b) => (b.onclick = async () => { if (!confirm('Revoke this grant? Running work inside it is stopped.')) return; try { await api('/api/grants/revoke', { method: 'POST', body: { id: b.dataset.r } }); toast('Grant revoked'); draw(); } catch (e) { fail(e); } }));
      p.querySelectorAll('[data-pl]').forEach((b) => (b.onclick = async () => { try { if (b.dataset.pl === 'cancel') { if (!confirm('Cancel this plan and stop its running step?')) return; await api('/api/goal-plans/cancel', { method: 'POST', body: { id: b.dataset.id } }); } else await api('/api/goal-plans/approve', { method: 'POST', body: { id: b.dataset.id, reject: b.dataset.pl === 'reject' } }); draw(); } catch (e) { fail(e); } }));
      const rf = p.querySelector('#au-rf'); if (rf) rf.onsubmit = (e) => { e.preventDefault(); const f = new FormData(rf); rgoal = String(f.get('goal') || '').trim() || rgoal; ragent = String(f.get('agent') || '').trim(); draw(); };
      const sel = p.querySelector('#au-proj'); if (sel) sel.onchange = () => { proj = sel.value; draw(); };
      const req = p.querySelector('#au-req'); if (req) req.onchange = async () => { try { await api('/api/grants/require', { method: 'POST', body: { on: req.checked } }); toast('Saved'); } catch (e) { fail(e); } };
      const gf = p.querySelector('#au-gf'); if (gf) gf.onsubmit = async (e) => { e.preventDefault(); const f = new FormData(gf); try { await api('/api/grants', { method: 'POST', body: { agent: f.get('agent'), projects: [f.get('projects')], maxConcurrent: f.get('maxConcurrent'), jobsPerDay: f.get('jobsPerDay'), maxMinutesPerJob: f.get('maxMinutesPerJob'), days: f.get('days'), autoApprove: f.get('autoApprove') === 'on' } }); toast('Grant created'); draw(); } catch (err) { fail(err); } };
      const pf = p.querySelector('#au-pf'); if (pf) pf.onsubmit = async (e) => { e.preventDefault(); const f = new FormData(pf); const hidden = String(f.get('hidden') || '').trim(); const next = [...profs.profiles.filter((x) => x.name !== f.get('name')), { name: f.get('name'), command: splitCmd(f.get('command')), protect: String(f.get('protect') || '').split(',').map((x) => x.trim()).filter(Boolean), hidden: hidden ? { dir: hidden } : undefined, timeoutSec: f.get('timeoutSec') }]; try { await api('/api/test-profiles', { method: 'POST', body: { project: proj, profiles: next } }); toast('Test profile saved'); draw(); } catch (err) { fail(err); } };
    };
    draw();
    const iv = setInterval(() => { if (!document.body.contains(p)) { clearInterval(iv); return; } if (!p.querySelector('details[open]') && !p.contains(document.activeElement)) draw(); }, 15000);
  }

  const wrap = (name, after) => {
    const orig = window[name];
    if (typeof orig !== 'function') return;
    window[name] = async function (...a) { const r = await orig.apply(this, a); try { await after(); } catch (e) { console.warn(name, e); } return r; };
  };
  wrap('renderAgents', () => { if (onControl()) return panel(); });
})();
