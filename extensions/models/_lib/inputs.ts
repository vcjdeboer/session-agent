/**
 * Fingerprint the files a step only read: files opened with the Read tool, and existing project
 * files named as command arguments (`Rscript fit.R data/input.csv`). Files outside the project and
 * the step's own outputs are left out. A file changed after the step ended has no usable hash.
 */
import { sha256Hex } from "./hash.ts";
import type { Command, Input, ToolCall } from "./schemas.ts";

const SLACK_MS = 2_000;

async function insideProject(
  projectDir: string,
  rel: string,
): Promise<string | null> {
  try {
    const root = await Deno.realPath(projectDir);
    const real = await Deno.realPath(`${projectDir}/${rel}`);
    return real === root || real.startsWith(root + "/") ? real : null;
  } catch {
    return null;
  }
}

function toRel(p: string, projectDir: string): string {
  const base = projectDir.replace(/\/+$/, "") + "/";
  return p.startsWith(base) ? p.slice(base.length) : p.replace(/^\.\//, "");
}

export async function collectInputs(
  projectDir: string,
  toolCalls: ToolCall[],
  commands: Command[],
  outputs: Set<string>,
  stepEnd?: number,
): Promise<Input[]> {
  const wanted = new Map<string, Input["via"]>();
  for (const t of toolCalls) {
    const p = (t.input as { file_path?: unknown } | undefined)?.file_path;
    if (t.name === "Read" && typeof p === "string") {
      wanted.set(toRel(p, projectDir), "read");
    }
  }
  for (const c of commands) {
    for (const tok of c.command.split(/[\s'"=;|&()<>]+/)) {
      if (
        !tok || tok.startsWith("-") || tok.startsWith("~") || tok.includes("$")
      ) continue;
      const rel = toRel(tok, projectDir);
      if (rel.startsWith("/") || !wanted.has(rel) && rel.length > 255) continue;
      if (!wanted.has(rel)) wanted.set(rel, "argument");
    }
  }
  const out: Input[] = [];
  for (const [path, via] of wanted) {
    if (outputs.has(path) || path.startsWith("/") || path.startsWith("..")) {
      continue;
    }
    const real = await insideProject(projectDir, path);
    if (!real) continue;
    let stat: Deno.FileInfo;
    try {
      stat = await Deno.stat(real);
    } catch {
      continue;
    }
    if (!stat.isFile) continue;
    const mtime = stat.mtime?.getTime() ?? 0;
    if (stepEnd !== undefined && mtime > stepEnd + SLACK_MS) {
      out.push({
        path,
        via,
        sha256: "",
        bytes: stat.size,
        reason: "changed-later",
      });
      continue;
    }
    using f = await Deno.open(real, { read: true });
    out.push({
      path,
      via,
      sha256: await sha256Hex(f.readable),
      bytes: stat.size,
    });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
