import assert from "node:assert";
import http from "node:http";
import test from "node:test";

import { probeMcp, refusalText } from "./refusal.mjs";

const ID = "mdb_sa_id_probe-test-0001";
const SECRET = "probe-test-secret-0001";
const TOKEN = "access-token-probe-test-0001";

// Atlas as the probe meets it: the token endpoint and the MCP server on one loopback port. A refusal's body repeats what
// was sent, so that a message built from a body would carry it.
async function atlas(t, { token = { status: 200, body: { access_token: TOKEN } }, mcp = { status: 200, body: { jsonrpc: "2.0", id: 1, result: { tools: [] } } } } = {}) {
  const asked = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      asked.push({ path: req.url, authorization: req.headers.authorization, body });
      const answer = req.url === "/api/oauth/token" ? token : mcp;
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(JSON.stringify(answer.status < 300 ? answer.body : { ...answer.body, echoed: req.headers.authorization + " " + SECRET }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  const base = "http://127.0.0.1:" + server.address().port;
  return { asked, probe: () => probeMcp({ clientId: ID, clientSecret: SECRET, tokenUrl: base + "/api/oauth/token", url: base + "/" }) };
}

const holdsNoSecret = (text) => {
  for (const secret of [SECRET, TOKEN, Buffer.from(ID + ":" + SECRET).toString("base64")]) assert.ok(!text.includes(secret), text);
};

test("a 401 at the token endpoint is the service account secret, and the MCP server is not asked", async (t) => {
  const fake = await atlas(t, { token: { status: 401, body: { error: "invalid_client", error_description: "Invalid credentials provided." } } });
  const found = await fake.probe();
  assert.deepStrictEqual(found, { state: "refused", cause: "secret", address: "" });
  assert.deepStrictEqual(fake.asked.map((call) => call.path), ["/api/oauth/token"]);
  const said = refusalText(found);
  assert.match(said, /HTTP 401.*secret.*generate a new client secret/is);
  assert.match(said, /ATLAS_MCP_CLIENT_SECRET/);
  holdsNoSecret(said + JSON.stringify(found));
});

test("a 403 from the MCP server after a token is the access list or the role, with the address it names", async (t) => {
  const fake = await atlas(t, { mcp: { status: 403, body: { detail: "IP address 203.0.113.7 is not allowed to access this resource." } } });
  const found = await fake.probe();
  assert.deepStrictEqual(found, { state: "refused", cause: "access", address: "203.0.113.7" });
  assert.strictEqual(fake.asked[1].authorization, "Bearer " + TOKEN);
  assert.strictEqual(JSON.parse(fake.asked[1].body).method, "tools/list");
  const said = refusalText(found);
  assert.match(said, /HTTP 403/);
  assert.match(said, /access list.*role/is);
  assert.match(said, /203\.0\.113\.7/);
  assert.doesNotMatch(said, /new client secret/);
  holdsNoSecret(said + JSON.stringify(found));
});

test("a paused cluster is not a refusal: the tool list is answered, and a refusal that says the cluster is paused is not one of the credential", async (t) => {
  assert.deepStrictEqual(await (await atlas(t)).probe(), { state: "ok" });
  const found = await (await atlas(t, { mcp: { status: 403, body: { detail: "The cluster Cluster0 is paused." } } })).probe();
  assert.strictEqual(found.state, "unknown");
  holdsNoSecret(JSON.stringify(found));
});

test("an unrelated failure names no cause", async (t) => {
  for (const answers of [{ token: { status: 429, body: { error: "rate_limited" } } }, { token: { status: 500, body: {} } }, { token: { status: 200, body: {} } }, { mcp: { status: 401, body: {} } }, { mcp: { status: 503, body: {} } }]) {
    const found = await (await atlas(t, answers)).probe();
    assert.strictEqual(found.state, "unknown", JSON.stringify(answers));
    holdsNoSecret(JSON.stringify(found));
  }
  const unreachable = await probeMcp({ clientId: ID, clientSecret: SECRET, tokenUrl: "http://127.0.0.1:1/api/oauth/token", url: "http://127.0.0.1:1/" });
  assert.strictEqual(unreachable.state, "unknown");
  holdsNoSecret(JSON.stringify(unreachable));
});

test("the advice names the file the refused credential was read from", () => {
  const own = refusalText({ cause: "secret", address: "", file: "/clone/agents/mongodbot/.env" });
  assert.match(own, /ATLAS_MCP_CLIENT_SECRET in \/clone\/agents\/mongodbot\/\.env\./);
  const runner = refusalText({ cause: "secret", address: "", file: "/srv/runner/secrets.env" });
  assert.match(runner, /ATLAS_MCP_CLIENT_SECRET in \/srv\/runner\/secrets\.env\./);
  assert.match(runner, /the stack starts with agents\/mongodbot\/\.env/);
});

// CONTRIBUTING.md: a regular expression that reads another's text is timed. The body of a refusal is the server's.
test("an oversized refusal body is read for an address and for a paused cluster in under a second", async () => {
  const size = 4 * 1024 * 1024;
  for (const unit of ["1", "1.", "1.1.1.", "255.255.255.", ".", "paus", "paused_", " "]) {
    const body = unit.repeat(Math.ceil(size / unit.length));
    const fetch = async (url) => (String(url).endsWith("/token") ? new Response(JSON.stringify({ access_token: TOKEN })) : new Response(body, { status: 403 }));
    const started = performance.now();
    const found = await probeMcp({ clientId: ID, clientSecret: SECRET, tokenUrl: "http://atlas.invalid/token", url: "http://atlas.invalid/", fetch });
    const ms = performance.now() - started;
    assert.strictEqual(found.state, "refused", unit);
    assert.ok(ms < 1000, JSON.stringify(unit) + ": " + Math.round(ms) + " ms");
  }
});

test("a 200 reply that carries a JSON-RPC error, or no result, is not success", async () => {
  const answered = { jsonrpc: "2.0", id: 1, result: { tools: [] } };
  const failed = { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "internal error" } };
  const events = (message) => "event: message\ndata: " + JSON.stringify(message) + "\n\n";
  const probe = (type, body) => {
    const fetch = async (url) => (String(url).endsWith("/token") ? new Response(JSON.stringify({ access_token: TOKEN })) : new Response(body, { headers: { "content-type": type } }));
    return probeMcp({ clientId: ID, clientSecret: SECRET, tokenUrl: "http://atlas.invalid/token", url: "http://atlas.invalid/", fetch });
  };
  assert.deepStrictEqual(await probe("text/event-stream", events(answered)), { state: "ok" });
  const notAnswers = [
    ["application/json", JSON.stringify(failed)],
    ["text/event-stream", events(failed)],
    ["application/json", "{}"],
    ["application/json", JSON.stringify({ jsonrpc: "2.0", id: 1 })],
    ["application/json", JSON.stringify({ ...answered, id: 2 })],
    ["text/html", "<html>maintenance</html>"],
    ["text/event-stream", ""],
  ];
  for (const [type, body] of notAnswers) assert.strictEqual((await probe(type, body)).state, "unknown", type + " " + body);
});
