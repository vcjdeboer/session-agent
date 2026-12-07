import { RESOURCE_SCHEMAS } from "./schemas.ts";
import { encodeProjectDir } from "./claude_layout.ts";
/** Test-only helpers: synthetic Claude Code transcripts and a fake swamp context. */
let n = 0;
/** Entries carry the time they are made, like a live transcript (file-time rules depend on it). */
const now = () => new Date().toISOString();
export const L = (o: Record<string, unknown>) => JSON.stringify(o) + "\n";
export const user = (sid: string, text: string) =>
  L({ uuid: `u${n++}`, parentUuid: null, type: "user", sessionId: sid, version: "2.1.316", timestamp: now(), message: { role: "user", content: text } });
export const asst = (sid: string, id: string, blocks: unknown[], stop: string) =>
  blocks.map((b) =>
    L({ uuid: `u${n++}`, parentUuid: null, type: "assistant", sessionId: sid, timestamp: now(), message: { id, role: "assistant", model: "claude-haiku-5-5", content: [b], stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 } } })
  ).join("");
export const result = (sid: string, toolUseId: string, text: string) =>
  L({ uuid: `u${n++}`, parentUuid: null, type: "user", sessionId: sid, timestamp: now(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: text }] } });


export async function project(): Promise<{ dir: string; tdir: string }> {
  const dir = await Deno.makeTempDir();
  for (const args of [["init", "-q"], ["config", "user.email", "t@example.org"], ["config", "user.name", "t"]]) {
    await new Deno.Command("git", { args, cwd: dir }).output();
  }
  const tdir = `${dir}/.agent-home/.claude/projects/${encodeProjectDir(dir)}`;
  await Deno.mkdir(tdir, { recursive: true });
  await Deno.writeTextFile(`${dir}/.gitignore`, ".agent-home/\n");
  const before = new Date(Date.now() - 7_200_000); // the user's own file, from before the session
  await Deno.utime(`${dir}/.gitignore`, before, before);
  return { dir, tdir };
}

const sortKeys = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sortKeys)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]))
  : v;

export function fakeContext(projectDir: string) {
  const store = new Map<string, Record<string, unknown>>();
  const writes: { spec: string; name: string; data: Record<string, unknown> }[] = [];
  return {
    store,
    writes,
    ctx: {
      modelId: "m1",
      globalArgs: { projectDir },
      logger: { info: () => {} },
      readResource: (name: string) => Promise.resolve(store.get(name) ?? null),
      signal: new AbortController().signal,
      writeResource: (spec: string, name: string, data: unknown) => {
        // Every record must match its resource schema exactly: nothing missing, nothing extra
        // (a zod object would silently drop an undeclared field).
        const schema = RESOURCE_SCHEMAS[spec as keyof typeof RESOURCE_SCHEMAS];
        if (!schema) throw new Error(`unknown resource ${spec}`);
        const plain = JSON.parse(JSON.stringify(data));
        const parsed = schema.safeParse(plain);
        if (!parsed.success) throw new Error(`${spec} ${name} does not match its schema: ${parsed.error.message}`);
        const dropped = JSON.stringify(sortKeys(parsed.data)) !== JSON.stringify(sortKeys(plain));
        if (dropped) throw new Error(`${spec} ${name}: fields not declared in the schema would be dropped`);
        store.set(name, data as Record<string, unknown>);
        writes.push({ spec, name, data: data as Record<string, unknown> });
        return Promise.resolve({ spec, name, version: writes.length });
      },
      envSnapshot: {
        r: () => Promise.resolve({ status: "ok", language: "R", interpreter: "Rscript", version: "R version 4.5.2", packages: [{ name: "stats", version: "4.5.2" }], packagesHash: "a".repeat(64) }),
        python: (i: string) => Promise.resolve({ status: "ok", language: "python", interpreter: i, version: "3.12.1", packages: [{ name: "numpy", version: "2.1" }], packagesHash: "b".repeat(64) }),
      },
    },
  };
}
