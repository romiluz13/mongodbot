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

// The argument rules of the nine tools behind the owner's switches: they spend money, create resources or change the
// cluster. gatedScope.mjs in
// packages/mongodbot-local holds the same rules for the runner; its parity test keeps the two in step. What depends on
// the owner's settings (the switch, the allowed tiers, regions and organization) and on what already exists in Atlas is
// judged only by the runner, which reads it from its own directory.
//
// Argument names are those of agents/mongodbot/mcp-tools.catalogue.json; their types and defaults are those of
// @mongodb-js/mcp-tools-atlas 3.6.0. Stream stages are an allow list: a stage nobody listed may reach another system.

import { isRecord, usesServerJavaScript, SERVER_JAVASCRIPT_REASON } from "./serverJavaScript.js";
import type { ScopedWrite, WriteScope } from "./writeProposal.js";

type Args = Record<string, unknown>;

const STREAM_TIERS: readonly string[] = ["SP2", "SP5", "SP10", "SP30", "SP50"];
const INSTANCE_SIZES: readonly string[] = ["M10", "M20", "M30", "M40", "M50", "M60", "M80"];
const PROVIDERS: readonly string[] = ["AWS", "AZURE", "GCP"];
const VERSIONS: readonly string[] = ["7.0", "8.0", "LATEST"];
// The built-in roles with stream processing privileges short of atlasAdmin (docs, atlas-stream-processing/privilege-actions).
const CONNECTION_ROLES: readonly string[] = ["readAnyDatabase", "readWriteAnyDatabase"];

const NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const REGION = /^[a-zA-Z0-9_-]{1,50}$/;
const PROJECT_NAME = /^[a-zA-Z0-9\s()@&+:._',-]{1,64}$/;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

const STREAMS_SWITCH = "_gatedWrites.streams";
const STREAMS_COST = "Atlas charges per hour for each running processor, by its tier and region, plus data transfer";
const CLUSTERS_SWITCH = "_gatedWrites.clusters";
const PAUSE_ACTIONS: readonly string[] = ["pause", "resume"];
const AUTOSCALING_ARGUMENTS: readonly string[] = ["computeAutoScaling", "minInstanceSize", "maxInstanceSize"];
const SWITCHES: Readonly<Record<string, readonly [setting: string, cost: string]>> = {
  "atlas-streams-build": [STREAMS_SWITCH, STREAMS_COST],
  "atlas-streams-manage": [STREAMS_SWITCH, STREAMS_COST],
  "atlas-streams-teardown": [STREAMS_SWITCH, STREAMS_COST],
  "atlas-create-cluster": [CLUSTERS_SWITCH, "a dedicated cluster is billed for every hour it exists, and its disk grows by itself"],
  "atlas-create-free-cluster": [CLUSTERS_SWITCH, "a free cluster costs nothing, and a project may have one"],
  "atlas-load-sample-dataset": ["_gatedWrites.sampleData", "every sample database is loaded and takes storage on the watched cluster, which can raise its cost"],
  "atlas-create-project": ["_gatedWrites.projects", "the project itself costs nothing, but the write credential needs the organization role Organization Project Creator"],
  "atlas-pause-resume-cluster": ["_gatedWrites.pauseResume", "a paused cluster accepts no connections and has no compute cost, and resuming starts that cost again"],
  "atlas-upgrade-cluster": ["_gatedWrites.upgrades", "a larger tier is billed at a higher price for every hour the cluster runs"],
};

/** The tools that run only behind a switch of the owner's, and only when the owner asks. */
export const GATED_WRITE_TOOLS: ReadonlySet<string> = new Set(Object.keys(SWITCHES));

export function gatedSwitchNote(tool: string): string | undefined {
  if (!GATED_WRITE_TOOLS.has(tool)) return undefined;
  const [setting, cost] = SWITCHES[tool]!;
  return `${tool} is off unless the owner has set ${setting} in the runner's values.json. Cost: ${cost}.`;
}

const oneOf = (name: string, value: unknown, allowed: readonly string[]): string | undefined =>
  typeof value === "string" && allowed.includes(value) ? undefined : `${name} must be ${allowed.join(", ")}`;

const matching = (name: string, value: unknown, pattern: RegExp, what: string): string | undefined =>
  typeof value === "string" && pattern.test(value) ? undefined : `${name} must be ${what}`;

const resourceNameViolation = (name: string, value: unknown): string | undefined =>
  matching(name, value, NAME, "1 to 64 letters, numbers, hyphens or underscores");

const regionViolation = (name: string, value: unknown): string | undefined =>
  typeof value === "string" && REGION.test(value) ? undefined : `${name} is required: an Atlas region name`;

const tierViolation = (name: string, value: unknown): string | undefined =>
  typeof value === "string" && STREAM_TIERS.includes(value) ? undefined : `${name} is required: one of ${STREAM_TIERS.join(", ")}`;

/** Sets a value the tool must have, refusing any other the proposal gave. */
function fixed(args: Args, name: string, value: string | boolean): string | undefined {
  if (args[name] === undefined) args[name] = value;
  return args[name] === value ? undefined : `${name} may only be ${JSON.stringify(value)}: left out, it is set to that`;
}

function noAutoscaling(args: Args): string | undefined {
  args["autoscaling"] ??= { enabled: false };
  const value = args["autoscaling"];
  return isRecord(value) && Object.keys(value).length === 1 && value["enabled"] === false
    ? undefined
    : 'autoscaling may only be {"enabled":false}: a processor that scales itself can cost more than the tier approved';
}

const unused = (args: Args, used: readonly string[], what: string): string | undefined => {
  const extra = Object.keys(args).filter((key) => key !== "projectId" && !used.includes(key));
  return extra.length === 0 ? undefined : `arguments ${extra.join(", ")} are not used for ${what}`;
};

const newClusterName = (name: string, value: unknown, watched: string): string | undefined =>
  typeof value === "string" && NAME.test(value) && value !== watched
    ? undefined
    : `${name} must name a new cluster: 1 to 64 letters, numbers, hyphens or underscores, and not the watched cluster`;

function watchedClusterName(holder: Args, watched: string): string | undefined {
  holder["clusterName"] ??= watched;
  return holder["clusterName"] === watched ? undefined : `cluster ${String(holder["clusterName"])} is not the watched cluster ${watched}`;
}

function clusterViolation(args: Args, scope: WriteScope): string | undefined {
  const regions = args["regions"];
  if (args["diskSizeGB"] !== undefined) return "diskSizeGB may not be proposed: a larger disk costs more";
  return (
    newClusterName("clusterName", args["clusterName"], scope.target.clusterName) ??
    (PROVIDERS.includes(args["provider"] as string) ? undefined : "provider must be AWS, AZURE or GCP") ??
    (Array.isArray(regions) && regions.length === 1 && typeof regions[0] === "string" && REGION.test(regions[0]) ? undefined : "regions must list exactly one region, such as US_EAST_1") ??
    (INSTANCE_SIZES.includes(args["instanceSize"] as string) ? undefined : `instanceSize is required: one of ${INSTANCE_SIZES.join(", ")}`) ??
    fixed(args, "clusterType", "REPLICASET") ??
    fixed(args, "computeAutoScaling", false) ??
    fixed(args, "backup", "OFF") ??
    fixed(args, "terminationProtectionEnabled", false) ??
    fixed(args, "encryptionAtRestProvider", "NONE") ??
    (args["mongoDBVersion"] === undefined ? undefined : oneOf("mongoDBVersion", args["mongoDBVersion"], VERSIONS))
  );
}

function projectViolation(args: Args): string | undefined {
  return (
    matching("orgId", args["orgId"], OBJECT_ID, "an organization id of 24 hexadecimal characters") ??
    matching("projectName", args["projectName"], PROJECT_NAME, "1 to 64 letters, numbers, spaces and ( ) @ & + : . _ - ' ,")
  );
}

function sampleDataViolation(args: Args, scope: WriteScope): string | undefined {
  if (args["jobId"] !== undefined) return "jobId only reads a load's status, so it is not proposed";
  return watchedClusterName(args, scope.target.clusterName);
}

const databaseViolation = (where: string, database: unknown, scope: WriteScope): string | undefined =>
  database === scope.target.databaseName || scope.scratchDatabases.includes(database as string)
    ? undefined
    : `${where}: database ${String(database)} is not the watched database ${scope.target.databaseName} or a scratch database`;

// A field path or expression in a name would let each message choose where it goes (docs, sp-agg-merge, Dynamic Expressions).
const isFixedName = (value: unknown): value is string => typeof value === "string" && value !== "" && !value.startsWith("$");

const extraKeys = (value: Args, allowed: readonly string[]): string[] => Object.keys(value).filter((key) => !allowed.includes(key));

const only = (where: string, value: Args, allowed: readonly string[]): string | undefined =>
  extraKeys(value, allowed).length === 0 ? undefined : `${where} may hold only ${allowed.join(", ")}, not ${extraKeys(value, allowed).join(", ")}`;

function namespaceViolation(where: string, value: unknown, scope: WriteScope): string | undefined {
  if (!isRecord(value)) return `${where} must hold connectionName, db and coll`;
  const shape = only(where, value, ["connectionName", "db", "coll"]);
  if (shape !== undefined) return shape;
  const { connectionName, db, coll } = value;
  if (![db, coll].every(isFixedName)) return `${where}: db and coll must each be a fixed name`;
  if ((coll as string).startsWith("system.")) return `${where}: a system collection may not be used`;
  return resourceNameViolation(`${where}.connectionName`, connectionName) ?? databaseViolation(where, db, scope);
}

const SOURCE_KEYS: readonly string[] = ["connectionName", "db", "coll", "timeField", "config"];
const SOURCE_CONFIG_KEYS: readonly string[] = ["startAfter", "startAtOperationTime", "fullDocument", "fullDocumentOnly", "fullDocumentBeforeChange", "maxAwaitTimeMS"];
const WINDOWS: readonly string[] = ["$tumblingWindow", "$hoppingWindow", "$sessionWindow"];
const MIDDLE_STAGES: readonly string[] = ["$match", "$project", "$addFields", "$set", "$unset", "$replaceRoot", "$replaceWith", "$unwind", "$redact", "$validate", "$lookup", ...WINDOWS];
const WINDOW_STAGES: readonly string[] = ["$match", "$group", "$sort", "$limit", "$skip", "$count", "$project", "$addFields", "$set", "$unset", "$replaceRoot", "$replaceWith", "$unwind", "$lookup"];
const LOOKUP_STAGES: readonly string[] = ["$match", "$group", "$sort", "$limit", "$skip", "$count", "$project", "$addFields", "$set", "$unset", "$replaceRoot", "$replaceWith", "$unwind"];

const namesAConnection = (value: unknown, depth = 0): boolean => {
  if (depth > 40) return true;
  if (Array.isArray(value)) return value.some((item) => namesAConnection(item, depth + 1));
  return isRecord(value) && Object.entries(value).some(([key, child]) => key === "connectionName" || namesAConnection(child, depth + 1));
};

const HIDDEN_CONNECTION = "a connectionName may appear only in $source, $merge.into and $lookup.from";

function stageName(stage: unknown): string | undefined {
  if (!isRecord(stage)) return undefined;
  const keys = Object.keys(stage);
  return keys.length === 1 ? keys[0] : undefined;
}

function sourceViolation(value: unknown, scope: WriteScope): string | undefined {
  if (!isRecord(value)) return "$source must be an object";
  const config = value["config"] ?? {};
  const shape = only("$source", value, SOURCE_KEYS);
  if (shape !== undefined) return shape;
  if (value["db"] === undefined) return "$source needs a db: without one it watches every database on the cluster";
  if (!isFixedName(value["db"])) return "$source: db must be a fixed name";
  const collections = value["coll"] === undefined ? [] : [value["coll"]].flat();
  if (value["coll"] !== undefined && (collections.length === 0 || !collections.every(isFixedName))) return "$source: coll must be a name or a list of names";
  if (!isRecord(config)) return "$source.config must be an object";
  const refused = extraKeys(config, SOURCE_CONFIG_KEYS);
  if (refused.length > 0) return `$source: config.${refused.join(", config.")} is not allowed`;
  if (namesAConnection(value["timeField"]) || namesAConnection(config)) return HIDDEN_CONNECTION;
  return resourceNameViolation("$source.connectionName", value["connectionName"]) ?? databaseViolation("$source", value["db"], scope);
}

function readsOwnOutput(source: unknown, into: unknown): boolean {
  if (!isRecord(source) || !isRecord(into) || source["db"] !== into["db"]) return false;
  return source["coll"] === undefined || [source["coll"]].flat().some((coll) => coll === into["coll"]);
}

function mergeViolation(value: unknown, source: unknown, scope: WriteScope): string | undefined {
  if (!isRecord(value)) return "$merge must be an object";
  const shape = only("$merge", value, ["into", "on", "whenMatched", "whenNotMatched"]);
  if (shape !== undefined) return shape;
  const { into, on, whenMatched, whenNotMatched } = value;
  if (on !== undefined && ![on].flat().every(isFixedName)) return "$merge.on must name fields";
  const choice =
    (whenMatched === undefined ? undefined : oneOf("$merge.whenMatched", whenMatched, ["replace", "keepExisting", "merge"])) ??
    (whenNotMatched === undefined ? undefined : oneOf("$merge.whenNotMatched", whenNotMatched, ["insert", "discard"]));
  if (choice !== undefined) return choice;
  const place = namespaceViolation("$merge.into", into, scope);
  if (place !== undefined) return place;
  return readsOwnOutput(source, into) ? "$merge.into is what $source reads, so the processor would read its own output without end" : undefined;
}

function lookupViolation(value: unknown, scope: WriteScope): string | undefined {
  if (!isRecord(value)) return "$lookup must be an object";
  const shape = only("$lookup", value, ["from", "localField", "foreignField", "as", "let", "pipeline"]);
  if (shape !== undefined) return shape;
  if (namesAConnection(value["let"])) return HIDDEN_CONNECTION;
  const from = namespaceViolation("$lookup.from", value["from"], scope);
  if (from !== undefined || value["pipeline"] === undefined) return from;
  return innerViolation(value["pipeline"], LOOKUP_STAGES, "a $lookup", scope);
}

function stageViolation(name: string, value: unknown, scope: WriteScope): string | undefined {
  if (name === "$lookup") return lookupViolation(value, scope);
  if (!WINDOWS.includes(name)) return namesAConnection(value) ? HIDDEN_CONNECTION : undefined;
  if (!isRecord(value)) return `${name} must be an object`;
  const { pipeline, ...settings } = value;
  return namesAConnection(settings) ? HIDDEN_CONNECTION : innerViolation(pipeline, WINDOW_STAGES, name, scope);
}

function innerViolation(pipeline: unknown, allowed: readonly string[], where: string, scope: WriteScope): string | undefined {
  if (!Array.isArray(pipeline)) return `${where} needs a pipeline list`;
  for (const stage of pipeline) {
    const name = stageName(stage);
    if (name === undefined) return `each entry of the pipeline in ${where} must be one stage object`;
    if (!allowed.includes(name)) return `the stage ${name} is not allowed in ${where}`;
    const violation = stageViolation(name, (stage as Args)[name], scope);
    if (violation !== undefined) return violation;
  }
  return undefined;
}

function pipelineViolation(pipeline: unknown, scope: WriteScope): string | undefined {
  if (!Array.isArray(pipeline)) return "pipeline must be a list of stage objects";
  if (usesServerJavaScript(pipeline, 101)) return `pipeline: ${SERVER_JAVASCRIPT_REASON}`;
  const names = pipeline.map(stageName);
  if (names.some((name) => name === undefined)) return "each entry of pipeline must be one stage object";
  if (names[0] !== "$source") return "the first stage must be $source";
  if (names.length < 2 || names.at(-1) !== "$merge") return "the last stage must be $merge into the watched cluster";
  const source = (pipeline[0] as Args)["$source"];
  return (
    sourceViolation(source, scope) ??
    innerViolation(pipeline.slice(1, -1), MIDDLE_STAGES, "the pipeline", scope) ??
    mergeViolation((pipeline.at(-1) as Args)["$merge"], source, scope)
  );
}

function dlqViolation(dlq: unknown, pipeline: unknown, scope: WriteScope): string | undefined {
  const violation = namespaceViolation("dlq", dlq, scope);
  if (violation !== undefined) return violation;
  const first = Array.isArray(pipeline) ? (pipeline[0] as unknown) : undefined;
  return isRecord(first) && readsOwnOutput(first["$source"], dlq) ? "dlq is what $source reads, so a failing message would return without end" : undefined;
}

const optionalDlq = (args: Args, scope: WriteScope): string | undefined =>
  args["dlq"] === undefined ? undefined : dlqViolation(args["dlq"], args["pipeline"], scope);

function connectionConfigViolation(args: Args, scope: WriteScope): string | undefined {
  const given = args["connectionConfig"];
  if (!isRecord(given)) return "connectionConfig may hold only clusterName and dbRoleToExecute";
  const config: Args = { ...given };
  args["connectionConfig"] = config;
  // The tool passes every other key on to Atlas, clusterGroupId (another project's cluster) among them.
  const shape = only("connectionConfig", config, ["clusterName", "dbRoleToExecute"]);
  if (shape !== undefined) return shape;
  const role = config["dbRoleToExecute"];
  const stated = isRecord(role) && extraKeys(role, ["role", "type"]).length === 0 && role["type"] === "BUILT_IN" && CONNECTION_ROLES.includes(role["role"] as string);
  if (!stated) return `dbRoleToExecute must be stated as {"role": ${CONNECTION_ROLES.join(" or ")}, "type": "BUILT_IN"}: left out, some releases of the tool grant readWriteAnyDatabase`;
  return watchedClusterName(config, scope.target.clusterName);
}

const BUILD_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  workspace: ["resource", "workspaceName", "cloudProvider", "region", "tier", "includeSampleData"],
  connection: ["resource", "workspaceName", "connectionName", "connectionType", "connectionConfig"],
  processor: ["resource", "workspaceName", "processorName", "pipeline", "dlq", "processorTier", "autoStart", "autoscaling"],
};

function buildViolation(args: Args, scope: WriteScope): string | undefined {
  const resource = args["resource"];
  if (resource === "privatelink") return "a private link is billed per hour and changes the project's networking, so make it in Atlas";
  if (typeof resource !== "string" || !Object.hasOwn(BUILD_ARGUMENTS, resource)) return "resource must be workspace, connection or processor";
  const common = unused(args, BUILD_ARGUMENTS[resource]!, `resource ${resource}`) ?? resourceNameViolation("workspaceName", args["workspaceName"]);
  if (common !== undefined) return common;
  if (resource === "workspace") {
    return (
      oneOf("cloudProvider", args["cloudProvider"], PROVIDERS) ??
      regionViolation("region", args["region"]) ??
      tierViolation("tier", args["tier"]) ??
      fixed(args, "includeSampleData", false)
    );
  }
  if (resource === "connection") {
    return (
      resourceNameViolation("connectionName", args["connectionName"]) ??
      (args["connectionType"] === "Cluster" ? undefined : 'connectionType may only be "Cluster": any other connection reaches outside the watched cluster') ??
      connectionConfigViolation(args, scope)
    );
  }
  args["autoStart"] ??= false;
  return (
    resourceNameViolation("processorName", args["processorName"]) ??
    tierViolation("processorTier", args["processorTier"]) ??
    (typeof args["autoStart"] === "boolean" ? undefined : "autoStart must be true or false") ??
    noAutoscaling(args) ??
    pipelineViolation(args["pipeline"], scope) ??
    optionalDlq(args, scope)
  );
}

const MANAGE_ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  "start-processor": ["action", "workspaceName", "resourceName", "tier", "autoscaling", "resumeFromCheckpoint", "startAtOperationTime"],
  "stop-processor": ["action", "workspaceName", "resourceName"],
  "modify-processor": ["action", "workspaceName", "resourceName", "pipeline", "dlq", "newName", "tier", "autoscaling"],
  "update-workspace": ["action", "workspaceName", "newTier", "newRegion"],
  "update-connection": ["action", "workspaceName", "resourceName", "connectionConfig"],
};

function manageViolation(args: Args, scope: WriteScope): string | undefined {
  const action = args["action"];
  if (action === "accept-peering" || action === "reject-peering") return "a network peering changes who can reach the project, so decide it in Atlas";
  if (typeof action !== "string" || !Object.hasOwn(MANAGE_ARGUMENTS, action)) return `action must be ${Object.keys(MANAGE_ARGUMENTS).join(", ")}`;
  const common = unused(args, MANAGE_ARGUMENTS[action]!, action) ?? resourceNameViolation("workspaceName", args["workspaceName"]);
  if (common !== undefined) return common;
  if (action === "update-workspace") {
    if (args["newTier"] === undefined && args["newRegion"] === undefined) return "update-workspace needs newTier or newRegion";
    return (
      (args["newTier"] === undefined ? undefined : oneOf("newTier", args["newTier"], STREAM_TIERS)) ??
      (args["newRegion"] === undefined ? undefined : regionViolation("newRegion", args["newRegion"]))
    );
  }
  const named = resourceNameViolation("resourceName", args["resourceName"]);
  if (named !== undefined || action === "stop-processor") return named;
  if (action === "update-connection") return connectionConfigViolation(args, scope);
  if (action === "start-processor") {
    args["resumeFromCheckpoint"] ??= true;
    const time = args["startAtOperationTime"];
    return (
      tierViolation("tier", args["tier"]) ??
      noAutoscaling(args) ??
      (typeof args["resumeFromCheckpoint"] === "boolean" ? undefined : "resumeFromCheckpoint must be true or false") ??
      (time === undefined || (typeof time === "string" && ISO_TIME.test(time)) ? undefined : "startAtOperationTime must be an ISO 8601 time")
    );
  }
  return (
    noAutoscaling(args) ??
    (args["tier"] === undefined ? undefined : oneOf("tier", args["tier"], STREAM_TIERS)) ??
    (args["newName"] === undefined ? undefined : resourceNameViolation("newName", args["newName"])) ??
    (args["pipeline"] === undefined ? undefined : pipelineViolation(args["pipeline"], scope)) ??
    optionalDlq(args, scope)
  );
}

function teardownViolation(args: Args): string | undefined {
  const resource = args["resource"];
  if (resource !== "processor" && resource !== "connection" && resource !== "workspace") return "resource must be processor, connection or workspace: networking is removed in Atlas";
  const used = resource === "workspace" ? ["resource", "workspaceName"] : ["resource", "workspaceName", "resourceName"];
  return (
    unused(args, used, `resource ${resource}`) ??
    resourceNameViolation("workspaceName", args["workspaceName"]) ??
    (resource === "workspace" ? undefined : resourceNameViolation("resourceName", args["resourceName"]))
  );
}

const UPGRADE_TIERS: readonly string[] = ["FLEX", ...INSTANCE_SIZES];

const pauseViolation = (args: Args, scope: WriteScope): string | undefined =>
  watchedClusterName(args, scope.target.clusterName) ?? oneOf("action", args["action"], PAUSE_ACTIONS);

// The tool turns compute autoscaling on by itself (to two tiers above) unless told not to, so it is always stated.
function autoscalingViolation(args: Args): string | undefined {
  if (args["targetTier"] === "FLEX") {
    return AUTOSCALING_ARGUMENTS.some((name) => args[name] !== undefined) ? `a Flex cluster has no compute autoscaling: leave ${AUTOSCALING_ARGUMENTS.join(", ")} out` : undefined;
  }
  args["computeAutoScaling"] ??= false;
  const { computeAutoScaling: on, minInstanceSize: min, maxInstanceSize: max } = args;
  if (typeof on !== "boolean") return "computeAutoScaling must be true or false";
  if (!on) return min === undefined && max === undefined ? undefined : "with compute autoscaling off, leave minInstanceSize and maxInstanceSize out";
  if (!INSTANCE_SIZES.includes(max as string)) return `maxInstanceSize is required with autoscaling on: one of ${INSTANCE_SIZES.join(", ")}`;
  return min === undefined ? undefined : oneOf("minInstanceSize", min, INSTANCE_SIZES);
}

// The cluster's own provider and region are read and compared by the runner.
function upgradeViolation(args: Args, scope: WriteScope): string | undefined {
  return (
    watchedClusterName(args, scope.target.clusterName) ??
    (UPGRADE_TIERS.includes(args["targetTier"] as string) ? undefined : `targetTier is required: one of ${UPGRADE_TIERS.join(", ")}`) ??
    (args["provider"] === undefined ? undefined : oneOf("provider", args["provider"], PROVIDERS)) ??
    (args["region"] === undefined ? undefined : regionViolation("region", args["region"])) ??
    autoscalingViolation(args)
  );
}

const RULES: Readonly<Record<string, (args: Args, scope: WriteScope) => string | undefined>> = {
  "atlas-create-cluster": clusterViolation,
  "atlas-create-free-cluster": (args, scope) => newClusterName("name", args["name"], scope.target.clusterName) ?? regionViolation("region", args["region"]),
  "atlas-create-project": projectViolation,
  "atlas-load-sample-dataset": sampleDataViolation,
  "atlas-pause-resume-cluster": pauseViolation,
  "atlas-upgrade-cluster": upgradeViolation,
  "atlas-streams-build": buildViolation,
  "atlas-streams-manage": manageViolation,
  "atlas-streams-teardown": teardownViolation,
};

/** scopeWrite for one of the nine; its caller has already refused any argument outside the catalogue entry. */
export function scopeGatedWrite(scope: WriteScope, tool: string, args: Record<string, unknown>): ScopedWrite | { reason: string } {
  const { projectId, clusterName } = scope.target;
  const filled: Args = { ...args };
  // A new project belongs to an organization, which the runner compares with the configured one.
  if (tool !== "atlas-create-project") {
    filled["projectId"] ??= projectId;
    if (filled["projectId"] !== projectId) return { reason: `${tool}: project ${String(filled["projectId"])} is not the watched project ${projectId}` };
  }
  const violation = RULES[tool]!(filled, scope);
  if (violation !== undefined) return { reason: `${tool}: ${violation}` };
  return { tool, arguments: filled, target: { projectId, clusterName } };
}
