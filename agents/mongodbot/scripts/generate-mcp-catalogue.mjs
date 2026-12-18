// Regenerates mcp-tools.catalogue.json from the remote MongoDB MCP server's live
// tools/list, using the agent's own credential:
//
//   node --env-file=.env scripts/generate-mcp-catalogue.mjs [--out <path>|-] [--raw]
//   node scripts/generate-mcp-catalogue.mjs --from <raw.json>    (offline, from a saved --raw list)
//
// It makes an OAuth token request and MCP 2026-07-28 tools/list (one request per
// page, no handshake) and nothing else. It never calls a tool and never prints a
// credential value.
// --raw prints the server's list unclassified (name, description, annotations,
// inputSchema) instead of the catalogue. Unless --out is "-", a run also rewrites
// allowed_tools in agent.yaml and agent.canary.yaml to the read-class tool names,
// less the two knowledge tools the agent serves itself.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const agentDir = new URL("../", import.meta.url);

const PROTOCOL = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL,
  "io.modelcontextprotocol/clientInfo": { name: "mongodbot-catalogue", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function readServerConfig() {
  const manifest = readFileSync(new URL("agent.yaml", agentDir), "utf8");
  const pick = (key) => {
    const match = manifest.match(new RegExp(`^\\s+${key}:\\s*(\\S+)\\s*$`, "m"));
    if (!match) throw new Error(`agent.yaml has no ${key}`);
    return match[1];
  };
  return {
    url: pick("url"),
    tokenUrl: pick("token_url"),
    clientIdEnv: pick("client_id_env"),
    clientSecretEnv: pick("client_secret_env"),
  };
}

async function fetchToken(config) {
  const id = process.env[config.clientIdEnv];
  const secret = process.env[config.clientSecretEnv];
  if (!id || !secret) {
    throw new Error(
      `${config.clientIdEnv} and ${config.clientSecretEnv} must be set (node --env-file=.env)`,
    );
  }
  const response = await fetch(config.tokenUrl, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: "grant_type=client_credentials",
  });
  if (!response.ok) throw new Error(`token request failed: HTTP ${response.status}`);
  const body = await response.json();
  if (typeof body.access_token !== "string") throw new Error("token response has no access_token");
  return body.access_token;
}

async function rpc(url, token, id, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL,
      "Mcp-Method": method,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } }),
  });
  if (!response.ok) throw new Error(`MCP ${method} failed: HTTP ${response.status}`);
  const text = await response.text();
  const contentType = response.headers.get("content-type") ?? "";
  const raw = contentType.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter(Boolean)
        .pop()
    : text;
  const payload = raw ? JSON.parse(raw) : null;
  if (payload?.error) throw new Error(`MCP ${method} error: ${payload.error.message}`);
  if (!payload?.result) throw new Error(`MCP ${method} answered without a result`);
  const type = payload.result.resultType ?? "complete";
  if (type !== "complete") throw new Error(`MCP ${method} answered with resultType ${type}`);
  return payload.result;
}

export async function listLiveTools() {
  const config = readServerConfig();
  const token = await fetchToken(config);
  const tools = [];
  let cursor;
  for (let page = 0; page < 20; page += 1) {
    const listed = await rpc(config.url, token, 1 + page, "tools/list", cursor ? { cursor } : {});
    tools.push(...(listed.tools ?? []));
    cursor = listed.nextCursor;
    if (!cursor) break;
  }
  return { url: config.url, tools };
}

async function main() {
  const args = process.argv.slice(2);
  const option = (flag) => {
    if (!args.includes(flag)) return undefined;
    const value = args[args.indexOf(flag) + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
    return value;
  };
  const out = option("--out") ?? fileURLToPath(new URL("mcp-tools.catalogue.json", agentDir));
  const from = option("--from");
  const live = from ? JSON.parse(readFileSync(from, "utf8")) : await listLiveTools();
  if (args.includes("--raw")) {
    const text = JSON.stringify(live, null, 2);
    if (out === "-") process.stdout.write(`${text}\n`);
    else writeFileSync(out, `${text}\n`);
    return;
  }
  const { renderCatalogue, buildCatalogue, allowedMcpTools, syncAllowedTools } = await import("./mcpCatalogue.mjs");
  const text = renderCatalogue(live);
  if (out === "-") {
    process.stdout.write(`${text}\n`);
    return;
  }
  writeFileSync(out, `${text}\n`);
  const readNames = allowedMcpTools(buildCatalogue(live, ""));
  for (const file of ["agent.yaml", "agent.canary.yaml"]) {
    const path = new URL(file, agentDir);
    writeFileSync(path, syncAllowedTools(readFileSync(path, "utf8"), readNames));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  });
}
