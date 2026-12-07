/**
 * Project setup for recorded Claude Code conversations, from the template files shipped with the
 * extension. Repeatable: a second run changes nothing; files the user changed are reported, not
 * overwritten; unrelated files and settings are kept.
 */

export type SetupConfig = {
  recorder: string;
  vault: string;
  runner: string;
  claudeVersion: string;
  model: string;
};
export type Change = {
  path: string;
  action: "created" | "updated" | "unchanged" | "conflict";
  detail?: string;
};

/** Our recording hook, in any version (older ones are replaced, never duplicated). */
const isOurHook = (cmd: unknown) =>
  typeof cmd === "string" && cmd.includes("SA_INTERACTIVE") &&
  /\brecord\b/.test(cmd);

const exists = async (p: string) => {
  try {
    await Deno.lstat(p);
    return true;
  } catch {
    return false;
  }
};

/** A launcher: exactly the shipped file, executable. */
async function exactFile(
  dir: string,
  path: string,
  content: string,
): Promise<Change> {
  const p = `${dir}/${path}`;
  if (!(await exists(p))) {
    await Deno.writeTextFile(p, content, { mode: 0o755 });
    await Deno.chmod(p, 0o755);
    return { path, action: "created" };
  }
  if ((await Deno.readTextFile(p)) !== content) {
    return {
      path,
      action: "conflict",
      detail:
        "differs from the shipped launcher; left as it is (delete it and rerun setup to get the shipped one)",
    };
  }
  if (!(((await Deno.stat(p)).mode ?? 0o755) & 0o100)) {
    await Deno.chmod(p, 0o755);
    return { path, action: "updated", detail: "made executable" };
  }
  return { path, action: "unchanged" };
}

/** A marked block in a text file: inserted once, updated in place, the rest of the file kept. */
async function block(
  dir: string,
  path: string,
  begin: string,
  end: string,
  body: string,
): Promise<Change> {
  const p = `${dir}/${path}`;
  const text = `${begin}\n${body.replace(/\n+$/, "")}\n${end}\n`;
  if (!(await exists(p))) {
    await Deno.writeTextFile(p, text);
    return { path, action: "created" };
  }
  const cur = await Deno.readTextFile(p);
  const i = cur.indexOf(begin), j = cur.indexOf(end);
  if (i >= 0 && (j < i || cur.indexOf(begin, i + 1) >= 0)) {
    return {
      path,
      action: "conflict",
      detail:
        "its session-agent block is damaged (unmatched or repeated markers); left as it is",
    };
  }
  const next = i < 0
    ? `${cur}${cur && !cur.endsWith("\n") ? "\n" : ""}${cur ? "\n" : ""}${text}`
    : cur.slice(0, i) + text + cur.slice(j + end.length).replace(/^\n/, "");
  if (next === cur) return { path, action: "unchanged" };
  await Deno.writeTextFile(p, next);
  return {
    path,
    action: "updated",
    detail: i < 0 ? "session-agent block added" : "session-agent block updated",
  };
}

type Settings = Record<string, unknown> & {
  permissions?: { allow?: string[] } & Record<string, unknown>;
  hooks?:
    & Record<string, { hooks?: { command?: string }[] }[]>
    & Record<string, unknown>;
  claudeMdExcludes?: string[];
};

/** The clean profile's settings: the shipped allow-list, recording hook and excludes, merged into what is there. */
async function settings(
  dir: string,
  path: string,
  shipped: Settings,
): Promise<Change> {
  const p = `${dir}/${path}`;
  await Deno.mkdir(p.replace(/\/[^/]+$/, ""), { recursive: true });
  if (!(await exists(p))) {
    await Deno.writeTextFile(p, JSON.stringify(shipped, null, 2) + "\n");
    return { path, action: "created" };
  }
  let cur: Settings;
  try {
    cur = JSON.parse(await Deno.readTextFile(p));
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) {
      throw new Error();
    }
  } catch {
    return {
      path,
      action: "conflict",
      detail:
        "not valid JSON; left as it is (fix or delete it and rerun setup)",
    };
  }
  const union = (
    a: unknown,
    b: string[] = [],
  ) => [...new Set([...(Array.isArray(a) ? a : []), ...b])];
  const next: Settings = structuredClone(cur);
  next.permissions = {
    ...(cur.permissions ?? {}),
    allow: union(cur.permissions?.allow, shipped.permissions?.allow),
  };
  // Each shipped hook event (Stop, SessionEnd): the user's own hooks kept, ours replaced once.
  // Entries of an unexpected shape are kept as they are.
  const curHooks = cur.hooks && typeof cur.hooks === "object" &&
      !Array.isArray(cur.hooks)
    ? cur.hooks
    : {};
  next.hooks = { ...curHooks };
  for (const [event, ours] of Object.entries(shipped.hooks ?? {})) {
    const have: unknown = curHooks[event];
    const kept = (Array.isArray(have) ? have : [])
      .map((e) =>
        e && typeof e === "object" && Array.isArray(e.hooks)
          ? {
            ...e,
            hooks: e.hooks.filter((h: { command?: unknown } | null) =>
              !isOurHook(h?.command)
            ),
          }
          : e
      )
      .filter((e) => !(e && Array.isArray(e.hooks) && !e.hooks.length));
    next.hooks[event] = [...kept, ...ours];
  }
  next.claudeMdExcludes = union(cur.claudeMdExcludes, shipped.claudeMdExcludes);
  if (JSON.stringify(next) === JSON.stringify(cur)) {
    return { path, action: "unchanged" };
  }
  await Deno.writeTextFile(p, JSON.stringify(next, null, 2) + "\n");
  return {
    path,
    action: "updated",
    detail: "session-agent permissions, recording hook and excludes merged in",
  };
}

export function configText(c: SetupConfig): string {
  return "# session-agent configuration, written by setup. To change it, rerun setup with other inputs.\n" +
    `SA_RECORDER=${c.recorder}\nSA_VAULT=${c.vault}\nSA_RUNNER=${c.runner}\nSA_CLAUDE_VERSION=${c.claudeVersion}\nSA_MODEL=${c.model}\n`;
}

/** Set the project up. `asset` resolves a shipped file (swamp's extensionFile). */
export async function setupProject(
  dir: string,
  asset: (path: string) => string,
  cfg: SetupConfig,
): Promise<Change[]> {
  const read = (p: string) => Deno.readTextFile(asset(p));
  const changes: Change[] = [];
  for (const f of ["ask", "agent-claude"]) {
    changes.push(await exactFile(dir, f, await read(`template/${f}`)));
  }
  changes.push(
    await settings(
      dir,
      ".agent-home/.claude/settings.json",
      JSON.parse(await read("template/claude-settings.json")),
    ),
  );
  changes.push(
    await block(
      dir,
      "CLAUDE.md",
      "<!-- BEGIN session-agent (managed by setup) -->",
      "<!-- END session-agent -->",
      await read("template/CLAUDE.md"),
    ),
  );
  changes.push(
    await block(
      dir,
      ".gitignore",
      "# BEGIN session-agent (managed by setup)",
      "# END session-agent",
      await read("template/gitignore.txt"),
    ),
  );
  const conf = `${dir}/.agent-home/session-agent.conf`, text = configText(cfg);
  const before = (await exists(conf)) ? await Deno.readTextFile(conf) : null;
  if (before !== text) await Deno.writeTextFile(conf, text);
  changes.push({
    path: ".agent-home/session-agent.conf",
    action: before === null
      ? "created"
      : before === text
      ? "unchanged"
      : "updated",
  });
  const hadData = await exists(`${dir}/data`);
  await Deno.mkdir(`${dir}/data`, { recursive: true });
  changes.push({ path: "data/", action: hadData ? "unchanged" : "created" });
  return changes;
}
