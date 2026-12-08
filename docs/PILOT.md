# Pilot log (plan Task 8)

Pilot project: `~/session-agent-pilot` (from `template/`, git + swamp repo). Model: `claude-haiku-5-5`. Claude Code 2.1.316.

| Step | Status | Result |
|---|---|---|
| 1. Install | done | session-agent loaded from the build worktree; behavior `recorder`; `record` runs cleanly in the real swamp runtime |
| 1b. API key vault | done | `local_encryption` vault `pilot-vault`; the key was entered by the user. `vaults/` holds config only; secrets and key live in `.swamp/` (git-ignored) |
| Real-format check (no API) | done, corrected | A first run on a copy of a real session missed 5 interrupted turns (found by the final review). After the fix, a read-only re-check on 5 real transcripts records every finished turn, with interrupted ones marked `status: "interrupted"` |
| 2a. Clean profile via `HOME` (original design) | **failed** | swamp refused: "requires a swamp-club.com account" (its login lives under the real HOME). No agent ran, nothing spent |
| 2b. Mode A, direct Claude Code CLI | **done** | `CLAUDE_CONFIG_DIR=.agent-home/.claude`, real HOME, key from the vault into the claude process only. Turn "ready", **$0.0028**, step recorded with `run.costUsd`. Found and fixed: duplicate handle when attaching cost |
| 2c. Leak check | **found a leak, fixed** | Claude Code loads `.claude/CLAUDE.md` from folders *above* the project, so `~/.claude/CLAUDE.md` (personal notes) entered the first transcript as "Project" memory. Fix: `claudeMdExcludes: ["**/.claude/CLAUDE.md"]` in the profile. Fresh session: only the project's own `CLAUDE.md` loaded, 0 personal-content hits (the remaining "MEMORY.md" mentions are Claude Code's generic memory instructions) |
| 3. Pilot turn: 2 subagents, R + Python | **done** | One step (`step-0002`): both scripts committed (`de56ac2`), `data/toy.csv` hashed but not committed, environment R 4.4.0 + Python 3.15.2 with package-list hashes, two subagent records linked to the step, each with its commands and printed results (mean 27.27577, slope 2.518178 / 2.5181783458646616). **$0.0071** |
| 4. Rerun | **done (local clean copy)** | Clean copy of the recorded files: SHA-256 hashes identical to the record; rerun gives identical printed results in R and Python. A second-machine rerun is out of scope |
| 5. Mode B, patched agent-runner | **done** | Local copy of `@swamp/agent-runner` with `CLAUDE_CONFIG_DIR` added to its forwarded variables (agent-runner suite 201/201). Turn through the `start` workflow with real HOME: "ready", step recorded, transcript in the clean profile, 0 leak hits. Upstream patch + issue draft: `docs/upstream/` |

**Total pilot API spend: about $0.02.**

**For publication**: records are now anonymised by default and `exportTranscripts` writes anonymised transcript copies (see the hardening pilot below).

## Hardening pilot (6 December 2026, evening)

Same pilot project. The extension was loaded from the build worktree, and the pilot's `ask`, `agent-claude` and `.gitignore` were refreshed from `template/`. Those three edits were deliberately left uncommitted, as "user changes".

| Check | Status | Result |
|---|---|---|
| Interactive path, start | **found a gap, fixed** | `agent-claude` gave the clean profile no API key, so Claude would stop at its login screen. It now reads the key from the vault into the Claude process only. On first start Claude shows the theme picker, "use this API key?" (answered Yes; the screen shows only a masked suffix), security notes, and the folder trust check |
| Interactive turn recorded at the idle point | **done** | One turn on Haiku (`Rscript -e 'cat(mean(c(2,4,9)))'`, write the number to a file). The Stop hook recorded `step-0004`: input, output "5", the command and its result, R 4.4.0 environment. Tokens: 6 in, 211 out, 48k cache read, 24k cache write. Interactive turns carry no USD cost (no `runMeta`) |
| Commit only what the step touched | **done** | Commit `d400ae0` holds only `interactive-result.txt`. `changedOutsideStep` lists the four user changes: `.gitignore`, `ask`, `agent-claude`, and `.agent-home/.claude/settings.json`. The last one exists because Claude's onboarding wrote `"theme": "dark"` into the tracked profile settings |
| Anonymised step record | **done** | 0 occurrences of the username or home path in `step-0004` |
| Failures land in `.agent-home/record.log` | **done** | The profile's Stop-hook command, run with a recorder name that does not exist: "Behavior not found: no-such-recorder" appended to the log, hook exit 0 (Claude is not blocked) |
| Leak check (interactive) | **done** | The transcript loaded only `<project>/CLAUDE.md`; no `~/.claude/CLAUDE.md`, 0 hits for personal markers. The three `MEMORY.md` mentions are Claude Code's generic memory instructions; the profile's memory folder is empty. Note: `swamp repo init` puts 61 pre-approved swamp tool permissions in the project's `.claude/settings.local.json`; Claude's trust prompt lists them. That is project configuration, not personal |
| `exportTranscripts` on real transcripts | **found a gap, fixed** | 9 files exported, 250 lines all valid JSONL. The originals have 166 username hits, the copies 0. The first run still had 24 hits of the git user name ("Git user: …" in Claude Code's git-status context); the git `user.name`/`user.email` are now masked as well, re-run 0 |

Pilot spend for this check: one Haiku turn (a few cents at most).

## Long-session checks (6 December 2026, late)

Real-data checks for the long-session features. Read-only scans of 24 real transcripts (204 MB, counts only), and two Haiku turns in the pilot.

| Check | Result |
|---|---|
| Background-task follow-ups | On the two largest real transcripts, 35 turns woken by a finished background task (109 commands) are now steps (`trigger: notification`). Before, incremental recording dropped them |
| Huge outputs | Real tool results reach 0.7 MB. Now capped inline at 64,000 characters, with the full text once in an `output` record |
| `--fork-session` (real turn, $0.0074) | The new transcript copies the parent's 22 entries with their **uuids**, under the **new** sessionId and with no fork marker. Before the fix the copied step would have been recorded again. After: `record` wrote only `step-0005` ("Reply with the word forked.") and skipped 1 copied step, through the one-time rebuild for older records |
| `/compact` (real turn, $0.0084) | Claude Code writes the summary (`isCompactSummary`), a `<command-name>/compact` entry and `<local-command-stdout>` as user entries; each would have become an empty "interrupted" step. After the fix, no steps. On the real transcripts the interrupted count drops 7→3 and 6→3 (unanswered local slash commands); the command totals are unchanged (537, 395) |
| `report` | Pilot: 6 steps in 6 sessions rendered. It also shows that the pre-hardening steps committed whole-project changes (old `git add -A`) |
| Teammate agents | 11 of 41 real subagent meta files are *teammates* (`teamName`, no `toolUseId`). They were never recorded. The `Agent` call that starts one has a `name` equal to the meta's `name`, so they are now linked by name. On the largest real session all 26 launches link (before: 15) |
| Subagent handback (found while checking) | 30 of 41 real subagent transcripts end with a `SubagentHandback{message}` tool call, not `end_turn`. They were all recorded as `incomplete`, without output or commands. Now the handback ends the turn and its message is the reply. On the largest session, recorded subagent turns go from 25 to 40 and none is left empty |
| Subagent continuations | Teammates are messaged again (`<teammate-message …>` user entries); up to 5 turns each in real data, 9 subagents with more than one turn on the largest session. Each later turn is now recorded through a per-subagent cursor |

Spend for these checks: about $0.016.

## Schema check (7 December 2026)

The record schemas changed from empty placeholders to full zod schemas (version 2026.12.06.4).

| Check | Result |
|---|---|
| swamp loads the type | `swamp model type describe` shows version 2026.12.06.4 with all five resources |
| Existing records against the new schemas | All 19 pilot records validate (8 cursor, 7 step, 2 subagent, 2 environment), including those written by older versions |
| A live write through swamp | One `./ask` turn ($0.0028) wrote `step-0006` (trigger `prompt`) and `_global` in the current shape, with `askSessionId` set |
| Note | The oldest cursor records still hold absolute transcript paths; they predate anonymisation. New records are anonymised |

## agent-runner as the single headless launcher (7 December 2026)

Same pilot, with the extension from the build worktree and a locally patched agent-runner (which forwards `CLAUDE_CONFIG_DIR`). The `agent` behavior pins Claude Code 2.1.316 and reads the key from `pilot-vault`. Both workflows pass `swamp workflow validate` (13/13 checks each).

| Check | Result |
|---|---|
| Turn 1 (`start`, `SA_NEW_SESSION=1`) | `step-0009`. Inside the agent, `CLAUDE_CONFIG_DIR` = the project's `.agent-home/.claude`, `Rscript` /usr/local/bin (R 4.4.0), `python3` /opt/homebrew/bin (3.15.2): the agent-runner environment policy keeps R/Python on PATH. **$0.0016** |
| Turn 2 (`ask`, resumed) | `step-0010`, same session `673fbf0c…`, answered from the previous turn. **$0.0018** |
| Run link | Each step's `run` = `{source: agent-runner, sessionId, exitCode 0, costUsd, usage}`; the step's `workflowRunId` finds the full `runResult` (`jobName == "agent" && stepName == "run"`), same session id. |
| Failure path (`SA_RUNNER=no-such-runner`) | The agent step fails; the record step still runs ("the run wrote no result"); the workflow reports failure; `./ask` exits 1. $0 |

Caveat: agent-runner's own `runResult.output` is the raw reply, not anonymised (it held the absolute project path). The step records are anonymised; publish step records or `exportTranscripts`, not the raw `runResult` data.

### Codex failure-path review fixes (7 December 2026)

| Fix | Pilot check |
|---|---|
| A run result without a session id attaches nowhere; `askSessionId` unchanged | After a failed resume (unknown session id, claude exit 1), `askSessionId` stayed `673fbf0c…` |
| The workflows fail when the agent failed (assert `agent-succeeded` after `record`) | Same run: agent exit 1, recorded, assert failed, workflow exit 1. No API call |
| `./ask` prints only this call's reply (`--tag turn=<uuid>`, reply from the tagged `runResult`) | A real turn printed `PINEAPPLE`; a failed call (unknown runner) printed nothing and exited 1. The step (`step-0011`), `_global` and the `runResult` all carry the same `tags.turn`. About $0.002 |

## Web capture (8 December 2026, branch feat/web-capture)

Pilot `~/session-agent-pilot5`, extension loaded from the branch (local source), Claude Code 2.1.337, Haiku 5.5. WebSearch and WebFetch on the allow-list.

| Check | Result |
|---|---|
| Real transcripts, read-only | 3,118 WebSearch/WebFetch calls in local transcripts: every call with a structured `toolUseResult` is captured and validates (2,690; 8,320 links). The rest: errors, `api-request-blob` copies, subagent transcripts without `toolUseResult` |
| `./ask` with the registry agent-runner (2026.11.11.1) | **not recorded**: agent-runner does not forward `CLAUDE_CONFIG_DIR`, so the turn ran in the personal profile and its transcript went to `~/.claude/projects`. Known (Lab #5458). The turn's web-fetch subagent stored no `toolUseResult` |
| `./ask` with the documented local patch | step recorded in the clean profile; WebSearch `web` (10 links), WebFetch `web` (HTTP 200, 6,910 B). $0.015 |
| Interactive `./agent-claude`, 2 turns + 2 parallel subagents + `/exit` | 4 steps (0001 prompt, 0002 hand-back message, 0003 notification, 0004 prompt), 2 subagent records linked to step-0001, no duplicates after SessionEnd. All 17 web calls captured, **including those inside the subagents**: HTTP 200/302/303/403/404 with sizes and times |
| HTTP errors | A 404 and 403s come back with `isError: false`; only `web.httpStatus` shows the failure |
| Redirects | doi.org answered 302 (Claude Code does not follow a cross-host redirect); the agent fetched the target itself |
| Saved source | `curl` into `sources/…json`: committed with step-0001, record sha256 = the agent's `shasum` (4e23e4dc…) |
| Schemas | All 7 pilot records validate against the branch schemas |
| Leak check | 0 hits for personal markers (global CLAUDE.md, memory, email) in the session and subagent transcripts |
| Report | Web calls table (15 calls in the interactive session) and 48 returned links; header `Web: 4 searches, 13 fetches` |
| Cosmetic | A pasted prompt is recorded with its `<pasted_content …>` wrapper (typed prompts are clean) |
