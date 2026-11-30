'use strict';
// Preloaded (NODE_OPTIONS=--require) into Node programs run in a Cortex sandbox without network permission.
// Node's http/https ignore HTTP(S)_PROXY on older versions, so the dead-proxy trick alone let `http.get` reach the
// internet on a real PC. This refuses every outbound TCP connection except to this computer (loopback), so local
// dev servers still work. Best effort by design: it covers Node programs, not other runtimes or raw sockets in
// native addons; true OS-level blocking needs admin rights.
const net = require('net');
const LOCAL = /^(127\.\d+\.\d+\.\d+|::1|localhost|0\.0\.0\.0|::ffff:127\.\d+\.\d+\.\d+)$/i;
const orig = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connect(...args) {
  let opts = args[0];
  if (Array.isArray(opts)) opts = opts[0]; // internal normalized form
  const host = opts && typeof opts === 'object' ? (opts.host || (opts.path ? 'localhost' : 'localhost')) : (typeof args[1] === 'string' ? args[1] : 'localhost');
  if (opts && typeof opts === 'object' && opts.path) return orig.apply(this, args); // local pipes / unix sockets
  if (!LOCAL.test(String(host))) {
    const err = Object.assign(new Error(`Network blocked by the Cortex sandbox (tried ${host}). Ask the user to allow network for this sandbox if it is really needed.`), { code: 'ECONNREFUSED' });
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return orig.apply(this, args);
};
