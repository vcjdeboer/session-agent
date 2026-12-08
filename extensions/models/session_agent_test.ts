/** Model-wiring test for @vcjdeboer/session-agent. */
import { assert, assertEquals } from "jsr:@std/assert@1";
import { model } from "./session_agent.ts";

const m = model as unknown as {
  type: string;
  version: string;
  methods: Record<string, { execute: unknown }>;
  resources: Record<string, { sensitive?: boolean; lifetime?: string }>;
};

Deno.test("session_agent: identity + CalVer version", () => {
  assertEquals(m.type, "@vcjdeboer/session-agent");
  assert(/^\d{4}\.\d{2}\.\d{2}\.\d+$/.test(m.version), `CalVer, got ${m.version}`);
});

Deno.test("session_agent: resources step, subagent, environment, cursor", () => {
  for (const r of ["step", "subagent", "environment", "cursor"]) {
    assert(m.resources[r], `missing resource ${r}`);
    assertEquals(m.resources[r].lifetime, "infinite");
  }
  assertEquals(m.resources.step.sensitive, true);
  assertEquals(m.resources.subagent.sensitive, true);
});

Deno.test("session_agent: every resource declares its real zod schema, every field described", async () => {
  const { RESOURCE_SCHEMAS } = await import("./_lib/schemas.ts");
  const res = (model as unknown as { resources: Record<string, { schema: unknown }> }).resources;
  assertEquals(Object.keys(res).sort(), Object.keys(RESOURCE_SCHEMAS).sort());
  type S = { shape?: Record<string, { description?: string }>; options?: S[]; description?: string };
  const undescribed: string[] = [];
  const walk = (spec: string, s: S) => {
    if (s.options) return s.options.forEach((o) => walk(spec, o));
    assert(s.shape, `${spec}: object schema expected`);
    for (const [k, f] of Object.entries(s.shape)) if (!f.description) undescribed.push(`${spec}.${k}`);
  };
  for (const [spec, r] of Object.entries(res)) {
    assertEquals(r.schema, RESOURCE_SCHEMAS[spec as keyof typeof RESOURCE_SCHEMAS], spec);
    walk(spec, r.schema as S);
  }
  assertEquals(undescribed, []);
});

Deno.test("records written by older versions still validate (renamed fields kept readable)", async () => {
  const { StepSchema, GlobalCursorSchema } = await import("./_lib/schemas.ts");
  const oldStep = {
    index: 0, status: "complete", sessionId: "s", input: "q", output: "a", toolCalls: [], files: [], commit: null,
    environment: {}, subagents: [], tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    commands: [{ command: "cat big", result: "…", output: "step-0000-t1", isError: false }], // pre-rename pointer
  };
  assert(StepSchema.safeParse(oldStep).success, "old commands[].output accepted");
  const oldGlobal = { nextStepIndex: 3, files: {}, snapshot: { at: 1, paths: {} } }; // pre-rename baseline
  assert(GlobalCursorSchema.safeParse(oldGlobal).success, "old _global.snapshot accepted");
});

Deno.test("record stops at once when the run is cancelled (signal)", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${tdir}/s-ab.jsonl`, user("s-ab", "q") + asst("s-ab", "ab", [{ type: "text", text: "a" }], "end_turn"));
  const f = fakeContext(dir);
  const ac = new AbortController();
  ac.abort();
  (f.ctx as { signal: AbortSignal }).signal = ac.signal;
  let threw = false;
  await rec({}, f.ctx).catch(() => (threw = true));
  assert(threw, "an aborted run throws");
  assertEquals(f.writes.filter((w) => w.spec === "step").length, 0);
});

Deno.test("session_agent: record method is wired", () => {
  assertEquals(typeof m.methods.record?.execute, "function");
});

Deno.test("record's run argument: no passthrough; usage keeps every token count agent-runner reports", async () => {
  const { RecordArgsSchema } = await import("./session_agent.ts");
  const run = {
    output: "reply", exitCode: 0, sessionId: "s1", workingDir: "/w",
    usage: { inputTokens: 5, outputTokens: 7, costUsd: 0.01, byModel: { m: { inputTokens: 5 } } },
  };
  const parsed = RecordArgsSchema.parse({ run }).run!;
  assertEquals(parsed.usage, run.usage, "usage kept whole");
  assertEquals([parsed.sessionId, parsed.exitCode], ["s1", 0]);
  assertEquals("output" in parsed, false, "fields record does not use are not carried");
  assertEquals(RecordArgsSchema.safeParse({ run: { usage: { costUsd: "free" } } }).success, false, "costUsd must be a number");
});

Deno.test("manifest: Apache-2.0 licence; headless turns through @swamp/agent-runner and the two bundled workflows", async () => {
  const text = await Deno.readTextFile(new URL("../../manifest.yaml", import.meta.url));
  assert(text.includes('license: "Apache-2.0"'), "licence Apache-2.0");
  const lic = await Deno.readTextFile(new URL("../../LICENSE.md", import.meta.url));
  assert(lic.includes("Apache License") && lic.includes("Version 2.0, January 2004"), "the Apache 2.0 text ships");
  assert(!/MIT License/.test(lic), "no MIT text left");
  assert(/dependencies:\s*\n\s*-\s*"@swamp\/agent-runner"/.test(text), "agent-runner dependency");
  assert(/workflows:\s*\n\s*-\s*session_agent_start\.yaml\s*\n\s*-\s*session_agent_ask\.yaml/.test(text), "start and ask workflows");
});

import { asst, fakeContext, L, project, result, user } from "./_lib/testutil.ts";
type Exec = (a: Record<string, unknown>, c: unknown) => Promise<{ dataHandles: unknown[] }>;
const rec = (model as unknown as { methods: { record: { execute: Exec } } }).methods.record.execute;

async function oneStepWithSubagent(dir: string, tdir: string, sid: string) {
  await Deno.writeTextFile(`${dir}/a.R`, "cat(1)\n");
  const t = user(sid, "run it") +
    asst(sid, "m1", [{ type: "tool_use", id: "tA", name: "Agent", input: { description: "sub", prompt: "do sub" } }, { type: "tool_use", id: "tB", name: "Bash", input: { command: "Rscript a.R" } }], "tool_use") +
    result(sid, "tA", "sub done") + result(sid, "tB", "1") +
    asst(sid, "m2", [{ type: "text", text: "all done" }], "end_turn");
  await Deno.writeTextFile(`${tdir}/${sid}.jsonl`, t);
  const sd = `${tdir}/${sid}/subagents`;
  await Deno.mkdir(sd, { recursive: true });
  await Deno.writeTextFile(`${sd}/agent-ag1.meta.json`, JSON.stringify({ toolUseId: "tA", finished: true }));
  await Deno.writeTextFile(`${sd}/agent-ag1.jsonl`,
    // the subagent wrote a.R (the parent step must commit it)
    user(sid, "do sub") + asst(sid, "s1", [{ type: "tool_use", id: "tW", name: "Write", input: { file_path: `${dir}/a.R`, content: "cat(1)\n" } }, { type: "tool_use", id: "tC", name: "Bash", input: { command: "python3 x.py" } }], "tool_use") +
      result(sid, "tW", "written") + result(sid, "tC", "ok") + asst(sid, "s2", [{ type: "text", text: "sub done" }], "end_turn"));
}

Deno.test("a Bash result is stored once (in commands[]); other tool results stay in toolCalls", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${tdir}/s-d1.jsonl`,
    user("s-d1", "run and write") +
      asst("s-d1", "d1", [{ type: "tool_use", id: "tb1", name: "Bash", input: { command: "echo hi" } }, { type: "tool_use", id: "tw1", name: "Write", input: { file_path: `${dir}/a.txt`, content: "x" } }], "tool_use") +
      result("s-d1", "tb1", "hi") + result("s-d1", "tw1", "written") + asst("s-d1", "d2", [{ type: "text", text: "ok" }], "end_turn"));
  await Deno.writeTextFile(`${dir}/a.txt`, "x");
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const s = f.store.get("step-0000")!;
  const calls = s.toolCalls as { id: string; name: string; result?: string }[];
  assertEquals(calls.find((t) => t.id === "tb1")!.result, undefined);
  assertEquals(calls.find((t) => t.id === "tw1")!.result, "written");
  assertEquals((s.commands as { toolUseId: string; result: string }[]).map((c) => [c.toolUseId, c.result]), [["tb1", "hi"]]);
});

Deno.test("record writes cursor, step and subagent resources", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-1");
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const step = f.store.get("step-0000")!;
  assertEquals(step.input, "run it");
  assertEquals(step.output, "all done");
  assertEquals(step.status, "complete");
  assertEquals((step.commands as { command: string }[]).map((c) => c.command), ["Rscript a.R"]);
  assert(typeof step.commit === "string" && (step.commit as string).length === 40);
  assertEquals(step.subagents, ["step-0000-ag1"]);
  const env = step.environment as Record<string, { packagesHash: string }>;
  assertEquals(env.R.packagesHash, "a".repeat(64));
  assertEquals(env["python3"].packagesHash, "b".repeat(64));
  const sub = f.store.get("step-0000-ag1")!;
  assertEquals([sub.parentStep, sub.launchToolUseId, sub.output], ["step-0000", "tA", "sub done"]);
  assertEquals([...new Set(f.writes.filter((w) => w.spec === "cursor").map((w) => w.name))], ["_global"], "only the progress record is written");
  assertEquals((f.store.get("_global") as { sessionId?: string }).sessionId, undefined, "no unused last-session field");
});

Deno.test("second record call writes only new steps", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-2");
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const before = f.writes.filter((w) => w.spec === "step").length;
  await rec({}, f.ctx);
  assertEquals(f.writes.filter((w) => w.spec === "step").length, before);
  await Deno.writeTextFile(`${tdir}/s-2.jsonl`, user("s-2", "again") + asst("s-2", "m9", [{ type: "text", text: "ok" }], "end_turn"), { append: true });
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0001")?.input, "again");
});

Deno.test("resume writes new file", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-3");
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  await Deno.writeTextFile(`${tdir}/s-4.jsonl`, user("s-4", "resumed") + asst("s-4", "r1", [{ type: "text", text: "hi" }], "end_turn"));
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0001")?.input, "resumed");
  assert((f.store.get("_global") as { files: Record<string, number> }).files["s-4.jsonl"] > 0, "position kept in _global");
  assertEquals(f.store.get("s-4.jsonl"), undefined, "no per-transcript cursor copy");
});

Deno.test("environment written once per hash", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-5");
  await Deno.writeTextFile(`${tdir}/s-5.jsonl`,
    user("s-5", "again") + asst("s-5", "m7", [{ type: "tool_use", id: "tZ", name: "Bash", input: { command: "Rscript a.R" } }], "tool_use") + result("s-5", "tZ", "1") + asst("s-5", "m8", [{ type: "text", text: "x" }], "end_turn"),
    { append: true });
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const rRecord = (f.store.get("step-0000")!.environment as Record<string, { record: string }>).R.record;
  assert(/^R-[0-9a-f]{12}$/.test(rRecord), rRecord);
  assertEquals(f.writes.filter((w) => w.spec === "environment" && w.name === rRecord).length, 1);
});

Deno.test("two interpreters with the same packages get their own environment records", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${tdir}/s-e2.jsonl`,
    user("s-e2", "run both") + asst("s-e2", "e1", [{ type: "tool_use", id: "t12", name: "Bash", input: { command: "python3.12 a.py" } }, { type: "tool_use", id: "t13", name: "Bash", input: { command: "python3.13 a.py" } }], "tool_use") +
      result("s-e2", "t12", "ok") + result("s-e2", "t13", "ok") + asst("s-e2", "e2", [{ type: "text", text: "done" }], "end_turn"));
  const f = fakeContext(dir);
  (f.ctx.envSnapshot as unknown as { python: unknown }).python = (i: string) =>
    Promise.resolve({ status: "ok", language: "python", interpreter: i, version: i === "python3.12" ? "3.12.1" : "3.13.9", packages: [{ name: "numpy", version: "2.1" }], packagesHash: "b".repeat(64) });
  await rec({}, f.ctx);
  const env = f.store.get("step-0000")!.environment as Record<string, { version: string; record: string }>;
  assert(env["python3.12"].record !== env["python3.13"].record, "distinct environment records");
  for (const k of ["python3.12", "python3.13"]) assertEquals(f.store.get(env[k].record)!.version, env[k].version);
});

Deno.test("crash after the step write: re-record keeps the commit and does not duplicate", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-7");
  const f = fakeContext(dir);
  const realWrite = f.ctx.writeResource;
  let crash = true;
  f.ctx.writeResource = (spec: string, name: string, data: unknown) => {
    if (crash && spec === "cursor") throw new Error("simulated crash");
    return realWrite(spec, name, data);
  };
  await rec({}, f.ctx).catch(() => {});
  const firstCommit = f.store.get("step-0000")!.commit;
  assert(typeof firstCommit === "string");
  crash = false;
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0000")!.commit, firstCommit);
  assertEquals(f.store.get("step-0001"), undefined);
  assertEquals((f.store.get("_global") as { nextStepIndex: number }).nextStepIndex, 1);
});

Deno.test("the agent-runner run result (run input) is attached to its session's newest step", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${tdir}/s-8.jsonl`,
    user("s-8", "a") + asst("s-8", "m1", [{ type: "text", text: "A" }], "end_turn") +
      user("s-8", "b") + asst("s-8", "m2", [{ type: "text", text: "B" }], "end_turn"));
  const f = fakeContext(dir);
  // the shape of @swamp/agent-runner's runResult, as the workflow passes it (steps.run.outputs)
  const run = { output: "B", exitCode: 0, sessionId: "s-8", usage: { inputTokens: 5, costUsd: 0.0042, numTurns: 1 }, workingDir: dir };
  const out = await rec({ run }, f.ctx);
  // swamp rejects a method output that names the same data instance twice
  const names = (out.dataHandles as { name: string }[]).map((h) => h.name);
  assertEquals(names.length, new Set(names).size, `duplicate handles: ${names}`);
  assertEquals(f.store.get("step-0000")!.run, undefined);
  const r = f.store.get("step-0001")!.run as { costUsd: number; sessionId: string; exitCode: number; source: string; usage: unknown };
  assertEquals([r.costUsd, r.sessionId, r.exitCode, r.source], [0.0042, "s-8", 0, "agent-runner"]);
  assertEquals(r.usage, { inputTokens: 5, costUsd: 0.0042, numTurns: 1 });
});

Deno.test("a run that wrote no result (the agent failed to start) still records the turn", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${tdir}/s-9.jsonl`, user("s-9", "q") + asst("s-9", "n1", [{ type: "text", text: "a" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({ run: {} }, f.ctx);
  assertEquals(f.store.get("step-0000")!.output, "a");
  assertEquals(f.store.get("step-0000")!.run, undefined, "no run data to attach");
});

Deno.test("unfinished step: cursor stops before it", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${tdir}/s-6.jsonl`, user("s-6", "a") + asst("s-6", "m1", [{ type: "text", text: "A" }], "end_turn") + user("s-6", "b") + asst("s-6", "m2", [{ type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } }], "tool_use"));
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  assertEquals(f.writes.filter((w) => w.spec === "step").length, 1);
  await Deno.writeTextFile(`${tdir}/s-6.jsonl`, result("s-6", "t", "f") + asst("s-6", "m3", [{ type: "text", text: "B" }], "end_turn"), { append: true });
  await rec({}, f.ctx);
  assertEquals([f.store.get("step-0001")?.input, f.store.get("step-0001")?.output], ["b", "B"]);
});

Deno.test("step commits only its own files (incl. a subagent's); other changes are reported", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-g1");
  await Deno.writeTextFile(`${dir}/my-notes.md`, "my own, not the agent's");
  const old = new Date(Date.now() - 3_600_000);
  await Deno.utime(`${dir}/my-notes.md`, old, old);
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const step = f.store.get("step-0000")!;
  const show = await new Deno.Command("git", { args: ["show", "--name-only", "--format=", step.commit as string], cwd: dir, stdout: "piped" }).output();
  assertEquals(new TextDecoder().decode(show.stdout).trim().split("\n"), ["a.R"]);
  const outside = step.changedOutsideStep as { path: string; status: string }[];
  assert(outside.some((o) => o.path === "my-notes.md" && o.status === "untracked"), JSON.stringify(outside));
});

Deno.test("the ask chain's session is kept apart from interactive sessions", async () => {
  const { dir, tdir } = await project();
  const f = fakeContext(dir);
  await Deno.writeTextFile(`${tdir}/ask-1.jsonl`, user("ask-1", "q") + asst("ask-1", "k1", [{ type: "text", text: "a" }], "end_turn"));
  await rec({ run: { sessionId: "ask-1", exitCode: 0, usage: { costUsd: 0.001 } } }, f.ctx);
  assertEquals((f.store.get("_global") as { askSessionId: string }).askSessionId, "ask-1");
  // an interactive turn (Stop hook: no run result) in another session
  await Deno.writeTextFile(`${tdir}/live-1.jsonl`, user("live-1", "hi") + asst("live-1", "k2", [{ type: "text", text: "b" }], "end_turn"));
  await rec({}, f.ctx);
  const g = f.store.get("_global") as { askSessionId: string; sessionId: string };
  assertEquals(g.askSessionId, "ask-1", "an interactive turn never changes the ask session");
  assertEquals(g.sessionId, undefined, "the last session is not stored (nothing reads it)");
});

Deno.test("a failed run without a session id attaches nowhere and leaves the ask chain alone", async () => {
  const { dir, tdir } = await project();
  const f = fakeContext(dir);
  await Deno.writeTextFile(`${tdir}/ask-1.jsonl`, user("ask-1", "q") + asst("ask-1", "k1", [{ type: "text", text: "a" }], "end_turn"));
  await rec({ run: { sessionId: "ask-1", exitCode: 0 } }, f.ctx);
  // an interactive turn is waiting to be caught up when the next ask run fails before reporting a session
  await Deno.writeTextFile(`${tdir}/live-1.jsonl`, user("live-1", "hi") + asst("live-1", "k2", [{ type: "text", text: "b" }], "end_turn"));
  await rec({ run: { exitCode: 1, output: "Error: claude crashed" } }, f.ctx);
  assertEquals(f.store.get("step-0001")!.sessionId, "live-1");
  assertEquals(f.store.get("step-0001")!.run, undefined, "the interactive step gets no failure metadata");
  assertEquals((f.store.get("_global") as { askSessionId: string }).askSessionId, "ask-1", "the chain is kept");
});

Deno.test("huge tool output: head and tail in the step, full text once in an output record", async () => {
  const { dir, tdir } = await project();
  const big = "START" + "x".repeat(200_000) + "END";
  await Deno.writeTextFile(`${tdir}/s-o1.jsonl`,
    user("s-o1", "dump") + asst("s-o1", "o1", [{ type: "tool_use", id: "tBig", name: "Bash", input: { command: "cat huge.log" } }, { type: "tool_use", id: "tSmall", name: "Bash", input: { command: "echo hi" } }], "tool_use") +
      result("s-o1", "tBig", big) + result("s-o1", "tSmall", "hi") + asst("s-o1", "o2", [{ type: "text", text: "ok" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const s = f.store.get("step-0000")!;
  const [c, small] = s.commands as { result: string; output?: string; toolOutputRecord?: string }[];
  assert(c.result.length < 70_000 && c.result.startsWith("START") && c.result.endsWith("END"), String(c.result.length));
  assert(c.result.includes("omitted"), "says text was omitted");
  assertEquals(c.toolOutputRecord, "step-0000-tBig");
  assertEquals(c.output, undefined, "the old name is no longer written");
  assertEquals(small.result, "hi");
  const tc = (s.toolCalls as { id: string; result: string }[]).find((t) => t.id === "tBig")!;
  assertEquals(tc.result, undefined, "a Bash result is stored once, in commands[]");
  const out = f.writes.filter((w) => w.spec === "toolOutput");
  assertEquals(out.map((w) => w.name), ["step-0000-tBig"]);
  assertEquals(out[0].data.text, big);
  assertEquals(out[0].data.chars, big.length);
  assertEquals((out[0].data.sha256 as string).length, 64);
});

Deno.test("preserved-mtime output of a later step is committed (snapshot kept between records)", async () => {
  const { dir, tdir } = await project();
  const older = new Date(Date.now() - 7_200_000);
  await Deno.utime(`${dir}/.gitignore`, older, older); // the user's own file, from before the session
  await Deno.writeTextFile(`${tdir}/s-p1.jsonl`, user("s-p1", "a") + asst("s-p1", "p1", [{ type: "text", text: "A" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  assert((f.store.get("_global") as { baseline?: unknown }).baseline, "baseline stored");
  const old = new Date(Date.now() - 3_600_000);
  await Deno.writeTextFile(`${dir}/unpacked.csv`, "1,2\n");
  await Deno.utime(`${dir}/unpacked.csv`, old, old);
  await Deno.writeTextFile(`${tdir}/s-p1.jsonl`,
    // real times: the copy's ctime (now) must fall in the step's command window
    (user("s-p1", "unpack") + asst("s-p1", "p2", [{ type: "tool_use", id: "tT", name: "Bash", input: { command: "tar xf data.tar" } }], "tool_use") +
      result("s-p1", "tT", "") + asst("s-p1", "p3", [{ type: "text", text: "unpacked" }], "end_turn"))
      .replace(/"timestamp":"[^"]+"/g, `"timestamp":"${new Date().toISOString()}"`),
    { append: true });
  await rec({}, f.ctx);
  const files = f.store.get("step-0001")!.files as { path: string; committed: boolean }[];
  assertEquals(files.map((x) => [x.path, x.committed]), [["unpacked.csv", true]]);
});

Deno.test("a subagent still running at record time is recorded once it finishes", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-l1");
  const sd = `${tdir}/s-l1/subagents`;
  const full = await Deno.readTextFile(`${sd}/agent-ag1.jsonl`);
  await Deno.writeTextFile(`${sd}/agent-ag1.meta.json`, JSON.stringify({ toolUseId: "tA", finished: false }));
  await Deno.writeTextFile(`${sd}/agent-ag1.jsonl`, user("s-l1", "do sub")); // just started
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0000-ag1")!.status, "incomplete");
  await Deno.writeTextFile(`${sd}/agent-ag1.jsonl`, full);
  await Deno.writeTextFile(`${sd}/agent-ag1.meta.json`, JSON.stringify({ toolUseId: "tA", finished: true }));
  await rec({}, f.ctx);
  const sub = f.store.get("step-0000-ag1")!;
  assertEquals([sub.status, sub.output, sub.parentStep], ["complete", "sub done", "step-0000"]);
});

Deno.test("a subagent continued later (SendMessage / teammate message) gets its new turns recorded", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-c1");
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0000-ag1")!.output, "sub done");
  // the lead sends a message; the subagent answers (real shape: <teammate-message …> user entry)
  await Deno.writeTextFile(`${tdir}/s-c1/subagents/agent-ag1.jsonl`,
    user("s-c1", '<teammate-message teammate_id="team-lead" summary="more">please also check B</teammate-message>') +
      asst("s-c1", "c9", [{ type: "text", text: "B checked" }], "end_turn"),
    { append: true });
  await rec({}, f.ctx);
  const cont = f.store.get("step-0000-ag1-1")!;
  assertEquals([cont.output, cont.parentStep, cont.continuation], ["B checked", "step-0000", true]);
  const before = f.writes.filter((w) => w.spec === "subagent").length;
  await rec({}, f.ctx);
  assertEquals(f.writes.filter((w) => w.spec === "subagent").length, before, "nothing recorded twice");
});

Deno.test("an ask record (run result) waits for a held lock instead of skipping", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${tdir}/s-w1.jsonl`, user("s-w1", "q") + asst("s-w1", "w1", [{ type: "text", text: "a" }], "end_turn"));
  const holder = await holdLock(dir); // another recorder runs
  setTimeout(() => holder.close(), 400);
  const f = fakeContext(dir);
  await rec({ run: { sessionId: "s-w1", exitCode: 0, usage: { costUsd: 0.002 } } }, f.ctx);
  assertEquals((f.store.get("step-0000")!.run as { costUsd: number }).costUsd, 0.002);
  assertEquals((f.store.get("_global") as { askSessionId: string }).askSessionId, "s-w1");
});

Deno.test("a record with nothing new does not re-read subagent files", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-f1");
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const d = Deno as unknown as Record<string, (...a: unknown[]) => unknown>;
  const realOpen = d.open, realRead = d.readTextFile;
  const touched: string[] = [];
  d.open = (...a: unknown[]) => (String(a[0]).includes("/subagents/") && touched.push(String(a[0])), realOpen(...a));
  d.readTextFile = (...a: unknown[]) => (String(a[0]).includes("/subagents/") && touched.push(String(a[0])), realRead(...a));
  try {
    await rec({}, f.ctx);
  } finally {
    d.open = realOpen;
    d.readTextFile = realRead;
  }
  assertEquals(touched, []);
  // and a grown transcript is still picked up
  await Deno.writeTextFile(`${tdir}/s-f1/subagents/agent-ag1.jsonl`,
    user("s-f1", "<teammate-message>more</teammate-message>") + asst("s-f1", "f9", [{ type: "text", text: "more done" }], "end_turn"), { append: true });
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0000-ag1-1")!.output, "more done");
});

Deno.test("many recorders at once: exactly one holds the lock (three contenders, 20 rounds)", async () => {
  const { acquireLock } = await import("./session_agent.ts");
  const dir = await Deno.makeTempDir();
  const lock = `${dir}/record.lock`;
  for (let i = 0; i < 20; i++) {
    const held = await Promise.all([acquireLock(lock, 0), acquireLock(lock, 0), acquireLock(lock, 0)]);
    assertEquals(held.filter(Boolean).length, 1, `round ${i}`);
    for (const h of held) h?.close();
  }
});

Deno.test("a crashed recorder's lock is released by the OS: the next record runs", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${tdir}/s-k2.jsonl`, user("s-k2", "q") + asst("s-k2", "k2", [{ type: "text", text: "a" }], "end_turn"));
  const lock = `${dir}/.agent-home/record.lock`;
  // another process takes the lock and dies without releasing it
  const child = await new Deno.Command(Deno.execPath(), {
    args: ["eval", `const f = await Deno.open(${JSON.stringify(lock)}, { read: true, write: true, create: true }); if (!(await f.tryLock(true))) Deno.exit(3); Deno.exit(0);`],
  }).output();
  assertEquals(child.code, 0);
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0000")!.output, "a");
});

Deno.test("record skips while another recorder holds the lock, and runs once it is released", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${tdir}/s-k1.jsonl`, user("s-k1", "q") + asst("s-k1", "k1", [{ type: "text", text: "a" }], "end_turn"));
  const holder = await holdLock(dir);
  const f = fakeContext(dir);
  const logs: string[] = [];
  (f.ctx as { logger: unknown }).logger = { info: (m: string) => void logs.push(m) };
  assertEquals((await rec({}, f.ctx)).dataHandles, []);
  assert(logs.some((l) => l.includes("another record")), JSON.stringify(logs));
  holder.close();
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0000")!.output, "a");
});

Deno.test("a leftover lock file nobody holds blocks nothing", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${tdir}/s-k3.jsonl`, user("s-k3", "q") + asst("s-k3", "k3", [{ type: "text", text: "a" }], "end_turn"));
  await Deno.writeTextFile(`${dir}/.agent-home/record.lock`, "from an old version");
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0000")!.output, "a");
});

Deno.test("report writes a readable Markdown summary per session", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-rep");
  await Deno.writeTextFile(`${tdir}/s-rep.jsonl`,
    user("s-rep", "now plot it | with a pipe") + asst("s-rep", "rp", [{ type: "text", text: "plotted" }], "end_turn"), { append: true });
  const f = fakeContext(dir);
  await rec({ run: { sessionId: "s-rep", exitCode: 0, usage: { costUsd: 0.0123 } } }, f.ctx);
  assertEquals(typeof methods.report?.execute, "function");
  await methods.report.execute({}, f.ctx);
  const md = await Deno.readTextFile(`${dir}/export/report.md`);
  assert(md.includes("## Session s-rep"), md);
  assert(md.includes("run it") && md.includes("now plot it \\| with a pipe"), "prompts listed, table-safe");
  assert(md.includes((f.store.get("step-0000")!.commit as string).slice(0, 7)), "commit short hash");
  assert(md.includes("a.R"), "committed file");
  assert(md.includes("$0.0123"), "cost");
  assert(md.includes("step-0000-ag1"), "subagent");
  assert(!md.includes("### Web calls"), "no web section without web calls");
});

Deno.test("report lists web calls of steps and subagents, with links; the stored step keeps web", async () => {
  const { dir, tdir } = await project();
  const sid = "s-web";
  const tr = (id: string, text: string, tur: unknown) =>
    L({ uuid: crypto.randomUUID(), parentUuid: null, type: "user", sessionId: sid, timestamp: new Date().toISOString(),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text }] }, toolUseResult: tur });
  await Deno.writeTextFile(`${tdir}/${sid}.jsonl`,
    user(sid, "find the paper") +
      asst(sid, "w1", [
        { type: "tool_use", id: "ws", name: "WebSearch", input: { query: "gerencser 2009" } },
        { type: "tool_use", id: "ta", name: "Agent", input: { description: "fetch", prompt: "fetch it", subagent_type: "web-fetch" } },
      ], "tool_use") +
      tr("ws", "Web search results ...", {
        query: "gerencser 2009", durationSeconds: 3.5, searchCount: 1,
        results: [{ tool_use_id: "srvtoolu_9", content: [{ title: "PMC", url: "https://pmc.example/1" }] }, "summary"],
      }) +
      result(sid, "ta", "fetched") +
      asst(sid, "w2", [{ type: "text", text: "found" }], "end_turn"));
  const sd = `${tdir}/${sid}/subagents`;
  await Deno.mkdir(sd, { recursive: true });
  await Deno.writeTextFile(`${sd}/agent-agw.meta.json`, JSON.stringify({ toolUseId: "ta", finished: true }));
  // this subagent transcript carries no toolUseResult (some do not, e.g. a headless web-fetch subagent): no HTTP details
  await Deno.writeTextFile(`${sd}/agent-agw.jsonl`,
    user(sid, "fetch it") + asst(sid, "x1", [{ type: "tool_use", id: "wf", name: "WebFetch", input: { url: "https://doi.org/10.1/x", prompt: "journal?" } }], "tool_use") +
      result(sid, "wf", "403 from publisher") + asst(sid, "x2", [{ type: "text", text: "fetched" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const ws = (f.store.get("step-0000")!.toolCalls as { id: string; web?: { kind: string; searches: unknown[] } }[]).find((t) => t.id === "ws")!;
  assertEquals([ws.web?.kind, ws.web?.searches.length], ["web_search", 1]);
  await methods.report.execute({}, f.ctx);
  const md = await Deno.readTextFile(`${dir}/export/report.md`);
  assert(md.includes("Web: 1 search, 1 fetch."), md);
  assert(md.includes("### Web calls"), md);
  assert(md.includes("| step-0000 | WebSearch | gerencser 2009 | 1 link in 1 search · 3.5 s |"), md);
  assert(md.includes("| step-0000-agw | WebFetch | https://doi.org/10.1/x | no HTTP details recorded |"), md);
  assert(md.includes("1. [PMC](<https://pmc.example/1>)"), md);
});

Deno.test("a subagent's web call keeps its structured result when its transcript has one", async () => {
  const { dir, tdir } = await project();
  const sid = "s-websub";
  await Deno.writeTextFile(`${tdir}/${sid}.jsonl`,
    user(sid, "go") +
      asst(sid, "w1", [{ type: "tool_use", id: "ta", name: "Agent", input: { description: "fetch", prompt: "fetch it" } }], "tool_use") +
      result(sid, "ta", "fetched") + asst(sid, "w2", [{ type: "text", text: "ok" }], "end_turn"));
  const sd = `${tdir}/${sid}/subagents`;
  await Deno.mkdir(sd, { recursive: true });
  await Deno.writeTextFile(`${sd}/agent-ags.meta.json`, JSON.stringify({ toolUseId: "ta", finished: true }));
  await Deno.writeTextFile(`${sd}/agent-ags.jsonl`,
    user(sid, "fetch it") +
      asst(sid, "x1", [{ type: "tool_use", id: "wf", name: "WebFetch", input: { url: "https://e.org/p", prompt: "p" } }], "tool_use") +
      L({ uuid: crypto.randomUUID(), parentUuid: null, type: "user", sessionId: sid, timestamp: new Date().toISOString(),
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "wf", content: "Forbidden" }] },
        toolUseResult: { bytes: 0, code: 403, codeText: "Forbidden", result: "", durationMs: 120, url: "https://e.org/p" } }) +
      asst(sid, "x2", [{ type: "text", text: "done" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const sub = f.store.get("step-0000-ags") as { toolCalls: { id: string; web?: { httpStatus?: number } }[] } | undefined;
  assertEquals(sub?.toolCalls.find((t) => t.id === "wf")?.web?.httpStatus, 403);
  await methods.report.execute({}, f.ctx);
  const md = await Deno.readTextFile(`${dir}/export/report.md`);
  assert(md.includes("| step-0000-ags | WebFetch | https://e.org/p | HTTP 403 Forbidden · 0 B · 0.1 s |"), md);
});

Deno.test("a forked session's copied history is not recorded twice (real fork: same uuids, new sessionId)", async () => {
  const { dir, tdir } = await project();
  const parent = user("par-1", "first question") + asst("par-1", "f1", [{ type: "text", text: "first answer" }], "end_turn");
  await Deno.writeTextFile(`${tdir}/par-1.jsonl`, parent);
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const copied = parent.replaceAll('"sessionId":"par-1"', '"sessionId":"fork-1"');
  await Deno.writeTextFile(`${tdir}/fork-1.jsonl`, copied + user("fork-1", "forked question") + asst("fork-1", "f2", [{ type: "text", text: "forked answer" }], "end_turn"));
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0001")!.input, "forked question");
  assertEquals(f.store.get("step-0002"), undefined);
  assertEquals(f.writes.filter((w) => w.spec === "step").length, 2);
});

Deno.test("fork-detection ids are stored compactly (12 hex), and older full ids still count", async () => {
  const { dir, tdir } = await project();
  const parent = user("par-3", "q1") + asst("par-3", "h1", [{ type: "text", text: "a1" }], "end_turn");
  await Deno.writeTextFile(`${tdir}/par-3.jsonl`, parent);
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const g = f.store.get("_global") as { seenStarts: string[] };
  assert(g.seenStarts.length === 1 && /^[0-9a-f]{12}$/.test(g.seenStarts[0]), JSON.stringify(g.seenStarts));
  // an older record that stored the full uuid
  const firstUuid = JSON.parse(parent.split("\n")[0]).uuid as string;
  g.seenStarts = [firstUuid];
  await Deno.writeTextFile(`${tdir}/fork-3.jsonl`,
    parent.replaceAll('"sessionId":"par-3"', '"sessionId":"fork-3"') + user("fork-3", "q2") + asst("fork-3", "h2", [{ type: "text", text: "a2" }], "end_turn"));
  await rec({}, f.ctx);
  assertEquals(f.writes.filter((w) => w.spec === "step").map((w) => w.data.input), ["q1", "q2"]);
});

Deno.test("records made before fork detection: seen steps are rebuilt from the cursors once", async () => {
  const { dir, tdir } = await project();
  const parent = user("par-2", "q1") + asst("par-2", "g1", [{ type: "text", text: "a1" }], "end_turn");
  await Deno.writeTextFile(`${tdir}/par-2.jsonl`, parent);
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  delete (f.store.get("_global") as Record<string, unknown>).seenStarts; // an older _global
  await Deno.writeTextFile(`${tdir}/fork-2.jsonl`,
    parent.replaceAll('"sessionId":"par-2"', '"sessionId":"fork-2"') + user("fork-2", "q2") + asst("fork-2", "g2", [{ type: "text", text: "a2" }], "end_turn"));
  await rec({}, f.ctx);
  assertEquals(f.writes.filter((w) => w.spec === "step").map((w) => w.data.input), ["q1", "q2"]);
});

Deno.test("capped output is cut after anonymising (a cut never leaves a fragment of a path)", async () => {
  const { dir, tdir } = await project();
  const big = `${dir}/x `.repeat(400);
  await Deno.writeTextFile(`${tdir}/s-o2.jsonl`,
    user("s-o2", "ls") + asst("s-o2", "q1", [{ type: "tool_use", id: "tL", name: "Bash", input: { command: "ls" } }], "tool_use") +
      result("s-o2", "tL", big) + asst("s-o2", "q2", [{ type: "text", text: "ok" }], "end_turn"));
  const f = fakeContext(dir);
  (f.ctx.globalArgs as Record<string, unknown>).maxInlineChars = 101; // halves of 50: cuts inside a path
  await rec({}, f.ctx);
  const c = (f.store.get("step-0000")!.commands as { result: string }[])[0].result;
  const tail = dir.split("/").filter(Boolean).at(-1)!;
  assert(!c.includes(tail.slice(2)) && !c.includes("folders"), c);
});

Deno.test("crash in the late-subagent pass: the rerun keeps the subagent's commit", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-x1");
  const sd = `${tdir}/s-x1/subagents`;
  const full = await Deno.readTextFile(`${sd}/agent-ag1.jsonl`);
  await Deno.writeTextFile(`${sd}/agent-ag1.meta.json`, JSON.stringify({ toolUseId: "tA", finished: false }));
  await Deno.writeTextFile(`${sd}/agent-ag1.jsonl`, user("s-x1", "do sub"));
  await Deno.remove(`${dir}/a.R`); // the subagent has not written it yet
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  await Deno.writeTextFile(`${dir}/a.R`, "cat(1)\n");
  await Deno.writeTextFile(`${sd}/agent-ag1.jsonl`, full);
  await Deno.writeTextFile(`${sd}/agent-ag1.meta.json`, JSON.stringify({ toolUseId: "tA", finished: true }));
  const realWrite = f.ctx.writeResource;
  let crash = true;
  f.ctx.writeResource = (spec: string, name: string, data: unknown) => {
    if (crash && spec === "subagent") throw new Error("simulated crash after the commit");
    return realWrite(spec, name, data);
  };
  await rec({}, f.ctx).catch(() => {});
  crash = false;
  await rec({}, f.ctx);
  const sub = f.store.get("step-0000-ag1")!;
  assertEquals(sub.status, "complete");
  assert(typeof sub.commit === "string" && (sub.commit as string).length === 40, `commit: ${sub.commit}`);
});

Deno.test("explicit sessionId with no transcript file: logs and returns, no throw", async () => {
  const { dir } = await project();
  const f = fakeContext(dir);
  const logs: string[] = [];
  (f.ctx as { logger: unknown }).logger = { info: (m: string) => void logs.push(m) };
  const out = await rec({ sessionId: "no-such-session" }, f.ctx);
  assertEquals(out.dataHandles, []);
  assert(logs.some((l) => l.includes("no-such-session")), JSON.stringify(logs));
});

/** Hold the project's record lock as another recorder would (an OS file lock); close() releases it. */
async function holdLock(dir: string): Promise<Deno.FsFile> {
  const h = await Deno.open(`${dir}/.agent-home/record.lock`, { read: true, write: true, create: true });
  assert(await h.tryLock(true), "test could take the lock");
  return h;
}

/** Give every transcript entry in `text` the time `at` (tests that depend on real file times). */
const stamp = (text: string, at: Date) => text.replace(/"timestamp":"[^"]+"/g, `"timestamp":"${at.toISOString()}"`);

Deno.test("catch-up: a file a later step changed again is not pinned with the later content", async () => {
  const { dir, tdir } = await project();
  const t1 = new Date(Date.now() - 60_000), t2 = new Date();
  await Deno.writeTextFile(`${tdir}/s-b1.jsonl`,
    stamp(user("s-b1", "write fit.R") + asst("s-b1", "b1", [{ type: "tool_use", id: "tw", name: "Write", input: { file_path: `${dir}/fit.R`, content: "v1\n" } }], "tool_use") +
      result("s-b1", "tw", "ok") + asst("s-b1", "b2", [{ type: "text", text: "written" }], "end_turn"), t1) +
    stamp(user("s-b1", "change it") + asst("s-b1", "b3", [{ type: "tool_use", id: "te", name: "Edit", input: { file_path: `${dir}/fit.R`, old_string: "v1", new_string: "v2" } }], "tool_use") +
      result("s-b1", "te", "ok") + asst("s-b1", "b4", [{ type: "text", text: "changed" }], "end_turn"), t2));
  await Deno.writeTextFile(`${dir}/fit.R`, "v2\n"); // on disk now: step 2's version
  const f = fakeContext(dir);
  await rec({}, f.ctx); // one record catches up both steps
  const s0 = (f.store.get("step-0000")!.files as { path: string; committed: boolean; reason?: string; sha256: string }[]).find((x) => x.path === "fit.R")!;
  assertEquals([s0.committed, s0.reason, s0.sha256], [false, "changed-later", ""]);
  const s1 = (f.store.get("step-0001")!.files as { path: string; committed: boolean; sha256: string }[]).find((x) => x.path === "fit.R")!;
  assertEquals([s1.committed, s1.sha256.length], [true, 64]);
});

Deno.test("rapid catch-up: steps one second apart never pin the later step's version", async () => {
  const { dir, tdir } = await project();
  const t1 = new Date(Date.now() - 1_000), t2 = new Date();
  await Deno.writeTextFile(`${tdir}/s-r2.jsonl`,
    stamp(user("s-r2", "write fit.R") + asst("s-r2", "r1", [{ type: "tool_use", id: "tw2", name: "Write", input: { file_path: `${dir}/fit.R`, content: "v1\n" } }], "tool_use") +
      result("s-r2", "tw2", "ok") + asst("s-r2", "r2", [{ type: "text", text: "written" }], "end_turn"), t1) +
    stamp(user("s-r2", "change it") + asst("s-r2", "r3", [{ type: "tool_use", id: "te2", name: "Edit", input: { file_path: `${dir}/fit.R`, old_string: "v1", new_string: "v2" } }], "tool_use") +
      result("s-r2", "te2", "ok") + asst("s-r2", "r4", [{ type: "text", text: "changed" }], "end_turn"), t2));
  await Deno.writeTextFile(`${dir}/fit.R`, "v2\n"); // within the 2 s margin of step 1's end
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const s0 = (f.store.get("step-0000")!.files as { path: string; committed: boolean; reason?: string; sha256: string }[]).find((x) => x.path === "fit.R")!;
  assertEquals([s0.committed, s0.reason, s0.sha256], [false, "changed-later", ""]);
  const s1 = f.store.get("step-0001")!;
  assert(typeof s1.commit === "string", "step 2 has its commit");
  const f1 = (s1.files as { path: string; committed: boolean }[]).find((x) => x.path === "fit.R")!;
  assertEquals(f1.committed, true);
});

Deno.test("rapid turns of a late-recorded subagent never pin a later turn's version", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-r3");
  const sd = `${tdir}/s-r3/subagents`;
  await Deno.writeTextFile(`${sd}/agent-ag1.meta.json`, JSON.stringify({ toolUseId: "tA", finished: false }));
  await Deno.writeTextFile(`${sd}/agent-ag1.jsonl`, user("s-r3", "do sub")); // running at the first record
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  // it finishes with two turns one second apart: turn 1 writes fit.R, turn 2 (after a teammate message) edits it
  const t1 = new Date(Date.now() - 1_000), t2 = new Date();
  await Deno.writeTextFile(`${sd}/agent-ag1.jsonl`,
    stamp(user("s-r3", "do sub") + asst("s-r3", "u1", [{ type: "tool_use", id: "tu1", name: "Write", input: { file_path: `${dir}/fit.R`, content: "v1\n" } }], "tool_use") +
      result("s-r3", "tu1", "ok") + asst("s-r3", "u2", [{ type: "text", text: "wrote" }], "end_turn"), t1) +
    stamp(user("s-r3", "<teammate-message>change it</teammate-message>") + asst("s-r3", "u3", [{ type: "tool_use", id: "tu2", name: "Edit", input: { file_path: `${dir}/fit.R`, old_string: "v1", new_string: "v2" } }], "tool_use") +
      result("s-r3", "tu2", "ok") + asst("s-r3", "u4", [{ type: "text", text: "changed" }], "end_turn"), t2));
  await Deno.writeTextFile(`${sd}/agent-ag1.meta.json`, JSON.stringify({ toolUseId: "tA", finished: true }));
  await Deno.writeTextFile(`${dir}/fit.R`, "v2\n");
  await rec({}, f.ctx);
  const first = (f.store.get("step-0000-ag1")!.files as { path: string; committed: boolean; reason?: string }[]).find((x) => x.path === "fit.R")!;
  assertEquals([first.committed, first.reason], [false, "changed-later"]);
  const second = f.store.get("step-0000-ag1-1")!;
  assert((second.files as { path: string; committed: boolean }[]).some((x) => x.path === "fit.R" && x.committed), "the later turn pins it");
});

Deno.test("crash after the commit, before the step write: the retry rebuilds files from the commit", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${dir}/out.csv`, "x,y\n1,2\n"); // written by the step's command
  await Deno.writeTextFile(`${tdir}/s-m1.jsonl`,
    user("s-m1", "make it") + asst("s-m1", "m1", [{ type: "tool_use", id: "tm", name: "Bash", input: { command: "Rscript make.R" } }], "tool_use") +
      result("s-m1", "tm", "done") + asst("s-m1", "m2", [{ type: "text", text: "made" }], "end_turn"));
  const f = fakeContext(dir);
  const realWrite = f.ctx.writeResource;
  let crash = true;
  f.ctx.writeResource = (spec: string, name: string, data: unknown) => {
    if (crash && spec === "step") throw new Error("datastore down");
    return realWrite(spec, name, data);
  };
  await rec({}, f.ctx).catch(() => {});
  crash = false;
  await rec({}, f.ctx);
  const s = f.store.get("step-0000")!;
  assert(typeof s.commit === "string", "commit recovered");
  const files = s.files as { path: string; committed: boolean; sha256: string }[];
  assertEquals(files.map((x) => [x.path, x.committed, x.sha256.length]), [["out.csv", true, 64]]);
});

Deno.test("run metadata goes to its own session's step, not to the newest one", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${tdir}/askA.jsonl`, user("askA", "ask turn") + asst("askA", "r1", [{ type: "text", text: "a" }], "end_turn"));
  const old = new Date(Date.now() - 60_000);
  await Deno.utime(`${tdir}/askA.jsonl`, old, old); // the interactive session was written later
  await Deno.writeTextFile(`${tdir}/liveB.jsonl`, user("liveB", "interactive") + asst("liveB", "r2", [{ type: "text", text: "b" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({ run: { sessionId: "askA", exitCode: 0, usage: { costUsd: 1.23 } } }, f.ctx);
  const byInput = (i: string) => [...f.store.values()].find((v) => v.input === i)!;
  assertEquals((byInput("ask turn").run as { costUsd: number }).costUsd, 1.23);
  assertEquals(byInput("interactive").run, undefined);
});

Deno.test("run metadata for a step recorded by an earlier call is still attached", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${tdir}/askC.jsonl`, user("askC", "q") + asst("askC", "r3", [{ type: "text", text: "a" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({}, f.ctx); // e.g. an overlapping record took the step first
  const out = await rec({ run: { sessionId: "askC", exitCode: 0, usage: { costUsd: 0.5 } } }, f.ctx);
  assertEquals((f.store.get("step-0000")!.run as { costUsd: number }).costUsd, 0.5);
  assertEquals((out.dataHandles as { name: string }[]).filter((h) => h.name === "step-0000").length, 1);
});

Deno.test("files the step only read are fingerprinted as inputs", async () => {
  const { dir, tdir } = await project();
  await Deno.mkdir(`${dir}/data`);
  await Deno.writeTextFile(`${dir}/data/input.csv`, "x\n1\n2\n");
  await Deno.writeTextFile(`${dir}/fit.R`, "d <- read.csv(commandArgs(TRUE)[1])\n");
  const old = new Date(Date.now() - 3_600_000);
  for (const p of ["data/input.csv", "fit.R"]) await Deno.utime(`${dir}/${p}`, old, old);
  await Deno.writeTextFile(`${tdir}/s-i1.jsonl`,
    user("s-i1", "fit it") +
      asst("s-i1", "i1", [{ type: "tool_use", id: "tr", name: "Read", input: { file_path: `${dir}/data/input.csv` } }, { type: "tool_use", id: "tb", name: "Bash", input: { command: "Rscript fit.R data/input.csv /etc/hosts --verbose" } }], "tool_use") +
      result("s-i1", "tr", "x\n1\n2") + result("s-i1", "tb", "fitted") + asst("s-i1", "i2", [{ type: "text", text: "done" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const inputs = f.store.get("step-0000")!.inputs as { path: string; via: string; sha256: string }[];
  assertEquals(inputs.map((i) => [i.path, i.via, i.sha256.length]).sort(), [["data/input.csv", "read", 64], ["fit.R", "argument", 64]]);
});

Deno.test("a failing commit is reported on the step; recording goes on", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-k9");
  await Deno.writeTextFile(`${dir}/.git/index.lock`, "");
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const s = f.store.get("step-0000")!;
  assertEquals(s.commit, null);
  assert(typeof s.commitError === "string" && (s.commitError as string).length > 0);
  assert((s.files as { committed: boolean }[]).every((x) => !x.committed), "nothing claims to be committed");
  await Deno.remove(`${dir}/.git/index.lock`);
});

Deno.test("a subagent's saved large output is read from the main session's tool-results/", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-t1");
  await Deno.mkdir(`${tdir}/s-t1/tool-results`, { recursive: true }); // real layout: root session folder
  await Deno.writeTextFile(`${tdir}/s-t1/tool-results/big.txt`, "THE FULL SUBAGENT OUTPUT");
  const wrapped = `<persisted-output>\nOutput too large (90KB). Full output saved to: ${tdir}/s-t1/tool-results/big.txt\n\nPreview (first 2KB):\nTHE FULL…\n</persisted-output>`;
  await Deno.writeTextFile(`${tdir}/s-t1/subagents/agent-ag1.jsonl`,
    user("s-t1", "do sub") + asst("s-t1", "x1", [{ type: "tool_use", id: "tX", name: "Bash", input: { command: "big-report" } }], "tool_use") +
      result("s-t1", "tX", wrapped) + asst("s-t1", "x2", [{ type: "text", text: "sub done" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const cmd = (f.store.get("step-0000-ag1")!.commands as { result: string }[])[0];
  assertEquals(cmd.result, "THE FULL SUBAGENT OUTPUT");
});

Deno.test("a background command's output is committed by the step its completion notification starts", async () => {
  const { dir, tdir } = await project();
  const t0 = new Date(Date.now() - 30_000);
  const started = stamp(
    user("s-bg", "fit in the background") +
      asst("s-bg", "g1", [{ type: "tool_use", id: "tBg", name: "Bash", input: { command: "Rscript fit.R > results.csv", run_in_background: true } }], "tool_use") +
      result("s-bg", "tBg", "Command running in background with ID: be0byubpw") +
      asst("s-bg", "g2", [{ type: "text", text: "started" }], "end_turn"),
    t0,
  );
  await Deno.writeTextFile(`${dir}/results.csv`, "slope\n2.5\n"); // written while the job ran, after its call returned
  const notified = L({ uuid: "n-bg", parentUuid: null, type: "user", sessionId: "s-bg", timestamp: new Date().toISOString(), origin: { kind: "task-notification" },
    message: { role: "user", content: "<task-notification>\n<task-id>be0byubpw</task-id>\n<tool-use-id>tBg</tool-use-id>\n<status>completed</status>\n</task-notification>" } }) +
    asst("s-bg", "g3", [{ type: "text", text: "fit done" }], "end_turn");
  await Deno.writeTextFile(`${tdir}/s-bg.jsonl`, started + notified);
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const s1 = f.store.get("step-0001")!;
  assertEquals(s1.trigger, "notification");
  const files = (s1.files as { path: string; committed: boolean }[]).map((x) => [x.path, x.committed]);
  assertEquals(files, [["results.csv", true]]);
});

Deno.test("a subagent's own subagents are recorded too, and their files committed with the step", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-n1");
  const sd = `${tdir}/s-n1/subagents`;
  // ag1 launches a nested subagent n1 (flat layout: all subagent transcripts of a session sit together)
  await Deno.writeTextFile(`${sd}/agent-ag1.jsonl`,
    user("s-n1", "do sub") + asst("s-n1", "y1", [{ type: "tool_use", id: "tN", name: "Agent", input: { description: "nested", prompt: "go deeper" } }], "tool_use") +
      result("s-n1", "tN", "nested done") + asst("s-n1", "y2", [{ type: "text", text: "sub done" }], "end_turn"));
  await Deno.writeTextFile(`${sd}/agent-n1.meta.json`, JSON.stringify({ toolUseId: "tN", finished: true }));
  await Deno.writeTextFile(`${dir}/nested.R`, "cat(2)\n");
  await Deno.writeTextFile(`${sd}/agent-n1.jsonl`,
    user("s-n1", "go deeper") + asst("s-n1", "z1", [{ type: "tool_use", id: "tNW", name: "Write", input: { file_path: `${dir}/nested.R`, content: "cat(2)\n" } }], "tool_use") +
      result("s-n1", "tNW", "ok") + asst("s-n1", "z2", [{ type: "text", text: "nested done" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const nested = f.store.get("step-0000-ag1-n1")!;
  assertEquals([nested.parentStep, nested.parentSubagent, nested.output], ["step-0000", "step-0000-ag1", "nested done"]);
  const step = f.store.get("step-0000")!;
  assert((step.subagents as string[]).includes("step-0000-ag1-n1"));
  assert((step.files as { path: string; committed: boolean }[]).some((x) => x.path === "nested.R" && x.committed), "nested file committed");
});

Deno.test("a subagent that finishes late still gets its own nested subagents recorded and committed", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-n2");
  const sd = `${tdir}/s-n2/subagents`;
  await Deno.writeTextFile(`${sd}/agent-ag1.meta.json`, JSON.stringify({ toolUseId: "tA", finished: false }));
  await Deno.writeTextFile(`${sd}/agent-ag1.jsonl`, user("s-n2", "do sub")); // still running at the first record
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0000-ag1")!.status, "incomplete");
  // ag1 finishes later, having launched a nested subagent n2 that wrote nested.R
  await Deno.writeTextFile(`${sd}/agent-ag1.jsonl`,
    user("s-n2", "do sub") + asst("s-n2", "w1", [{ type: "tool_use", id: "tN2", name: "Agent", input: { description: "nested", prompt: "go deeper" } }], "tool_use") +
      result("s-n2", "tN2", "nested done") + asst("s-n2", "w2", [{ type: "text", text: "sub done" }], "end_turn"));
  await Deno.writeTextFile(`${sd}/agent-ag1.meta.json`, JSON.stringify({ toolUseId: "tA", finished: true }));
  await Deno.writeTextFile(`${dir}/nested.R`, "cat(3)\n");
  await Deno.writeTextFile(`${sd}/agent-n2.meta.json`, JSON.stringify({ toolUseId: "tN2", finished: true }));
  await Deno.writeTextFile(`${sd}/agent-n2.jsonl`,
    user("s-n2", "go deeper") + asst("s-n2", "v1", [{ type: "tool_use", id: "tW2", name: "Write", input: { file_path: `${dir}/nested.R`, content: "cat(3)\n" } }], "tool_use") +
      result("s-n2", "tW2", "ok") + asst("s-n2", "v2", [{ type: "text", text: "nested done" }], "end_turn"));
  await rec({}, f.ctx);
  const nested = f.store.get("step-0000-ag1-n2")!;
  assertEquals([nested.parentStep, nested.parentSubagent, nested.output], ["step-0000", "step-0000-ag1", "nested done"]);
  const late = f.store.get("step-0000-ag1")!;
  assert((late.files as { path: string; committed: boolean }[]).some((x) => x.path === "nested.R" && x.committed), "nested file committed with the late turn");
});

// ---- anonymisation (records and exported transcripts) ----
type ExecAny = (a: Record<string, unknown>, c: unknown) => Promise<{ dataHandles: unknown[] }>;
const methods = (model as unknown as { methods: Record<string, { execute: ExecAny }> }).methods;

async function pathyStep(dir: string, tdir: string, sid: string) {
  const t = user(sid, `look at ${dir}/a.R`) +
    asst(sid, "p1", [{ type: "tool_use", id: "tP", name: "Bash", input: { command: `ls -la ${dir} /Users/zed/x` } }], "tool_use") +
    result(sid, "tP", `-rw-r--r-- 1 zed staff 7 ${dir}/a.R`) +
    asst(sid, "p2", [{ type: "text", text: `done in ${dir}` }], "end_turn");
  await Deno.writeTextFile(`${tdir}/${sid}.jsonl`, t);
}

Deno.test("record anonymises paths in step and environment records (default on)", async () => {
  const { dir, tdir } = await project();
  await pathyStep(dir, tdir, "s-a1");
  await Deno.writeTextFile(`${tdir}/s-a1.jsonl`,
    user("s-a1", "r") + asst("s-a1", "p3", [{ type: "tool_use", id: "tR", name: "Bash", input: { command: "Rscript a.R" } }], "tool_use") + result("s-a1", "tR", "1") + asst("s-a1", "p4", [{ type: "text", text: "ok" }], "end_turn"),
    { append: true });
  const f = fakeContext(dir);
  (f.ctx.envSnapshot as unknown as { r: unknown }).r = () =>
    Promise.resolve({ status: "ok", language: "R", interpreter: "Rscript", version: "4", path: `${dir}/renv/R`, packages: [], packagesHash: "c".repeat(64) });
  await rec({}, f.ctx);
  const s = f.store.get("step-0000")!;
  assertEquals(s.input, "look at <project>/a.R");
  assertEquals(s.output, "done in <project>");
  const c = (s.commands as { command: string; result: string }[])[0];
  assertEquals(c.command, "ls -la <project> /Users/<user>/x");
  assert(c.result.endsWith("<project>/a.R"), c.result);
  assert(!JSON.stringify(s).includes(dir), "no absolute project path left in the step");
  const envRec = f.writes.find((w) => w.spec === "environment")!;
  assertEquals(envRec.data.path, "<project>/renv/R");
});

Deno.test("record keeps paths when anonymise is false", async () => {
  const { dir, tdir } = await project();
  await pathyStep(dir, tdir, "s-a2");
  const f = fakeContext(dir);
  (f.ctx.globalArgs as Record<string, unknown>).anonymise = false;
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0000")!.input, `look at ${dir}/a.R`);
});

Deno.test("subagent records are anonymised too", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-a3");
  await Deno.writeTextFile(`${tdir}/s-a3/subagents/agent-ag1.jsonl`,
    user("s-a3", `do sub in ${dir}`) + asst("s-a3", "s9", [{ type: "text", text: "sub done" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0000-ag1")!.input, "do sub in <project>");
});

Deno.test("exportTranscripts writes anonymised copies; originals untouched", async () => {
  const { dir, tdir } = await project();
  await oneStepWithSubagent(dir, tdir, "s-a4");
  await pathyStep(dir, tdir, "s-a5");
  const before = await Deno.readTextFile(`${tdir}/s-a5.jsonl`);
  const out = `${dir}/pub`;
  const f = fakeContext(dir);
  assertEquals(typeof methods.exportTranscripts?.execute, "function");
  await methods.exportTranscripts.execute({ outDir: out }, f.ctx);
  assertEquals(await Deno.readTextFile(`${tdir}/s-a5.jsonl`), before, "original unchanged");
  const copy = await Deno.readTextFile(`${out}/s-a5.jsonl`);
  assert(!copy.includes(dir) && copy.includes("<project>/a.R") && copy.includes("/Users/<user>/x"), copy);
  for (const l of copy.trim().split("\n")) JSON.parse(l); // still valid JSONL
  assert((await Deno.stat(`${out}/s-a4/subagents/agent-ag1.jsonl`)).isFile, "subagent transcripts exported");
  assert((await Deno.stat(`${out}/s-a4/subagents/agent-ag1.meta.json`)).isFile);
});

Deno.test("the project's git user name is masked (Claude's git-status context names it)", async () => {
  const { dir, tdir } = await project();
  await new Deno.Command("git", { args: ["config", "user.name", "zelda-q"], cwd: dir }).output();
  await Deno.writeTextFile(`${tdir}/s-a6.jsonl`, user("s-a6", "Git user: zelda-q\nStatus: clean") + asst("s-a6", "z1", [{ type: "text", text: "ok" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  assertEquals(f.store.get("step-0000")!.input, "Git user: <user>\nStatus: clean");
  await methods.exportTranscripts.execute({ outDir: `${dir}/pub` }, f.ctx);
  assert(!(await Deno.readTextFile(`${dir}/pub/s-a6.jsonl`)).includes("zelda-q"));
});

// Two background subagents launched by one step, both still running at the first record (pilot 2).
async function twoRunningSubagents(dir: string, tdir: string, sid: string) {
  await Deno.writeTextFile(`${tdir}/${sid}.jsonl`,
    user(sid, "launch A and B") +
      asst(sid, "p1", [{ type: "tool_use", id: "tA", name: "Agent", input: { description: "A", prompt: "python check" } }, { type: "tool_use", id: "tB", name: "Agent", input: { description: "B", prompt: "R check" } }], "tool_use") +
      result(sid, "tA", "launched") + result(sid, "tB", "launched") + asst(sid, "p2", [{ type: "text", text: "launched both" }], "end_turn"));
  const sd = `${tdir}/${sid}/subagents`;
  await Deno.mkdir(sd, { recursive: true });
  for (const [ag, tu] of [["agA", "tA"], ["agB", "tB"]]) {
    await Deno.writeTextFile(`${sd}/agent-${ag}.meta.json`, JSON.stringify({ toolUseId: tu, finished: false }));
    await Deno.writeTextFile(`${sd}/agent-${ag}.jsonl`, user(sid, "start"));
  }
  return sd;
}
/** A subagent turn: an explicit Write, then one shell command; running = the command has no result yet. */
async function subTurn(sd: string, sid: string, ag: string, file: string, cmd: string, running: boolean, at?: Date) {
  const id = `${ag}-`;
  let t = user(sid, "start") +
    asst(sid, `${id}1`, [{ type: "tool_use", id: `${id}w`, name: "Write", input: { file_path: file, content: "x\n" } }], "tool_use") + result(sid, `${id}w`, "written") +
    asst(sid, `${id}2`, [{ type: "tool_use", id: `${id}c`, name: "Bash", input: { command: cmd } }], "tool_use");
  if (!running) t += result(sid, `${id}c`, "ok") + asst(sid, `${id}3`, [{ type: "text", text: `${ag} done` }], "end_turn");
  await Deno.writeTextFile(`${sd}/agent-${ag}.jsonl`, at ? stamp(t, at) : t);
  const meta = JSON.parse(await Deno.readTextFile(`${sd}/agent-${ag}.meta.json`));
  await Deno.writeTextFile(`${sd}/agent-${ag}.meta.json`, JSON.stringify({ ...meta, finished: !running }));
}
const commitFiles = async (dir: string, sha: unknown) =>
  sha ? new TextDecoder().decode((await new Deno.Command("git", { args: ["show", "--name-only", "--format=", String(sha)], cwd: dir }).output()).stdout).trim().split("\n").filter(Boolean) : [];
type F = { path: string; committed: boolean; reason?: string };

for (const order of ["A first", "B first"] as const) {
  Deno.test(`a file a sibling subagent wrote explicitly is never claimed by an overlapping command window (${order})`, async () => {
    const { dir, tdir } = await project();
    const sid = `s-sib-${order[0]}`;
    const sd = await twoRunningSubagents(dir, tdir, sid);
    const f = fakeContext(dir);
    await rec({}, f.ctx); // both running: placeholders
    await Deno.writeTextFile(`${dir}/check_python.py`, "x\n");
    await Deno.writeTextFile(`${dir}/check.R`, "x\n"); // B's explicit write, inside A's command window
    const [first, second] = order === "A first" ? ["agA", "agB"] : ["agB", "agA"];
    const spec = (ag: string) => ag === "agA" ? [`${dir}/check_python.py`, "python3 check_python.py"] : [`${dir}/check.R`, "Rscript check.R"];
    await subTurn(sd, sid, first, spec(first)[0], spec(first)[1], false);
    await subTurn(sd, sid, second, spec(second)[0], spec(second)[1], true); // still running
    await rec({}, f.ctx);
    await subTurn(sd, sid, second, spec(second)[0], spec(second)[1], false);
    await rec({}, f.ctx);
    const a = f.store.get("step-0000-agA")!, b = f.store.get("step-0000-agB")!;
    assertEquals(await commitFiles(dir, a.commit), ["check_python.py"], "A's commit holds only A's file");
    assertEquals(await commitFiles(dir, b.commit), ["check.R"], "B's commit holds B's file");
    assert(!(a.files as F[]).some((x) => x.path === "check.R" && x.committed), "A does not claim check.R");
  });

  Deno.test(`shell output inside two siblings' command windows stays unattributed (${order})`, async () => {
    const { dir, tdir } = await project();
    const sid = `s-amb-${order[0]}`;
    const sd = await twoRunningSubagents(dir, tdir, sid);
    const f = fakeContext(dir);
    await rec({}, f.ctx);
    await Deno.writeTextFile(`${dir}/a.py`, "x\n");
    await Deno.writeTextFile(`${dir}/b.R`, "x\n");
    await Deno.writeTextFile(`${dir}/shared.csv`, "1\n"); // written by a shell command; both commands were running
    const [first, second] = order === "A first" ? ["agA", "agB"] : ["agB", "agA"];
    const spec = (ag: string) => ag === "agA" ? [`${dir}/a.py`, "python3 a.py"] : [`${dir}/b.R`, "Rscript b.R"];
    await subTurn(sd, sid, first, spec(first)[0], spec(first)[1], false);
    await subTurn(sd, sid, second, spec(second)[0], spec(second)[1], true);
    await rec({}, f.ctx);
    await subTurn(sd, sid, second, spec(second)[0], spec(second)[1], false);
    await rec({}, f.ctx);
    for (const ag of ["agA", "agB"]) {
      const r = f.store.get(`step-0000-${ag}`)!;
      const shared = (r.files as F[]).find((x) => x.path === "shared.csv");
      assertEquals([shared?.committed, shared?.reason], [false, "ambiguous"], `${ag}: shared.csv uncertain`);
      assert(!(await commitFiles(dir, r.commit)).includes("shared.csv"), `${ag}'s commit does not hold shared.csv`);
    }
  });
}

Deno.test("shell output inside only one subagent's command window is still committed with that subagent", async () => {
  const { dir, tdir } = await project();
  const sd = await twoRunningSubagents(dir, tdir, "s-one");
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const twoMinAgo = new Date(Date.now() - 120_000); // B ran two minutes ago
  await Deno.writeTextFile(`${dir}/b.R`, "x\n");
  await Deno.utime(`${dir}/b.R`, twoMinAgo, twoMinAgo);
  await subTurn(sd, "s-one", "agB", `${dir}/b.R`, "Rscript b.R", false, twoMinAgo);
  await Deno.writeTextFile(`${dir}/a.py`, "x\n");
  await Deno.writeTextFile(`${dir}/out_a.csv`, "1\n"); // written by A's command
  await subTurn(sd, "s-one", "agA", `${dir}/a.py`, "python3 a.py", false);
  await rec({}, f.ctx);
  assertEquals((await commitFiles(dir, f.store.get("step-0000-agA")!.commit)).sort(), ["a.py", "out_a.csv"]);
});

Deno.test("a sibling's long-running command keeps its window open though its transcript is unchanged", async () => {
  const { dir, tdir } = await project();
  const sd = await twoRunningSubagents(dir, tdir, "s-open");
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const minuteAgo = new Date(Date.now() - 60_000);
  await Deno.writeTextFile(`${dir}/b.R`, "x\n");
  await Deno.utime(`${dir}/b.R`, minuteAgo, minuteAgo);
  await subTurn(sd, "s-open", "agB", `${dir}/b.R`, "Rscript slow.R", true, minuteAgo); // B started a minute ago, still running
  await Deno.utime(`${sd}/agent-agB.jsonl`, minuteAgo, minuteAgo); // and wrote nothing since
  await Deno.writeTextFile(`${dir}/a.py`, "x\n");
  await Deno.writeTextFile(`${dir}/shared.csv`, "1\n"); // during B's open window and A's command
  await subTurn(sd, "s-open", "agA", `${dir}/a.py`, "python3 a.py", false);
  await rec({}, f.ctx);
  const a = f.store.get("step-0000-agA")!;
  const shared = (a.files as F[]).find((x) => x.path === "shared.csv");
  assertEquals([shared?.committed, shared?.reason], [false, "ambiguous"]);
  assertEquals(await commitFiles(dir, a.commit), ["a.py"]);
});

/** The main session, after launching agA (still running), starts a new turn: an explicit Write, then a shell command. */
async function mainTurnRunning(tdir: string, sid: string, file: string) {
  await Deno.writeTextFile(`${tdir}/${sid}.jsonl`,
    user(sid, "meanwhile, main work") +
      asst(sid, "mm1", [{ type: "tool_use", id: "mw", name: "Write", input: { file_path: file, content: "m\n" } }], "tool_use") + result(sid, "mw", "written") +
      asst(sid, "mm2", [{ type: "tool_use", id: "mc", name: "Bash", input: { command: "python3 main.py" } }], "tool_use"),
    { append: true });
}
/** ... and its command and turn finish (the transcript only grows). */
const mainTurnFinishes = (tdir: string, sid: string) =>
  Deno.writeTextFile(`${tdir}/${sid}.jsonl`, result(sid, "mc", "ok") + asst(sid, "mm3", [{ type: "text", text: "main done" }], "end_turn"), { append: true });

Deno.test("a subagent never claims a file the main session wrote explicitly; the main step commits it", async () => {
  const { dir, tdir } = await project();
  const sd = await twoRunningSubagents(dir, tdir, "s-main");
  const f = fakeContext(dir);
  await rec({}, f.ctx); // step-0000 (launch), agA and agB running
  await Deno.writeTextFile(`${dir}/main.txt`, "m\n"); // the main session's explicit write
  await mainTurnRunning(tdir, "s-main", `${dir}/main.txt`);
  await Deno.writeTextFile(`${dir}/a.py`, "x\n");
  await subTurn(sd, "s-main", "agA", `${dir}/a.py`, "python3 a.py", false); // A's command window covers main.txt
  await rec({}, f.ctx);
  const a = f.store.get("step-0000-agA")!;
  assertEquals(await commitFiles(dir, a.commit), ["a.py"], "A does not take main.txt");
  await mainTurnFinishes(tdir, "s-main");
  await rec({}, f.ctx);
  assert((await commitFiles(dir, f.store.get("step-0001")!.commit)).includes("main.txt"), "the main step commits main.txt");
});

Deno.test("shell output while a main-session command and a subagent command both ran stays unattributed", async () => {
  const { dir, tdir } = await project();
  const sd = await twoRunningSubagents(dir, tdir, "s-mamb");
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  await Deno.writeTextFile(`${dir}/main.txt`, "m\n");
  await mainTurnRunning(tdir, "s-mamb", `${dir}/main.txt`); // main's command now running
  await Deno.writeTextFile(`${dir}/a.py`, "x\n");
  await Deno.writeTextFile(`${dir}/shared.csv`, "1\n");
  await subTurn(sd, "s-mamb", "agA", `${dir}/a.py`, "python3 a.py", false);
  await rec({}, f.ctx);
  await mainTurnFinishes(tdir, "s-mamb");
  await rec({}, f.ctx);
  for (const name of ["step-0000-agA", "step-0001"]) {
    const r = f.store.get(name)!;
    const shared = (r.files as F[]).find((x) => x.path === "shared.csv");
    assertEquals([shared?.committed, shared?.reason], [false, "ambiguous"], name);
    assert(!(await commitFiles(dir, r.commit)).includes("shared.csv"), `${name} does not commit shared.csv`);
  }
});

for (const idle of [true, false]) {
  Deno.test(`a dead session's unanswered command does not block later commits (transcript ${idle ? "idle" : "recently copied"})`, async () => {
    const { dir, tdir } = await project();
    const hourAgo = new Date(Date.now() - 3_600_000);
    await Deno.writeTextFile(`${tdir}/s-dead.jsonl`, stamp(user("s-dead", "long job") +
      asst("s-dead", "d1", [{ type: "tool_use", id: "dB", name: "Bash", input: { command: "python3 forever.py" } }], "tool_use"), hourAgo));
    if (idle) await Deno.utime(`${tdir}/s-dead.jsonl`, hourAgo, hourAgo);
    await Deno.writeTextFile(`${dir}/out.csv`, "1\n");
    await Deno.writeTextFile(`${tdir}/s-live.jsonl`, user("s-live", "generate") +
      asst("s-live", "l1", [{ type: "tool_use", id: "lB", name: "Bash", input: { command: "python3 gen.py" } }], "tool_use") +
      result("s-live", "lB", "ok") + asst("s-live", "l2", [{ type: "text", text: "done" }], "end_turn"));
    const f = fakeContext(dir);
    await rec({}, f.ctx);
    const live = [...f.store.values()].find((r) => r.input === "generate")!;
    assertEquals(await commitFiles(dir, live.commit), ["out.csv"]);
  });
}

Deno.test("an abandoned or copied old Write in another transcript does not own a file this step changed", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${dir}/cfg.py`, "a\n");
  await new Deno.Command("git", { args: ["add", "cfg.py"], cwd: dir }).output();
  await new Deno.Command("git", { args: ["commit", "-qm", "base"], cwd: dir }).output();
  const hourAgo = new Date(Date.now() - 3_600_000);
  await Deno.writeTextFile(`${tdir}/s-old.jsonl`, stamp(user("s-old", "configure") + // fork-like: a new file holding old history
    asst("s-old", "o1", [{ type: "tool_use", id: "oW", name: "Write", input: { file_path: `${dir}/cfg.py`, content: "a\n" } }], "tool_use") + result("s-old", "oW", "ok") +
    asst("s-old", "o2", [{ type: "tool_use", id: "oB", name: "Bash", input: { command: "sleep 1" } }], "tool_use"), hourAgo));
  await Deno.writeTextFile(`${dir}/cfg.py`, "b\n"); // this step's sed -i
  await Deno.writeTextFile(`${tdir}/s-now.jsonl`, user("s-now", "reformat") +
    asst("s-now", "n1", [{ type: "tool_use", id: "nB", name: "Bash", input: { command: "sed -i s/a/b/ cfg.py" } }], "tool_use") +
    result("s-now", "nB", "ok") + asst("s-now", "n2", [{ type: "text", text: "done" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const step = [...f.store.values()].find((r) => r.input === "reformat")!;
  assertEquals(await commitFiles(dir, step.commit), ["cfg.py"]);
});

Deno.test("a notification step's background window does not claim a file another session is writing", async () => {
  const { dir, tdir } = await project();
  const t0 = new Date(Date.now() - 30_000);
  await Deno.writeTextFile(`${tdir}/s-bg2.jsonl`, stamp(user("s-bg2", "fit in the background") +
    asst("s-bg2", "g1", [{ type: "tool_use", id: "tBg2", name: "Bash", input: { command: "Rscript fit.R > results.csv", run_in_background: true } }], "tool_use") +
    result("s-bg2", "tBg2", "Command running in background with ID: bg2") + asst("s-bg2", "g2", [{ type: "text", text: "started" }], "end_turn"), t0));
  const f = fakeContext(dir);
  await rec({}, f.ctx); // step-0000 starts the job
  await Deno.writeTextFile(`${dir}/results.csv`, "slope\n2.5\n");
  await Deno.writeTextFile(`${dir}/check.R`, "x\n"); // another session's explicit Write, while the job ran
  await Deno.writeTextFile(`${tdir}/s-other.jsonl`, user("s-other", "write check") +
    asst("s-other", "w1", [{ type: "tool_use", id: "oW2", name: "Write", input: { file_path: `${dir}/check.R`, content: "x\n" } }], "tool_use") + result("s-other", "oW2", "ok") +
    asst("s-other", "w2", [{ type: "tool_use", id: "oB2", name: "Bash", input: { command: "Rscript check.R" } }], "tool_use")); // still running
  await Deno.writeTextFile(`${tdir}/s-bg2.jsonl`, L({ uuid: "n-bg2", parentUuid: null, type: "user", sessionId: "s-bg2", timestamp: new Date().toISOString(), origin: { kind: "task-notification" },
    message: { role: "user", content: "<task-notification>\n<task-id>bg2</task-id>\n<tool-use-id>tBg2</tool-use-id>\n<status>completed</status>\n</task-notification>" } }) +
    asst("s-bg2", "g3", [{ type: "text", text: "fit done" }], "end_turn"), { append: true });
  await rec({}, f.ctx);
  const s1 = [...f.store.values()].find((r) => r.trigger === "notification")!;
  const files = await commitFiles(dir, s1.commit);
  assert(!files.includes("check.R"), `notification step took check.R: ${files}`);
});

Deno.test("a fork's copy of a step not yet recorded does not make that step's own command look concurrent", async () => {
  const { dir, tdir } = await project();
  await Deno.writeTextFile(`${dir}/out.csv`, "1\n"); // written by gen.py
  const parent = user("par-2", "generate") +
    asst("par-2", "g1", [{ type: "tool_use", id: "gB", name: "Bash", input: { command: "python3 gen.py" } }], "tool_use") +
    result("par-2", "gB", "ok") + asst("par-2", "g2", [{ type: "text", text: "done" }], "end_turn");
  await Deno.writeTextFile(`${tdir}/par-2.jsonl`, parent); // not recorded yet (the hook skipped)
  await Deno.writeTextFile(`${tdir}/fork-2.jsonl`, parent.replaceAll('"sessionId":"par-2"', '"sessionId":"fork-2"') +
    user("fork-2", "forked question") + asst("fork-2", "f2", [{ type: "text", text: "forked answer" }], "end_turn"));
  const f = fakeContext(dir);
  await rec({}, f.ctx);
  const step = [...f.store.values()].find((r) => r.input === "generate")!;
  assertEquals(await commitFiles(dir, step.commit), ["out.csv"]);
});
