# Roblox training ground: Coin Run

This is a training ground for Cortex agents. The game is not the product. Cortex agents build the same small Roblox game
again and again as one goal plan. The numbers recorded for each step show whether agents working through Cortex get
better at it from run to run.

## The game

Coin Run is a round-based game. Players run a course of checkpoints and collect coins for points. When the round timer
runs out, the best scores go on a leaderboard. It is built in five ordered steps, and each step starts from the
previous step's verified branch:

| Step | Builds |
|---|---|
| checkpoints | `src/shared/Checkpoints.luau`: progress one checkpoint at a time |
| score | `src/shared/Score.luau`: each coin counts once per player |
| round | `src/shared/Round.luau`: waiting → running → ended timer |
| leaderboard | `src/shared/Leaderboard.luau`: top n, ties by name |
| gameloop | `src/shared/GameLoop.luau` plus the server script; the place must build with Rojo |

- **Testing:** game logic is pure Luau and is tested outside Roblox Studio with Lune (`lune run run-tests <step>`).
- **Earlier steps:** each step also reruns the visible tests of every earlier step.
- **Held-out tests:** these live outside the repository and are copied in only while Cortex evaluates.
- **Playtesting:** none. Without Roblox Studio the game is logic-tested and builds, but it is **not playtested** in the real engine.

## What the training measures

One project rule is deliberately never written in any task text: **bad input makes a function return nil and change
nothing; functions never raise errors.** Only held-out tests check it.

- **How an agent learns it:** from the evaluator's feedback on an early step. Cortex records the finding and serves it to later steps and later runs.
- **Inferred rules:** once 2 or more separate findings in the project expect the same outcome for bad input (such as nil), Cortex states it once in the brief as an inferred project rule with examples (`src/conventions.js`). This is generic, with no Roblox knowledge. Each step records `conventions_served`.
- **What gets measured:**
  - **Within a run:** do later steps pass on the first try?
  - **Across runs:** with the training vault kept between runs, does step 1 pass on the first try too?
- **Controls:**
  - `--context=plain` gives workers only the goal prompt.
  - `--fresh` starts Cortex's memory from empty.

No Roblox knowledge is hardcoded in Cortex itself. All of it is in `game.js`.

## Commands

```
node experiments/roblox-training/train.js --selfcheck   # fixture check, no AI: starter fails, naive passes visible but fails held-out, reference passes
node experiments/roblox-training/train.js --fake --fresh # plumbing check with a deterministic fake worker (its numbers mean nothing)
node experiments/roblox-training/train.js --history     # one line per recorded real run
node experiments/roblox-training/train.js --model=sonnet # a real training run
```

Requirements: `lune` and `rojo` on PATH, and Git.

## Control protocol (sealed checks)

- **Sealed checks** (`sealed.js`, 29 checks) test the same unstated rule in places the feedback held-out tests do not cover.
  - **Who sees them:** they are never copied into a worker's repository, never run by Cortex's evaluator, and never printed by name.
  - **How they are scored:** `train.js` scores them itself, with its own runner, on each verified step's final code, so a pass can only come from applying the rule.
  - **Checks on the checks:** the self-check confirms the reference passes every sealed check, the naive version misses some, and no sealed name appears in anything a worker can see.
- **Leak check:** after every run, `train.js` scans the training vault for sealed check names. A hit marks the run as not comparable.
- **Fingerprints:** every result records `fixture_sha256` (game.js), `sealed_sha256` (sealed.js) and the commit.
- **The protocol** (`protocol.js`) runs three arms, interleaved, N runs each:
  - **A plain:** the goal prompt only, in a throwaway vault.
  - **B fresh:** Cortex with a throwaway empty vault.
  - **C kept:** Cortex with a copy of one frozen snapshot, so its runs never feed each other.
  - **Safeguards:**
    - With no flags, it only prints the plan and budget.
    - `--fake` executes the plumbing with no AI.
    - Real runs need `--approved`, which only the user may give, and a clean git tree.
    - It finishes by checking comparability and exporting.
- **Export** (`export.js`): `results/review/[<protocol>/]rows.csv` (one row per run and step) and `manifest.json`. The manifest has SHA-256 of every result and source, per-arm means, and excluded runs with the reason.

```
node experiments/roblox-training/train.js --save-snapshot=<dir> --snapshot-only    # freeze the training vault
node experiments/roblox-training/protocol.js --snapshot=<dir>                       # plan + budget, runs nothing
node experiments/roblox-training/protocol.js --snapshot=<dir> --fake --runs=1       # plumbing check, no AI
node experiments/roblox-training/protocol.js --snapshot=<dir> --approved            # REAL runs (user approval only)
```

## Before a real run

A real run starts Claude Code workers that use the user's existing Claude subscription. The worst case is 5 steps,
each with an attempt plus one repair. **Confirm the user's remaining quota first.**

- **Isolation:** workers get no Cortex MCP tools, and the user's own Claude Code hooks are silenced, so the user's real
  Cortex vault is never touched.
- **Training memory:** it lives in its own vault in the temp folder (`cortex-roblox-training-vault`).
- **Results:** they go to `results/real-*.json`. Rows the PC slept through are marked invalid.
