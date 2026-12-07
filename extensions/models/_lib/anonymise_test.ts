import { assert, assertEquals } from "jsr:@std/assert@1";
import { anonymiser } from "./anonymise.ts";

const a = anonymiser({ projectDirs: ["/Users/alice/proj"], homes: ["/Users/alice"] });

Deno.test("project folder becomes <project>, home becomes ~", () => {
  assertEquals(a.text("cd /Users/alice/proj && Rscript /Users/alice/proj/a.R"), "cd <project> && Rscript <project>/a.R");
  assertEquals(a.text("source /Users/alice/.zshrc"), "source ~/.zshrc");
});

Deno.test("other user folders are masked", () => {
  assertEquals(a.text("/Users/bob/x and /home/carol/y"), "/Users/<user>/x and /home/<user>/y");
  // a longer name that merely starts with the home path is another user, not ~
  assertEquals(a.text("/Users/alicex/y"), "/Users/<user>/y");
});

Deno.test("the bare username is masked (ls -la owner column, encoded folder names)", () => {
  assertEquals(a.text("-rw-r--r--  1 alice  staff  7 a.R"), "-rw-r--r--  1 <user>  staff  7 a.R");
  assertEquals(a.text("projects/-Users-alice-proj/s.jsonl"), "projects/-Users-<user>-proj/s.jsonl");
  assertEquals(a.text("malice and alicea stay"), "malice and alicea stay");
});

Deno.test("deep: strings in nested values and object keys; other values untouched", () => {
  const v = { "/Users/alice/proj/venv/bin/python": { path: "/Users/alice/proj/venv", n: 3, ok: true, l: ["/home/dan"] } };
  assertEquals(a.deep(v) as unknown, { "<project>/venv/bin/python": { path: "<project>/venv", n: 3, ok: true, l: ["/home/<user>"] } });
});

Deno.test("several spellings of the project folder (symlinked /var vs /private/var)", () => {
  const b = anonymiser({ projectDirs: ["/var/t/p", "/private/var/t/p"], homes: [] });
  assertEquals(b.text("/private/var/t/p/x /var/t/p/y"), "<project>/x <project>/y");
});

Deno.test("extra names (git user.name / user.email) are masked; very short names are ignored", () => {
  const c = anonymiser({ projectDirs: [], homes: [], names: ["octo-cat", "octo@example.org", "t"] });
  assertEquals(c.text("Git user: octo-cat\nmail octo@example.org, t stays"), "Git user: <user>\nmail <user>, t stays");
});

Deno.test("API keys are always redacted, even with anonymise off", () => {
  const env = "PATH=/bin\nANTHROPIC_API_KEY=sk-ant-" + "api03-AbC_d-1234567890xyz\nOTHER=1";
  for (const enabled of [true, false]) {
    const c = anonymiser({ projectDirs: [], homes: [], enabled });
    assertEquals(c.text(env), "PATH=/bin\nANTHROPIC_API_KEY=<redacted-key>\nOTHER=1");
    assertEquals(c.deep({ r: [env] }), { r: [env.replace(/sk-ant-\S+/, "<redacted-key>")] });
  }
});

Deno.test("common token formats are redacted too", async () => {
  const { containsSecret } = await import("./anonymise.ts");
  const c = anonymiser({ projectDirs: [], homes: [], enabled: false });
  const samples = [
    "OPENAI=sk-" + "proj-AbCdEfGhIjKlMnOpQrStUvWx1234",
    "token ghp" + "_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
    "github" + "_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz",
    "AKIA" + "IOSFODNN7EXAMPLE",
    "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "Authorization: Bearer eyJ" + "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghij",
    "xox" + "b-123456789012-abcdefghijkl",
    "AIza" + "SyA-1234567890abcdefghijklmnopqrstu",
    "-----BEGIN OPENSSH " + "PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA\n-----END OPENSSH PRIVATE KEY-----",
  ];
  for (const s of samples) {
    assert(containsSecret(s), `detected: ${s.slice(0, 20)}`);
    const out = c.text(s);
    assert(out.includes("<redacted-key>"), out);
    assert(!containsSecret(out), `fully redacted: ${out}`);
  }
  assertEquals(c.text("Authorization: Bearer eyJ" + "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghij"), "Authorization: Bearer <redacted-key>");
  assert(!containsSecret("plain analysis output, sk-short, ghp_x"), "no false positive on short tokens");
});

Deno.test("email local part (often the login handle) is masked; /Users/Shared is not a user", () => {
  const c = anonymiser({ projectDirs: [], homes: [], names: ["octo@example.org"] });
  assertEquals(c.text("github.com/octo/repo and /Users/Shared/x"), "github.com/<user>/repo and /Users/Shared/x");
});

Deno.test("disabled: identity", () => {
  const off = anonymiser({ projectDirs: ["/Users/alice/proj"], homes: ["/Users/alice"], enabled: false });
  assertEquals(off.text("/Users/alice/proj"), "/Users/alice/proj");
  const v = { k: "/Users/alice" };
  assertEquals(off.deep(v), v);
});
