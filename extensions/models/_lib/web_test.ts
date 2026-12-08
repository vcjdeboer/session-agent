import { assertEquals } from "jsr:@std/assert@1";
import { webCapture } from "./web.ts";
import { WebCaptureSchema } from "./schemas.ts";

// Shapes as Claude Code 2.1.x writes them in the transcript entry's toolUseResult.
const search = {
  query: "seahorse oxygen probe time constant",
  results: [
    {
      tool_use_id: "srvtoolu_01",
      content: [{ title: "Agilent XF", url: "https://example.org/a" }, {
        title: "Paper",
        url: "https://example.org/b",
      }],
    },
    "Summary written by the model about the results.",
    {
      tool_use_id: "srvtoolu_02",
      content: [{ title: "Second search", url: "https://example.org/c" }],
    },
  ],
  durationSeconds: 5.9,
  searchCount: 2,
};

Deno.test("web search: query, options, links per server search, count and duration", () => {
  const w = webCapture("WebSearch", {
    query: search.query,
    mode: "extended",
    allowed_domains: ["example.org"],
  }, search);
  assertEquals(w, {
    kind: "web_search",
    query: "seahorse oxygen probe time constant",
    mode: "extended",
    allowedDomains: ["example.org"],
    searches: [
      {
        id: "srvtoolu_01",
        links: [{ title: "Agilent XF", url: "https://example.org/a" }, {
          title: "Paper",
          url: "https://example.org/b",
        }],
      },
      {
        id: "srvtoolu_02",
        links: [{ title: "Second search", url: "https://example.org/c" }],
      },
    ],
    searchCount: 2,
    durationSeconds: 5.9,
  });
  WebCaptureSchema.parse(w);
});

Deno.test("web search: older entries without searchCount, integer duration", () => {
  const w = webCapture("WebSearch", { query: "q" }, {
    query: "q",
    results: ["only text"],
    durationSeconds: 3,
  });
  assertEquals(w, {
    kind: "web_search",
    query: "q",
    searches: [],
    durationSeconds: 3,
  });
});

Deno.test("web fetch: url, prompt, offset, HTTP status, size and duration (the answer stays in result)", () => {
  const raw = {
    bytes: 64142,
    code: 200,
    codeText: "OK",
    result: "the model's answer",
    durationMs: 3817,
    url: "https://example.org/page",
  };
  const w = webCapture("WebFetch", {
    url: "https://example.org/page",
    prompt: "what does it say",
    offset: 2,
  }, raw);
  assertEquals(w, {
    kind: "web_fetch",
    url: "https://example.org/page",
    prompt: "what does it say",
    offset: 2,
    httpStatus: 200,
    httpStatusText: "OK",
    bytes: 64142,
    durationMs: 3817,
  });
  WebCaptureSchema.parse(w);
});

Deno.test("web fetch: the URL fetched can differ from the one asked (redirect)", () => {
  const w = webCapture("WebFetch", { url: "http://example.org", prompt: "p" }, {
    bytes: 1,
    code: 200,
    codeText: "OK",
    result: "a",
    durationMs: 1,
    url: "https://www.example.org/",
  });
  assertEquals(w?.kind === "web_fetch" ? [w.url, w.fetchedUrl] : [], [
    "http://example.org",
    "https://www.example.org/",
  ]);
});

Deno.test("nothing is captured for errors, other tools or unknown shapes", () => {
  assertEquals(
    webCapture(
      "WebFetch",
      { url: "u", prompt: "p" },
      "Error: request failed with status 404",
    ),
    undefined,
  );
  assertEquals(
    webCapture("Bash", { command: "ls" }, { stdout: "x" }),
    undefined,
  );
  assertEquals(
    webCapture("WebSearch", { query: "q" }, { something: "else" }),
    undefined,
  );
  assertEquals(webCapture("WebSearch", { query: "q" }, undefined), undefined);
  assertEquals(
    webCapture("WebFetch", { url: "u" }, { code: "200" }),
    undefined,
  );
});

Deno.test("malformed link entries are skipped, not fatal", () => {
  const w = webCapture("WebSearch", { query: "q" }, {
    query: "q",
    durationSeconds: 1,
    searchCount: 1,
    results: [{
      tool_use_id: "s1",
      content: [{ title: "ok", url: "https://e.org" }, { title: 3 }, "junk"],
    }, { content: "not a list" }],
  });
  assertEquals(w?.kind === "web_search" ? w.searches : null, [{
    id: "s1",
    links: [{ title: "ok", url: "https://e.org" }],
  }]);
});

Deno.test("one odd optional value is dropped, not the whole capture", () => {
  const f = webCapture("WebFetch", { url: "u", prompt: "p" }, {
    code: 200,
    codeText: "OK",
    bytes: 10.5,
    durationMs: 3,
    url: "u",
  });
  assertEquals(f, { kind: "web_fetch", url: "u", prompt: "p", httpStatus: 200, httpStatusText: "OK", durationMs: 3 });
  const s = webCapture("WebSearch", { query: "q", allowed_domains: ["a", 3] }, {
    query: "q",
    results: [],
    searchCount: 1.5,
    durationSeconds: 2,
  });
  assertEquals(s, { kind: "web_search", query: "q", searches: [], durationSeconds: 2 });
});
