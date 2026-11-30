'use strict';
const U = { d: 86400, h: 3600, m: 60, s: 1 };
function parseDuration(str) {
  const t = String(str ?? '').trim().toLowerCase(); if (!t) throw new Error('empty');
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t);
  const re = /(\d+(?:\.\d+)?)\s*([a-z]+)\s*/gy; let total = 0; const seen = new Set(); let m; let pos = 0;
  while ((m = re.exec(t))) { if (!U[m[2]] || seen.has(m[2])) throw new Error('bad unit ' + m[2]); seen.add(m[2]); total += Number(m[1]) * U[m[2]]; pos = re.lastIndex; }
  if (pos !== t.length || !seen.size) throw new Error('bad duration');
  return total;
}
module.exports = parseDuration; module.exports.parseDuration = parseDuration;
