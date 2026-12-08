/** setup: prepares a project for recorded Claude Code conversations from the shipped template assets. */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { parse } from "jsr:@std/yaml@1";
import { model, SetupArgsSchema } from "./session_agent.ts";
import { fakeContext } from "./_lib/testutil.ts";

type Exec = (args: Record<string, unknown>, ctx: unknown) => Promise<unknown>;
const setup = (model as unknown as { methods: { setup: { execute: Exec } } }).methods.setup.execute;
const ROOT = new URL("../../", import.meta.url).pathname;
const ARGS = { claudeVersion: "2.1.337", model: "claude-sonnet-5-5" };
const FILES = ["ask", "agent-claude", "CLAUDE.md", ".gitignore", ".agent-home/.claude/settings.json", ".agent-home/session-agent.conf"];

/** A fresh git repo, and a context whose extensionFile() resolves shipped assets like swamp does. */
async function fresh() {
  const dir = await Deno.makeTempDir();
  await new Deno.Command("git", { args: ["init", "-q", "-b", "main"], cwd: dir }).output();
  const f = fakeContext(dir);
  const ctx = { ...f.ctx, extensionFile: (p: string) => `${ROOT}${p}`, definition: { name: "recorder" }, repoDir: dir };
  return { dir, ctx };
}
const read = (dir: string, p: string) => Deno.readTextFile(`${dir}/${p}`);
const ignored = async (dir: string, p: string) =>
  (await new Deno.Command("git", { args: ["check-ignore", "-q", p], cwd: dir }).output()).code === 0;

Deno.test("every template file ships with the extension (additionalFiles or binaries), none hidden", async () => {
  const m = parse(await Deno.readTextFile(`${ROOT}manifest.yaml`)) as { additionalFiles: string[]; binaries: string[] };
  const shipped = [...m.additionalFiles, ...(m.binaries ?? [])];
  const files: string[] = [];
  for await (const e of Deno.readDir(`${ROOT}template`)) if (e.isFile) files.push(`template/${e.name}`);
  assertEquals(files.filter((f) => !shipped.includes(f)), [], "unshipped template files");
  assertEquals(files.filter((f) => f.split("/").some((s) => s.startsWith("."))), [], "swamp rejects hidden files");
  assertEquals((m.binaries ?? []).sort(), ["template/agent-claude", "template/ask"], "the extensionless launchers ship as binaries");
});

Deno.test("setup in a fresh project: launchers, clean profile with the hook, instructions, ignore rules, config", async () => {
  const { dir, ctx } = await fresh();
  await setup(ARGS, ctx);
  for (const f of ["ask", "agent-claude"]) {
    assertEquals(await read(dir, f), await Deno.readTextFile(`${ROOT}template/${f}`), `${f} is the shipped template`);
    assert(((await Deno.stat(`${dir}/${f}`)).mode ?? 0) & 0o100, `${f} executable`);
  }
  const s = JSON.parse(await read(dir, ".agent-home/.claude/settings.json"));
  assertEquals(s, JSON.parse(await Deno.readTextFile(`${ROOT}template/claude-settings.json`)));
  assert((await read(dir, "CLAUDE.md")).includes("Work only inside this project folder."));
  assert((await read(dir, ".gitignore")).split("\n").includes("/data/"));
  assertEquals(
    await read(dir, ".agent-home/session-agent.conf"),
    "# session-agent configuration, written by setup. To change it, rerun setup with other inputs.\n" +
      "SA_RECORDER=recorder\nSA_VAULT=project-vault\nSA_RUNNER=agent\nSA_CLAUDE_VERSION=2.1.337\nSA_MODEL=claude-sonnet-5-5\n",
  );
  assert((await Deno.stat(`${dir}/data`)).isDirectory, "data/ for input data");
  // the profile settings and the config are tracked; transcripts, caches and data are not
  assertEquals(await ignored(dir, ".agent-home/.claude/settings.json"), false);
  assertEquals(await ignored(dir, ".agent-home/session-agent.conf"), false);
  assertEquals(await ignored(dir, ".agent-home/.claude/projects/x.jsonl"), true);
  assertEquals(await ignored(dir, "data/input.csv"), true);
});

Deno.test("setup gives the same configuration in two fresh projects (same version and inputs)", async () => {
  const a = await fresh(), b = await fresh();
  await setup(ARGS, a.ctx);
  await setup(ARGS, b.ctx);
  for (const f of FILES) assertEquals(await read(a.dir, f), await read(b.dir, f), f);
});

Deno.test("setup again changes nothing and duplicates nothing", async () => {
  const { dir, ctx } = await fresh();
  await setup(ARGS, ctx);
  const before = await Promise.all(FILES.map((f) => read(dir, f)));
  await setup(ARGS, ctx);
  assertEquals(await Promise.all(FILES.map((f) => read(dir, f))), before);
  const s = JSON.parse(await read(dir, ".agent-home/.claude/settings.json"));
  assertEquals(s.hooks.Stop.length, 1, "one recording hook");
  assertEquals((await read(dir, "CLAUDE.md")).split("BEGIN session-agent").length, 2, "one instruction block");
  assertEquals((await read(dir, ".gitignore")).split("BEGIN session-agent").length, 2, "one ignore block");
});

Deno.test("setup keeps the user's own files and settings, adding its parts once", async () => {
  const { dir, ctx } = await fresh();
  await Deno.mkdir(`${dir}/.agent-home/.claude`, { recursive: true });
  await Deno.writeTextFile(`${dir}/CLAUDE.md`, "<!-- BEGIN swamp managed section -->\nswamp rules\n<!-- END swamp managed section -->\n");
  await Deno.writeTextFile(`${dir}/.gitignore`, "node_modules/\n");
  await Deno.writeTextFile(`${dir}/notes.txt`, "mine\n");
  const own = { theme: "dark", permissions: { allow: ["WebFetch"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } };
  await Deno.writeTextFile(`${dir}/.agent-home/.claude/settings.json`, JSON.stringify(own));
  await setup(ARGS, ctx);
  await setup(ARGS, ctx);
  const md = await read(dir, "CLAUDE.md");
  assert(md.startsWith("<!-- BEGIN swamp managed section -->\nswamp rules\n"), md);
  assert(md.includes("Work only inside this project folder."));
  assert((await read(dir, ".gitignore")).startsWith("node_modules/\n"));
  assertEquals(await read(dir, "notes.txt"), "mine\n");
  const s = JSON.parse(await read(dir, ".agent-home/.claude/settings.json"));
  assertEquals(s.theme, "dark");
  assertEquals(s.permissions.allow, ["WebFetch", "Bash", "Read", "Write", "Edit", "Glob", "Grep", "Agent", "WebSearch"]);
  const cmds = s.hooks.Stop.flatMap((h: { hooks: { command: string }[] }) => h.hooks.map((x) => x.command));
  assertEquals(cmds.length, 2, JSON.stringify(cmds));
  assertEquals(cmds[0], "echo mine");
  assert(cmds[1].includes("SA_INTERACTIVE"));
  assert(s.claudeMdExcludes.includes("**/.claude/CLAUDE.md"));
});

Deno.test("setup replaces an older version of its own recording hook instead of adding a second one", async () => {
  const { dir, ctx } = await fresh();
  await Deno.mkdir(`${dir}/.agent-home/.claude`, { recursive: true });
  const old = "[ \"${SA_INTERACTIVE:-}\" = 1 ] || exit 0; swamp behavior run recorder record >/dev/null";
  await Deno.writeTextFile(`${dir}/.agent-home/.claude/settings.json`, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: old }] }] } }));
  await setup(ARGS, ctx);
  const s = JSON.parse(await read(dir, ".agent-home/.claude/settings.json"));
  assertEquals(s.hooks.Stop.length, 1);
  assert(s.hooks.Stop[0].hooks[0].command.includes("record.log"), "the current hook");
});

Deno.test("setup reports a customised launcher as a conflict and does not overwrite it; the rest is set up", async () => {
  const { dir, ctx } = await fresh();
  await Deno.writeTextFile(`${dir}/agent-claude`, "#!/bin/sh\necho my own launcher\n");
  await Deno.mkdir(`${dir}/.agent-home/.claude`, { recursive: true });
  await Deno.writeTextFile(`${dir}/.agent-home/.claude/settings.json`, "{ not json");
  const e = await assertRejects(() => setup(ARGS, ctx), Error);
  assert(e.message.includes("agent-claude") && e.message.includes("settings.json"), e.message);
  assertEquals(await read(dir, "agent-claude"), "#!/bin/sh\necho my own launcher\n", "kept");
  assertEquals(await read(dir, ".agent-home/.claude/settings.json"), "{ not json", "kept");
  assertEquals(await read(dir, "ask"), await Deno.readTextFile(`${ROOT}template/ask`), "the rest is set up");
  assert((await read(dir, ".agent-home/session-agent.conf")).includes("SA_MODEL=claude-sonnet-5-5"));
});

Deno.test("setup with other inputs updates the configuration only", async () => {
  const { dir, ctx } = await fresh();
  await setup(ARGS, ctx);
  await setup({ ...ARGS, model: "claude-haiku-5-5", vault: "my-vault", runner: "runner2" }, ctx);
  const conf = await read(dir, ".agent-home/session-agent.conf");
  assert(conf.includes("SA_MODEL=claude-haiku-5-5\n") && conf.includes("SA_VAULT=my-vault\n") && conf.includes("SA_RUNNER=runner2\n"), conf);
  assertEquals(await read(dir, "ask"), await Deno.readTextFile(`${ROOT}template/ask`));
});

Deno.test("setup inputs: an exact Claude CLI version and plain names; nothing that could inject into the config", () => {
  assert(SetupArgsSchema.safeParse(ARGS).success);
  for (const bad of [{ claudeVersion: "latest" }, { claudeVersion: "2.1" }, { model: "x\nSA_VAULT=evil" }, { vault: "a b" }, { runner: "$(rm -rf ~)" }]) {
    assertEquals(SetupArgsSchema.safeParse({ ...ARGS, ...bad }).success, false, JSON.stringify(bad));
  }
});

Deno.test("setup refuses a project that is not a git repository, or not the swamp repo it runs in", async () => {
  const dir = await Deno.makeTempDir();
  const f = fakeContext(dir);
  const ctx = { ...f.ctx, extensionFile: (p: string) => `${ROOT}${p}`, definition: { name: "recorder" }, repoDir: dir };
  await assertRejects(() => setup(ARGS, ctx), Error, "git init");
  const g = await fresh();
  const other = await Deno.makeTempDir();
  await assertRejects(() => setup(ARGS, { ...g.ctx, repoDir: other }), Error, "projectDir");
});

Deno.test("setup merges the SessionEnd recording hook once, keeping the user's own SessionEnd hooks", async () => {
  const { dir, ctx } = await fresh();
  await Deno.mkdir(`${dir}/.agent-home/.claude`, { recursive: true });
  await Deno.writeTextFile(`${dir}/.agent-home/.claude/settings.json`, JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: "command", command: "echo bye" }] }] } }));
  await setup(ARGS, ctx);
  await setup(ARGS, ctx);
  const s = JSON.parse(await read(dir, ".agent-home/.claude/settings.json"));
  const cmds = s.hooks.SessionEnd.flatMap((h: { hooks: { command: string }[] }) => h.hooks.map((x) => x.command));
  assertEquals(cmds.length, 2, JSON.stringify(cmds));
  assertEquals(cmds[0], "echo bye");
  assert(cmds[1].includes("SA_INTERACTIVE") && cmds[1].includes(" record"));
  assertEquals(s.hooks.Stop.length, 1, "Stop hook still once");
});

Deno.test("setup tolerates hook entries of an unexpected shape, keeping them", async () => {
  const { dir, ctx } = await fresh();
  await Deno.mkdir(`${dir}/.agent-home/.claude`, { recursive: true });
  await Deno.writeTextFile(`${dir}/.agent-home/.claude/settings.json`, JSON.stringify({ hooks: { Stop: [null, { hooks: "x" }, { hooks: [null] }] } }));
  await setup(ARGS, ctx);
  const s = JSON.parse(await read(dir, ".agent-home/.claude/settings.json"));
  const ours = s.hooks.Stop.filter((e: { hooks?: unknown }) => Array.isArray(e?.hooks) && (e.hooks as { command?: string }[]).some((h) => h?.command?.includes("SA_INTERACTIVE")));
  assertEquals(ours.length, 1);
});
