// What is not at its newest release. CI runs this file as a report that cannot fail a build (any upstream release would
// otherwise turn main red with no change of ours), and the weekly update puts in the brief what it will not move itself.
//
//   node packages/mongodbot-local/src/updateFreshness.mjs
//
// It imports nothing that needs an install. What it does not read is NOT_READ, which every report ends with.

import { execFile } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { failureText } from "./failureText.mjs";
import { localDir } from "./runnerDir.mjs";
import { actionChoice, HELD, isNewer, npmChoice } from "./updateCore.mjs";
import { createManifests, pinsOf, registryName } from "./updateManifests.mjs";

const SKILLS_REPO = "mongodb/agent-skills";
const GITHUB = "https://api.github.com/repos/";
const NODE_RELEASES = "https://nodejs.org/dist/index.json";
// quay.io/api/v1/discovery, listRepoTags (read 2026-12-06): onlyActiveTags, page, limit (at most 100) and specificTag. The
// scratch deployments pull their image from quay.io, and `latest` is the tag the project itself moves.
const QUAY_TAGS = "https://quay.io/api/v1/repository/mongodb/mongodb-atlas-local/tag/?onlyActiveTags=true";
const QUAY_PAGES = 3;
const IMAGE = /\bimage:[ \t]*mongodb\/mongodb-atlas-local:([\w.-]+)/;
const SEMVER = /^\d+\.\d+\.\d+$/;
export const CI_FILE = ".github/workflows/ci.yml";

// `uses: owner/repo[/path]@ref # vX.Y.Z`; a local action (./) is part of this tree and a docker:// image is not an action.
const USES = /^[ \t]*(?:-[ \t]+)?uses:[ \t]*(?!\.\/|docker:)([\w.-]+\/[\w./-]+)@([^\s#]+)(?:[ \t]+#[ \t]*v(\d+\.\d+\.\d+))?/gm;

export function actionsOf(yaml) {
  return [...yaml.matchAll(USES)].map((hit) => ({ name: hit[1], ref: hit[2], version: hit[3] }));
}

export function rewriteAction(yaml, { name, to, sha }) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return yaml.replace(new RegExp(`(uses:[ \\t]*${escaped}@)[^\\s#]+(?:[ \\t]+#[ \\t]*\\S+)?`, "g"), `$1${sha} # v${to}`);
}

const repositoryOf = (name) => GITHUB + name.split("/").slice(0, 2).join("/");

// Every full release. All pages are read, since docs.github.com/en/rest/releases/releases#list-releases names no order.
export async function actionReleases(fetchJson, name) {
  const found = [];
  for (let page = 1; page <= 10; page += 1) {
    const list = await fetchJson(`${repositoryOf(name)}/releases?per_page=100&page=${page}`);
    for (const release of list.filter((entry) => !entry.draft && !entry.prerelease)) {
      found.push({ tag: release.tag_name, version: String(release.tag_name).replace(/^v/, ""), published: release.published_at });
    }
    if (list.length < 100) return found;
  }
  throw new Error(`${name} has more than 1000 releases, move its pin by hand`);
}

// The commit a tag points to now, and the date that commit carries: an annotated tag's ref names the tag object, which
// names the commit (docs.github.com/en/rest/git/refs#get-a-reference, /git/tags#get-a-tag and /git/commits#get-a-commit-object).
export async function actionCommit(fetchJson, name, tag) {
  const repo = repositoryOf(name);
  let { object } = await fetchJson(`${repo}/git/ref/tags/${tag}`);
  if (object.type === "tag") ({ object } = await fetchJson(`${repo}/git/tags/${object.sha}`));
  if (object.type !== "commit" || !/^[0-9a-f]{40}$/.test(object.sha)) throw new Error(`${name} ${tag} does not point to a commit`);
  const commit = await fetchJson(`${repo}/git/commits/${object.sha}`);
  return { sha: object.sha, committed: commit.committer?.date };
}

// In minutes. A workspace that sets none gets what pnpm applies by itself
// (pnpm.io/settings/dependency-resolution#minimumreleaseage).
export function minimumReleaseAgeOf(root) {
  const file = path.join(root, "pnpm-workspace.yaml");
  const set = existsSync(file) ? /^minimumReleaseAge:[ \t]*["']?(\d+)/m.exec(read(file))?.[1] : undefined;
  return Number(set ?? 1440);
}

export const TAGS_FILE = "ci-tags.json";

// Which commit each action tag pointed to when the weekly update first saw it, as { "owner/repo@tag": { sha, seen } },
// in the runner directory (docs/adr/0002). A record that cannot be read is never started over: that would forget every
// first sighting.
export function tagRecord(runnerDir) {
  const file = path.join(runnerDir, TAGS_FILE);
  return {
    read() {
      try {
        const { tags } = JSON.parse(readFileSync(file, "utf8"));
        if (tags === null || typeof tags !== "object") throw new Error("it holds no tags");
        return tags;
      } catch (err) {
        if (err.code === "ENOENT") return {};
        throw new Error(`${TAGS_FILE} in the runner directory cannot be read (${err.message})`);
      }
    },
    save(tags) {
      writeFileSync(file + ".new", JSON.stringify({ tags }, null, 2) + "\n", { mode: 0o600, flush: true });
      renameSync(file + ".new", file);
    },
  };
}

// Holds an action's tags to the record: the tag of the version in use on every run, its first record being the commit the
// workflow pins, and the newer releases, newest first, down to the first one actionChoice can take. A tag that points
// elsewhere than recorded or pinned is named in `moved`, and a newer one is left out of `releases`; one seen too recently
// is dated to its first sighting, so actionChoice waits for it as for a young release. `commits` holds what each newer
// tag points to. A record with no `save` is only read.
export async function witnessedReleases({ name, from, pinned, releases, tagged, record, now, minimumAgeMinutes }) {
  const repository = name.split("/").slice(0, 2).join("/");
  const old = (time) => now - time >= minimumAgeMinutes * 60_000;
  const major = (version) => version.split(".")[0];
  const sighting = (tag, sha) => {
    const key = repository + "@" + tag;
    const tags = record.read();
    if (tags[key]) return tags[key];
    const first = { sha, seen: now.toISOString() };
    if (record.save) record.save({ ...tags, [key]: first });
    // A reader with no record at all, as on a CI machine, cannot say what the weekly update has seen.
    else if (Object.keys(tags).length === 0) return { sha, seen: new Date(0).toISOString() };
    return first;
  };
  const moved = [];
  let unread;
  const inUse = releases.find((release) => release.version === from)?.tag ?? "v" + from;
  const pin = /^[0-9a-f]{40}$/.test(pinned) ? pinned : undefined;
  let held;
  try {
    held = await tagged(inUse);
  } catch (err) {
    unread = { tag: inUse, reason: messageOf(err) };
  }
  if (held) {
    const first = sighting(inUse, pin ?? held.sha);
    const was = [first.sha, pin].find((commit) => commit && commit !== held.sha);
    if (was) moved.push({ version: from, tag: inUse, was, now: held.sha, inUse: true });
  }
  const candidates = releases
    .filter((release) => isNewer(release.version, from) && major(release.version) === major(from) && !Number.isNaN(Date.parse(release.published)))
    .sort((a, b) => (isNewer(a.version, b.version) ? -1 : 1));
  const commits = new Map();
  const waiting = new Map();
  const refused = new Set();
  for (const release of candidates) {
    const commit = await tagged(release.tag);
    const first = sighting(release.tag, commit.sha);
    if (first.sha !== commit.sha) {
      moved.push({ version: release.version, tag: release.tag, was: first.sha, now: commit.sha });
      refused.add(release.tag);
      continue;
    }
    commits.set(release.tag, commit);
    const seen = Date.parse(first.seen);
    if (!old(seen)) waiting.set(release.tag, seen);
    else if (old(Date.parse(release.published)) && old(Date.parse(commit.committed))) break;
  }
  return {
    commits,
    moved,
    unread,
    releases: releases
      .filter((release) => !refused.has(release.tag))
      .map((release) => (waiting.has(release.tag) ? { ...release, published: new Date(Math.max(Date.parse(release.published), waiting.get(release.tag))).toISOString() } : release)),
  };
}

export const movedNote = ({ tag, was, now, inUse }) => `${inUse ? "in use" : "refused"}: tag ${tag} moved from ${short(was)} to ${short(now)}, check it`;

const short = (commit) => commit.slice(0, 7);
const messageOf = (err) => failureText(err).slice(0, 200);
const read = (file) => readFileSync(file, "utf8");

function pinsToCheck(root) {
  const site = path.join(root, "site/package.json");
  const manager = /"packageManager":\s*"pnpm@(\d+\.\d+\.\d+)"/.exec(read(path.join(root, "package.json")))?.[1];
  return [
    ...(existsSync(site) ? pinsOf(read(site)).map((pin) => ({ ...pin, byHand: "site/ pin, move it by hand" })) : []),
    ...(manager ? [{ name: "pnpm", version: manager, byHand: "packageManager, move it by hand" }] : []),
  ];
}

// run(args) runs npm and resolves what it printed. npm prints a lone release as a string and nothing for a release that
// is not deprecated.
export async function npmReleases(run, name) {
  const found = JSON.parse(await run(["view", name, "versions", "time", "--json"]));
  return [found.versions].flat().map((version) => ({ version, published: found.time?.[version] }));
}

export async function npmDeprecated(run, name, version) {
  const printed = (await run(["view", `${name}@${version}`, "deprecated", "--json"])).trim();
  return printed ? String(JSON.parse(printed)) : "";
}

const npm = async (args) => (await promisify(execFile)("npm", args, { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })).stdout;
const npmLatest = async (name) => (await npm(["view", name, "dist-tags.latest"])).trim();
const publishedReleases = (name) => npmReleases(npm, name);
const deprecationOf = (name, version) => npmDeprecated(npm, name, version);

// `record` is the weekly update's record of tags, which this read never writes.
export async function readFreshness({ root, latest, releases = publishedReleases, deprecated = deprecationOf, fetchJson, record, now = new Date() }) {
  const sighted = { read: () => record?.read() ?? {} };
  const items = [];
  const errors = [];
  const attempt = async (name, here, check) => {
    try {
      await check();
    } catch (err) {
      errors.push({ name, here, reason: messageOf(err) });
    }
  };
  const item = (name, here, newest, moved, note, more) => items.push({ name, here, newest, moved, note, ...more });

  const seen = new Set();
  const pins = [...(await createManifests({ root }).read()), ...pinsToCheck(root)];
  for (const pin of pins) {
    const key = pin.name + "@" + pin.version;
    if (seen.has(key)) continue;
    seen.add(key);
    await attempt(pin.name, pin.version, async () => {
      const newest = await latest(registryName(pin.name));
      if (!isNewer(newest, pin.version)) return;
      if (HELD[pin.name]) return item(pin.name, pin.version, newest, false, "held, see updateCore.mjs", { held: true });
      if (pin.byHand) return item(pin.name, pin.version, newest, false, pin.byHand);
      const name = registryName(pin.name);
      const { move, held } = await npmChoice({ from: pin.version, latest: newest, releases: await releases(name), deprecated: (version) => deprecated(name, version), now, minimumAgeMinutes: minimumReleaseAgeOf(root) });
      if (move) item(pin.name, pin.version, move, true, "the weekly update applies it");
      for (const entry of held) item(pin.name, pin.version, entry.to, !entry.byHand, entry.reason);
    });
  }

  const nvmrc = read(path.join(root, ".nvmrc")).trim();
  await attempt("node", nvmrc, async () => {
    // nodejs.org/dist/index.json lists every release, alphas of the next line first, so the first entry says nothing about
    // the line in use: the newest stable release of that line is, and a newer LTS line is told apart.
    const stable = (await fetchJson(NODE_RELEASES)).map((entry) => ({ version: String(entry.version).replace(/^v/, ""), lts: Boolean(entry.lts) })).filter((entry) => SEMVER.test(entry.version));
    const line = (entry) => entry.version.split(".")[0];
    const newestOf = (entries) => entries.reduce((best, entry) => (!best || isNewer(entry.version, best.version) ? entry : best), undefined);
    const same = newestOf(stable.filter((entry) => line(entry) === line({ version: nvmrc })));
    if (same && isNewer(same.version, nvmrc)) item("node", nvmrc, same.version, false, "move .nvmrc by hand");
    const lts = newestOf(stable.filter((entry) => entry.lts && Number(line(entry)) > Number(line({ version: nvmrc }))));
    if (lts) item("node", nvmrc, lts.version, false, `a newer LTS line (${line(lts)}): moving to it is a decision, move .nvmrc by hand`);
  });

  const ci = path.join(root, CI_FILE);
  const actions = new Map((existsSync(ci) ? actionsOf(read(ci)) : []).map((action) => [action.name, action]));
  for (const action of actions.values()) {
    await attempt(action.name, action.version ?? action.ref, async () => {
      const releases = await actionReleases(fetchJson, action.name);
      if (!/^[0-9a-f]{40}$/.test(action.ref) || !action.version) {
        const newest = releases.reduce((best, release) => (isNewer(release.version, best) ? release.version : best), "0.0.0");
        item(action.name, action.ref, newest, false, "not pinned by commit with its version noted");
        return;
      }
      const tagged = (tag) => actionCommit(fetchJson, action.name, tag);
      const minimumAgeMinutes = minimumReleaseAgeOf(root);
      const found = await witnessedReleases({ name: action.name, from: action.version, pinned: action.ref, releases, tagged, record: sighted, now, minimumAgeMinutes });
      for (const entry of found.moved) item(action.name, action.version, entry.version, false, movedNote(entry));
      if (found.unread) errors.push({ name: action.name, here: action.version, reason: `tag ${found.unread.tag}, in use, could not be re-checked: ${found.unread.reason}` });
      const { move, held } = await actionChoice({ from: action.version, releases: found.releases, tagged: async (tag) => found.commits.get(tag) ?? tagged(tag), now, minimumAgeMinutes });
      if (move) item(action.name, action.version, move.to, true, "the weekly update moves the pin");
      for (const entry of held) item(action.name, action.version, entry.to, !entry.byHand, entry.reason);
    });
  }

  const image = existsSync(ci) ? IMAGE.exec(read(ci))?.[1] : undefined;
  await attempt("mongodb-atlas-local", image ?? "no image", async () => {
    if (!image) throw new Error(`${CI_FILE} names no mongodb-atlas-local image`);
    const digestOf = async (tag) => {
      const found = (await fetchJson(`${QUAY_TAGS}&specificTag=${encodeURIComponent(tag)}`)).tags?.find((entry) => entry.name === tag);
      if (!found?.manifest_digest) throw new Error(`quay.io has no tag ${tag}`);
      return found.manifest_digest;
    };
    const newest = await digestOf("latest");
    if ((await digestOf(image)) === newest) return;
    // The recent tags come first, and the release `latest` names is among those of its last push.
    let named;
    for (let page = 1; page <= QUAY_PAGES && !named; page += 1) {
      const { tags, has_additional: more } = await fetchJson(`${QUAY_TAGS}&limit=100&page=${page}`);
      named = tags.find((entry) => entry.manifest_digest === newest && SEMVER.test(entry.name))?.name;
      if (!more) break;
    }
    if (named && !isNewer(named, image)) return;
    item("mongodb-atlas-local", image, named ?? newest.slice(0, 19), false, "CI, the checkpoint gate and scratch deployments pin it: move every place that names it by hand, after a scratch deployment proof");
  });

  const skillsDir = path.join(root, "agents/mongodbot/skills");
  const vendored = read(path.join(skillsDir, "VENDORED.md"));
  const commit = /^- Commit: ([0-9a-f]{40})/m.exec(vendored)?.[1] ?? "";
  await attempt(SKILLS_REPO, short(commit), async () => {
    const head = (await fetchJson(`${GITHUB}${SKILLS_REPO}/commits/main`)).sha;
    if (head !== commit) item(SKILLS_REPO, short(commit), short(head), true, "the weekly update copies it");
    // The update copies the skills already here, so a new upstream one has to be adapted by hand.
    for (const entry of await fetchJson(`${GITHUB}${SKILLS_REPO}/contents/skills`)) {
      if (entry.type === "dir" && !existsSync(path.join(skillsDir, entry.name))) item("agent-skills " + entry.name, "unshipped", short(head), false, "new upstream skill, vendor it by hand");
    }
  });

  const pinned = /^- Pinned commit: ([0-9a-f]{40})/m.exec(vendored)?.[1] ?? "";
  await attempt("mongodb-diagnose", short(pinned), async () => {
    const repo = /^- Repo: https:\/\/github\.com\/([\w.-]+\/mongodb-diagnose)\b/m.exec(vendored)?.[1];
    if (!repo) throw new Error("skills/VENDORED.md names no mongodb-diagnose repository");
    const head = (await fetchJson(`${GITHUB}${repo}/commits/main`)).sha;
    if (head !== pinned) item("mongodb-diagnose", short(pinned), short(head), false, "review the diff before re-vendoring");
  });

  return { items, errors };
}

export const NOT_READ =
  "not read: versions only the lockfile holds (transitive dependencies), model names, the Agent Engine CLI and the Atlas CLI (the weekly update checks the ones installed on its machine), the local stack's MongoDB image (the Agent Engine CLI sets it), the hosted tool list, and any mongodb-atlas-local release that quay.io's latest tag does not name";

export function reportOf({ items, errors }) {
  const lines = items.map((entry) => `${entry.name} ${entry.here} -> ${entry.newest} (${entry.note})`);
  lines.push(...errors.map((error) => `could not read ${error.name}: ${error.reason}`));
  return [...(lines.length ? lines : ["everything checked is at its newest release"]), NOT_READ];
}

// The brief shows the owner only what is marked manual in the plan, so these join it in that shape.
export function noticesOf({ items, errors }) {
  const notice = (name, from, to, reason) => ({ name, from, to, mode: "manual", kind: "notice", reason });
  // The brief names every notice in one line, so the held packages, which can all trail at once, share one.
  const [first, ...others] = items.filter((entry) => entry.held);
  const reasonOf = (entry) => (entry === first && others.length ? `held; ${others.length} more held, see updateCore.mjs` : entry.note);
  return [
    ...items.filter((entry) => !entry.moved && !others.includes(entry)).map((entry) => notice(entry.name, entry.here, entry.newest, reasonOf(entry))),
    ...errors.map((error) => notice(error.name, error.here, "unknown", "the freshness read failed")),
  ];
}

// `now` only tells how long a used-up rate limit lasts. GitHub's REST API allows 60 requests an hour per address without
// a token and 5,000 with one, and answers 403 or 429 with x-ratelimit-remaining 0 when that is used up
// (docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api, read 2026-12-06).
export function githubReader(fetchImpl, env, now = Date.now) {
  return async (url) => {
    const headers = { Accept: "application/vnd.github+json", "User-Agent": "mongodbot-maintenance" };
    if (env.GITHUB_TOKEN && url.startsWith(GITHUB)) headers.Authorization = "Bearer " + env.GITHUB_TOKEN;
    let response;
    try {
      response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(30_000) });
    } catch (error) {
      throw new Error(failureText(error, new URL(url).host), { cause: error });
    }
    if (!response.ok) {
      if ((response.status === 403 || response.status === 429) && response.headers?.get("x-ratelimit-remaining") === "0") {
        const reset = Number(response.headers.get("x-ratelimit-reset"));
        const wait = Number.isFinite(reset) && reset > 0 ? " (it resets in " + Math.max(1, Math.ceil((reset * 1000 - now()) / 60_000)) + " min)" : "";
        throw new Error((env.GITHUB_TOKEN ? "the 5000 GitHub calls an hour allowed with GITHUB_TOKEN are used up" : "the 60 GitHub calls an hour allowed without GITHUB_TOKEN are used up; set it in updater.env") + wait);
      }
      throw new Error(`GET ${url} answered HTTP ${response.status}`);
    }
    return response.json();
  };
}

export async function main({ root, env = process.env, latest = npmLatest, releases, deprecated, fetchJson = githubReader(fetch, env), out = console.log }) {
  let lines;
  try {
    lines = reportOf(await readFreshness({ root, latest, releases, deprecated, fetchJson, record: tagRecord(localDir(env)) }));
  } catch (err) {
    lines = ["the freshness check could not run: " + messageOf(err)];
  }
  for (const line of lines) out(line);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, "## Freshness\n\n" + lines.map((line) => "- " + line).join("\n") + "\n");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main({ root: path.resolve(import.meta.dirname, "../../..") });
}
