import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { scratchDir } from "./testSupport.mjs";
import { actionChoice } from "./updateCore.mjs";
import { actionCommit, actionReleases, actionsOf, githubReader, main, minimumReleaseAgeOf, noticesOf, NOT_READ, readFreshness, reportOf, rewriteAction, tagRecord, witnessedReleases } from "./updateFreshness.mjs";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const OLD_SHA = "a".repeat(40);
const NEW_SHA = "b".repeat(40);
const TAG_SHA = "c".repeat(40);
const QUAY = "https://quay.io/api/v1/repository/mongodb/mongodb-atlas-local/tag/?onlyActiveTags=true";
const LATEST = "sha256:" + "8".repeat(64);
const PINNED = "sha256:" + "4".repeat(64);
const CI = `jobs:
  one:
    services:
      mongodb:
        image: mongodb/mongodb-atlas-local:9.0.4
    steps:
      - uses: actions/checkout@${OLD_SHA} # v7.0.1
      - uses: pnpm/action-setup@${OLD_SHA} # v6.1.1
      - uses: ./local/action
  two:
    steps:
      - uses: actions/checkout@${OLD_SHA} # v7.0.1
`;

function tree() {
  const root = scratchDir("freshness-");
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  put("package.json", '{"packageManager":"pnpm@12.26.0"}\n');
  put(".nvmrc", "26.14.0\n");
  put("agents/mongodbot/package.json", '{"dependencies":{"fakepkg":"1.0.0"}}\n');
  put("pnpm-workspace.yaml", 'overrides:\n  "@opentelemetry/core": "2.12.1"\n');
  put("site/package.json", '{"devDependencies":{"sitepkg":"2.0.0"}}\n');
  put(".github/workflows/ci.yml", CI);
  put("agents/mongodbot/skills/VENDORED.md", `- Commit: ${"1".repeat(40)} (x)\n\n## mongodb-diagnose\n\n- Repo: https://github.com/someone/mongodb-diagnose, path \`x\`\n- Pinned commit: ${"2".repeat(40)} (x)\n`);
  put("agents/mongodbot/skills/mongodb-connection/SKILL.md", "x\n");
  return root;
}

// nodejs.org/dist/index.json as it was served on 2026-12-06: four v27 alphas first, then each line's releases, a line that
// is LTS marked with its codename in `lts` and the others with false.
const NODE_INDEX = JSON.parse(readFileSync(new URL("./fixtures/nodejs-dist-index.json", import.meta.url), "utf8"));
const nodeAnswering = (...extra) => ({ "https://nodejs.org/dist/index.json": [...NODE_INDEX.slice(0, 4), ...extra, ...NODE_INDEX.slice(4)] });
const NEWEST = { fakepkg: "1.1.0", "@opentelemetry/core": "3.1.2", sitepkg: "2.0.0", pnpm: "12.27.0" };
const answers = {
  ...nodeAnswering({ ...NODE_INDEX[4], version: "v26.15.0", date: "2026-12-05" }),
  "https://api.github.com/repos/actions/checkout/releases?per_page=100&page=1": [{ tag_name: "v7.0.2", published_at: "2026-11-20T10:00:00Z" }],
  [`https://api.github.com/repos/actions/checkout/git/commits/${NEW_SHA}`]: { committer: { date: "2026-11-19T10:00:00Z" } },
  "https://api.github.com/repos/actions/checkout/git/ref/tags/v7.0.2": { object: { type: "commit", sha: NEW_SHA } },
  "https://api.github.com/repos/actions/checkout/git/ref/tags/v7.0.1": { object: { type: "commit", sha: OLD_SHA } },
  [`https://api.github.com/repos/actions/checkout/git/commits/${OLD_SHA}`]: { committer: { date: "2026-10-30T10:00:00Z" } },
  "https://api.github.com/repos/pnpm/action-setup/releases?per_page=100&page=1": [{ tag_name: "v6.1.1", published_at: "2026-11-01T10:00:00Z" }],
  [`https://api.github.com/repos/pnpm/action-setup/git/commits/${OLD_SHA}`]: { committer: { date: "2026-10-30T10:00:00Z" } },
  "https://api.github.com/repos/pnpm/action-setup/git/ref/tags/v6.1.1": { object: { type: "tag", sha: TAG_SHA } },
  [`https://api.github.com/repos/pnpm/action-setup/git/tags/${TAG_SHA}`]: { object: { type: "commit", sha: OLD_SHA } },
  "https://api.github.com/repos/mongodb/agent-skills/commits/main": { sha: "3".repeat(40) },
  "https://api.github.com/repos/mongodb/agent-skills/contents/skills": [{ type: "dir", name: "mongodb-connection" }, { type: "dir", name: "mongodb-brand-new" }, { type: "file", name: "OWNERS.yaml" }],
  "https://api.github.com/repos/someone/mongodb-diagnose/commits/main": { sha: "4".repeat(40) },
  [`${QUAY}&specificTag=latest`]: { tags: [{ name: "latest", manifest_digest: LATEST }] },
  [`${QUAY}&specificTag=9.0.4`]: { tags: [{ name: "9.0.4", manifest_digest: PINNED }] },
  [`${QUAY}&limit=100&page=1`]: { tags: [{ name: "latest", manifest_digest: LATEST }, { name: "9.0.8-20261124T121746Z", manifest_digest: LATEST }, { name: "9.0.8", manifest_digest: LATEST }, { name: "9.0.4", manifest_digest: PINNED }], has_additional: false },
};
const fetchJson = async (url) => {
  if (!(url in answers)) throw new Error("GET " + url + " answered HTTP 404");
  return answers[url];
};
const latest = async (name) => NEWEST[name];
const releases = async (name) => [{ version: NEWEST[name], published: "2026-01-01T00:00:00Z" }];
const deprecated = async () => "";

test("actions are read with their commit and version, and a local action is not ours to pin", () => {
  assert.deepEqual(actionsOf(CI).map((a) => [a.name, a.ref, a.version]), [
    ["actions/checkout", OLD_SHA, "7.0.1"],
    ["pnpm/action-setup", OLD_SHA, "6.1.1"],
    ["actions/checkout", OLD_SHA, "7.0.1"],
  ]);
});

test("an action pin moves everywhere it is used, commit and noted version together", () => {
  const out = rewriteAction(CI, { name: "actions/checkout", to: "7.0.2", sha: NEW_SHA });
  assert.equal(out.split(`actions/checkout@${NEW_SHA} # v7.0.2`).length - 1, 2);
  assert.ok(out.includes(`pnpm/action-setup@${OLD_SHA} # v6.1.1`));
});

test("the commit of an annotated release tag is the commit it points to, not the tag object", async () => {
  assert.deepEqual(await actionCommit(fetchJson, "pnpm/action-setup", "v6.1.1"), { sha: OLD_SHA, committed: "2026-10-30T10:00:00Z" });
});

test("the freshness read names everything that is not the newest, and who moves it", async () => {
  const { items, errors } = await readFreshness({ root: tree(), latest, releases, deprecated, fetchJson });
  assert.deepEqual(errors, []);
  const byName = Object.fromEntries(items.map((item) => [item.name, [item.here, item.newest, item.moved]]));
  assert.deepEqual(byName, {
    fakepkg: ["1.0.0", "1.1.0", true],
    "@opentelemetry/core": ["2.12.1", "3.1.2", false],
    pnpm: ["12.26.0", "12.27.0", false],
    node: ["26.14.0", "26.15.0", false],
    "actions/checkout": ["7.0.1", "7.0.2", true],
    "mongodb/agent-skills": ["1111111", "3333333", true],
    "agent-skills mongodb-brand-new": ["unshipped", "3333333", false],
    "mongodb-diagnose": ["2222222", "4444444", false],
    "mongodb-atlas-local": ["9.0.4", "9.0.8", false],
  });
  assert.match(items.find((item) => item.name === "@opentelemetry/core").note, /^held/);
});

const nodeItems = async (nvmrc, index) => {
  const root = tree();
  writeFileSync(path.join(root, ".nvmrc"), nvmrc + "\n");
  const result = await readFreshness({ root, latest, releases, deprecated, fetchJson: async (url) => (url === "https://nodejs.org/dist/index.json" ? index : fetchJson(url)) });
  assert.deepEqual(result.errors, []);
  return result.items.filter((item) => item.name === "node").map((item) => [item.here, item.newest, item.moved, item.note]);
};

test("a new Node release of the line .nvmrc names is reported although the index starts with alphas of the next line", async () => {
  assert.match(NODE_INDEX[0].version, /^v27\.0\.0-alpha/);
  assert.deepEqual(await nodeItems("26.13.1", NODE_INDEX), [["26.13.1", "26.14.0", false, "move .nvmrc by hand"]]);
  assert.deepEqual(await nodeItems("26.12.0", NODE_INDEX), [["26.12.0", "26.14.0", false, "move .nvmrc by hand"]]);
});

test("the Node check reports nothing while .nvmrc is the newest of its line, and nothing for a release of an older line", async () => {
  assert.deepEqual(await nodeItems("26.14.0", NODE_INDEX), []);
  assert.deepEqual(await nodeItems("26.14.0", [...NODE_INDEX.slice(0, 4), { ...NODE_INDEX[8], version: "v24.99.0" }, ...NODE_INDEX.slice(4)]), []);
});

test("the newest release of a line comes from the versions, not from where the index lists it", async () => {
  const shuffled = [NODE_INDEX[6], NODE_INDEX[0], NODE_INDEX[4], NODE_INDEX[5]];
  assert.deepEqual(await nodeItems("26.13.0", shuffled), [["26.13.0", "26.14.0", false, "move .nvmrc by hand"]]);
});

test("a newer LTS line of Node is reported on its own, so a person moves to it deliberately", async () => {
  assert.deepEqual(await nodeItems("24.22.3", NODE_INDEX), [
    ["24.22.3", "24.23.0", false, "move .nvmrc by hand"],
    ["24.22.3", "26.14.0", false, "a newer LTS line (26): moving to it is a decision, move .nvmrc by hand"],
  ]);
  const current = NODE_INDEX.find((entry) => entry.version === "v26.12.1");
  assert.equal(current.lts, false);
  assert.deepEqual(await nodeItems("24.23.0", [NODE_INDEX[0], current]), [], "a line that is not LTS is not offered");
});

test("an answer that is not a list of releases is a failed read of Node, not a silent pass", async () => {
  const root = tree();
  const result = await readFreshness({ root, latest, releases, deprecated, fetchJson: async (url) => (url === "https://nodejs.org/dist/index.json" ? "<html>" : fetchJson(url)) });
  assert.deepEqual(result.errors.map((error) => error.name), ["node"]);
});

const REPLY = (status, headers = {}) => ({ ok: status >= 200 && status < 300, status, headers: new Headers(headers), json: async () => ({}) });

test("GITHUB_TOKEN is sent to GitHub's API and to no other host, and without it no credential is sent", async () => {
  const seen = [];
  const fetchImpl = async (url, { headers }) => (seen.push([url, headers.Authorization]), REPLY(200));
  await githubReader(fetchImpl, { GITHUB_TOKEN: "tok" })("https://api.github.com/repos/a/b/commits/main");
  await githubReader(fetchImpl, { GITHUB_TOKEN: "tok" })("https://quay.io/api/v1/repository/x");
  await githubReader(fetchImpl, {})("https://api.github.com/repos/a/b/commits/main");
  assert.deepEqual(seen, [["https://api.github.com/repos/a/b/commits/main", "Bearer tok"], ["https://quay.io/api/v1/repository/x", undefined], ["https://api.github.com/repos/a/b/commits/main", undefined]]);
});

test("a GitHub rate limit that is used up says how long it lasts and, without GITHUB_TOKEN, how to lift it", async () => {
  const now = () => Date.parse("2026-12-06T16:55:00Z");
  const limited = (status) => async () => REPLY(status, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.parse("2026-12-06T17:44:00Z") / 1000) });
  for (const status of [403, 429]) {
    await assert.rejects(githubReader(limited(status), {}, now)("https://api.github.com/repos/a/b/commits/main"), (err) => {
      assert.match(err.message, /^the 60 GitHub calls an hour allowed without GITHUB_TOKEN are used up; set it in updater\.env \(it resets in 49 min\)$/);
      assert.ok(err.message.length <= 150 && !/[\n|]/.test(err.message), err.message);
      assert.ok(err.message.slice(0, 80).includes("without GITHUB_TOKEN"), "the 80 characters a notice keeps still say it");
      return true;
    });
  }
  await assert.rejects(githubReader(limited(403), { GITHUB_TOKEN: "tok" }, now)("https://api.github.com/repos/a/b/commits/main"), (err) => {
    assert.match(err.message, /^the 5000 GitHub calls an hour allowed with GITHUB_TOKEN are used up \(it resets in 49 min\)$/);
    assert.doesNotMatch(err.message, /updater\.env/);
    return true;
  });
});

test("a request GitHub never answers is recorded with GitHub's host and the cause", async () => {
  const url = "https://api.github.com/repos/a/b/commits/main";
  const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  await assert.rejects(githubReader(async () => { throw refused; }, {})(url), (err) => {
    assert.strictEqual(err.message, "fetch failed (api.github.com: ECONNREFUSED)");
    assert.strictEqual(err.cause, refused);
    return true;
  });
  const slow = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  await assert.rejects(githubReader(async () => { throw slow; }, {})(url), /^Error: The operation was aborted due to timeout \(api\.github\.com: timed out\)$/);
});

test("another refusal from GitHub keeps its plain text", async () => {
  await assert.rejects(githubReader(async () => REPLY(403, { "x-ratelimit-remaining": "42" }), {})("https://api.github.com/repos/a/b/commits/main"), /^Error: GET https:\/\/api\.github\.com\/repos\/a\/b\/commits\/main answered HTTP 403$/);
  await assert.rejects(githubReader(async () => REPLY(404), {})("https://api.github.com/x"), /answered HTTP 404/);
});

test("an action release the weekly update will not take yet or at all is reported with the reason, and to the owner when only a person can", async () => {
  const checkout = async (releases, committed = "2026-01-01T00:00:00Z") => {
    const answered = async (url) => {
      if (url.includes("actions/checkout/releases?")) return releases;
      if (url.includes("actions/checkout/git/ref/tags/") && !url.endsWith("/v7.0.1")) return { object: { type: "commit", sha: NEW_SHA } };
      if (url.includes("actions/checkout/git/commits/")) return { committer: { date: committed } };
      return fetchJson(url);
    };
    const result = await readFreshness({ root: tree(), latest, releases, deprecated, fetchJson: answered, now: new Date("2026-12-05T00:00:00Z") });
    const own = (entry) => entry.name === "actions/checkout";
    return { items: result.items.filter(own).map((entry) => [entry.newest, entry.moved, entry.note]), toOwner: noticesOf(result).filter(own).map((entry) => entry.to) };
  };
  const of = (tag_name, published_at = "2026-01-01T00:00:00Z") => ({ tag_name, published_at });

  const both = await checkout([of("v8.0.0"), of("v7.0.2")]);
  assert.deepEqual(both.items.map(([to, moved]) => [to, moved]), [["7.0.2", true], ["8.0.0", false]]);
  assert.deepEqual(both.toOwner, ["8.0.0"]);

  const young = await checkout([of("v7.0.2", "2026-12-04T12:00:00Z")]);
  assert.match(young.items[0][2], /minimum release age/);
  assert.deepEqual(young.toOwner, []);

  const retagged = await checkout([of("v7.0.2")], "2026-12-04T12:00:00Z");
  assert.match(retagged.items[0][2], /tag points to a newer commit/);
  assert.deepEqual(retagged.toOwner, ["7.0.2"]);

  assert.deepEqual((await checkout([of("v7.0.2", null)])).toOwner, ["7.0.2"]);
});

test("every release of an action is read, page by page, without its drafts and prereleases", async () => {
  const page = (from, count) => Array.from({ length: count }, (_, at) => ({ tag_name: `v1.0.${from + at}`, published_at: "2026-01-01T00:00:00Z" }));
  const pages = [page(0, 100), [...page(100, 1), { tag_name: "v1.0.500", draft: true }, { tag_name: "v1.0.501", prerelease: true }]];
  const releases = await actionReleases(async (url) => pages[Number(new URL(url).searchParams.get("page")) - 1], "some/action");
  assert.equal(releases.length, 101);
  assert.deepEqual(releases.at(-1), { tag: "v1.0.100", version: "1.0.100", published: "2026-01-01T00:00:00Z" });
  await assert.rejects(actionReleases(async () => page(0, 100), "some/action"), /more than 1000 releases/);
});

test("the minimum release age is the repository's own, or the one pnpm applies when it sets none", () => {
  const root = tree();
  assert.equal(minimumReleaseAgeOf(root), 1440);
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), "minimumReleaseAge: 10080\nminimumReleaseAgeExclude:\n  - x@1.0.0\n");
  assert.equal(minimumReleaseAgeOf(root), 10080);
});

test("a source that cannot be read is named, and the others are still reported", async () => {
  const down = async (url) => {
    if (url.includes("mongodb-diagnose")) throw new Error("GET answered HTTP 403");
    return fetchJson(url);
  };
  const result = await readFreshness({ root: tree(), latest, releases, deprecated, fetchJson: down });
  assert.deepEqual(result.errors.map((e) => [e.name, e.here]), [["mongodb-diagnose", "2222222"]]);
  assert.ok(result.items.some((item) => item.name === "fakepkg"));
  assert.match(reportOf(result).join("\n"), /could not read mongodb-diagnose: GET answered HTTP 403/);
});

// quay.io/api/v1/discovery, listRepoTags: specificTag, page, limit (at most 100), onlyActiveTags; the tag of the CI image is
// current when it names the same manifest as `latest`, the tag the project itself moves.
test("the image the scratch deployments, CI and the checkpoint gate run is held to quay's latest tag", async () => {
  const read = (extra) => readFreshness({ root: tree(), latest, releases, deprecated, fetchJson: async (url) => (url in extra ? extra[url] : fetchJson(url)) });
  const own = (result) => result.items.filter((item) => item.name === "mongodb-atlas-local");

  const behind = own(await read({}));
  assert.deepEqual(behind.map((item) => [item.here, item.newest, item.moved]), [["9.0.4", "9.0.8", false]]);
  assert.match(behind[0].note, /by hand/);
  assert.match(behind[0].note, /scratch deployment/);

  assert.deepEqual(own(await read({ [`${QUAY}&specificTag=9.0.4`]: { tags: [{ name: "9.0.4", manifest_digest: LATEST }] } })), [], "the same manifest as latest is current");

  const unnamed = own(await read({ [`${QUAY}&limit=100&page=1`]: { tags: [{ name: "latest", manifest_digest: LATEST }, { name: "9.0.4", manifest_digest: PINNED }], has_additional: false } }));
  assert.deepEqual(unnamed.map((item) => [item.newest]), [["sha256:888888888888"]], "latest names a release among none of the recent tags");

  const second = own(
    await read({
      [`${QUAY}&limit=100&page=1`]: { tags: [{ name: "9.0.2", manifest_digest: "sha256:" + "2".repeat(64) }], has_additional: true },
      [`${QUAY}&limit=100&page=2`]: { tags: [{ name: "9.0.9", manifest_digest: LATEST }], has_additional: false },
    }),
  );
  assert.deepEqual(second.map((item) => item.newest), ["9.0.9"], "the release is found on a later page");
});

test("an image that cannot be read is named, and a CI file with no such image is an error, not silence", async () => {
  const result = await readFreshness({ root: tree(), latest, releases, deprecated, fetchJson: async (url) => (url.startsWith(QUAY) ? Promise.reject(new Error("GET answered HTTP 502")) : fetchJson(url)) });
  assert.deepEqual(result.errors.map((error) => [error.name, error.here]), [["mongodb-atlas-local", "9.0.4"]]);
  assert.ok(result.items.some((item) => item.name === "fakepkg"));

  const root = tree();
  writeFileSync(path.join(root, ".github/workflows/ci.yml"), CI.replace(/\s+services:\n\s+mongodb:\n\s+image: .*\n/, "\n"));
  const without = await readFreshness({ root, latest, releases, deprecated, fetchJson });
  assert.deepEqual(without.errors.map((error) => error.name), ["mongodb-atlas-local"]);
  assert.match(without.errors[0].reason, /names no mongodb-atlas-local image/);
});

test("the report says what it does not read, whether or not it found anything", () => {
  assert.match(NOT_READ, /^not read: /);
  for (const words of ["transitive", "model names", "Agent Engine CLI", "local stack", "hosted tool list"]) assert.ok(NOT_READ.includes(words), words);
  assert.equal(reportOf({ items: [], errors: [] }).at(-1), NOT_READ);
  const lines = reportOf({ items: [{ name: "node", here: "1", newest: "2", note: "by hand" }], errors: [{ name: "x", reason: "down" }] });
  assert.equal(lines.at(-1), NOT_READ);
  assert.equal(lines.filter((line) => line === NOT_READ).length, 1);
  assert.equal(lines.length, 3);
});

test("the brief gets what the weekly update will not move by itself, a failed read included", () => {
  const notices = noticesOf({
    items: [{ name: "fakepkg", here: "1.0.0", newest: "1.1.0", moved: true, note: "" }, { name: "node", here: "26.14.0", newest: "26.15.0", moved: false, note: "move .nvmrc by hand" }],
    errors: [{ name: "mongodb-diagnose", here: "2222222", reason: "HTTP 403" }],
  });
  assert.deepEqual(notices, [
    { name: "node", from: "26.14.0", to: "26.15.0", mode: "manual", kind: "notice", reason: "move .nvmrc by hand" },
    { name: "mongodb-diagnose", from: "2222222", to: "unknown", mode: "manual", kind: "notice", reason: "the freshness read failed" },
  ]);
});

test("the report never fails its caller: outdated, unreadable or broken, the exit status is 0", async () => {
  const root = tree();
  const summary = path.join(root, "summary.md");
  const lines = [];
  assert.equal(await main({ root, latest, releases, deprecated, fetchJson, env: { GITHUB_STEP_SUMMARY: summary }, out: (line) => lines.push(line) }), 0);
  assert.match(readFileSync(summary, "utf8"), /fakepkg 1\.0\.0 -> 1\.1\.0/);
  const broken = async () => {
    throw new Error("network down");
  };
  assert.equal(await main({ root, latest: broken, releases: broken, deprecated: broken, fetchJson: broken, env: {}, out: (line) => lines.push(line) }), 0);
  assert.equal(await main({ root: path.join(root, "missing"), latest, releases, deprecated, fetchJson, env: {}, out: (line) => lines.push(line) }), 0);
  assert.ok(lines.some((line) => line.includes("network down")));
});

test("every action in CI is pinned by commit with its version noted", () => {
  const used = actionsOf(readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8"));
  assert.ok(used.length >= 6);
  for (const action of used) {
    assert.match(action.ref, /^[0-9a-f]{40}$/, action.name);
    assert.match(action.version ?? "", /^\d+\.\d+\.\d+$/, action.name);
  }
});

test("CI reports freshness in a job of its own that cannot fail the run", () => {
  const ci = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
  const job = /\n  freshness:\n([\s\S]*?)(?=\n  [\w-]+:\n|$)/.exec(ci)?.[1] ?? "";
  assert.match(job, /\n?    continue-on-error: true\n/);
  assert.match(job, /run: node packages\/mongodbot-local\/src\/updateFreshness\.mjs/);
  assert.match(job, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
});

test("however many held packages have a newer release, they take one place in the brief", () => {
  const held = (name) => ({ name, here: "1.0.0", newest: "1.1.0", moved: false, held: true, note: "held, see updateCore.mjs" });
  const notices = noticesOf({ items: [held("deepagents"), held("langchain"), held("zod")], errors: [] });
  assert.deepEqual(notices, [{ name: "deepagents", from: "1.0.0", to: "1.1.0", mode: "manual", kind: "notice", reason: "held; 2 more held, see updateCore.mjs" }]);
});

test("an npm release the weekly update will not take yet is reported as held for age, beside the older one it takes", async () => {
  const published = async (name) => (name === "fakepkg" ? [{ version: "1.0.5", published: "2026-11-01T00:00:00Z" }, { version: "1.1.0", published: "2026-12-04T23:00:00Z" }] : releases(name));
  const { items } = await readFreshness({ root: tree(), latest, releases: published, deprecated, fetchJson, now: new Date("2026-12-05T00:00:00Z") });
  assert.deepEqual(items.filter((entry) => entry.name === "fakepkg").map((entry) => [entry.newest, entry.moved, entry.note]), [
    ["1.0.5", true, "the weekly update applies it"],
    ["1.1.0", true, "newer than the minimum release age, a later update takes it"],
  ]);
});

const DAY_MS = 24 * 60 * 60_000;
const FIRST_RUN = Date.parse("2026-12-05T00:00:00Z");
const OLD_DATES = "2026-11-01T10:00:00Z";
const IN_USE = "7".repeat(40);

// One run of the updater's choice for an action pinned at v7.0.1, against what the tags point to now.
function updaterRuns(releaseTags) {
  const runnerDir = scratchDir("tags-");
  const tags = Object.fromEntries(releaseTags.map((tag, index) => [tag, { sha: String(index + 1).repeat(40), committed: OLD_DATES }]));
  tags["v7.0.1"] = { sha: IN_USE, committed: OLD_DATES };
  const asked = [];
  const run = async (days, name = "actions/checkout") => {
    const now = new Date(FIRST_RUN + days * DAY_MS);
    const found = await witnessedReleases({
      name,
      from: "7.0.1",
      pinned: IN_USE,
      releases: releaseTags.map((tag) => ({ tag, version: tag.slice(1), published: OLD_DATES })),
      tagged: async (tag) => {
        asked.push(tag);
        return { ...tags[tag] };
      },
      record: tagRecord(runnerDir),
      now,
      minimumAgeMinutes: 1440,
    });
    const choice = await actionChoice({ from: "7.0.1", releases: found.releases, tagged: async (tag) => found.commits.get(tag), now, minimumAgeMinutes: 1440 });
    return { ...found, ...choice };
  };
  return { runnerDir, tags, asked, run };
}

test("a new tag is adopted only once it has been seen unchanged for a day", async () => {
  const world = updaterRuns(["v7.0.2"]);
  for (const days of [0, 0.5, 0.99]) {
    const early = await world.run(days);
    assert.equal(early.move, null, String(days));
    assert.deepEqual(early.held, [{ to: "7.0.2", byHand: false, reason: "newer than the minimum release age, a later update takes it" }]);
  }
  assert.deepEqual((await world.run(1)).move, { to: "7.0.2", sha: "1".repeat(40) });
  assert.deepEqual(tagRecord(world.runnerDir).read()["actions/checkout@v7.0.2"], { sha: "1".repeat(40), seen: "2026-12-05T00:00:00.000Z" });
});

test("a tag that moved is refused, however long ago its new commit is dated", async () => {
  const world = updaterRuns(["v7.0.2"]);
  await world.run(0);
  world.tags["v7.0.2"] = { sha: "9".repeat(40), committed: "2020-01-01T00:00:00Z" };
  for (const days of [1, 30]) {
    const later = await world.run(days);
    assert.equal(later.move, null);
    assert.deepEqual(later.moved, [{ version: "7.0.2", tag: "v7.0.2", was: "1".repeat(40), now: "9".repeat(40) }]);
  }
  assert.equal(tagRecord(world.runnerDir).read()["actions/checkout@v7.0.2"].sha, "1".repeat(40), "the first sighting is kept");
  world.tags["v7.0.2"] = { sha: "1".repeat(40), committed: OLD_DATES };
  assert.deepEqual((await world.run(31)).move, { to: "7.0.2", sha: "1".repeat(40) });
});

test("a release older than one still waiting is checked against the record before it is taken", async () => {
  const world = updaterRuns(["v7.0.2"]);
  await world.run(0);
  const releaseTags = ["v7.0.2", "v7.0.3"];
  const found = await witnessedReleases({ name: "actions/checkout", from: "7.0.1", pinned: IN_USE, releases: releaseTags.map((tag) => ({ tag, version: tag.slice(1), published: OLD_DATES })), tagged: async (tag) => ({ sha: { "v7.0.1": IN_USE, "v7.0.2": "8".repeat(40) }[tag] ?? "3".repeat(40), committed: OLD_DATES }), record: tagRecord(world.runnerDir), now: new Date(FIRST_RUN + DAY_MS), minimumAgeMinutes: 1440 });
  assert.deepEqual(found.moved.map(({ version }) => version), ["7.0.2"]);
  assert.deepEqual(found.releases.map(({ version, published }) => [version, published]), [["7.0.3", "2026-12-06T00:00:00.000Z"]]);
});

test("only the newest releases down to the one the update can take are looked up, and a path inside a repository shares its tags", async () => {
  const world = updaterRuns(["v7.0.2", "v7.0.3", "v8.0.0"]);
  await world.run(0);
  assert.deepEqual(world.asked, ["v7.0.1", "v7.0.3", "v7.0.2"]);
  world.asked.length = 0;
  assert.deepEqual((await world.run(2, "actions/checkout/sub")).move, { to: "7.0.3", sha: "2".repeat(40) });
  assert.deepEqual(world.asked, ["v7.0.1", "v7.0.3"]);
});

test("a tag record that cannot be read stops the choice and is not started over", async () => {
  const world = updaterRuns(["v7.0.2"]);
  writeFileSync(path.join(world.runnerDir, "ci-tags.json"), "{ broken");
  await assert.rejects(world.run(0), /ci-tags\.json in the runner directory cannot be read/);
  assert.equal(readFileSync(path.join(world.runnerDir, "ci-tags.json"), "utf8"), "{ broken");
});

const MOVED_IN_USE = (was, now) => ({ version: "7.0.1", tag: "v7.0.1", was, now, inUse: true });

test("the tag of the version in use is held to the record on every run, from the commit the workflow pins", async () => {
  const world = updaterRuns(["v7.0.2"]);
  assert.deepEqual((await world.run(0)).moved, []);
  assert.equal(tagRecord(world.runnerDir).read()["actions/checkout@v7.0.1"].sha, IN_USE);
  world.tags["v7.0.1"] = { sha: "9".repeat(40), committed: OLD_DATES };
  for (const days of [1, 30]) {
    const later = await world.run(days);
    assert.deepEqual(later.moved, [MOVED_IN_USE(IN_USE, "9".repeat(40))]);
    assert.equal(later.move.to, "7.0.2", "a newer release is judged by its own tag");
  }
  const first = updaterRuns(["v7.0.2"]);
  first.tags["v7.0.1"] = { sha: "9".repeat(40), committed: OLD_DATES };
  assert.deepEqual((await first.run(0)).moved, [MOVED_IN_USE(IN_USE, "9".repeat(40))], "moved before the first sighting");
  assert.equal(tagRecord(first.runnerDir).read()["actions/checkout@v7.0.1"].sha, IN_USE);
  const edited = updaterRuns(["v7.0.2"]);
  tagRecord(edited.runnerDir).save({ "actions/checkout@v7.0.1": { sha: "8".repeat(40), seen: OLD_DATES } });
  assert.deepEqual((await edited.run(0)).moved, [MOVED_IN_USE("8".repeat(40), IN_USE)], "the workflow and its tag agree, the record does not");
});

test("a tag in use that cannot be read is named, and the newer releases are still judged", async () => {
  const world = updaterRuns(["v7.0.2"]);
  delete world.tags["v7.0.1"];
  const found = await witnessedReleases({ name: "actions/checkout", from: "7.0.1", pinned: IN_USE, releases: [{ tag: "v7.0.2", version: "7.0.2", published: OLD_DATES }], tagged: async (tag) => (tag === "v7.0.2" ? { ...world.tags[tag] } : Promise.reject(new Error("GET answered HTTP 404"))), record: tagRecord(world.runnerDir), now: new Date(FIRST_RUN), minimumAgeMinutes: 1440 });
  assert.deepEqual(found.unread, { tag: "v7.0.1", reason: "GET answered HTTP 404" });
  assert.deepEqual([...found.commits.keys()], ["v7.0.2"]);
});

function report(recorded, moved = {}) {
  const runnerDir = scratchDir("report-");
  if (recorded) tagRecord(runnerDir).save(recorded);
  const answered = async (url) => {
    const tag = /actions\/checkout\/git\/ref\/tags\/(v[\d.]+)$/.exec(url)?.[1];
    if (moved[tag]) return { object: { type: "commit", sha: moved[tag] } };
    const commit = /actions\/checkout\/git\/commits\/(\w+)$/.exec(url)?.[1];
    return commit ? { committer: { date: OLD_DATES } } : fetchJson(url);
  };
  const file = path.join(runnerDir, "ci-tags.json");
  const stored = () => (existsSync(file) ? readFileSync(file, "utf8") : null);
  const read = async () => {
    const result = await readFreshness({ root: tree(), latest, releases, deprecated, fetchJson: answered, record: tagRecord(runnerDir), now: new Date("2026-12-05T00:00:00Z") });
    return { ...result, own: result.items.filter((entry) => entry.name === "actions/checkout").map((entry) => [entry.newest, entry.moved, entry.note]) };
  };
  return { runnerDir, read, stored, answered };
}

const sighted = (sha) => ({ sha, seen: OLD_DATES });

test("the freshness report reads the record of tags and writes nothing to it", async () => {
  const newer = report({ "actions/checkout@v7.0.2": sighted(TAG_SHA) });
  const before = newer.stored();
  const refused = await newer.read();
  assert.deepEqual(refused.own, [["7.0.2", false, "refused: tag v7.0.2 moved from ccccccc to bbbbbbb, check it"]]);
  assert.ok(noticesOf(refused).some((entry) => entry.name === "actions/checkout" && entry.reason.startsWith("refused")));
  assert.equal(newer.stored(), before);

  const inUse = report({ "actions/checkout@v7.0.1": sighted(OLD_SHA), "actions/checkout@v7.0.2": sighted(NEW_SHA) }, { "v7.0.1": TAG_SHA });
  assert.deepEqual((await inUse.read()).own, [["7.0.1", false, "in use: tag v7.0.1 moved from aaaaaaa to ccccccc, check it"], ["7.0.2", true, "the weekly update moves the pin"]]);

  const unseenTag = report({ "actions/checkout@v7.0.1": sighted(OLD_SHA) });
  assert.match((await unseenTag.read()).own[0][2], /minimum release age/, "the weekly update has not seen it, so it still waits");

  const none = report();
  assert.deepEqual((await none.read()).own, [["7.0.2", true, "the weekly update moves the pin"]]);
  assert.equal(none.stored(), null);
  const noRecord = report(undefined, { "v7.0.1": TAG_SHA });
  assert.deepEqual((await noRecord.read()).own[0], ["7.0.1", false, "in use: tag v7.0.1 moved from aaaaaaa to ccccccc, check it"], "the workflow's own pin needs no record");

  const broken = report();
  writeFileSync(path.join(broken.runnerDir, "ci-tags.json"), "{ broken");
  assert.match((await broken.read()).errors.map((error) => error.reason).join(), /ci-tags\.json in the runner directory cannot be read/);
});

test("the report run by hand reads the record in the runner directory", async () => {
  const world = report({ "actions/checkout@v7.0.2": sighted(TAG_SHA) });
  const lines = [];
  await main({ root: tree(), latest, releases, deprecated, fetchJson: world.answered, env: { MONGODBOT_LOCAL_DIR: world.runnerDir }, out: (line) => lines.push(line) });
  assert.match(lines.join("\n"), /actions\/checkout 7\.0\.1 -> 7\.0\.2 \(refused: tag v7\.0\.2 moved from ccccccc to bbbbbbb, check it\)/);
});
