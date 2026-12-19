'use strict';
// Requests from a paired computer to the main Cortex, over connections this file looks after itself.
// The main closes a connection that was idle for about 5 seconds. A request sent on a closed one fails, and for a save
// nobody can tell whether it arrived. fetch() keeps several connections and does not say which one it uses, so it cannot
// be made safe from outside. Here a connection idle longer than IDLE_MS is never used again: a new one is opened.
// Nothing is ever sent twice; after a real failure the next sync compares both sides and continues.
const http = require('http'); const https = require('https');
const LIMITS = { idleMs: 2000, timeoutMs: 5 * 60 * 1000 };
const tracked = (Base) => class extends Base {
  keepSocketAlive(socket) { socket.idleSince = Date.now(); return super.keepSocketAlive(socket); }
  dropIdle() { for (const list of Object.values(this.freeSockets)) for (const s of [...(list || [])]) if (Date.now() - s.idleSince > LIMITS.idleMs) s.destroy(); }
  addRequest(req, ...a) { // a connection being dropped must not be picked in the same moment
    for (const k of Object.keys(this.freeSockets)) { const live = this.freeSockets[k].filter((s) => !s.destroyed && Date.now() - s.idleSince <= LIMITS.idleMs); if (live.length) this.freeSockets[k] = live; else delete this.freeSockets[k]; }
    return super.addRequest(req, ...a);
  }
};
const agents = { 'http:': new (tracked(http.Agent))({ keepAlive: true }), 'https:': new (tracked(https.Agent))({ keepAlive: true }) };

/** One request. Resolves to { ok, status, json() } for any answer; rejects (no .status) when there was none. */
function request(address, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(address); const agent = agents[u.protocol]; if (!agent) return reject(new Error('Unsupported address: ' + u.protocol));
    agent.dropIdle();
    const data = body == null ? null : Buffer.from(body);
    const req = (u.protocol === 'https:' ? https : http).request(u, { method, agent, headers: { ...headers, ...(data ? { 'Content-Length': data.length } : {}) } }, (res) => {
      const parts = []; res.on('data', (c) => parts.push(c)); res.on('error', reject);
      res.on('end', () => { const text = Buffer.concat(parts).toString('utf8'); resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, text: async () => text, json: async () => JSON.parse(text) }); });
    });
    req.setTimeout(LIMITS.timeoutMs, () => req.destroy(new Error('The main Cortex did not answer in time')));
    req.on('error', reject); req.end(data || undefined);
  });
}
module.exports = { request, LIMITS, agents };
