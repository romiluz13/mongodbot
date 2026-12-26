// The runner's copy of the argument rules of the nine tools behind the owner's switches: they spend money, create resources or change the cluster
// (packages/mongodbot-agent/src/gatedWrites.ts), which it applies again because it must not trust the collection the
// agent can write to. gatedScope.test.mjs holds the parity test. The switches and what exists in Atlas are gatedGate.mjs.
//
// Argument names are those of the tool catalogue; their types and defaults are those of @mongodb-js/mcp-tools-atlas
// 3.6.0. Stream stages are an allow list: a stage nobody listed may reach another system.

export const STREAM_TIERS = ["SP2", "SP5", "SP10", "SP30", "SP50"];
const SERVER_JAVASCRIPT_REASON = "server-side JavaScript ($where, $function, $accumulator and every $_internal operator) is not allowed at any depth.";
const SERVER_JAVASCRIPT_OPERATORS = ["$where", "$function", "$accumulator"];

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function usesServerJavaScript(value, depth = 0) {
  if (depth > 101) return true;
  if (Array.isArray(value)) return value.some((item) => usesServerJavaScript(item, depth + 1));
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([name, child]) => SERVER_JAVASCRIPT_OPERATORS.includes(name) || name.startsWith("$_internal") || usesServerJavaScript(child, depth + 1));
}

const INSTANCE_SIZES = ["M10", "M20", "M30", "M40", "M50", "M60", "M80"];
const PROVIDERS = ["AWS", "AZURE", "GCP"];
const VERSIONS = ["7.0", "8.0", "LATEST"];
// The built-in roles with stream processing privileges short of atlasAdmin (docs, atlas-stream-processing/privilege-actions).
const CONNECTION_ROLES = ["readAnyDatabase", "readWriteAnyDatabase"];
const NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const REGION = /^[a-zA-Z0-9_-]{1,50}$/;
const PROJECT_NAME = /^[a-zA-Z0-9\s()@&+:._',-]{1,64}$/;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const oneOf = (name, value, allowed) => typeof value === "string" && allowed.includes(value) ? undefined : `${name} must be ${allowed.join(", ")}`;
const matching = (name, value, pattern, what) => typeof value === "string" && pattern.test(value) ? undefined : `${name} must be ${what}`;
const resourceNameViolation = (name, value) => matching(name, value, NAME, "1 to 64 letters, numbers, hyphens or underscores");
const regionViolation = (name, value) => typeof value === "string" && REGION.test(value) ? undefined : `${name} is required: an Atlas region name`;
const tierViolation = (name, value) => typeof value === "string" && STREAM_TIERS.includes(value) ? undefined : `${name} is required: one of ${STREAM_TIERS.join(", ")}`;
// Sets a value the tool must have, refusing any other the proposal gave.
function fixed(args, name, value) {
  if (args[name] === undefined)
    args[name] = value;
  return args[name] === value ? undefined : `${name} may only be ${JSON.stringify(value)}: left out, it is set to that`;
}

function noAutoscaling(args) {
  args["autoscaling"] ??= { enabled: false };
  const value = args["autoscaling"];
  return isRecord(value) && Object.keys(value).length === 1 && value["enabled"] === false
    ? undefined
    : 'autoscaling may only be {"enabled":false}: a processor that scales itself can cost more than the tier approved';
}
const unused = (args, used, what) => {
  const extra = Object.keys(args).filter((key) => key !== "projectId" && !used.includes(key));
  return extra.length === 0 ? undefined : `arguments ${extra.join(", ")} are not used for ${what}`;
};
const newClusterName = (name, value, watched) => typeof value === "string" && NAME.test(value) && value !== watched
  ? undefined
  : `${name} must name a new cluster: 1 to 64 letters, numbers, hyphens or underscores, and not the watched cluster`;

function watchedClusterName(holder, watched) {
  holder["clusterName"] ??= watched;
  return holder["clusterName"] === watched ? undefined : `cluster ${String(holder["clusterName"])} is not the watched cluster ${watched}`;
}

function clusterViolation(args, scope) {
  const regions = args["regions"];
  if (args["diskSizeGB"] !== undefined)
    return "diskSizeGB may not be proposed: a larger disk costs more";
  return (newClusterName("clusterName", args["clusterName"], scope.target.clusterName) ??
    (PROVIDERS.includes(args["provider"]) ? undefined : "provider must be AWS, AZURE or GCP") ??
    (Array.isArray(regions) && regions.length === 1 && typeof regions[0] === "string" && REGION.test(regions[0]) ? undefined : "regions must list exactly one region, such as US_EAST_1") ??
    (INSTANCE_SIZES.includes(args["instanceSize"]) ? undefined : `instanceSize is required: one of ${INSTANCE_SIZES.join(", ")}`) ??
    fixed(args, "clusterType", "REPLICASET") ??
    fixed(args, "computeAutoScaling", false) ??
    fixed(args, "backup", "OFF") ??
    fixed(args, "terminationProtectionEnabled", false) ??
    fixed(args, "encryptionAtRestProvider", "NONE") ??
    (args["mongoDBVersion"] === undefined ? undefined : oneOf("mongoDBVersion", args["mongoDBVersion"], VERSIONS)));
}

function projectViolation(args) {
  return (matching("orgId", args["orgId"], OBJECT_ID, "an organization id of 24 hexadecimal characters") ??
    matching("projectName", args["projectName"], PROJECT_NAME, "1 to 64 letters, numbers, spaces and ( ) @ & + : . _ - ' ,"));
}

function sampleDataViolation(args, scope) {
  if (args["jobId"] !== undefined)
    return "jobId only reads a load's status, so it is not proposed";
  return watchedClusterName(args, scope.target.clusterName);
}
const databaseViolation = (where, database, scope) => database === scope.target.databaseName || scope.scratchDatabases.includes(database)
  ? undefined
  : `${where}: database ${String(database)} is not the watched database ${scope.target.databaseName} or a scratch database`;
// A field path or expression in a name would let each message choose where it goes (docs, sp-agg-merge, Dynamic Expressions).
const isFixedName = (value) => typeof value === "string" && value !== "" && !value.startsWith("$");
const extraKeys = (value, allowed) => Object.keys(value).filter((key) => !allowed.includes(key));
const only = (where, value, allowed) => extraKeys(value, allowed).length === 0 ? undefined : `${where} may hold only ${allowed.join(", ")}, not ${extraKeys(value, allowed).join(", ")}`;

function namespaceViolation(where, value, scope) {
  if (!isRecord(value))
    return `${where} must hold connectionName, db and coll`;
  const shape = only(where, value, ["connectionName", "db", "coll"]);
  if (shape !== undefined)
    return shape;
  const { connectionName, db, coll } = value;
  if (![db, coll].every(isFixedName))
    return `${where}: db and coll must each be a fixed name`;
  if (coll.startsWith("system."))
    return `${where}: a system collection may not be used`;
  return resourceNameViolation(`${where}.connectionName`, connectionName) ?? databaseViolation(where, db, scope);
}
const SOURCE_KEYS = ["connectionName", "db", "coll", "timeField", "config"];
const SOURCE_CONFIG_KEYS = ["startAfter", "startAtOperationTime", "fullDocument", "fullDocumentOnly", "fullDocumentBeforeChange", "maxAwaitTimeMS"];
const WINDOWS = ["$tumblingWindow", "$hoppingWindow", "$sessionWindow"];
const MIDDLE_STAGES = ["$match", "$project", "$addFields", "$set", "$unset", "$replaceRoot", "$replaceWith", "$unwind", "$redact", "$validate", "$lookup", ...WINDOWS];
const WINDOW_STAGES = ["$match", "$group", "$sort", "$limit", "$skip", "$count", "$project", "$addFields", "$set", "$unset", "$replaceRoot", "$replaceWith", "$unwind", "$lookup"];
const LOOKUP_STAGES = ["$match", "$group", "$sort", "$limit", "$skip", "$count", "$project", "$addFields", "$set", "$unset", "$replaceRoot", "$replaceWith", "$unwind"];
const namesAConnection = (value, depth = 0) => {
  if (depth > 40)
    return true;
  if (Array.isArray(value))
    return value.some((item) => namesAConnection(item, depth + 1));
  return isRecord(value) && Object.entries(value).some(([key, child]) => key === "connectionName" || namesAConnection(child, depth + 1));
};
const HIDDEN_CONNECTION = "a connectionName may appear only in $source, $merge.into and $lookup.from";

function stageName(stage) {
  if (!isRecord(stage))
    return undefined;
  const keys = Object.keys(stage);
  return keys.length === 1 ? keys[0] : undefined;
}

function sourceViolation(value, scope) {
  if (!isRecord(value))
    return "$source must be an object";
  const config = value["config"] ?? {};
  const shape = only("$source", value, SOURCE_KEYS);
  if (shape !== undefined)
    return shape;
  if (value["db"] === undefined)
    return "$source needs a db: without one it watches every database on the cluster";
  if (!isFixedName(value["db"]))
    return "$source: db must be a fixed name";
  const collections = value["coll"] === undefined ? [] : [value["coll"]].flat();
  if (value["coll"] !== undefined && (collections.length === 0 || !collections.every(isFixedName)))
    return "$source: coll must be a name or a list of names";
  if (!isRecord(config))
    return "$source.config must be an object";
  const refused = extraKeys(config, SOURCE_CONFIG_KEYS);
  if (refused.length > 0)
    return `$source: config.${refused.join(", config.")} is not allowed`;
  if (namesAConnection(value["timeField"]) || namesAConnection(config))
    return HIDDEN_CONNECTION;
  return resourceNameViolation("$source.connectionName", value["connectionName"]) ?? databaseViolation("$source", value["db"], scope);
}

function readsOwnOutput(source, into) {
  if (!isRecord(source) || !isRecord(into) || source["db"] !== into["db"])
    return false;
  return source["coll"] === undefined || [source["coll"]].flat().some((coll) => coll === into["coll"]);
}

function mergeViolation(value, source, scope) {
  if (!isRecord(value))
    return "$merge must be an object";
  const shape = only("$merge", value, ["into", "on", "whenMatched", "whenNotMatched"]);
  if (shape !== undefined)
    return shape;
  const { into, on, whenMatched, whenNotMatched } = value;
  if (on !== undefined && ![on].flat().every(isFixedName))
    return "$merge.on must name fields";
  const choice = (whenMatched === undefined ? undefined : oneOf("$merge.whenMatched", whenMatched, ["replace", "keepExisting", "merge"])) ??
    (whenNotMatched === undefined ? undefined : oneOf("$merge.whenNotMatched", whenNotMatched, ["insert", "discard"]));
  if (choice !== undefined)
    return choice;
  const place = namespaceViolation("$merge.into", into, scope);
  if (place !== undefined)
    return place;
  return readsOwnOutput(source, into) ? "$merge.into is what $source reads, so the processor would read its own output without end" : undefined;
}

function lookupViolation(value, scope) {
  if (!isRecord(value))
    return "$lookup must be an object";
  const shape = only("$lookup", value, ["from", "localField", "foreignField", "as", "let", "pipeline"]);
  if (shape !== undefined)
    return shape;
  if (namesAConnection(value["let"]))
    return HIDDEN_CONNECTION;
  const from = namespaceViolation("$lookup.from", value["from"], scope);
  if (from !== undefined || value["pipeline"] === undefined)
    return from;
  return innerViolation(value["pipeline"], LOOKUP_STAGES, "a $lookup", scope);
}

function stageViolation(name, value, scope) {
  if (name === "$lookup")
    return lookupViolation(value, scope);
  if (!WINDOWS.includes(name))
    return namesAConnection(value) ? HIDDEN_CONNECTION : undefined;
  if (!isRecord(value))
    return `${name} must be an object`;
  const { pipeline, ...settings } = value;
  return namesAConnection(settings) ? HIDDEN_CONNECTION : innerViolation(pipeline, WINDOW_STAGES, name, scope);
}

function innerViolation(pipeline, allowed, where, scope) {
  if (!Array.isArray(pipeline))
    return `${where} needs a pipeline list`;
  for (const stage of pipeline) {
    const name = stageName(stage);
    if (name === undefined)
      return `each entry of the pipeline in ${where} must be one stage object`;
    if (!allowed.includes(name))
      return `the stage ${name} is not allowed in ${where}`;
    const violation = stageViolation(name, stage[name], scope);
    if (violation !== undefined)
      return violation;
  }
  return undefined;
}

export function pipelineViolation(pipeline, scope) {
  if (!Array.isArray(pipeline))
    return "pipeline must be a list of stage objects";
  if (usesServerJavaScript(pipeline))
    return `pipeline: ${SERVER_JAVASCRIPT_REASON}`;
  const names = pipeline.map(stageName);
  if (names.some((name) => name === undefined))
    return "each entry of pipeline must be one stage object";
  if (names[0] !== "$source")
    return "the first stage must be $source";
  if (names.length < 2 || names.at(-1) !== "$merge")
    return "the last stage must be $merge into the watched cluster";
  const source = pipeline[0]["$source"];
  return (sourceViolation(source, scope) ??
    innerViolation(pipeline.slice(1, -1), MIDDLE_STAGES, "the pipeline", scope) ??
    mergeViolation(pipeline.at(-1)["$merge"], source, scope));
}

export function dlqViolation(dlq, pipeline, scope) {
  const violation = namespaceViolation("dlq", dlq, scope);
  if (violation !== undefined)
    return violation;
  const first = Array.isArray(pipeline) ? pipeline[0] : undefined;
  return isRecord(first) && readsOwnOutput(first["$source"], dlq) ? "dlq is what $source reads, so a failing message would return without end" : undefined;
}
const optionalDlq = (args, scope) => args["dlq"] === undefined ? undefined : dlqViolation(args["dlq"], args["pipeline"], scope);

function connectionConfigViolation(args, scope) {
  const given = args["connectionConfig"];
  if (!isRecord(given))
    return "connectionConfig may hold only clusterName and dbRoleToExecute";
  const config = { ...given };
  args["connectionConfig"] = config;
  // The tool passes every other key on to Atlas, clusterGroupId (another project's cluster) among them.
  const shape = only("connectionConfig", config, ["clusterName", "dbRoleToExecute"]);
  if (shape !== undefined)
    return shape;
  const role = config["dbRoleToExecute"];
  const stated = isRecord(role) && extraKeys(role, ["role", "type"]).length === 0 && role["type"] === "BUILT_IN" && CONNECTION_ROLES.includes(role["role"]);
  if (!stated)
    return `dbRoleToExecute must be stated as {"role": ${CONNECTION_ROLES.join(" or ")}, "type": "BUILT_IN"}: left out, some releases of the tool grant readWriteAnyDatabase`;
  return watchedClusterName(config, scope.target.clusterName);
}
const BUILD_ARGUMENTS = {
  workspace: ["resource", "workspaceName", "cloudProvider", "region", "tier", "includeSampleData"],
  connection: ["resource", "workspaceName", "connectionName", "connectionType", "connectionConfig"],
  processor: ["resource", "workspaceName", "processorName", "pipeline", "dlq", "processorTier", "autoStart", "autoscaling"],
};

function buildViolation(args, scope) {
  const resource = args["resource"];
  if (resource === "privatelink")
    return "a private link is billed per hour and changes the project's networking, so make it in Atlas";
  if (typeof resource !== "string" || !Object.hasOwn(BUILD_ARGUMENTS, resource))
    return "resource must be workspace, connection or processor";
  const common = unused(args, BUILD_ARGUMENTS[resource], `resource ${resource}`) ?? resourceNameViolation("workspaceName", args["workspaceName"]);
  if (common !== undefined)
    return common;
  if (resource === "workspace") {
    return (oneOf("cloudProvider", args["cloudProvider"], PROVIDERS) ??
      regionViolation("region", args["region"]) ??
      tierViolation("tier", args["tier"]) ??
      fixed(args, "includeSampleData", false));
  }
  if (resource === "connection") {
    return (resourceNameViolation("connectionName", args["connectionName"]) ??
      (args["connectionType"] === "Cluster" ? undefined : 'connectionType may only be "Cluster": any other connection reaches outside the watched cluster') ??
      connectionConfigViolation(args, scope));
  }
  args["autoStart"] ??= false;
  return (resourceNameViolation("processorName", args["processorName"]) ??
    tierViolation("processorTier", args["processorTier"]) ??
    (typeof args["autoStart"] === "boolean" ? undefined : "autoStart must be true or false") ??
    noAutoscaling(args) ??
    pipelineViolation(args["pipeline"], scope) ??
    optionalDlq(args, scope));
}
const MANAGE_ARGUMENTS = {
  "start-processor": ["action", "workspaceName", "resourceName", "tier", "autoscaling", "resumeFromCheckpoint", "startAtOperationTime"],
  "stop-processor": ["action", "workspaceName", "resourceName"],
  "modify-processor": ["action", "workspaceName", "resourceName", "pipeline", "dlq", "newName", "tier", "autoscaling"],
  "update-workspace": ["action", "workspaceName", "newTier", "newRegion"],
  "update-connection": ["action", "workspaceName", "resourceName", "connectionConfig"],
};

function manageViolation(args, scope) {
  const action = args["action"];
  if (action === "accept-peering" || action === "reject-peering")
    return "a network peering changes who can reach the project, so decide it in Atlas";
  if (typeof action !== "string" || !Object.hasOwn(MANAGE_ARGUMENTS, action))
    return `action must be ${Object.keys(MANAGE_ARGUMENTS).join(", ")}`;
  const common = unused(args, MANAGE_ARGUMENTS[action], action) ?? resourceNameViolation("workspaceName", args["workspaceName"]);
  if (common !== undefined)
    return common;
  if (action === "update-workspace") {
    if (args["newTier"] === undefined && args["newRegion"] === undefined)
      return "update-workspace needs newTier or newRegion";
    return ((args["newTier"] === undefined ? undefined : oneOf("newTier", args["newTier"], STREAM_TIERS)) ??
      (args["newRegion"] === undefined ? undefined : regionViolation("newRegion", args["newRegion"])));
  }
  const named = resourceNameViolation("resourceName", args["resourceName"]);
  if (named !== undefined || action === "stop-processor")
    return named;
  if (action === "update-connection")
    return connectionConfigViolation(args, scope);
  if (action === "start-processor") {
    args["resumeFromCheckpoint"] ??= true;
    const time = args["startAtOperationTime"];
    return (tierViolation("tier", args["tier"]) ??
      noAutoscaling(args) ??
      (typeof args["resumeFromCheckpoint"] === "boolean" ? undefined : "resumeFromCheckpoint must be true or false") ??
      (time === undefined || (typeof time === "string" && ISO_TIME.test(time)) ? undefined : "startAtOperationTime must be an ISO 8601 time"));
  }
  return (noAutoscaling(args) ??
    (args["tier"] === undefined ? undefined : oneOf("tier", args["tier"], STREAM_TIERS)) ??
    (args["newName"] === undefined ? undefined : resourceNameViolation("newName", args["newName"])) ??
    (args["pipeline"] === undefined ? undefined : pipelineViolation(args["pipeline"], scope)) ??
    optionalDlq(args, scope));
}

const PAUSE_ACTIONS = ["pause", "resume"];
const AUTOSCALING_ARGUMENTS = ["computeAutoScaling", "minInstanceSize", "maxInstanceSize"];
const UPGRADE_TIERS = ["FLEX", ...INSTANCE_SIZES];

const pauseViolation = (args, scope) => watchedClusterName(args, scope.target.clusterName) ?? oneOf("action", args["action"], PAUSE_ACTIONS);

// The tool turns compute autoscaling on by itself (to two tiers above) unless told not to, so it is always stated.
function autoscalingViolation(args) {
  if (args["targetTier"] === "FLEX") {
    return AUTOSCALING_ARGUMENTS.some((name) => args[name] !== undefined) ? `a Flex cluster has no compute autoscaling: leave ${AUTOSCALING_ARGUMENTS.join(", ")} out` : undefined;
  }
  args["computeAutoScaling"] ??= false;
  const { computeAutoScaling: on, minInstanceSize: min, maxInstanceSize: max } = args;
  if (typeof on !== "boolean")
    return "computeAutoScaling must be true or false";
  if (!on)
    return min === undefined && max === undefined ? undefined : "with compute autoscaling off, leave minInstanceSize and maxInstanceSize out";
  if (!INSTANCE_SIZES.includes(max))
    return `maxInstanceSize is required with autoscaling on: one of ${INSTANCE_SIZES.join(", ")}`;
  return min === undefined ? undefined : oneOf("minInstanceSize", min, INSTANCE_SIZES);
}

// The cluster's own provider and region are read and compared by gatedGate.mjs.
function upgradeViolation(args, scope) {
  return (watchedClusterName(args, scope.target.clusterName) ??
    (UPGRADE_TIERS.includes(args["targetTier"]) ? undefined : `targetTier is required: one of ${UPGRADE_TIERS.join(", ")}`) ??
    (args["provider"] === undefined ? undefined : oneOf("provider", args["provider"], PROVIDERS)) ??
    (args["region"] === undefined ? undefined : regionViolation("region", args["region"])) ??
    autoscalingViolation(args));
}

const TEARDOWN_RESOURCES = ["processor", "connection", "workspace"];

function teardownViolation(args) {
  const resource = args["resource"];
  if (!TEARDOWN_RESOURCES.includes(resource))
    return "resource must be processor, connection or workspace: networking is removed in Atlas";
  const used = resource === "workspace" ? ["resource", "workspaceName"] : ["resource", "workspaceName", "resourceName"];
  return (unused(args, used, `resource ${resource}`) ??
    resourceNameViolation("workspaceName", args["workspaceName"]) ??
    (resource === "workspace" ? undefined : resourceNameViolation("resourceName", args["resourceName"])));
}

const RULES = {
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

export const GATED_WRITE_TOOLS = new Set(Object.keys(RULES));

// A gated call by its tool and, where the tool does several things, which one: its action, or else its resource.
export const callKey = ({ tool, arguments: args }) => [tool, args["action"] ?? args["resource"]].filter(Boolean).join(" ");

const VARIANTS = {
  "atlas-pause-resume-cluster": PAUSE_ACTIONS,
  "atlas-streams-build": Object.keys(BUILD_ARGUMENTS),
  "atlas-streams-manage": Object.keys(MANAGE_ARGUMENTS),
  "atlas-streams-teardown": TEARDOWN_RESOURCES,
};

// The key of every call these rules allow.
export const gatedCalls = () => [...GATED_WRITE_TOOLS].flatMap((tool) => VARIANTS[tool]?.map((variant) => tool + " " + variant) ?? [tool]);

// scopeWrite for one of the nine; its caller has already refused any argument outside the catalogue entry.
export function scopeGatedWrite(scope, tool, args) {
  const { projectId, clusterName } = scope.target;
  const filled = { ...args };
  // A new project belongs to an organization, which the runner compares with the configured one.
  if (tool !== "atlas-create-project") {
    filled["projectId"] ??= projectId;
    if (filled["projectId"] !== projectId)
      return { reason: `${tool}: project ${String(filled["projectId"])} is not the watched project ${projectId}` };
  }
  const violation = RULES[tool](filled, scope);
  if (violation !== undefined)
    return { reason: `${tool}: ${violation}` };
  return { tool, arguments: filled, target: { projectId, clusterName } };
}
