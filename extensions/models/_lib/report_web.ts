/**
 * The "Web calls" part of the Markdown report: every WebSearch and WebFetch of a session's steps and
 * subagent turns, with what was captured about it (`toolCalls[].web`), and the links each search returned.
 */
import type { WebCapture } from "./schemas.ts";

export interface WebCallLike {
  id?: string;
  name: string;
  input?: unknown;
  result?: string;
  isError: boolean;
  web?: WebCapture | Record<string, unknown>;
}
export interface WebRow {
  where: string; // step or subagent record name
  toolCalls: WebCallLike[];
}

const WEB = new Set(["WebSearch", "WebFetch"]);
const field = (v: unknown, k: string) =>
  v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
/** One line, length capped. */
const line = (v: unknown, max: number) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
};
/** Web-authored text as Markdown text: every markup character escaped (no links, emphasis or raw HTML). */
const esc = (s: string) => s.replace(/[\\`*_{}[\]()#+!|<>~]/g, "\\$&");
/** A text table cell (query, error): one line, capped, escaped. */
const cell = (v: unknown, max = 120) => esc(line(v, max));
/** A URL table cell: one line, capped; only what would end the cell or open HTML is escaped. */
const urlCell = (v: unknown, max = 160) =>
  line(v, max).replace(/[|<>]/g, "\\$&");
/** A link destination in <…> form (parentheses allowed); what that form cannot hold is percent-encoded. */
const dest = (url: string) =>
  `<${url.replace(/[\s<>\\]/g, encodeURIComponent)}>`;
const kb = (b: number) => b >= 1000 ? `${(b / 1000).toFixed(1)} kB` : `${b} B`;
const sec = (s: number) => `${s.toFixed(1)} s`;

function outcome(t: WebCallLike): string {
  if (t.isError) return `error: ${cell((t.result ?? "").split("\n")[0], 80)}`;
  const w = t.web as WebCapture | undefined;
  if (t.name === "WebSearch") {
    if (w?.kind !== "web_search") return "no links recorded";
    const n = w.searches.reduce((a, s) => a + s.links.length, 0);
    const k = w.searchCount ?? w.searches.length;
    return [
      `${n} link${n === 1 ? "" : "s"} in ${k} search${k === 1 ? "" : "es"}`,
      w.durationSeconds !== undefined ? sec(w.durationSeconds) : "",
    ].filter(Boolean).join(" · ");
  }
  if (w?.kind !== "web_fetch") return "no HTTP details recorded";
  return [
    `HTTP ${w.httpStatus}${w.httpStatusText ? ` ${w.httpStatusText}` : ""}`,
    w.bytes !== undefined ? kb(w.bytes) : "",
    w.durationMs !== undefined ? sec(w.durationMs / 1000) : "",
  ]
    .filter(Boolean).join(" · ");
}

function target(t: WebCallLike): string {
  const w = t.web as WebCapture | undefined;
  if (t.name === "WebSearch") {
    return cell(w?.kind === "web_search" ? w.query : field(t.input, "query"));
  }
  const url = w?.kind === "web_fetch"
    ? w.url
    : String(field(t.input, "url") ?? "");
  const to = w?.kind === "web_fetch" ? w.fetchedUrl : undefined;
  return urlCell(to ? `${url} → ${to}` : url);
}

const calls = (rows: WebRow[]) =>
  rows.flatMap((r) =>
    r.toolCalls.filter((t) => WEB.has(t.name)).map((t) => ({
      where: r.where,
      t,
    }))
  );

export function webCounts(
  rows: WebRow[],
): { searches: number; fetches: number } {
  const c = calls(rows);
  return {
    searches: c.filter((x) => x.t.name === "WebSearch").length,
    fetches: c.filter((x) => x.t.name === "WebFetch").length,
  };
}

/** Markdown lines for one session; empty when it made no web calls. */
export function webSection(rows: WebRow[]): string[] {
  const c = calls(rows);
  if (!c.length) return [];
  const lines = [
    "",
    "### Web calls",
    "",
    "| Where | Tool | Query or URL | Outcome |",
    "|---|---|---|---|",
  ];
  for (const { where, t } of c) {
    lines.push(`| ${where} | ${t.name} | ${target(t)} | ${outcome(t)} |`);
  }
  const searches = c.filter(({ t }) =>
    (t.web as WebCapture | undefined)?.kind === "web_search"
  );
  if (searches.length) {
    lines.push(
      "",
      "Links the searches returned (what the agent saw, not pages it read):",
    );
    for (const { where, t } of searches) {
      const w = t.web as Extract<WebCapture, { kind: "web_search" }>;
      lines.push("", `**${where}** · ${esc(line(w.query, 300))}`, "");
      let i = 0;
      for (const s of w.searches) {
        for (const l of s.links) {
          lines.push(`${++i}. [${esc(line(l.title, 300))}](${dest(l.url)})`);
        }
      }
    }
  }
  return lines;
}
