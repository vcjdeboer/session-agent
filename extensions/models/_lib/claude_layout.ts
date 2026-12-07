/**
 * Claude Code's on-disk layout, in one place. When Claude Code changes how it stores sessions, this
 * module (with transcript.ts and subagents.ts) is what changes; the recorder only asks it questions.
 *
 *   <config>/projects/<encoded project dir>/<session>.jsonl            a session transcript
 *   <config>/projects/<encoded project dir>/<session>/tool-results/*   outputs too large to keep inline
 *   <config>/projects/<encoded project dir>/<session>/subagents/agent-<id>.{jsonl,meta.json}
 */

/** Claude Code's folder name for a working directory. */
export const encodeProjectDir = (p: string) => p.replace(/[^A-Za-z0-9]/g, "-");

/** The folder holding a project's session transcripts. */
export const transcriptDir = (transcriptRoot: string, projectDir: string) =>
  `${transcriptRoot}/${encodeProjectDir(projectDir)}`;

/** A subagent transcript (<session>/subagents/agent-x.jsonl) saves large outputs in its main session folder. */
export const rootSessionDir = (subagentTranscript: string) =>
  subagentTranscript.replace(/\/subagents\/[^/]+$/, "");

const metaOf = (subagentTranscript: string) =>
  subagentTranscript.replace(/\.jsonl$/, ".meta.json");

/**
 * The session transcripts to read: the one named, or every one in the folder, oldest change first.
 * A named session whose file is missing gives none (and is logged).
 */
export async function listTranscripts(
  dir: string,
  sessionId: string | undefined,
  log: { info(msg: string): void },
): Promise<string[]> {
  if (sessionId) {
    const p = `${dir}/${sessionId}.jsonl`;
    try {
      if ((await Deno.stat(p)).isFile) return [p];
    } catch { /* missing: logged below */ }
    log.info(`no transcript for session ${sessionId}; nothing recorded`);
    return [];
  }
  const files: { p: string; m: number }[] = [];
  try {
    for await (const e of Deno.readDir(dir)) {
      if (e.isFile && e.name.endsWith(".jsonl")) {
        const p = `${dir}/${e.name}`;
        files.push({ p, m: (await Deno.stat(p)).mtime?.getTime() ?? 0 });
      }
    }
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  return files.sort((a, b) => a.m - b.m).map((f) => f.p);
}

/** Whether a subagent has finished (its meta says so; teammates carry no flag and count as finished). */
export async function subagentFinished(
  subagentTranscript: string,
): Promise<boolean> {
  try {
    return JSON.parse(await Deno.readTextFile(metaOf(subagentTranscript)))
      .finished !== false;
  } catch {
    return false; // no meta yet
  }
}

/** Transcript size + meta mtime of a subagent ("" when unreadable): stat only, no file is read. */
export async function subagentSeenKey(
  subagentTranscript: string,
): Promise<string> {
  try {
    const t = await Deno.stat(subagentTranscript);
    let m = 0;
    try {
      m = (await Deno.stat(metaOf(subagentTranscript))).mtime?.getTime() ?? 0;
    } catch { /* no meta yet */ }
    return `${t.size}:${m}`;
  } catch {
    return "";
  }
}
