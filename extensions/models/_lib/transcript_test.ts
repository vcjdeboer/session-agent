import { assert, assertEquals } from "jsr:@std/assert@1";
import { readEntries, resolveToolResultText, sessionDirFor } from "./transcript.ts";

const line = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
const e = (uuid: string) => line({ uuid, parentUuid: null, type: "user", message: { role: "user", content: "hi " + uuid } });

async function tmpFile(text: string): Promise<string> {
  const d = await Deno.makeTempDir();
  const p = `${d}/s1.jsonl`;
  await Deno.writeTextFile(p, text);
  return p;
}

Deno.test("reads all complete lines", async () => {
  const p = await tmpFile(e("a") + e("b") + e("c"));
  const r = await readEntries(p, 0);
  assertEquals(r.entries.map((x) => x.uuid), ["a", "b", "c"]);
  assertEquals(r.nextByte, (await Deno.stat(p)).size);
});

Deno.test("partial trailing line", async () => {
  const two = e("a") + e("b");
  const p = await tmpFile(two + '{"uuid":"c","type":"us');
  const r = await readEntries(p, 0);
  assertEquals(r.entries.map((x) => x.uuid), ["a", "b"]);
  assertEquals(r.nextByte, new TextEncoder().encode(two).length);
});

Deno.test("resumes from offset", async () => {
  const p = await tmpFile(e("a"));
  const r1 = await readEntries(p, 0);
  await Deno.writeTextFile(p, e("b"), { append: true });
  const r2 = await readEntries(p, r1.nextByte);
  assertEquals(r2.entries.map((x) => x.uuid), ["b"]);
});

Deno.test("skips non-JSON lines without throwing", async () => {
  const p = await tmpFile(e("a") + "not json\n" + e("b"));
  const r = await readEntries(p, 0);
  assertEquals(r.entries.map((x) => x.uuid), ["a", "b"]);
});

Deno.test("externalized tool result", async () => {
  const p = await tmpFile(e("a"));
  const dir = sessionDirFor(p);
  await Deno.mkdir(`${dir}/tool-results`, { recursive: true });
  await Deno.writeTextFile(`${dir}/tool-results/x.txt`, "FULL OUTPUT");
  // the real shape Claude Code writes
  const block = { type: "tool_result", tool_use_id: "t1", content: `<persisted-output>\nOutput too large (41KB). Full output saved to: ${dir}/tool-results/x.txt\n\nPreview (first 2KB):\nFULL OUT…\n</persisted-output>` };
  assertEquals(await resolveToolResultText(dir, block), "FULL OUTPUT");
});

Deno.test("a result that only mentions a tool-results path is kept as printed", async () => {
  const p = await tmpFile(e("a"));
  const dir = sessionDirFor(p);
  await Deno.mkdir(`${dir}/tool-results`, { recursive: true });
  await Deno.writeTextFile(`${dir}/tool-results/x.txt`, "a\nb\nc\n");
  const printed = `3 ${dir}/tool-results/x.txt`; // e.g. wc -l
  assertEquals(await resolveToolResultText(dir, { type: "tool_result", content: printed }), printed);
});

Deno.test("a persisted-output path that escapes tool-results/ is not read", async () => {
  const p = await tmpFile(e("a"));
  const dir = sessionDirFor(p);
  await Deno.mkdir(`${dir}/tool-results`, { recursive: true });
  const outside = await Deno.makeTempFile({ suffix: ".json" });
  await Deno.writeTextFile(outside, '{"secret": 1}');
  const rel = "../".repeat(12) + outside.replace(/^\//, "");
  const text = `<persisted-output>\nOutput too large (1KB). Full output saved to: ${dir}/tool-results/${rel}\n\nPreview (first 2KB):\nx\n</persisted-output>`;
  assertEquals(await resolveToolResultText(dir, { type: "tool_result", content: text }), text);
});

Deno.test("inline tool result (string and block list)", async () => {
  const dir = await Deno.makeTempDir();
  assertEquals(await resolveToolResultText(dir, { type: "tool_result", content: "abc" }), "abc");
  const t = await resolveToolResultText(dir, { type: "tool_result", content: [{ type: "text", text: "x" }, { type: "text", text: "y" }] });
  assert(t.includes("x") && t.includes("y"));
});

Deno.test("sessionDirFor strips .jsonl", () => {
  assertEquals(sessionDirFor("/a/b/s1.jsonl"), "/a/b/s1");
});

Deno.test("reads only the bytes after the cursor (no whole-file read)", async () => {
  const big = e("old").repeat(20_000); // ~1.4 MB already recorded
  const p = await tmpFile(big);
  const from = new TextEncoder().encode(big).length;
  await Deno.writeTextFile(p, e("new"), { append: true });
  const realOpen = Deno.open, realReadFile = Deno.readFile;
  let bytesRead = 0;
  const d = Deno as unknown as Record<string, unknown>;
  d.readFile = () => Promise.reject(new Error("whole-file read"));
  d.open = async (...a: Parameters<typeof Deno.open>) => {
    const f = await realOpen(...a);
    const read = f.read.bind(f);
    (f as unknown as { read: typeof f.read }).read = async (buf: Uint8Array) => {
      const n = await read(buf);
      bytesRead += n ?? 0;
      return n;
    };
    return f;
  };
  try {
    const r = await readEntries(p, from);
    assertEquals(r.entries.map((x) => x.uuid), ["new"]);
    assertEquals(r.nextByte, (await Deno.stat(p)).size);
    assertEquals(r.entries[0].endByte, r.nextByte);
  } finally {
    d.open = realOpen;
    d.readFile = realReadFile;
  }
  assert(bytesRead <= new TextEncoder().encode(e("new")).length, `read ${bytesRead} bytes`);
});

Deno.test("multi-byte text keeps byte-exact offsets", async () => {
  const p = await tmpFile(line({ uuid: "ü", type: "user", message: { role: "user", content: "héllo – ✓" } }) + e("b"));
  const r1 = await readEntries(p, 0);
  const r2 = await readEntries(p, r1.entries[0].endByte!);
  assertEquals(r2.entries.map((x) => x.uuid), ["b"]);
});

Deno.test("entries carry endByte of their line", async () => {
  const p = await tmpFile(e("a") + e("b"));
  const r = await readEntries(p, 0);
  assertEquals(r.entries[0].endByte, new TextEncoder().encode(e("a")).length);
  assertEquals(r.entries[1].endByte, r.nextByte);
});
