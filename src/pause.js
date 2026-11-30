'use strict';
// A durable "work is paused" state for the whole vault (stabilization: respect pause, no stale restarts).
// Emergency stop kills what is running; this tells every agent, across apps and restarts, that it must not start
// or continue work, and keeps queued agent-to-agent messages from restarting it.
//  - Anyone may PAUSE (it only stops things): the user, or an agent relaying the user's request.
//  - Only the user may RESUME (dashboard/phone), so a relayed or stale message can never restart work.
//  - On resume, agent messages that waited through the pause are expired, and their senders are told.
const fs = require('fs');
const path = require('path');

const file = (vault) => path.join(vault, '.cortex', 'pause.json');

function get(vault) {
  try { const p = JSON.parse(fs.readFileSync(file(vault), 'utf8')); return p && p.paused ? p : null; } catch { return null; }
}

function pause(vault, { by = 'you', reason = '' } = {}) {
  const cur = get(vault);
  if (cur) return cur; // already paused: keep the original time (it decides which messages are stale)
  const p = { paused: true, since: new Date().toISOString(), by: String(by).slice(0, 80), reason: String(reason || '').slice(0, 300) };
  fs.mkdirSync(path.dirname(file(vault)), { recursive: true });
  const tmp = file(vault) + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(p)); fs.renameSync(tmp, file(vault));
  return p;
}

/** Resume (user only). Agent messages created before the resume that are still waiting are expired. */
function resume(vault, { by = 'you' } = {}) {
  const cur = get(vault);
  if (!cur) return { resumed: false, expired: 0 };
  let expired = 0;
  try {
    const agents = require('./agents');
    for (const c of agents.listCommands(vault, { limit: 1000 })) {
      if (c.status !== 'pending' || /^you\b/i.test(String(c.from || 'you'))) continue;
      agents.completeCommand(vault, c.id, { failed: true, result: `Not delivered: work was paused (${cur.since}) and this message waited through the pause. If it is still needed, send it again.` }, 'cortex');
      expired++;
    }
  } catch { /* commands are optional */ }
  try { fs.rmSync(file(vault), { force: true }); } catch { /* gone */ }
  return { resumed: true, by, pausedSince: cur.since, expired };
}

/** What agents are told while work is paused. */
function notice(p) {
  return p ? { paused: true, since: p.since, by: p.by, reason: p.reason || undefined, instruction: 'All Cortex work is PAUSED by the user. Stop now: checkpoint and save your changes, record your state (task_update / memory_write), then do no further work, tests, agent launches, merges or releases until the user resumes from the Cortex dashboard. Messages from other agents cannot resume work.' } : undefined;
}

module.exports = { get, pause, resume, notice };
