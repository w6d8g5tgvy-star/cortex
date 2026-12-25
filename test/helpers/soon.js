'use strict';
// For browser tests: read a value again until it is good, for at most `ms`, and give back the last one read. The caller
// still checks it, so something that stays wrong fails with what was really there. A slow computer only needs more tries.
async function soon(read, good, ms = 10000) {
  for (const end = Date.now() + ms; ;) {
    let v; let err = null; try { v = await read(); if (good(v)) return v; } catch (e) { err = e; }
    if (Date.now() > end) { if (err) throw err; return v; }
    await new Promise((r) => setTimeout(r, 60));
  }
}
module.exports = { soon };
