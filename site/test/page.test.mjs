// Reads the built page, so run `pnpm run build` first.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { copy } from "../src/data/copy.mjs";
import { repository } from "../src/data/repository.mjs";

const SITE = fileURLToPath(new URL("..", import.meta.url));
const ROOT = process.env.SITE_SOURCE_ROOT ?? path.join(SITE, "..");
const DIST = path.join(SITE, "dist");
assert.ok(existsSync(path.join(DIST, "index.html")), "site/dist is missing: run `pnpm run build` first");

const html = readFileSync(path.join(DIST, "index.html"), "utf8");
const plain = (markdown) => markdown.replace(/\[((?:[^\][]|\[[^\]]*\])*)\]\([^)\s]*\)/g, "$1").replace(/\*\*|`/g, "").replace(/\s+/g, " ");
const decode = (text) => text.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const squash = (text) => text.replace(/\s+/g, " ").trim();
const visible = squash(decode(html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ")));
const spoken = [...html.matchAll(/\s(?:alt|aria-label|content|title)="([^"]*)"/g)].map((found) => decode(found[1])).join(" ");

const documents = ["README.md", ...(existsSync(path.join(ROOT, "docs")) ? readdirSync(path.join(ROOT, "docs"), { recursive: true }).map((f) => path.join("docs", String(f))).filter((f) => f.endsWith(".md")) : [])];
const raw = documents.map((file) => readFileSync(path.join(ROOT, file), "utf8")).join("\n");
const written = raw + "\n" + plain(raw);

const blocksOf = (steps) => steps.flatMap((step) => [step.code, step.then?.code].filter(Boolean));

const claims = [];
(function walk(node) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node.from)) claims.push(node);
  for (const value of Object.values(node)) walk(value);
})(copy);

test("every claim names README text that is still there", () => {
  assert.ok(claims.length > 30, "expected the claims of the copy module, found " + claims.length);
  const missing = claims.flatMap((claim) => (claim.from.length ? claim.from.filter((quote) => !written.includes(quote)) : ["(no source) " + claim.text]));
  assert.deepEqual(missing, []);
});

test("every claim in the copy module is on the page", () => {
  const page = visible + " " + squash(spoken);
  assert.deepEqual(claims.map((claim) => squash(claim.text)).filter((text) => !page.includes(text)), []);
});

test("sample messages and quickstart commands are the README's own", () => {
  for (const message of copy.says.messages) assert.ok(raw.includes(message.body), "message not in README: " + message.body.slice(0, 60));
  const lines = blocksOf(copy.quickstart.steps).flatMap((block) => block.replace("<address of this repository>", repository).split("\n"));
  assert.deepEqual(lines.filter((line) => !raw.split("\n").includes(line)), []);
});

const recipient = (cell) => cell.split(/[,(]/)[0].trim();
const HOSTS = [["anthropic.com", "Anthropic"], ["googleapis.com", "Google"], ["voyageai.com", "Voyage AI"], ["monid.ai", "Monid"], ["mongodb.com", "MongoDB"], ["telegram.org", "Telegram"]];

test("the recipients table names the README's recipients, and everyone the manifests and the notices send to", () => {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
  const table = readme.slice(readme.indexOf("| Who | What it receives |")).split("\n\n")[0].split("\n").slice(2);
  const published = copy.leaves.rows.map(([who]) => recipient(who));
  assert.deepEqual(published, table.map((row) => recipient(row.split("|")[1])));

  const manifests = ["agents/mongodbot/agent.yaml", "agents/mongodbot/agent.canary.yaml"].map((file) => readFileSync(path.join(ROOT, file), "utf8")).join("\n");
  const hosts = [...[...manifests.matchAll(/fqdn: (\S+)/g)].map((found) => found[1]), ...readFileSync(path.join(ROOT, "packages/mongodbot-local/src/telegramNotify.mjs"), "utf8").match(/api\.telegram\.org/g)];
  assert.ok(hosts.length > 5);
  const unnamed = hosts.filter((host) => !published.includes(HOSTS.find(([domain]) => host === domain || host.endsWith("." + domain))?.[1]));
  assert.deepEqual(unnamed, []);
});

test("the Telegram row covers the notices beside the local chat page, not only real mode", () => {
  const [who, what] = copy.leaves.rows.find(([name]) => recipient(name) === "Telegram");
  assert.match(who, /notices/);
  assert.match(what.text, /with notices, your chat id and fixed lines/);
});

test("no word the brand never claims", () => {
  const banned = ["always-on", "always on", "24/7", "private", "nothing leaves your machine", "verified", "accurate", "fact-checked", "hallucination-free", "proven", "secure", "safe", "production-ready", "tamper-proof", "autopilot"];
  const text = (visible + " " + spoken).replaceAll("Your always-on MongoDB engineer.", "").toLowerCase();
  assert.deepEqual(banned.filter((word) => new RegExp("(?<![a-z])" + word + "(?![a-z])").test(text)), []);
});

test("the page asks no other host for anything", () => {
  const css = readdirSync(path.join(DIST, "_astro")).filter((f) => f.endsWith(".css")).map((f) => readFileSync(path.join(DIST, "_astro", f), "utf8")).join("\n");
  const asked = [
    ...[...html.matchAll(/<(?:script|img|iframe|source|video|audio|embed)[^>]*\s(?:src|srcset)="([^"]*)"/g)].map((m) => m[1]),
    ...[...html.matchAll(/<link[^>]*\shref="([^"]*)"/g)].map((m) => m[1]),
    ...[...(css + html).matchAll(/url\(\s*["']?([^"')]+)/g)].map((m) => m[1]),
    ...[...css.matchAll(/@import\s+["']([^"']+)/g)].map((m) => m[1]),
  ];
  assert.ok(asked.length > 0);
  assert.deepEqual(asked.filter((url) => !/^(\/(?!\/)|#|data:)/.test(url)), []);
});

test("the built page is complete before any script: drawn dial, poster state, all marks", () => {
  assert.match(html, /<html lang="en" data-renderer="poster">/);
  const first = html.slice(html.indexOf("data-dial3d"), html.indexOf("</svg>", html.indexOf("data-dial3d")));
  assert.equal(first.split('data-mark="alert"').length - 1, 288);
  assert.equal(first.split('data-mark="sweep"').length - 1, 48);
});

test("the minifier keeps the scroll timeline out of the animation shorthand, where browsers drop it", () => {
  const css = readdirSync(path.join(DIST, "_astro")).filter((f) => f.endsWith(".css")).map((f) => readFileSync(path.join(DIST, "_astro", f), "utf8")).join("\n");
  assert.match(css, /animation-timeline:\s*--day/);
  assert.doesNotMatch(css, /animation:[^;}]*--day/);
});

const source = (file) => readFileSync(path.join(ROOT, file), "utf8");

const shapes = (svg) => [
  svg.match(/viewBox="([^"]*)"/)[1],
  ...[...svg.matchAll(/<(circle|path)\b([^>]*?)\/?>/g)].map(([, tag, attributes]) => tag + " " + [...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => name + "=" + value).sort().join(" ")),
];

test("the site's mark and icon are the chat page's mark", () => {
  const chat = shapes(source("packages/mongodbot-local/src/telegramStandInPage.mjs").match(/<svg class="mark"[\s\S]*?<\/svg>/)[0]);
  const marks = [...html.matchAll(/class="brand"[^>]*>\s*(<svg[\s\S]*?<\/svg>)/g)].map((found) => found[1]);
  assert.equal(marks.length, 2, "the header and the footer each carry the mark");
  for (const mark of [...marks, readFileSync(path.join(DIST, "favicon.svg"), "utf8")]) assert.deepEqual(shapes(mark), chat);
});

test("the Run step carries the chat address warning", () => {
  const run = visible.slice(visible.indexOf("The runner stays in the foreground."), visible.indexOf("Status and licence", visible.indexOf("The runner stays in the foreground.")));
  assert.ok(run.includes("Anyone who has that address and can reach the port can chat as you and approve writes. On a remote host, run ssh -N -L 8791:127.0.0.1:8791 <user>@<that host> on your own computer and leave it running while you use the page; do not expose the port."), run);
});

test("the example card has the shape of the card the runner builds", () => {
  assert.ok(source("packages/mongodbot-local/src/writeGate.mjs").includes('command: record.tool + " " + JSON.stringify(masked, null, 2),'), "the runner builds the command another way now");
  assert.ok(source("packages/mongodbot-local/src/telegramStandInPage.mjs").includes('say(title, w.tool + " (" + w.id + ")");'), "the page heads a card another way now");
  const allowed = JSON.parse(source("packages/mongodbot-agent/src/writeProposal.ts").match(/"create-index": (\[[^\]]*\])/)[1]);
  const { tool, command, target } = copy.approve.card;
  const found = /^([a-z-]+) (\{[\s\S]*\})$/.exec(command);
  assert.ok(found, command);
  assert.equal(found[1], "create-index");
  assert.equal(tool, "create-index (example)");
  const args = JSON.parse(found[2]);
  assert.equal(command, "create-index " + JSON.stringify(args, null, 2));
  assert.deepEqual(Object.keys(args).filter((key) => !allowed.includes(key)), []);
  assert.equal(args.definition[0].type, "classic");
  assert.ok(Object.keys(args.definition[0].keys).length > 0);
  assert.ok(target.endsWith("/ " + args.database));
});

test("the site says once, in one plain sentence, what the Sentinel is that the chat page names, right after the second model call it is", () => {
  const section = squash(decode(html.slice(html.indexOf('id="approve-h"'), html.indexOf('id="leaves-h"')).replace(/<[^>]+>/g, " ")));
  const sentence = "The chat page calls that second model the Sentinel: it checks each proposed change before you see it.";
  assert.equal(copy.approve.sentinel, sentence);
  assert.equal(section.split(sentence).length, 2, "once");
  assert.ok(section.indexOf("A second model call checks it") < section.indexOf(sentence) && section.indexOf(sentence) < section.indexOf("Where that stops"), "after the sentence that says a second model call checks it, before the limits");
  assert.equal(visible.match(/Sentinel/g).length, 1, "no other place on the site uses the word");
  const page = source("packages/mongodbot-local/src/telegramStandInPage.mjs");
  assert.ok(page.includes("The Sentinel is a second model that checks each proposed change before you see it."), "the chat page defines the word the same way");
});

test("the example card follows the real review flow: Review on the list line, and Reject beside an Approve that waits only in the view it opens", () => {
  const section = html.slice(html.indexOf('id="approve-h"'), html.indexOf('id="leaves-h"'));
  const list = section.slice(section.indexOf('<div class="card card-list'), section.indexOf('<p class="card-opens'));
  const view = section.slice(section.indexOf('<div class="card card-view'), section.indexOf("<figcaption"));
  const words = (part) => squash(decode(part.replace(/<[^>]+>/g, " ")));
  assert.equal(words(list), "create-index (example) Waiting for your approval. Adds an index on status and createdAt to the orders collection. example-project / example-cluster / shop Review");
  assert.doesNotMatch(words(list), /Approve|Reject/, "the list line offers Review only");
  assert.match(words(section), /Review opens the whole change in a view of its own\. Reject is there from the start; Approve stays marked off, as below, until every part of the change has been on screen\./);
  assert.match(words(view), /^Review create-index \(example\) What it is said to do Adds an index .* Exact command create-index \{/);
  assert.match(words(view), /Reject Read the whole change to approve: 4 parts not yet shown$/);
  const buttons = [...section.matchAll(/<span class="fake[^"]*">([\s\S]*?)<\/span>/g)].map((found) => words(found[1]));
  assert.deepEqual(buttons, ["Review", "Reject", "Read the whole change to approve: 4 parts not yet shown"], "no picture of a ready Approve");
  const page = source("packages/mongodbot-local/src/telegramStandInPage.mjs");
  assert.ok(page.includes('const word = needsOwner(w) ? "Review" : "Details";'), "the page names its list button another way now");
  assert.ok(page.includes('(card.status === "awaiting_approval" ? "Review " : "") + card.tool + " (" + card.id + ")"'), "the page titles the view another way now");
  assert.ok(page.includes('"Read the whole change to approve: " + left'), "the page words the waiting Approve another way now");
  assert.ok(copy.approve.card.approveWaiting.startsWith("Read the whole change to approve: "));
  assert.equal(copy.approve.card.viewTitle, "Review " + copy.approve.card.tool);
  assert.equal(copy.approve.card.review, "Review");
  const css = readdirSync(path.join(DIST, "_astro")).filter((f) => f.endsWith(".css")).map((f) => readFileSync(path.join(DIST, "_astro", f), "utf8")).join("\n");
  assert.match(css, /\.approve-fake\{[^}]*border-style:dashed/, "the waiting Approve is drawn as the page draws it");
});

test("a wrapped command still reads, character for character, as the command", () => {
  const blocks = [...html.matchAll(/<pre[^>]*><code>([\s\S]*?)<\/code><\/pre>/g)].map((found) => decode(found[1].replace(/<[^>]+>/g, "")));
  assert.deepEqual(blocks, blocksOf(copy.quickstart.steps).map((block) => block.replace("<address of this repository>", repository)));
  const css = readdirSync(path.join(DIST, "_astro")).filter((f) => f.endsWith(".css")).map((f) => readFileSync(path.join(DIST, "_astro", f), "utf8")).join("\n");
  assert.match(css, /\.steps pre\{[^}]*white-space:pre-wrap/);
});

test("the stack step is two blocks to copy, with the filling in of .env between them", () => {
  const step = html.slice(html.indexOf(">Start the stack</h3>"), html.indexOf(">Configure the runner</h3>"));
  const parts = [...step.matchAll(/<pre[^>]*><code>([\s\S]*?)<\/code><\/pre>/g)];
  assert.deepEqual(parts.map((found) => decode(found[1].replace(/<[^>]+>/g, ""))), ["cp env.sample .env\nchmod 600 .env", "cd ../..\npnpm run local:stack"]);
  const between = step.slice(parts[0].index + parts[0][0].length, parts[1].index);
  assert.match(squash(decode(between.replace(/<[^>]+>/g, " "))), /^Fill in \.env, then start the stack from the top of the clone\.$/);
});

test("a file path in a command wraps after a slash, and a name is broken only when it is longer than the line", () => {
  assert.ok(html.includes("mongodbot-local/<wbr>values.example.json"), "a break is offered after each slash");
  const css = readdirSync(path.join(DIST, "_astro")).filter((f) => f.endsWith(".css")).map((f) => readFileSync(path.join(DIST, "_astro", f), "utf8")).join("\n");
  const rule = /\.steps pre\{([^}]*)\}/.exec(css)[1];
  assert.match(rule, /overflow-wrap:break-word/);
  assert.doesNotMatch(rule, /overflow-wrap:anywhere|word-break:break-all/);
});

const anchors = (page) => [...page.matchAll(/<a\s[^>]*href="(https?:[^"]*)"/g)].map((found) => found[1]);

// The page as built with another value of the one repository address constant.
function builtWith(address) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "site-repository-"));
  try {
    for (const entry of ["src", "public", "astro.config.mjs", "package.json"]) cpSync(path.join(SITE, entry), path.join(dir, entry), { recursive: true });
    symlinkSync(path.join(SITE, "node_modules"), path.join(dir, "node_modules"));
    const constant = path.join(dir, "src/data/repository.mjs");
    const set = /export const repository = "[^"]*";/;
    assert.match(readFileSync(constant, "utf8"), set);
    writeFileSync(constant, readFileSync(constant, "utf8").replace(set, "export const repository = " + JSON.stringify(address) + ";"));
    execFileSync(process.execPath, [path.join(dir, "node_modules/astro/bin/astro.mjs"), "build"], { cwd: dir, env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" }, stdio: "pipe" });
    return decode(readFileSync(path.join(dir, "dist/index.html"), "utf8")).replace(/<wbr>/g, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("without a repository address the page links to none and says so", () => {
  const built = builtWith("");
  assert.deepEqual(anchors(built), []);
  assert.ok(built.includes("is not set on this page yet"));
  assert.ok(built.includes("git clone <address of this repository> mongodbot"));
});

test("setting the one repository address constant renders the links", () => {
  const built = builtWith("https://code.example.test/owner/mongodbot");
  const at = "https://code.example.test/owner/mongodbot";
  assert.deepEqual([...new Set(anchors(built))].sort(), [at, at + "/blob/HEAD/LICENSE", at + "/blob/HEAD/README.md#quickstart", at + "/blob/HEAD/SECURITY.md", at + "/blob/HEAD/docs/setup.md", at + "/blob/HEAD/docs/setup.md#2-make-the-read-only-atlas-mcp-configuration"]);
  assert.ok(built.includes("git clone " + at + " mongodbot"));
  assert.ok(!built.includes("is not set on this page yet") && !built.includes("<address of this repository>"));
});

test("the published heading and README share the MongoDBot slogan", () => {
  const slogan = "Your always-on MongoDB engineer.";
  assert.equal(copy.hero.awake.text, slogan);
  assert.ok(readFileSync(path.join(ROOT, "README.md"), "utf8").includes(slogan));
  assert.ok(readFileSync(path.join(DIST, "index.html"), "utf8").includes(slogan));
});
