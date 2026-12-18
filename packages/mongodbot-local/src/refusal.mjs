import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

import { messagesIn, META, PROTOCOL } from "./mcpClient.mjs";

// The addresses agents/mongodbot/agent.yaml signs in at and calls.
const TOKEN_URL = "https://cloud.mongodb.com/api/oauth/token";
const MCP_URL = "https://mcp.mongodb.com";
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/;
export const RECHECK_MS = 30 * 60000;

// The pair in the .env the stack is started from is the one the agent signs in with. The checkout's file is read, not the
// copy the containers can write, and only once a stack was started from it.
// What the stack was started with: empty before there is one.
export function stackSettings(paths) {
  if (!existsSync(path.join(paths.agentDir, "agent.yaml"))) return {};
  try {
    return parseEnv(readFileSync(path.join(paths.source, ".env"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return {};
  }
}

export const LAUNCHED_FILE = "launched.json";
export function agentIdOf(folder) {
  try {
    return parseEnv(readFileSync(path.join(folder, ".env"), "utf8")).ATLAS_MCP_CLIENT_ID ?? "";
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return "";
  }
}
// The id the last start gave the stack; a stack started before this was recorded has only the checkout's file.
export function launchedAgentId(paths) {
  try {
    return JSON.parse(readFileSync(path.join(paths.root, LAUNCHED_FILE), "utf8")).agentClientId || stackSettings(paths).ATLAS_MCP_CLIENT_ID;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return stackSettings(paths).ATLAS_MCP_CLIENT_ID;
  }
}

export function agentCredential({ paths, secrets = {}, runnerDir }) {
  const pair = (clientId, clientSecret, file) => (clientId && clientSecret ? { clientId, clientSecret, file } : null);
  const stackFile = path.join(paths.source, ".env");
  const settings = stackSettings(paths);
  return pair(settings.ATLAS_MCP_CLIENT_ID, settings.ATLAS_MCP_CLIENT_SECRET, stackFile) ?? pair(secrets.agentClientId, secrets.agentClientSecret, path.join(runnerDir, "secrets.env"));
}

// Whether Atlas refuses a service account, and only what its answer proves. A response body is never passed on: it can
// repeat what was sent. Of a refusal's body only an IPv4 address leaves here.
export async function probeMcp({ clientId, clientSecret, tokenUrl = TOKEN_URL, url = MCP_URL, fetch: send = globalThis.fetch, timeoutMs = 15000 }) {
  const unknown = (why) => ({ state: "unknown", why });
  try {
    const signedIn = await send(tokenUrl, {
      method: "POST",
      headers: { authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"), "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (signedIn.status === 401) return { state: "refused", cause: "secret", address: "" };
    if (!signedIn.ok) return unknown("the token request answered HTTP " + signedIn.status);
    const { access_token: token } = await signedIn.json();
    if (typeof token !== "string" || token === "") return unknown("the token answer has no access token");
    const listed = await send(url, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": PROTOCOL, "mcp-method": "tools/list" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: META } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await listed.text();
    if (listed.ok) {
      const answer = messagesIn(String(listed.headers.get("content-type") ?? ""), body).find((message) => message?.id === 1);
      return answer?.result && !answer.error ? { state: "ok" } : unknown("the MCP server answered HTTP " + listed.status + " without listing its tools");
    }
    if (listed.status !== 403 || /\bpaused\b/i.test(body)) return unknown("the MCP server answered HTTP " + listed.status);
    return { state: "refused", cause: "access", address: IPV4.exec(body)?.[0] ?? "" };
  } catch (error) {
    return unknown("the check did not get an answer (" + error.name + ")");
  }
}

const CARD = "in Atlas, open your project, then Project Access Manager, Service Accounts, the Atlas Managed MCP card, and View Details on the agent's configuration";

const ADVICE = {
  secret: (file) =>
    "asking cloud.mongodb.com for a token answered HTTP 401, so the service account secret is not accepted: it has expired (one made as the README shows lasts 90 days), was revoked or was copied wrong. What to do: " +
    CARD +
    "; generate a new client secret and put it in ATLAS_MCP_CLIENT_SECRET in " +
    file +
    "." +
    (path.basename(file) === "secrets.env" ? " Also, the stack starts with agents/mongodbot/.env: if that holds the same secret, change it there too." : ""),
  access: (file) =>
    "the secret got a token, but mcp.mongodb.com answered HTTP 403, so either this computer's IP address is not on the configuration's API access list or the configuration's role does not allow the request. What to do: " +
    CARD +
    " (its client id is ATLAS_MCP_CLIENT_ID in " +
    file +
    "); add this computer's public IP address to the API access list (a home connection's address changes now and then) and check the role.",
};

export function refusalText({ cause, address, file = "agents/mongodbot/.env" }) {
  return (
    "Atlas refuses the agent's MCP service account: " +
    ADVICE[cause](file) +
    (address ? " The refusal names the address " + address + "." : "") +
    " MongoDBot checks again every " +
    RECHECK_MS / 60000 +
    " minutes and restarts its stack by itself once Atlas accepts it. Until then it does not rebuild the stack, and writes stay as they are. More in docs/operating.md, \"When Atlas refuses\"."
  );
}
