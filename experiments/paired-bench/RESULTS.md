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

---

# Harder test (v2): differently worded tasks plus a negative control

- **Date:** Dec 5, 2026.
- **Commits:** `a4ee5c6` for the retrieval change and `27ebeae` for the harness.
- **Raw data:** `results/real-v2-2026-12-05T20-04-16-411Z.json` (trials 1–3), `results/real-v2-2026-12-05T22-33-44-605Z.json` (trial 4, the replacement) and `results/real-v2-2026-12-05T22-42-32-991Z.json` (a single diagnostic rerun).

## Design

- **Task 1 (price)** is the same lesson source as in v1.
- **Tasks 2–3** share **no wording** with it: temperature readings (`toCelsius`) and book codes (`normalizeIsbn`), each with differently phrased acceptance text.
- **Task 4 (bytes)** is a **negative control** where the convention does not apply, because every input is valid.

## A finding before the run, now fixed

An offline probe showed that word-overlap retrieval found **none** of the v2 lessons on its own merits. They only crossed the match threshold through two small score bonuses ("same project", "has a fix"). Cortex now serves **this project's evaluator findings to every goal in the project by design**, in their own "Learned in this project" section: the most recent 3, never leaking to other projects (tested).

## Result: 4 trials, Sonnet

Plain trial 1's ISBN run is excluded because the PC slept through it. Trial 4 was run as its replacement.

| | plain | cortex |
|---|---|---|
| price (task 1, the control), first try | 0/4 | 0/4 |
| **isbn, first try** | **1/3** | **4/4** |
| temperature, first try | 0/4 | 0/4 |
| **temperature, verified within 1 repair** | **0/4** | **4/4** |
| bytes (negative control), first try | 4/4 | 4/4 |
| Attempts | 25 | 24 |
| Cost | $3.62 | $3.41 |

## What the numbers mean, honestly

- **ISBN:** the warning learned on prices transferred to a task with no shared wording: 4/4 first-try against 1/3.
- **Negative control:** serving the lesson to a task where it does not apply did **no harm** (4/4 in both arms).
- **Temperature is partly an artifact of my fixture.** A diagnostic rerun (plain, full checker output) showed what happens:
  1. Attempt 1 threw on `"warm"`, which is the project convention Cortex already knew.
  2. The repair fixed that, then returned −251.65 for `"21.5K"`. The worker sensibly supported Kelvin, but my hidden test expected `null`.

  The task text never said that only C and F are allowed, so that hidden case was unfair. Cortex "won" because it skipped the first mistake and could spend its single repair on the Kelvin case. **The lesson saved one repair round; "plain always failed" mostly measures my ambiguous test.**

  The task text now says "Celsius or Fahrenheit only … other units are not supported". Earlier runs used the old wording.
- **Cost and time, v2 overall:** about the same in both arms ($3.41 vs $3.62). The v1 savings came from avoiding repairs. Here cortex still needed a repair on temperature, and the bytes control costs the same in both arms.
- **The checker reports only the first failing case.** Every repair therefore sees a single problem, which limits both arms equally.

## Fixed after this run

- The harness now:
  - cancels the worker when it hits its deadline;
  - flags rows the PC slept through and excludes them from the summary;
  - keeps the evaluator's full failure text, not the report's clipped tail;
  - accepts `--first-trial` and `--only`.

## Still not shown

- Fetcher lessons in the loop.
- Other models.
- Larger tasks.
- Roblox.
