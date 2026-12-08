import { assert, assertEquals } from "jsr:@std/assert@1";
import { webCounts, webSection } from "./report_web.ts";

const search = {
  id: "w1",
  name: "WebSearch",
  input: { query: "gerencser | 2009" },
  result: "Web search results for query ...",
  isError: false,
  web: {
    kind: "web_search",
    query: "gerencser | 2009",
    mode: "standard",
    searches: [{
      id: "srvtoolu_1",
      links: [
        { title: "PMC [record]", url: "https://pmc.example/1" },
        { title: "Scilit", url: "https://scilit.example/2" },
      ],
    }],
    searchCount: 1,
    durationSeconds: 4.23,
  },
};
const fetchOk = {
  id: "w2",
  name: "WebFetch",
  input: { url: "https://api.crossref.org/works/x", prompt: "journal?" },
  result: "Analytical Chemistry",
  isError: false,
  web: {
    kind: "web_fetch",
    url: "https://api.crossref.org/works/x",
    prompt: "journal?",
    httpStatus: 200,
    httpStatusText: "OK",
    bytes: 6910,
    durationMs: 2067,
  },
};
const fetchRedirect = {
  ...fetchOk,
  id: "w3",
  web: {
    ...fetchOk.web,
    url: "http://a.example",
    fetchedUrl: "https://b.example/",
  },
};
const fetchPlain = {
  id: "w4",
  name: "WebFetch",
  input: { url: "https://doi.org/10.1/x", prompt: "p" },
  result: "could not read",
  isError: false,
};
const fetchError = {
  id: "w5",
  name: "WebFetch",
  input: { url: "https://bad.example", prompt: "p" },
  result: "Error: request failed with status 404\nmore",
  isError: true,
};
const bash = {
  id: "b1",
  name: "Bash",
  input: { command: "ls" },
  result: "x",
  isError: false,
};

Deno.test("web section: one row per call, outcome by what was captured, links listed per search", () => {
  const md = webSection([
    { where: "step-0000", toolCalls: [search, bash, fetchOk, fetchRedirect] },
    { where: "step-0000-ag1", toolCalls: [fetchPlain, fetchError] },
  ]).join("\n");
  assert(md.startsWith("\n### Web calls"), md);
  assert(
    md.includes(
      "| step-0000 | WebSearch | gerencser \\| 2009 | 2 links in 1 search · 4.2 s |",
    ),
    md,
  );
  assert(
    md.includes(
      "| step-0000 | WebFetch | https://api.crossref.org/works/x | HTTP 200 OK · 6.9 kB · 2.1 s |",
    ),
    md,
  );
  assert(
    md.includes(
      "| step-0000 | WebFetch | http://a.example → https://b.example/ | HTTP 200 OK",
    ),
    md,
  );
  assert(
    md.includes(
      "| step-0000-ag1 | WebFetch | https://doi.org/10.1/x | no HTTP details recorded |",
    ),
    md,
  );
  assert(
    md.includes(
      "| step-0000-ag1 | WebFetch | https://bad.example | error: Error: request failed with status 404 |",
    ),
    md,
  );
  assert(!md.includes("| Bash"), "other tools are not listed");
  assert(md.includes("**step-0000** · gerencser \\| 2009"), md);
  assert(md.includes("1. [PMC \\[record\\]](<https://pmc.example/1>)"), md);
  assert(md.includes("2. [Scilit](<https://scilit.example/2>)"), md);
});

Deno.test("web section: nothing when no web calls; counts for the header", () => {
  assertEquals(webSection([{ where: "step-0000", toolCalls: [bash] }]), []);
  assertEquals(webSection([]), []);
  assertEquals(
    webCounts([{ where: "s", toolCalls: [search, fetchOk, fetchPlain, bash] }]),
    { searches: 1, fetches: 2 },
  );
});

Deno.test("web section: a search without a structured result still shows its query", () => {
  const md = webSection([{
    where: "step-0001",
    toolCalls: [{
      id: "x",
      name: "WebSearch",
      input: { query: "q" },
      result: "r",
      isError: false,
    }],
  }])
    .join("\n");
  assert(md.includes("| step-0001 | WebSearch | q | no links recorded |"), md);
});

Deno.test("web section: web-authored titles and URLs cannot break links or inject markup", () => {
  const hostile = {
    ...search,
    web: {
      ...search.web,
      query: "q <b>x</b> | *y*",
      searches: [{
        id: "s",
        links: [
          { title: "ends in backslash \\", url: "https://e.org/a" },
          { title: "<img src=https://evil/p.png> ![x](y) [z]", url: "https://e.org/w_(x)" },
          { title: "plain", url: "https://e.org/has space)<x>" },
        ],
      }],
    },
  };
  const md = webSection([{ where: "step-0000", toolCalls: [hostile] }]).join("\n");
  assert(md.includes("1. [ends in backslash \\\\](<https://e.org/a>)"), md);
  assert(md.includes("2. [\\<img src=https://evil/p.png\\> \\!\\[x\\]\\(y\\) \\[z\\]](<https://e.org/w_(x)>)"), md);
  assert(md.includes("3. [plain](<https://e.org/has%20space)%3Cx%3E>)"), md);
  assert(!/(^|[^\\])<img/.test(md), "no unescaped HTML");
  assert(md.includes("| q \\<b\\>x\\</b\\> \\| \\*y\\* |"), md);
});
