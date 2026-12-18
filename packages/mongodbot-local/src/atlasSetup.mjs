// Makes the two Atlas sign-ins MongoDBot needs with the owner's Atlas CLI session: a read-only MCP configuration for the
// agent and a read-only service account for the scheduled checks. It reuses what a stopped run left, adds no grant
// twice, and hands each secret to `save` as soon as Atlas has shown it, which it does once.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const AGENT = { name: "mongodbot-read", roles: ["GROUP_DATA_ACCESS_READ_ONLY"] };
// Project Owner "inherits the permissions of all other project roles" (mongodb.com/docs/atlas/reference/user-roles).
// Only the runner holds it, and it uses it for a change the owner has approved.
const WRITER = { name: "mongodbot-write", roles: ["GROUP_OWNER"] };
const READER = { name: "mongodbot-checks", roles: ["GROUP_READ_ONLY", "GROUP_OBSERVABILITY_VIEWER", "GROUP_CLUSTER_LOG_VIEWER"] };
// Atlas caps a service account's secret at a year and the project may cap it lower; 90 days is what the docs use.
const SECRET_HOURS = 2160;

export function atlasPlan({ groupId, writer = false }) {
  return [
    "In Atlas project " + groupId + ", with your Atlas CLI sign-in, setup will:",
    "- create the MCP configuration " + AGENT.name + " for the agent, role " + AGENT.roles.join(", ") + " (it cannot write)",
    ...(writer ? ["- create the MCP configuration " + WRITER.name + ", role " + WRITER.roles.join(", ") + " (full control of the project). The agent never holds it: the runner uses it for one change at a time, after you tap Approve on it"] : []),
    "- create the service account " + READER.name + " for the scheduled checks, roles " + READER.roles.join(", "),
    "- give each a secret that expires in 90 days, stored only on this computer",
    "- add this computer's address to the access list of a sign-in only when Atlas turns this computer away. To limit where the sign-ins work, add an access list to each in Atlas",
  ];
}

// Runs one `atlas api` operation. An answer is never printed: it can hold a secret.
function atlasCall({ groupId, run, profile, dir }, group, operation, flags = [], body) {
  const args = ["api", group, operation, "--groupId", groupId, ...flags];
  if (body !== undefined) {
    const file = path.join(dir, "body.json");
    writeFileSync(file, JSON.stringify(body), { mode: 0o600 });
    args.push("--file", file);
  }
  if (profile) args.push("-P", profile);
  args.push("-o", "json");
  const done = run("atlas", args);
  if (done.status !== 0) {
    const why = String(done.stderr).replace(/mdb_sa_sk_[\w-]+|Bearer\s+\S+|[\w-]{32,}/g, "***").trim().slice(0, 300);
    throw new Error("atlas " + operation + " failed: " + why + (/403|forbidden|unauthorized|401/i.test(why) ? "\n" + handOff(groupId) : ""));
  }
  try {
    return JSON.parse(done.stdout || "{}");
  } catch {
    throw new Error("atlas " + operation + " answered something that is not JSON");
  }
}

function withDir(work) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mongodbot-atlas-"));
  try {
    return work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PAGE = ["--itemsPerPage", "500"];
const READ_ONLY_ROLES = ["GROUP_DATA_ACCESS_READ_ONLY", "GROUP_READ_ONLY", "GROUP_OBSERVABILITY_VIEWER"];

// What Atlas records the agent's sign-in may do. An id that differs from the writer's proves nothing about its roles.
export function agentGrants({ groupId, clientId, run, profile }) {
  let config;
  try {
    config = withDir((dir) => atlasCall({ groupId, run, profile, dir }, "remoteMcpConfigurations", "listGroupMcpConfigs", PAGE)).results?.find((entry) => entry.clientId === clientId);
  } catch (error) {
    return { state: "unknown", why: error.message.split("\n")[0] };
  }
  if (!config) return { state: "unknown", why: "this project lists no MCP configuration with the agent's client id" };
  const roles = config.roles ?? [];
  if (roles.length > 0 && roles.every((role) => READ_ONLY_ROLES.includes(role))) return { state: "read-only" };
  return { state: "writes", why: "the agent's sign-in can change data (roles " + (roles.join(", ") || "none listed") + ")" };
}

// Adds this computer's address, as Atlas named it, to the access list of one sign-in.
export function allowAddress({ groupId, who, clientId, address, run, profile }) {
  withDir((dir) => {
    const at = { groupId, run, profile, dir };
    if (who === "reader") return atlasCall(at, "serviceAccounts", "createAccessList", ["--clientId", clientId], [{ ipAddress: address }]);
    const config = atlasCall(at, "remoteMcpConfigurations", "listGroupMcpConfigs", PAGE).results?.find((entry) => entry.clientId === clientId);
    if (!config) throw new Error("this project has no MCP configuration with that client id, so its access list cannot be changed from here");
    return atlasCall(at, "remoteMcpConfigurations", "updateGroupMcpConfig", ["--mcpConfigId", config.mcpConfigId], { ipAccessList: [...(config.ipAccessList ?? []), { ipAddress: address }] });
  });
}

const handOff = (groupId) =>
  "Creating them needs the Project Owner role. Ask an owner of project " + groupId + " to make the MCP configuration " + AGENT.name + " (role " + AGENT.roles.join(", ") +
  ") and the service account " + READER.name + " (roles " + READER.roles.join(", ") + "), add this computer's address to both access lists, and give you each client id and secret. Then run setup again and paste them.";

export async function provisionAtlas({ groupId, have, run, writer = false, save, profile }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mongodbot-atlas-"));
  const mcp = (operation, flags, body) => atlasCall({ groupId, run, profile, dir }, "remoteMcpConfigurations", operation, flags, body);
  const accounts = (operation, flags, body) => atlasCall({ groupId, run, profile, dir }, "serviceAccounts", operation, flags, body);
  // A configuration of this name is reused only if its roles are what it is for.
  const configure = (who, wanted, fits, unfit) => {
    let config = mcp("listGroupMcpConfigs", PAGE).results?.find((entry) => entry.mcpConfigName === wanted.name);
    if (config && !fits(config.roles)) throw new Error("the MCP configuration " + wanted.name + " exists with the roles " + config.roles.join(", ") + ", " + unfit + ": rename or delete it in Atlas, then run it again");
    config ??= mcp("createGroupMcpConfig", [], { mcpConfigName: wanted.name, roles: wanted.roles });
    const { secret } = mcp("createGroupMcpSecret", ["--mcpConfigId", config.mcpConfigId], { secretExpiresAfterHours: SECRET_HOURS });
    save(who, { clientId: config.clientId, secret });
  };

  try {
    if (!have.agent) configure("agent", AGENT, (roles) => roles.every((role) => AGENT.roles.includes(role)), "which can do more than read");
    if (!have.reader) {
      const found = accounts("listGroupServiceAccounts", PAGE).results?.find((entry) => entry.name === READER.name);
      let pair;
      if (found) {
        const roles = found.roles ?? [];
        if (roles.length !== READER.roles.length || !READER.roles.every((role) => roles.includes(role))) throw new Error("the service account " + READER.name + " exists with the roles " + (roles.join(", ") || "none") + " and not exactly " + READER.roles.join(", ") + ": rename or delete it in Atlas, then run it again");
        pair = { clientId: found.clientId, secret: accounts("createGroupSecret", ["--clientId", found.clientId], { secretExpiresAfterHours: SECRET_HOURS }).secret };
      } else {
        const made = accounts("createGroupServiceAccount", [], { name: READER.name, description: "MongoDBot scheduled checks", roles: READER.roles, secretExpiresAfterHours: SECRET_HOURS });
        pair = { clientId: made.clientId, secret: made.secrets[0].secret };
      }
      save("reader", pair);
    }
    if (writer && !have.writer) configure("writer", WRITER, (roles) => WRITER.roles.every((role) => roles.includes(role)), "which is not full control");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
