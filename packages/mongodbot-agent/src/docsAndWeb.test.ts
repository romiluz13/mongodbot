/**
 * Copyright 2026 MongoDB, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// The two tools the model reaches for MongoDB's own
// docs and for the web, driven through the registered tool body with an
// injected fake fetch: no test here makes a network call.

import { HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { describe, expect, it, vi } from "vitest";

import {
  DOCS_FETCH_CAP_CHARS,
  MONGODB_DOCS_FETCH_TOOL,
  WEB_SEARCH_TOOL,
  registerDocsAndWebTools,
  type DocsAndWebHost,
  type DocsAndWebOptions,
} from "./docsAndWeb.js";
import { evidenceFromMessages, evidenceIdFor } from "./evidenceLedger.js";
import { buildMongoDBotAgentOptions, buildSystemPrompt, type MongoDBotConfig } from "./index.js";
import { validateResult } from "./resultValidator.js";

const KEY = "monid_live_SECRETKEY0123456789";
const LLMS = "https://www.mongodb.com/docs/llms.txt";

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

function setup(fetchImpl: FetchFn, env: Record<string, string | undefined> = { MONID_API_KEY: KEY }, extra: Partial<DocsAndWebOptions> = {}) {
  const fetchSpy = vi.fn(fetchImpl);
  const registered: { name: string; run: (input?: unknown) => Promise<string> }[] = [];
  const app: DocsAndWebHost = {
    tool: (options = {}) => (fn) => {
      registered.push({ name: options.name as string, run: fn as never });
      return fn;
    },
  };
  registerDocsAndWebTools(app, { env, fetch: fetchSpy as never, sleep: async () => {}, ...extra });
  const call = async (name: string, input: unknown) =>
    JSON.parse(await registered.find((tool) => tool.name === name)!.run(input)) as Record<string, unknown>;
  return {
    fetchSpy,
    registered,
    fetchDocs: (url: string, offset?: number) => call(MONGODB_DOCS_FETCH_TOOL, { url, ...(offset === undefined ? {} : { offset }) }),
    search: (query: string) => call(WEB_SEARCH_TOOL, { query }),
  };
}

const text = (body: string, init: ResponseInit & { type?: string } = {}) =>
  new Response(body, { status: 200, headers: { "content-type": init.type ?? "text/plain; charset=utf-8" }, ...init });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const redirect = (location: string, status = 301) => new Response(null, { status, headers: { location } });

describe("mongodb_docs_fetch refuses what is not a mongodb.com docs page, without a network call", () => {
  it.each([
    ["another host", "https://evil.example/docs"],
    ["http instead of https", "http://www.mongodb.com/docs/x"],
    ["a lookalike host", "https://www.mongodb.com.evil.example/docs/x"],
    ["a sibling host", "https://learn.mongodb.com/docs/x"],
    ["the bare domain", "https://mongodb.com/docs/x"],
    ["a path outside /docs/", "https://www.mongodb.com/blog/post"],
    ["a path that only starts like /docs", "https://www.mongodb.com/docsx/y"],
    ["a dot-dot escape from /docs/", "https://www.mongodb.com/docs/../account"],
    ["an encoded dot-dot escape", "https://www.mongodb.com/docs/%2e%2e/account"],
    ["another port", "https://www.mongodb.com:8443/docs/x"],
    ["credentials in the URL", "https://user:pw@www.mongodb.com/docs/x"],
    ["a file URL", "file:///etc/passwd"],
    ["not a URL", "not a url"],
    ["an empty string", ""],
  ])("%s", async (_why, url) => {
    const { fetchDocs, fetchSpy } = setup(async () => text("never"));

    const answer = await fetchDocs(url);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(answer["ok"]).toBe(false);
    expect(answer["refused"]).toBe(true);
    expect(String(answer["reason"]).length).toBeGreaterThan(10);
  });

  it("refuses a missing url argument without a network call", async () => {
    const { registered, fetchSpy } = setup(async () => text("never"));

    const answer = JSON.parse(await registered.find((tool) => tool.name === MONGODB_DOCS_FETCH_TOOL)!.run({}));

    expect(answer.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("mongodb_docs_fetch reads a docs page", () => {
  it("returns the text of a fake llms.txt and its final URL", async () => {
    const { fetchDocs, fetchSpy } = setup(async () => text("# MongoDB Developer Documentation\n\n* [Get Started](https://www.mongodb.com/docs/get-started.md)"));

    const answer = await fetchDocs(LLMS);

    expect(answer).toMatchObject({
      ok: true,
      url: LLMS,
      truncated: false,
      text: "# MongoDB Developer Documentation\n\n* [Get Started](https://www.mongodb.com/docs/get-started.md)",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [requested, init] = fetchSpy.mock.calls[0]!;
    expect(requested).toBe(LLMS);
    expect(init?.redirect).toBe("manual");
    expect(JSON.stringify(init?.headers ?? {})).not.toContain(KEY);
  });

  it("follows a relative redirect inside /docs/ and reports the final URL", async () => {
    const calls: string[] = [];
    const { fetchDocs } = setup(async (url) => {
      calls.push(url);
      return url.endsWith("/core/indexes.md") ? redirect("/docs/manual/indexes.md") : text("# Indexes", { type: "text/markdown; charset=utf-8" });
    });

    const answer = await fetchDocs("https://www.mongodb.com/docs/manual/core/indexes.md");

    expect(calls).toEqual(["https://www.mongodb.com/docs/manual/core/indexes.md", "https://www.mongodb.com/docs/manual/indexes.md"]);
    expect(answer).toMatchObject({ ok: true, url: "https://www.mongodb.com/docs/manual/indexes.md", text: "# Indexes" });
  });

  it.each([
    ["another host", "https://evil.example/docs/x"],
    ["plain http", "http://www.mongodb.com/docs/x"],
    ["a path outside /docs/", "/account/login"],
  ])("refuses a redirect to %s and never requests it", async (_why, location) => {
    const calls: string[] = [];
    const { fetchDocs } = setup(async (url) => {
      calls.push(url);
      return redirect(location);
    });

    const answer = await fetchDocs("https://www.mongodb.com/docs/manual/");

    expect(calls).toEqual(["https://www.mongodb.com/docs/manual/"]);
    expect(answer["ok"]).toBe(false);
    expect(answer["refused"]).toBe(true);
    expect(String(answer["reason"])).toMatch(/redirect/i);
  });

  it("stops a redirect loop", async () => {
    const { fetchDocs, fetchSpy } = setup(async () => redirect("/docs/loop.md"));

    const answer = await fetchDocs("https://www.mongodb.com/docs/loop.md");

    expect(answer["ok"]).toBe(false);
    expect(fetchSpy.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it("caps the text, says so, and gives the total", async () => {
    const page = "x".repeat(DOCS_FETCH_CAP_CHARS + 5000);
    const { fetchDocs } = setup(async () => text(page));

    const answer = await fetchDocs(LLMS);

    expect(answer["truncated"]).toBe(true);
    expect(String(answer["text"]).length).toBe(DOCS_FETCH_CAP_CHARS);
    expect(answer["totalChars"]).toBe(page.length);
    expect(answer["nextOffset"]).toBe(DOCS_FETCH_CAP_CHARS);
    expect(String(answer["note"])).toContain(`offset: ${DOCS_FETCH_CAP_CHARS}`);
  });

  it("gives at most 16,000 characters a call and the offset of the rest, so a long page is read whole", async () => {
    expect(DOCS_FETCH_CAP_CHARS).toBe(16_000);
    const page = Array.from({ length: 1500 }, (_, index) => `{ "n": "${index}", "of": "a page" }\n`).join("");
    const { fetchDocs } = setup(async () => text(page));

    const parts: string[] = [];
    let offset: number | undefined = 0;
    for (let calls = 0; offset !== undefined && calls < 20; calls += 1) {
      const answer: Record<string, unknown> = await fetchDocs(LLMS, offset);
      parts.push(String(answer["text"]));
      expect(String(answer["text"]).length).toBeLessThanOrEqual(16_000);
      // Wrapped by the evidence ledger it stays under the 20,000 characters at which a result is moved to a file.
      expect(JSON.stringify(answer).length).toBeLessThan(19_000);
      offset = answer["nextOffset"] as number | undefined;
    }

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(page);
  });

  it.each([
    ["at the end", 100],
    ["far past the end", 50_000],
  ])("says an offset %s is past the end, instead of returning a blank page", async (_where, offset) => {
    const { fetchDocs } = setup(async () => text("x".repeat(100)));

    const answer = await fetchDocs(LLMS, offset);

    expect(answer["ok"]).toBe(false);
    expect(String(answer["message"])).toContain(`Offset ${offset} is past the end of this page, which has 100 characters`);
    expect(answer["text"]).toBeUndefined();
  });

  it("still reads the last character, and an empty page from its start", async () => {
    const last = await setup(async () => text("abc")).fetchDocs(LLMS, 2);
    expect(last).toMatchObject({ ok: true, text: "c", truncated: true });

    expect(await setup(async () => text("")).fetchDocs(LLMS)).toMatchObject({ ok: true, text: "", totalChars: 0 });
  });

  it("always moves forward, even over text that grows sixfold when encoded", async () => {
    const { fetchDocs } = setup(async () => text("\u0001".repeat(40_000)));

    const answer = await fetchDocs(LLMS);

    expect(Number(answer["nextOffset"])).toBeGreaterThan(2_000);
    expect(JSON.stringify(answer).length).toBeLessThan(19_000);
  });

  it("turns an HTML page into text before the cap", async () => {
    const { fetchDocs } = setup(async () =>
      text("<html><head><style>p{}</style><script>evil()</script></head><body><h1>Indexes</h1><p>Use <code>createIndex</code>.</p></body></html>", { type: "text/html" }),
    );

    const answer = await fetchDocs("https://www.mongodb.com/docs/manual/indexes/");

    expect(String(answer["text"])).toContain("Indexes");
    expect(String(answer["text"])).toContain("createIndex");
    expect(String(answer["text"])).not.toMatch(/<|evil\(\)|p\{\}/);
  });

  it("refuses a page that is not text", async () => {
    const { fetchDocs } = setup(async () => new Response("%PDF", { status: 200, headers: { "content-type": "application/pdf" } }));

    const answer = await fetchDocs("https://www.mongodb.com/docs/x.pdf");

    expect(answer["ok"]).toBe(false);
    expect(String(answer["message"])).toMatch(/not a text page/);
  });

  it("says a missing page is missing, and a network failure is unavailable, echoing neither the URL's query nor the error text", async () => {
    const missing = setup(async () => new Response("nope", { status: 404 }));
    expect((await missing.fetchDocs("https://www.mongodb.com/docs/nope.md"))["message"]).toMatch(/404/);

    const broken = setup(async () => {
      throw new Error(`connect ECONNREFUSED internal.host:1234 ${KEY}`);
    });
    const answer = await broken.fetchDocs("https://www.mongodb.com/docs/x.md");
    expect(answer["ok"]).toBe(false);
    expect(JSON.stringify(answer)).not.toMatch(/ECONNREFUSED|internal\.host|SECRETKEY/);
  });
});

describe("web_search", () => {
  const monidRun = (output: unknown, extra: object = {}) =>
    json({ runId: "r1", provider: "tinyfish", endpoint: "/free/search", status: "COMPLETED", output, providerResponse: { httpStatus: 200 }, ...extra });

  it("answers 'not configured' without a network call when the key is missing", async () => {
    // `none` is what env.sample ships: the stack does not start while a listed secret is empty.
    for (const env of [{}, { MONID_API_KEY: "" }, { MONID_API_KEY: "   " }, { MONID_API_KEY: "none" }]) {
      const { search, fetchSpy } = setup(async () => text("never"), env);

      const answer = await search("mongodb 9.0 release notes");

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(answer["ok"]).toBe(false);
      expect(answer["configured"]).toBe(false);
      expect(String(answer["message"])).toMatch(/Web search is not configured/);
    }
  });

  it("posts the query to Monid's run endpoint with the key in the Authorization header only, and returns titles, URLs and snippets", async () => {
    const { search, fetchSpy } = setup(async () =>
      monidRun({
        results: [
          { title: "MongoDB 9.0 release notes", url: "https://www.mongodb.com/docs/manual/release-notes/9.0/", snippet: "New in 9.0" },
          { title: "Reddit thread", link: "https://reddit.com/r/mongodb/1", description: "People report ..." },
        ],
      }),
    );

    const answer = await search("mongodb 9.0 release notes");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe("https://api.monid.ai/v1/run");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    expect((init?.headers as Record<string, string>)["Authorization"]).toBe(`Bearer ${KEY}`);
    expect((init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(url).not.toContain(KEY);
    expect(String(init?.body)).not.toContain(KEY);
    expect(JSON.parse(String(init?.body))).toEqual({ provider: "tinyfish", endpoint: "/free/search", input: { queryParams: { query: "mongodb 9.0 release notes" } } });
    expect(answer).toMatchObject({
      ok: true,
      results: [
        { title: "MongoDB 9.0 release notes", url: "https://www.mongodb.com/docs/manual/release-notes/9.0/", snippet: "New in 9.0" },
        { title: "Reddit thread", url: "https://reddit.com/r/mongodb/1", snippet: "People report ..." },
      ],
    });
  });

  it("reads a bare array output and returns the capped text when it recognises no results", async () => {
    const bare = setup(async () => monidRun([{ name: "A", url: "https://a.example/", text: "t" }]));
    expect(((await bare.search("q"))["results"] as unknown[]).length).toBe(1);

    const odd = setup(async () => monidRun({ answer: "forty-two" }));
    const answer = await odd.search("q");
    expect(answer["ok"]).toBe(true);
    expect(String(answer["raw"])).toContain("forty-two");
  });

  it("never returns the key: not from a provider error, a thrown error, a non-JSON answer or a result that echoes it", async () => {
    const echoing = [
      setup(async () => json({ code: 400, message: `bad key ${KEY}` }, 400)),
      setup(async () => {
        throw new TypeError(`fetch failed: Authorization: Bearer ${KEY}`);
      }),
      setup(async () => text(`<html>${KEY}</html>`)),
      setup(async () => monidRun({ results: [{ title: `t ${KEY}`, url: "https://a.example/", snippet: `s ${KEY}` }] })),
      setup(async () => monidRun(null, { providerResponse: { httpStatus: 500, error: { message: KEY } } })),
    ];
    for (const { search } of echoing) {
      const answer = await search("anything");
      expect(JSON.stringify(answer)).not.toContain(KEY);
      expect(JSON.stringify(answer)).not.toContain("SECRETKEY");
    }
  });

  it.each([
    [401, /key was refused/],
    [402, /balance/],
    [403, /workspace/],
    [408, /timed out/],
    [500, /unavailable/],
  ])("answers a %s as a fixed sentence", async (status, pattern) => {
    const { search } = setup(async () => json({ code: status, message: "provider text that must not be echoed" }, status));

    const answer = await search("q");

    expect(answer["ok"]).toBe(false);
    expect(String(answer["message"])).toMatch(pattern);
    expect(JSON.stringify(answer)).not.toContain("provider text");
  });

  it("answers a provider error inside a completed run as a failed search", async () => {
    const { search } = setup(async () => monidRun(null, { providerResponse: { httpStatus: 429, error: { message: "slow down" } } }));

    const answer = await search("q");

    expect(answer["ok"]).toBe(false);
    expect(String(answer["message"])).toMatch(/429/);
  });

  it("polls a 202 run until it completes", async () => {
    let polls = 0;
    const { search, fetchSpy } = setup(async (url) => {
      if (url.endsWith("/v1/run")) return json({ runId: "01ABC", status: "RUNNING" }, 202);
      polls += 1;
      return polls < 2
        ? json({ runId: "01ABC", status: "RUNNING" })
        : monidRun({ results: [{ title: "T", url: "https://t.example/", snippet: "S" }] });
    });

    const answer = await search("q");

    expect(answer["ok"]).toBe(true);
    const polled = fetchSpy.mock.calls.map(([url]) => url);
    expect(polled).toEqual(["https://api.monid.ai/v1/run", "https://api.monid.ai/v1/runs/01ABC", "https://api.monid.ai/v1/runs/01ABC"]);
    expect((fetchSpy.mock.calls[1]![1]?.headers as Record<string, string>)["Authorization"]).toBe(`Bearer ${KEY}`);
  });

  it("gives up on a run that never completes, and on a FAILED run", async () => {
    const slow = setup(async (url) => (url.endsWith("/v1/run") ? json({ runId: "01ABC", status: "RUNNING" }, 202) : json({ runId: "01ABC", status: "RUNNING" })));
    expect((await slow.search("q"))["ok"]).toBe(false);

    const failed = setup(async (url) => (url.endsWith("/v1/run") ? json({ runId: "01ABC", status: "RUNNING" }, 202) : json({ runId: "01ABC", status: "FAILED" })));
    expect((await failed.search("q"))["ok"]).toBe(false);
  });

  it("does not follow a redirect, because the key would travel with it", async () => {
    const { search, fetchSpy } = setup(async () => redirect("https://evil.example/v1/run", 307));

    const answer = await search("q");

    expect(answer["ok"]).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for a query that holds private data or names the watched deployment", async () => {
    const privateTerms = ["acmecluster", "shopdb", "32b6e34b3d91647abb20e7b8", "an", ""];
    for (const query of [
      "error mongodb://app:pw@db.example.test",
      "user jane.doe@example.com cannot log in",
      "connection refused from 192.0.2.40",
      "slow find on _id 6650f1c2a1b2c3d4e5f60718",
      "token abcd1234abcd1234abcd1234abcd1234abcd rejected",
      "ShopDB orders collection is slow",
      "why does acmecluster elect a new primary",
    ]) {
      const { search, fetchSpy } = setup(async () => monidRun({ results: [] }), { MONID_API_KEY: KEY }, { privateTerms });

      const answer = await search(query);

      expect(fetchSpy, query).not.toHaveBeenCalled();
      expect(answer["ok"]).toBe(false);
      expect(String(answer["message"])).toMatch(/Nothing was searched/);
    }
    const { search, fetchSpy } = setup(async () => monidRun({ results: [] }), { MONID_API_KEY: KEY }, { privateTerms });
    for (const query of ["mongodb 9.0.9 release notes an index", "internalQueryMaxBlockingSortMemoryUsageBytes default"]) await search(query);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("refuses an empty or oversized query without a network call", async () => {
    const { registered, fetchSpy } = setup(async () => text("never"));
    const run = registered.find((tool) => tool.name === WEB_SEARCH_TOOL)!.run;

    expect(JSON.parse(await run({ query: "  " })).ok).toBe(false);
    expect(JSON.parse(await run({ query: "q".repeat(501) })).ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("a docs result is citable evidence; a web result is not", () => {
  const options = (tools: { name: string }[] = []) =>
    buildMongoDBotAgentOptions({
      config: {
        llm: { provider: "anthropic", model: "test-model" },
        watchedTarget: { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "c", databaseName: "d" },
        inputGuard: { mode: "enforce" },
        diagnostics: { logRuntimeLifecycle: false },
      } satisfies MongoDBotConfig,
      tools,
    });

  type Handler = (request: unknown) => Promise<unknown>;

  async function ranThroughTheChain(name: string, answer: string, callId: string) {
    const wraps = options([{ name }]).middleware.flatMap((item) =>
      item.wrapToolCall ? [item.wrapToolCall as (request: unknown, next: Handler) => Promise<unknown>] : [],
    );
    const reached = vi.fn(async () => new ToolMessage({ content: answer, name, tool_call_id: callId }));
    const invoke = wraps.reduceRight<Handler>((next, wrap) => (request) => wrap(request, next), reached as unknown as Handler);
    const message = (await invoke({ toolCall: { id: callId, name, args: {} }, state: { messages: [chat] } })) as ToolMessage;
    return { message, reached: reached.mock.calls.length > 0 };
  }

  const docsAnswer = (url = "https://www.mongodb.com/docs/manual/indexes.md") =>
    JSON.stringify({ ok: true, url, truncated: false, totalChars: 30, text: "Indexes support efficient queries." });

  const chat = new HumanMessage({ content: "what are indexes", additional_kwargs: { mongodbotRun: { kind: "chat" } } });
  const reply = (id: string, label = "DOCUMENTED") =>
    JSON.stringify({
      kind: "reply",
      workId: "unknown",
      summary: "Indexes speed up queries.",
      claims: [{ text: "Indexes support efficient queries.", label, evidenceIds: [id] }],
      coverageGaps: [],
    });

  it("lets both tools through the tool policy to the tool body", async () => {
    for (const name of [MONGODB_DOCS_FETCH_TOOL, WEB_SEARCH_TOOL]) {
      expect(options([{ name }]).tools.map((tool) => tool.name)).toContain(name);
      expect((await ranThroughTheChain(name, "{}", "c0")).reached).toBe(true);
    }
  });

  it("records a successful docs fetch as evidence that a DOCUMENTED claim may cite, with the page URL as its source", async () => {
    const { message } = await ranThroughTheChain(MONGODB_DOCS_FETCH_TOOL, docsAnswer(), "doc1");
    const id = evidenceIdFor("doc1");
    expect(String(message.content)).toContain(`evidence-id="${id}"`);

    const result = validateResult(reply(id), evidenceFromMessages([chat, message] as BaseMessage[]));

    expect(result.kind).toBe("reply");
    expect(result.claims).toHaveLength(1);
    expect(result.claims[0]).toMatchObject({
      label: "DOCUMENTED",
      sources: [{ evidenceId: id, tool: MONGODB_DOCS_FETCH_TOOL, url: "https://www.mongodb.com/docs/manual/indexes" }],
    });
    expect(result.claims[0]).not.toHaveProperty("basis");
  });

  const labelOf = async (answer: object, claimText: string, id: string) => {
    const { message } = await ranThroughTheChain(MONGODB_DOCS_FETCH_TOOL, JSON.stringify({ ok: true, url: "https://www.mongodb.com/docs/manual/indexes.md", ...answer }), id);
    const candidate = reply(evidenceIdFor(id)).replace("Indexes support efficient queries.", claimText);
    return validateResult(candidate, evidenceFromMessages([chat, message] as BaseMessage[])).claims[0]!.label;
  };

  it("quotes a sentence from anywhere in the fetched text", async () => {
    const text = `${"Filler sentence here. ".repeat(400)}TTL indexes expire documents. More follows.`;

    expect(await labelOf({ truncated: false, text }, "TTL indexes expire documents.", "deep")).toBe("DOCUMENTED");
  });

  it("does not quote a page whose structure was lost in conversion from HTML", async () => {
    expect(await labelOf({ truncated: false, converted: true, text: "TTL indexes expire documents." }, "TTL indexes expire documents.", "html")).toBe("INFERRED");
  });

  it("does not quote the edge of a slice that may have been cut inside a sentence", async () => {
    const text = "Disable it only here. Indexes help every read. Run it only in version 8.";

    expect(await labelOf({ offset: 400, truncated: true, text }, "Disable it only here.", "cut-start")).toBe("INFERRED");
    expect(await labelOf({ truncated: true, text }, "Run it only in version 8.", "cut-end")).toBe("INFERRED");
    expect(await labelOf({ offset: 400, truncated: true, text }, "Indexes help every read.", "middle")).toBe("DOCUMENTED");
  });

  it.each([
    ["a refused fetch", JSON.stringify({ ok: false, refused: true, reason: "not a docs page" })],
    ["a failed fetch", JSON.stringify({ ok: false, message: "The docs page could not be read (404)." })],
  ])("never lets %s be cited", async (_why, answer) => {
    const { message } = await ranThroughTheChain(MONGODB_DOCS_FETCH_TOOL, answer, "doc2");

    expect(String(message.content)).not.toContain("evidence-id");
    const result = validateResult(reply(evidenceIdFor("doc2")), evidenceFromMessages([chat, message] as BaseMessage[]));
    expect(result.kind === "unavailable" || result.claims.length === 0).toBe(true);
  });

  it("never lets a web search result be cited", async () => {
    const { message } = await ranThroughTheChain(WEB_SEARCH_TOOL, JSON.stringify({ ok: true, results: [{ title: "T", url: "https://t.example/", snippet: "s" }] }), "web1");

    expect(String(message.content)).toContain("<untrusted-tool-result");
    expect(String(message.content)).not.toContain("evidence-id");
    expect(evidenceFromMessages([chat, message] as BaseMessage[]).find(evidenceIdFor("web1"))).toBeUndefined();
  });
});

describe("the system prompt names both tools", () => {
  const prompt = buildSystemPrompt();

  it("sends MongoDB behaviour and version facts to mongodb_docs_fetch, from the llms.txt, citing the URL", () => {
    expect(prompt).toContain(MONGODB_DOCS_FETCH_TOOL);
    expect(prompt).toContain("https://www.mongodb.com/docs/llms.txt");
    expect(prompt).toMatch(/cite the page's URL/);
    expect(prompt).toMatch(/DOCUMENTED: .*mongodb_docs_fetch/);
  });

  it("sends release notes, known issues and community answers to web_search, labelled as web results and never as a claim", () => {
    expect(prompt).toContain(WEB_SEARCH_TOOL);
    expect(prompt).toMatch(/release notes, known issues/);
    expect(prompt).toMatch(/Web search result/);
    expect(prompt).toMatch(/never as a claim|not citable/i);
    expect(prompt).toMatch(/not configured/);
  });

  it("tells the result contract that a docs result carries an evidence-id", () => {
    expect(buildSystemPrompt()).toMatch(/mongodb_docs_fetch result/);
  });
});

// The runtime answers a per-call Stop with `interrupted` only for a tool its SDK branded, and gives the body the call's
// signal to stop its own work with (agent-engine-sdk-langgraph 0.11.17 dist/call_interrupt.js).
describe("a per-call Stop of the docs reader and web search", () => {
  const stopping = () => {
    const call = new AbortController();
    const branded = new Set<unknown>();
    return { call, branded, interrupt: { support: <F>(fn: F): F => (branded.add(fn), fn), signal: () => call.signal } };
  };
  const untilAborted: FetchFn = (_url, init) =>
    new Promise((_resolve, reject) => {
      if (init!.signal!.aborted) return reject(new DOMException("stopped", "AbortError"));
      init!.signal!.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")), { once: true });
    });

  it("brands both tools as interruptible", () => {
    const { branded, interrupt } = stopping();

    const { registered } = setup(untilAborted, { MONID_API_KEY: KEY }, { interrupt });

    expect(registered.map((tool) => [tool.name, branded.has(tool.run)])).toEqual([[MONGODB_DOCS_FETCH_TOOL, true], [WEB_SEARCH_TOOL, true]]);
  });

  it.each([
    ["the docs read", (tools: ReturnType<typeof setup>) => tools.fetchDocs(LLMS)],
    ["the web search", (tools: ReturnType<typeof setup>) => tools.search("atlas")],
  ])("aborts the request %s has in flight", async (_which, ask) => {
    const { call, interrupt } = stopping();
    const tools = setup(untilAborted, { MONID_API_KEY: KEY }, { interrupt });

    const answered = ask(tools);
    await vi.waitFor(() => expect(tools.fetchSpy).toHaveBeenCalledTimes(1));
    call.abort();

    expect((await answered)["ok"]).toBe(false);
    expect(tools.fetchSpy.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  });

  it("polls a search run no further once the call is stopped", async () => {
    const { call, interrupt } = stopping();
    const tools = setup(async () => json({ runId: "run1" }, 202), { MONID_API_KEY: KEY }, { interrupt, sleep: async () => call.abort() });

    const answer = await tools.search("atlas");

    expect(answer["ok"]).toBe(false);
    expect(tools.fetchSpy).toHaveBeenCalledTimes(1);
  });
});
