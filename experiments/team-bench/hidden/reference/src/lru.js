'use strict';
class LRU {
  constructor(capacity) { if (!Number.isInteger(capacity) || capacity < 1) throw new Error('capacity'); this.cap = capacity; this.m = new Map(); }
  get(k) { if (!this.m.has(k)) return undefined; const v = this.m.get(k); this.m.delete(k); this.m.set(k, v); return v; }
  set(k, v) { this.m.delete(k); this.m.set(k, v); if (this.m.size > this.cap) this.m.delete(this.m.keys().next().value); return this; }
  has(k) { return this.m.has(k); } delete(k) { return this.m.delete(k); } get size() { return this.m.size; } keys() { return this.m.keys(); }
}
module.exports = LRU; module.exports.LRU = LRU;
