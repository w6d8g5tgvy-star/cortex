'use strict';
// The MCP tool docs are generated from src/mcp.js and must be current (run `node scripts/gen-docs.js` after changing tools).
const assert = require('assert'); const fs = require('fs'); const path = require('path');
const { build } = require('../scripts/gen-docs');
const text = build();
const names = [...text.matchAll(/^## (\w+)$/gm)].map((m) => m[1]);
assert.ok(names.length >= 40, 'lists every tool: ' + names.length);
assert.ok(names.includes('cortex_start') && names.includes('memory_write') && names.includes('task_update'));
const cur = fs.readFileSync(path.join(__dirname, '..', 'docs', 'mcp-tools.md'), 'utf8').replace(/\r\n/g, '\n');
assert.strictEqual(cur, text, 'docs/mcp-tools.md is out of date: run node scripts/gen-docs.js');
console.log(`  ✓ docs/mcp-tools.md matches the ${names.length} tools defined in src/mcp.js\n\n1 docs check passed`);
