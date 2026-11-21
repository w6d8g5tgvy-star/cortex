#!/usr/bin/env node
'use strict';
// Free (no AI) evaluation of Cortex's per-prompt recall hook ("Related memories") on a copy of the user's vault.
// Positives: the note that answers the prompt must be among the hits. Negatives: commands/chatter, where every hit
// is noise. Prints hit rate, average hits per prompt and noise, so hook changes are judged by numbers.
//   node experiments/train-ai/recall-eval.js --vault <snapshot dir>
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');
const hooks = require(path.join(ROOT, 'src', 'claude-hooks'));
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const VAULT = arg('vault');
if (!VAULT) { console.error('--vault is required'); process.exit(2); }

const { POS } = require('./recall-eval-cases');
const NEG = [
  ['cortex', 'Check cortex messages'], ['cortex', 'update it yourself'], ['cortex', 'Do you have access to cortex'],
  ['cortex', 'yes then run the tests'], ['cortex', 'find other ways to improve cortex and save the release for one big update'],
];

// Note hits are in the "Related memories" block; technique lines in the "Vetted techniques" block.
const split = (text) => { const [mem, tech = ''] = String(text).split('[Cortex] Vetted techniques'); return { ids: [...mem.matchAll(/\((notes\/[^,)\s]+)/g)].map((m) => m[1]), techs: (tech.match(/^- /gm) || []).length }; };
let found = 0; let posHits = 0; let negHits = 0; let posTech = 0; let negTech = 0;
const rows = [];
for (const [p, q, want] of POS) {
  const { ids: got, techs } = split(hooks.recall(VAULT, p, q, {}).text);
  const ok = got.some((g) => want.includes(g));
  found += ok; posHits += got.length; posTech += techs;
  rows.push(`${ok ? 'HIT ' : 'MISS'} ${got.length}+${techs}t | ${q}`);
}
for (const [p, q] of NEG) { const { ids: got, techs } = split(hooks.recall(VAULT, p, q, {}).text); negHits += got.length; negTech += techs; rows.push(`NEG  ${got.length}+${techs}t | ${q}`); }
// Prompts where a vetted technique (from the user's Fetcher lessons) SHOULD be offered.
const TECH = [
  ['cortex', 'how can I reduce token usage in claude code'],
  ['cortex', 'my agents keep re-reading the same files over and over'],
  ['cortex', 'my CLAUDE.md is getting huge, how should I trim it'],
  ['cortex', 'how do I use subagents for noisy research work'],
];
let techFound = 0;
for (const [p, q] of TECH) { const { techs } = split(hooks.recall(VAULT, p, q, {}).text); techFound += techs > 0; rows.push(`TECH ${techs}t | ${q}`); }
if (!process.argv.includes('--quiet')) console.log(rows.join('\n'));
console.log(JSON.stringify({ found: `${found}/${POS.length}`, technique_prompts_served: `${techFound}/${TECH.length}`, avg_notes_per_question: +(posHits / POS.length).toFixed(2), techniques_on_questions: posTech, noise_notes_on_chatter: negHits, noise_techniques_on_chatter: negTech, chatter_prompts: NEG.length }));
