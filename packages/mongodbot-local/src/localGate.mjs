import { execFile } from "node:child_process";

import { ATLAS_USER_ROLE, IMAGE_TAG, LOCAL_OFF, LOCAL_WRITE_TOOLS, STACK_PORT } from "./localScope.mjs";
import { dockerHostOf } from "./localServer.mjs";
import { maskText } from "./writeScope.mjs";

// What the write gate does for the three writes of the runner's own MongoDB MCP server (localScope.mjs holds their
// argument rules): the switch, what must be true on this machine, what the card says, and the call itself.

const CREATE = "atlas-local-create-deployment";
const DELETE = "atlas-local-delete-deployment";
const CONNECT = "atlas-connect-cluster";
const WRITE_MS = 10 * 60_000;
const INSPECT_MS = 15_000;
const REMOVE_MS = 60_000;
// Docker names an anonymous volume with 64 hex digits. The local stack's volumes, and any a person named, are not.
const ANONYMOUS_VOLUME = /^[0-9a-f]{64}$/;
// The label the installed server's library puts on a deployment, and where that image keeps its data and configuration
// (mongodb/atlas-local-lib models/labels.rs; the two volumes were seen on a real deployment).
const DEPLOYMENT_LABEL = ["mongodb-atlas-local", "container"];
const DEPLOYMENT_DATA = ["/data/configdb", "/data/db"];

// Nothing else of the environment: DOCKER_CONTEXT would send the question to another daemon than the server's.
const dockerEnv = (env) => ({ PATH: env.PATH ?? "", HOME: env.HOME ?? "", DOCKER_HOST: dockerHostOf(env) });
const said = (error, stderr) => maskText(String(stderr || error.code)).trim().slice(0, 200);

// Removes one anonymous volume. No --force: Docker keeps a volume a container still uses
// (docs.docker.com/reference/cli/docker/volume/rm).
export function dockerVolumeRemover(env = process.env) {
  const asked = dockerEnv(env);
  return (name) =>
    new Promise((resolve, reject) => {
      if (!ANONYMOUS_VOLUME.test(name)) return reject(new Error("only an anonymous volume is ever removed"));
      execFile("docker", ["volume", "rm", "--", name], { env: asked, timeout: REMOVE_MS }, (error, stdout, stderr) => (error ? reject(new Error("docker volume rm failed: " + said(error, stderr))) : resolve()));
    });
}

// The two volumes a deployment was made with, or none when the container is anything else than that.
function deploymentVolumes(found) {
  if (found.Config?.Labels?.[DEPLOYMENT_LABEL[0]] !== DEPLOYMENT_LABEL[1]) return [];
  const mounts = (found.Mounts ?? []).filter((mount) => mount.Type === "volume");
  const names = [...new Set(mounts.map((mount) => mount.Name))].sort();
  const places = mounts.map((mount) => mount.Destination).sort();
  const own = names.length === 2 && JSON.stringify(places) === JSON.stringify(DEPLOYMENT_DATA) && names.every((name) => ANONYMOUS_VOLUME.test(name));
  return own ? names : [];
}

// Resolves what Docker knows of one container, or null when it has none of that name.
export function dockerInspector(env = process.env) {
  const asked = dockerEnv(env);
  return (name) =>
    new Promise((resolve, reject) => {
      execFile("docker", ["inspect", "--type", "container", "--", name], { env: asked, timeout: INSPECT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) return /no such (container|object)/i.test(stderr) ? resolve(null) : reject(new Error("docker inspect failed: " + said(error, stderr)));
        try {
          resolve(JSON.parse(stdout)[0] ?? null);
        } catch {
          reject(new Error("docker inspect gave no answer that can be read"));
        }
      });
    });
}

const bindingsOf = (ports) => Object.values(ports ?? {}).flatMap((list) => list ?? []);

// A deployment MongoDBot may delete or connect to: Docker's container of that name, publishing no port of the local
// stack. Anything that cannot be told refuses. Resolves { id, ports, port, volumes, own } or { reason, unread? };
// `own` names the volumes a delete may remove.
export async function scratchContainer(inspect, name, protectedPorts) {
  let found;
  try {
    found = await inspect(name);
  } catch (error) {
    return { reason: "Docker could not be asked about " + name + " (" + error.message + ")", unread: true };
  }
  if (!found) return { reason: "Docker has no container named " + name };
  if (found.Name !== "/" + name) return { reason: "Docker answered about another container than " + name };
  if (found.HostConfig?.NetworkMode === "host") return { reason: name + " uses the host network, so its ports cannot be told apart from the local stack's" };
  const configured = bindingsOf(found.HostConfig?.PortBindings);
  const published = bindingsOf(found.NetworkSettings?.Ports);
  const bindings = [...configured, ...published];
  if (bindings.length === 0) return { reason: "Docker shows no published port for " + name + ", so whether it holds the local stack's cannot be told" };
  if (bindings.some((binding) => !/^\d*$/.test(binding.HostPort ?? ""))) return { reason: name + " publishes a port range, which cannot be checked" };
  const ports = [...new Set(bindings.map((binding) => Number(binding.HostPort || 0)).filter(Boolean))];
  const taken = ports.find((port) => protectedPorts.includes(port));
  if (taken !== undefined) return { reason: name + " publishes port " + taken + ", which belongs to the local stack" };
  const port = Number(found.NetworkSettings?.Ports?.["27017/tcp"]?.find((binding) => Number(binding.HostPort))?.HostPort ?? 0);
  const volumes = (found.Mounts ?? []).filter((mount) => mount.Type === "volume").map((mount) => mount.Name).sort();
  return { id: found.Id, ports, volumes, own: deploymentVolumes(found), running: found.State?.Running === true, port: port || undefined };
}

const both = (names) => names.join(" and ");
// No command is offered for these: one of them may be the local stack's.
const kept = (volumes) => "Only the container is removed. These Docker volumes stay on this machine: " + volumes.join(", ") + ". MongoDBot removes only the two volumes a scratch deployment was made with, and this is not that.";

const notRun = (reason) => ({ ok: false, notRun: true, reason, text: "Not run: " + reason });
const unread = (reason) => ({ reason, unread: true });

export function createLocalGate({ server, gated, inspect = dockerInspector(), removeVolume = dockerVolumeRemover(), protectedPorts = [STACK_PORT] }) {
  async function deployments() {
    const answer = await server.call("atlas-local-list-deployments", {});
    if (!answer.ok || !Array.isArray(answer.structured?.deployments)) throw new Error(maskText(answer.text).slice(0, 200) || "no list in the answer");
    return answer.structured.deployments;
  }

  async function inspectConnect(record) {
    if (!server.hasAtlasCredential()) return { reason: "the local server has no Atlas API credential: set MDB_LOCAL_API_CLIENT_ID and MDB_LOCAL_API_CLIENT_SECRET in secrets.env in the runner directory and restart the runner" };
    if (!gated) return { reason: "this runner cannot read the project access list, which this call may change" };
    const seen = await gated.inspect(record);
    if (seen.reason !== undefined) return seen;
    return {
      subject: seen.subject,
      highlights: [
        { label: "Creates", text: "A temporary database user with the role " + ATLAS_USER_ROLE + ", scoped to cluster " + record.arguments.clusterName + ", which Atlas removes after 4 hours (the server's default), and a connection to that cluster from a local MongoDB MCP server in read-only mode." },
        ...seen.highlights,
        { label: "Tested live", text: "Never run live by us: this call is tested against stand-ins only." },
      ],
    };
  }

  async function look(record) {
    const { tool, arguments: args } = record;
    if (!server.enabled()) return { reason: LOCAL_OFF };
    if (tool === CONNECT) return inspectConnect(record);
    const name = args.deploymentName;
    let listed;
    try {
      listed = await deployments();
    } catch (error) {
      return unread("the local deployments could not be listed: " + error.message);
    }
    const existing = listed.find((deployment) => deployment.name === name);
    if (tool === CREATE) {
      if (existing) return { reason: "a deployment named " + name + " already exists" };
      try {
        if (await inspect(name)) return { reason: "a container named " + name + " already exists" };
      } catch (error) {
        return unread("Docker could not be asked about " + name + " (" + error.message + ")");
      }
      return {
        subject: "[]",
        highlights: [
          { label: "Creates", text: "A local Atlas deployment named " + name + ": a Docker container on the machine that runs MongoDBot, image quay.io/mongodb/mongodb-atlas-local:" + IMAGE_TAG + ". " + (args.loadSampleData ? "The sample data is loaded into it." : "No sample data.") },
          { label: "Cost", text: "Nothing is created in Atlas and nothing is billed. It takes memory and disk on this machine until it is deleted." },
        ],
      };
    }
    if (!existing) return { reason: "no local deployment named " + name + " is listed" };
    const checked = await scratchContainer(inspect, name, protectedPorts);
    if (checked.reason !== undefined) return checked;
    const volumes = checked.own.length
      ? { label: "Removes data", text: "Its two Docker volumes are removed too: " + both(checked.own) + ". The data in them cannot be recovered." }
      : checked.volumes.length && { label: "Data stays", text: kept(checked.volumes) };
    return {
      subject: JSON.stringify([checked.id, ...checked.own]),
      container: checked,
      highlights: [
        { label: "Removes", text: name + " (" + existing.state + ", MongoDB " + existing.mongodbVersion + "), container " + checked.id.slice(0, 12) + ", " + (checked.ports.length ? "port " + checked.ports.join(", ") : "no port while stopped") + ". The deployment cannot be brought back." },
        ...(volumes ? [volumes] : []),
        { label: "Cost", text: "Nothing in Atlas changes." },
      ],
    };
  }

  async function send(record) {
    const { tool, arguments: args } = record;
    try {
      const answer = await server.call(tool, args, { timeoutMs: WRITE_MS });
      const id = answer.structured?.connectionId;
      if (tool === CONNECT && answer.ok && id) server.remember(id, { kind: "atlas", what: "Atlas cluster " + args.clusterName });
      return { ok: answer.ok, text: maskText(answer.text) };
    } catch (error) {
      return { ok: false, text: "The call failed: " + maskText(error.message).slice(0, 300) + ". It may or may not have run; list the deployments before proposing it again." };
    }
  }

  // The server's delete removes the container and leaves its volumes (seen with 3.4.0; its code is the same in 3.6.0).
  async function removeData(name, { id, volumes, own }, outcome) {
    if (own.length === 0) return volumes.length && outcome.ok ? [kept(volumes)] : [];
    const left = (why) => ["Its Docker volumes were left alone, because " + why + ": " + both(own) + "."];
    if (!outcome.ok) return left("the delete did not answer as done");
    try {
      if ((await inspect(name))?.Id === id) return left("Docker still shows the container");
    } catch (error) {
      return left("whether the container is gone could not be read (" + error.message + ")");
    }
    const gone = [];
    const stayed = [];
    for (const volume of own) {
      try {
        await removeVolume(volume);
        gone.push(volume);
      } catch (error) {
        stayed.push("Volume " + volume + " was not removed (" + error.message + ") and stays on this machine.");
      }
    }
    if (stayed.length === 0) return ["Its two Docker volumes were removed: " + both(gone) + "."];
    return [...(gone.length ? ["Removed volume " + gone[0] + "."] : []), ...stayed];
  }

  return {
    handles: (tool) => LOCAL_WRITE_TOOLS.has(tool),
    // Resolves { reason, unread? } to refuse, or { subject, highlights }: `subject` is what execute must find unchanged.
    inspect: look,
    // Resolves { notRun, reason } when nothing was sent, else { ok, text, notes? }.
    async execute(record, subject) {
      const seen = await look(record);
      if (seen.reason !== undefined) return notRun(seen.reason);
      if (seen.subject !== subject) return notRun("what it acts on changed since it was reviewed");
      if (record.tool === CONNECT) return gated.execute(record, subject, () => send(record));
      const outcome = await send(record);
      if (record.tool !== DELETE) return outcome;
      const notes = await removeData(record.arguments.deploymentName, seen.container, outcome);
      return notes.length ? { ...outcome, notes } : outcome;
    },
  };
}
