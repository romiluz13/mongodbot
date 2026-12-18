import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { isLoopbackHttp } from "./guard.mjs";

// With the CLI's auto-update on, `dev up` and most other commands replace the binary before they run, which would
// move the CLI without the SDK pins and library band it has to move with.
// What only the runner may hold: no CLI or container started for it inherits these.
const RUNNER_ONLY = /^(ATLAS_MCP_WRITE_|ATLAS_REMOVAL_|ATLAS_SIGNAL_|TELEGRAM_|MDB_LOCAL_)/;
export const childEnv = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => !RUNNER_ONLY.test(name)));

// With its usage telemetry on, CLI 0.1.130 has the orchestration engine count runs into a folder of the home directory it
// can write, which the mount check refuses (docs/adr/0002).
export const cliEnv = (env = process.env) => ({ ...childEnv(env), AGENTENGINE_NO_UPDATE_CHECK: "1", AGENTENGINE_TELEMETRY_ENABLED: "false" });

const CHECKOUT = path.resolve(import.meta.dirname, "../../..");
const PROJECT_NAME = /^[a-z0-9][a-z0-9_-]*$/;

// The only folder the stack's containers mount (docs/adr/0002): a copy outside the checkout the host runs. The CLI names
// the compose project after the agent folder, so the copy's folder keeps the project's name, and with it the database
// volume. The two variables exist for a throwaway stack that must share nothing with the installed one.
export function stackPaths(env = process.env, { checkout = CHECKOUT } = {}) {
  const project = env.MONGODBOT_STACK_PROJECT || "mongodbot";
  if (!PROJECT_NAME.test(project)) throw new Error("MONGODBOT_STACK_PROJECT is not a compose project name: " + JSON.stringify(project));
  const home = env.HOME ?? "";
  const root = env.MONGODBOT_STACK_ROOT || path.join(home, ".local/share/mongodbot-stack");
  const agentDir = path.join(root, "agents", project);
  return { project, checkout, source: path.join(checkout, "agents", project), root, agentDir, composeDir: path.join(agentDir, ".agentengine"), oauthDir: path.join(home, ".agentengine/mcp-oauth") };
}

export const runCommand = async (command, args, options = {}) => (await promisify(execFile)(command, args, { encoding: "utf8", timeout: 30000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, ...options })).stdout;

// Only what is read here leaves docker: a container's environment holds secrets, so of it only PROJECT_ID and ORG_ID,
// the scope the agent's memory is kept under, are asked for.
const FIELDS =
  '{"id":{{json .Id}},"name":{{json .Name}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},"workingDir":{{json (index .Config.Labels "com.docker.compose.project.working_dir")}},' +
  '"State":{{json .State}},"mounts":{{json .Mounts}},"ports":{{json .NetworkSettings.Ports}},' +
  // The container's settings, which hold no environment.
  '"user":{{json .Config.User}},"host":{{json .HostConfig}},' +
  '"projectId":"{{range .Config.Env}}{{if eq (index (split . "=") 0) "PROJECT_ID"}}{{index (split . "=") 1}}{{end}}{{end}}",' +
  '"orgId":"{{range .Config.Env}}{{if eq (index (split . "=") 0) "ORG_ID"}}{{index (split . "=") 1}}{{end}}{{end}}"}';

// When a process started, so that a pid another process now has is told apart: field 22 of /proc/<pid>/stat.
export function processStart(pid) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch (error) {
    if (existsSync("/proc/self/stat")) return null;
  }
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim() || null;
  } catch {
    return null;
  }
}

// The process group a process is in: field 5 of /proc/<pid>/stat.
export function processGroup(pid) {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
  } catch (error) {
    if (existsSync("/proc/self/stat")) return null;
  }
  try {
    return Number(execFileSync("ps", ["-p", String(pid), "-o", "pgid="], { encoding: "utf8" }).trim()) || null;
  } catch {
    return null;
  }
}

// Tells one boot from the next, where start times begin again. null where the system has no such id.
export function bootId() {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return null;
  }
}

export const START_LOCK = "start.lock";

export function startHolder(paths) {
  let held;
  try {
    held = JSON.parse(readFileSync(path.join(paths.root, START_LOCK), "utf8"));
  } catch {
    return null;
  }
  return Number.isInteger(held?.pid) && held.pid > 0 && held.started && processStart(held.pid) === held.started ? held.pid : null;
}

const lines = (text) => String(text).split("\n").filter((line) => line.trim() !== "");

export async function listContainers({ project, run = runCommand, signal } = {}) {
  const options = signal ? { signal } : {};
  const ids = lines(await run("docker", ["ps", "-a", "--no-trunc", "--filter", "label=com.docker.compose.project=" + project, "--format", "{{.ID}}"], options));
  if (ids.length === 0) return [];
  return lines(await run("docker", ["inspect", "--format", FIELDS, ...ids], options)).map((line) => {
    // The whole State: docker refuses a format that names Health on a container without a healthcheck.
    const { State, host, ...found } = JSON.parse(line);
    return {
      ...found,
      name: found.name.replace(/^\//, ""),
      state: State.Status,
      startedAt: State.StartedAt ?? "",
      exitCode: State.ExitCode ?? null,
      oomKilled: State.OOMKilled === true,
      health: State.Health?.Status ?? "",
      restart: host.RestartPolicy?.Name ?? "",
      privileged: host.Privileged === true,
      capAdd: host.CapAdd ?? [],
      devices: host.Devices ?? [],
      pidMode: host.PidMode ?? "",
      networkMode: host.NetworkMode ?? "",
      securityOpt: host.SecurityOpt ?? [],
    };
  });
}

const real = (file) => {
  try {
    return realpathSync(file);
  } catch {
    return path.resolve(file);
  }
};

export const isWithin = (dir, file) => {
  const from = path.relative(real(dir), real(file));
  return from === "" || (from !== ".." && !from.startsWith(".." + path.sep) && !path.isAbsolute(from));
};

export const startedFromCopy = (container, paths) => typeof container.workingDir === "string" && real(container.workingDir) === real(paths.composeDir);

// The folder under ~/.agentengine that CLI 0.1.128 mounts as the MCP token cache: named after the root folder of the
// stack copy.
export const mcpCacheDir = (paths) => path.join(paths.oauthDir, createHash("sha256").update(real(paths.root)).digest("hex"));

// Every container of the stack and everything it may mount: the whole list, so that anything else is a reason to stop.
function inventory(paths) {
  const bind = (from, at, rw, kind = "folder") => ({ type: "bind", from, at, rw, kind, base: isWithin(paths.root, from) ? paths.root : paths.oauthDir });
  const volume = (name, at) => ({ type: "volume", from: paths.project + "_" + name, at, rw: true });
  const ui = { user: "node", mounts: [] };
  return {
    app: { user: "", mounts: [bind(paths.agentDir, "/app", true), volume("app-node-modules", "/app/node_modules"), volume("npm-cache", "/root/.npm"), bind(mcpCacheDir(paths), "/root/.agentic/mcp-oauth", true)] },
    oe: { user: "1001:1001", mounts: [bind(path.join(paths.composeDir, "oe-sandboxes"), "/etc/agentic/oe-sandboxes", false)] },
    "memory-server": { user: "app-user", mounts: [bind(path.join(paths.composeDir, "memory-config.yaml"), "/etc/agentic/memory-config/memory-config.yaml", false, "file")] },
    mongodb: { user: "mongod", mounts: [volume("mongo-config", "/data/configdb"), volume("mongo-data", "/data/db")] },
    ui,
    playground: ui,
  };
}

// Docker follows a link wherever it leads when it mounts, to a target made later too, so each part below the host's own
// folder is looked at with lstat. Nothing there at all is not a fault: the fresh copy has no such file before `dev up`.
function mountPointProblem({ base, from, kind }) {
  const parts = path.relative(base, from).split(path.sep);
  let at = base;
  for (const [index, part] of parts.entries()) {
    at = path.join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) return at + " is a link";
    const last = index === parts.length - 1;
    if (last && kind === "file") return stat.isFile() ? null : at + " is not a plain file";
    if (!stat.isDirectory()) return at + " is not a folder";
  }
  return null;
}

export function mountPointsProblem(paths) {
  for (const { mounts } of Object.values(inventory(paths))) {
    for (const mount of mounts.filter((entry) => entry.type === "bind")) {
      const problem = mountPointProblem(mount);
      if (problem) return problem;
    }
  }
  return null;
}

function containerProblem(container, listed, paths, starting) {
  const the = "the container " + container.name;
  if (!listed) return the + " is not a container of this stack";
  for (const mount of container.mounts ?? []) {
    const bound = mount.Type === "bind";
    const entry = listed.mounts.find((one) => one.type === mount.Type && one.at === mount.Destination && one.rw === (mount.RW === true) && (bound ? real(mount.Source) === real(one.from) : one.from === mount.Name));
    if (!entry) return bound ? the + " mounts " + mount.Source + ", not the stack copy " + paths.agentDir : the + " mounts the volume " + mount.Name + " at " + mount.Destination + ", which is not listed for it";
    const fault = bound ? mountPointProblem(entry) : null;
    if (fault) return the + " mounts a path where " + fault;
  }
  if (!startedFromCopy(container, paths)) return the + " was not started from the stack copy " + paths.agentDir + " (it runs from " + container.workingDir + ")";
  if (!starting && container.restart !== "no") return the + " has restart policy " + (container.restart || "unknown") + ", so docker could start it again by itself";
  if (container.privileged) return the + " is privileged";
  if (container.capAdd.length > 0) return the + " has added capabilities " + container.capAdd.join(" ");
  if (container.devices.length > 0) return the + " is given a device of the host";
  if (container.pidMode !== "") return the + " shares a PID namespace (" + container.pidMode + ")";
  if (container.networkMode !== paths.project + "_default") return the + " uses the network " + container.networkMode;
  if (container.securityOpt.length > 0) return the + " changes its security options: " + container.securityOpt.join(" ");
  if (container.user !== listed.user) return the + " runs as the user " + JSON.stringify(container.user);
  return null;
}

// Why the stack's containers cannot be trusted, or null. A container that can write the checkout can write the code the
// host runs. `starting`: a start is under way, which is still removing the restart policies and checks them itself.
export function mountProblem(containers, paths, { starting = false } = {}) {
  const listed = inventory(paths);
  for (const container of containers) {
    const problem = containerProblem(container, Object.hasOwn(listed, container.service) ? listed[container.service] : undefined, paths, starting);
    if (problem) return problem;
  }
  return null;
}

const CONTAINER_PORTS = { mongodb: ["27017/tcp", "mongodb"], ui: ["3000/tcp", "http"], playground: ["3000/tcp", "http"], "memory-server": ["8081/tcp", "http"] };

function publishedUrl(container) {
  const [port, scheme] = CONTAINER_PORTS[container.service] ?? [];
  const bound = port ? container.ports?.[port]?.[0] : undefined;
  if (!bound) return undefined;
  const host = ["", "0.0.0.0", "::"].includes(bound.HostIp) ? "127.0.0.1" : bound.HostIp;
  return scheme + "://" + host + ":" + bound.HostPort;
}

// The stack as docker reports it, in the shape of `agentengine dev status --json`. No CLI command runs in the stack copy
// while containers run: the CLI would read files there that a container can write.
export async function readStack({ paths = stackPaths(), run, signal } = {}) {
  const containers = await listContainers({ project: paths.project, run, signal });
  const services = containers.map((c) => ({ name: c.service, status: c.state + (c.health ? " (" + c.health + ")" : ""), running: c.state === "running", healthy: c.state === "running" && c.health !== "unhealthy" && c.health !== "starting", url: publishedUrl(c) }));
  const ofAgent = (field) => containers.find((c) => (c.service === "app" || c.service === "oe") && c[field])?.[field] ?? containers.find((c) => c[field])?.[field];
  const orgId = ofAgent("orgId");
  return { services, total: services.length, running: services.filter((s) => s.running).length, context: { project_id: ofAgent("projectId"), ...(orgId ? { org_id: orgId } : {}) }, problem: mountProblem(containers, paths, { starting: startHolder(paths) !== null }) };
}

// What the runner needs from the stack: the project id of its URLs (or values.json _stack.projectId), MongoDB and the playground.
const pick = (services, name) => services.find((service) => service?.name === name);
const toHttp = (url) => String(url).replace(/^(?:tcp|http|https):\/\//, "http://");

export function parseStatus(status, override = {}) {
  const services = Array.isArray(status?.services) ? status.services : [];
  const mongo = pick(services, "mongodb");
  // agentengine 0.1.126 reports the playground service as "ui"; older CLIs said "playground".
  const playground = pick(services, "playground") ?? pick(services, "ui");
  const stopped = [mongo, playground].filter((service) => !service || service.running === false);
  if (stopped.length > 0) throw new Error("the local stack is not running: start it with `pnpm run local:stack`");
  const context = status.context ?? {};
  const projectId = override.projectId ?? context.project_id ?? context.projectId ?? context.project?.id;
  if (typeof projectId !== "string" || projectId === "") throw new Error("no project id in the stack's containers; put the id from the Invoke URL in values.json as _stack.projectId");
  const mongoUri = mongo.url ? String(mongo.url).replace(/^(?!mongodb:\/\/)/, "mongodb://") : undefined;
  if (!mongoUri) throw new Error("the stack's MongoDB publishes no port");
  // dev.yaml publishes the stack's MongoDB on 27117, so a MongoDB on any other port is not this stack's.
  if (!/^mongodb:\/\/(?:[^@/?]*@)?[^/?,]+:27117(?:[/?]|$)/.test(mongoUri)) throw new Error("the stack's MongoDB is not on port 27117: set the mongodb port to 27117 in agents/mongodbot/dev.yaml");
  const withDirect = mongoUri.includes("directConnection") ? mongoUri : mongoUri + (mongoUri.includes("?") ? "&" : "/?") + "directConnection=true";
  return { projectId, mongoUri: withDirect, playgroundUrl: override.playgroundUrl ?? toHttp(playground.url ?? "http://127.0.0.1:3000") };
}

// dev.yaml does not pin the memory server's host port, so its url is read from docker each time it is needed.
export function memoryServerUrl(status) {
  const service = pick(Array.isArray(status?.services) ? status.services : [], "memory-server");
  if (!service?.url || service.running === false) return undefined;
  const url = String(service.url);
  const http = url.includes("://") ? toHttp(url) : "http://" + url;
  return isLoopbackHttp(http) ? http : undefined;
}
