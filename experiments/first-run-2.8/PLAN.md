# Cortex 2.8: first-run autonomous delivery: gap map, acceptance tests, ownership

- **Branch:** `exec-2.8` (worktree `wt/exec-2.8`), started from 2.7.1 (`282d923`).
- **Lead:** claude-opus-5-5, with no extra workers yet. Workers get added only for independent pieces.
- **Started:** Dec 5, 2026, after the user said "go".
- **Source roadmap:** pinned note "Cortex 2.8 — first-run autonomous Roblox game acceptance roadmap".

## Gap map (audited against the 2.7.1 code)

| # | Roadmap item | What exists | Gap |
|---|---|---|---|
| 1 | First-run onboarding, prerequisites | `appsetup.js` connects AI apps, phone and updates in one step. `doctor.js` health checks. | No per-goal **readiness check**: nothing tells a new user what a goal needs (e.g. Roblox Studio, Rojo, a Luau runtime) and what is missing. **This PC has none of the Roblox tools.** |
| 2 | Durable goal with assumptions, scope, criteria, graph, budget | Goal runs (2.7) store goal, acceptance and test profile. `planner.js` builds task graphs for team runs. | Goal runs have no **assumptions**, no **cost budget** (only time), and no link from one goal to a multi-step plan. |
| 3 | Fetcher: trusted sources, provenance, quarantine, measured usefulness | `fetcher.js` with sources, `lesson-guard.js` (quarantine, provenance), `lesson_feedback` (self-reported). | Usefulness is **self-reported**. Cortex has no record of which lessons a worker was given, so lesson → verified-outcome cannot be measured. |
| 4 | Context compiler, adaptive model/team selection, no duplicate sessions | `brief.js` + `context.js` (budget, dedupe, injection hiding). `lesson-select.js`, `intel` failures, `route_task`. | Goal workers get the **general** brief, not one built for the goal. **Pitfalls are missing** (the brief adds them only for tasks). **The brief is sent twice** (stdin + SessionStart hook). Model choice for goal runs ignores `route_task`. |
| 5 | Isolated implementation, independent evaluator, bounded repair, recovery | Done in 2.7 and proven by e2e 20/20. | None for the core loop. |
| 6 | Roblox deliverable (source, gameplay, server-authoritative scoring, multiplayer checks) | Nothing Roblox-specific (correct: no hardcoded demo). | Needs a **test profile that can run Luau** (e.g. Lune or run-in-roblox) and Rojo for an importable project. Neither is installed. Real playtests need Roblox Studio, also not installed. **Blocked on user setup.** |
| 7 | Paired benchmark: plain Claude vs Cortex-assisted | `experiments/autonomy-e2e`, `team-bench`, `intel/experiments.js`. | There is **no "plain" mode**: every goal worker gets Cortex context, so there is no clean baseline. No paired harness exists. |

## Build order (connector-independent first)

1. **Goal context compiler** (`src/goalcontext.js`). A goal-focused, token-budgeted brief: project instructions, assumptions, the lessons that fit, known pitfalls and the top relevant memories. Every attempt records exactly which lessons, pitfalls and notes it was given. There is a `plain` mode for baselines.
2. **Goal fields.** Add `assumptions` and `budget_usd` (a hard stop before a repair would exceed the budget) to goal runs, and pass them through `goal_start`.
3. **Remove the duplicate brief.** Agents launched by Cortex already received their brief on stdin, so the SessionStart hook sends a one-line note instead.
4. **Measured lesson usefulness.** Per lesson: attempts served, how many were verified, the pass rate, and the pass rate of attempts without it. Exposed to the user and to ChatGPT.
5. **Readiness check.** `goal_readiness` reports what a goal domain needs and what is present or missing, with exact setup steps. It never installs anything and never touches accounts.
6. **Paired benchmark harness.** Identical frozen tasks with `context: plain` vs `cortex`, the same model and budget, the independent evaluator, and raw results. It runs first on a domain this PC can test now (JS), then on Roblox/Luau once the tooling exists.

## Acceptance tests

- `test/goalcontext.js`:
  - The compiled brief contains the fitting lesson and pitfall and leaves out unrelated ones.
  - It stays within the token budget.
  - Quarantined lessons are never served.
  - Instruction-like memory text is hidden.
  - `plain` mode contains no Cortex memory.
  - Each attempt records what it was served.
- `test/goalrun.js` additions:
  - Assumptions appear in the worker prompt.
  - A budget overrun escalates instead of repairing.
  - Lesson stats count served and verified attempts correctly.
- Hook test: a launched run (`CORTEX_RUN_ID`) gets no second full brief; an interactive session still gets it.
- Readiness: reports missing tools as missing (verified on this PC, which has none) and never runs an installer.
- Full strict suite and Linux CI.
- **Real runs** (they need the user, and are reported separately and never simulated):
  - a ChatGPT connector run (needs a grant and a test profile);
  - a Roblox runtime run (needs Lune or Rojo, and Studio for a playtest).

## Ownership

| Item | Owner |
|---|---|
| Items 1–6 | Lead (this session), sequentially. They touch shared files (`goalrun.js`, `mcp.js`). |
| Real ChatGPT run | User (grant + Refresh) → ChatGPT. |
| Installing Roblox tools | User decision (downloads need their OK). |
| Existing tasks | Reconciled, not duplicated: "Prove trustworthy autonomous AI execution", "Intelligence update: Fetcher and measurable agent learning" and "Expand ChatGPT connector" overlap with items 3–4 and 7. This work continues them on the 2.8 branch. |
