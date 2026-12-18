import assert from "node:assert/strict";
import test from "node:test";

import { listLiveTools } from "../../../agents/mongodbot/scripts/generate-mcp-catalogue.mjs";

// agent.yaml names the credential variables; the values here reach only the stubbed fetch.
function stubServer(t, pages) {
  const requests = [];
  const before = { fetch: globalThis.fetch, id: process.env.ATLAS_MCP_CLIENT_ID, secret: process.env.ATLAS_MCP_CLIENT_SECRET };
  t.after(() => {
    globalThis.fetch = before.fetch;
    for (const [name, value] of [["ATLAS_MCP_CLIENT_ID", before.id], ["ATLAS_MCP_CLIENT_SECRET", before.secret]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.ATLAS_MCP_CLIENT_ID = "id-1";
  process.env.ATLAS_MCP_CLIENT_SECRET = "secret-1";
  let page = 0;
  globalThis.fetch = async (url, init) => {
    if (String(init.body) === "grant_type=client_credentials") return Response.json({ access_token: "tok-1" });
    const message = JSON.parse(init.body);
    requests.push({ message, headers: new Headers(init.headers) });
    return Response.json({ jsonrpc: "2.0", id: message.id, result: pages[page++] });
  };
  return requests;
}

// docs/specification/2026-07-28: basic/index "_meta" and basic/transports/streamable-http "Standard Request Headers".
test("the tool list is read with MCP 2026-07-28: no handshake, every page asked with its version and method", async (t) => {
  const requests = stubServer(t, [
    { resultType: "complete", tools: [{ name: "find" }], nextCursor: "page-2" },
    { resultType: "complete", tools: [{ name: "count" }] },
  ]);
  const live = await listLiveTools();
  assert.deepEqual(live.tools.map((tool) => tool.name), ["find", "count"]);
  assert.deepEqual(requests.map((r) => r.message.method), ["tools/list", "tools/list"]);
  assert.equal(requests[1].message.params.cursor, "page-2");
  for (const { message, headers } of requests) {
    assert.equal(headers.get("authorization"), "Bearer tok-1");
    assert.equal(headers.get("mcp-protocol-version"), "2026-07-28");
    assert.equal(headers.get("mcp-method"), "tools/list");
    assert.equal(headers.get("mcp-session-id"), null);
    assert.equal(message.params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    assert.equal(message.params._meta["io.modelcontextprotocol/clientInfo"].name, "mongodbot-catalogue");
    assert.deepEqual(message.params._meta["io.modelcontextprotocol/clientCapabilities"], {});
  }
});

test("an answer that is not a complete tool list is an error, never a shorter catalogue", async (t) => {
  stubServer(t, [{ resultType: "input_required", inputRequests: {} }]);
  await assert.rejects(listLiveTools(), /input_required/);
});
