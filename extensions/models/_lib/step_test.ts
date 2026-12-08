import { assert, assertEquals } from "jsr:@std/assert@1";
import { type Entry, toEntry } from "./transcript.ts";
import { activityOf, buildSteps } from "./step.ts";

let n = 0;
const ent = (raw: Record<string, unknown>): Entry => {
  const uuid = `u${n++}`;
  const r: Record<string, unknown> = { uuid, parentUuid: null, timestamp: new Date(Date.UTC(2026, 11, 6, 10, 0, n)).toISOString(), ...raw };
  return toEntry(r); // the same mapping the real reader uses
};
const prompt = (text: string) => ent({ type: "user", message: { role: "user", content: text } });
const asst = (id: string, blocks: unknown[], stop: string, usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 }) =>
  blocks.map((b) => ent({ type: "assistant", message: { id, role: "assistant", model: "claude-haiku-5-5", content: [b], stop_reason: stop, usage } }));
const result = (id: string, text: string, isError = false) =>
  ent({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] }, toolUseResult: { stdout: text } });

Deno.test("one step with Bash and Write", async () => {
  const es = [
    prompt("compute the mean"),
    ...asst("m1", [{ type: "tool_use", id: "t1", name: "Write", input: { file_path: "/p/a.R", content: "x" } }, { type: "tool_use", id: "t2", name: "Bash", input: { command: "Rscript a.R" } }], "tool_use"),
    result("t1", "written"),
    result("t2", "[1] 3.5"),
    ...asst("m2", [{ type: "text", text: "The mean is 3.5" }], "end_turn"),
  ];
  const [s] = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(s.input, "compute the mean");
  assertEquals(s.output, "The mean is 3.5");
  assertEquals(s.commands.map((c) => [c.command, c.result]), [["Rscript a.R", "[1] 3.5"]]);
  assertEquals(s.filesTouched, ["a.R"]);
  assertEquals(s.toolCalls.length, 2);
  assertEquals(s.tokens, { input: 20, output: 10, cacheRead: 4, cacheWrite: 2 }); // counted once per message id
  assertEquals(s.model, "claude-haiku-5-5");
});

Deno.test("two prompts → two steps", async () => {
  const es = [prompt("a"), ...asst("m1", [{ type: "text", text: "A" }], "end_turn"), prompt("b"), ...asst("m2", [{ type: "text", text: "B" }], "end_turn")];
  const steps = await buildSteps(es, "/tmp/none", 5, "/p");
  assertEquals(steps.map((s) => [s.index, s.input, s.output]), [[5, "a", "A"], [6, "b", "B"]]);
});

Deno.test("text-only step", async () => {
  const [s] = await buildSteps([prompt("hi"), ...asst("m1", [{ type: "text", text: "hello" }], "end_turn")], "/tmp/none", 0, "/p");
  assertEquals([s.commands, s.filesTouched, s.toolCalls, s.subagentLaunches], [[], [], [], []]);
  assertEquals(s.output, "hello");
});

Deno.test("incomplete step is not returned", async () => {
  const es = [prompt("go"), ...asst("m1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }], "tool_use")];
  assertEquals(await buildSteps(es, "/tmp/none", 0, "/p"), []);
});

Deno.test("system-reminder, task-notification, isMeta and tool_result entries do not start a step", async () => {
  const es = [
    prompt("real"),
    ent({ type: "user", isMeta: true, message: { role: "user", content: "meta" } }),
    ent({ type: "user", message: { role: "user", content: "<system-reminder>x</system-reminder>" } }),
    ent({ type: "user", message: { role: "user", content: "<task-notification>done</task-notification>" } }),
    ...asst("m1", [{ type: "text", text: "ok" }], "end_turn"),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.length, 1);
  assertEquals(steps[0].input, "real");
});

Deno.test("subagent launch captured", async () => {
  const es = [
    prompt("explore"),
    ...asst("m1", [{ type: "tool_use", id: "ta", name: "Agent", input: { description: "look", prompt: "look around" } }], "tool_use"),
    result("ta", "found it"),
    ...asst("m2", [{ type: "text", text: "done" }], "end_turn"),
  ];
  const [s] = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(s.subagentLaunches.map(({ at: _at, ...l }) => l), [{ toolUseId: "ta", description: "look", prompt: "look around" }]);
  assertEquals(typeof s.subagentLaunches[0].at, "string");
});

Deno.test("interrupted step mid-file does not stall later steps", async () => {
  const es = [
    prompt("first"),
    ...asst("m1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 100" } }], "tool_use"),
    ent({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } }),
    prompt("second"),
    ...asst("m2", [{ type: "text", text: "done" }], "end_turn"),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.index, s.input, s.status]), [[0, "first", "interrupted"], [1, "second", "complete"]]);
  assertEquals(steps[0].commands.map((c) => c.command), ["sleep 100"]);
});

Deno.test("unfinished final step still waits", async () => {
  const es = [prompt("a"), ...asst("m1", [{ type: "text", text: "A" }], "end_turn"), prompt("b"), ...asst("m2", [{ type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } }], "tool_use")];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => s.input), ["a"]);
});

Deno.test("step endByte is the endByte of its last entry", async () => {
  const es = [prompt("a"), ...asst("m1", [{ type: "text", text: "A" }], "end_turn"), prompt("b")];
  es.forEach((x, i) => (x.endByte = (i + 1) * 100));
  const [s] = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(s.endByte, 200);
});

Deno.test("system-reminder blocks attached to a prompt are dropped from input", async () => {
  const reminder = "<system-reminder>\nharness notice: CLAUDE.md contents ...\n</system-reminder>";
  const es = [
    ent({ type: "user", message: { role: "user", content: [{ type: "text", text: "plot the data" }, { type: "text", text: reminder }] } }),
    ...asst("m1", [{ type: "text", text: "done" }], "end_turn"),
    // reminder first, human text after: still one step with the human text
    ent({ type: "user", message: { role: "user", content: [{ type: "text", text: "  " + reminder }, { type: "text", text: "and fit a line" }] } }),
    ...asst("m2", [{ type: "text", text: "fitted" }], "end_turn"),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.input, s.output]), [["plot the data", "done"], ["and fit a line", "fitted"]]);
});

const notification = (text = "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>") =>
  ent({ type: "user", origin: { kind: "task-notification" }, message: { role: "user", content: text } });

Deno.test("a background-task notification while idle starts its own step", async () => {
  const es = [
    prompt("start the fit in the background"), ...asst("m1", [{ type: "text", text: "started" }], "end_turn"),
    notification(),
    ...asst("m2", [{ type: "tool_use", id: "tn", name: "Bash", input: { command: "cat fit.log" } }], "tool_use"),
    result("tn", "slope 2.5"),
    ...asst("m3", [{ type: "text", text: "fit finished: slope 2.5" }], "end_turn"),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.trigger, s.output]), [["prompt", "started"], ["notification", "fit finished: slope 2.5"]]);
  assertEquals(steps[1].commands.map((c) => c.command), ["cat fit.log"]);
  assertEquals(steps[1].input.startsWith("<task-notification>"), true);
});

Deno.test("incremental read starting at a notification still records the follow-up turn", async () => {
  const es = [notification(), ...asst("m2", [{ type: "text", text: "done" }], "end_turn")];
  const steps = await buildSteps(es, "/tmp/none", 4, "/p");
  assertEquals(steps.map((s) => [s.index, s.trigger, s.output]), [[4, "notification", "done"]]);
});

Deno.test("a notification arriving mid-turn stays in the running step", async () => {
  const es = [
    prompt("work"), ...asst("m1", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "sleep 9" } }], "tool_use"),
    notification(), result("t1", "ok"),
    ...asst("m2", [{ type: "text", text: "W" }], "end_turn"),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.trigger, s.input, s.output, s.status]), [["prompt", "work", "W", "complete"]]);
});

Deno.test("a notification the agent did not answer is not a step", async () => {
  const es = [
    prompt("a"), ...asst("m1", [{ type: "text", text: "A" }], "end_turn"),
    notification(),
    prompt("b"), ...asst("m2", [{ type: "text", text: "B" }], "end_turn"),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.index, s.input, s.output]), [[0, "a", "A"], [1, "b", "B"]]);
});

Deno.test("compaction (real shape) leaves no junk steps; an answered slash command is a step", async () => {
  const es = [
    prompt("a"), ...asst("m1", [{ type: "text", text: "A" }], "end_turn"),
    // what a real /compact writes
    ent({ type: "user", isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context." } }),
    ent({ type: "user", isMeta: true, message: { role: "user", content: "<local-command-caveat>The command below was run directly</local-command-caveat>" } }),
    ent({ type: "user", message: { role: "user", content: "<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>" } }),
    ent({ type: "user", message: { role: "user", content: "<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>" } }),
    // a slash command the agent answers (a skill)
    ent({ type: "user", message: { role: "user", content: "<command-name>/review</command-name>\n<command-message>review</command-message>\n<command-args>src/</command-args>" } }),
    ...asst("m2", [{ type: "text", text: "reviewed" }], "end_turn"),
    prompt("b"), ...asst("m3", [{ type: "text", text: "B" }], "end_turn"),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.index, s.trigger, s.input, s.output, s.status]), [
    [0, "prompt", "a", "A", "complete"],
    [1, "command", "/review src/", "reviewed", "complete"],
    [2, "prompt", "b", "B", "complete"],
  ]);
});

Deno.test("a subagent that ends with SubagentHandback (real shape) is finished; the handback message is its reply", async () => {
  const es = [
    prompt("You are reviewer B"),
    ...asst("h1", [{ type: "tool_use", id: "tb", name: "Bash", input: { command: "Rscript check.R" } }], "tool_use"),
    result("tb", "ok"),
    ...asst("h2", [{ type: "thinking", thinking: "" }, { type: "tool_use", id: "th", name: "SubagentHandback", input: { message: "Review: two findings" } }], "tool_use"),
    result("th", "delivered"),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.status, s.output, s.commands.length]), [["complete", "Review: two findings", 1]]);
});

Deno.test("a notification after an interrupted or unanswered step starts its own step", async () => {
  const es = [
    prompt("long job"), ...asst("i1", [{ type: "tool_use", id: "ti", name: "Bash", input: { command: "sleep 99" } }], "tool_use"),
    result("ti", "interrupted"),
    ent({ type: "user", message: { role: "user", content: "[Request interrupted by user for tool use]" } }),
    notification(),
    ...asst("i2", [{ type: "text", text: "background fit done" }], "end_turn"),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.trigger, s.status, s.output]), [["prompt", "interrupted", ""], ["notification", "complete", "background fit done"]]);
});

Deno.test("teammate messages in the lead's transcript are trigger 'message'; <command-message> before <command-name> still parses", async () => {
  const es = [
    ent({ type: "user", message: { role: "user", content: '<teammate-message teammate_id="C_review" summary="done">results attached</teammate-message>' } }),
    ...asst("t1", [{ type: "text", text: "thanks" }], "end_turn"),
    ent({ type: "user", message: { role: "user", content: "<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>src/</command-args>" } }),
    ...asst("t2", [{ type: "text", text: "reviewed" }], "end_turn"),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.trigger, s.input.startsWith("<teammate-message") || s.input === "/review src/"]), [["message", true], ["command", true]]);
});

Deno.test("a notification delivered through the queue (real shape) starts a notification step", async () => {
  // real shape: enqueue carries the content; dequeue (empty content) delivers the oldest item to the idle agent
  const enq = (content: string) => ent({ type: "queue-operation", operation: "enqueue", content });
  const deq = () => ent({ type: "queue-operation", operation: "dequeue" });
  const absorbed = (content: string) => ent({ type: "queue-operation", operation: "remove", reason: "absorbed_mid_turn", content });
  const notif = "<task-notification>\n<task-id>btiv6xxjm</task-id>\n<tool-use-id>toolu_9</tool-use-id>\n<status>completed</status>\n</task-notification>";
  const es = [
    prompt("start the review"), ...asst("q1", [{ type: "text", text: "started" }], "end_turn"),
    enq(notif), deq(), ...asst("q2", [{ type: "text", text: "Review (D) is back" }], "end_turn"),
    enq('<agent-message from="rev">findings: 3</agent-message>'), deq(), ...asst("q3", [{ type: "text", text: "noted the findings" }], "end_turn"),
    enq("<task-notification>other</task-notification>"), absorbed("<task-notification>other</task-notification>"), // absorbed mid-turn: no step
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.trigger, s.output]), [["prompt", "started"], ["notification", "Review (D) is back"], ["message", "noted the findings"]]);
  assert(steps[1].input.includes("<tool-use-id>toolu_9</tool-use-id>"));
});

const hookFeedback = () => ent({ type: "user", isMeta: true, message: { role: "user", content: "Stop hook feedback: tests are failing, fix them" } });

Deno.test("work after a finished turn without a new prompt becomes a continuation step", async () => {
  const es = [
    prompt("a"), ...asst("c1", [{ type: "text", text: "A" }], "end_turn"),
    hookFeedback(),
    ...asst("c2", [{ type: "tool_use", id: "tc", name: "Bash", input: { command: "Rscript fix.R" } }], "tool_use"),
    result("tc", "fixed"),
    ...asst("c3", [{ type: "text", text: "fixed it" }], "end_turn"),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.trigger, s.input, s.output, s.commands.length]), [
    ["prompt", "a", "A", 0],
    ["continuation", "Stop hook feedback: tests are failing, fix them", "fixed it", 1],
  ]);
});

Deno.test("a continuation is kept when the read starts right after the recorded turn", async () => {
  const es = [hookFeedback(), ...asst("c4", [{ type: "tool_use", id: "td", name: "Bash", input: { command: "make" } }], "tool_use"), result("td", "ok"), ...asst("c5", [{ type: "text", text: "made" }], "end_turn")];
  const steps = await buildSteps(es, "/tmp/none", 7, "/p");
  assertEquals(steps.map((s) => [s.index, s.trigger, s.output]), [[7, "continuation", "made"]]);
});

Deno.test("a final reply written as several entries is one step, not a continuation", async () => {
  const es = [prompt("a"), ...asst("c6", [{ type: "text", text: "part 1" }, { type: "text", text: "part 2" }], "end_turn")];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => s.trigger), ["prompt"]);
});

Deno.test("system-reminder spans inside one text block or string are stripped, the human text kept", async () => {
  const r = "<system-reminder>\nnotice\n</system-reminder>";
  const es = [
    prompt("a"), ...asst("m1", [{ type: "text", text: "A" }], "end_turn"),
    ent({ type: "user", message: { role: "user", content: [{ type: "text", text: `${r}\nsecond question` }] } }),
    ...asst("m2", [{ type: "text", text: "B" }], "end_turn"),
    prompt(`third\n${r}`), ...asst("m3", [{ type: "text", text: "C" }], "end_turn"),
    prompt(r), ...asst("m4", [{ type: "text", text: "D" }], "end_turn"), // reminder only: not a prompt
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  // The reminder-only entry is no prompt; the reply after it is kept as a continuation instead of overwriting "C".
  assertEquals(steps.map((s) => [s.trigger, s.input, s.output]), [["prompt", "a", "A"], ["prompt", "second question", "B"], ["prompt", "third", "C"], ["continuation", "", "D"]]);
});

Deno.test("an interrupted step ends no earlier than its interrupted command (files it wrote stay in the step)", async () => {
  const es = [
    prompt("slow job"), ...asst("s1", [{ type: "tool_use", id: "ts", name: "Bash", input: { command: "python3 slow.py" } }], "tool_use"),
    result("ts", "Interrupted"),
    ent({ type: "user", message: { role: "user", content: "[Request interrupted by user for tool use]" } }),
    prompt("continue"), ...asst("s2", [{ type: "text", text: "ok" }], "end_turn"),
  ];
  const [s] = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(s.status, "interrupted");
  assert(Date.parse(s.endedAt!) >= Date.parse(s.commands[0].endedAt!), `step end ${s.endedAt} before command end ${s.commands[0].endedAt}`);
});

// Claude Code 2.1.33x writes api-request-blob entries: untimed copies of earlier tool_use / tool_result blocks.
const blob = (content: unknown[]) => toEntry({ type: "api-request-blob", hash: "h", sessionId: "s", message: { role: "user", content } });

Deno.test("an api-request-blob copy of a tool result does not erase the command's end time", async () => {
  const es = [
    prompt("run it"), ...asst("b1", [{ type: "tool_use", id: "tb", name: "Bash", input: { command: "python3 run.py" } }], "tool_use"),
    result("tb", "done"),
    blob([{ type: "tool_use", id: "tb", name: "Bash", input: { command: "python3 run.py" } }, { type: "tool_result", tool_use_id: "tb", content: "done" }]),
    ...asst("b2", [{ type: "text", text: "ok" }], "end_turn"),
  ];
  const [s] = await buildSteps(es, "/tmp/none", 0, "/p");
  assert(s.commands[0].endedAt, "endedAt kept");
  assertEquals(s.commands[0].result, "done");
  const a = activityOf(es, "/p");
  assertEquals(a.windows.length, 1, "the blob's tool_use copy is not a second command");
  assert(Number.isFinite(a.windows[0][1]) && a.windows[0][1] - a.windows[0][0] < 60_000, "window closed at the real result");
});

Deno.test("an interrupted last turn is recorded at once (the session may end right after Ctrl+C)", async () => {
  const es = [
    prompt("slow job"), ...asst("x1", [{ type: "tool_use", id: "tx", name: "Bash", input: { command: "python3 slow.py" } }], "tool_use"),
    result("tx", "The user doesn't want to proceed with this tool use.", true),
    ent({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } }),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.status, s.commands.length]), [["interrupted", 1]]);
});

Deno.test("a still-running last turn is still not recorded", async () => {
  const es = [prompt("slow job"), ...asst("y1", [{ type: "tool_use", id: "ty", name: "Bash", input: { command: "python3 slow.py" } }], "tool_use")];
  assertEquals((await buildSteps(es, "/tmp/none", 0, "/p")).length, 0);
});

Deno.test("the synthetic turn Claude Code writes on resume is not a step; a synthetic reply to a prompt is", async () => {
  const synth = (id: string, text: string) =>
    ent({ type: "assistant", message: { id, role: "assistant", model: "<synthetic>", content: [{ type: "text", text }], stop_reason: "stop_sequence", usage: {} } });
  const es = [
    prompt("slow job"), ...asst("z1", [{ type: "tool_use", id: "tz", name: "Bash", input: { command: "python3 slow.py" } }], "tool_use"),
    result("tz", "rejected", true),
    ent({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } }),
    synth("z2", "No response requested."), // --continue
    prompt("continue"), synth("z3", "API Error: overloaded"),
  ];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.index, s.trigger, s.input, s.output]), [
    [0, "prompt", "slow job", ""],
    [1, "prompt", "continue", "API Error: overloaded"],
  ]);
});

Deno.test("a synthetic error notice standing alone is still recorded; only the resume placeholder is skipped", async () => {
  const synth = (id: string, text: string) =>
    ent({ type: "assistant", message: { id, role: "assistant", model: "<synthetic>", content: [{ type: "text", text }], stop_reason: "stop_sequence", usage: {} } });
  const es = [prompt("q"), ...asst("e1", [{ type: "text", text: "a" }], "end_turn"), synth("e2", "API Error: Connection lost")];
  const steps = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals(steps.map((s) => [s.trigger, s.output]), [["prompt", "a"], ["continuation", "API Error: Connection lost"]]);
});

Deno.test("web search and fetch calls carry their structured outcome; other tools do not", async () => {
  const sr = { query: "q", results: [{ tool_use_id: "srvtoolu_1", content: [{ title: "T", url: "https://e.org" }] }, "summary"], durationSeconds: 2.5, searchCount: 1 };
  const fr = { bytes: 10, code: 200, codeText: "OK", result: "answer", durationMs: 7, url: "https://e.org/p" };
  const raw = (id: string, text: string, tur: unknown, isError = false) =>
    ent({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] }, toolUseResult: tur });
  const es = [
    prompt("look it up"),
    ...asst("m1", [
      { type: "tool_use", id: "w1", name: "WebSearch", input: { query: "q", mode: "standard" } },
      { type: "tool_use", id: "w2", name: "WebFetch", input: { url: "https://e.org/p", prompt: "what" } },
      { type: "tool_use", id: "w3", name: "WebFetch", input: { url: "https://e.org/x", prompt: "what" } },
      { type: "tool_use", id: "b1", name: "Bash", input: { command: "ls" } },
    ], "tool_use"),
    raw("w1", "Web search results for query: q ...", sr),
    raw("w2", "answer", fr),
    raw("w3", "Error: 404", "Error: 404", true),
    result("b1", "a.txt"),
    ...asst("m2", [{ type: "text", text: "done" }], "end_turn"),
  ];
  const [s] = await buildSteps(es, "/tmp/none", 0, "/p");
  const by = Object.fromEntries(s.toolCalls.map((t) => [t.id, t]));
  assertEquals(by.w1.web, {
    kind: "web_search", query: "q", mode: "standard",
    searches: [{ id: "srvtoolu_1", links: [{ title: "T", url: "https://e.org" }] }], searchCount: 1, durationSeconds: 2.5,
  });
  assertEquals(by.w1.result, "Web search results for query: q ...");
  assertEquals(by.w2.web, { kind: "web_fetch", url: "https://e.org/p", prompt: "what", httpStatus: 200, httpStatusText: "OK", bytes: 10, durationMs: 7 });
  assertEquals([by.w3.isError, "web" in by.w3, "web" in by.b1], [true, false, false]);
});

Deno.test("a repeated tool_result without toolUseResult keeps the earlier web capture", async () => {
  const fr = { bytes: 10, code: 200, codeText: "OK", result: "a", durationMs: 7, url: "https://e.org/p" };
  const tr = (tur?: unknown) =>
    ent({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "w1", content: "a" }] },
      ...(tur ? { toolUseResult: tur } : {}),
    });
  const es = [
    prompt("fetch"),
    ...asst("m1", [{ type: "tool_use", id: "w1", name: "WebFetch", input: { url: "https://e.org/p", prompt: "p" } }], "tool_use"),
    tr(fr),
    tr(),
    ...asst("m2", [{ type: "text", text: "done" }], "end_turn"),
  ];
  const [s] = await buildSteps(es, "/tmp/none", 0, "/p");
  assertEquals((s.toolCalls[0].web as { httpStatus?: number } | undefined)?.httpStatus, 200);
});
