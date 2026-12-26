// Reads the built demo page, so run `pnpm run build` first. Every word of MongoDBot's on it is rebuilt here by the
// product's own code, so the page fails when the product starts to say something else.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { repository } from "../src/data/repository.mjs";

const SITE = fileURLToPath(new URL("..", import.meta.url));
const ROOT = process.env.SITE_SOURCE_ROOT ?? path.join(SITE, "..");
const DIST = path.join(SITE, "dist");
const PAGE = path.join(DIST, "demo", "index.html");
assert.ok(existsSync(PAGE), "site/dist/demo is missing: run `pnpm run build` first");

const gate = (name) => createRequire(import.meta.url)(path.join(ROOT, "atlas-app/lib/gate", name));
const source = (file) => readFileSync(path.join(ROOT, file), "utf8");
const html = readFileSync(PAGE, "utf8");
const home = readFileSync(path.join(DIST, "index.html"), "utf8");

const decode = (text) => text.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const words = (part) => decode(part.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

// The element that carries data-<name>="<value>", up to its matching close tag.
function element(name, value, within = html) {
  const at = within.indexOf(`data-${name}="${value}"`);
  assert.ok(at >= 0, `no data-${name}="${value}"`);
  const start = within.lastIndexOf("<", at);
  const tag = /^<([a-z0-9]+)/.exec(within.slice(start))[1];
  const pattern = new RegExp(`<${tag}[\\s>]|</${tag}>`, "g");
  pattern.lastIndex = start;
  let depth = 0;
  for (let found = pattern.exec(within); found; found = pattern.exec(within)) {
    depth += found[0].startsWith("</") ? -1 : 1;
    if (depth === 0) return within.slice(start, pattern.lastIndex);
  }
  throw new Error("unclosed " + tag);
}

const lines = (part) => [...part.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map((found) => decode(found[1].replace(/<[^>]+>/g, "")));
const message = (name) => lines(element("message", name)).join("\n");

const HOUR = 3600000;
const DAY = 24 * HOUR;
const BRIEF_1 = Date.parse("2026-11-10T07:00:00Z");
const APPROVED = BRIEF_1 + 3 * 60000;

// One invented day, run through the shipped detector, brief and follow-up code with in-memory collections.
function world() {
  const { fakeCollection, clone } = gate("testSupport.js");
  const { detectSuggestedIndexes } = gate("suggestedIndexDetector.js");
  const { normalizeConfig } = gate("gateCore.js");
  const { runBrief } = gate("briefCore.js");
  const { GROUP_ID } = gate("eventsSupport.js");
  const config = { groupId: GROUP_ID, clusterName: "cluster1", databaseName: "shop", quietHours: { start: "22:00", end: "07:00" } };
  const [found] = detectSuggestedIndexes(
    { suggestedIndexes: [{ namespace: "shop.orders", index: [{ status: 1 }, { createdAt: -1 }], impact: ["s1"], weight: 1 }], shapes: [{ id: "s1", avgMs: 148, count: 40, inefficiencyScore: 12500 }] },
    normalizeConfig(config),
  ).candidates;
  const names = { findings: "findings", gateState: "gateState", work: "work", briefTicks: "briefTicks", outbox: "outbox", pingRecord: "pingRecord", maintenanceRuns: "maintenance_runs", memoryHealth: "memory_health", writeApprovals: "write_approvals", followUps: "follow_ups" };
  const collections = Object.fromEntries(Object.entries(names).map(([key, name]) => [key, fakeCollection(name)]));
  const sent = [];
  const clock = { at: BRIEF_1 };
  const deps = { config, collections, localRunner: true, now: () => clock.at, sha256Hex: (text) => createHash("sha256").update(text).digest("hex"), emitNotice: async (notice) => sent.push(clone(notice)), startRun: async () => ({ state: "started", executionId: "e" }) };
  const finding = { _id: found.fingerprint, detector: "suggested_index", severity: found.severity, title: found.title, evidence: found.evidence, state: "open", firstSeen: new Date(BRIEF_1 - 15 * 60000) };
  const card = { _id: "w-5e2a9c41b7d0", tool: "create-index", status: "awaiting_approval", proposedAt: new Date(BRIEF_1 - 14 * 60000), arguments: { database: "shop", collection: "orders", definition: [{ type: "classic", keys: { status: 1, createdAt: -1 } }] }, expectedEffect: "Adds an index on status and createdAt to the orders collection." };
  collections.findings.docs.push(finding);
  collections.writeApprovals.docs.push(card);

  async function brief(at) {
    clock.at = at;
    const state = collections.gateState.docs;
    const put = (doc) => {
      const index = state.findIndex((entry) => entry._id === doc._id);
      if (index >= 0) state[index] = doc;
      else state.push(doc);
    };
    const read = new Date(at - 60000);
    put({ _id: "alerts", readAt: read, unknown: null, open: [] });
    put({ _id: "sweep", ranAt: read });
    put({ _id: "vitals", at: read, tier: "M10", memoryPercent: 61.5, connections: 41, maxConnections: 1500, diskPercent: 38, cpuPercent: 7 });
    put({ _id: "checks", vitals: { at: read, items: [{ label: "replication lag", value: "0 s" }, { label: "oplog window", value: "112.5 h" }] }, backups: { at: read, items: [{ label: "newest backup", value: "1.6 h old, one due every 6 h" }] }, hosts: { at: read, items: [{ label: "nodes pinging", value: "3 of 3, newest ping 2 min ago" }] } });
    const before = sent.length;
    await runBrief(deps);
    assert.equal(sent.length, before + 1, JSON.stringify(collections.briefTicks.docs.at(-1)));
    return "MongoDBot:\n" + sent.at(-1).text;
  }
  return { collections, config, found, card, finding, brief };
}

function followUp(w) {
  const { checkFollowUps } = gate("followUps.js");
  const { slowLogReader } = gate("slowQuerySupport.js");
  const { normalizeConfig } = gate("gateCore.js");
  const rows = (count, end, docs) => Array.from({ length: count }, (_, i) => ({ process: 1, t: new Date(end - HOUR - (i * 19 * HOUR) / count).toISOString(), ns: "shop.orders", app: "shop", command: "find", stages: [], ms: 900, docs, returned: 3, plan: "COLLSCAN", extraCommand: { filter: { status: "paid" } } }));
  const reader = slowLogReader({ rows: rows(40, APPROVED, 12500).concat(rows(2, APPROVED + DAY, 10)) });
  const queryShape = JSON.stringify({ cmdNs: { db: "shop", coll: "orders" }, command: "find", filter: { status: { $eq: "?string" } }, sort: { createdAt: -1 } });
  reader.getQueryShapeSummaries = async ({ since }) => {
    const [docs, ms] = since < APPROVED ? [12500, 140] : [10, 2];
    return { ok: true, body: { queryStatsCollection: { mode: "SAMPLED", sampleRate: 0.05 }, summaries: [{ namespace: "shop.orders", command: "find", execCount: 40, docsExamined: 40 * docs, totalWorkingMillis: 40 * ms, queryShapeHash: "A".repeat(64), queryShape }] } };
  };
  reader.listEvents = async () => ({ ok: true, body: { results: [] } });
  const config = normalizeConfig({ ...w.config, clusterName: "shopcluster", quietHours: null });
  const deps = { collections: w.collections, reader, localRunner: true };
  return (at) => checkFollowUps(deps, config, at);
}

test("the first brief is the message the shipped brief code writes", async () => {
  assert.equal(message("brief"), await world().brief(BRIEF_1));
});

test("after Approve, the follow-up arrives as the shipped code writes it, two mornings later", async () => {
  const w = world();
  await w.brief(BRIEF_1);
  Object.assign(w.card, { status: "executed", decidedAt: new Date(APPROVED) });
  w.collections.writeApprovals.docs.splice(0, 1, w.card);
  const check = followUp(w);
  await check(APPROVED + 2 * 60000);
  Object.assign(w.collections.findings.docs[0], { state: "resolved", resolvedAt: new Date(BRIEF_1 + DAY - 15 * 60000), resolution: { observed: "no longer suggested" } });
  assert.doesNotMatch(await w.brief(BRIEF_1 + DAY), /Index follow-up/, "24 hours have not passed at the next brief");
  await check(APPROVED + DAY + 5 * 60000);
  assert.equal(message("after-approve"), await w.brief(BRIEF_1 + 2 * DAY));
});

test("after Reject, the next brief lists the suggestion as still open and nothing else is claimed", async () => {
  const w = world();
  await w.brief(BRIEF_1);
  w.collections.writeApprovals.docs[0].status = "rejected";
  assert.equal(message("after-reject"), await w.brief(BRIEF_1 + DAY));
});

test("the card is worded as the chat page and the runner word it", async () => {
  const w = world();
  const page = source("packages/mongodbot-local/src/telegramStandInPage.mjs");
  const runner = source("packages/mongodbot-local/src/writeGate.mjs");
  const said = (name, text) => assert.ok(text.includes(name), "the product no longer says: " + name);
  const card = element("part", "card");
  const text = words(card);
  for (const phrase of ["Waiting for your approval.", "Done. The change ran once.", "Rejected. It did not run.", "Running now."]) {
    said(phrase, page);
    assert.ok(words(html).includes(phrase), phrase);
  }
  for (const phrase of ["What MongoDBot says it does", "Exact command", "Asked by", "Sentinel check: ", "Where"]) said(phrase, page);
  const sentinel = /const SENTINEL = "([^"]+)";/.exec(page)[1];
  const unasked = /const WATCH_REQUEST = \{ note: "([^"]+)" \};/.exec(runner)[1];
  const followNote = /const FOLLOW_UP_NOTE = "([^"]+)";/.exec(runner)[1];
  said('"create-index": "creates an index"', runner);
  said("command: record.tool + \" \" + JSON.stringify(masked, null, 2),", runner);
  said('(card.status === "awaiting_approval" ? "Review " : "") + card.tool + " (" + card.id + ")"', page);
  assert.ok(text.startsWith(`Review create-index (${w.card._id}) Waiting for your approval. creates an index Where example-project / cluster1 / shop Sentinel check: allow `), text);
  assert.ok(text.includes(sentinel));
  assert.ok(text.includes("What MongoDBot says it does " + w.card.expectedEffect + " Asked by " + unasked + " Exact command "), text);
  assert.equal(decode(/<pre[^>]*>([\s\S]*?)<\/pre>/.exec(card)[1]), "create-index " + JSON.stringify(w.card.arguments, null, 2));
  assert.ok(words(element("part", "done")).includes(`create-index (${w.card._id}) Done. The change ran once.`));
  assert.ok(words(element("part", "done")).includes("Result " + followNote));
  assert.ok(words(element("part", "rejected")).includes(`create-index (${w.card._id}) Rejected. It did not run.`));
});

test("four beats of one day, with both endings in the page before any script", () => {
  assert.deepEqual([...html.matchAll(/data-beat="(\d)"/g)].map((found) => found[1]), ["1", "2", "3", "4"]);
  for (const ending of ["approve", "reject"]) assert.equal(html.split(`data-ending="${ending}"`).length - 1, 2, ending);
  assert.match(words(element("ending", "reject", element("beat", "3"))), /Nothing in your Atlas project changed/);
  assert.match(html, /<button[^>]*data-choose="approve"[^>]*>\s*Approve\s*<\/button>/);
  assert.match(html, /<button[^>]*data-choose="reject"[^>]*>\s*Reject\s*<\/button>/);
});

test("the page says it is invented and connected to nothing, above every beat", () => {
  const label = html.indexOf("Invented demo, no cluster connected");
  assert.ok(label > 0 && label < html.indexOf('data-beat="1"'));
  assert.equal(html.split("Invented demo, no cluster connected").length - 1, 1);
});

const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
const styles = () => [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="\/([^"]+)"/g)].map((found) => readFileSync(path.join(DIST, found[1]), "utf8")).join("\n") + [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((found) => found[1]).join("\n");

test("the page makes no network call and loads nothing from another host", () => {
  const code = scripts.map((found) => found[1] + found[2]).join("\n");
  assert.doesNotMatch(code, /\bfetch\b|XMLHttpRequest|WebSocket|EventSource|sendBeacon|\bimport\s*\(|\bsrc=|new Image|<form/);
  const asked = [...html.matchAll(/<(?:img|iframe|source|video|audio|embed|object)[^>]*/g), ...(styles() + html).matchAll(/url\(\s*["']?https?:|@import/g)];
  assert.deepEqual(asked.map((found) => found[0]), []);
  assert.deepEqual([...html.matchAll(/<link[^>]*\shref="([^"]*)"/g)].map((found) => found[1]).filter((url) => !/^\/(?!\/)/.test(url)), []);
});

test("at most 15 KB of script and 150 KB before the first view", () => {
  const bytes = scripts.reduce((total, found) => total + Buffer.byteLength(found[2]), 0);
  assert.ok(scripts.length > 0 && bytes <= 15 * 1024, "script bytes " + bytes);
  const fonts = readdirSync(path.join(DIST, "_astro")).filter((file) => file.endsWith(".woff2")).reduce((total, file) => total + readFileSync(path.join(DIST, "_astro", file)).length, 0);
  const gz = (text) => gzipSync(text, { level: 9 }).length;
  const total = gz(html) + gz(styles()) + fonts + gz(readFileSync(path.join(DIST, "favicon.svg")));
  assert.ok(total <= 150 * 1024, "first view bytes " + total);
});

test("the finished day links to the quick start, and the home page links to the demo", () => {
  const after = element("beat", "4");
  assert.ok(after.includes(`href="${repository}#quickstart"`));
  assert.ok(source("README.md").includes("## Quickstart") && source("README.md").includes("## Try it without an account"));
  assert.ok(home.includes('href="/demo/"'));
});

test("no promise of speed and no word the brand never claims", () => {
  const text = words(html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ")).replaceAll("Your always-on MongoDB engineer.", "").toLowerCase();
  const banned = ["faster", "speed-up", "speeds up", "quicker", "always-on", "24/7", "private", "verified", "accurate", "proven", "secure", "safe", "production-ready", "autopilot"];
  assert.deepEqual(banned.filter((word) => new RegExp("(?<![a-z])" + word + "(?![a-z])").test(text)), []);
});

// Just enough of a document to run the page's one script: its beats, its buttons and the clicks on them.
function play() {
  const node = (data = {}) => {
    const attributes = new Set();
    return {
      dataset: data,
      attributes,
      focus() {},
      setAttribute: (name) => attributes.add(name),
      removeAttribute: (name) => attributes.delete(name),
      toggleAttribute: (name, on) => (on ? attributes.add(name) : attributes.delete(name)),
    };
  };
  const beats = ["1", "2", "3", "4"].map((beat) => node({ beat }));
  const buttons = ["approve", "reject"].map((choose) => node({ choose }));
  const found = { "[data-beat]": beats, "[data-rail]": [], ".review button": buttons, "[aria-disabled]": buttons };
  let click;
  let later;
  const day = {
    dataset: { state: "waiting" },
    querySelectorAll: (query) => found[query],
    querySelector: () => node(),
    addEventListener: (_, listener) => (click = listener),
  };
  const document = { querySelector: () => day, documentElement: { classList: { add() {} } } };
  new Function("document", "scrollTo", "setTimeout", "clearTimeout", scripts[0][2])(document, () => {}, (run) => (later = run), () => (later = undefined));
  return {
    day,
    press: (data) => click({ target: { closest: () => node(data) } }),
    wait: () => later?.(),
    beat: () => beats.filter((section) => section.attributes.has("data-current")).map((section) => section.dataset.beat).join(),
  };
}

test("Approve and Reject each play through to the fourth beat, and the day starts again", () => {
  const demo = play();
  for (const choice of ["approve", "reject"]) {
    assert.equal(demo.beat(), "1");
    demo.press({ go: "2" });
    demo.press({ choose: choice });
    demo.press({ choose: "reject" });
    demo.wait();
    assert.equal(demo.beat(), "3");
    assert.equal(demo.day.dataset.choice, choice, "a second press changes nothing");
    demo.press({ go: "4" });
    assert.equal(demo.beat(), "4", choice);
    demo.press({ restart: "" });
  }
});
