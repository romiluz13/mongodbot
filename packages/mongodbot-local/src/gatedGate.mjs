import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { GATED_WRITE_TOOLS, callKey, dlqViolation, pipelineViolation } from "./gatedScope.mjs";
import { postNotice } from "./writesOff.mjs";

// What the write gate does besides its scope rules for the tools that spend money or create resources (gatedScope.mjs):
// the owner's switches, what must already be true in Atlas, what the card says, and the record of what was created.
// Switches and record are files of the runner directory (docs/adr/0002). `read` calls one MCP read tool with the write
// configuration and resolves { ok, structured, text } or { ok: false, reason }.

export const CREATED_FILE = "created-resources.json";
export const WATCHED_FILE = "watched-calls.json";
// @mongodb-js/mcp-tools-atlas 3.6.0 helpers/accessListUtils.js: these tools add the server's address under this comment.
// Its inspect-access-list takes no page argument, so it reads the Admin API's default page and counts only what it read.
export const ACCESS_LIST_COMMENT = "Added by MongoDB MCP Server to enable tool access";
const ADDS_ACCESS_ENTRY = new Set(["atlas-create-cluster", "atlas-create-free-cluster", "atlas-create-db-user", "atlas-connect-cluster"]);
const LIST_LIMIT = 100;
const ACCESS_PAGE = 100;
const PROJECT_PAGE = 500;
// What a call that did not answer as done was to bring about is looked for this long. Each look signs in to Atlas anew,
// hence the pause.
const WATCH_MS = 24 * 60 * 60 * 1000;
const LOOK_EVERY_MS = 5 * 60 * 1000;

const FAMILIES = {
  "atlas-streams-build": "streams",
  "atlas-streams-manage": "streams",
  "atlas-streams-teardown": "streams",
  "atlas-create-cluster": "clusters",
  "atlas-create-free-cluster": "clusters",
  "atlas-load-sample-dataset": "sampleData",
  "atlas-create-project": "projects",
  "atlas-pause-resume-cluster": "pauseResume",
  "atlas-upgrade-cluster": "upgrades",
};
const SETTINGS_BESIDES_ENABLED = {
  streams: ', with "tiers" and "regions" (such as "AWS/VIRGINIA_USA")',
  clusters: ', with "tiers" and "regions" (such as "AWS/US_EAST_1") for dedicated clusters and "freeRegions" for free ones',
  sampleData: "",
  projects: ', with "organizationId"',
  pauseResume: "",
  upgrades: ', with "tiers" (such as "M10" or "FLEX")',
};
const PRICES_DATE = "2026-12-05";
const STREAM_SOURCE = "mongodb.com/docs/atlas/billing/stream-processing-costs.md, read " + PRICES_DATE;
const LIST_SOURCE = "mongodb.com/pricing, read " + PRICES_DATE;
const PRICES_STALE_AFTER_MS = 90 * 24 * 60 * 60 * 1000;
const OFF_COSTS = {
  "atlas-streams-build": "Atlas charges per hour for each running processor, by its tier and region, plus data transfer",
  "atlas-streams-manage": "Atlas charges per hour for each running processor, by its tier and region, plus data transfer",
  "atlas-streams-teardown": "Atlas charges per hour for each running processor, by its tier and region, plus data transfer",
  "atlas-create-cluster": "a dedicated cluster is billed for every hour it exists, and its disk grows by itself",
  "atlas-create-free-cluster": "a free cluster is not billed (" + LIST_SOURCE + "), and a project may have one",
  "atlas-load-sample-dataset": "every sample database is loaded and takes storage on the watched cluster, which can raise its cost",
  "atlas-create-project": "a project has no listed price (" + LIST_SOURCE + "), but the write credential needs the organization role Organization Project Creator",
  "atlas-pause-resume-cluster": "a paused cluster accepts no connections and has no compute cost, and resuming starts that cost again",
  "atlas-upgrade-cluster": "a larger tier is billed at a higher price for every hour the cluster runs",
};

// https://www.mongodb.com/docs/atlas/billing/stream-processing-costs.md : the lowest and highest hourly price of a tier
// over every listed region. The page's HTML form shows no price table.
const STREAM_RATES = { SP2: ["0.0550", "0.0852"], SP5: ["0.1100", "0.1704"], SP10: ["0.1900", "0.3091"], SP30: ["0.3900", "0.6346"], SP50: ["1.5600", "2.5383"] };
// https://www.mongodb.com/pricing : the listed hourly price with default storage.
const CLUSTER_RATES = { M10: "0.08", M20: "0.20", M30: "0.54", M40: "1.04", M50: "2.00", M60: "3.95", M80: "7.30" };
// https://www.mongodb.com/docs/atlas/sample-data/ lists these; sizing-tier-selection measured six of them.
const SAMPLE_NAMES = ["sample_airbnb", "sample_analytics", "sample_geospatial", "sample_guides", "sample_mflix", "sample_supplies", "sample_training", "sample_weatherdata"];
const SAMPLE_DATABASES = SAMPLE_NAMES.slice(0, -1).join(", ") + " and " + SAMPLE_NAMES.at(-1);

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

class Refused extends Error {}
const refuse = (reason) => {
  throw new Refused(reason);
};
// Atlas gave no answer to judge by, so a later try may.
const unread = (reason) => {
  throw Object.assign(new Refused(reason), { unread: true });
};

function settingsOf(runnerDir) {
  try {
    const settings = JSON.parse(readFileSync(path.join(runnerDir, "values.json"), "utf8"))._gatedWrites;
    return isRecord(settings) ? settings : {};
  } catch {
    return {};
  }
}

function listed(settings, family, list, value) {
  const allowed = settings[family]?.[list];
  if (!Array.isArray(allowed) || !allowed.includes(value)) refuse(value + " is not listed in _gatedWrites." + family + "." + list + " in values.json in the runner directory");
}

function checkSettings(settings, tool, args) {
  const family = FAMILIES[tool];
  if (settings[family]?.enabled !== true) {
    refuse(tool + " is off. Its switch is _gatedWrites." + family + ' in values.json in the runner directory: set "enabled": true there' + SETTINGS_BESIDES_ENABLED[family] + ". What it can cost: " + OFF_COSTS[tool]);
  }
  if (family === "streams") {
    for (const tier of [args.tier, args.processorTier, args.newTier]) if (tier !== undefined) listed(settings, family, "tiers", tier);
    if (args.resource === "workspace" && args.region !== undefined) listed(settings, family, "regions", args.cloudProvider + "/" + args.region);
  }
  if (tool === "atlas-create-cluster") {
    listed(settings, family, "tiers", args.instanceSize);
    listed(settings, family, "regions", args.provider + "/" + args.regions[0]);
  }
  if (tool === "atlas-create-free-cluster") listed(settings, family, "freeRegions", args.region);
  if (tool === "atlas-upgrade-cluster") {
    for (const tier of [args.targetTier, args.maxInstanceSize]) if (tier !== undefined) listed(settings, family, "tiers", tier);
  }
  if (tool === "atlas-create-project" && settings.projects.organizationId !== args.orgId) {
    refuse("the organization " + args.orgId + " is not _gatedWrites.projects.organizationId in values.json in the runner directory");
  }
}

function createdRecord(runnerDir) {
  const file = path.join(runnerDir, CREATED_FILE);
  const all = () => {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const { resources } = JSON.parse(text);
    if (!Array.isArray(resources)) throw new Error("it holds no list");
    return resources;
  };
  const save = (resources) => {
    writeFileSync(file + ".new", JSON.stringify({ resources }, null, 2) + "\n", { mode: 0o600, flush: true });
    renameSync(file + ".new", file);
  };
  const same = (a, b) => ["kind", "projectId", "workspaceName", "name"].every((key) => a[key] === b[key]);
  return {
    all,
    has: (resources, wanted) => resources.some((entry) => same(entry, wanted)),
    add: (entry) => save([...all().filter((other) => !same(other, entry)), entry]),
    update: (wanted, changes) => save(all().map((entry) => (same(entry, wanted) ? { ...entry, ...changes } : entry))),
    remove: (wanted) =>
      save(
        all().filter((entry) => {
          if (wanted.kind === "workspace") return !(entry.projectId === wanted.projectId && (same(entry, wanted) || entry.workspaceName === wanted.name));
          return !same(entry, wanted);
        }),
      ),
    rename: (wanted, name) => save(all().map((entry) => (same(entry, wanted) ? { ...entry, name } : entry))),
  };
}

// The calls sent and not yet settled: written before each is sent, so a runner that dies in one still looks.
function watchedCalls(runnerDir) {
  const file = path.join(runnerDir, WATCHED_FILE);
  const all = () => {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    const { calls } = JSON.parse(text);
    if (!Array.isArray(calls)) throw new Error("it holds no list");
    return calls;
  };
  const save = (calls) => {
    writeFileSync(file + ".new", JSON.stringify({ calls }, null, 2) + "\n", { mode: 0o600, flush: true });
    renameSync(file + ".new", file);
  };
  const sameCall = (a, b) => a.tool === b.tool && isDeepStrictEqual(a.arguments, b.arguments) && a.target.projectId === b.target.projectId;
  return {
    all,
    has: (writeId) => all().some((call) => call.writeId === writeId),
    // The same call sent again takes over, so one thing is never noted twice.
    add: (watch) => save([...all().filter((other) => !sameCall(other, watch)), watch]),
    drop: (writeId) => save(all().filter((call) => call.writeId !== writeId)),
  };
}

const streamResource = (projectId, kind, workspaceName, name) => (kind === "workspace" ? { kind, projectId, name: workspaceName } : { kind, projectId, workspaceName, name });
const STREAM_KINDS = ["workspace", "connection", "processor"];
// ProcessorState in @mongodb-js/mcp-tools-atlas 3.6.0 is STARTED, STOPPED, CREATED or FAILED; any other may be running.
const IDLE_STATES = new Set(["STOPPED", "CREATED", "FAILED"]);
const UNANSWERED = "The call did not answer as done, ";

// What the runner reads after a call that did not answer as done: one entry for every call the rules allow
// (gatedCalls), which a test holds together.
export const READ_BACKS = {
  "atlas-create-cluster": { read: "created" },
  "atlas-create-free-cluster": { read: "created" },
  "atlas-create-project": { read: "created" },
  "atlas-load-sample-dataset": { read: "sample" },
  "atlas-pause-resume-cluster pause": { read: "paused" },
  "atlas-pause-resume-cluster resume": { read: "paused" },
  "atlas-upgrade-cluster": { read: "upgrade" },
  "atlas-streams-build workspace": { read: "created" },
  "atlas-streams-build connection": { read: "created" },
  "atlas-streams-build processor": { read: "created" },
  "atlas-streams-manage start-processor": { read: "processor" },
  "atlas-streams-manage stop-processor": { read: "processor" },
  "atlas-streams-manage modify-processor": { read: "processor" },
  "atlas-streams-manage update-workspace": { read: "workspace" },
  "atlas-streams-manage update-connection": { read: "connection" },
  "atlas-streams-teardown processor": { read: "removed" },
  "atlas-streams-teardown connection": { read: "removed" },
  "atlas-streams-teardown workspace": { read: "removed" },
};

function labelOf({ kind, workspaceName, name }) {
  if (kind === "workspace") return "stream processing workspace " + name;
  if (kind === "connection" || kind === "processor") return kind + " " + name + " in workspace " + workspaceName;
  return kind + " " + name;
}

// The resource a call creates, or undefined for a call that creates none.
function createdBy({ tool, arguments: args, target }) {
  const { projectId } = target;
  if (tool === "atlas-create-cluster") return { kind: "cluster", projectId, name: args.clusterName };
  if (tool === "atlas-create-free-cluster") return { kind: "cluster", projectId, name: args.name };
  if (tool === "atlas-create-project") return { kind: "project", orgId: args.orgId, name: args.projectName };
  if (tool !== "atlas-streams-build") return undefined;
  const name = { connection: args.connectionName, processor: args.processorName }[args.resource];
  return streamResource(projectId, args.resource, args.workspaceName, name);
}

// The MCP server returns the whole Atlas answer only as text, between tags that carry a random id.
function fencedData(text) {
  const fenced = /^<untrusted-user-data-([^>\n]+)>\n([\s\S]*?)\n<\/untrusted-user-data-\1>$/m.exec(String(text));
  try {
    return JSON.parse(fenced ? fenced[2] : String(text).slice(String(text).search(/^[{[]/m)));
  } catch {
    return undefined;
  }
}

function connectionNamesIn(value, found = new Set()) {
  if (Array.isArray(value)) value.forEach((item) => connectionNamesIn(item, found));
  else if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (key === "connectionName") found.add(child);
      else connectionNamesIn(child, found);
    }
  }
  return found;
}

const spaceOf = (place) => place?.db + "." + (place?.coll === undefined ? "*" : [place.coll].flat().join(","));

const asksNothingToSee = ({ newName, pipeline, dlq, tier }) => [newName, pipeline, dlq, tier].every((asked) => asked === undefined);

// Whether a read of a processor shows everything a modify asked for; undefined where it holds nothing to compare.
function modifyShown(read, args, name) {
  const { newName, pipeline, dlq, tier } = args;
  const place = (value) => value && [value.connectionName, value.db, value.coll];
  if (asksNothingToSee(args)) return undefined;
  if (newName !== undefined && name !== newName) return false;
  if (pipeline !== undefined && !isDeepStrictEqual(read.pipeline, pipeline)) return read.pipeline === undefined ? undefined : false;
  if (dlq !== undefined && !isDeepStrictEqual(place(read.dlq), place(dlq))) return false;
  if (tier !== undefined && ![read.tier, read.effectiveTier].includes(tier)) return (read.tier ?? read.effectiveTier) === undefined ? undefined : false;
  return true;
}

const NO_READ_SHOWS = "No read can show whether this was done, so MongoDBot does not look again: check in Atlas.";

// Calls whose arguments, or whose cluster before them, leave nothing a later read could show.
function unrecognisable({ tool, arguments: args }, samples) {
  if (tool === "atlas-load-sample-dataset") return SAMPLE_NAMES.every((name) => samples?.includes(name));
  return args.action === "modify-processor" && asksNothingToSee(args);
}

// What the last notice says was not seen, and what that may cost.
function unseen(record, kind, made) {
  const running = "A running processor bills by the hour.";
  if (kind === "sample") return ["new sample database", OFF_COSTS["atlas-load-sample-dataset"] + "."];
  if (kind === "processor") {
    const expected = { "start-processor": "running processor", "stop-processor": "stopped processor", "modify-processor": "change asked for" };
    return [expected[record.arguments.action], running];
  }
  if (kind === "workspace") return ["change asked for", running];
  if (kind === "connection") return ["change asked for", "A connection is not billed on its own."];
  if (kind === "upgrade") return ["cluster at " + record.arguments.targetTier, "If it changed, it bills at that tier."];
  if (kind === "paused") return [(record.arguments.action === "pause" ? "paused" : "resumed") + " cluster", "A running cluster bills compute."];
  if (kind === "removed") return ["removal", record.arguments.resource === "connection" ? "A connection is not billed on its own." : running];
  return [labelOf(made), undefined];
}

function targetOf({ tool, arguments: args }, made) {
  if (made) return labelOf(made);
  if (args.clusterName !== undefined) return "cluster " + args.clusterName;
  const kind = args.resource ?? { "update-workspace": "workspace", "update-connection": "connection" }[args.action] ?? "processor";
  return labelOf({ kind, workspaceName: args.workspaceName, name: kind === "workspace" ? args.workspaceName : args.resourceName });
}

// A processor the rules refuse may hold anything, so only these names of what it reaches are shown.
const shownName = (value) => (typeof value === "string" ? value.slice(0, 100) : "(computed)");
function placesIn(value, found = []) {
  if (Array.isArray(value)) value.forEach((item) => placesIn(item, found));
  else if (isRecord(value)) {
    if (value.connectionName !== undefined) {
      const parts = ["connection " + shownName(value.connectionName)];
      if (value.db !== undefined) parts.push(shownName(value.db) + "." + (value.coll === undefined ? "*" : [value.coll].flat().map(shownName).join(",")));
      if (value.topic !== undefined) parts.push("topic " + [value.topic].flat().map(shownName).join(","));
      found.push(parts.join(", "));
    }
    Object.values(value).forEach((child) => placesIn(child, found));
  }
  return found;
}

function flowsOf({ pipeline, dlq, processorState }) {
  const stage = (value) => (isRecord(value) ? shownName(Object.keys(value)[0]) : "(unreadable stage)");
  const later = pipeline.slice(1).flatMap((value) => placesIn(value).map((place) => stage(value) + " " + place));
  const last = pipeline.length > 1 ? stage(pipeline.at(-1)) : "none";
  return (
    "State " + (processorState ?? "unknown") + ". " + stage(pipeline[0]) + " reads " + (placesIn(pipeline[0]).join("; ") || "no named connection") +
    ". Later stages: " + (later.slice(0, 10).join("; ") || "no named connection; the last is " + last) + (later.length > 10 ? "; and " + (later.length - 10) + " more" : "") + "." +
    (dlq === undefined ? "" : " Failed messages go to " + (placesIn(dlq).join("; ") || "an unnamed place") + ".")
  );
}

// StreamsProcessorWithStats and StreamsTenant carry _id and StreamsConnection carries id (Atlas Admin API 2.0); 3.6.0's
// inspect actions return those records whole only as text. The spec words a workspace's _id as the project's, so an id
// equal to the project or group id identifies nothing.
function identityOf(kind, full, projectId) {
  const id = kind === "connection" ? full?.id : full?._id;
  return typeof id === "string" && id !== "" && id !== projectId && id !== full.groupId ? id : undefined;
}

function atlasReader(read, scope) {
  const watched = scope.target.clusterName;
  const ask = async (tool, args, what) => {
    const answer = await read(tool, args);
    return answer.ok ? answer : unread(what + " could not be read: " + answer.reason);
  };
  const discover = (projectId, args, what) => ask("atlas-streams-discover", { projectId, ...args }, what);

  async function connection(projectId, workspaceName, name) {
    const what = "connection " + name + " in workspace " + workspaceName;
    const answer = await discover(projectId, { workspaceName, action: "inspect-connection", resourceName: name }, what);
    // The structured answer leaves out clusterGroupId, and dbRoleToExecute before 3.6.0, so only the whole record can settle this.
    const full = fencedData(answer.text);
    if (!isRecord(full) || typeof full.type !== "string") unread(what + " could not be read: the answer holds no full record");
    if (full.type !== "Cluster" || full.clusterName !== watched || (full.clusterGroupId ?? projectId) !== projectId) refuse(what + " is not a Cluster connection to " + watched + " of the watched project");
    return { name, role: full.dbRoleToExecute?.role ?? null, roleType: full.dbRoleToExecute?.type ?? null };
  }

  async function connections(projectId, workspaceName, names) {
    const resolved = [];
    for (const name of [...names].sort()) resolved.push(await connection(projectId, workspaceName, name));
    return resolved;
  }

  async function processor(projectId, workspaceName, name) {
    const what = "processor " + name + " in workspace " + workspaceName;
    const { structured } = await discover(projectId, { workspaceName, action: "inspect-processor", resourceName: name }, what);
    if (!Array.isArray(structured?.pipeline)) unread(what + " could not be read: the answer holds no pipeline");
    return structured;
  }

  function namesFrom(found, page, what) {
    if (!Array.isArray(found) || found.length >= page) unread(what + " could not be read in full");
    return found.map((entry) => entry.name).sort();
  }

  async function listing(projectId, workspaceName, kind) {
    const workspaces = kind === "workspace";
    const what = workspaces ? "the project's stream processing workspaces" : "the " + kind + "s of workspace " + workspaceName;
    const { structured } = await discover(projectId, { ...(workspaces ? {} : { workspaceName }), action: "list-" + kind + "s", limit: LIST_LIMIT }, what);
    namesFrom(structured?.[kind + "s"], LIST_LIMIT, what);
    return structured[kind + "s"];
  }

  const names = async (projectId, workspaceName, kind) => (await listing(projectId, workspaceName, kind)).map((entry) => entry.name).sort();

  // The whole record of one stream resource, with the structured answer beside it.
  async function record(projectId, { kind, workspaceName, name }) {
    const what = labelOf({ kind, workspaceName, name });
    const asked = kind === "workspace" ? { workspaceName: name, action: "inspect-workspace" } : { workspaceName, action: "inspect-" + kind, resourceName: name };
    const answer = await discover(projectId, asked, what);
    const full = fencedData(answer.text);
    if (!isRecord(full)) unread(what + " could not be read: the answer holds no full record");
    return { full, structured: answer.structured };
  }

  async function cluster(projectId, clusterName) {
    const what = "cluster " + clusterName;
    const { structured } = await ask("atlas-inspect-cluster", { projectId, clusterName }, what);
    if (typeof structured?.instanceType !== "string") unread(what + " could not be read: the answer names no tier");
    return structured;
  }

  async function clusters(projectId) {
    const { structured } = await ask("atlas-list-clusters", { projectId }, "the project's clusters");
    return namesFrom(structured?.clusters, LIST_LIMIT, "the project's clusters");
  }

  async function sampleDatabases(projectId, clusterName) {
    const what = "the databases of cluster " + clusterName;
    const { structured } = await ask("list-databases", { projectId, clusterName }, what);
    if (!Array.isArray(structured?.databases)) unread(what + " could not be read: the answer holds no list");
    return structured.databases.map((entry) => String(entry.name).slice(0, 100)).filter((name) => name.startsWith("sample_")).sort();
  }

  async function projects(orgId) {
    const { structured } = await ask("atlas-list-projects", { orgId, limit: PROJECT_PAGE }, "the organization's projects");
    return namesFrom(structured?.projects, PROJECT_PAGE, "the organization's projects");
  }

  async function workspaceProvider(projectId, workspaceName) {
    const what = "workspace " + workspaceName;
    const { structured } = await discover(projectId, { workspaceName, action: "inspect-workspace" }, what);
    const provider = /^(AWS|AZURE|GCP)\//.exec(structured?.workspace?.region ?? "")?.[1];
    return provider ?? unread(what + " could not be read: the answer names no provider");
  }

  async function accessList(projectId) {
    const { structured } = await ask("atlas-inspect-access-list", { projectId }, "the project access list");
    const entries = structured?.entries;
    if (!Array.isArray(entries)) unread("the project access list could not be read: the answer holds no entries");
    return { entries, cut: entries.length >= ACCESS_PAGE || (structured.totalCount ?? 0) > entries.length };
  }

  return { connection, connections, processor, listing, names, record, sampleDatabases, cluster, clusters, projects, workspaceProvider, accessList };
}

export function createGatedGate({ runnerDir, scope, read, computeAutoScaling = async () => ({ ok: false, reason: "this runner has no way to read it" }), now = () => new Date() }) {
  const created = createdRecord(runnerDir);
  const watched = watchedCalls(runnerDir);
  const atlas = atlasReader(read, scope);
  // The attempts this process is still sending: their answer may yet come.
  const sending = new Set();

  // What a stream change depends on in Atlas, as { facts, preview }.
  async function resolveBuild(projectId, args) {
    if (args.resource !== "processor") return { facts: [] };
    const used = connectionNamesIn([args.pipeline, args.dlq]);
    return { facts: await atlas.connections(projectId, args.workspaceName, used) };
  }

  async function resolveManage(settings, projectId, args) {
    const { action, workspaceName, resourceName } = args;
    if (action === "update-connection") return { facts: [await atlas.connection(projectId, workspaceName, resourceName)] };
    if (action === "update-workspace") {
      const resolved = await atlas.connections(projectId, workspaceName, await atlas.names(projectId, workspaceName, "connection"));
      if (args.newRegion !== undefined) listed(settings, "streams", "regions", (await atlas.workspaceProvider(projectId, workspaceName)) + "/" + args.newRegion);
      return { facts: resolved };
    }
    const current = await atlas.processor(projectId, workspaceName, resourceName);
    const pipeline = args.pipeline ?? current.pipeline;
    const dlq = args.dlq ?? current.dlq;
    const violation = pipelineViolation(current.pipeline, scope) ?? (current.dlq === undefined ? undefined : dlqViolation(current.dlq, current.pipeline, scope)) ?? (dlq === undefined ? undefined : dlqViolation(dlq, pipeline, scope));
    const resolve = () => atlas.connections(projectId, workspaceName, connectionNamesIn([current.pipeline, current.dlq, args.pipeline, args.dlq]));
    let broken = violation;
    let resolved;
    try {
      if (broken === undefined) resolved = await resolve();
    } catch (error) {
      if (!(error instanceof Refused) || error.unread) throw error;
      broken = error.message;
    }
    if (broken === undefined) return { facts: [current.pipeline, current.dlq ?? null, resolved], connections: resolved };
    // Stopping only ends spend and data movement, so a processor the rules refuse can still be stopped.
    if (action !== "stop-processor") refuse("processor " + resourceName + " as it is now: " + broken + ". Only stop-processor is allowed on it");
    return { facts: ["breaks a rule", current.pipeline, current.dlq ?? null, broken], stopping: { flows: flowsOf(current), broken } };
  }

  const tierOf = (cluster) => (cluster.instanceType === "DEDICATED" ? cluster.instanceSize : cluster.instanceType);

  // Says what the call does to compute autoscaling, which only a dedicated cluster has before the upgrade.
  async function scalingChange(args, dedicated) {
    const wanted = args.computeAutoScaling ? "compute autoscaling up to " + args.maxInstanceSize : "compute autoscaling off";
    if (!dedicated) return { text: wanted, facts: null };
    const answer = await computeAutoScaling(args.clusterName);
    if (!answer.ok) unread("the compute autoscaling of cluster " + args.clusterName + " could not be read: " + answer.reason);
    const { enabled, minInstanceSize, maxInstanceSize } = answer.compute;
    const facts = [enabled === true, minInstanceSize ?? null, maxInstanceSize ?? null];
    const range = minInstanceSize + " to " + maxInstanceSize;
    if (enabled !== true) return { text: wanted + (args.computeAutoScaling ? ": it is off now, and this turns it on" : ", as now"), facts };
    return { text: wanted + (args.computeAutoScaling ? " (now " + range + ")" : ": it is on now (" + range + "), and this turns it off"), facts };
  }

  // An upgrade moves nothing: what it may name of provider and region is what the cluster already has.
  async function resolveUpgrade(projectId, args) {
    const current = await atlas.cluster(projectId, args.clusterName);
    for (const name of ["provider", "region"]) {
      if (args[name] === undefined) continue;
      if (current.instanceType === "DEDICATED") refuse("a dedicated cluster keeps its " + name + " and the tool refuses one for it: leave " + name + " out");
      if (args[name] !== current[name]) refuse(name + " " + args[name] + " is not the cluster's current " + name + " (" + (current[name] ?? "unknown") + "), and an upgrade may not move it");
    }
    const scaling = args.targetTier === "FLEX" ? { text: undefined, facts: null } : await scalingChange(args, current.instanceType === "DEDICATED");
    return {
      facts: [current.instanceType, current.instanceSize ?? null, current.provider ?? null, current.region ?? null, scaling.facts],
      shared: { FREE: "free", FLEX: "Flex" }[current.instanceType],
      change: args.clusterName + " from " + tierOf(current) + " to " + args.targetTier + " in " + current.provider + "/" + current.region + (scaling.text ? ", " + scaling.text : "") + ".",
    };
  }

  const forget = (entry, why) => {
    created.remove(entry);
    refuse(why);
  };

  // The recorded resource as Atlas shows it now. A record whose resource is seen gone, or replaced, is dropped.
  async function lookAt(entry) {
    const thing = labelOf(entry);
    const found = await atlas.names(entry.projectId, entry.workspaceName, entry.kind);
    if (!found.includes(entry.name)) {
      if (entry.unconfirmed && !entry.seen) refuse("no read shows " + thing + " yet; MongoDBot keeps the record of the attempt to create it");
      forget(entry, thing + " is gone from Atlas, so MongoDBot dropped its record of it");
    }
    const read = await atlas.record(entry.projectId, entry);
    const id = identityOf(entry.kind, read.full, entry.projectId);
    if (entry.id) {
      if (!id) unread("the id of " + thing + " could not be read");
      if (id !== entry.id) forget(entry, "the " + thing + " in Atlas now is not the one MongoDBot created: its id differs. MongoDBot dropped its record, so remove this one in Atlas");
    }
    if (entry.unconfirmed && !entry.seen) created.update(entry, { seen: true });
    return { ...read, entry, id: id ?? null };
  }

  function recordedAs(resources, wanted) {
    return resources.find((entry) => created.has([entry], wanted));
  }

  const isRecordedStill = async (entry) => {
    try {
      return await lookAt(entry);
    } catch (error) {
      if (!(error instanceof Refused) || error.unread) throw error;
      return undefined;
    }
  };

  function matchOf(seen) {
    const byName = seen.filter(({ entry }) => !entry.id).map(({ entry }) => labelOf(entry));
    return byName.length === 0
      ? "Atlas shows the same id as the one MongoDBot created."
      : "By name only for " + byName.join(", ") + ": no id of what MongoDBot created was recorded, so another one made since under this name would look the same.";
  }

  async function resolveTeardown(projectId, args) {
    const { resource, workspaceName, resourceName } = args;
    let resources;
    try {
      resources = created.all();
    } catch (error) {
      refuse("the record of created resources in the runner directory cannot be read (" + error.message + "), so nothing is removed");
    }
    const target = streamResource(projectId, resource, workspaceName, resourceName);
    const entry = recordedAs(resources, target);
    if (!entry) refuse(labelOf({ kind: resource, workspaceName, name: target.name }) + " is not recorded as created by MongoDBot, so remove it in Atlas");
    const own = await lookAt(entry);
    const card = (seen, facts, preview) => ({
      facts: [facts, seen.map(({ id }) => id)],
      preview,
      match: matchOf(seen),
      unconfirmed: seen.filter((one) => one.entry.unconfirmed).map((one) => labelOf(one.entry)),
    });
    if (resource === "processor") {
      const current = own.structured;
      if (!Array.isArray(current?.pipeline)) unread(labelOf(entry) + " could not be read: the answer holds no pipeline");
      const reads = spaceOf(current.pipeline[0]?.$source);
      const writes = spaceOf(current.pipeline.at(-1)?.$merge?.into);
      return card([own], current.pipeline, "processor " + resourceName + " in workspace " + workspaceName + ": " + (current.processorState ?? "state unknown") + ", reads " + reads + ", writes " + writes);
    }
    if (resource === "connection") {
      const facts = [own.full.type, own.full.clusterName ?? null];
      return card([own], facts, "connection " + resourceName + " in workspace " + workspaceName + ": " + facts.filter(Boolean).join(" to "));
    }
    const held = { connection: await atlas.names(projectId, workspaceName, "connection"), processor: await atlas.names(projectId, workspaceName, "processor") };
    const inside = [];
    const foreign = [];
    for (const [kind, found] of Object.entries(held)) {
      for (const name of found) {
        const recorded = recordedAs(resources, streamResource(projectId, kind, workspaceName, name));
        const seen = recorded && (await isRecordedStill(recorded));
        if (seen) inside.push(seen);
        else foreign.push(kind + " " + name);
      }
    }
    if (foreign.length > 0) refuse("workspace " + workspaceName + " holds " + foreign.join(", ") + ", not recorded as created by MongoDBot, so remove it in Atlas");
    return card([own, ...inside], held, "workspace " + workspaceName + " with everything in it: connections " + (held.connection.join(", ") || "none") + "; processors " + (held.processor.join(", ") || "none"));
  }

  const rate = (tier) => "tier " + tier + ": $" + STREAM_RATES[tier][0] + " to $" + STREAM_RATES[tier][1] + " an hour for each running processor, by region (" + STREAM_SOURCE + ")";
  const dated = (text) => (text.includes(PRICES_DATE) && now().getTime() - Date.parse(PRICES_DATE) > PRICES_STALE_AFTER_MS ? text + " This price list is more than 90 days old: check the current price." : text);

  function streamCost(tool, args) {
    if (tool === "atlas-streams-teardown") return "Removes what is listed and cannot be undone. A removed processor is no longer billed.";
    if (args.resource === "workspace") return "No charge until a processor runs. The workspace's default " + rate(args.tier) + ".";
    if (args.resource === "connection") return "No charge until a processor runs; Atlas bills running processors and data transfer.";
    if (args.resource === "processor") return (args.autoStart ? "Billing starts now, " : "Not billed until it is started; then ") + rate(args.processorTier) + ", plus data transfer.";
    if (args.action === "start-processor") return "Billing starts now, " + rate(args.tier) + ", plus data transfer.";
    if (args.action === "stop-processor") return "Billing for this processor stops.";
    if (args.action === "modify-processor") return "A stopped processor is not billed, and Atlas changes only a stopped one." + (args.tier === undefined ? "" : " Once started, " + rate(args.tier) + ".");
    if (args.action === "update-workspace") return "Atlas bills each running processor by its tier and region." + (args.newTier === undefined ? "" : " New default " + rate(args.newTier) + ".");
    return "No charge of its own; Atlas bills each running processor that uses it.";
  }

  const hourly = (tier) => tier + " from $" + CLUSTER_RATES[tier] + " an hour (" + LIST_SOURCE + ", default storage)";

  function upgradeCost({ targetTier, computeAutoScaling: scales, maxInstanceSize }, shared) {
    if (targetTier === "FLEX") return "A Flex cluster is billed; its price is at mongodb.com/pricing.";
    return "Billed every hour it runs: " + hourly(targetTier) + "." + (scales ? " Autoscaling can raise it to " + hourly(maxInstanceSize) + "." : "") + (shared ? " This upgrade from a " + shared + " cluster also turns disk autoscaling on, so the storage cost can grow." : "");
  }

  function costOf(tool, args, resolution) {
    if (FAMILIES[tool] === "streams") return streamCost(tool, args);
    if (tool === "atlas-upgrade-cluster") return upgradeCost(args, resolution.shared);
    if (tool === "atlas-pause-resume-cluster") {
      return args.action === "pause"
        ? "A paused cluster has no compute cost and accepts no connections: your application and MongoDBot's database reads stop working until it is resumed."
        : "Compute billing starts again once it runs.";
    }
    if (tool === "atlas-create-cluster") {
      return args.instanceSize + " in " + args.provider + "/" + args.regions[0] + ": from $" + CLUSTER_RATES[args.instanceSize] + " an hour (" + LIST_SOURCE + ", default storage; your price varies with provider, region and configuration), billed every hour it exists. Disk autoscaling cannot be turned off, so the storage cost can grow.";
    }
    if (tool === "atlas-create-free-cluster") return "$0: a free (M0) cluster is not billed (" + LIST_SOURCE + "). A project may have one, with 0.5 GB of storage.";
    if (tool === "atlas-create-project") return "A project has no listed price; what is made in it is billed (" + LIST_SOURCE + "). It is created in organization " + args.orgId + "; the write credential needs the organization role Organization Project Creator.";
    return "Loads every sample database (" + SAMPLE_DATABASES + ") onto " + args.clusterName + ". The load page states no total size, so it is unknown; Atlas's sizing page measured 0.32 GB of data and 0.02 GB of indexes for six of them. A free cluster holds 0.5 GB, and more storage can raise a cluster's cost. The load fails if any of these namespaces exists.";
  }

  function highlightsOf(tool, args, resolution) {
    const lines = [];
    const add = (label, text) => lines.push({ label, text });
    if (GATED_WRITE_TOOLS.has(tool)) add("Cost", dated(costOf(tool, args, resolution)));
    if (resolution.change) add("Change", resolution.change);
    if (resolution.preview) add("Removes", resolution.preview);
    if (resolution.match) add("Match", resolution.match);
    if (resolution.unconfirmed?.length > 0) add("Warning", "MongoDBot's create of " + resolution.unconfirmed.join(", ") + " was never confirmed (the call failed or its answer was lost), so check that this is what you asked for.");
    if (resolution.stopping) {
      add("Reads and writes", resolution.stopping.flows);
      add("Rule broken", resolution.stopping.broken);
      add("Warning", "MongoDBot cannot start it again, or change it, while it breaks this rule: do that in Atlas.");
    }
    const role = args.connectionConfig?.dbRoleToExecute?.role;
    if (role) add("Role", "Processors on this connection run as " + role + ": " + (role === "readWriteAnyDatabase" ? "they can write any database on the watched cluster, though MongoDBot proposes only pipelines that write the watched or a scratch database." : "they can read any database on the watched cluster and write none."));
    const used = resolution.connections ?? (args.resource === "processor" && tool === "atlas-streams-build" ? resolution.facts : []);
    if (used.length > 0) add("Connections", used.map(({ name, role: runsAs }) => name + (runsAs ? " (runs as " + runsAs + ")" : "")).join(", ") + ": each a Cluster connection to " + scope.target.clusterName + ", checked at review and again at Approve.");
    if (args.resumeFromCheckpoint === false) add("Warning", "resumeFromCheckpoint is false: the processor's accumulated window state is lost for good.");
    if (ADDS_ACCESS_ENTRY.has(tool)) add("Access list", "This call may add the MongoDB MCP server's IP address to the project access list, with no expiry. The list is read before and after; the result names a new entry or says it could not be confirmed.");
    if (GATED_WRITE_TOOLS.has(tool)) add("Tested live", "Never run live by us: this call is tested against stand-ins only.");
    return lines;
  }

  async function inspect({ tool, arguments: args, target }) {
    try {
      let resolution = { facts: [] };
      if (GATED_WRITE_TOOLS.has(tool)) {
        const settings = settingsOf(runnerDir);
        checkSettings(settings, tool, args);
        if (tool === "atlas-streams-build") resolution = await resolveBuild(target.projectId, args);
        if (tool === "atlas-streams-manage") resolution = await resolveManage(settings, target.projectId, args);
        if (tool === "atlas-streams-teardown") resolution = await resolveTeardown(target.projectId, args);
        if (tool === "atlas-upgrade-cluster") resolution = await resolveUpgrade(target.projectId, args);
      }
      return { subject: JSON.stringify(resolution.facts), highlights: highlightsOf(tool, args, resolution) };
    } catch (error) {
      if (error instanceof Refused) return { reason: dated(error.message), ...(error.unread ? { unread: true } : {}) };
      throw error;
    }
  }

  // A change to what is already recorded, after a call that answered as done.
  function remember({ tool, arguments: args, target }) {
    const { projectId } = target;
    if (tool === "atlas-streams-manage" && args.newName !== undefined) created.rename(streamResource(projectId, "processor", args.workspaceName, args.resourceName), args.newName);
    if (tool === "atlas-streams-teardown") created.remove(streamResource(projectId, args.resource, args.workspaceName, args.resourceName));
  }

  const exists = async (made) => {
    if (made.kind === "cluster") return (await atlas.clusters(made.projectId)).includes(made.name);
    if (made.kind === "project") return (await atlas.projects(made.orgId)).includes(made.name);
    return (await atlas.names(made.projectId, made.workspaceName, made.kind)).includes(made.name);
  };

  // What can be read of a stream resource just created: its id, and a processor's state.
  async function readBack(made) {
    if (!STREAM_KINDS.includes(made.kind)) return {};
    try {
      const { full, structured } = await atlas.record(made.projectId, made);
      const id = identityOf(made.kind, full, made.projectId);
      return { ...(id ? { id } : {}), state: structured?.processorState ?? full.state };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return {};
    }
  }

  function billing({ tool, arguments: args }, made, found) {
    if (tool === "atlas-create-cluster") return "bills every hour it exists, from $" + CLUSTER_RATES[args.instanceSize] + " an hour (" + LIST_SOURCE + ")";
    if (made.kind === "cluster") return "is not billed (a free cluster, " + LIST_SOURCE + ")";
    if (made.kind === "project") return "has no listed price (" + LIST_SOURCE + ")";
    if (made.kind === "workspace") return "is not billed until a processor in it runs";
    if (made.kind === "connection") return "is not billed on its own";
    const price = rate(args.processorTier);
    if (found?.state === "STARTED") return "bills by the hour while it runs: " + price;
    if (IDLE_STATES.has(found?.state)) return "is not billed while it does not run; once started it bills by the hour: " + price;
    return (args.autoStart || found?.state !== undefined ? "may be running and bill by the hour: " : "bills by the hour only once it is started: ") + price;
  }

  // The call did not answer as done, which does not say that nothing was made. Each of these readers calls `over` once
  // its text says all there will be to say, so nothing is left to look for.
  async function aftermath(record, made, over) {
    const thing = labelOf(made);
    let found;
    let blind;
    try {
      if (await exists(made)) found = await readBack(made);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      blind = error.message;
    }
    const notes = [];
    if (found) {
      notes.push(UNANSWERED + "but Atlas now shows " + thing + (found.state ? " (" + found.state + ")" : "") + ": it exists and " + billing(record, made, found) + ".");
    } else if (blind) {
      notes.push(UNANSWERED + "and whether " + thing + " exists could not be read (" + blind + "). It may exist: if it does, it " + billing(record, made) + ".");
    } else {
      notes.push(UNANSWERED + "and a read right after does not show " + thing + ". It may still appear: if it does, it " + billing(record, made) + ".");
    }
    notes.push(STREAM_KINDS.includes(made.kind) ? "MongoDBot recorded the attempt, so atlas-streams-teardown can remove it once a read shows it." : "MongoDBot cannot remove it: check in Atlas that it is what you asked for.");
    if (found) {
      over();
      try {
        created.update(made, { seen: true, ...(found.id ? { id: found.id } : {}) });
      } catch (error) {
        notes.push("The record of the attempt could not be updated (" + error.message + ").");
      }
    }
    return notes.join(" ");
  }

  const priced = (tier) => (Object.hasOwn(STREAM_RATES, tier) ? ", " + rate(tier) : tier ? ", tier " + tier : "");

  // A read for a read-back: { value }, or { blind } with why it could not be read.
  async function attempt(reading) {
    try {
      return { value: await reading() };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return { blind: error.message };
    }
  }

  async function runningIn(projectId, workspaceName) {
    const { value, blind } = await attempt(() => atlas.listing(projectId, workspaceName, "processor"));
    if (blind) return "Which processors in it run could not be read (" + blind + "): any that runs bills by the hour.";
    const running = value.filter((one) => !IDLE_STATES.has(one.state));
    if (running.length === 0) return "No processor in it shows as running.";
    const shown = running.slice(0, 10).map((one) => one.name + " (" + (one.state ?? "state unknown") + priced(one.effectiveTier ?? one.tier) + ")");
    return "Running in it, and billed by the hour while they run: " + shown.join("; ") + (running.length > 10 ? "; and " + (running.length - 10) + " more" : "") + ".";
  }

  // A start or modify whose answer is lost may leave the processor running, and a lost stop may not have stopped it.
  async function processorAfter({ arguments: args, target }, _, over) {
    const { action, workspaceName, resourceName, newName, tier } = args;
    const { projectId } = target;
    const was = streamResource(projectId, "processor", workspaceName, resourceName);
    let name = resourceName;
    const { value: current, blind } = await attempt(async () => {
      const found = await atlas.names(projectId, workspaceName, "processor");
      if (!found.includes(name) && found.includes(newName)) name = newName;
      return found.includes(name) ? atlas.record(projectId, { ...was, name }) : undefined;
    });
    const thing = labelOf({ ...was, name });
    if (blind) return UNANSWERED + "and whether " + thing + " is running could not be read (" + blind + "). It may be running: if it is, it bills by the hour while it runs" + priced(tier) + ". Check it in Atlas.";
    if (!current) return UNANSWERED + "and a read right after does not show " + thing + ". Check it in Atlas: if it runs, it bills by the hour" + priced(tier) + ".";
    const read = { ...current.full, ...current.structured };
    const state = read.processorState ?? read.state ?? "unknown";
    const shown = read.effectiveTier ?? read.tier;
    const stopping = action === "stop-processor";
    const modifying = action === "modify-processor";
    const shows = modifying ? modifyShown(read, args, name) : undefined;
    if (state === "STARTED" ? action === "start-processor" : stopping && IDLE_STATES.has(state)) over();
    const notes = [];
    if (state === "STARTED") {
      const price = shown ? priced(shown) : "; the read shows no tier" + (tier ? ", and the tier approved was " + tier + priced(tier) : "");
      notes.push(UNANSWERED + "and Atlas " + (stopping ? "still" : "now") + " shows " + thing + " running (STARTED): it bills by the hour while it runs" + price + ". " + (stopping ? "Ask for stop-processor again, or stop it in Atlas." : "Use stop-processor to stop the billing."));
    } else if (!IDLE_STATES.has(state)) {
      notes.push(UNANSWERED + "and Atlas shows " + thing + " in state " + state + ": it may be running, and bills by the hour while it is" + priced(shown ?? tier) + ". Check it in Atlas.");
    } else {
      const facts = " not running (state " + state + (shown ? ", tier " + shown : "") + ")";
      if (stopping) notes.push(UNANSWERED + "but a read right after shows " + thing + facts + ": it exists and is not billed while it does not run.");
      else if (action === "start-processor") notes.push(UNANSWERED + "and a read right after does not show " + thing + " running (state " + state + (shown ? ", tier " + shown : "") + "). It may still start: if it does, it bills by the hour while it runs" + priced(tier) + ".");
      else notes.push(UNANSWERED + "and a read right after does not show " + thing + " running (state " + state + (shown ? ", tier " + shown : "") + "). Once started it bills by the hour while it runs" + priced(tier ?? shown) + ". Check in Atlas what was changed before you start it.");
    }
    if (name !== resourceName) {
      notes.push("Atlas shows the rename from " + resourceName + " to " + name + ".");
      try {
        const entry = recordedAs(created.all(), was);
        if (entry && (!entry.id || entry.id === identityOf("processor", current.full, projectId))) created.rename(was, name);
      } catch (error) {
        notes.push("The record of created resources could not be updated (" + error.message + ").");
      }
    }
    if (shows === true) notes.push("Atlas shows the change asked for.");
    if (modifying && shows === undefined) notes.push(NO_READ_SHOWS);
    if (modifying && shows !== false) over();
    return notes.join(" ");
  }

  async function workspaceAfter({ arguments: args, target }, _, over) {
    const { workspaceName, newTier, newRegion } = args;
    const { projectId } = target;
    const thing = labelOf({ kind: "workspace", name: workspaceName });
    const { value, blind } = await attempt(() => atlas.record(projectId, { kind: "workspace", name: workspaceName }));
    if (blind) return UNANSWERED + "and whether " + thing + " changed could not be read (" + blind + "). It may have: processors in it bill by the hour while they run" + (newTier ? "; the new default asked for was " + rate(newTier) : "") + ". Check it in Atlas.";
    const shown = value.structured?.workspace;
    const facts = "region " + (shown?.region ?? "unknown") + ", tier " + (shown?.tier ?? "unknown");
    const applied = (newTier === undefined || shown?.tier === newTier) && (newRegion === undefined || String(shown?.region).endsWith("/" + newRegion));
    if (applied) over();
    const first = applied
      ? UNANSWERED + "but Atlas shows the change asked for on " + thing + " (" + facts + ")."
      : UNANSWERED + "and a read right after does not show the change asked for on " + thing + " (it shows " + facts + "). It may still apply.";
    return first + " The workspace exists. " + (await runningIn(projectId, workspaceName));
  }

  async function connectionAfter({ arguments: args, target }, _, over) {
    const { workspaceName, resourceName, connectionConfig } = args;
    const resource = { kind: "connection", workspaceName, name: resourceName };
    const { value, blind } = await attempt(() => atlas.record(target.projectId, resource));
    if (blind) return UNANSWERED + "and whether " + labelOf(resource) + " changed could not be read (" + blind + "). It is not billed on its own. Check it in Atlas.";
    const role = value.full.dbRoleToExecute?.role;
    if (role === connectionConfig.dbRoleToExecute.role) over();
    const first =
      role === connectionConfig.dbRoleToExecute.role
        ? UNANSWERED + "but Atlas shows the change asked for on " + labelOf(resource) + " (role " + role + ")."
        : UNANSWERED + "and a read right after does not show the change asked for on " + labelOf(resource) + " (it shows role " + (role ?? "unknown") + "). It may still apply.";
    return first + " It exists and is not billed on its own.";
  }

  async function removedAfter({ arguments: args, target }, _, over) {
    const { resource, workspaceName, resourceName } = args;
    const { projectId } = target;
    const was = streamResource(projectId, resource, workspaceName, resourceName);
    const thing = labelOf(was);
    const kept = " MongoDBot keeps its record, so the removal can be proposed again.";
    const listed = await attempt(() => atlas.names(projectId, was.workspaceName, resource));
    if (listed.blind) {
      const may = { processor: "if it runs, it bills by the hour", connection: "a connection is not billed on its own", workspace: "any processor in it that runs bills by the hour" }[resource];
      return UNANSWERED + "and whether " + thing + " still exists could not be read (" + listed.blind + "). It may: " + may + "." + kept;
    }
    if (!listed.value.includes(was.name)) {
      over();
      const unbilled = { processor: ", and no longer billed", connection: "", workspace: ", and nothing in it is billed any more" }[resource];
      const gone = UNANSWERED + "but a read right after no longer shows " + thing + ": it is gone" + unbilled + ".";
      try {
        created.remove(was);
      } catch (error) {
        return gone + " The record of created resources could not be updated (" + error.message + ").";
      }
      return gone + " MongoDBot dropped its record of it.";
    }
    const still = UNANSWERED + "and Atlas still shows " + thing;
    if (resource === "connection") return still + ": it exists and is not billed on its own." + kept;
    if (resource === "workspace") return still + ": it exists. " + (await runningIn(projectId, workspaceName)) + kept;
    const { value, blind } = await attempt(() => atlas.record(projectId, was));
    if (blind) return still + ": it exists, and whether it runs could not be read (" + blind + "). If it runs, it bills by the hour." + kept;
    const read = { ...value.full, ...value.structured };
    const state = read.processorState ?? read.state ?? "unknown";
    const shown = read.effectiveTier ?? read.tier;
    const bills = IDLE_STATES.has(state) ? "is not billed while it does not run" : (state === "STARTED" ? "bills by the hour while it runs" : "may be running and billing by the hour") + priced(shown);
    return still + " (state " + state + (shown ? ", tier " + shown : "") + "): it exists and " + bills + "." + kept;
  }

  // The load's only status read takes the job id, which a lost answer never gave, so the databases are compared instead.
  async function sampleAfter({ arguments: args, target }, were, over) {
    const { clusterName } = args;
    const storage = OFF_COSTS["atlas-load-sample-dataset"];
    const there = were.length > 0 ? " There before it was sent: " + were.join(", ") + "." : "";
    const { value, blind } = await attempt(() => atlas.sampleDatabases(target.projectId, clusterName));
    if (blind) return UNANSWERED + "and whether sample databases appeared on cluster " + clusterName + " could not be read (" + blind + "). It may be loading: if it is, " + storage + "." + there + " Look at the cluster in Atlas before you ask again.";
    const added = value.filter((name) => !were.includes(name));
    if (added.length > 0) over();
    if (added.length > 0) return UNANSWERED + "but cluster " + clusterName + " now lists sample databases that were not there before it was sent: " + added.join(", ") + ". The load may still be running: " + storage + "." + there;
    return UNANSWERED + "and cluster " + clusterName + " lists no sample database that was not there before it was sent. Nothing shows yet: a load typically takes 1 to 5 minutes, so it may still be running: if it is, " + storage + "." + there + " Look again before you ask again.";
  }

  async function upgradeAfter({ arguments: args, target }, _, over) {
    const { clusterName, targetTier } = args;
    const { value, blind } = await attempt(() => atlas.cluster(target.projectId, clusterName));
    if (blind) return UNANSWERED + "and cluster " + clusterName + " could not be read (" + blind + "). It may be changing to " + targetTier + ": if it is, it bills at that tier.";
    if (tierOf(value) !== targetTier) return UNANSWERED + "and cluster " + clusterName + " still shows " + tierOf(value) + ". It may still change to " + targetTier + ": if it does, it bills at that tier.";
    over();
    return UNANSWERED + "but Atlas now shows cluster " + clusterName + " at " + targetTier + ". The read does not show autoscaling settings, so check those in Atlas.";
  }

  async function pausedAfter({ arguments: args, target }, _, over) {
    const { clusterName, action } = args;
    const { value, blind } = await attempt(() => atlas.cluster(target.projectId, clusterName));
    if (blind) return UNANSWERED + "and whether cluster " + clusterName + " is paused could not be read (" + blind + "). Check it in Atlas.";
    if (value.paused === (action === "pause")) over();
    return UNANSWERED + (value.paused === (action === "pause") ? "but" : "and") + " Atlas shows cluster " + clusterName + (value.paused ? " paused." : " not paused.");
  }

  const READERS = { upgrade: upgradeAfter, paused: pausedAfter, created: aftermath, processor: processorAfter, workspace: workspaceAfter, connection: connectionAfter, removed: removedAfter, sample: sampleAfter };

  // `known` is what execute worked out before sending: the resource being created, or the sample databases there were.
  async function readBackAfter(record, known, over) {
    return dated(await READERS[READ_BACKS[callKey(record)].read](record, known, over));
  }

  // A create seen late: what exists now, and what it bills.
  async function createdLater(entry, made, over) {
    if (!(await exists(made))) return undefined;
    const found = await readBack(made);
    over();
    let unrecorded = "";
    try {
      created.update(made, { seen: true, ...(found.id ? { id: found.id } : {}) });
    } catch (error) {
      unrecorded = " The record of the attempt could not be updated (" + error.message + ").";
    }
    const removal = STREAM_KINDS.includes(made.kind) ? "atlas-streams-teardown can remove it." : "MongoDBot cannot remove it.";
    return "Atlas now shows " + labelOf(made) + (found.state ? " (" + found.state + ")" : "") + ", which that call was to create. It exists and " + billing(entry, made, found) + ". It is matched by name, so check in Atlas that it is what you asked for. " + removal + unrecorded;
  }

  // One look at what one call was to bring about. It only reads: nothing is ever sent again. Each call gets one notice,
  // when Atlas shows it done or else when the looking ends.
  async function lookAgain(entry) {
    const kind = READ_BACKS[callKey(entry)].read;
    const made = createdBy(entry);
    const what = entry.tool + (entry.arguments.action ? " " + entry.arguments.action : "") + (entry.tool === "atlas-streams-teardown" ? " " + entry.arguments.resource : "") + " on " + targetOf(entry, made);
    let over = unrecognisable(entry, entry.samples);
    let news = over ? NO_READ_SHOWS : undefined;
    if (!over) {
      const reader = kind === "created" ? createdLater : READERS[kind];
      const { value } = await attempt(() => reader(entry, made ?? entry.samples, () => (over = true)));
      news = value?.replace(/\ba read right after\b/g, "a later read");
    }
    // The list may have changed while Atlas was read.
    if (!watched.has(entry.writeId)) return;
    let text;
    if (over) text = "MongoDBot looked again after " + what + ". " + news;
    else if (now().getTime() - Date.parse(entry.at) >= WATCH_MS) {
      const [expected, risk] = unseen(entry, kind, made);
      text = "MongoDBot looked for 24 hours after " + what + ", which did not answer as done, and saw no " + expected + ". It stops looking: check in Atlas. " + (risk ?? "If it exists, it " + billing(entry, made) + ".");
    } else return;
    postNotice(runnerDir, "read_back:" + entry.writeId, dated("Runner notice: " + text));
    watched.drop(entry.writeId);
  }

  async function followUp() {
    for (const entry of watched.all()) if (!sending.has(entry.writeId)) await lookAgain(entry);
  }

  const timer = setInterval(() => followUp().catch((error) => console.error("could not look again after a call that did not answer as done: " + error.message)), LOOK_EVERY_MS);
  timer.unref();

  // Notes the call before it is sent. Returns why it could not, which never holds back a call: a stop only ends spend.
  function watch(record, at, samples) {
    const { _id: writeId, tool, arguments: args, target } = record;
    try {
      watched.add({ writeId, at, tool, arguments: args, target: { projectId: target.projectId }, ...(samples ? { samples } : {}) });
    } catch (error) {
      return error.message;
    }
    return undefined;
  }

  function unwatch(writeId) {
    try {
      watched.drop(writeId);
    } catch (error) {
      console.error("could not stop looking after a call: " + error.message);
    }
  }

  // What the answer to a call that did not answer as done says, beside what the read right after showed.
  async function unanswered(record, known, unwatched) {
    let over = false;
    const text = await readBackAfter(record, known, () => (over = true));
    const notes = [text];
    if (!over && unrecognisable(record, known)) {
      over = true;
      notes.push(NO_READ_SHOWS);
    } else if (!over && unwatched) notes.push("MongoDBot could not note that it should look again (" + unwatched + "), so check in Atlas.");
    else if (!over) notes.push("MongoDBot looks again for up to 24 hours and tells you once what it saw. It sends nothing again.");
    if (over) unwatch(record._id);
    return notes;
  }

  async function confirm(record, made, stamp) {
    const { id } = await readBack(made);
    try {
      created.add({ ...made, ...(id ? { id } : {}), ...stamp });
    } catch (error) {
      return ["The record of created resources could not be written (" + error.message + "), so check it before removing anything."];
    }
    return STREAM_KINDS.includes(made.kind) && !id ? ["Its id could not be read, so a later removal can match it by name only."] : [];
  }

  const addressOf = (entry) => entry.cidrBlock ?? entry.ipAddress ?? entry.awsSecurityGroup;

  async function accessNote(projectId, before) {
    try {
      const after = await atlas.accessList(projectId);
      const known = new Set(before.entries.map(addressOf));
      const added = after.entries.filter((entry) => entry.comment === ACCESS_LIST_COMMENT && !known.has(addressOf(entry))).map(addressOf);
      if (before.cut || after.cut) {
        return "Access list: whether this call added an entry could not be confirmed: the list has " + ACCESS_PAGE + " entries or more and the tool reads only one page. Check it in Atlas for an entry commented \"" + ACCESS_LIST_COMMENT + "\"." + (added.length > 0 ? " On the page read after, not seen before: " + added.join(", ") + "." : "");
      }
      return added.length === 0
        ? "Access list: no new entry from the MongoDB MCP server."
        : "Access list: new entry " + added.join(", ") + " added by the MongoDB MCP server, with no expiry. Ask for its removal if you do not want it.";
    } catch (error) {
      return "Access list: it could not be read after the call (" + error.message + "), so check it in Atlas for an entry commented \"" + ACCESS_LIST_COMMENT + "\".";
    }
  }

  const notRun = (reason) => ({ ok: false, notRun: true, reason, text: "Not run: " + reason });

  return {
    handles: (tool) => GATED_WRITE_TOOLS.has(tool) || ADDS_ACCESS_ENTRY.has(tool),
    // Resolves { reason, unread? } to refuse, or { subject, highlights }: `subject` is what execute must find unchanged.
    inspect,
    followUp,
    stop: () => clearInterval(timer),
    // `run` sends the approved call and resolves { ok, text }. Resolves { notRun, reason } when nothing was sent, else
    // run's answer with `notes`, the runner's own lines about it.
    async execute(record, subject, run) {
      const seen = await inspect(record);
      if (seen.reason !== undefined) return notRun(seen.reason);
      if (seen.subject !== subject) return notRun("what it depends on in Atlas changed since it was reviewed");
      const { projectId } = record.target;
      const made = createdBy(record);
      // A name that was already taken must never be recorded, or a teardown could remove someone else's resource.
      if (made && STREAM_KINDS.includes(made.kind)) {
        try {
          if (await exists(made)) return notRun(labelOf(made) + " already exists, so this call cannot create it");
        } catch (error) {
          return notRun("whether " + labelOf(made) + " already exists could not be read first: " + error.message);
        }
      }
      let samples;
      if (record.tool === "atlas-load-sample-dataset") {
        try {
          samples = await atlas.sampleDatabases(projectId, record.arguments.clusterName);
        } catch (error) {
          return notRun("the databases of cluster " + record.arguments.clusterName + " could not be listed first, so a lost answer could not be settled: " + error.message);
        }
      }
      let before;
      if (ADDS_ACCESS_ENTRY.has(record.tool)) {
        try {
          before = await atlas.accessList(projectId);
        } catch (error) {
          return notRun("the access list could not be read first, so a new entry could not be named: " + error.message);
        }
      }
      const stamp = { writeId: record._id, at: now().toISOString() };
      // Recorded before it is sent: a call whose answer never arrives, or a runner that dies in it, leaves the attempt.
      if (made) {
        try {
          created.add({ ...made, ...stamp, unconfirmed: true });
        } catch (error) {
          return notRun("the record of created resources in the runner directory cannot be written (" + error.message + "), so nothing is sent");
        }
      }
      const gated = GATED_WRITE_TOOLS.has(record.tool);
      sending.add(record._id);
      const unwatched = gated ? watch(record, stamp.at, samples) : undefined;
      try {
        const outcome = await run();
        const notes = [];
        if (gated && outcome.ok) unwatch(record._id);
        if (gated && !outcome.ok) notes.push(...(await unanswered(record, made ?? samples, unwatched)));
        else if (made) notes.push(...(await confirm(record, made, stamp)));
        else if (gated) {
          try {
            remember(record);
          } catch (error) {
            notes.push("The record of created resources could not be updated (" + error.message + ").");
          }
        }
        if (before !== undefined) notes.push(await accessNote(projectId, before));
        return { ...outcome, notes };
      } finally {
        sending.delete(record._id);
      }
    },
  };
}
