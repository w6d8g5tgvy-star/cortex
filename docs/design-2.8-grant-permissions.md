# 2.8 design: jobs inside a grant run without stalling, and never beyond it

Status: **built on local exec-2.8 with the user's recommended choices (Dec 20): look + test by default, refuse at once,
other MCP servers kept, job-only Cortex server instead of the quick allow-rule fix.** Not released. Tests: test/job-permissions.js.

## 1. What happens today (evidence)

ChatGPT launched 7 real jobs through the connector on Dec 17–18 (2.7.1, live vault, read-only check). None finished
the asked work without the user. The 5 that ran each hit the same wall, over and over:

| Job | Asked to (stalled on) | Each stall |
|---|---|---|
| run-4deae7d5ff | Cortex `task_update`, `live_update`, PowerShell, a GPU query | 2 min wait, then denied |
| run-b238762242 | Cortex `task_update`, `live_update`, PowerShell, `which ollama` | same |
| run-6ec302a43b | Cortex `live_update`, `agent_list`, PowerShell, `git status` | same |
| run-324900881e | PowerShell ×3, `ollama list` | same |
| run-513d5a376c | PowerShell ×2, `nvidia-smi` | hit its 5-min limit |

Three separate causes:

1. **Bug: Cortex's own tools are not allowed.** `agents.js` launches Claude with
   `--allowedTools mcp__cortex__* mcp__claude_ai_cortex`. The user's connector is named `claude_ai_cortex_real`, so its
   tools match neither rule, and every Cortex call (live_update, task_update) needs approval. This is a plain bug and
   needs no security decision.
2. **No shell at all.** AI-started jobs run in `acceptEdits`. File edits in the folder are allowed, but every command
   (Bash or PowerShell, even `git status`) asks.
3. **Asking stalls the job.** With phone approvals on, each ask waits `approvalWaitSeconds` (120 s), then falls back
   to "asking on the computer". A `-p` run has no dialog, so the ask is denied. On top of that, the session stays
   "needs-you", which 2.7.1 reported as done with an empty result (2.8 already fixes the status, not the stall).

Not a cause: the grant itself. None of these 7 jobs used a grant; the user approved each one by hand.

## 2. Goal and limits

A job started inside a user-made grant (or approved by the user) can do everything the grant names without a prompt.
Anything else is **refused at once with a reason the job reports back**, never left waiting and never silently allowed.
The current limits do not change:

- Only the user creates or widens grants. No MCP tool approves, creates or widens anything.
- AI-started work is never `bypassPermissions`. The computer's own bypass setting still applies only to the user's
  dashboard launches.
- No installs, no credentials, no network changes, no pushes or publishing from a job unless a later, separate user
  decision adds them.

## 3. Design

### 3.1 A job-only Cortex connection (fixes cause 1, and closes a hole)

Today a job's agent uses whatever Cortex connectors the user's Claude Code has. That gives it the user's full Cortex
identity, so it could call `agent_launch`, `memory_delete` and the rest.

Instead, each job's agent gets its own Cortex server through `--mcp-config`, named `cortex`, running
`cortex mcp --job <id>` against the same vault:

- Its identity is the job (`job:<id>`, shown as "Claude job for ChatGPT" in the activity log), not the user.
- **Tool list:**
  - **Kept:** reading and recording tools (project_brief, memory_search/get/write/update, task_get/update/create
    within the job's project, live_update, activity_log, messages_check, command_complete, skill_list/get,
    failure_report, failures_lookup).
  - **Removed:** agent_launch, agent_job_*, goal_*, team_create/stop, memory_delete, project_create/update,
    pause_work, phone_link, fetcher_request and mind_*. A job cannot start more jobs or reach other projects.
- **Project scope:** writes outside the job's project are refused by the server.
- **Allow rule:** `--allowedTools mcp__cortex__*`, so this server's tools never ask.
- **The user's own connectors stay off:**
  - The flag is `--disallowedTools mcp__claude_ai_cortex*`, plus the names of the user's other Cortex servers, which
    Cortex reads from `~/.claude.json` and the claude.ai connector list.
  - These use the user's full identity and stay unavailable to the job.
  - `--strict-mcp-config` is not used, so other MCP servers the user set up keep working. Section 6, question 3,
    covers this.

### 3.2 Commands: named in the grant, matched by Claude Code (fixes cause 2)

A grant (and a test profile) gets a `commands` field: a list of command presets, each expanding to Claude Code
permission rules, passed with `--allowedTools`:

| Preset | Rules (Bash and PowerShell forms) |
|---|---|
| `look` (read-only) | `git status`, `git diff`, `git log`, `git show`, `ls`, `dir`, `cat`, `type`, `Get-ChildItem`, `Get-Content`, `node --version`, `npm ls` |
| `test` | the project's own test command(s), taken from its `package.json` scripts or set by the user in the grant, e.g. `npm test`, `node test/x.js` |
| `build` | the project's build script, e.g. `npm run build` |
| `git-local` | `git add`, `git commit`, `git checkout -b`, `git stash` (no push, no remote, no config) |
| `inspect` | read-only system queries the user lists, e.g. `nvidia-smi`, `ollama list` |

- There is no preset for arbitrary commands, installs (`npm install`, `winget`, `pip install`), network (`curl`,
  `Invoke-WebRequest`), `git push` or deleting outside the folder.
- **Default for a new grant:** `look` + `test`.
- **Splitting chained commands:** Claude Code splits `a && b` and checks each part, so an allowed prefix cannot carry
  another command. This needs a test on the installed version (2.1.328) before it is relied on; see section 5.
- **Hard refusals:** a fixed deny list (`--disallowedTools`) always applies to AI-started work, even if a grant lists
  something matching it. It covers `git push`, `git config`, `npm publish`, installers, `rm -rf` / `Remove-Item
  -Recurse` outside the folder, and reading `.env` or `~/.claude*` files.

### 3.3 Refuse at once, say why (fixes cause 3)

- **How it is launched:** grant jobs and approved AI jobs start with `--permission-prompts none`. Anything that would
  have asked is denied at once, and the agent sees the refusal and carries on or reports it.
- **Hooks:** the phone-approval hook skips these runs. They would only wait 2 minutes and be denied anyway.
- **What the user sees:** Cortex collects every refusal from the run's `permission_denials` and puts it on the job as
  `blocked_on`, e.g. "needed: `ollama list` (not in this grant)", shown in agent_jobs and on the dashboard.
- **What ChatGPT can do:** read the reason and ask the user to widen the grant or add a preset. The user decides; the
  job never waits on a phone prompt.
- **Optional, per grant:** `askMe: true` keeps phone approvals for that grant's jobs, with today's behaviour (waits
  up to `approvalWaitSeconds`).

### 3.4 Results always reach the caller

When a run ends, the job stores its final summary (the result text) and the refusals list. A run that ended with
refusals and no result is reported as `needs_input`, not `done`. agent_jobs returns `result`, `blocked_on` and
`changed_files`.

### 3.5 What does not change

- Approval rules: grant `autoApprove` or a user click.
- Pause, stop, quotas, the time limits, the allowed folders, and the acceptEdits cap.
- Codex jobs: `--full-auto` already allows commands in its sandbox. Codex is not installed here, so it is out of
  scope until it is. A missing tool is caught by the readiness check before approval (gap 5).

## 4. Threats and how each is handled

| Threat | Handling |
|---|---|
| Prompt injection in a file or web page makes the job run a harmful command | Only listed command prefixes run; the fixed deny list wins; no network or install presets; no shell otherwise |
| Job widens its own grant or starts more jobs | The job's Cortex server has no such tools; the user's full-identity connector is disallowed |
| Job writes to other projects' records | The job server refuses writes outside the job's project |
| Chained or quoted commands slip past a prefix | Claude Code splits compound commands; verified by test before release (section 5); deny list as second layer |
| Secrets leak into Cortex or logs | No change: redaction stays, `.env` and `~/.claude*` reads denied, refusals are recorded as a command prefix only (no arguments past 80 chars, no paths outside the folder) |
| User's own runs lose power | None: this applies only to AI-started work; dashboard launches keep the computer's setting |

## 5. How it will be proven (before any release)

All tests run on isolated temp vaults with a fake agent, plus one check with the real installed Claude CLI that uses
no paid model run, using `--permission-mode` and `--allowedTools` parsing only where possible:

1. Argument building: each grant and preset maps to the exact flags, and the deny list is always present.
2. The job server lists exactly the allowed tools, and refuses other projects and the removed tools.
3. Refusals turn into `blocked_on` immediately, with no 120 s wait (timed).
4. Results and `needs_input` are reported correctly to agent_jobs and over MCP.
5. Prefix safety (`git status && curl x`, `git status; rm`, PowerShell `;`, backticks, `$(…)`) against the installed
   Claude Code. If a real model run is needed for this, it is a paid or allowance run and is asked for first.
6. Old grants with no `commands` field behave as today plus the Cortex-tools fix: there is no surprise widening.
7. Deliberate breaks (drop the deny list, allow the removed tools, keep waiting on prompts) must each fail a test.

The real proof is still one ChatGPT end-to-end run on a disposable project after release approval.

## 6. Decisions for the user

1. **Commands a new grant allows by default:** `look` + `test` (recommended), only `look`, or none until added.
2. **When a job needs something outside its grant:** refuse at once and report it (recommended), or ask on the phone
   and wait up to 2 minutes as today.
3. **Other MCP servers you set up in Claude Code** (not Cortex): keep them available to jobs (today's behaviour), or
   give jobs only the job-only Cortex server (`--strict-mcp-config`, tighter).
4. **The Cortex-tools bug (cause 1):** the quick fix (allow `mcp__claude_ai_cortex*`) matches what the code already
   intends for a server named `cortex`. It would let job agents use your full Cortex identity without asking, including
   `agent_launch`, until 3.1 replaces it. Options:
   - build 3.1 first (recommended);
   - apply the quick fix now.
