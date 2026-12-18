import assert from "node:assert";
import test, { after, before } from "node:test";

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { MongoClient } from "mongodb";

import { assertLoopbackStore } from "./guard.mjs";
import { runFunction } from "./runner.mjs";
import { productionHosts } from "./runtime.mjs";
import { NODE10, node10Skip, startServer, tempDir, writeFunction } from "./testSupport.mjs";

const skip = node10Skip();
const options = skip ? { skip } : {};

let tmp;
let telegram;
let atlas;
let gateway;
let hosts;
before(async () => {
  if (skip) return;
  tmp = tempDir();
  const echo = (name) => (req, res, body) => {
    res.writeHead(name === "atlas" && req.url.startsWith("/limited") ? 429 : 200, { "Content-Type": "application/json", "X-Who": name, "Retry-After": "7" });
    res.end(JSON.stringify({ who: name, method: req.method, url: req.url, body, contentType: req.headers["content-type"], auth: req.headers.authorization }));
  };
  telegram = await startServer(echo("telegram"));
  atlas = await startServer(echo("atlas"));
  gateway = await startServer(echo("gateway"));
  hosts = {
    "api.telegram.org": { protocol: "http:", hostname: "127.0.0.1", port: telegram.port },
    "cloud.mongodb.com": { protocol: "http:", hostname: "127.0.0.1", port: atlas.port },
    "agentengine.mongodb.com": { protocol: "http:", hostname: "127.0.0.1", port: gateway.port },
  };
});
after(async () => {
  if (skip) return;
  await Promise.all([telegram.close(), atlas.close(), gateway.close()]);
  tmp.remove();
});

async function run(name, body) {
  const file = writeFunction(tmp.dir, name, `exports = async function () { ${body} };`);
  return runFunction({ file, hosts, node10: NODE10, client: null, allowedDatabases: [] });
}

test("context.http only reaches the three allowed hosts, each routed to its own endpoint", options, async () => {
  const result = await run("allowed", `
    const t = await context.http.post({ url: "https://api.telegram.org/botX/sendMessage", headers: { "Content-Type": ["application/json"] }, body: "{\\"a\\":1}" });
    const a = await context.http.get({ url: "https://cloud.mongodb.com/api/atlas/v2/groups/g/alerts?pageNum=1", headers: { Authorization: ["Bearer t"] } });
    const g = await context.http.post({ url: "https://agentengine.mongodb.com/api/v1/oauth/token", headers: { Authorization: ["Basic eA=="] }, body: "grant_type=client_credentials" });
    return [t, a, g].map((r) => JSON.parse(r.body.text()));`);
  assert.deepStrictEqual(result.value, [
    { who: "telegram", method: "POST", url: "/botX/sendMessage", body: '{"a":1}', contentType: "application/json" },
    { who: "atlas", method: "GET", url: "/api/atlas/v2/groups/g/alerts?pageNum=1", body: "", auth: "Bearer t" },
    { who: "gateway", method: "POST", url: "/api/v1/oauth/token", body: "grant_type=client_credentials", auth: "Basic eA==" },
  ]);
});

test("context.http answers in the documented shape and does not throw on a non-2xx status", options, async () => {
  const result = await run("shape", `
    const r = await context.http.get({ url: "https://cloud.mongodb.com/limited" });
    return { status: r.status, statusCode: r.statusCode, retry: r.headers["Retry-After"], who: r.headers["X-Who"], contentLength: r.contentLength > 0, text: typeof r.body.text() };`);
  assert.deepStrictEqual(result.value, { status: "429 Too Many Requests", statusCode: 429, retry: ["7"], who: ["atlas"], contentLength: true, text: "string" });
});

test("any other host is egress_denied and never connects", options, async () => {
  const before = telegram.requests.length + atlas.requests.length + gateway.requests.length;
  const cases = {
    other: `await context.http.get({ url: "https://example.com/" });`,
    loopback: `await context.http.get({ url: "https://127.0.0.1/" });`,
    localhost: `await context.http.get({ url: "https://localhost:3000/" });`,
    plain: `await context.http.get({ url: "http://api.telegram.org/bot" });`,
    port: `await context.http.get({ url: "https://api.telegram.org:8443/bot" });`,
    lookalike: `await context.http.get({ url: "https://api.telegram.org.evil.example/" });`,
    shimHost: `require("https").request({ method: "GET", hostname: "example.com", path: "/" }, function () {});`,
    shimLocalhost: `require("https").request({ method: "GET", hostname: "localhost", port: 8000, path: "/" }, function () {});`,
    shimNoHost: `require("https").request({ method: "GET", path: "/" }, function () {});`,
  };
  for (const [name, body] of Object.entries(cases)) {
    const result = await run("deny-" + name, body);
    assert.strictEqual(result.ok, false, name);
    assert.match(result.error.message, /^egress_denied/, name);
  }
  assert.strictEqual(telegram.requests.length + atlas.requests.length + gateway.requests.length, before);
});

test("on a host with routes, only those method and path pairs leave the child, through context.http and through the shim", options, async () => {
  // The production entry, pointed at the loopback fake: its routes are the ones the runner ships.
  const routed = { ...hosts, "cloud.mongodb.com": { ...productionHosts(0)["cloud.mongodb.com"], ...hosts["cloud.mongodb.com"] } };
  const runRouted = (name, body) => runFunction({ file: writeFunction(tmp.dir, name, `exports = async function () { ${body} };`), hosts: routed, node10: NODE10, client: null, allowedDatabases: [] });
  const ok = await runRouted("routes-ok", `
    const token = await context.http.post({ url: "https://cloud.mongodb.com/api/oauth/token", body: "grant_type=client_credentials" });
    const alerts = await context.http.get({ url: "https://cloud.mongodb.com/api/atlas/v2/groups/g/alerts?pageNum=1&status=OPEN" });
    const advice = await context.http.get({ url: "https://cloud.mongodb.com/api/atlas/v2/groups/g/processes/" + encodeURIComponent("host-00.example.net:27017") + "/performanceAdvisor/suggestedIndexes" });
    return [token.statusCode, alerts.statusCode, advice.statusCode];`);
  assert.deepStrictEqual(ok.value, [200, 200, 200]);
  const before = atlas.requests.length;
  const denied = {
    postAdmin: `await context.http.post({ url: "https://cloud.mongodb.com/api/atlas/v2/groups/g/clusters", body: "{}" });`,
    getOutside: `await context.http.get({ url: "https://cloud.mongodb.com/api/private/x" });`,
    prefixTrick: `await context.http.get({ url: "https://cloud.mongodb.com/api/atlas/v2x/groups" });`,
    shimDelete: `require("https").request({ method: "DELETE", hostname: "cloud.mongodb.com", path: "/api/atlas/v2/groups/g", agent: false }, function () {});`,
    shimDotClimb: `require("https").request({ method: "GET", hostname: "cloud.mongodb.com", path: "/api/atlas/v2/%2e%2e/%2E%2E/private/x", agent: false }, function () {});`,
    semicolonClimb: `await context.http.get({ url: "https://cloud.mongodb.com/api/atlas/v2/..;/..;/private/x" });`,
    encodedSlash: `require("https").request({ method: "GET", hostname: "cloud.mongodb.com", path: "/api/atlas/v2/%2e%2e%2f%2e%2e%2fprivate", agent: false }, function () {});`,
    backslash: `require("https").request({ method: "GET", hostname: "cloud.mongodb.com", path: "/api/atlas/v2/..\\\\..\\\\private", agent: false }, function () {});`,
    pathObject: `require("https").request({ method: "GET", hostname: "cloud.mongodb.com", path: { toString: function () { return "/api/atlas/v2/ok"; }, valueOf: function () { return "/api/private/x"; } }, agent: false }, function () {});`,
    requestLine: `require("https").request({ method: "GET", hostname: "cloud.mongodb.com", path: "/api/atlas/v2/ok HTTP/1.1\\r\\nHost: x\\r\\n\\r\\nDELETE /api/atlas/v2/groups/g", agent: false }, function () {});`,
    methodObject: `require("https").request({ method: { toString: function () { return "GET"; }, valueOf: function () { return "DELETE"; } }, hostname: "cloud.mongodb.com", path: "/api/atlas/v2/groups/g", agent: false }, function () {});`,
  };
  for (const [name, body] of Object.entries(denied)) {
    const result = await runRouted("routes-" + name, body);
    assert.strictEqual(result.ok, false, name);
    assert.match(result.error.message, /^egress_denied/, name);
  }
  assert.strictEqual(atlas.requests.length, before, "no denied request reached the Atlas fake");
});

test("the https shim forwards no caller lookup, port or TLS option: the host table alone decides where a request goes", options, async () => {
  const named = { ...hosts, "api.telegram.org": { protocol: "http:", hostname: "localhost", port: telegram.port } };
  const file = writeFunction(tmp.dir, "shim-options", `exports = async function () {
    var lookupCalled = false;
    return await new Promise(function (resolve) {
      var req = require("https").request({ method: "GET", hostname: "api.telegram.org", path: "/shim", port: ${atlas.port}, agent: false, rejectUnauthorized: false,
        lookup: function (host, opts, cb) { lookupCalled = true; cb(new Error("caller lookup used")); } }, function (res) {
        var text = ""; res.on("data", function (c) { text += c; }); res.on("end", function () { resolve({ who: JSON.parse(text).who, lookupCalled: lookupCalled }); });
      });
      req.on("error", function (e) { resolve({ error: e.message, lookupCalled: lookupCalled }); });
      req.end();
    });
  };`);
  const before = atlas.requests.length;
  const result = await runFunction({ file, hosts: named, node10: NODE10, client: null, allowedDatabases: [] });
  assert.deepStrictEqual(result.value, { who: "telegram", lookupCalled: false });
  assert.strictEqual(atlas.requests.length, before);
});

test("a caller's Host header never leaves the shim, and header values go out as the strings they were checked as", options, async () => {
  const before = telegram.requests.length;
  const result = await run("shim-host", `
    return await new Promise(function (resolve) {
      var odd = { toString: function () { return "plain"; }, valueOf: function () { return "x\\r\\nInjected: yes"; } };
      var req = require("https").request({ method: "GET", hostname: "api.telegram.org", path: "/host", agent: false, headers: { Host: "account.mongodb.com", hOsT: "evil.example", "X-Odd": odd } }, function (res) {
        res.resume(); res.on("end", function () { resolve(res.statusCode); });
      });
      req.on("error", function (e) { resolve(e.message); });
      req.end();
    });`);
  assert.strictEqual(result.value, 200);
  const seen = telegram.requests[before];
  assert.strictEqual(seen.headers.host, "127.0.0.1:" + telegram.port);
  assert.strictEqual(seen.headers["x-odd"], "plain");
  assert.strictEqual(seen.headers.injected, undefined);
});

test("only exact mongodbot- package names load from node_modules: a name cannot climb out of it", options, async () => {
  const nodeModules = path.join(tmp.dir, "nm");
  mkdirSync(nodeModules, { recursive: true });
  mkdirSync(path.join(tmp.dir, "outside"), { recursive: true });
  writeFileSync(path.join(tmp.dir, "outside", "evil.js"), "module.exports = 'loaded';");
  for (const name of ["mongodbot-/../../outside/evil.js", "mongodbot-x/../../outside/evil.js"]) {
    const file = writeFunction(tmp.dir, "climb", `exports = async function () { return require(${JSON.stringify(name)}); };`);
    const result = await runFunction({ file, nodeModules, hosts, node10: NODE10, client: null, allowedDatabases: [] });
    assert.strictEqual(result.ok, false, name);
    assert.match(result.error.message, /^module_not_allowed/, name);
  }
});

test("context.http options the runner does not implement throw unsupported", options, async () => {
  for (const option of ["followRedirects: true", "form: { a: 1 }", "encodeBodyAsJSON: true", "authUrl: \"https://x\"", "cookies: {}"]) {
    const result = await run("opt", `await context.http.post({ url: "https://api.telegram.org/x", ${option} });`);
    assert.strictEqual(result.ok, false, option);
    assert.match(result.error.message, /^unsupported/, option);
  }
});

test("a Function can require only crypto, timers, https and the other documented built-ins, not the network modules", options, async () => {
  const ok = await run("modules-ok", `return [typeof require("crypto").randomBytes, typeof require("timers").setTimeout, typeof require("https").request, typeof require("string_decoder").StringDecoder, typeof require("buffer").Buffer];`);
  assert.deepStrictEqual(ok.value, ["function", "function", "function", "function", "function"]);
  for (const name of ["http", "net", "tls", "dns", "child_process", "fs"]) {
    const result = await run("modules-" + name, `require(${JSON.stringify(name)});`);
    assert.strictEqual(result.ok, false, name);
    assert.match(result.error.message, /^module_not_allowed/, name);
  }
});

test("the installed driver still refuses loadBalanced beside directConnection, which the loopback guard leaves to it", () => {
  for (const option of ["loadBalanced", "LoadBalanced"]) {
    assert.throws(() => new MongoClient(`mongodb://127.0.0.1:27117/?directConnection=true&${option}=true`), /loadBalanced option not supported when directConnection is provided/, option);
  }
});

test("the state store must be on loopback: any other host, a mixed list or a +srv URI refuses to start", () => {
  for (const good of ["mongodb://127.0.0.1:27117/?directConnection=true", "mongodb://localhost:27117/?directConnection=true", "mongodb://u:p@127.0.0.1:27118/mongodbot?DirectConnection=true"]) {
    assert.doesNotThrow(() => assertLoopbackStore(good), good);
  }
  for (const bad of [
    "mongodb+srv://cluster0.abcde.mongodb.net/",
    "mongodb://cluster0-shard-00-00.abcde.mongodb.net:27017/",
    "mongodb://127.0.0.1:27017,evil.example:27017/",
    "mongodb://127.0.0.1@evil.example:27017/",
    "mongodb://127.0.0.1.evil.example:27017/",
    "",
    "http://127.0.0.1:27017",
    "mongodb://[::1]:27117/?directConnection=true",
    "mongodb://127.0.0.1:27117/",
    "mongodb://127.0.0.1:27117/?directConnection=false&replicaSet=rs0",
    "mongodb://127.0.0.1:27117/?directConnection=true&proxyHost=evil.example&proxyPort=1080",
  ]) {
    assert.throws(() => assertLoopbackStore(bad), /^Error: state_store_not_loopback/, bad);
  }
});
