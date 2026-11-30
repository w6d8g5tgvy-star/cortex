'use strict';
// Durable pause: every agent is told, agent messages are held, launches are refused, only the user resumes,
// and messages that waited through the pause are expired instead of restarting work.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const agents = require('../src/agents');
const pz = require('../src/pause');
const { Store } = require('../src/store');
const { createMcp } = require('../src/mcp');

let passed = 0;
const ok = (n) => { passed++; console.log('  ✓', n); };
const v = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-pause-'));
const store = new Store(v);
const mcp = createMcp(store);
const tool = (n) => mcp.tools.find((t) => t.name === n);
const ctx = { agent: 'claude-code', sessionId: 'cc-1' };

(async () => {
  // an agent relays the user's pause → durable, idempotent, keeps the first time
  const before = agents.createCommand(v, { text: 'start the big refactor', target: 'claude-code', from: 'connector app', fromSession: 'mcp-gpt' });
  const p1 = tool('pause_work').run({ reason: 'the user asked to pause' }, { agent: 'connector app', sessionId: 'mcp-gpt' });
  assert.ok(p1.paused && /PAUSED/.test(p1.instruction));
  const since = pz.get(v).since;
  pz.pause(v, { by: 'someone else' });
  assert.strictEqual(pz.get(v).since, since, 'pausing again keeps the original time');
  ok('pause_work (any agent) pauses everything, once');

  // every check-in says so; agent messages are held; the user's commands still arrive
  const userCmd = agents.createCommand(v, { text: 'what did you finish?', target: 'claude-code', from: 'you (phone)' });
  const st = tool('cortex_start').run({}, ctx); const lu = tool('live_update').run({ step: 'x' }, ctx); const mc = tool('messages_check').run({}, ctx);
  for (const r of [st, lu, mc]) assert.ok(r.work_paused && r.work_paused.paused, 'paused notice on every check-in');
  assert.ok(!(mc.messages_from_agents || []).length && !(lu.messages_from_agents || []).length, 'agent messages held while paused');
  assert.ok([...(st.commands_from_user || []), ...(lu.commands_from_user || []), ...(mc.commands_from_user || [])].some((c) => c.id === userCmd.id), "the user's own commands still arrive");
  ok('while paused: every check-in carries the pause notice, agent messages are held, user commands still arrive');

  // launches are refused while paused
  const runner = new agents.AgentRunner(store);
  assert.throws(() => runner.launch({ tool: 'claude', prompt: 'do work', cwd: v }), /paused/i);
  ok('no agent can be launched while work is paused (all launch paths go through the runner)');

  // only the user resumes; messages that waited through the pause are expired and the sender is told
  assert.ok(!mcp.tools.some((t) => /resume/.test(t.name)), 'no MCP tool can resume');
  const r = pz.resume(v, { by: 'you' });
  assert.ok(r.resumed && r.expired === 1, JSON.stringify(r));
  assert.ok(!pz.get(v));
  assert.deepStrictEqual(agents.claimInbox(v, 'claude-code', 20, 'cc-1').fromAgents, [], 'the stale message is not delivered after resume');
  const told = agents.takeReplies(v, 'connector app', 10, 'mcp-gpt');
  assert.ok(told.length === 1 && told[0].id === before.id && told[0].status === 'failed' && /paused/.test(told[0].result), JSON.stringify(told));
  ok('only the user resumes; messages that waited through the pause expire and their senders are told to re-send');

  // after resume, new messages flow again
  const fresh = agents.createCommand(v, { text: 'new work after resume', target: 'claude-code', from: 'connector app', fromSession: 'mcp-gpt' });
  assert.deepStrictEqual(agents.claimInbox(v, 'claude-code', 20, 'cc-1').fromAgents.map((c) => c.id), [fresh.id]);
  ok('after resume, new messages are delivered normally');

  fs.rmSync(v, { recursive: true, force: true });
  console.log(`All ${passed} pause checks passed.`);
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
