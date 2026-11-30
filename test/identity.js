'use strict';
// Agent identity and message routing: exact addresses, exact names, families, no self-delivery, replies to the
// sending session only, and each command delivered once. (Stabilization: identity and messaging.)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const agents = require('../src/agents');
const { Store } = require('../src/store');
const { createMcp } = require('../src/mcp');

let passed = 0;
const ok = (n) => { passed++; console.log('  ✓', n); };
const v = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-identity-'));
const send = (o) => agents.createCommand(v, o);
const claim = (agent, session) => agents.claimInbox(v, agent, 20, session).fromAgents.map((c) => c.id);

// two sessions share the name "claude-code" (desktop + cloud); claude.ai is "AnthropicClaudeAI"
const DESK = ['claude-code', 'cc-desk']; const CLOUD = ['claude-code', 'cc-cloud']; const CHAT = ['AnthropicClaudeAI', 'mcp-chat'];

// 1. an exact address reaches only that session
const m1 = send({ text: 'for the cloud session', target: 'claude-code@cc-cloud', from: 'AnthropicClaudeAI', fromSession: 'mcp-chat' });
assert.deepStrictEqual(claim(...DESK), []);
assert.deepStrictEqual(claim(...CHAT), []);
assert.deepStrictEqual(claim(...CLOUD), [m1.id]);
ok('a message to name@session reaches only that session');

// 2. an exact name no longer family-matches other Claude apps
const m2 = send({ text: 'for any claude-code', target: 'claude-code', from: 'codex-mcp-client', fromSession: 'mcp-codex' });
assert.deepStrictEqual(claim(...CHAT), [], 'claude.ai must not receive a message addressed to "claude-code"');
assert.deepStrictEqual(claim(...DESK), [m2.id]);
assert.deepStrictEqual(claim(...CLOUD), [], 'delivered once');
ok('an exact name reaches only agents with that name (claude.ai no longer gets "claude-code" mail), once');

// 3. family words still work
const m3 = send({ text: 'any claude', target: 'claude', from: 'connector app', fromSession: 'mcp-gpt' });
assert.deepStrictEqual(claim(...CHAT), [m3.id]);
ok('"claude" / "openai" still reach any app of that family');

// 4. never deliver a session its own message — even when the target matches it
const m4 = send({ text: 'from desk to claude-code', target: 'claude-code', from: 'claude-code', fromSession: 'cc-desk' });
assert.deepStrictEqual(claim(...DESK), [], 'not to itself');
assert.deepStrictEqual(claim(...CLOUD), [m4.id], 'to the other session with the same name');
ok('a session never receives its own message; the other session with the same name does');

// 5. the reply goes back to the exact sending session, not to others with the same name
agents.completeCommand(v, m1.id, { result: 'done by cloud' }, 'claude-code');
assert.deepStrictEqual(agents.takeReplies(v, 'AnthropicClaudeAI', 10, 'mcp-other'), [], 'another AnthropicClaudeAI session gets nothing');
const r = agents.takeReplies(v, 'AnthropicClaudeAI', 10, 'mcp-chat');
assert.ok(r.length === 1 && r[0].result === 'done by cloud' && r[0].answered_by_address === 'claude-code@cc-cloud', JSON.stringify(r));
assert.deepStrictEqual(agents.takeReplies(v, 'AnthropicClaudeAI', 10, 'mcp-chat'), [], 'a reply is delivered once');
ok('replies go back only to the sending session, once, and say which exact session answered');

// 6. MCP: agent_send records the sender session; cortex_start and agent_list show your exact address
const store = new Store(v);
const mcp = createMcp(store);
const tool = (n) => mcp.tools.find((t) => t.name === n);
const sent = tool('agent_send').run({ to: 'claude-code@cc-cloud', message: 'hello' }, { agent: 'AnthropicClaudeAI', sessionId: 'mcp-chat' });
const raw = JSON.parse(fs.readFileSync(path.join(v, '.cortex', 'commands', sent.id + '.json'), 'utf8'));
assert.strictEqual(raw.fromSession, 'mcp-chat');
const start = tool('cortex_start').run({}, { agent: 'AnthropicClaudeAI', sessionId: 'mcp-chat' });
assert.strictEqual(start.your_address, 'AnthropicClaudeAI@mcp-chat');
assert.strictEqual(tool('agent_list').run({}, { agent: 'AnthropicClaudeAI', sessionId: 'mcp-chat' }).your_address, 'AnthropicClaudeAI@mcp-chat');
ok('agent_send records the sender session; cortex_start and agent_list give each session its exact address');

// 6b. commands from the USER keep family matching (dashboard target "AnthropicClaudeAI" = a Claude)
const u = send({ text: 'user command', target: 'AnthropicClaudeAI', from: 'you (phone)' });
assert.deepStrictEqual(agents.claimInbox(v, 'claude-code', 20, 'cc-desk').fromUser.map((c) => c.id), [u.id]);
ok("the user's own commands still reach any app of the chosen family");

// 8. idempotent sends: the same message sent 3 times in a row is one message
const d1 = send({ text: 'PAUSE now', target: 'claude', from: 'connector app', fromSession: 'mcp-gpt' });
const d2 = send({ text: 'PAUSE now', target: 'claude', from: 'connector app', fromSession: 'mcp-gpt2' });
const d3 = send({ text: 'PAUSE now', target: 'claude', from: 'connector app' });
assert.ok(d2.duplicate && d3.duplicate && d2.id === d1.id && d3.id === d1.id);
assert.deepStrictEqual(claim('claude-code', 'cc-x'), [d1.id], 'delivered once');
const d4 = send({ text: 'PAUSE now', target: 'openai', from: 'connector app' });
assert.ok(!d4.duplicate && d4.id !== d1.id, 'a different target is a different message');
ok('the same message sent several times within 10 minutes is stored and delivered once');

// 9. lease: a message taken by a session that never answered is delivered again (to another session), at most 3 times
const lost = send({ text: 'do the thing', target: 'claude-code', from: 'codex-mcp-client', fromSession: 'mcp-codex' });
assert.deepStrictEqual(claim('claude-code', 'cc-crashed'), [lost.id]);
assert.deepStrictEqual(claim('claude-code', 'cc-other'), [], 'not while the lease is fresh');
const f = path.join(v, '.cortex', 'commands', lost.id + '.json');
const age = (h) => { const c = JSON.parse(fs.readFileSync(f, 'utf8')); c.takenAt = new Date(Date.now() - h * 3600e3).toISOString(); fs.writeFileSync(f, JSON.stringify(c)); };
age(3);
assert.deepStrictEqual(claim('claude-code', 'cc-crashed'), [], 'not back to the session that dropped it');
const again = agents.claimInbox(v, 'claude-code', 20, 'cc-other').fromAgents;
assert.ok(again.length === 1 && again[0].id === lost.id && /Delivered again: claude-code@cc-crashed/.test(again[0].note), JSON.stringify(again));
age(3); assert.strictEqual(claim('claude-code', 'cc-third').length, 1);
age(3); assert.deepStrictEqual(claim('claude-code', 'cc-fourth'), [], 'at most 3 deliveries');
agents.completeCommand(v, lost.id, { result: 'finally done' }, 'claude-code');
age(3); assert.deepStrictEqual(claim('claude-code', 'cc-fifth'), [], 'a completed message is never redelivered');
ok('a message taken but never answered is delivered again after 2 hours to another session (at most 3 times), with a note');

// 7. older messages (no fromSession) keep working by name
const old = send({ text: 'old style', target: 'codex', from: 'claude-code' });
assert.ok(claim('codex-mcp-client', 'mcp-codex').includes(old.id));
ok('messages from before sessions were recorded still route by name');

fs.rmSync(v, { recursive: true, force: true });
console.log(`All ${passed} identity checks passed.`);
process.exit(0);
