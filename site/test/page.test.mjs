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
// Astro writes a small stylesheet into the page and a large one beside it, so both are read.
const css = [html, ...readdirSync(path.join(DIST, "_astro")).filter((f) => f.endsWith(".css")).map((f) => readFileSync(path.join(DIST, "_astro", f), "utf8"))].join("\n");
const plain = (markdown) => markdown.replace(/\[((?:[^\][]|\[[^\]]*\])*)\]\([^)\s]*\)/g, "$1").replace(/\*\*|`/g, "").replace(/\s+/g, " ");
const decode = (text) => text.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const squash = (text) => text.replace(/\s+/g, " ").trim();
const visible = squash(decode(html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ")));
const spoken = [...html.matchAll(/\s(?:alt|aria-label|content|title)="([^"]*)"/g)].map((found) => decode(found[1])).join(" ");

const documents = ["README.md", ...(existsSync(path.join(ROOT, "docs")) ? readdirSync(path.join(ROOT, "docs"), { recursive: true }).map((f) => path.join("docs", String(f))).filter((f) => f.endsWith(".md")) : [])];
const raw = documents.map((file) => readFileSync(path.join(ROOT, file), "utf8")).join("\n");
const written = raw + "\n" + plain(raw);

const claims = [];
(function walk(node) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node.from)) claims.push(node);
  for (const value of Object.values(node)) walk(value);
})(copy);

test("every claim names README text that is still there", () => {
  assert.ok(claims.length > 10, "expected the claims of the copy module, found " + claims.length);
  const missing = claims.flatMap((claim) => (claim.from.length ? claim.from.filter((quote) => !written.includes(quote)) : ["(no source) " + claim.text]));
  assert.deepEqual(missing, []);
});

test("every claim in the copy module is on the page", () => {
  const page = visible + " " + squash(spoken);
  assert.deepEqual(claims.map((claim) => squash(claim.text)).filter((text) => !page.includes(text)), []);
});

const WORDS = 200;

test("the page says what it is in at most " + WORDS + " words", () => {
  const body = html.slice(html.indexOf("<body")).replace(/<(script|style|pre)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ");
  const count = squash(decode(body)).split(" ").length;
  assert.ok(count <= WORDS, count + " words: cut some before adding more");
});

test("the commands are the README's guided start, line for line", () => {
  const block = decode(/<pre[^>]*><code>([\s\S]*?)<\/code><\/pre>/.exec(html)[1].replaceAll("<wbr>", ""));
  assert.equal(block, copy.get.code.replace("<address of this repository>", repository));
  assert.ok(raw.includes("```bash\n" + block + "\n```"));
});

const recipient = (cell) => cell.split(/[,(]/)[0].trim();
const HOSTS = [["anthropic.com", "Anthropic"], ["googleapis.com", "Google"], ["voyageai.com", "Voyage AI"], ["monid.ai", "Monid"], ["mongodb.com", "MongoDB"], ["telegram.org", "Telegram"]];

test("the README's recipients table, which the page links to, names everyone the manifests and the notices send to", () => {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
  const table = readme.slice(readme.indexOf("| Who | What it receives |")).split("\n\n")[0].split("\n").slice(2);
  const published = table.map((row) => recipient(row.split("|")[1]));

  const manifests = ["agents/mongodbot/agent.yaml", "agents/mongodbot/agent.canary.yaml"].map((file) => readFileSync(path.join(ROOT, file), "utf8")).join("\n");
  const hosts = [...[...manifests.matchAll(/fqdn: (\S+)/g)].map((found) => found[1]), ...readFileSync(path.join(ROOT, "packages/mongodbot-local/src/telegramNotify.mjs"), "utf8").match(/api\.telegram\.org/g)];
  assert.ok(hosts.length > 5);
  const unnamed = hosts.filter((host) => !published.includes(HOSTS.find(([domain]) => host === domain || host.endsWith("." + domain))?.[1]));
  assert.deepEqual(unnamed, []);
  assert.ok(html.includes(`href="${repository}#what-leaves-your-machine"`));
  assert.ok(readme.includes("## What leaves your machine"));
});

test("the Telegram row covers the notices beside the local chat page, not only real mode", () => {
  const row = readFileSync(path.join(ROOT, "README.md"), "utf8").split("\n").find((line) => line.startsWith("| Telegram"));
  assert.match(row.split("|")[1], /notices/);
  assert.match(row, /with notices, your chat id and fixed lines/);
});

test("no word the brand never claims", () => {
  const banned = ["always-on", "always on", "24/7", "private", "nothing leaves your machine", "verified", "accurate", "fact-checked", "hallucination-free", "proven", "secure", "safe", "production-ready", "tamper-proof", "autopilot"];
  const text = (visible + " " + spoken).replaceAll("Your always-on MongoDB engineer.", "").toLowerCase();
  assert.deepEqual(banned.filter((word) => new RegExp("(?<![a-z])" + word + "(?![a-z])").test(text)), []);
});

test("the page asks no other host for anything", () => {
  const asked = [
    ...[...html.matchAll(/<(?:script|img|iframe|source|video|audio|embed)[^>]*\s(?:src|srcset)="([^"]*)"/g)].map((m) => m[1]),
    ...[...html.matchAll(/<link[^>]*\shref="([^"]*)"/g)].map((m) => m[1]),
    ...[...(css + html).matchAll(/url\(\s*["']?([^"')]+)/g)].map((m) => m[1]),
    ...[...css.matchAll(/@import\s+["']([^"']+)/g)].map((m) => m[1]),
  ];
  assert.ok(asked.length > 0);
  assert.deepEqual(asked.filter((url) => !/^(\/(?!\/)|#|data:)/.test(url)), []);
});

test("the page is whole before any script: every word shown, both controls that need the script hidden", () => {
  assert.doesNotMatch(html, /<html[^>]*data-scene/);
  assert.match(html, /<img[^>]*src="[^"]*night-wide/);
  assert.match(html, /<button[^>]*data-motion[^>]*hidden/);
  assert.match(html, /<button[^>]*data-copy[^>]*hidden/);
  assert.match(html, /<button[^>]*data-approve[^>]*hidden/, "a press that does nothing is not offered");
  assert.match(html, /<span class="before" hidden/);
  assert.match(css, /\[hidden\]\{display:none!important\}/, "a class that sets display would show a hidden control");
  assert.equal(html.split("data-beat").length - 1, 5);
});

test("no pow() in a shader takes a base that can be negative, which is undefined and blanks the screen through the bloom", () => {
  const scene = readFileSync(path.join(SITE, "src/scripts/scene.mjs"), "utf8").replace(/\/\/.*$/gm, "");
  const bases = [...scene.matchAll(/(?<!Math\.)\bpow\((.{0,24})/g)].map((found) => found[1]);
  assert.ok(bases.length > 0);
  assert.deepEqual(bases.filter((base) => !base.startsWith("clamp(")), []);
  const edges = [...scene.matchAll(/smoothstep\((-?[\d.]+), (-?[\d.]+),/g)];
  assert.ok(edges.length > 0);
  assert.deepEqual(edges.filter(([, from, to]) => Number(from) >= Number(to)).map(([text]) => text), [], "smoothstep is undefined when its edges are the wrong way round");
});

const source = (file) => readFileSync(path.join(ROOT, file), "utf8");

const shapes = (svg) => [
  svg.match(/viewBox="([^"]*)"/)[1],
  ...[...svg.matchAll(/<(circle|path)\b([^>]*?)\/?>/g)].map(([, tag, attributes]) => tag + " " + [...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, name, value]) => name + "=" + value).sort().join(" ")),
];

test("the site's mark and icon are the chat page's mark", () => {
  const chat = shapes(source("packages/mongodbot-local/src/telegramStandInPage.mjs").match(/<svg class="mark"[\s\S]*?<\/svg>/)[0]);
  const marks = [...html.matchAll(/class="brand"[^>]*>\s*(<svg[\s\S]*?<\/svg>)/g)].map((found) => found[1]);
  assert.equal(marks.length, 1);
  for (const mark of [...marks, readFileSync(path.join(DIST, "favicon.svg"), "utf8")]) assert.deepEqual(shapes(mark), chat);
});

test("the example is the demo's: same collection, same index, and it says it is an example", async () => {
  const { card } = await import("../src/data/demo.mjs");
  const { collection, database, definition } = JSON.parse(card.command.slice("create-index ".length));
  assert.equal(copy.ask.card.target, database + "." + collection);
  assert.equal(copy.ask.card.keys, "{ " + Object.entries(definition[0].keys).map(([key, way]) => key + ": " + way).join(", ") + " }");
  assert.ok(visible.includes(copy.find.example));
});

test("the minifier keeps the scroll timeline out of the animation shorthand, where browsers drop it", () => {
  assert.match(css, /animation-timeline:\s*--beat/);
  assert.doesNotMatch(css, /animation:[^;}]*(--beat|view\()/);
});

test("the brief's figures are the demo's, and it promises no fix card, which is off by default", async () => {
  const { brief } = await import("../src/data/demo.mjs");
  for (const figure of ["cluster1", "disk 38%", "memory 62%", "CPU 7%", "newest backup 1.6 h old", "3 of 3"]) {
    assert.ok(brief.join(" ").includes(figure), figure);
    assert.ok([copy.brief.title, ...copy.brief.rest].join(" ").toLowerCase().includes(figure.toLowerCase()), figure);
  }
  assert.doesNotMatch(copy.brief.waiting, /fix ready|approve/i);
});

test("until the reader approves, the brief says the query is still open, and only the script's answer says it ran", () => {
  assert.ok(visible.includes(copy.brief.waiting));
  assert.ok(!visible.includes(copy.brief.done));
  assert.match(html, /<span class="after" hidden/);
});

test("what is off until the owner turns it on is marked optional", () => {
  const optional = copy.learned.items.filter((item) => item.optional).map((item) => item.text);
  assert.deepEqual(optional, ["Index trials on a sample", "A weekly schema checkup"]);
  const values = readFileSync(path.join(ROOT, "docs/configuration.md"), "utf8");
  assert.match(values, /`gateConfig\.expertCheckup` \| optional, off unless `true`/);
  assert.match(values, /`_sampleProof` \| optional, `false` by default/);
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
  assert.deepEqual([...new Set(anchors(built))].sort(), [at, at + "#what-leaves-your-machine", at + "/blob/HEAD/LICENSE", at + "/blob/HEAD/docs/setup.md"].sort());
  assert.ok(built.includes("git clone " + at + " mongodbot"));
  assert.ok(!built.includes("is not set on this page yet") && !built.includes("<address of this repository>"));
});

test("the published heading and README share the MongoDBot slogan", () => {
  const slogan = "Your always-on MongoDB engineer.";
  assert.equal(copy.hero.heading.text, slogan);
  assert.ok(readFileSync(path.join(ROOT, "README.md"), "utf8").includes(slogan));
  assert.ok(visible.includes(slogan));
});

test("a shared link shows a picture: a whole address, and the file is in the build", () => {
  for (const page of ["index.html", "demo/index.html"]) {
    const [, image] = /<meta property="og:image" content="([^"]+)"/.exec(readFileSync(path.join(DIST, page), "utf8")) ?? [];
    assert.match(image ?? "", /^https?:\/\/[^/]+\/.*card\.jpg$/, page);
  }
  assert.ok(existsSync(path.join(DIST, "card.jpg")));
  assert.match(readFileSync(path.join(SITE, "../.github/workflows/pages.yml"), "utf8"), /SITE_ORIGIN="https:\/\/\$\{GITHUB_REPOSITORY_OWNER\}\.github\.io"/, "the deployed page names its own address, not localhost");
});
