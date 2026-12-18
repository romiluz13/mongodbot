// What the runner's own MongoDB MCP server (mongodb-mcp-server 3.6.0) may be asked to do, and the argument rules of its
// three writes. packages/mongodbot-agent/src/localTools.ts holds the same write rules; localScope.test.mjs holds the
// parity test. Every tool the installed server has is on exactly one list here (scripts/tool-accounting.mjs).

export const LOCAL_READ_TOOLS = ["atlas-local-connect-deployment", "atlas-local-list-deployments", "connect", "disconnect", "export", "list-connections", "mongodb-logs"];
export const LOCAL_WRITE_TOOLS = new Set(["atlas-connect-cluster", "atlas-local-create-deployment", "atlas-local-delete-deployment"]);
export const LOCAL_NEVER_RUN = new Set(["atlas-connect-cluster"]);

// atlas-connect-cluster takes its temporary database user's role from the server's settings: read-only mode gives
// readAnyDatabase, and a "connect" operation is still offered there. So it runs on a second server in that mode, which
// also serves what works on its connection. Disabling write tools by name would leave the user able to write.
// `connect` stays listed there, though the runner never sends it: disabling it by name disables every operation of the
// type "connect", atlas-connect-cluster with them.
export const ATLAS_SERVER_TOOLS = ["atlas-connect-cluster", "connect", "disconnect", "export", "list-connections", "mongodb-logs"];
export const ATLAS_USER_ROLE = "readAnyDatabase";

// The server is started with each of these disabled by name: the hosted server serves them for the watched cluster, or
// MongoDBot has not taken them up.
export const LOCAL_DISABLED_TOOLS = (
  "aggregate aggregate-db atlas-create-access-list atlas-create-cluster atlas-create-db-user atlas-create-free-cluster atlas-create-project " +
  "atlas-get-cluster-logs atlas-get-metrics atlas-get-performance-advisor atlas-get-regions atlas-inspect-access-list atlas-inspect-cluster atlas-list-access-logs atlas-list-alerts atlas-list-clusters " +
  "atlas-list-db-users atlas-list-events atlas-list-orgs atlas-list-processes atlas-list-projects atlas-load-sample-dataset atlas-pause-resume-cluster atlas-streams-build " +
  "atlas-streams-discover atlas-streams-manage atlas-streams-teardown atlas-upgrade-cluster collection-indexes collection-schema " +
  "collection-storage-size count create-collection create-index db-stats delete-many drop-collection drop-database drop-index explain find " +
  "insert-many list-collections list-databases list-knowledge-sources rename-collection search-knowledge update-many"
).split(" ");

export const SCRATCH_PREFIX = "mongodbot-scratch-";
// Lower case letters, digits and hyphens only: the name goes into a Docker API path.
const SCRATCH_NAME = /^mongodbot-scratch-[a-z0-9](?:[a-z0-9-]{0,40}[a-z0-9])?$/;
export const isScratchName = (name) => typeof name === "string" && SCRATCH_NAME.test(name);
export const SCRATCH_NAME_RULE = "deploymentName must be " + SCRATCH_PREFIX + " followed by 1 to 42 lower case letters, numbers or inner hyphens: MongoDBot touches only scratch deployments";

// The scratch deployments' image: the newest published mongodb-atlas-local release proven with a scratch deployment,
// and the one CI and the checkpoint gate run. The local stack's database is whatever the Agent Engine CLI sets.
export const IMAGE_TAG = "9.0.9";
// The local stack's own MongoDB.
export const STACK_PORT = 27117;

export const LOCAL_SWITCH = "_localServer.enabled";
export const LOCAL_OFF = "The local MongoDB MCP server is off. Its switch is " + LOCAL_SWITCH + ' in values.json in the runner directory: set "_localServer": {"enabled": true} there.';

const entry = (name, description, args, destructive) => ({ name, class: "write", description, arguments: args, annotations: { readOnlyHint: false, destructiveHint: destructive } });
// Not catalogue tools: the catalogue lists the hosted server's tools only. Argument names are the installed server's.
export const LOCAL_ENTRIES = {
  "atlas-connect-cluster": entry("atlas-connect-cluster", "Connects the runner's own MongoDB MCP server to an Atlas cluster. It creates a temporary database user that may read every database of the cluster and write none, and may add the server's IP address to the project access list.", ["clusterName", "connectionType", "projectId"], false),
  "atlas-local-create-deployment": entry("atlas-local-create-deployment", "Creates a MongoDB Atlas Local deployment, a Docker container on the owner's own machine. Nothing is created in Atlas.", ["deploymentName", "imageTag", "loadSampleData"], false),
  "atlas-local-delete-deployment": entry("atlas-local-delete-deployment", "Deletes a MongoDB Atlas Local deployment: its Docker container on the owner's own machine is removed and the deployment cannot be brought back. The two Docker volumes it was made with are removed too, with their data, once the delete answers as done and Docker no longer shows the container. All volumes stay when the container is not exactly such a deployment, when the delete does not answer as done, or when Docker still shows the container or cannot say; a volume Docker will not remove, one still in use for instance, stays too.", ["deploymentName"], true),
};

const CONNECTION_TYPES = ["standard", "private", "privateEndpoint"];

function createRules(args) {
  if (!isScratchName(args.deploymentName)) return SCRATCH_NAME_RULE;
  args.imageTag ??= IMAGE_TAG;
  if (args.imageTag !== IMAGE_TAG) return "imageTag is fixed at " + IMAGE_TAG + ", the release MongoDBot creates scratch deployments with";
  args.loadSampleData ??= false;
  if (typeof args.loadSampleData !== "boolean") return "loadSampleData must be true or false";
  return undefined;
}

const deleteRules = (args) => (isScratchName(args.deploymentName) ? undefined : SCRATCH_NAME_RULE);

function connectRules(args, scope) {
  const { projectId, clusterName } = scope.target;
  args.projectId ??= projectId;
  if (args.projectId !== projectId) return "project " + String(args.projectId) + " is not the watched project " + projectId;
  args.clusterName ??= clusterName;
  if (args.clusterName !== clusterName) return "cluster " + String(args.clusterName) + " is not the watched cluster " + clusterName;
  args.connectionType ??= "standard";
  return CONNECTION_TYPES.includes(args.connectionType) ? undefined : "connectionType must be " + CONNECTION_TYPES.join(", ");
}

const RULES = { "atlas-connect-cluster": connectRules, "atlas-local-create-deployment": createRules, "atlas-local-delete-deployment": deleteRules };

// Returns { tool, arguments, target } or { reason }.
export function scopeLocalWrite(scope, tool, args) {
  const unknown = Object.keys(args).filter((key) => !LOCAL_ENTRIES[tool].arguments.includes(key));
  if (unknown.length > 0) return { reason: tool + ": arguments " + unknown.join(", ") + " are not in the catalogue entry" };
  const filled = { ...args };
  const violation = RULES[tool](filled, scope);
  if (violation !== undefined) return { reason: tool + ": " + violation };
  const target = tool === "atlas-connect-cluster" ? { projectId: scope.target.projectId, clusterName: scope.target.clusterName } : { deploymentName: filled.deploymentName };
  return { tool, arguments: filled, target };
}
