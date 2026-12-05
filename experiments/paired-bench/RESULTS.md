# Paired benchmark: plain Claude vs Cortex-assisted (first real run)

- **Date:** Dec 5, 2026, 18:34–18:52 UTC.
- **Branch:** `exec-2.8` at `66d2df9`.
- **Model:** Sonnet, for both arms.
- **Raw data:** `results/real-2026-12-05T18-34-48-726Z.json`.

## What was compared

- **Same in both arms:** the frozen task sequence, the model, the repair limit (1), the time limit, and the independent evaluator (visible plus held-out tests). Each trial of each arm started from a **brand-new vault** with no user memories and no preloaded knowledge. The arms were interleaved, three trials each.
- **The only difference:** what the worker was told.
  - **plain:** the goal prompt only.
  - **cortex:** Cortex's compiled goal brief. In a clean vault that brief can only contain what Cortex learned earlier *in the same trial*: the evaluator's finding from a failed attempt, recorded as a known pitfall.
- **Isolation:** neither arm had Cortex MCP tools, and the user's own Claude Code hooks were silenced, so nothing from the real Cortex reached the workers.

**The task family is designed on purpose; this is what the result does and doesn't mean.** Three small parsers (price, duration, percent) live in one project with a convention that the task text never states: invalid or empty input returns `null` instead of throwing. Only the held-out tests check it.

So this benchmark measures **whether Cortex carries a lesson learned from feedback on one task over to the next tasks**. It does **not** measure general coding ability. A self-check confirms that the reference solutions pass everything and that a "naive" solution passes the visible tests but fails the held-out ones.

## Result

| | plain | cortex |
|---|---|---|
| Tasks verified | 9/9 | 9/9 |
| First-try pass, task 1 (nothing to learn yet) | 0/3 | 0/3 |
| **First-try pass, tasks 2–3** | **0/6** | **6/6** |
| Attempts | 18 | 12 (−33%) |
| Cost (API-price equivalent reported by Claude Code) | $2.49 | $1.55 (−38%) |
| Worker wall time | 10.8 min | 6.9 min (−36%) |
| Brief size, tasks 2–3 | ~175 tokens | ~280 tokens |

**Per task (3 trials each):**

| Task | plain cost | cortex cost | plain time (s) | cortex time (s) |
|---|---|---|---|---|
| price (task 1, the control) | 0.39 / 0.25 / 0.29 | 0.26 / 0.28 / 0.28 | 79 / 64 / 79 | 64 / 74 / 69 |
| duration | 0.27 / 0.24 / 0.26 | 0.12 / 0.13 / 0.13 | 74 / 64 / 74 | 33 / 38 / 38 |
| percent | 0.24 / 0.27 / 0.27 | 0.12 / 0.11 / 0.12 | 64 / 74 / 74 | 33 / 33 / 33 |

- **Task 1 is the control.** With nothing to learn, both arms behaved the same: a first-try failure on the hidden convention, then a passing repair, at similar cost.
- **Tasks 2–3:** every plain run made the same mistake again and needed a repair. Every Cortex run had been warned, through the pitfall Cortex recorded from task 1, and passed on the first try, at about half the cost and time.
- The extra context cost about 100 tokens per brief.

## What this shows, and what it doesn't

- **Shown:** the 2.8 learning loop works end to end with real Claude workers, in a clean profile. The steps are:
  1. The evaluator finds a failure.
  2. Cortex records it cleanly.
  3. The next similar goal is warned.
  4. The worker generalises the warning from `parsePrice` to `parseDuration` and `parsePercent`.
- The effect was consistent in all 6 learning opportunities.
- **Not shown:**
  - General quality uplift on tasks where nothing project-specific has been learned. Task 1 shows none, as expected.
  - Retrieval on differently worded or unrelated work. All three goals share wording, so the failure database's word-overlap match found the pitfall easily.
  - Larger tasks or other models.
  - Fetcher web learning: no Fetcher lessons were involved.
  - Roblox. That still needs a Luau runtime on this PC.
- **Sample:** 3 paired trials, which the roadmap asks for as a minimum. The effect is large and consistent, but it comes from one designed task family.

## How to rerun

```
node experiments/paired-bench/run.js --selfcheck
node experiments/paired-bench/run.js --fake --trials=1
node experiments/paired-bench/run.js --trials=3 --model=sonnet
```

The `--fake` run checks only the plumbing, and its numbers mean nothing. Keep the PC awake during real runs: two earlier test runs were invalidated by sleep.
