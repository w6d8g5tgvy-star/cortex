# Cortex 2.8: release notes and go/no-go

Status on Dec 24, 2026: finished on the `exec-2.8` branch and tested on one Windows PC. The Linux tests have not passed yet.
Not released.

## What is new since 2.7.1

- **Agents page:** opens with your tasks. Choose one to chat with the agent it is assigned to, on the computer or the
  phone. Each message shows whether it is queued, picked up, answered or failed. Messages go only to the agent shown.
- **Goals:** goal plans with ordered steps, a readiness list before a goal starts, and lessons from failed checks that
  are given to the next attempt.
- **Agents you allowed (grants):** a job runs the commands its grant names without asking, and refuses everything else
  at once instead of waiting. The `test` commands run your project's own scripts, so this is not a sandbox.
- **Restarts:** a crash, restart or lost reply no longer starts the same agent twice.
- **Saving:** a cut-off write is never reported as saved, a full disk cleans up after itself, and a damaged piece of a
  shared file is written again.
- **Shared files:** big files sync in parts, one file cannot hold up the others, and restoring an old version cannot
  replace a change you have not seen.
- **Easier to read and tap:** stronger text colours in the light and dark theme, and a phone menu (More) that lists every
  section.
- **No more blank pages on a slow computer:** Agents, Chat, Workflows, Morning and Team could stay empty after opening or
  reloading when their data arrived before the page's own script.
- **Side menu:** scrolls up and down, so every section can be reached in a short window. 2.7.1 as released cannot do this.
- **Small fixes:** Agents and Chat link to each other, the title in the top bar is no longer cut off, and the connector says clearly that it has no sign-in page.

## What was checked

| Check | Result |
| --- | --- |
| Full strict suite, Windows | 81 of 81 test files |
| Update 2.7.1 to 2.8 on a copy of the real app and data | passed |
| 2.8 that does not start goes back to 2.7.1 by itself | passed |
| Going back to 2.7.1 by hand after using 2.8, then updating again | passed; nothing lost |
| Agents page in a real browser at desktop, phone and tablet size | passed |
| Text contrast on every page (first screen, empty test data), light and dark | at least 4.5:1 |

## Not checked

| Open item | Why | Risk if released without it |
| --- | --- | --- |
| Linux | GitHub runs these tests on the pushed branch (Node 18 and 22); no result yet | Linux users could hit a bug first |
| Two physical computers | only one is available here | sync was tested between two copies on one PC only |
| Restore from a backup kept off this PC | needs a second place chosen by the user | a lost PC is not proven recoverable |
| A real agent working under the new grant rules | the Claude command on this PC is signed out, and it uses allowance | a real job could still stop on something untested |
| ChatGPT running a goal from start to end | needs the item above | full automation by ChatGPT is not proven, and must not be claimed |
| A physical phone with its keyboard open | only phone sizes in a desktop browser were tested | the text box could be partly covered |
| A really full disk, a power cut | failures were simulated | low |

## Releasing

`scripts/release.sh 2.8.0 "notes"` sets the version, runs the tests and pushes to `main`. Every Cortex with automatic
updates on, including the one on this PC, then installs it by itself within about 6 hours.

## Going back to 2.7.1

If 2.8 does not start, Cortex goes back by itself. To go back later:

1. Turn off automatic updates in Settings, or 2.8 will be installed again.
2. Stop Cortex.
3. In the app folder, open `.update/backups/2.7.1-<date>`. Copy everything in it except `KEPT-BY-CORTEX.txt` over the
   app folder, replacing `bin`, `src` and `public` completely.
4. Start Cortex. Notes, tasks and files stay. Conversations per task are not shown in 2.7.1, but they are kept.
