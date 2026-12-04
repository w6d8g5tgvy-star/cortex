# AI team efficiency benchmark: first pilot (Nov 30 – Dec 3, 2026)

These were real Claude Code runs on the user's ordinary plan. Costs are the API-price equivalent that Claude Code reports; on a subscription that is a measure of usage, not a charge. Every arm used a fresh copy of the same fixture (4 independent tasks, one file each: slugify, parseDuration, LRU cache, CSV line parser). Hidden tests graded the result; the agents never saw them. Reference solutions score 35/35 and the empty starter files 6/35. The team arms used the real, finished Cortex team scheduler, launcher, isolated git worktrees and supervisor merge, not a mock.

| Arm | Runs | Score (each run) | Wall time | Cost | Retries | Tasks merged |
|---|---|---|---|---|---|---|
| Sonnet alone | 2 | 35, 35 | 68 s, 59 s | $0.30, $0.29 | – | – |
| Opus alone | 2 | 35, 35 | 91 s, 103 s | $0.69, $0.70 | – | – |
| Opus lead + 2 Sonnet workers | 2 | 32, 32 | 498 s, 526 s | $1.55, $1.59 (lead $0.86/$0.85, workers $0.69/$0.74) | 0, 0 | 4/4, 4/4 |
| Opus lead + 4 Sonnet workers | 2 | 35, 35 | 246 s, 382 s | $1.54, $1.63 (lead $0.82/$0.89, workers $0.72/$0.73) | 0, 0 | 4/4, 4/4 |

The 5-worker arm was not run. With 4 tasks it is the same as 4 workers, because a fifth worker would have nothing to do.

## What it shows
- **On small, clearly specified tasks a team does not pay off.** Sonnet alone was the best on every measure: full marks, about 1 minute, about $0.30. Opus alone scored the same at 2.3 times the cost.
- **Team overhead was about 5 times the cost of Sonnet alone, and 4 to 9 times the time.** The overhead comes from the lead planning and reviewing (about $0.85 per run, more than Sonnet doing all the work itself), worker start-up, the brief and the supervisor loop.
- **4 workers were faster than 2** (median 314 s against 512 s) at the same cost, because the tasks ran in parallel.
- **The 2-worker team lost 3 checks in both runs**, on parseDuration edge cases. The lead's review pass did not catch them.

**Honest limits:**
- 2 runs per arm.
- One small fixture that is close to the ceiling, so quality differences can't show.
- Wall time includes the 5 s supervisor polling.

A fair test of "strong lead + cheaper workers" needs larger tasks that genuinely split. The current fixture is a first pilot, not a verdict on teams in general.

## Bugs the real runs found (all fixed before these numbers)
1. **Workers could not run shell commands** in headless acceptEdits mode. The instructions required tests and commits, so every task failed and was retried 3 times: 12 runs, $3.32, nothing merged. Fix: workers aren't failed for that; the supervisor commits and merges, and a failure caused by missing permission goes to the user at once.
2. **An AI usage limit ("You've hit your 5-hour limit") was counted as a task failure**, so all 4 tasks were blocked within a minute. Fix: the run waits 30 minutes and resumes, and no failure is counted. That result is marked INVALID in results.jsonl.
3. **The harness cut the lead's plan off at 2000 characters.** This was a benchmark bug, not a Cortex bug.

Raw data is in results.jsonl. The pre-fix and invalid runs are labelled there and excluded from the table.

## 2.6 candidate re-run (Dec 3, 2026, intel-2.6 at b2fb9bc)
This was the live end-to-end check of the integrated build: real Claude Code workers, the real team scheduler and launcher, isolated git worktrees, and the supervisor merge. The fixture and hidden tests are the same as above.

| Arm | Score | Wall time | Cost (API-price equivalent) | Retries | Merged |
|---|---|---|---|---|---|
| Sonnet alone | 35/35 | 58 s | $0.36 | – | – |
| Opus lead + `workers:'auto'` Sonnet workers (auto chose 4: "4 independent task(s) can run together") | 35/35 | 495 s | $1.54 (lead $0.78, workers $0.76) | 0 | 4/4, 0 conflicts |

- The integrated build works end to end: every task was merged on its first attempt and nothing needed the user.
- The conclusion has not changed: on 4 small, clearly specified tasks, Sonnet alone is about 4 times cheaper and 8 times faster. `workers:'auto'` sizes the team by how many tasks can run independently, not by how big they are. Adding a size or effort signal to auto-sizing is a follow-up and was not part of 2.6.
- Each arm was run once (n=1).
