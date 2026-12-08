/**
 * @vcjdeboer/session-agent — the Converse member of the session-* suite.
 *
 * After every agent step (the agent is idle), `record` reads the Claude Code
 * session transcript from a stored cursor and writes one step record per
 * completed step, plus linked subagent records and environment snapshots.
 * Agents are recorded, not reproduced. Recording never calls a model.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { readEntries, sessionDirFor } from "./_lib/transcript.ts";
import {
  activityOf,
  buildSteps,
  type Command,
  MAX_COMMAND_MS,
  type StepDraft,
  type ToolCall,
} from "./_lib/step.ts";
import {
  detectInterpreters,
  type EnvSnapshot,
  snapshotPython,
  snapshotR,
} from "./_lib/env.ts";
import { commitStep } from "./_lib/git.ts";
import { findSubagents } from "./_lib/subagents.ts";
import { collectInputs } from "./_lib/inputs.ts";
import { sha256Hex, shortId } from "./_lib/hash.ts";
import { loadProgress, progressRecord, seenId } from "./_lib/progress.ts";
import {
  listTranscripts,
  rootSessionDir,
  subagentFinished,
  subagentSeenKey,
  transcriptDir,
} from "./_lib/claude_layout.ts";
import { type Anonymiser, anonymiser } from "./_lib/anonymise.ts";
import { setupProject } from "./_lib/setup.ts";
import { webCounts, type WebRow, webSection } from "./_lib/report_web.ts";
import {
  RESOURCE_SCHEMAS,
  type StepRecord,
  type SubagentIncompleteRecord,
  type SubagentTurnRecord,
  type ToolOutputRecord,
} from "./_lib/schemas.ts";

/** Global arguments of a recorder behavior: the project folder and recording options. */
export const GlobalArgsSchema = z.object({
  projectDir: z.string().describe(
    "Absolute path of the project folder (a git repo)",
  ),
  transcriptRoot: z.string().optional().describe(
    "Claude Code projects folder; default <projectDir>/.agent-home/.claude/projects",
  ),
  anonymise: z.boolean().optional().describe(
    "Replace the project folder with <project>, the home folder with ~ and any other user name with <user> in everything recorded; default true",
  ),
  largeFileBytes: z.number().int().positive().optional().describe(
    "Files larger than this are hashed but not committed; default 10000000",
  ),
  maxInlineChars: z.number().int().positive().optional().describe(
    "Tool results longer than this keep only head and tail in the step; the full text goes to an output record; default 64000",
  ),
});
/** The validated global arguments of a recorder. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments of `report`: where to write the Markdown summary. */
export const ReportArgsSchema = z.object({
  outFile: z.string().optional().describe(
    "Where to write the Markdown report; default <projectDir>/export/report.md",
  ),
});
/** Arguments of `exportTranscripts`: where to write the anonymised transcript copies. */
export const ExportArgsSchema = z.object({
  outDir: z.string().optional().describe(
    "Where to write the anonymised copies; default <projectDir>/export/transcripts",
  ),
});
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
/** Arguments of `setup`: the Claude CLI version and model the launchers use, the vault and the runner behavior. */
export const SetupArgsSchema = z.object({
  claudeVersion: z.string().regex(/^\d+\.\d+\.\d+$/).describe(
    "Exact Claude Code CLI version the launchers use, e.g. 2.1.337 (`claude --version` shows yours); another version is refused, never substituted",
  ),
  model: z.string().regex(PLAIN_NAME).describe(
    "Model the launchers select explicitly, e.g. claude-sonnet-5-5",
  ),
  vault: z.string().regex(PLAIN_NAME).optional().describe(
    "Swamp vault that holds anthropic-api-key; default project-vault. Setup writes only its name",
  ),
  runner: z.string().regex(PLAIN_NAME).optional().describe(
    "The @swamp/agent-runner behavior headless ./ask uses; default agent",
  ),
});
/** Arguments of `record`: an optional session, and the agent-runner run result of an `./ask` turn. */
export const RecordArgsSchema = z.object({
  sessionId: z.string().optional().describe(
    "Session to record; default the most recent transcript",
  ),
  run: z.object({
    sessionId: z.string().optional().describe(
      "Claude Code session of the turn",
    ),
    exitCode: z.number().optional().describe("The agent's exit code"),
    capacityStop: z.boolean().optional().describe(
      "The run stopped on a usage limit, rate limit or overload",
    ),
    // Kept whole (token counts per model vary by provider); only costUsd is read.
    usage: z.record(z.string(), z.unknown())
      .refine((u) => u.costUsd === undefined || typeof u.costUsd === "number", {
        message: "usage.costUsd must be a number",
      })
      .optional()
      .describe("Token usage and cost, as agent-runner reports it"),
  }).optional().describe(
    "The @swamp/agent-runner run result of this turn (the workflows pass steps.run.outputs); attached to the session's newest step",
  ),
});

/**
 * The `@vcjdeboer/session-agent` behavior type: `record` (one step record per completed agent step),
 * `setup` (prepare a project from the shipped template), `report` and `exportTranscripts`.
 */
export const model = {
  type: "@vcjdeboer/session-agent",
  version: "2026.12.08.1",
  upgrades: [
    {
      toVersion: "2026.12.07.9",
      description: "Version bump, no global-argument changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.07.10",
      description: "Version bump, no global-argument changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.07.11",
      description: "Version bump, no global-argument changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.08.1",
      description:
        "Web capture (toolCalls[].web) and report web section; no global-argument changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    step: {
      description:
        "SENSITIVE: one completed agent step: prompt, reply, commands with results, files (with git commit), environment, subagents, tokens. Instance key = step-NNNN.",
      schema: RESOURCE_SCHEMAS.step,
      lifetime: "infinite",
      garbageCollection: 1000,
      sensitive: true,
    },
    subagent: {
      description:
        "SENSITIVE: one subagent run, linked to the step that launched it. Instance key = step-NNNN-<agentId>.",
      schema: RESOURCE_SCHEMAS.subagent,
      lifetime: "infinite",
      garbageCollection: 1000,
      sensitive: true,
    },
    environment: {
      description:
        "An R or Python environment (version, path, full package list), written once per identity (language, version, interpreter path, packages). Instance key = <language>-<hash12>; steps name it in environment.*.record.",
      schema: RESOURCE_SCHEMAS.environment,
      lifetime: "infinite",
      garbageCollection: 1000,
    },
    toolOutput: {
      description:
        "SENSITIVE: the full text of one tool result too long to keep inline in its step, with its SHA-256. Instance key = <step or subagent>-<toolUseId>.",
      schema: RESOURCE_SCHEMAS.toolOutput,
      lifetime: "infinite",
      garbageCollection: 1000,
      sensitive: true,
    },
    cursor: {
      description:
        "The recorder's progress (instance _global). Older versions also wrote an informational position per transcript file (instance = file name); those are still read.",
      schema: RESOURCE_SCHEMAS.cursor,
      lifetime: "infinite",
      garbageCollection: 100,
    },
  },
  methods: {
    record: {
      description:
        "Record every completed agent step since the last call, from the Claude Code session transcript.",
      arguments: RecordArgsSchema,
      execute: (
        args: z.infer<typeof RecordArgsSchema>,
        context: RecordContext,
      ) => record(args, context),
    },
    setup: {
      description:
        "Prepare projectDir for recorded Claude Code conversations from the files shipped with this extension: the ./agent-claude and ./ask launchers, the clean Claude profile with the recording hook, project instructions (CLAUDE.md), ignore rules and .agent-home/session-agent.conf (recorder, vault, runner, Claude CLI version, model). Safe to rerun; never touches secrets.",
      arguments: SetupArgsSchema,
      execute: (
        args: z.infer<typeof SetupArgsSchema>,
        context: RecordContext,
      ) => setup(args, context),
    },
    exportTranscripts: {
      description:
        "Write anonymised copies of this project's raw Claude Code transcripts (for publication). The originals are not changed.",
      arguments: ExportArgsSchema,
      execute: (
        args: z.infer<typeof ExportArgsSchema>,
        context: RecordContext,
      ) => exportTranscripts(args, context),
    },
    report: {
      description:
        "Write a readable Markdown summary of the recorded steps, per session, from the step records (anonymised unless the anonymise argument is false).",
      arguments: ReportArgsSchema,
      execute: (
        args: z.infer<typeof ReportArgsSchema>,
        context: RecordContext,
      ) => report(args, context),
    },
  },
};

/** A written data instance, as swamp returns it. */
export interface DataHandle {
  readonly name: string;
  readonly tags?: Record<string, string>;
}

/** The swamp method context this model uses. */
export interface RecordContext {
  /** Aborted when the run is cancelled; checked before every step. */
  readonly signal: AbortSignal;
  readonly globalArgs: GlobalArgs;
  readonly logger: { info(msg: string, props?: Record<string, unknown>): void };
  writeResource(
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ): Promise<DataHandle>;
  readResource(
    name: string,
    version?: number,
  ): Promise<Record<string, unknown> | null>;
  /** Test seam: replaces the live R/Python snapshot. */
  envSnapshot?: {
    r: (dir: string) => Promise<EnvSnapshot>;
    python: (i: string, dir: string) => Promise<EnvSnapshot>;
  };
  /** swamp: path of a file shipped with the extension (additionalFiles, binaries). Used by setup. */
  extensionFile?: (path: string) => string;
  /** swamp: this behavior instance (its name is the recorder name). */
  definition?: { name: string };
  /** swamp: root of the swamp repo the method runs in. */
  repoDir?: string;
}

/** What every method returns: the data it wrote. */
export type MethodResult = { dataHandles: DataHandle[] };

const pad = (i: number) => String(i).padStart(4, "0");
const GLOBAL = "_global";

async function environmentFor(
  commands: string[],
  dir: string,
  ctx: RecordContext,
): Promise<StepRecord["environment"]> {
  const snap = ctx.envSnapshot ?? { r: snapshotR, python: snapshotPython };
  const found = detectInterpreters(commands);
  const snaps: [string, EnvSnapshot][] = [];
  if (found.r) snaps.push(["R", await snap.r(dir)]);
  for (const i of found.python) snaps.push([i, await snap.python(i, dir)]);
  const summary: StepRecord["environment"] = {};
  for (const [key, s] of snaps) {
    summary[key] = {
      status: s.status,
      version: s.version,
      packagesHash: s.packagesHash,
      interpreter: s.interpreter,
      error: s.error,
    };
    if (s.status === "ok" && s.packagesHash) {
      // Identity covers the interpreter, not only its packages: two Pythons with identical package
      // lists are different environments.
      const ident = JSON.stringify([
        s.language,
        s.version ?? "",
        s.path ?? "",
        s.packagesHash,
      ]);
      const name = `${s.language}-${await shortId(ident)}`;
      summary[key].record = name;
      if (!(await ctx.readResource(name))) {
        await ctx.writeResource("environment", name, s);
      }
    }
  }
  return summary;
}

const stepFields = (d: StepDraft) => ({
  index: d.index,
  status: d.status,
  trigger: d.trigger,
  sessionId: d.sessionId,
  input: d.input,
  output: d.output,
  commands: d.commands,
  // A Bash result is stored once: in commands[] (same toolUseId), not again in toolCalls[].
  toolCalls: d.toolCalls.map((
    { result, ...t },
  ) => (t.name === "Bash" ? t : { ...t, result })),
  tokens: d.tokens,
  model: d.model,
  claudeCodeVersion: d.claudeCodeVersion,
  startedAt: d.startedAt,
  endedAt: d.endedAt,
});

/**
 * Keep tool results readable: a result longer than `limit` keeps its head and tail inline (in toolCalls
 * and commands); its full text goes once into an `output` record. The hash is over the stored
 * (anonymised) text, so it can be checked against that record.
 */
async function capOutputs(
  d: StepDraft,
  owner: string,
  limit: number,
  anon: Anonymiser,
) {
  const outputs: { name: string; data: Record<string, unknown> }[] = [];
  const short = new Map<string, { text: string; name: string }>();
  for (const t of d.toolCalls) {
    if (t.result.length <= limit) continue;
    const name = `${owner}-${t.id}`;
    const full = anon.text(t.result);
    const sha256 = await sha256Hex(full);
    const half = Math.floor(limit / 2);
    // Cut the anonymised text: a cut through a raw path would leave a fragment no rule can mask.
    const text = full.length <= limit
      ? full
      : `${full.slice(0, half)}\n…[${
        full.length - 2 * half
      } chars omitted; full text in output record ${name}]…\n${
        full.slice(-half)
      }`;
    short.set(t.id, { text, name });
    outputs.push({
      name,
      data: {
        owner,
        toolUseId: t.id,
        tool: t.name,
        chars: full.length,
        sha256,
        text: full,
      } satisfies ToolOutputRecord,
    });
  }
  if (!short.size) return { d, outputs };
  return {
    d: {
      ...d,
      toolCalls: d.toolCalls.map((t) =>
        short.has(t.id) ? { ...t, result: short.get(t.id)!.text } : t
      ),
      commands: d.commands.map((c) => {
        const s = c.toolUseId ? short.get(c.toolUseId) : undefined;
        return s ? { ...c, result: s.text, toolOutputRecord: s.name } : c;
      }),
    },
    outputs,
  };
}

/** A command's run time in epoch ms (an unfinished command runs until the step's end). */
function commandWindow(c: Command, stepEnd?: string): [number, number] | null {
  const a = Date.parse(c.startedAt ?? "");
  const b = Date.parse(c.endedAt ?? stepEnd ?? c.startedAt ?? "");
  return Number.isFinite(a) && Number.isFinite(b) ? [a, Math.max(a, b)] : null;
}

const realOr = async (p: string) => {
  try {
    return await Deno.realPath(p);
  } catch {
    return p;
  }
};

/** The anonymiser for this project: both spellings (as given and resolved) of the project and home folders. */
async function anonymiserFor(
  g: GlobalArgs,
  projectDir: string,
): Promise<Anonymiser> {
  let home: string | undefined;
  try {
    home = Deno.env.get("HOME");
  } catch {
    /* no env permission: generic /Users/<name> masking still applies */
  }
  const homes = home ? [home, await realOr(home)] : [];
  // Claude Code's git-status context names the git user; mask it with the user name.
  const names: string[] = [];
  for (const key of ["user.name", "user.email"]) {
    try {
      // swamp-quality-ignore deno-command: git config --get user.name/user.email (fixed keys, argument array, no shell) to mask the git identity in records
      const o = await new Deno.Command("git", {
        args: ["config", "--get", key],
        cwd: projectDir,
        stdout: "piped",
        stderr: "null",
      }).output();
      const v = new TextDecoder().decode(o.stdout).trim();
      if (o.success && v) names.push(v);
    } catch { /* no git: nothing to add */ }
  }
  return anonymiser({
    projectDirs: [projectDir, await realOr(projectDir)],
    homes,
    names,
    enabled: g.anonymise !== false,
  });
}

function locations(g: GlobalArgs) {
  const projectDir = g.projectDir.replace(/\/+$/, "");
  const root = g.transcriptRoot ?? `${projectDir}/.agent-home/.claude/projects`;
  return { projectDir, tdir: transcriptDir(root, projectDir) };
}

/** Table-safe, one-line cell text. */
const cell = (s: unknown, max = 100) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return (t.length > max ? t.slice(0, max - 1) + "…" : t).replace(/\|/g, "\\|");
};

async function setup(
  args: z.infer<typeof SetupArgsSchema>,
  ctx: RecordContext,
): Promise<MethodResult> {
  ctx.logger.info("setup: preparing the project for recorded conversations");
  const { projectDir } = locations(ctx.globalArgs);
  if (!ctx.extensionFile) {
    throw new Error(
      "setup needs swamp's extensionFile() to find the shipped template files",
    );
  }
  // swamp-quality-ignore deno-command: git rev-parse --show-toplevel (fixed arguments, no shell) checks that projectDir is a git repository root
  const top = await new Deno.Command("git", {
    args: ["rev-parse", "--show-toplevel"],
    cwd: projectDir,
    stdout: "piped",
    stderr: "null",
  })
    .output().catch(() => null);
  const gitTop = top?.success
    ? new TextDecoder().decode(top.stdout).trim()
    : "";
  if (!gitTop || (await realOr(gitTop)) !== (await realOr(projectDir))) {
    throw new Error(
      `projectDir ${projectDir} is not the root of a git repository; run \`git init -b main\` in it first`,
    );
  }
  // The recording hook runs `swamp behavior run <recorder> record` in projectDir: it must be this swamp repo.
  if (
    ctx.repoDir && (await realOr(ctx.repoDir)) !== (await realOr(projectDir))
  ) {
    throw new Error(
      `projectDir ${projectDir} is not the swamp repo this recorder lives in (${ctx.repoDir}); create the recorder in the project's own swamp repo`,
    );
  }
  const cfg = {
    recorder: ctx.definition?.name ?? "recorder",
    vault: args.vault ?? "project-vault",
    runner: args.runner ?? "agent",
    claudeVersion: args.claudeVersion,
    model: args.model,
  };
  if (!/^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/.test(cfg.recorder)) {
    throw new Error(
      `recorder name ${cfg.recorder} cannot be written to the configuration`,
    );
  }
  const changes = await setupProject(projectDir, ctx.extensionFile, cfg);
  const table = changes.map((c) =>
    `  ${c.action.padEnd(9)} ${c.path}${c.detail ? `: ${c.detail}` : ""}`
  ).join("\n");
  // Messages go through a {text} property: swamp's logger would read braces in the text as placeholders.
  ctx.logger.info("{text}", {
    text:
      `setup (${cfg.recorder}, Claude Code ${cfg.claudeVersion}, model ${cfg.model}):\n${table}`,
  });
  const conflicts = changes.filter((c) => c.action === "conflict");
  if (conflicts.length) {
    throw new Error(
      `setup left ${conflicts.length} file(s) as they are (everything else is set up):\n` +
        conflicts.map((c) => `  ${c.path}: ${c.detail}`).join("\n"),
    );
  }
  ctx.logger.info("{text}", {
    text: [
      "Next:",
      '  git add -A && git commit -m "Set up session-agent"    # recorded steps then start from a clean tree',
      `  swamp vault create local_encryption ${cfg.vault}     # once; skip if it exists`,
      `  swamp vault put ${cfg.vault} anthropic-api-key     # prompts for the key (hidden input)`,
      "  ./agent-claude                                        # a recorded interactive conversation",
      "Headless ./ask (optional) also needs the agent behavior:",
      `  swamp behavior create @swamp/agent-runner ${cfg.runner} --global-arg provider=claude --global-arg version=${cfg.claudeVersion} \\`,
      `    --global-arg 'apiKey=\${{ vault.get("${cfg.vault}", "anthropic-api-key") }}'`,
    ].join("\n"),
  });
  return { dataHandles: [] };
}

async function report(
  args: z.infer<typeof ReportArgsSchema>,
  ctx: RecordContext,
): Promise<MethodResult> {
  ctx.logger.info("report: summarising the recorded steps");
  const { projectDir } = locations(ctx.globalArgs);
  const read = (name: string) => ctx.readResource(name);
  const total = Number(((await read(GLOBAL)) ?? {}).nextStepIndex ?? 0);
  type Step = Record<string, unknown> & {
    tokens?: {
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
    };
  };
  const sessions = new Map<string, { name: string; s: Step }[]>();
  for (let i = 0; i < total; i++) {
    const name = `step-${pad(i)}`;
    const s = (await read(name)) as Step | null;
    if (!s) continue;
    const sid = String(s.sessionId ?? "unknown");
    if (!sessions.has(sid)) sessions.set(sid, []);
    sessions.get(sid)!.push({ name, s });
  }
  const all = [...sessions.values()].flat();
  const sum = (f: (s: Step) => number) =>
    all.reduce((a, { s }) => a + (f(s) || 0), 0);
  const cost = sum((s) =>
    Number((s.run as { costUsd?: number } | undefined)?.costUsd ?? 0)
  );
  // Web calls per session: the steps' own and those of their subagent turns (nested ones too).
  const webRows = new Map<string, WebRow[]>();
  for (const [sid, steps] of sessions) {
    const rows: WebRow[] = [];
    const seen = new Set<string>();
    const add = async (
      name: string,
      r: Record<string, unknown> | null,
      depth: number,
    ) => {
      if (!r || seen.has(name) || depth > 8) return;
      seen.add(name);
      rows.push({
        where: name,
        toolCalls: (r.toolCalls as WebRow["toolCalls"] | undefined) ?? [],
      });
      for (const sub of (r.subagents as string[] | undefined) ?? []) {
        await add(sub, await read(sub), depth + 1);
      }
    };
    for (const { name, s } of steps) await add(name, s, 0);
    webRows.set(sid, rows);
  }
  const web = webCounts([...webRows.values()].flat());
  const lines = [
    "# Agent record",
    "",
    `${all.length} steps in ${sessions.size} session(s). Tokens: ${
      sum((s) => s.tokens?.input ?? 0)
    } in, ${sum((s) => s.tokens?.output ?? 0)} out, ` +
    `${sum((s) => s.tokens?.cacheRead ?? 0)} cache read, ${
      sum((s) => s.tokens?.cacheWrite ?? 0)
    } cache write. ` +
    `Cost: $${cost.toFixed(4)} (only turns run through \`ask\` carry a cost).` +
    (web.searches || web.fetches
      ? ` Web: ${web.searches} search${
        web.searches === 1 ? "" : "es"
      }, ${web.fetches} fetch${web.fetches === 1 ? "" : "es"}.`
      : ""),
  ];
  for (const [sid, steps] of sessions) {
    lines.push(
      "",
      `## Session ${sid}`,
      "",
      "| Step | Started | Trigger | Status | Prompt | Commands | Files committed | Commit | Subagents | Cost |",
      "|---|---|---|---|---|---|---|---|---|---|",
    );
    for (const { name, s } of steps) {
      const files =
        ((s.files as { path: string; committed: boolean }[] | undefined) ?? [])
          .filter((x) => x.committed).map((x) => x.path);
      const c = (s.run as { costUsd?: number } | undefined)?.costUsd;
      lines.push(
        `| ${name} | ${cell(s.startedAt)} | ${cell(s.trigger ?? "prompt")} | ${
          cell(s.status)
        } | ${cell(s.input)} | ${
          (s.commands as unknown[] | undefined)?.length ?? 0
        } | ` +
          `${cell(files.join(", "), 80)} | ${
            cell(String(s.commit ?? "").slice(0, 7))
          } | ${
            cell(((s.subagents as string[] | undefined) ?? []).join(", "), 80)
          } | ` +
          `${typeof c === "number" ? `$${c.toFixed(4)}` : ""} |`,
      );
    }
    lines.push(...webSection(webRows.get(sid) ?? []));
  }
  const out = args.outFile ?? `${projectDir}/export/report.md`;
  await Deno.mkdir(out.replace(/\/[^/]+$/, ""), { recursive: true });
  await Deno.writeTextFile(out, lines.join("\n") + "\n");
  ctx.logger.info(
    "report: {steps} steps in {sessions} session(s), written to {outFile}",
    {
      steps: all.length,
      sessions: sessions.size,
      outFile: out.startsWith(projectDir)
        ? `<project>${out.slice(projectDir.length)}`
        : "(outside project)",
    },
  );
  return { dataHandles: [] };
}

async function exportTranscripts(
  args: z.infer<typeof ExportArgsSchema>,
  ctx: RecordContext,
): Promise<MethodResult> {
  ctx.logger.info("exportTranscripts: writing anonymised transcript copies");
  const { projectDir, tdir } = locations(ctx.globalArgs);
  // Export is for publication: always anonymised, whatever the record setting.
  const anon = await anonymiserFor(
    { ...ctx.globalArgs, anonymise: true },
    projectDir,
  );
  const out = (args.outDir ?? `${projectDir}/export/transcripts`).replace(
    /\/+$/,
    "",
  );
  let n = 0;
  const copy = async (from: string, to: string) => {
    await Deno.mkdir(to, { recursive: true });
    for await (const e of Deno.readDir(from)) {
      if (e.isDirectory) await copy(`${from}/${e.name}`, `${to}/${e.name}`);
      else if (e.isFile) {
        await Deno.writeTextFile(
          `${to}/${e.name}`,
          anon.text(await Deno.readTextFile(`${from}/${e.name}`)),
        );
        n++;
      }
    }
  };
  try {
    await copy(tdir, out);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  ctx.logger.info("exported {count} anonymised transcript files to {outDir}", {
    count: n,
    outDir: anon.text(out),
  });
  return { dataHandles: [] };
}

/** What later steps of the same catch-up could have written: the files they touched and when their commands ran. */
function laterIn(
  steps: StepDraft[],
): { touched: Set<string>; windows: [number, number][] } {
  return {
    touched: new Set(steps.flatMap((s) => s.filesTouched)),
    windows: steps.flatMap((s) =>
      s.commands.map((c) => commandWindow(c, s.endedAt)).filter((
        w,
      ): w is [number, number] => !!w)
    ),
  };
}

/** Nested subagents are followed this many levels deep (a guard against a cycle). */
const MAX_SUBAGENT_DEPTH = 5;

/** An ask turn's record (it carries the run result) waits this long for the lock: skipping would lose its cost and session. */
const LOCK_WAIT_MS = 30_000;

/**
 * Take the project's record lock: an exclusive OS file lock (flock) on the lock file, held while the
 * returned file stays open. The OS releases it when the holder closes it or its process ends, also on a
 * crash, so there is no stale lock to detect or take over, and no two recorders can hold it at once.
 * Returns null when another recorder still holds it after `waitMs`.
 */
export async function acquireLock(
  lock: string,
  waitMs: number,
): Promise<Deno.FsFile | null> {
  const until = Date.now() + waitMs;
  const f = await Deno.open(lock, { read: true, write: true, create: true });
  for (;;) {
    if (await f.tryLock(true)) return f;
    if (Date.now() >= until) {
      f.close();
      return null;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** One record at a time per project (the Stop hook and a manual or ask record can overlap). */
async function record(
  args: z.infer<typeof RecordArgsSchema>,
  ctx: RecordContext,
): Promise<MethodResult> {
  ctx.signal.throwIfAborted(); // a cancelled run writes nothing
  ctx.logger.info("record: reading the session transcripts for new steps");
  const { projectDir } = locations(ctx.globalArgs);
  await Deno.mkdir(`${projectDir}/.agent-home`, { recursive: true });
  const wait = args.run !== undefined ? LOCK_WAIT_MS : 0;
  const held = await acquireLock(`${projectDir}/.agent-home/record.lock`, wait);
  if (!held) {
    ctx.logger.info(
      "another record is running; skipped (the next record catches up)",
    );
    return { dataHandles: [] };
  }
  try {
    return await recordUnlocked(args, ctx);
  } finally {
    held.close(); // releases the lock
  }
}

async function recordUnlocked(
  args: z.infer<typeof RecordArgsSchema>,
  rawCtx: RecordContext,
): Promise<MethodResult> {
  const g = rawCtx.globalArgs;
  const { projectDir, tdir } = locations(g);
  const large = g.largeFileBytes ?? 10_000_000;
  const inline = g.maxInlineChars ?? 64_000;
  const anon = await anonymiserFor(g, projectDir);
  // Every record written by this method passes through the anonymiser (identity when disabled).
  const ctx: RecordContext = {
    ...rawCtx,
    writeResource: (s, n, d) => rawCtx.writeResource(s, n, anon.deep(d)),
  };
  const handles: DataHandle[] = [];
  let newest: { name: string; data: Record<string, unknown> } | null = null;
  // Authoritative progress lives in ONE record (_global), written once per step, so a crash
  // can only cause the same step to be recorded again under the same number, never skipped or doubled.
  const prog = await loadProgress(
    await ctx.readResource(GLOBAL),
    async (files) => {
      // First-entry ids of the steps already recorded, from the recorded part of each transcript.
      const ids: string[] = [];
      for (const [file, pos] of Object.entries(files)) {
        try {
          const done = (await readEntries(`${tdir}/${file}`, 0)).entries.filter(
            (e) => (e.endByte ?? 0) <= pos,
          );
          for (
            const s of await buildSteps(
              done,
              sessionDirFor(`${tdir}/${file}`),
              0,
              projectDir,
            )
          ) if (s.startUuid) ids.push(s.startUuid);
        } catch { /* transcript gone */ }
      }
      return ids;
    },
  );
  // Progress is saved after every step.
  const saveGlobal = () =>
    ctx.writeResource("cursor", GLOBAL, progressRecord(prog));
  // Shared by every turn written (a step, a subagent turn, a late subagent turn):
  // cap long tool results into their own records, and commit the turn's own changes.
  const storeOutputs = async (
    draft: StepDraft,
    owner: string,
  ): Promise<StepDraft> => {
    const capped = await capOutputs(draft, owner, inline, anon);
    for (const o of capped.outputs) {
      handles.push(await ctx.writeResource("toolOutput", o.name, o.data));
    }
    return capped.d;
  };
  // Other agents' activity, for a commit: the files they wrote and have not had recorded (theirs
  // explicitly), and when their commands ran (a still-running command keeps its window open).
  // Other agents are the subagents and the main session transcripts, except those this commit holds.
  // Activity per transcript slice, read once per record run.
  const activityCache = new Map<string, ReturnType<typeof activityOf>>();
  const activityFrom = async (path: string, fromByte: number) => {
    const k = `${path}@${fromByte}`;
    if (!activityCache.has(k)) {
      activityCache.set(
        k,
        activityOf((await readEntries(path, fromByte)).entries, projectDir),
      );
    }
    return activityCache.get(k)!;
  };
  let mainList: string[] | undefined;
  // ownIds: tool-use ids of this commit's own commands; a fork's copy of them is not another agent.
  const othersThan = async (
    own: Set<string>,
    since: number,
    ownIds: Set<string>,
  ) => {
    const out = {
      writes: new Map<string, number>(),
      windows: [] as [number, number][],
    };
    if (!Number.isFinite(since)) return out;
    const add = (a: ReturnType<typeof activityOf>, writes: boolean) => {
      if (writes) {
        for (const [p, t] of a.writes) {
          out.writes.set(p, Math.max(out.writes.get(p) ?? -Infinity, t));
        }
      }
      a.windows.forEach((w, n) => {
        if (!ownIds.has(a.windowIds[n])) out.windows.push(w);
      });
    };
    // A transcript idle since before this commit's first window, by more than the longest a command
    // can run, cannot overlap it (a crashed or finished agent is not read).
    const idle = async (path: string) =>
      ((await Deno.stat(path)).mtime?.getTime() ?? Infinity) <
        since - MAX_COMMAND_MS - 2_000;
    for (const c of Object.values(prog.subagentCursors)) {
      const path = `${tdir}/${c.transcript}`;
      if (own.has(path)) continue;
      try {
        if (await idle(path)) continue;
        add(await activityFrom(path, c.endByte), true); // not yet recorded: writes and windows
        add({ ...(await activityFrom(path, 0)), writes: new Map() }, false); // all its windows
      } catch {
        continue; // transcript gone
      }
    }
    // Main session transcripts: what is not recorded yet (from their cursors), a turn in progress included.
    mainList ??= await listTranscripts(tdir, args.sessionId, ctx.logger);
    for (const path of mainList) {
      if (own.has(path)) continue;
      const file = path.split("/").pop()!;
      const start = prog.files[file] ??
        Number(((await ctx.readResource(file)) ?? {}).nextByte ?? 0);
      try {
        if (await idle(path)) continue;
        add(await activityFrom(path, start), true);
      } catch {
        continue; // transcript gone
      }
    }
    return out;
  };
  const commitTurn = async (
    label: string,
    touched: string[],
    commands: Command[],
    endedAt: string | undefined,
    more: {
      windows?: [number, number][];
      stepEnd?: number;
      later?: { touched: Set<string>; windows: [number, number][] };
      /** Transcripts whose turns this commit holds: every other subagent is a possible concurrent owner. */
      own?: string[];
    } = {},
  ) => {
    const windows = commands.map((x) => commandWindow(x, endedAt)).filter((
      w,
    ): w is [number, number] => !!w);
    const c = await commitStep(projectDir, label, {
      touched,
      windows: [...windows, ...(more.windows ?? [])],
      commands: commands.map((x) => x.command),
      baseline: prog.baseline,
      stepEnd: more.stepEnd ?? (Date.parse(endedAt ?? "") || undefined),
      later: more.later,
      others: await othersThan(
        new Set(more.own ?? []),
        Math.min(...[...windows, ...(more.windows ?? [])].map(([a]) => a)),
        new Set(
          commands.map((x) => x.toolUseId).filter((x): x is string => !!x),
        ),
      ),
      pathKey: anon.text,
    }, large);
    prog.baseline = c.baseline;
    return c;
  };

  // The subagents a turn launched, and recursively theirs, linked the same way on both paths (a step
  // recorded now, a subagent turn recorded late). All they did belongs to the turn that launched them:
  // `acc` collects their record names, commands, files, end times and tool calls for that turn's commit.
  type Linked = {
    names: string[];
    commands: Command[];
    touched: string[];
    ends: number[];
    toolCalls: ToolCall[];
    /** Transcripts of the finished subagents whose turns are in this commit. */
    transcripts: string[];
  };
  const linked = (): Linked => ({
    names: [],
    commands: [],
    touched: [],
    ends: [],
    toolCalls: [],
    transcripts: [],
  });
  const linkSubagents = async (
    sdir: string,
    launches: StepDraft["subagentLaunches"],
    owner: string,
    parentStep: string,
    depth: number,
    acc: Linked,
  ): Promise<void> => {
    if (depth > MAX_SUBAGENT_DEPTH || !launches.length) return;
    const followed = new Set(
      Object.values(prog.subagentCursors).filter((c) =>
        c.parentStep !== parentStep
      ).map((c) => c.agentId),
    );
    for (const ref of await findSubagents(sdir, launches, followed)) {
      const base = `${owner}-${ref.agentId}`;
      const parentSubagent = owner === parentStep ? undefined : owner;
      const seenKey = await subagentSeenKey(ref.transcriptPath); // before reading (see the late pass)
      const subSteps = ref.finished
        ? await buildSteps(
          (await readEntries(ref.transcriptPath, 0)).entries,
          sdir,
          0,
          projectDir,
        )
        : [];
      if (subSteps.length) acc.transcripts.push(ref.transcriptPath);
      if (!subSteps.length) {
        handles.push(
          await ctx.writeResource(
            "subagent",
            base,
            {
              status: "incomplete",
              parentStep,
              launchToolUseId: ref.toolUseId,
              agentId: ref.agentId,
              ...(parentSubagent ? { parentSubagent } : {}),
            } satisfies SubagentIncompleteRecord,
          ),
        );
        acc.names.push(base);
      }
      // Resume point for later turns. Path relative to the transcript folder: _global is anonymised.
      prog.subagentCursors[ref.transcriptPath.slice(tdir.length + 1)] = {
        name: base,
        parentStep,
        agentId: ref.agentId,
        toolUseId: ref.toolUseId,
        transcript: ref.transcriptPath.slice(tdir.length + 1),
        endByte: subSteps.at(-1)?.endByte ?? 0,
        count: subSteps.length,
        seen: seenKey,
      };
      for (const [k, s] of subSteps.entries()) {
        const sn = `${base}${k ? `-${k}` : ""}`;
        acc.commands.push(...s.commands);
        acc.touched.push(...s.filesTouched);
        acc.ends.push(Date.parse(s.endedAt ?? "") || 0);
        acc.toolCalls.push(...s.toolCalls);
        const capped = await storeOutputs(s, sn);
        handles.push(
          await ctx.writeResource(
            "subagent",
            sn,
            {
              ...stepFields(capped),
              filesTouched: s.filesTouched,
              parentStep,
              launchToolUseId: ref.toolUseId,
              agentId: ref.agentId,
              ...(parentSubagent ? { parentSubagent } : {}),
            } satisfies SubagentTurnRecord,
          ),
        );
        acc.names.push(sn);
        await linkSubagents(
          sdir,
          s.subagentLaunches,
          base,
          parentStep,
          depth + 1,
          acc,
        );
      }
    }
  };

  // Every known subagent transcript is resumed from its cursor: subagents still running when their step
  // was recorded, and subagents continued later (SendMessage, teammate messages), get their new turns recorded.
  {
    let changed = false;
    for (const p of Object.values(prog.subagentCursors)) {
      const path = `${tdir}/${p.transcript}`;
      // Nothing grew and the meta did not change since the last check: nothing to read.
      // The key is taken before reading, so growth during the read is caught next time.
      const key = await subagentSeenKey(path);
      if (key && key === p.seen) continue;
      if (key !== p.seen) {
        p.seen = key;
        changed = true;
      }
      const finished = await subagentFinished(path);
      let subSteps: StepDraft[] = [];
      try {
        if (finished) {
          subSteps = await buildSteps(
            (await readEntries(path, p.endByte)).entries,
            rootSessionDir(path),
            0,
            projectDir,
          );
        }
      } catch { /* transcript gone */ }
      for (const [si, s] of subSteps.entries()) {
        ctx.signal.throwIfAborted();
        const sn = p.count ? `${p.name}-${p.count}` : p.name;
        // Its own subagents, found now: linked like on the main path, and part of this turn's commit.
        const sub = linked();
        await linkSubagents(
          rootSessionDir(path),
          s.subagentLaunches,
          p.name,
          p.parentStep,
          2,
          sub,
        );
        const c = await commitTurn(
          sn,
          [...s.filesTouched, ...sub.touched],
          [...s.commands, ...sub.commands],
          s.endedAt,
          {
            stepEnd: Math.max(Date.parse(s.endedAt ?? "") || 0, ...sub.ends) ||
              undefined,
            later: laterIn(subSteps.slice(si + 1)), // the same catch-up rule as for main steps
            own: [path, ...sub.transcripts],
          },
        );
        const capped = await storeOutputs(s, sn);
        handles.push(
          await ctx.writeResource(
            "subagent",
            sn,
            {
              ...stepFields(capped),
              filesTouched: s.filesTouched,
              files: c.files,
              commit: c.commit,
              ...(c.commitError ? { commitError: c.commitError } : {}),
              ...(sub.names.length ? { subagents: sub.names } : {}),
              parentStep: p.parentStep,
              launchToolUseId: p.toolUseId,
              agentId: p.agentId,
              recordedLate: true,
              continuation: p.count > 0,
            } satisfies SubagentTurnRecord,
          ),
        );
        ctx.logger.info("recorded late subagent {name}", { name: sn });
        p.count++;
        p.endByte = s.endByte ?? p.endByte;
        changed = true;
        await saveGlobal(); // per turn, so a crash never re-records a turn that is already done
      }
    }
    if (changed) await saveGlobal();
  }

  for (const path of await listTranscripts(tdir, args.sessionId, ctx.logger)) {
    const file = path.split("/").pop()!;
    const start = prog.files[file] ??
      Number(((await ctx.readResource(file)) ?? {}).nextByte ?? 0);
    const { entries } = await readEntries(path, start);
    const sdir = sessionDirFor(path);
    let copied = 0;
    const drafts = await buildSteps(
      entries,
      sdir,
      prog.nextStepIndex,
      projectDir,
    );
    for (const [di, d0] of drafts.entries()) {
      ctx.signal.throwIfAborted(); // stop between steps; progress so far is saved
      // A forked session starts with a copy of its parent's history (same entry uuids): already recorded.
      if (d0.startUuid && prog.seen.has(await seenId(d0.startUuid))) {
        prog.files[file] = d0.endByte ?? prog.files[file] ?? start;
        copied++;
        continue;
      }
      const d = { ...d0, index: prog.nextStepIndex };
      const name = `step-${pad(d.index)}`;
      // This step's subagents, recursively: their commands, files and times enter the step's commit scope.
      const sub = linked();
      await linkSubagents(sdir, d.subagentLaunches, name, name, 1, sub);
      const {
        names: subNames,
        commands: subCommands,
        touched: subTouched,
        ends: subEnds,
        toolCalls: subToolCalls,
      } = sub;
      const allCommands = [...d.commands, ...subCommands];
      // A notification step owns the run of the background commands it reports, from their start to its end.
      const backgroundWindows = (s: StepDraft): [number, number][] => {
        const end = Date.parse(s.endedAt ?? "");
        if (s.trigger !== "notification" || !Number.isFinite(end)) return [];
        const ws: [number, number][] = [];
        for (
          const id of [
            ...s.input.matchAll(/<tool-use-id>([^<]+)<\/tool-use-id>/g),
          ].map((x) => x[1])
        ) {
          if (prog.background[id] !== undefined) {
            ws.push([prog.background[id], end]);
            delete prog.background[id];
          }
        }
        return ws;
      };
      const committed = await commitTurn(
        name,
        [...d.filesTouched, ...subTouched],
        allCommands,
        d.endedAt,
        {
          windows: backgroundWindows(d),
          later: laterIn(drafts.slice(di + 1)),
          stepEnd: Math.max(Date.parse(d.endedAt ?? "") || 0, ...subEnds) ||
            undefined,
          own: [path, ...sub.transcripts],
        },
      );
      // Background commands this step started run on after it: remember when, for their notification step.
      for (const t of [...d.toolCalls, ...subToolCalls]) {
        if (
          t.name === "Bash" &&
          (t.input as { run_in_background?: unknown } | undefined)
            ?.run_in_background
        ) {
          const at = Date.parse(t.startedAt ?? "");
          if (Number.isFinite(at)) prog.background[t.id] = at;
        }
      }
      const earlier = await ctx.readResource(name);
      const files = committed.files.length
        ? committed.files
        : ((earlier?.files as StepRecord["files"] | undefined) ?? []);
      const commit = committed.commit ??
        (earlier?.commit as string | null | undefined) ?? null;
      const environment = await environmentFor(
        allCommands.map((c) => c.command),
        projectDir,
        ctx,
      );
      const capped = await storeOutputs(d, name);
      const inputs = await collectInputs(
        projectDir,
        [...d.toolCalls, ...subToolCalls],
        allCommands,
        new Set([
          ...files.map((x) => x.path),
          ...d.filesTouched,
          ...subTouched,
        ]),
        Date.parse(d.endedAt ?? "") || undefined,
      );
      const stepData = {
        ...stepFields(capped),
        files,
        inputs,
        commit,
        ...(committed.commitError
          ? { commitError: committed.commitError }
          : {}),
        changedOutsideStep: committed.changedOutsideStep,
        environment,
        subagents: subNames,
      } satisfies StepRecord;
      handles.push(await ctx.writeResource("step", name, stepData));
      newest = { name, data: stepData };
      prog.nextStepIndex = d.index + 1;
      prog.files[file] = d.endByte ?? start;
      prog.lastStepBySession[d.sessionId] = name;
      if (d.startUuid) prog.seen.add(await seenId(d.startUuid));
      await saveGlobal();
      ctx.logger.info(
        "recorded {name}: {commands} command(s), {files} file(s), {subagents} subagent(s)",
        {
          name,
          commands: d.commands.length,
          files: files.length,
          subagents: subNames.length,
        },
      );
    }
    if (copied) {
      await saveGlobal();
      ctx.logger.info(
        "skipped {count} step(s) copied from an earlier session (fork)",
        { count: copied },
      );
    }
  }
  // The agent-runner run result of an ask turn (the workflow passes it; empty when the run wrote none).
  const r = args.run;
  const m = r && (r.sessionId !== undefined || r.exitCode !== undefined)
    ? r
    : null;
  if (r && !m) {
    ctx.logger.info(
      "the run wrote no result (the agent did not start); steps recorded without run data",
    );
  }
  // The ask chain's session (resumed by `ask`) is stored apart from interactive sessions.
  // Only a session the run itself reported counts: a failed run without one must not adopt
  // (or attach its failure to) whatever transcript this call happened to catch up.
  if (m?.sessionId) {
    const sid = m.sessionId;
    if (sid !== prog.askSessionId) {
      prog.askSessionId = sid;
      await saveGlobal();
    }
  }
  if (m) {
    const run = {
      source: "agent-runner",
      sessionId: m.sessionId,
      exitCode: m.exitCode,
      ...(m.capacityStop ? { capacityStop: true } : {}),
      costUsd: typeof m.usage?.costUsd === "number"
        ? m.usage.costUsd
        : undefined,
      usage: m.usage,
    };
    // The run belongs to its own session's last step, also when an earlier call recorded that step.
    // A result without a session id matches no step: it stays unattached (the runResult keeps it).
    const sid = m.sessionId;
    const target = sid ? prog.lastStepBySession[sid] : undefined;
    const data = !target
      ? null
      : target === newest?.name
      ? newest.data
      : await ctx.readResource(target);
    if (target && data) {
      const step = await ctx.writeResource("step", target, { ...data, run });
      // Same instance again in this run: replace its handle (swamp rejects an instance named twice).
      const i = handles.findLastIndex((h) => h.name === target);
      if (i >= 0) handles[i] = step;
      else handles.push(step);
    } else {
      ctx.logger.info(
        "run metadata for session {session} matches no recorded step; not attached",
        { session: sid ?? "?" },
      );
    }
  }
  ctx.logger.info("record done: {count} record(s) written", {
    count: handles.length,
  });
  return { dataHandles: handles };
}
