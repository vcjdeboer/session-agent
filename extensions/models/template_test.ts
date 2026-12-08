/** The shipped project template: launchers (ask, agent-claude), profile settings, ignore rules; and the README's setup. */
import { assert, assertEquals } from "jsr:@std/assert@1";

const ALLOWED = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Agent", "WebSearch", "WebFetch"];
const T = (f: string) => new URL(`../../template/${f}`, import.meta.url);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const CONF = "SA_RECORDER=rec1\nSA_VAULT=my-vault\nSA_RUNNER=agent\nSA_CLAUDE_VERSION=2.1.337\nSA_MODEL=claude-test-model\n";

Deno.test("template settings: allow-list and interactive-only Stop hook", async () => {
  const s = JSON.parse(await Deno.readTextFile(T("claude-settings.json")));
  assertEquals(s.permissions.allow, ALLOWED);
  const cmd: string = s.hooks.Stop[0].hooks[0].command;
  assert(cmd.includes("SA_INTERACTIVE") && cmd.includes(" record"), cmd);
  assert(cmd.includes('"${SA_RECORDER:-recorder}"'), "the recorder agent-claude exports");
  assert(cmd.includes('>> "$CLAUDE_PROJECT_DIR/.agent-home/record.log" 2>&1'), "failures are logged, not discarded");
  assert(!cmd.includes("/dev/null"), "output must not be discarded");
  assertEquals(s.enabledPlugins ?? {}, {});
  // CLAUDE.md files in folders above the project (e.g. ~/.claude/CLAUDE.md) must not reach the agent
  assert(Array.isArray(s.claudeMdExcludes) && s.claudeMdExcludes.includes("**/.claude/CLAUDE.md"), "claudeMdExcludes");
});

Deno.test("README: setup through swamp, the key entered separately into a vault", async () => {
  const readme = await Deno.readTextFile(new URL("../../README.md", import.meta.url));
  for (const s of [
    "swamp extension pull @vcjdeboer/session-agent",
    'swamp behavior create @vcjdeboer/session-agent recorder --global-arg projectDir="$PWD"',
    "swamp behavior run recorder setup --input claudeVersion=",
    "swamp vault put project-vault anthropic-api-key",
    'vault.get("project-vault", "anthropic-api-key")',
  ]) assert(readme.includes(s), s);
  assert(!readme.includes("cp -R"), "no manual copying of the template");
  assert(!readme.includes("export ANTHROPIC_API_KEY"), "no plain key export");
});

Deno.test("template ignore rules ignore data/ and the transcript export folder", async () => {
  const gi = (await Deno.readTextFile(T("gitignore.txt"))).split("\n");
  for (const l of ["/data/", "/export/", "!.agent-home/session-agent.conf", "!.agent-home/.claude/settings.json"]) assert(gi.includes(l), l);
});

Deno.test("template launchers are valid bash, executable, and keep the real HOME", async () => {
  for (const f of ["ask", "agent-claude"]) {
    const o = await new Deno.Command("bash", { args: ["-n", T(f).pathname] }).output();
    assert(o.success, `${f} bash -n`);
    assert(((await Deno.stat(T(f))).mode ?? 0) & 0o100, `${f} executable`);
  }
  // ask: never override HOME (it hides swamp's own login); agent-runner forwards CLAUDE_CONFIG_DIR to Claude.
  const ask = await Deno.readTextFile(T("ask"));
  assert(!/(^|[\s;])HOME=/.test(ask), "ask must not override HOME");
  assert(ask.includes('export CLAUDE_CONFIG_DIR="$PROJECT/.agent-home/.claude"'), "ask clean profile via CLAUDE_CONFIG_DIR");
  assert(ask.includes('[ "${SA_NEW_SESSION:-}" = 1 ] && SID=""'), "SA_NEW_SESSION=1 starts a new session");
  // one headless path: the workflows (agent-runner run, then record); never claude directly, never the key itself
  assert(ask.includes("@vcjdeboer/session-agent/ask") && ask.includes("@vcjdeboer/session-agent/start"), "runs the workflows");
  assert(!/claude -p|read-secret|ANTHROPIC_API_KEY/.test(ask), "no direct CLI launch; the agent behavior holds the key");
  const ac = await Deno.readTextFile(T("agent-claude"));
  assert(ac.includes('CLAUDE_CONFIG_DIR="$PROJECT/.agent-home/.claude"'), "agent-claude uses CLAUDE_CONFIG_DIR");
  assert(!/\bHOME=/.test(ac.replace(/CLAUDE_CONFIG_DIR=/g, "")), "agent-claude must not override HOME");
});

/**
 * A project with agent-claude, the given config, a fake swamp (vault key) and a fake claude reporting
 * `version`; returns what claude was started with (null: never started) and the stderr.
 */
async function launch(o: { conf?: string | null; version?: string; key?: boolean; claudeBin?: boolean; args?: string[] } = {}) {
  const d = await Deno.realPath(await Deno.makeTempDir());
  await Deno.copyFile(T("agent-claude"), `${d}/agent-claude`);
  await Deno.mkdir(`${d}/.agent-home`);
  if (o.conf !== null) await Deno.writeTextFile(`${d}/.agent-home/session-agent.conf`, o.conf ?? CONF);
  await Deno.mkdir(`${d}/bin`);
  await Deno.mkdir(`${d}/pinned`);
  await Deno.writeTextFile(`${d}/bin/swamp`, o.key === false
    ? "#!/usr/bin/env bash\necho 'vault locked' >&2; exit 1\n"
    : `#!/usr/bin/env bash\n[ "$1 $2 $3" = "vault read-secret my-vault" ] && echo '"sk-test-not-a-key"'\n`);
  const fake = (version: string, tag: string) => `#!/usr/bin/env bash
[ "$1" = "--version" ] && { echo "${version} (Claude Code)"; exit 0; }
echo "bin=${tag} key=$ANTHROPIC_API_KEY cfg=$CLAUDE_CONFIG_DIR interactive=$SA_INTERACTIVE recorder=$SA_RECORDER noupdate=$DISABLE_AUTOUPDATER args=$*" > "${d}/claude.env"
`;
  await Deno.writeTextFile(`${d}/bin/claude`, fake(o.version ?? "2.1.337", "path"));
  await Deno.writeTextFile(`${d}/pinned/claude`, fake("2.1.337", "pinned"));
  for (const f of ["agent-claude", "bin/swamp", "bin/claude", "pinned/claude"]) await Deno.chmod(`${d}/${f}`, 0o755);
  const env: Record<string, string> = { PATH: `${d}/bin:${Deno.env.get("PATH")}` };
  if (o.claudeBin) env.SA_CLAUDE_BIN = `${d}/pinned/claude`;
  const r = await new Deno.Command("bash", { args: [`${d}/agent-claude`, ...(o.args ?? [])], env, stdout: "piped", stderr: "piped" }).output();
  const started = await Deno.readTextFile(`${d}/claude.env`).catch(() => null);
  return { d, ok: r.success, started: started?.trim() ?? null, stdout: dec(r.stdout), stderr: dec(r.stderr) };
}

Deno.test("agent-claude starts the configured claude with the configured model, recorder, profile and vault key", async () => {
  const r = await launch({ args: ["--continue"] });
  assert(r.ok, r.stderr);
  assertEquals(
    r.started,
    `bin=path key=sk-test-not-a-key cfg=${r.d}/.agent-home/.claude interactive=1 recorder=rec1 noupdate=1 args=--model claude-test-model --continue`,
  );
  assert(!r.stdout.includes("sk-test") && !r.stderr.includes("sk-test"), "key never printed");
});

Deno.test("agent-claude refuses another Claude CLI version and never starts it", async () => {
  const r = await launch({ version: "2.1.999" });
  assertEquals([r.ok, r.started], [false, null]);
  assert(r.stderr.includes("uses Claude Code 2.1.337, but claude is 2.1.999"), r.stderr);
  assert(r.stderr.includes("claude install 2.1.337") && r.stderr.includes("SA_CLAUDE_BIN"), r.stderr);
});

Deno.test("agent-claude uses SA_CLAUDE_BIN when it is the configured version (not the claude on PATH)", async () => {
  const r = await launch({ version: "2.1.999", claudeBin: true });
  assert(r.ok, r.stderr);
  assert(r.started!.startsWith("bin=pinned "), r.started!);
});

Deno.test("agent-claude without setup, or without a key in the vault, says so (no silent exit)", async () => {
  const none = await launch({ conf: null });
  assertEquals([none.ok, none.started], [false, null]);
  assert(none.stderr.includes("setup --input claudeVersion="), none.stderr);
  const nokey = await launch({ key: false });
  assertEquals([nokey.ok, nokey.started], [false, null]);
  assert(nokey.stderr.includes("no key in vault my-vault"), nokey.stderr);
});

/** Run template/ask against a fake swamp; return which workflow ran and with which inputs. */
async function askWithQueryOutput(
  queryOut: string,
  shell = "bash",
  prompt = "hello",
  reply: string | null = "ok",
  pinned = "2.1.337",
): Promise<{ workflow: string; inputs: Record<string, string>; stdout: string; stderr: string; turn: string }> {
  const d = await Deno.makeTempDir();
  await Deno.copyFile(T("ask"), `${d}/ask`);
  await Deno.mkdir(`${d}/.agent-home`);
  await Deno.writeTextFile(`${d}/.agent-home/session-agent.conf`, CONF);
  const bin = `${d}/bin`;
  await Deno.mkdir(bin);
  await Deno.writeTextFile(`${d}/query.out`, queryOut);
  if (reply !== null) await Deno.writeTextFile(`${d}/reply.out`, JSON.stringify({ results: [reply] }));
  // data query: the session lookup gets query.out; a reply lookup filtered by this call's turn tag gets
  // this call's reply (none when the run wrote none); any other reply lookup sees an older answer.
  await Deno.writeTextFile(`${bin}/swamp`, `#!/usr/bin/env bash
case "$1 $2" in
  "behavior get") [ "$3" = agent ] && echo '{"name":"agent","globalArguments":{"provider":"claude","version":"${pinned}","apiKey":"***"}}' ;;
  "data query")
    case "$3" in
      *_global*) cat "${d}/query.out" ;;
      *"tags.turn == \\"$(cat "${d}/turn" 2>/dev/null)\\""*) cat "${d}/reply.out" 2>/dev/null || echo '{"results":[]}' ;;
      *) echo '{"results":["OLD ANSWER"]}' ;;
    esac ;;
  "workflow run")
    echo "$3" > "${d}/workflow"; cp "$5" "${d}/inputs.json"
    [ "$6" = "--tag" ] && echo "\${7#turn=}" > "${d}/turn"
    [ -f "${d}/reply.out" ] || exit 1 ;;
  *) exit 0 ;;
esac
`);
  for (const f of ["ask", "bin/swamp"]) await Deno.chmod(`${d}/${f}`, 0o755);
  const o = await new Deno.Command(shell, {
    args: [`${d}/ask`, prompt],
    env: { PATH: `${bin}:${Deno.env.get("PATH")}` },
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(o.success, reply !== null && pinned === "2.1.337", dec(o.stderr));
  return {
    workflow: (await Deno.readTextFile(`${d}/workflow`).catch(() => "")).trim(),
    inputs: JSON.parse(await Deno.readTextFile(`${d}/inputs.json`).catch(() => "{}")),
    stdout: dec(o.stdout),
    stderr: dec(o.stderr),
    turn: (await Deno.readTextFile(`${d}/turn`).catch(() => "")).trim(),
  };
}

Deno.test("ask uses the configured recorder, runner and model", async () => {
  const r = await askWithQueryOutput("null\n");
  assertEquals([r.inputs.recorder, r.inputs.runner, r.inputs.model], ["rec1", "agent", "claude-test-model"]);
});

Deno.test("ask refuses an agent behavior that pins another Claude CLI version (no run)", async () => {
  const r = await askWithQueryOutput("null\n", "bash", "hello", "ok", "2.1.316");
  assertEquals(r.workflow, "", "no workflow ran");
  assert(r.stderr.includes("must pin Claude Code 2.1.337 (it pins: 2.1.316)"), r.stderr);
  assert(r.stderr.includes("--global-arg version=2.1.337"), r.stderr);
});

Deno.test("ask prints this call's reply, found by its own turn tag", async () => {
  const r = await askWithQueryOutput("null\n", "bash", "hello", "THIS TURN'S REPLY");
  assert(/^[0-9a-f-]{36}$/.test(r.turn), `the run is tagged turn=<uuid>: ${r.turn}`);
  assertEquals(r.stdout.trim(), "THIS TURN'S REPLY");
});

Deno.test("a failed ask prints no answer, never an older one", async () => {
  const r = await askWithQueryOutput("null\n", "bash", "hello", null);
  assertEquals(r.stdout.trim(), "");
});
const resumeOf = (r: { workflow: string; inputs: Record<string, string> }) => {
  if (r.workflow === "@vcjdeboer/session-agent/ask") return r.inputs.resumeSessionId;
  assertEquals(r.workflow, "@vcjdeboer/session-agent/start");
  assertEquals("resumeSessionId" in r.inputs, false);
  return null;
};

Deno.test("ask resumes the ask chain's session, never the last interactive one", async () => {
  const ask = await Deno.readTextFile(T("ask"));
  assert(ask.includes("--select 'content.askSessionId'"), "ask reads askSessionId");
  assert(!ask.includes("--select 'content.sessionId'"), "ask must not read the last recorded session");
});

Deno.test("ask passes the prompt, also one starting with '-', unchanged as workflow input", async () => {
  const r = await askWithQueryOutput("null\n", "bash", "--version please");
  assertEquals(r.inputs.prompt, "--version please");
});

Deno.test("ask resumes the stored session id (JSON string)", async () => {
  assertEquals(resumeOf(await askWithQueryOutput('"58287654-5766-419d-a5ae-eb22f2249736"\n')), "58287654-5766-419d-a5ae-eb22f2249736");
});

Deno.test("ask starts a new session when the query gives null, nothing or garbage", async () => {
  for (const out of ["null\n", "", 'Error: no "repo" here\n', '{"results":[]}\n']) {
    assertEquals(resumeOf(await askWithQueryOutput(out)), null, JSON.stringify(out));
  }
});

Deno.test("ask's first turn works on stock macOS bash 3.2 (empty array under set -u)", async () => {
  if (Deno.build.os !== "darwin") return;
  assertEquals(resumeOf(await askWithQueryOutput("null\n", "/bin/bash")), null);
});

Deno.test("template settings: the same recording hook also runs at SessionEnd (an interrupted last turn)", async () => {
  const s = JSON.parse(await Deno.readTextFile(T("claude-settings.json")));
  assertEquals(s.hooks.SessionEnd?.[0]?.hooks?.[0]?.command, s.hooks.Stop[0].hooks[0].command);
});

Deno.test("template settings: the SessionEnd hook asks for 60 s (Claude Code's default there is 1.5 s)", async () => {
  const s = JSON.parse(await Deno.readTextFile(T("claude-settings.json")));
  assertEquals(s.hooks.SessionEnd[0].hooks[0].timeout, 60);
});

Deno.test("README: the extension is pulled from the stable channel (no --channel flag)", async () => {
  const readme = await Deno.readTextFile(new URL("../../README.md", import.meta.url));
  assert(/^swamp extension pull @vcjdeboer\/session-agent +#/m.test(readme), "plain pull line");
  assert(!readme.includes("--channel beta"), "no beta channel instructions");
});
