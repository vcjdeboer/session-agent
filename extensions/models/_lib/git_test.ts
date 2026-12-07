import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { commitStep } from "./git.ts";

async function git(dir: string, ...args: string[]) {
  const o = await new Deno.Command("git", { args, cwd: dir, stdout: "piped", stderr: "piped" }).output();
  return new TextDecoder().decode(o.stdout).trim();
}
async function repo(): Promise<string> {
  const d = await Deno.makeTempDir();
  await git(d, "init", "-q");
  await git(d, "config", "user.email", "t@example.org");
  await git(d, "config", "user.name", "t");
  return d;
}

Deno.test("commits a changed script and returns its sha", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/a.R`, "x <- 1\n");
  const r = await commitStep(d, "step-0000", { touched: ["a.R"], windows: now(), commands: ["rm gone.R"] }, 10_000_000);
  assertEquals(r.commit, await git(d, "rev-parse", "HEAD"));
  const f = r.files.find((x) => x.path === "a.R")!;
  assertEquals(f.committed, true);
  assertEquals(f.sha256.length, 64);
  assertEquals(f.bytes, 7);
});

Deno.test("large file hashed but not committed", async () => {
  const d = await repo();
  await Deno.writeFile(`${d}/big.bin`, new Uint8Array(11_000_000));
  await Deno.writeTextFile(`${d}/small.txt`, "s");
  const r = await commitStep(d, "step-0001", { touched: [], windows: now(), commands: ["rm gone.R"] }, 10_000_000);
  const big = r.files.find((x) => x.path === "big.bin")!;
  assertEquals([big.committed, big.reason], [false, "large"]);
  assertEquals(big.sha256.length, 64);
  assert(!(await git(d, "ls-files")).includes("big.bin"));
  assert((await git(d, "ls-files")).includes("small.txt"));
});

Deno.test("data dir not committed", async () => {
  const d = await repo();
  await Deno.mkdir(`${d}/data`);
  await Deno.writeTextFile(`${d}/data/toy.csv`, "a,b\n1,2\n");
  await Deno.writeTextFile(`${d}/run.R`, "1");
  const r = await commitStep(d, "step-0002", { touched: [], windows: now(), commands: ["rm gone.R"] }, 10_000_000);
  const f = r.files.find((x) => x.path === "data/toy.csv")!;
  assertEquals([f.committed, f.reason], [false, "data-dir"]);
  assert(!(await git(d, "ls-files")).includes("data/toy.csv"));
});

Deno.test("nothing to commit returns null", async () => {
  const d = await repo();
  const r = await commitStep(d, "step-0003", { touched: [], windows: now(), commands: ["rm gone.R"] }, 10_000_000);
  assertEquals(r.commit, null);
  assertEquals(r.files, []);
});

Deno.test("deleted file is recorded as deleted", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/gone.R`, "1");
  await commitStep(d, "s1", { touched: [], windows: now(), commands: ["rm gone.R"] }, 10_000_000);
  await Deno.remove(`${d}/gone.R`);
  const r = await commitStep(d, "s2", { touched: [], windows: now(), commands: ["rm gone.R"] }, 10_000_000);
  const f = r.files.find((x) => x.path === "gone.R")!;
  assertEquals([f.committed, f.reason], [true, "deleted"]);
});

Deno.test("commits with its own identity when none is configured", async () => {
  const d = await Deno.makeTempDir();
  await git(d, "init", "-q"); // no user.name / user.email
  const empty = await Deno.makeTempFile();
  const prev = Deno.env.get("GIT_CONFIG_GLOBAL");
  Deno.env.set("GIT_CONFIG_GLOBAL", empty); // hide the developer's ~/.gitconfig
  try {
    await Deno.writeTextFile(`${d}/a.R`, "1");
    const r = await commitStep(d, "s", { touched: [], windows: now(), commands: ["rm gone.R"] }, 10_000_000);
    assert(r.commit);
    assertEquals(await git(d, "log", "-1", "--format=%an <%ae>"), "session-agent <session-agent@localhost>");
  } finally {
    if (prev === undefined) Deno.env.delete("GIT_CONFIG_GLOBAL");
    else Deno.env.set("GIT_CONFIG_GLOBAL", prev);
  }
});

// ---- commit only what the step touched ----
const now = (): [number, number][] => [[Date.now() - 5_000, Date.now() + 5_000]];
const hourAgo = new Date(Date.now() - 3_600_000);

Deno.test("a user edit outside the step is reported, not committed", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/mine.txt`, "v1");
  await Deno.writeTextFile(`${d}/a.R`, "1");
  await git(d, "add", "-A");
  await git(d, "commit", "-qm", "base");
  await Deno.writeTextFile(`${d}/mine.txt`, "v2 (my own edit)");
  await Deno.utime(`${d}/mine.txt`, hourAgo, hourAgo);
  await Deno.writeTextFile(`${d}/a.R`, "2");
  const r = await commitStep(d, "s", { touched: ["a.R"], windows: now(), commands: [] }, 10_000_000);
  assert(r.commit);
  assertEquals(await git(d, "show", "--name-only", "--format=", "HEAD"), "a.R");
  assertEquals(r.files.map((f) => f.path), ["a.R"]);
  assertEquals(r.changedOutsideStep, [{ path: "mine.txt", status: "modified" }]);
  assertEquals(await git(d, "status", "--porcelain"), "M mine.txt");
});

Deno.test("untracked files created during a step command are committed; older ones are reported", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/old-notes.md`, "mine");
  await Deno.utime(`${d}/old-notes.md`, hourAgo, hourAgo);
  await Deno.writeTextFile(`${d}/out.csv`, "x\n1\n"); // written "by Rscript" just now
  const r = await commitStep(d, "s", { touched: [], windows: now(), commands: ["Rscript a.R"] }, 10_000_000);
  assert(r.commit);
  assertEquals(await git(d, "ls-files"), "out.csv");
  assertEquals(r.changedOutsideStep, [{ path: "old-notes.md", status: "untracked" }]);
});

Deno.test("changes the user staged stay staged and uncommitted", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/staged.txt`, "mine");
  await Deno.utime(`${d}/staged.txt`, hourAgo, hourAgo);
  await git(d, "add", "staged.txt");
  await Deno.writeTextFile(`${d}/a.R`, "1");
  const r = await commitStep(d, "s", { touched: ["a.R"], windows: [], commands: [] }, 10_000_000);
  assertEquals(await git(d, "show", "--name-only", "--format=", "HEAD"), "a.R");
  assertEquals(await git(d, "diff", "--cached", "--name-only"), "staged.txt");
  assertEquals(r.changedOutsideStep, [{ path: "staged.txt", status: "added" }]);
});

Deno.test("a touched git-ignored file is hashed, not committed, and does not break the commit", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/.gitignore`, "tmp/\n");
  await git(d, "add", ".gitignore");
  await git(d, "commit", "-qm", "base");
  await Deno.mkdir(`${d}/tmp`);
  await Deno.writeTextFile(`${d}/tmp/scratch.txt`, "x");
  await Deno.writeTextFile(`${d}/a.R`, "1");
  const r = await commitStep(d, "s", { touched: ["tmp/scratch.txt", "a.R"], windows: [], commands: [] }, 10_000_000);
  assert(r.commit);
  const f = r.files.find((x) => x.path === "tmp/scratch.txt")!;
  assertEquals([f.committed, f.reason], [false, "ignored"]);
  assertEquals(await git(d, "show", "--name-only", "--format=", "HEAD"), "a.R");
});

Deno.test("a deletion is in the step only when a step command names the file", async () => {
  const d = await repo();
  for (const f of ["gone.R", "mine.R"]) await Deno.writeTextFile(`${d}/${f}`, "1");
  await git(d, "add", "-A");
  await git(d, "commit", "-qm", "base");
  await Deno.remove(`${d}/gone.R`);
  await Deno.remove(`${d}/mine.R`);
  const r = await commitStep(d, "s", { touched: [], windows: now(), commands: ["rm gone.R"] }, 10_000_000);
  assertEquals(await git(d, "show", "--name-status", "--format=", "HEAD"), "D\tgone.R");
  assertEquals(r.changedOutsideStep, [{ path: "mine.R", status: "deleted" }]);
});

Deno.test("a deletion is matched by its path, not by a same-named file elsewhere", async () => {
  const d = await repo();
  await Deno.mkdir(`${d}/x`);
  await Deno.mkdir(`${d}/y`);
  for (const f of ["x/out.csv", "y/out.csv"]) await Deno.writeTextFile(`${d}/${f}`, "1");
  await git(d, "add", "-A");
  await git(d, "commit", "-qm", "base");
  await Deno.remove(`${d}/x/out.csv`); // the user's own deletion
  await Deno.remove(`${d}/y/out.csv`); // the agent's: rm y/out.csv
  const r = await commitStep(d, "s", { touched: [], windows: now(), commands: ["rm y/out.csv"] }, 10_000_000);
  assertEquals(await git(d, "show", "--name-status", "--format=", "HEAD"), "D\ty/out.csv");
  assertEquals(r.changedOutsideStep, [{ path: "x/out.csv", status: "deleted" }]);
});

Deno.test("a recursive delete of a folder a command names is in the step", async () => {
  const d = await repo();
  await Deno.mkdir(`${d}/results/sub`, { recursive: true });
  for (const f of ["results/a.csv", "results/sub/b.csv", "keep.R"]) await Deno.writeTextFile(`${d}/${f}`, "1");
  await git(d, "add", "-A");
  await git(d, "commit", "-qm", "base");
  await Deno.remove(`${d}/results`, { recursive: true });
  const r = await commitStep(d, "s", { touched: [], windows: now(), commands: ["rm -rf results/"] }, 10_000_000);
  assert(r.commit);
  assertEquals((await git(d, "show", "--name-status", "--format=", "HEAD")).split("\n").sort(), ["D\tresults/a.csv", "D\tresults/sub/b.csv"]);
  assertEquals(r.changedOutsideStep, []);
});

// ---- snapshot of uncommitted files: preserved-mtime outputs (cp -p, tar x, rsync -a) ----
Deno.test("a new file with an mtime older than the last snapshot came from a preserving copy: in the step", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/mine.md`, "my lingering edit");
  await Deno.utime(`${d}/mine.md`, hourAgo, hourAgo);
  const snap = { at: Date.now() - 60_000, paths: { "mine.md": hourAgo.getTime() } };
  await Deno.writeTextFile(`${d}/unpacked.csv`, "1,2\n"); // tar x keeps the archive's old mtime
  await Deno.utime(`${d}/unpacked.csv`, hourAgo, hourAgo);
  const r = await commitStep(d, "s", { touched: [], windows: now(), commands: ["tar xf data.tar"], baseline: snap }, 10_000_000);
  assertEquals(await git(d, "show", "--name-only", "--format=", "HEAD"), "unpacked.csv");
  assertEquals(r.changedOutsideStep, [{ path: "mine.md", status: "untracked" }]);
  assertEquals(Object.keys(r.baseline.paths), ["mine.md"], "the snapshot after the step holds what is still uncommitted");
});

Deno.test("a preserved-mtime copy belongs to the step whose command ran when it was created (ctime)", async () => {
  const d = await repo();
  const snap = { at: Date.now() - 60_000, paths: {} };
  await Deno.writeTextFile(`${d}/unpacked.csv`, "1");
  await Deno.utime(`${d}/unpacked.csv`, hourAgo, hourAgo); // created now (ctime), dated an hour ago (mtime)
  // an earlier step of the same record: its command ran 30-20 s ago, not now
  const earlier: [number, number][] = [[Date.now() - 30_000, Date.now() - 20_000]];
  const r = await commitStep(d, "s", { touched: [], windows: earlier, commands: ["Rscript a.R"], baseline: snap }, 10_000_000);
  assertEquals(r.commit, null);
  assertEquals(r.changedOutsideStep, [{ path: "unpacked.csv", status: "untracked" }]);
});

Deno.test("uncommitted step files (large) are in the snapshot, so later steps do not take them as copies", async () => {
  const d = await repo();
  await Deno.writeFile(`${d}/big.bin`, new Uint8Array(20));
  const r = await commitStep(d, "s", { touched: ["big.bin"], windows: now(), commands: [], baseline: { at: Date.now(), paths: {} } }, 10);
  assertEquals(r.files.map((f) => [f.path, f.committed]), [["big.bin", false]]);
  assert("big.bin" in r.baseline.paths, JSON.stringify(r.baseline));
});

Deno.test("snapshot keys are compared in their stored (anonymised) form", async () => {
  const d = await repo();
  await Deno.mkdir(`${d}/notes/alice`, { recursive: true });
  await Deno.writeTextFile(`${d}/notes/alice/x.md`, "mine");
  await Deno.utime(`${d}/notes/alice/x.md`, hourAgo, hourAgo);
  const key = (p: string) => p.replace("alice", "<user>");
  const snap = { at: Date.now() + 1_000, paths: { "notes/<user>/x.md": hourAgo.getTime() } };
  const r = await commitStep(d, "s", { touched: [], windows: now(), commands: ["ls"], baseline: snap, pathKey: key }, 10_000_000);
  assertEquals(r.commit, null);
  assertEquals(Object.keys(r.baseline.paths), ["notes/<user>/x.md"]);
});

Deno.test("without a snapshot (first record) old-mtime files stay outside", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/unpacked.csv`, "1");
  await Deno.utime(`${d}/unpacked.csv`, hourAgo, hourAgo);
  const r = await commitStep(d, "s", { touched: [], windows: now(), commands: ["tar xf data.tar"] }, 10_000_000);
  assertEquals(r.commit, null);
  assertEquals(r.changedOutsideStep, [{ path: "unpacked.csv", status: "untracked" }]);
});

Deno.test("a folder name used as a command word does not claim the user's deletions (R -e, cd src)", async () => {
  const d = await repo();
  await Deno.mkdir(`${d}/R`);
  await Deno.mkdir(`${d}/src`);
  for (const f of ["R/keep.R", "src/old.py", "tmp.txt"]) await Deno.writeTextFile(`${d}/${f}`, "1");
  await git(d, "add", "-A");
  await git(d, "commit", "-qm", "base");
  for (const f of ["R/keep.R", "src/old.py", "tmp.txt"]) await Deno.remove(`${d}/${f}`); // all the user's own
  const r = await commitStep(d, "s", { touched: [], windows: now(), commands: ["R -e 'sessionInfo()'", "cd src && ls", "git rm -q tmp.txt"] }, 10_000_000);
  assertEquals(await git(d, "show", "--name-status", "--format=", "HEAD"), "D\ttmp.txt");
  assertEquals(r.changedOutsideStep.map((o) => o.path).sort(), ["R/keep.R", "src/old.py"]);
});

Deno.test("data/ ignored by .gitignore: files the step wrote there are still hashed; no exclude lines", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/.gitignore`, "/data/\n");
  await git(d, "add", ".gitignore");
  await git(d, "commit", "-qm", "base");
  await Deno.mkdir(`${d}/data`);
  await Deno.writeTextFile(`${d}/data/old.csv`, "mine");
  await Deno.utime(`${d}/data/old.csv`, hourAgo, hourAgo);
  await Deno.writeTextFile(`${d}/data/new.csv`, "a,b\n");
  const r = await commitStep(d, "s", { touched: [], windows: now(), commands: ["Rscript make.R"] }, 10_000_000);
  assertEquals(r.files.map((f) => [f.path, f.committed, f.reason]), [["data/new.csv", false, "data-dir"]]);
  assertEquals(r.files[0].sha256.length, 64);
  let ex = "";
  try {
    ex = await Deno.readTextFile(`${d}/.git/info/exclude`);
  } catch { /* none */ }
  assert(!ex.includes("data"), ex);
});

// ---- robustness: hostile names, hooks, failing commits ----
Deno.test("a large file's name cannot write a wildcard into .git/info/exclude", async () => {
  const d = await repo();
  await Deno.writeFile(`${d}/big\n*`, new Uint8Array(20));
  await commitStep(d, "s1", { touched: ["big\n*"], windows: now(), commands: [] }, 10);
  const ex = await Deno.readTextFile(`${d}/.git/info/exclude`).catch(() => "");
  assert(!ex.split("\n").includes("*"), JSON.stringify(ex));
  await Deno.writeTextFile(`${d}/analysis.R`, "1");
  const r = await commitStep(d, "s2", { touched: ["analysis.R"], windows: now(), commands: [] }, 10_000_000);
  assert(r.commit, "later commits still work");
});

Deno.test("exclude entries are escaped: res[1].csv excludes itself, not res1.csv", async () => {
  const d = await repo();
  await Deno.writeFile(`${d}/res[1].csv`, new Uint8Array(20));
  await commitStep(d, "s", { touched: ["res[1].csv"], windows: now(), commands: [] }, 10);
  await Deno.writeTextFile(`${d}/res1.csv`, "x");
  const ignored = async (p: string) => (await new Deno.Command("git", { args: ["check-ignore", "-q", "--", p], cwd: d }).output()).success;
  assertEquals([await ignored("res[1].csv"), await ignored("res1.csv")], [true, false]);
});

Deno.test("hooks and signing never block or run during a step commit", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/.git/hooks/pre-commit`, "#!/bin/sh\necho blocked >&2\nexit 1\n");
  await Deno.chmod(`${d}/.git/hooks/pre-commit`, 0o755);
  await git(d, "config", "commit.gpgsign", "true");
  await git(d, "config", "gpg.program", "/nonexistent/gpg");
  await Deno.writeTextFile(`${d}/a.R`, "1");
  const r = await commitStep(d, "s", { touched: ["a.R"], windows: now(), commands: [] }, 10_000_000);
  assert(r.commit, "committed despite the failing hook and broken signing");
});

Deno.test("a commit that still fails is reported, not thrown", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/a.R`, "1");
  await Deno.writeTextFile(`${d}/.git/index.lock`, ""); // another git process holds the index
  const r = await commitStep(d, "s", { touched: ["a.R"], windows: now(), commands: [] }, 10_000_000);
  assertEquals(r.commit, null);
  assert(r.commitError && r.commitError.length > 0, "commitError explains it");
  await Deno.remove(`${d}/.git/index.lock`);
});

Deno.test("a file holding a secret is hashed but never committed, and kept out of git add -A", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/env.txt`, "PATH=/bin\nANTHROPIC_API_KEY=sk-ant-" + "api03-AbCdEf0123456789xyz\n");
  await Deno.writeTextFile(`${d}/fit.R`, "1");
  const r = await commitStep(d, "s", { touched: ["env.txt", "fit.R"], windows: now(), commands: ["env > env.txt"] }, 10_000_000);
  const env = r.files.find((f) => f.path === "env.txt")!;
  assertEquals([env.committed, env.reason, env.sha256.length], [false, "secret", 64]);
  assertEquals(await git(d, "show", "--name-only", "--format=", "HEAD"), "fit.R");
  assertEquals((await new Deno.Command("git", { args: ["check-ignore", "-q", "env.txt"], cwd: d }).output()).success, true);
});

Deno.test("not a git repo throws", async () => {
  const d = await Deno.makeTempDir();
  await assertRejects(() => commitStep(d, "s", { touched: [], windows: now(), commands: ["rm gone.R"] }, 1), Error, "not a git repository");
});

// Concurrent agents (others): explicit writes carry their time; shell overlap is ambiguous, after the other rules.
const openNow = (): [number, number][] => [[Date.now() - 1_000, Date.now() + 1_000]];

Deno.test("another agent's explicit write owns a file only if it is the file's latest change", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/cfg.py`, "edited by this step's sed\n");
  await Deno.writeTextFile(`${d}/theirs.py`, "written by the other agent just now\n");
  const hourAgo = Date.now() - 3_600_000;
  const r = await commitStep(d, "s", {
    touched: [], windows: openNow(), commands: ["sed -i s/a/b/ cfg.py"],
    others: { writes: new Map([["cfg.py", hourAgo], ["theirs.py", Date.now()]]), windows: [] },
  }, 10_000_000);
  assertEquals(await git(d, "show", "--name-only", "--format=", "HEAD"), "cfg.py", "an old write by another agent does not own the file");
  assert(r.changedOutsideStep.some((o) => o.path === "theirs.py"), "a current write by another agent does");
});

Deno.test("an ambiguous file keeps the secret, data and large rules (reason and exclude line)", async () => {
  const d = await repo();
  await Deno.mkdir(`${d}/data`);
  await Deno.writeTextFile(`${d}/.gitignore`, "");
  await Deno.writeTextFile(`${d}/env.txt`, "ANTHROPIC_API_KEY=sk-ant-" + "api03-AbCdEf0123456789xyz\n");
  await Deno.writeTextFile(`${d}/data/raw.csv`, "1\n");
  await Deno.writeTextFile(`${d}/shared.csv`, "1\n");
  const r = await commitStep(d, "s", {
    touched: [], windows: openNow(), commands: ["python3 run.py"],
    others: { writes: new Map(), windows: openNow() },
  }, 10_000_000);
  const reason = (p: string) => r.files.find((f) => f.path === p)?.reason;
  assertEquals([reason("env.txt"), reason("data/raw.csv"), reason("shared.csv")], ["secret", "data-dir", "ambiguous"]);
  assertEquals((await new Deno.Command("git", { args: ["check-ignore", "-q", "env.txt"], cwd: d }).output()).success, true, "secret still excluded");
});

Deno.test("a preserved-mtime copy made while another agent's command ran is ambiguous", async () => {
  const d = await repo();
  await Deno.writeTextFile(`${d}/copy.csv`, "1\n");
  const old = new Date(Date.now() - 3_600_000);
  await Deno.utime(`${d}/copy.csv`, old, old); // cp -p: old mtime, ctime now
  const r = await commitStep(d, "s", {
    touched: [], windows: openNow(), commands: ["cp -p src.csv copy.csv"],
    baseline: { at: Date.now() - 1_000, paths: {} },
    others: { writes: new Map(), windows: openNow() },
  }, 10_000_000);
  assertEquals(r.files.find((f) => f.path === "copy.csv")?.reason, "ambiguous");
});
