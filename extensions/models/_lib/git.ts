/**
 * Commit what a step changed, and only that: the files its tool calls touched, files its commands
 * wrote (changed during a command's time window) and deletions its commands name. Every step file
 * is hashed (large/data files: hashed, not committed). Other changes are reported, not committed.
 */
import { sha256Hex } from "./hash.ts";
import { containsSecret } from "./anonymise.ts";

import type { Baseline, FileRecord, OutsideChange } from "./schemas.ts";
export type { Baseline, FileRecord, OutsideChange };

export type StepScope = {
  /** Project-relative paths the step's (and its subagents') file tools wrote. */
  touched: string[];
  /** [start, end] in epoch ms of each command the step ran. */
  windows: [number, number][];
  /** The command lines the step ran (a deletion is in the step when one of them names the file). */
  commands: string[];
  /** What was left uncommitted at the previous record; absent on the first record. */
  baseline?: Baseline;
  /** How a path is stored in the baseline (the recorder anonymises its state); default as is. */
  pathKey?: (path: string) => string;
  /** When the step ended (epoch ms). A step file changed after that holds a later version: not pinned. */
  stepEnd?: number;
  /**
   * Later steps recorded in the same run (a catch-up): the files they touched and when their commands
   * ran. A file one of them could have written holds an uncertain version for this step: not pinned
   * here; the later step claims it by the same rule (touched, or changed while its command ran).
   */
  later?: { touched: Set<string>; windows: [number, number][] };
  /**
   * Other agents working at the same time (the main session, subagents): when their file tools last
   * wrote each file (not yet recorded), and when their commands ran. A file whose latest change is
   * another agent's explicit write is that agent's, never this step's by time window alone. A file
   * that changed while both this step's and another agent's commands ran has no known owner: hashed,
   * not committed (reason ambiguous), after the data, large and secret rules.
   */
  others?: { writes: Map<string, number>; windows: [number, number][] };
};

/** File-system clocks and transcript timestamps differ slightly; widen each command window. */
const SLACK_MS = 2_000;

async function git(
  dir: string,
  args: string[],
): Promise<{ ok: boolean; out: string; err: string }> {
  // swamp-quality-ignore deno-command: git is how each step's files are committed (fixed subcommands, argument array, no shell; hooks and signing off for commits)
  const o = await new Deno.Command("git", {
    args,
    cwd: dir,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    ok: o.success,
    out: new TextDecoder().decode(o.stdout),
    err: new TextDecoder().decode(o.stderr),
  };
}

/**
 * A .git/info/exclude line matching exactly this path: glob and comment characters escaped.
 * A name with a line break cannot be expressed (it would add its own rules), so it gets none.
 */
function excludeLine(path: string): string | null {
  if (/[\n\r]/.test(path)) return null;
  const escaped = path.replace(/[\\*?[\]!#]/g, "\\$&").replace(
    / +$/,
    (s) => s.replace(/ /g, "\\ "),
  );
  return `/${escaped}`;
}

/** Text files up to this size are scanned for secrets before they are committed. */
const SECRET_SCAN_BYTES = 5_000_000;

/** A file that holds a key or token in a known format (env dumps, config files) is never committed. */
async function holdsSecret(path: string, size: number): Promise<boolean> {
  if (size > SECRET_SCAN_BYTES) return false;
  try {
    const bytes = await Deno.readFile(path);
    if (bytes.subarray(0, 8000).includes(0)) return false; // binary
    return containsSecret(new TextDecoder().decode(bytes));
  } catch {
    return false;
  }
}

/** The files a commit holds, hashed from the committed content (not from today's working tree). */
async function filesOfCommit(dir: string, sha: string): Promise<FileRecord[]> {
  const r = await git(dir, [
    "show",
    "--name-status",
    "--format=",
    "-z",
    "--no-renames",
    sha,
  ]);
  const parts = r.out.split("\0").filter(Boolean);
  const out: FileRecord[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [status, path] = [parts[i], parts[i + 1]];
    if (status.startsWith("D")) {
      out.push({
        path,
        sha256: "",
        bytes: 0,
        committed: true,
        reason: "deleted",
      });
      continue;
    }
    // swamp-quality-ignore deno-command: git show of a path from git's own output, to hash a committed file (argument array, no shell)
    const blob = await new Deno.Command("git", {
      args: ["show", `${sha}:${path}`],
      cwd: dir,
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!blob.success) continue;
    out.push({
      path,
      sha256: await sha256Hex(blob.stdout),
      bytes: blob.stdout.length,
      committed: true,
    });
  }
  return out;
}

async function sha256File(path: string): Promise<string> {
  using f = await Deno.open(path, { read: true });
  return await sha256Hex(f.readable);
}

/** Paths git reports as changed (not ignored), relative to the repo root. */
async function changedPaths(
  dir: string,
): Promise<{ path: string; status: OutsideChange["status"] }[]> {
  const r = await git(dir, [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=all",
  ]);
  const parts = r.out.split("\0").filter(Boolean);
  const out: { path: string; status: OutsideChange["status"] }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2);
    const status = code === "??"
      ? "untracked"
      : code.includes("D")
      ? "deleted"
      : code[0] === "A"
      ? "added"
      : "modified";
    out.push({ path: parts[i].slice(3), status });
    if (code.startsWith("R") || code.startsWith("C")) i++; // skip rename source
  }
  return out;
}

const DELETERS = new Set(["rm", "rmdir", "unlink", "mv", "trash", "shred"]);
const SKIP = new Set(["sudo", "env", "command", "exec", "nohup", "time"]);

/** The arguments of the deleting commands in a command line (rm, git rm, find … -delete, …); options left out. */
function deletedArgs(command: string): string[] {
  const out: string[] = [];
  for (const seg of command.split(/&&|\|\||;|\||\n/)) {
    const toks = seg.trim().split(/[\s'"()<>]+/).filter(Boolean);
    let i = 0;
    while (
      i < toks.length &&
      (SKIP.has(toks[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i]))
    ) i++;
    const word = (toks[i] ?? "").split("/").pop()!;
    let args: string[] = [];
    if (DELETERS.has(word)) args = toks.slice(i + 1);
    else if (word === "git" && ["rm", "mv", "clean"].includes(toks[i + 1])) {
      args = toks.slice(i + 2);
    } else if (word === "find" && toks.includes("-delete")) {
      args = toks.slice(i + 1);
    }
    out.push(
      ...args.filter((t) => !t.startsWith("-")).map((t) =>
        t.replace(/^\.\//, "").replace(/\/+$/, "")
      ).filter(Boolean),
    );
  }
  return out;
}

/**
 * A deleting command names the file (its path, or its bare name after a cd) or one of its parent
 * folders (rm -rf results/). A word elsewhere in a command (R -e, cd src) never counts.
 */
function namedIn(commands: string[], path: string): boolean {
  const base = path.split("/").pop()!;
  const parents = path.split("/").slice(0, -1).map((_, i, a) =>
    a.slice(0, i + 1).join("/")
  );
  return commands.flatMap(deletedArgs).some((t) =>
    t === path || t === base || t.endsWith(`/${path}`) ||
    parents.some((p) => t === p || t.endsWith(`/${p}`))
  );
}

/** What is still uncommitted after this step, for the next step's preserved-mtime check. */
async function baselineOf(
  projectDir: string,
  uncommitted: string[],
  key: (p: string) => string,
): Promise<Baseline> {
  const paths: Record<string, number> = {};
  for (const p of uncommitted) {
    try {
      paths[key(p)] =
        (await Deno.stat(`${projectDir}/${p}`)).mtime?.getTime() ?? 0;
    } catch {
      paths[key(p)] = 0; // deleted
    }
  }
  return { at: Date.now(), paths };
}

export async function commitStep(
  projectDir: string,
  stepLabel: string,
  scope: StepScope,
  largeFileBytes: number,
): Promise<
  {
    commit: string | null;
    commitError?: string;
    files: FileRecord[];
    changedOutsideStep: OutsideChange[];
    baseline: Baseline;
  }
> {
  const inside = await git(projectDir, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.out.trim() !== "true") {
    throw new Error(`session-agent: ${projectDir} is not a git repository`);
  }
  const changed = new Map(
    (await changedPaths(projectDir)).map((c) => [c.path, c.status]),
  );
  const inWindow = (ms: number) =>
    scope.windows.some(([a, b]) => ms >= a - SLACK_MS && ms <= b + SLACK_MS);

  const files: FileRecord[] = [];
  const outside: OutsideChange[] = [];
  const key = scope.pathKey ?? ((p: string) => p);
  const uncommittedStepFiles: string[] = [];
  // What stays uncommitted after this step (the user's changes and the step's large files), for the next step.
  const baselineAfter = () =>
    baselineOf(projectDir, [
      ...outside.map((o) => o.path),
      ...uncommittedStepFiles,
    ], key);
  const toCommit: string[] = [];
  const exclude: string[] = [];
  const touched = new Set(scope.touched);
  // data/ is git-ignored in the template: git status no longer lists it, so look there explicitly.
  const ignoredData = (await git(projectDir, [
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--",
    "data",
  ]))
    .out.split("\0").filter(Boolean);
  for (const path of new Set([...touched, ...changed.keys(), ...ignoredData])) {
    const status = changed.get(path);
    if (path.startsWith("/") || path.startsWith("../")) {
      // written outside the project: hashed if it still exists, never committed
      try {
        const st = await Deno.stat(path);
        if (st.isFile) {
          files.push({
            path,
            sha256: await sha256File(path),
            bytes: st.size,
            committed: false,
            reason: "outside",
          });
        }
      } catch { /* gone */ }
      continue;
    }
    const abs = `${projectDir}/${path}`;
    if (status === "deleted") {
      if (touched.has(path) || namedIn(scope.commands, path)) {
        files.push({
          path,
          sha256: "",
          bytes: 0,
          committed: true,
          reason: "deleted",
        });
        toCommit.push(path);
      } else outside.push({ path, status });
      continue;
    }
    let stat: Deno.FileInfo;
    try {
      stat = await Deno.stat(abs);
    } catch {
      continue; // touched but gone: nothing to record
    }
    if (!stat.isFile) continue;
    const isIgnoredData = status === undefined && !touched.has(path);
    const mtime = stat.mtime?.getTime() ?? 0;
    // New since the last baseline, yet older than it: a copy that kept the original mtime (cp -p, tar x).
    const snap = scope.baseline;
    // The ctime (set when the copy is made; a copy cannot keep it) must fall in one of this step's command windows.
    const ctime = stat.ctime?.getTime() ?? 0;
    const preserved = !!snap && scope.commands.length > 0 &&
      (status === "untracked" || status === "modified") &&
      !(key(path) in snap.paths) && mtime < snap.at && inWindow(ctime);
    const inStep = touched.has(path) || inWindow(mtime) || preserved;
    // Written explicitly by another agent (and not by this step): that agent's file.
    const othersOwn = !touched.has(path) &&
      (scope.others?.writes.get(path) ?? -Infinity) >= mtime - SLACK_MS;
    if (!inStep || othersOwn) {
      if (!isIgnoredData) outside.push({ path, status: status! });
      continue;
    }
    const inOthers = (ms: number) =>
      !!scope.others?.windows.some(([a, b]) =>
        ms >= a - SLACK_MS && ms <= b + SLACK_MS
      );
    // A preserved-mtime copy is in the step by its ctime: test that against the others too.
    const othersWindow = !touched.has(path) &&
      (inOthers(mtime) || (preserved && inOthers(ctime)));
    // Recorded late (a catch-up): the file changed again after this step ended, so what is on disk
    // is a later version. Its content at this step's boundary is unavailable; the later step pins it.
    const laterMayHaveWritten = !!scope.later &&
      (scope.later.touched.has(path) ||
        scope.later.windows.some(([a, b]) =>
          mtime >= a - SLACK_MS && mtime <= b + SLACK_MS
        ));
    if (
      laterMayHaveWritten ||
      (scope.stepEnd !== undefined && mtime > scope.stepEnd + SLACK_MS)
    ) {
      files.push({
        path,
        sha256: "",
        bytes: stat.size,
        committed: false,
        reason: "changed-later",
      });
      if (status !== undefined) uncommittedStepFiles.push(path);
      continue;
    }
    const rec: FileRecord = {
      path,
      sha256: await sha256File(abs),
      bytes: stat.size,
      committed: true,
    };
    if (path === "data" || path.startsWith("data/")) {
      Object.assign(rec, { committed: false, reason: "data-dir" });
    } else if (stat.size > largeFileBytes) {
      Object.assign(rec, { committed: false, reason: "large" });
    } else if (await holdsSecret(abs, stat.size)) {
      Object.assign(rec, { committed: false, reason: "secret" });
    } else if (
      status === undefined &&
      (await git(projectDir, ["check-ignore", "-q", "--", path])).ok
    ) {
      Object.assign(rec, { committed: false, reason: "ignored" });
    }
    if (rec.committed && othersWindow) {
      Object.assign(rec, { committed: false, reason: "ambiguous" });
    }
    if (rec.committed && status !== undefined) toCommit.push(path);
    if (!rec.committed && status !== undefined) uncommittedStepFiles.push(path);
    // Keep uncommitted step files out of the user's own `git add -A` (data/ only where no .gitignore covers it).
    if (
      status !== undefined &&
      (rec.reason === "data-dir" || rec.reason === "large" ||
        rec.reason === "secret")
    ) {
      const line = excludeLine(path);
      if (line) exclude.push(line);
    }
    files.push(rec);
  }
  if (exclude.length) {
    const ex = `${projectDir}/.git/info/exclude`;
    let cur = "";
    try {
      cur = await Deno.readTextFile(ex);
    } catch { /* new file */ }
    const add = exclude.filter((l) => !cur.split("\n").includes(l));
    if (add.length) {
      await Deno.mkdir(`${projectDir}/.git/info`, { recursive: true });
      await Deno.writeTextFile(
        ex,
        (cur && !cur.endsWith("\n") ? "\n" : "") + add.join("\n") + "\n",
        { append: true },
      );
    }
  }
  // Nothing new to commit: after a crash the step may already have its commit; find it by its message.
  const earlier = async () =>
    (await git(projectDir, [
      "log",
      "-1",
      "--format=%H",
      `--grep=^session-agent: ${stepLabel.replace(/[^A-Za-z0-9_-]/g, ".")}$`,
    ])).out.trim() || null;
  // A recovered commit also restores the file list: files it holds that are no longer "changed"
  // (a command created and the crashed run committed them) are rebuilt from the commit itself.
  const recovered = async () => {
    const sha = await earlier();
    if (sha) {
      const known = new Set(files.map((f) => f.path));
      for (const f of await filesOfCommit(projectDir, sha)) {
        if (!known.has(f.path)) files.push(f);
      }
    }
    return sha;
  };
  if (!toCommit.length) {
    return {
      commit: await recovered(),
      files,
      changedOutsideStep: outside,
      baseline: await baselineAfter(),
    };
  }
  // A failure is reported on the step (commitError), never thrown: a throw would retry the same step for ever.
  const failed = async (commitError: string) => {
    for (const f of files) if (toCommit.includes(f.path)) f.committed = false;
    return {
      commit: null,
      commitError,
      files,
      changedOutsideStep: outside,
      baseline: await baselineAfter(),
    };
  };
  const add = await git(projectDir, ["add", "-A", "--", ...toCommit]);
  if (!add.ok) return await failed(`git add failed: ${add.err.trim()}`);
  if (
    (await git(projectDir, ["diff", "--cached", "--quiet", "--", ...toCommit]))
      .ok
  ) {
    return {
      commit: await recovered(),
      files,
      changedOutsideStep: outside,
      baseline: await baselineAfter(),
    };
  }
  // --only: commit just the step's paths; anything the user staged stays staged.
  // Step commits are the agent's, and must work without a configured identity. No hooks or signing:
  // a failing hook (or one the agent wrote into .git/hooks) must neither block recording nor run here.
  const c = await git(projectDir, [
    "-c",
    "user.name=session-agent",
    "-c",
    "user.email=session-agent@localhost",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--no-verify",
    "-q",
    "-m",
    `session-agent: ${stepLabel}`,
    "--only",
    "--",
    ...toCommit,
  ]);
  if (!c.ok) return await failed(`git commit failed: ${c.err.trim()}`);
  const commit = (await git(projectDir, ["rev-parse", "HEAD"])).out.trim();
  return {
    commit,
    files,
    changedOutsideStep: outside,
    baseline: await baselineAfter(),
  };
}
