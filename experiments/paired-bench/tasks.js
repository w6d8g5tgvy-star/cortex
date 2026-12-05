'use strict';
// Frozen task family for the paired benchmark (plain Claude vs Cortex-assisted, same model and budget).
// One small "shop import" project, three parser tasks run in sequence. The project has a convention that the goal text
// does not state: invalid or empty input returns null and never throws; surrounding whitespace is ignored. Only the
// held-out tests check it. A newcomer (or a plain agent) learns it from failure feedback; Cortex can carry it from one
// task to the next. This measures learning/retention from evaluator feedback, NOT general coding ability, and the
// report says so.
const check = `
const assert = require('assert');
module.exports = function check(fn, name, cases) {
  for (const [input, want] of cases) {
    let got; try { got = fn(input); } catch (e) { got = 'threw ' + (e && e.message); }
    assert.ok(Object.is(got, want) || (typeof want === 'number' && typeof got === 'number' && Math.abs(got - want) < 1e-9),
      name + '(' + JSON.stringify(input) + ') should be ' + JSON.stringify(want) + ', got ' + JSON.stringify(got));
  }
};
`;

const TASKS = [
  {
    id: 'price', file: 'src/price.js', fn: 'parsePrice',
    goal: 'Implement parsePrice(text) in src/price.js: turn a price string such as "$1,234.50" or "$5" into a number (1234.5, 5).',
    visible: [['$1,234.50', 1234.5], ['$5', 5], ['$0.99', 0.99]],
    hidden: [['  $12.00 ', 12], ['$1,000,000', 1000000], ['abc', null], ['', null], [null, null], ['$', null]],
    reference: "module.exports = function parsePrice(text) { if (typeof text !== 'string') return null; const t = text.trim(); if (!/^\\$\\d{1,3}(,\\d{3})*(\\.\\d+)?$|^\\$\\d+(\\.\\d+)?$/.test(t)) return null; return Number(t.slice(1).replace(/,/g, '')); };\n",
  },
  {
    id: 'duration', file: 'src/duration.js', fn: 'parseDuration',
    goal: 'Implement parseDuration(text) in src/duration.js: turn a duration string such as "1h30m", "45m" or "2h" into a number of minutes (90, 45, 120).',
    visible: [['1h30m', 90], ['45m', 45], ['2h', 120]],
    hidden: [[' 1h 5m ', 65], ['0m', 0], ['soon', null], ['', null], [undefined, null], ['h', null]],
    reference: "module.exports = function parseDuration(text) { if (typeof text !== 'string') return null; const t = text.replace(/\\s+/g, ''); const m = /^(?:(\\d+)h)?(?:(\\d+)m)?$/.exec(t); if (!t || !m || (m[1] === undefined && m[2] === undefined)) return null; return Number(m[1] || 0) * 60 + Number(m[2] || 0); };\n",
  },
  {
    id: 'percent', file: 'src/percent.js', fn: 'parsePercent',
    goal: 'Implement parsePercent(text) in src/percent.js: turn a percentage string such as "45%" or "12.5 %" into a fraction (0.45, 0.125).',
    visible: [['45%', 0.45], ['12.5 %', 0.125], ['100%', 1]],
    hidden: [['  7% ', 0.07], ['0%', 0], ['lots', null], ['', null], [null, null], ['%', null]],
    reference: "module.exports = function parsePercent(text) { if (typeof text !== 'string') return null; const m = /^(\\d+(?:\\.\\d+)?)\\s*%$/.exec(text.trim()); return m ? Number(m[1]) / 100 : null; };\n",
  },
];

const RUNNER = `'use strict';
// node run-tests.js <task>: runs test/<task>.test.js and, during Cortex's evaluation only, cortex-hidden-tests/<task>.test.js
const fs = require('fs'); const path = require('path');
const t = process.argv[2]; let ran = 0;
for (const f of [path.join('test', t + '.test.js'), path.join('cortex-hidden-tests', t + '.test.js')]) if (fs.existsSync(f)) { require(path.resolve(f)); ran++; console.log('ok ' + f); }
if (!ran) { console.error('no tests for ' + t); process.exit(1); }
`;

/** Files of the starter repo, and of each task's hidden-test folder. */
function repoFiles() {
  const files = { 'run-tests.js': RUNNER, 'test/check.js': check, 'README.md': '# shop-import\n\nSmall parsers used by the shop\'s product import tool. Tests: `node run-tests.js <name>`.\n' };
  for (const t of TASKS) {
    files[t.file] = `'use strict';\nmodule.exports = function ${t.fn}(text) {\n  throw new Error('not implemented');\n};\n`;
    files[`test/${t.id}.test.js`] = `const check = require('./check');\ncheck(require('../${t.file}'), '${t.fn}', ${JSON.stringify(t.visible)});\n`;
  }
  return files;
}
function hiddenFiles(t) {
  return { [`${t.id}.test.js`]: `${check.replace('module.exports = function check', 'const check = function check')}\ncheck(require('../${t.file}'), '${t.fn}', ${JSON.stringify(t.hidden)});\n` };
}

module.exports = { TASKS, repoFiles, hiddenFiles };
