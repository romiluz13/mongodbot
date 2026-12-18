import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ATLAS_SERVER_TOOLS, LOCAL_DISABLED_TOOLS, LOCAL_OFF, LOCAL_READ_TOOLS, LOCAL_WRITE_TOOLS } from "./localScope.mjs";

// The runner's own MongoDB MCP server: mongodb-mcp-server as a child over stdio (newline delimited JSON-RPC, MCP
// revision 2025-06-18, which the installed server answers), off unless the owner's switch in values.json is on. The
// client declares no elicitation capability, so the server asks no confirmation of its own: the runner's gate is the
// approval.
export const LOCAL_DIR = "local-server";
const PROTOCOL = "2025-06-18";
const CALL_MS = 60_000;
const CUT_MS = 10_000;
const EXIT_MS = 5_000;
const CONNECT = "atlas-connect-cluster";
const KEPT_TOOLS = [...LOCAL_READ_TOOLS, ...LOCAL_WRITE_TOOLS];

// The most characters one line of the server's output may hold, its line end left out. The only long answer the runner reads is
// an export: the runner refuses one over 5 MiB of data (localCalls.mjs EXPORT_BYTES), and a line holds that data with each quote
// and backslash escaped once more, so at most twice its size. The installed server's own cap on the results of find and
// aggregate is 16 MiB (mongodb-mcp-server 3.4.0 README, maxBytesPerQuery). A server that writes more on one line is stopped:
// its output is its own to write.
export const MAX_LINE_CHARS = 16 * 1024 * 1024;
export const LINE_TOO_LONG = "The local MongoDB MCP server wrote more than " + MAX_LINE_CHARS / 1024 / 1024 + " MiB on one line, so the runner stopped it and every connection it held ended. Connect again and ask for less: a narrower filter, a projection, or a $match before the heavy stages.";

// Reads lines from pieces of text. Each piece is searched once, from its start, and the pieces of the line being read are
// joined once, when its line end comes: a search of everything held for each piece grows with the square of a line (266 ms at
// 16 MiB and 1.2 s at 32 MiB, measured on one Mac; other machines differ). `onTooLong` is called once for a line over `max`, and nothing more is read after it.
export function linesOf(onLine, onTooLong, max = MAX_LINE_CHARS) {
  let held = [];
  let size = 0;
  let refused = false;
  const refuse = () => {
    refused = true;
    held = [];
    onTooLong();
  };
  return (piece) => {
    let from = 0;
    while (!refused) {
      const at = piece.indexOf("\n", from);
      if (at < 0) {
        size += piece.length - from;
        if (size > max) return refuse();
        held.push(from === 0 ? piece : piece.slice(from));
        return;
      }
      if (size + at - from > max) return refuse();
      held.push(piece.slice(from, at));
      const line = held.length === 1 ? held[0] : held.join("");
      held = [];
      size = 0;
      from = at + 1;
      onLine(line);
    }
  };
}

export const serverEntry = () => path.join(path.dirname(fileURLToPath(import.meta.resolve("mongodb-mcp-server"))), "index.js");

// Every tool the installed server has, whatever its settings would register (scripts/tool-accounting.mjs).
export const installedTools = async () => (await import("mongodb-mcp-server")).AllTools.map((tool) => tool.toolName);

// The server and the runner's own port check must ask the same daemon.
export const dockerHostOf = (env) => env.DOCKER_HOST || "unix:///var/run/docker.sock";

function switchedOn(runnerDir) {
  try {
    return JSON.parse(readFileSync(path.join(runnerDir, "values.json"), "utf8"))._localServer?.enabled === true;
  } catch {
    return false;
  }
}

const textOf = (result) => (result?.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\n");

// One child of the server: `tools` is all it may list, `settings` what it gets beyond the settings every child has.
function serverProcess({ dir, tools: kept, settings, entry, enabled }) {
  const exportsDir = path.join(dir, "exports");
  let starting = null;
  let live = null;

  // Built from nothing: the runner's own secrets never reach the child.
  const childEnv = () => ({
    HOME: path.join(dir, "home"),
    MDB_MCP_DISABLED_TOOLS: [...LOCAL_DISABLED_TOOLS, ...KEPT_TOOLS.filter((name) => !kept.includes(name))].join(","),
    MDB_MCP_DISABLE_SERVER_SIDE_JS: "true",
    MDB_MCP_TELEMETRY: "disabled",
    MDB_MCP_LOGGERS: "stderr",
    MDB_MCP_LOG_PATH: path.join(dir, "logs"),
    MDB_MCP_EXPORTS_PATH: exportsDir,
    ...settings,
  });

  function open() {
    for (const name of ["home", "logs", "exports"]) mkdirSync(path.join(dir, name), { recursive: true, mode: 0o700 });
    // Its log lines can quote queries and connection strings, so they are not kept.
    const child = spawn(process.execPath, [entry ?? serverEntry()], { env: childEnv(), stdio: ["pipe", "pipe", "ignore"] });
    const waiting = new Map();
    let next = 0;
    let gone = false;
    let why = "the local MongoDB MCP server stopped";
    const session = { child, connections: new Map() };
    const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    const ended = () => {
      gone = true;
      if (live === session) live = starting = null;
      for (const { reject } of waiting.values()) reject(new Error(why));
      waiting.clear();
    };
    session.exited = new Promise((resolve) => {
      for (const event of ["exit", "error"]) {
        child.on(event, () => {
          ended();
          resolve();
        });
      }
    });
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on(
      "data",
      linesOf(
        (line) => {
          let message;
          try {
            message = JSON.parse(line);
          } catch {
            return;
          }
          if (message.method !== undefined) {
            if (message.id !== undefined) send({ id: message.id, ...(message.method === "ping" ? { result: {} } : { error: { code: -32601, message: "not supported" } }) });
            return;
          }
          const wanted = waiting.get(message.id);
          if (!wanted) return;
          waiting.delete(message.id);
          if (message.error) wanted.reject(new Error("MCP error " + message.error.code + ": " + message.error.message));
          else wanted.resolve(message.result);
        },
        () => {
          why = LINE_TOO_LONG;
          child.kill("SIGKILL");
          ended();
        }
      )
    );
    session.request = (method, params, timeoutMs = CALL_MS) =>
      new Promise((resolve, reject) => {
        if (gone) return reject(new Error("the local MongoDB MCP server stopped"));
        const id = ++next;
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error("the local MongoDB MCP server did not answer " + method + " in time"));
        }, timeoutMs);
        waiting.set(id, {
          resolve: (value) => (clearTimeout(timer), resolve(value)),
          reject: (error) => (clearTimeout(timer), reject(error)),
        });
        send({ id, method, params });
      });
    session.notify = (method) => send({ method });
    return session;
  }

  async function stop(session) {
    session.child.kill("SIGTERM");
    const timer = setTimeout(() => session.child.kill("SIGKILL"), EXIT_MS);
    await session.exited;
    clearTimeout(timer);
  }

  async function begin() {
    const session = open();
    try {
      await session.request("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "mongodbot-runner", version: "0.1.0" } });
      session.notify("notifications/initialized");
      const tools = [];
      let cursor;
      do {
        const page = await session.request("tools/list", cursor === undefined ? {} : { cursor });
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      // A server upgrade may bring tools the disabled list does not name: nothing is called on such a server.
      const unknown = tools.map((tool) => tool.name).filter((name) => !kept.includes(name));
      if (unknown.length > 0) throw new Error("the local MongoDB MCP server lists tools that are not accounted for (" + unknown.join(", ") + "), so it was stopped");
      session.tools = tools;
      live = session;
      return session;
    } catch (error) {
      await stop(session);
      throw error;
    }
  }

  function ready() {
    starting ??= begin().catch((error) => {
      starting = null;
      throw error;
    });
    return starting;
  }

  async function close() {
    const pending = starting;
    starting = live = null;
    const session = await pending?.catch(() => null);
    if (session) await stop(session);
  }

  const on = () => {
    if (!enabled()) throw new Error(LOCAL_OFF);
    return ready();
  };

  return {
    close,
    running: () => starting !== null,
    // The connections the runner opened in the running child; they end with it.
    connections: () => live?.connections ?? new Map(),
    remember: (id, info) => live?.connections.set(id, info),
    forget: (id) => live?.connections.delete(id),
    tools: async () => (await on()).tools,
    async call(name, args, timeoutMs) {
      const result = await (await on()).request("tools/call", { name, arguments: args }, timeoutMs);
      return { ok: result.isError !== true, text: textOf(result), structured: result.structuredContent, content: result.content };
    },
    async readResource(uri) {
      const result = await (await on()).request("resources/read", { uri });
      return String(result.contents?.[0]?.text ?? "");
    },
    // The server keeps an export for some minutes; the runner has its own copy, so the server's goes at once.
    removeExport(name) {
      let kept;
      try {
        kept = readdirSync(exportsDir, { recursive: true, withFileTypes: true });
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      for (const found of kept) {
        if (found.isFile() && found.name === name) unlinkSync(path.join(found.parentPath, found.name));
      }
    },
  };
}

export function createLocalServer({ runnerDir, secrets = {}, env = process.env, entry, extraEnv = {} }) {
  const dir = path.join(runnerDir, LOCAL_DIR);
  const hasAtlasCredential = Boolean(secrets.apiClientId && secrets.apiClientSecret);
  const enabled = () => switchedOn(runnerDir);
  // This machine's deployments and the owner's own connection string. It holds no Atlas API credential.
  const own = serverProcess({
    dir,
    tools: KEPT_TOOLS.filter((name) => name !== CONNECT),
    settings: {
      PATH: env.PATH ?? "",
      DOCKER_HOST: dockerHostOf(env),
      MDB_MCP_READ_ONLY: "false",
      ...(secrets.connectionString ? { MDB_MCP_CONNECTION_STRINGS: JSON.stringify({ preconfigured: secrets.connectionString }) } : {}),
      ...extraEnv,
    },
    entry,
    enabled,
  });
  // The Atlas cluster, in read-only mode so its temporary database user can only read. It is given no Docker daemon and
  // no connection string, and starts only for an approved atlas-connect-cluster.
  const atlasDir = path.join(dir, "atlas");
  const atlas = serverProcess({
    dir: atlasDir,
    tools: ATLAS_SERVER_TOOLS,
    settings: {
      PATH: env.PATH ?? "",
      DOCKER_HOST: "unix://" + path.join(atlasDir, "no-docker"),
      MDB_MCP_READ_ONLY: "true",
      ...(hasAtlasCredential ? { MDB_MCP_API_CLIENT_ID: secrets.apiClientId, MDB_MCP_API_CLIENT_SECRET: secrets.apiClientSecret } : {}),
      ...extraEnv,
    },
    entry,
    enabled,
  });
  const close = async () => void (await Promise.all([own.close(), atlas.close()]));
  const holding = (id) => (atlas.connections().has(id) ? atlas : own);

  async function listConnections(args, timeoutMs) {
    const answer = await own.call("list-connections", args, timeoutMs);
    if (!answer.ok || !atlas.running()) return answer;
    const there = await atlas.call("list-connections", args, timeoutMs);
    if (!there.ok) return there;
    return { ...answer, text: answer.text + "\n" + there.text, structured: { connections: [...(answer.structured?.connections ?? []), ...(there.structured?.connections ?? [])] } };
  }

  return {
    enabled,
    hasAtlasCredential: () => hasAtlasCredential,
    preconfigured: () => Boolean(secrets.connectionString),
    close,
    connections: () => new Map([...own.connections(), ...atlas.connections()]),
    remember: (id, info) => (info.kind === "atlas" ? atlas : own).remember(id, info),
    forget: (id) => holding(id).forget(id),
    async tools() {
      if (!enabled()) throw new Error(LOCAL_OFF);
      const listed = [...(await own.tools()), ...(hasAtlasCredential ? await atlas.tools() : [])];
      return [...new Map(listed.map((tool) => [tool.name, tool])).values()];
    },
    // Resolves { ok, text, structured, content }; throws when the server cannot be started or gives no answer.
    async call(name, args, { timeoutMs } = {}) {
      if (!enabled()) {
        await close();
        return { ok: false, text: LOCAL_OFF };
      }
      if (name === "list-connections") return listConnections(args, timeoutMs);
      return (name === CONNECT ? atlas : holding(args?.connectionId)).call(name, args, timeoutMs);
    },
    readResource: (uri, connectionId) => holding(connectionId).readResource(uri),
    // Ends the reads of one connection on the MongoDB server: its client is closed, and mongod stops what that client
    // asked. A server that will not take the close is ended instead, and with it every connection it holds.
    async cut(connectionId) {
      const side = holding(connectionId);
      const closed = await side.call("disconnect", { connectionId }, CUT_MS).catch(() => ({ ok: false }));
      if (closed.ok) {
        side.forget(connectionId);
        return { how: "closed" };
      }
      await side.close();
      return { how: "restarted" };
    },
    removeExport(name) {
      own.removeExport(name);
      atlas.removeExport(name);
    },
  };
}
