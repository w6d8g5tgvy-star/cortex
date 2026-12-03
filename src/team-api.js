'use strict';
// HTTP routes for team runs. Approval and stop are USER actions: they are refused unless the caller is the
// local/owner dashboard (`local`), since an AI agent over MCP must never be able to approve its own launch.
const tl = require('./teamlaunch');
const team = require('./team');

/** Returns true if the route was handled. `body` is the server's async JSON reader; `local`/`agent` as in handleApi. */
async function handle(req, res, { p, m, store, runner, send, body, local = true, agent = 'you', url }) {
  if (!p.startsWith('/api/team/')) return false;
  const fail = (code, e) => send(res, code, { error: e.message || String(e) });
  if (p === '/api/team/runs' && m === 'GET') return send(res, 200, { runs: tl.runs(store) }), true;
  if (p === '/api/team/run' && m === 'GET') {
    const id = (url || new URL(req.url, 'http://x')).searchParams.get('id');
    try { return send(res, 200, { ...team.status(store, id), approved: tl.isApproved(team.get(store, id)), launcher: team.get(store, id).launcher || null }), true; } catch (e) { return fail(404, e), true; }
  }
  if ((p === '/api/team/approve' || p === '/api/team/stop') && m === 'POST') {
    if (!local) return send(res, 403, { error: 'Only the computer running Cortex can approve or stop team runs.' }), true;
    let b; try { b = await body(); } catch { return fail(400, new Error('Invalid JSON')), true; }
    try {
      if (p === '/api/team/stop') { const r = team.stopRun(store, b.id); store.log({ agent, action: 'team.stop', summary: `Stopped team run ${b.id}` }); return send(res, 200, r), true; }
      const r = tl.approve(store, b.id, { by: agent, tool: b.tool, model: b.model, permission: b.permission, maxMinutes: b.maxMinutes, roleModels: b.roleModels });
      store.log({ agent, action: 'team.approve', summary: `Approved team run ${b.id} for launching (${r.tool}${r.model ? ' ' + r.model : ''}, ${r.permission})` });
      return send(res, 200, r), true;
    } catch (e) { return fail(400, e), true; }
  }
  return false;
}

module.exports = { handle };
