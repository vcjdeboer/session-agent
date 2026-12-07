# Draft issue for swamp-club/swamp-extensions: forward CLAUDE_CONFIG_DIR in @swamp/agent-runner

**Title:** agent-runner: forward `CLAUDE_CONFIG_DIR` to the claude subprocess

**Problem.** `@swamp/agent-runner` starts the agent CLI with a cleared environment and forwards a fixed list of variables (`FORWARDED_ENV_VARS` in `extensions/models/_lib/runner.ts`). `CLAUDE_CONFIG_DIR` is not on that list.

So the only way to give a headless Claude run a separate profile (no personal memory, global CLAUDE.md or plugins, project-local transcripts) is to change `HOME` for the whole swamp process. But swamp itself reads its account login and runtime from `HOME`, so that run fails with "swamp requires a swamp-club.com account to run".

**Use case.** `@vcjdeboer/session-agent` records every agent step as swamp data for publishable, provenance-tracked research. Each project gives the agent a clean profile under `<project>/.agent-home/.claude`, so nothing personal enters the recorded transcripts.

**Change.** One entry, `"CLAUDE_CONFIG_DIR"`, in `FORWARDED_ENV_VARS`, plus a test that it is forwarded. It is forwarded only when set in the parent environment, so existing behaviour is unchanged.

The change is one line: add `"CLAUDE_CONFIG_DIR"` to `FORWARDED_ENV_VARS` in agent-runner's `_lib/runner.ts`. The full agent-runner test suite passes with it (201/201). (No agent-runner code is copied here: it is AGPL-3.0.)
