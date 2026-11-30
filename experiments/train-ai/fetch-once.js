#!/usr/bin/env node
'use strict';
// Run one real Fetcher research job with THIS checkout's code on a throwaway copy of a vault snapshot, and print
// what it reviewed, what it cost and the lesson it saved. Used to test Fetcher changes end to end.
//   node experiments/train-ai/fetch-once.js --snapshot <dir> --project skyblock-macros --topic "..." [--usage low]
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.resolve(__dirname, '..', '..');
const { Store } = require(path.join(ROOT, 'src', 'store'));
const { Fetcher } = require(path.join(ROOT, 'src', 'fetcher'));
const { AgentRunner } = require(path.join(ROOT, 'src', 'agents'));
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };

(async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-once-'));
  if (arg('snapshot')) fs.cpSync(arg('snapshot'), vault, { recursive: true });
  const store = new Store(vault);
  const fx = new Fetcher({ store, runner: new AgentRunner(store), broadcast: () => {} });
  const job = fx.create({ topic: arg('topic'), why: arg('why', ''), project: arg('project'), usage: arg('usage', 'low') });
  const t0 = Date.now();
  let j;
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    j = fx.get(job.id);
    if (['done', 'error', 'rejected', 'stopped'].includes(j.status)) break;
    if (Date.now() - t0 > 20 * 60e3) { console.log('timed out'); break; }
  }
  const out = {
    status: j.status, step: j.step, seconds: Math.round((Date.now() - t0) / 1000), cost: j.usage && j.usage.cost,
    videos: (j.videos || []).map((v) => ({ title: v.title, rank: v.rank, kind: v.kind, score: v.score, verdict: v.verdict, second_look: v.second_look, skim: v.skim, transcript_chars: v.pre && v.pre.chars, pre: v.pre && { transcript: !!v.pre.transcript, words: v.pre.words }, error: v.error, notes: v.notes })),
    level_note: 'Low skips the skim; second look skims only "maybe" videos with long transcripts',
    lesson: j.lesson ? store.get(j.lesson.id) && store.get(j.lesson.id).body.slice(0, 2500) : null,
  };
  console.log(JSON.stringify(out, null, 2));
  fs.rmSync(vault, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
