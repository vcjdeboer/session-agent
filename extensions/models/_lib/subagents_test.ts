import { assertEquals } from "jsr:@std/assert@1";
import { findSubagents } from "./subagents.ts";

Deno.test("links subagent meta to launching tool use", async () => {
  const sd = await Deno.makeTempDir();
  await Deno.mkdir(`${sd}/subagents`);
  await Deno.writeTextFile(`${sd}/subagents/agent-abc123.meta.json`, JSON.stringify({ toolUseId: "toolu_1", description: "look", finished: true }));
  await Deno.writeTextFile(`${sd}/subagents/agent-abc123.jsonl`, "");
  await Deno.writeTextFile(`${sd}/subagents/agent-zzz.meta.json`, JSON.stringify({ toolUseId: "toolu_other", finished: true }));
  const r = await findSubagents(sd, [{ toolUseId: "toolu_1", description: "look", prompt: "p" }]);
  assertEquals(r, [{ toolUseId: "toolu_1", agentId: "abc123", transcriptPath: `${sd}/subagents/agent-abc123.jsonl`, finished: true }]);
});

Deno.test("a teammate (meta has a name, no toolUseId) links to the Agent call with that name", async () => {
  const sd = await Deno.makeTempDir();
  await Deno.mkdir(`${sd}/subagents`);
  // real shape: name, teamName, taskKind in_process_teammate, no toolUseId, no finished
  await Deno.writeTextFile(`${sd}/subagents/agent-aC_review-dd53.meta.json`, JSON.stringify({ name: "C_review", teamName: "session-x", taskKind: "in_process_teammate", description: "C" }));
  await Deno.writeTextFile(`${sd}/subagents/agent-aC_review-dd53.jsonl`, "");
  await Deno.writeTextFile(`${sd}/subagents/agent-aOther-1.meta.json`, JSON.stringify({ name: "Other", teamName: "session-x" }));
  const r = await findSubagents(sd, [{ toolUseId: "toolu_9", description: "C", prompt: "p", name: "C_review" }]);
  assertEquals(r, [{ toolUseId: "toolu_9", agentId: "aC_review-dd53", transcriptPath: `${sd}/subagents/agent-aC_review-dd53.jsonl`, finished: true }]);
});

Deno.test("name links never take an earlier transcript, a launch matched by toolUseId, or an agent already followed", async () => {
  const sd = await Deno.makeTempDir();
  await Deno.mkdir(`${sd}/subagents`);
  const L = (ts: string) => JSON.stringify({ type: "user", timestamp: ts }) + "\n";
  // teammate "rev" started at 10:00 (by an earlier step)
  await Deno.writeTextFile(`${sd}/subagents/agent-arev-1.meta.json`, JSON.stringify({ name: "rev" }));
  await Deno.writeTextFile(`${sd}/subagents/agent-arev-1.jsonl`, L("2026-12-06T10:00:00Z"));
  // a later step launches "rev" again at 11:00, before its transcript exists: no link to the 10:00 one
  assertEquals(await findSubagents(sd, [{ toolUseId: "t2", description: "", prompt: "", name: "rev", at: "2026-12-06T11:00:00Z" }]), []);
  // an ordinary subagent with toolUseId and a name: linked once, by toolUseId
  await Deno.writeTextFile(`${sd}/subagents/agent-ord.meta.json`, JSON.stringify({ toolUseId: "t3", finished: true }));
  await Deno.writeTextFile(`${sd}/subagents/agent-ord.jsonl`, L("2026-12-06T09:00:00Z"));
  const r = await findSubagents(sd, [{ toolUseId: "t3", description: "", prompt: "", name: "rev", at: "2026-12-06T09:00:00Z" }]);
  assertEquals(r.map((x) => x.agentId), ["ord"]);
  // an agent another step already follows is not linked again
  assertEquals(await findSubagents(sd, [{ toolUseId: "t1", description: "", prompt: "", name: "rev", at: "2026-12-06T09:59:59Z" }], new Set(["arev-1"])), []);
});

Deno.test("no subagents folder → empty", async () => {
  const sd = await Deno.makeTempDir();
  assertEquals(await findSubagents(sd, [{ toolUseId: "t", description: "", prompt: "" }]), []);
});
