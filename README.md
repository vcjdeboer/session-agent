# @vcjdeboer/session-agent

Record what an AI coding agent did, step by step, as swamp data.

Agents are not reproducible, so they are **recorded**. The code they ran can be **rerun** from the record (best effort).

After every agent step (when the agent is idle), `record` reads the Claude Code session transcript and writes one **step record**. Recording never calls a model, so it costs nothing.

Part of the session-* provenance suite: `session-agent` (converse) → `session-execute` (perform) → `session-record` (record) → `session-witness` (seal).

## What a step record holds

| Field | Content |
|---|---|
| `input` | your prompt (harness notices removed) |
| `trigger` | `prompt` (you asked), `notification` (a background task finished and woke the idle agent), `command` (a slash command the agent answered, such as a skill), `message` (another agent reported to it) or `continuation` (it worked on without a new prompt, e.g. after Stop hook feedback) |
| `output` | the agent's final reply |
| `commands` | every shell command the agent ran, with its printed result, error flag and times. A result longer than `maxInlineChars` (default 64,000) keeps its head and tail here; the full text is in the `toolOutput` record named in `commands[].toolOutputRecord`, with its SHA-256 (records written before 2026.12.07 used `output` for both) |
| `toolCalls` | every tool call (read, write, edit, search, subagent…) with full input and result (long results capped the same way). A shell (Bash) call's result is not repeated here: it is in `commands`, under the same `toolUseId`. A `WebSearch` or `WebFetch` call also has `web`: the structured outcome Claude Code stored beside the result (see [Web searches and fetches](#web-searches-and-fetches)) |
| `files` | every file the step created, changed or deleted: path, SHA-256, size, and whether it was committed. Not committed, but hashed: files over 10 MB, under `data/` (git-ignored in the template), or holding a key or token (`reason: secret`). In a catch-up (one record covering several steps), a file changed again after the step ended, or one a later step of the same catch-up touched or could have written while its command ran, has `reason: changed-later` and no hash: its content at that step is unavailable, and the later step pins it |
| `inputs` | project files the step only read (with the Read tool, or named as a command argument such as `Rscript fit.R data/input.csv`), with their SHA-256 |
| `commit` | the git commit made at the end of the step (scripts are pinned here); it holds only the step's own changes. `commitError` explains a commit that failed; recording goes on |
| `changedOutsideStep` | other changes in the project at that moment (your own edits), reported but not committed |
| `environment` | for each R / Python interpreter the step used: version and the hash of its package list, and in `record` the `environment` record with the full list. An environment's identity is its language, version, interpreter path and packages |
| `subagents` | names of the linked `subagent` records (same fields, plus `parentStep`) |
| `tokens`, `model`, `claudeCodeVersion`, `sessionId`, times | metadata |

Run data for `./ask` turns: the step's `run` holds the essentials of agent-runner's run result (session, exit code, capacity stop, usage, `costUsd`). The full `runResult` is written by the same workflow run, so it shares the step's `workflowRunId`; `./ask` also tags everything the run writes with `turn=<uuid>` (`tags.turn`). A run result without a session id is not attached to any step. Interactive (`./agent-claude`) steps have token counts but no run data.

```bash
swamp data query 'specName == "step"' --select 'content.run.costUsd' --json
# the full run result of the workflow run that recorded a step:
swamp data query 'workflowRunId == "<the step record's workflowRunId>" && jobName == "agent" && stepName == "run" && version >= 0' --select content
```

## Start a project

Prerequisites: `git`, `python3`, [swamp](https://github.com/swamp-club/swamp), and Claude Code (`claude --version` shows yours). Use an Anthropic API key: the project's clean profile has no Claude login.

```bash
cd ~/my-project                                      # an existing or new project folder
git init -b main                                     # if it is not a git repository yet
swamp repo init
swamp extension pull @vcjdeboer/session-agent        # also installs its dependency @swamp/agent-runner
swamp behavior create @vcjdeboer/session-agent recorder --global-arg projectDir="$PWD"
claude --version                                     # e.g. "2.1.337 (Claude Code)": use that number below
swamp behavior run recorder setup --input claudeVersion=2.1.337 --input model=claude-sonnet-5-5

# the API key, once, into an encrypted swamp vault (the secret lives in .swamp/, which git ignores)
swamp vault create local_encryption project-vault
swamp vault put project-vault anthropic-api-key      # prompts for the key (hidden input); nothing lands in shell history or git

git add -A && git commit -m "Set up session-agent"   # so recorded steps start from a clean tree

./agent-claude                                       # a recorded interactive conversation
```

- **Version.** `claudeVersion` must be exactly the version your `claude --version` prints (`2.1.337` above is only an example). The launcher refuses any other version (see below). `model` is any model id Claude Code accepts.
- **Commit order.** `swamp vault create` writes the vault's configuration to `vaults/` (its name and type, no secret). Commit it with the setup, as above; otherwise it shows up as an outside change in every step. The key itself is stored under `.swamp/` and is never committed.

`setup` is a method of the recorder, so the extension must be pulled and the recorder created first. Its inputs:

- `claudeVersion` (required): the exact Claude Code version the launchers use.
- `model` (required): the model they select.
- `vault`: default `project-vault`.
- `runner`: the agent-runner behavior for `./ask`, default `agent`.

The recorder name is the behavior's name. `setup` writes, from the files shipped with the extension (`template/`):

| File | What |
|---|---|
| `agent-claude`, `ask` | the launchers |
| `.agent-home/.claude/settings.json` | the clean Claude profile: the allow-list (shell, file read/write/edit, search, subagents, web search and fetch), the recording hooks (Stop and SessionEnd), and `claudeMdExcludes` |
| `CLAUDE.md` | the project instructions, as a marked `session-agent` block |
| `.gitignore` | ignore rules (transcripts, `data/`, `export/`), as a marked block |
| `.agent-home/session-agent.conf` | recorder, vault, runner, Claude version, model; tracked by git |
| `data/` | the folder for input data |

Rerunning `setup` is safe:

- it changes nothing that is already right, and adds no hook or block twice;
- it keeps the rest of `CLAUDE.md`, `.gitignore` and any other settings, such as your theme;
- it replaces an older version of its own hook.
- A launcher you changed, or a settings file that is not valid JSON, is reported and left as it is; the command then fails after setting up everything else.
- To change the configuration, rerun `setup` with other inputs.
- `setup` never reads or writes secrets: it only writes the vault's name.

The launchers use the configured Claude Code version or stop:

- **`agent-claude`** starts `claude` (or the executable in `SA_CLAUDE_BIN`) only when its `--version` is exactly `claudeVersion`. It passes `--model <model>`, and turns off Claude's auto-update for the session. A different version is refused with the fixes: `claude install <version>`, `SA_CLAUDE_BIN`, or rerunning `setup` with your version.
- **`./ask`** runs through `@swamp/agent-runner`, which downloads and runs the version its behavior pins. `./ask` checks that this is `claudeVersion`. If the behavior is missing or pins another version, it prints the `swamp behavior create @swamp/agent-runner …` command to run.
- agent-runner offers no supported way to use its downloaded CLI interactively. So `agent-claude` uses your installed Claude Code and checks its version, rather than downloading one.

For the optional headless `./ask`, create the agent behavior once. `setup` prints this command with your values:

```bash
swamp behavior create @swamp/agent-runner agent --global-arg provider=claude --global-arg version=2.1.337 \
  --global-arg 'apiKey=${{ vault.get("project-vault", "anthropic-api-key") }}'
```

Reading a conversation back:

```bash
swamp behavior run recorder report                   # export/report.md: one table per session
swamp data query 'behavior("recorder") && specName == "step"' --sort createdAt \
  --select '{"step": name, "session": content.sessionId, "prompt": content.input, "reply": content.output}' --json
swamp data query 'behavior("recorder") && name == "step-0003"' --select content   # one step in full
```

Then:

- `./ask "your question"` runs one recorded headless turn through the bundled workflows: `@swamp/agent-runner` runs the pinned Claude Code CLI and stores its run result; then `record` runs, also when the turn failed. The first call starts a session (`start`), later calls continue it (`ask`). `SA_NEW_SESSION=1` starts a new one. `./ask` prints the reply of this call only (the run result tagged with its turn) and exits nonzero when the agent failed: no result, a nonzero exit code or a capacity stop. A failed turn is still recorded.
  - Settings: from `.agent-home/session-agent.conf` (set by `setup`); `SA_EFFORT` (default `medium`).
  - agent-runner must forward `CLAUDE_CONFIG_DIR` to Claude, so the agent uses the project's clean profile. Until a release does (Lab feature request #5458), use a local copy of agent-runner with `CLAUDE_CONFIG_DIR` added to `FORWARDED_ENV_VARS` in its `_lib/runner.ts` (see `docs/upstream/agent-runner-issue.md`).
  - agent-runner starts Claude with a cleared environment: it passes `PATH`, `HOME`, `LANG`, `LC_ALL`, `TMPDIR`, `USER` and a few others, but not variables such as `R_LIBS_USER`, `VIRTUAL_ENV`, `CONDA_PREFIX` or `PYTHONPATH`. R and Python on your `PATH` work; call a project environment by its path (`.venv/bin/python`) or through the project's own setup (`renv` via `.Rprofile`). The recorded environment is captured in the recorder's environment, so keep project environments path-based for both to agree.
- `./agent-claude` runs interactive Claude Code in the same profile. A Stop hook records every idle point, and a SessionEnd hook records once more when the session closes. A project set up with an earlier version gets the SessionEnd hook by rerunning `setup`.
- `swamp behavior run recorder record` records manually; it is safe to repeat. Only one record runs at a time: it holds an OS file lock on `.agent-home/record.lock`, which the system releases when the run ends, also after a crash. An overlapping record skips and the next catches up; a record for an `ask` turn waits up to 30 s instead.
- `swamp behavior run recorder report` writes a readable Markdown summary per session to `export/report.md` (`--input outFile=…` for another place). A session with web calls gets a **Web calls** section: every search and fetch of its steps and subagent turns (query or URL, outcome: links found, or HTTP status, size and time; a call for which Claude Code stored no structured result shows `no links recorded` or `no HTTP details recorded`; web-authored titles are escaped), followed by the links each search returned.

Long sessions:

- **Background tasks.** When a background task finishes and the idle agent acts on it, that turn is its own step (`trigger: notification`).
- **Subagents still running** when their step is recorded are marked `incomplete` and recorded, with their own commit, once they finish (`recordedLate: true`).
- **Subagents continued later.** Every subagent transcript is followed from its own cursor. A subagent that gets more work (`SendMessage`, teammate messages) has each new turn recorded as `<name>-1`, `-2`, … with `continuation: true`.
- **Teammates** (agents started with a `name`, whose metadata has no tool-use id) are linked to the `Agent` call with that name.
- A subagent that ends by handing its report back (`SubagentHandback`) is finished, and that report is its `output`.
- **Forked sessions** (`--fork-session`) start with a copy of the parent's history. Those copied steps are not recorded again.
- **Compaction** (`/compact` or automatic) adds no steps of its own.
- **Interrupting (Ctrl+C / Esc).** An interrupted turn does not reach an idle point, so the Stop hook does not run then. The turn is recorded at the next record: after your next prompt, or when the session closes (SessionEnd), as its own step with `status: interrupted`. Files its interrupted command wrote up to the interruption belong to that step.
- **Resuming** (`--continue`, `--resume`): the placeholder turn Claude Code writes on resume ("No response requested.", model `<synthetic>`) is not a step.
- **`/btw` side questions** are not written to the session transcript, so they are not recorded.
- **`/model`** changes the model for the following turns; each step's `model` shows the model that answered. Claude Code may also save the choice in the project profile's `settings.json`, which then appears as an outside change.
- **Errors are per tool call.** `isError` on a command is Claude Code's flag for the whole Bash call: a command that fails inside a chain whose last command succeeds (`python3 fails.py; echo done`) has `isError: false`, and the failure is only in its `result`.

## Clean profile

Claude Code uses the project's own profile in `.agent-home/.claude`, so it sees none of your personal memory, global instructions or plugins, and writes its transcripts inside the project. The profile's `settings.json` allows shell, file read/write/edit, search, subagents, web search and web fetch.

- `ask` and `agent-claude` set `CLAUDE_CONFIG_DIR=<project>/.agent-home/.claude` and keep your real `HOME`, so swamp keeps its own login and runtime.
- Claude Code also reads `.claude/CLAUDE.md` from folders above the project (for example your `~/.claude/CLAUDE.md`). The profile excludes those with `claudeMdExcludes`; the project's own `CLAUDE.md` is still used.
- Interactive recording failures are appended to `.agent-home/record.log`.
- `agent-claude` reads the API key from the configured vault into the Claude process only. On the first start Claude asks once whether to use that key, and to trust the folder.

## Anonymisation and publishing

Records are anonymised by default (global argument `anonymise`, set `false` to keep raw paths):

- the project folder becomes `<project>`, your home folder `~`;
- any other `/Users/<name>` or `/home/<name>` becomes `/Users/<user>`;
- your username, and the project's git `user.name` / `user.email`, become `<user>` (Claude Code puts "Git user: …" in its context).

This applies to step, subagent, environment and cursor records. The raw transcripts in `.agent-home` are never changed. To publish them, write anonymised copies:

```bash
swamp behavior run recorder exportTranscripts --input outDir=/path/for/publication   # default <project>/export/transcripts
```

Use `--input`, not `--input-data` (that reads the path as a file). Anonymisation is pattern-based: names or secrets you typed into a prompt yourself are not detected, so read what you publish.

## Web searches and fetches

`WebSearch` and `WebFetch` are allowed. Their calls are recorded like any tool call (input and the result text the agent read), and their `toolCalls[]` entry also gets `web`, read from the structured result Claude Code writes beside the tool result:

| `web.kind` | Fields |
|---|---|
| `web_search` | `query`, `mode`, `allowedDomains`, `blockedDomains`; `searches` (each server-side search: its id and the `links` it returned, title and URL); `searchCount`, `durationSeconds` |
| `web_fetch` | `url` (asked), `fetchedUrl` (when a redirect led elsewhere), `prompt`, `offset`; `httpStatus`, `httpStatusText`, `bytes`, `durationMs` |

**Untrusted content.** Web pages are untrusted input, and the agent that reads them also has the shell and file tools. A page can try to steer it (prompt injection), for example into sending project data out in a fetch URL. Shell `curl` already allowed network access, so this adds little, but it is real. For sensitive projects, remove `WebSearch` and `WebFetch` from the allow-list (`.agent-home/.claude/settings.json`; for `./ask` also the two workflows' `allowedTools`), and review web calls in the report. Existing projects get the two tools in their profile only when `setup` is rerun; the bundled `./ask` workflows allow them from this version on.

**Anonymisation applies to URLs too.** Your user name, home folder and git name/email are replaced everywhere in a record, so a fetched `https://github.com/<you>/repo` is stored as `https://github.com/<user>/repo`. With `anonymise: false` URLs are kept as fetched. Secrets in URL query strings (tokens, signatures) are not detected; do not let the agent fetch such URLs in a recorded project.

What is **not** recorded: the pages themselves. A search returns links and a summary; a fetch returns a small model's answer about the page (in `result`). Neither is reproducible later. When a source matters, have the agent save it (for example download the PDF into the project), so it is hashed with the step. A failed fetch has no `web` (its error text is in `result`). An HTTP error is often not a tool error: a 404 or 403 comes back as a normal result, so `web.httpStatus` is the signal. Claude Code does not follow a redirect to another host: the fetch records the 3xx and the agent fetches the target itself. Subagent transcripts usually carry the structured result too (interactive pilot, 2026.12.08); some do not (a headless `./ask` run's web-fetch subagent, workflow subagents), and those calls keep only input and `result`.

## Data schemas

Every record has a zod schema in `extensions/models/_lib/schemas.ts`, with every field described. The model declares these as its resource schemas: `step`, `subagent` (a finished turn or an `incomplete` placeholder), `output`, `environment` and `cursor` (the `_global` progress record or a per-transcript position). The TypeScript types are inferred from the same schemas, and the code builds each record with `satisfies` its type. The tests check every record written against its schema, and fail if a field would be dropped. `swamp model type describe @vcjdeboer/session-agent` lists the resources.

## Git behaviour

At the end of each step the recorder commits **only the step's own changes**, as `session-agent <session-agent@localhost>`:

- files the step's tool calls (and its subagents') wrote or edited;
- files that changed while one of the step's commands ran (outputs a script wrote, new or tracked), within a 2-second margin;
- deletions a step command names, directly or through a parent folder (`rm old.R`, `rm -rf results/`);
- output of a background command (`run_in_background`), by the step its completion notification starts.

Agents working at the same time (the main session and its subagents) are separated: a file whose latest change is another agent's own file-tool write is that agent's, never claimed by an overlapping command window. A file that changed while commands of two concurrent agents ran (a command still running counts, for at most 10 minutes: Claude Code's longest foreground Bash call) has no known owner: it is hashed and recorded with `reason: ambiguous`, and neither commits it (it then appears as an outside change until you commit it). The data, large-file and secret rules come first.

Everything else that changed (your own edits, swamp definition files) is listed in the step's `changedOutsideStep` and left uncommitted. Changes you staged yourself stay staged. Step commits run without git hooks and without commit signing, so a failing hook (or one the agent wrote into `.git/hooks`) neither blocks recording nor runs; a commit that still fails is reported in `commitError`. A file that holds a key or token is never committed. Use a swamp vault for API keys.

Known limits of this rule:

- A file you edit at the very moment the agent runs a command can fall inside the window and be committed.
- Some tools keep the original modification time: `cp -p`, `tar x`, `unzip`, `rsync -a`. The recorder keeps a baseline: what was uncommitted at the previous record. A file that is new since then but older than it must come from such a copy. It goes to the step whose commands were running when the copy was made (its inode change time, which a copy cannot keep). On the very first record there is no baseline yet, and such files are reported in `changedOutsideStep`. A file you create with an old date yourself between two records looks the same and is committed with the step.
- Deletions done inside R/Python (`unlink()`, `os.remove()`) are not attributed to the step.
- Deletions are not checked against concurrent agents: a step whose command names a path commits its deletion, also when another agent removed it.
- A foreground command that runs longer than 10 minutes (a raised `BASH_MAX_TIMEOUT_MS`) is treated as ended after 10 minutes in the concurrency check.

## Subprocesses

The extension starts these programs, always with an argument list (never through a shell) and never with a secret:

| Program | When | Arguments |
|---|---|---|
| `git` | `record`, `setup` | fixed subcommands (`status`, `add`, `commit --only`, `show`, `rev-parse`, `config --get user.name`/`user.email`) with paths that come from git's own output or the step's records; commits run with hooks and signing turned off |
| `Rscript` | `record`, when a step ran R | a fixed script that prints the R version and the installed packages; 60 s timeout |
| `python` | `record`, when a step ran Python | the same interpreter the agent ran (only names `python`, `python3`, `python3.x`, possibly with a path such as `.venv/bin/python`), with a fixed script that prints its version and installed packages; 60 s timeout |

The launchers (`agent-claude`, `ask`) run `swamp`, `python3` and the configured `claude`.

## Design principles

- **Record, don't constrain.** No containers, enforced execution paths or blocking hooks: the agent works as it likes, and the record says what it did. Reviewing or publishing the results stays with you.
- **One project = one folder = one git repo = one swamp repo.** The records live in the project's own swamp datastore.
- **Recording is free.** It reads Claude Code's own transcript after each step and never calls a model.
- **Permissions by allow-list.** The agent gets shell, file read/write/edit, search, subagents, web search and web fetch, through Claude Code's `allowedTools`; never `bypassPermissions`.
- **"Same results" on a rerun** means the same printed results and the same output-file hashes, with numeric tolerance where floating point differs. Environments are captured as interpreter and package versions (enough to generate an renv/uv lockfile); BLAS and system libraries are not pinned.

## Limits

- **Environments are re-creatable on a best-effort basis.** R/Python and package versions are recorded; system libraries are not pinned.
- **Agents are recorded, not reproduced.** Running the same prompt again gives a different answer.
- **Claude Code only** (transcripts under `<HOME>/.claude/projects`).

## Licence

Apache License 2.0 (`LICENSE.md`, `NOTICE.md`). Depends on (does not copy) `@swamp/agent-runner`, which is AGPL-3.0.
