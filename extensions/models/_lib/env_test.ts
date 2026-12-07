import { assert, assertEquals } from "jsr:@std/assert@1";
import { detectInterpreters, packagesHash, snapshotPython, snapshotR } from "./env.ts";

Deno.test("detects Rscript in compound command", () => {
  assertEquals(detectInterpreters(["cd x && Rscript a.R"]).r, true);
  assertEquals(detectInterpreters(['bash -c "R --vanilla -f a.R"']).r, true);
});

Deno.test("detects venv python", () => {
  assertEquals(detectInterpreters([".venv/bin/python run.py"]).python, [".venv/bin/python"]);
  assertEquals(detectInterpreters(["uv run python x.py", "python3 -c 1"]).python, ["python", "python3"]);
});

Deno.test("no interpreters", () => {
  assertEquals(detectInterpreters(["ls -la", "grep Rscript notes.txt"]), { r: false, python: [] });
});

Deno.test("packagesHash is order-independent", async () => {
  const a = await packagesHash([{ name: "b", version: "2" }, { name: "a", version: "1" }]);
  const b = await packagesHash([{ name: "a", version: "1" }, { name: "b", version: "2" }]);
  assertEquals(a, b);
  assertEquals(a.length, 64);
});

Deno.test("missing interpreter", async () => {
  const s = await snapshotPython("/nonexistent/python", Deno.cwd());
  assertEquals(s.status, "unavailable");
  assert(s.error && s.error.length > 0);
});

const has = async (cmd: string) => {
  try {
    return (await new Deno.Command(cmd, { args: ["--version"], stdout: "null", stderr: "null" }).output()).success;
  } catch {
    return false;
  }
};

Deno.test({ name: "live python snapshot", ignore: !(await has("python3")), fn: async () => {
  const s = await snapshotPython("python3", Deno.cwd());
  assertEquals(s.status, "ok");
  assert(s.version && s.packagesHash && Array.isArray(s.packages));
} });

Deno.test({ name: "live R snapshot", ignore: !(await has("Rscript")), fn: async () => {
  const s = await snapshotR(Deno.cwd());
  assertEquals(s.status, "ok");
  assert(s.version?.startsWith("R version") && (s.packages?.length ?? 0) > 0);
} });
