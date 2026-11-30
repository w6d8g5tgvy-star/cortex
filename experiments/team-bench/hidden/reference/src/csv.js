'use strict';
function parseCsvLine(line, { delimiter = ',' } = {}) {
  const out = []; let cur = ''; let q = false; let i = 0; const s = String(line);
  for (; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === delimiter) { out.push(cur); cur = ''; } else cur += c;
  }
  if (q) throw new Error('unterminated quote');
  out.push(cur); return out;
}
module.exports = parseCsvLine; module.exports.parseCsvLine = parseCsvLine;
