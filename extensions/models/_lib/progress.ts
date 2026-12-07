/**
 * The recorder's progress: the one aggregate that keeps recording consistent. It is saved as the
 * `_global` cursor record after every step, so a crash repeats a step and never skips or doubles one.
 * Loading migrates older shapes and checks the result against its schema.
 */
import { shortId } from "./hash.ts";
import {
  type Baseline,
  type GlobalCursor,
  GlobalCursorSchema,
  type SubagentCursor,
} from "./schemas.ts";

export type Progress = {
  /** Number of the next step. */
  nextStepIndex: number;
  /** The session `ask` resumes. */
  askSessionId?: string;
  /** Byte position per transcript file. */
  files: Record<string, number>;
  /** What was uncommitted after the last step. */
  baseline?: Baseline;
  /** Byte position per subagent transcript. */
  subagentCursors: Record<string, SubagentCursor>;
  /** Compact ids of the first entry of every recorded step (fork detection). */
  seen: Set<string>;
  /** Last recorded step per session (run metadata attaches there). */
  lastStepBySession: Record<string, string>;
  /** Background commands still running: tool-use id -> start (epoch ms). */
  background: Record<string, number>;
};

/** Compact fork-detection id: 12 hex of SHA-256 (48 bits); an id already in that form is kept. */
export async function seenId(id: string): Promise<string> {
  return /^[0-9a-f]{12}$/.test(id) ? id : await shortId(id);
}

/**
 * Load progress from the stored `_global` record (null on a first run).
 * Migrations: `pendingSubagents` (older records) become cursors read from the start; full-uuid
 * `seenStarts` are compacted; records made before fork detection rebuild their seen set once,
 * through `rebuildSeen` (first-entry ids of the steps already recorded, per transcript position).
 */
export async function loadProgress(
  stored: Record<string, unknown> | null,
  rebuildSeen: (files: Record<string, number>) => Promise<string[]>,
): Promise<Progress> {
  const raw = { ...(stored ?? {}) };
  const pending = (raw.pendingSubagents as
    | Omit<SubagentCursor, "endByte" | "count">[]
    | undefined) ?? [];
  delete raw.pendingSubagents;
  const parsed = GlobalCursorSchema.safeParse({
    nextStepIndex: 0,
    files: {},
    ...raw,
  });
  if (!parsed.success) {
    throw new Error(
      `session-agent: the progress record (_global) is not valid: ${parsed.error.message}`,
    );
  }
  const g = parsed.data;
  // Copied per cursor: the loaded record must not change before it is saved again.
  const subagentCursors: Record<string, SubagentCursor> = Object.fromEntries(
    Object.entries(g.subagentCursors ?? {}).map(([k, c]) => [k, { ...c }]),
  );
  for (const p of pending) {
    subagentCursors[p.transcript] ??= { ...p, endByte: 0, count: 0 };
  }
  const seenIds = stored && !("seenStarts" in stored)
    ? await rebuildSeen(g.files)
    : g.seenStarts ?? [];
  return {
    nextStepIndex: g.nextStepIndex,
    askSessionId: g.askSessionId,
    files: { ...g.files },
    baseline: g.baseline ?? g.snapshot, // older records: "snapshot"
    subagentCursors,
    seen: new Set(await Promise.all(seenIds.map(seenId))),
    lastStepBySession: { ...(g.lastStepBySession ?? {}) },
    background: { ...(g.background ?? {}) },
  };
}

/** The record saved as `_global`. */
export function progressRecord(p: Progress): GlobalCursor {
  return {
    nextStepIndex: p.nextStepIndex,
    askSessionId: p.askSessionId,
    files: p.files,
    baseline: p.baseline,
    subagentCursors: p.subagentCursors,
    seenStarts: [...p.seen],
    lastStepBySession: p.lastStepBySession,
    background: p.background,
  };
}
