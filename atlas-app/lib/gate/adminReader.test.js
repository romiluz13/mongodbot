"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { createAdminReader } = require("./adminReader");

// Shapes of the Atlas Admin API reference (listGroupAlerts), the service account token page and the API rate limit page.
const FIXTURES = path.join(__dirname, "fixtures", "atlas-admin");
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name + ".json"), "utf8"));

const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const TOKEN_BODY = { access_token: "tok-1", expires_in: 3600, token_type: "Bearer" };

function reply(statusCode, body, headers) {
  return { statusCode, headers: headers || {}, body: { text: () => JSON.stringify(body) } };
}

function setup(script, options) {
  const requests = [];
  const clock = { t: Date.parse("2026-11-21T10:00:00Z") };
  const http = {
    async post(request) {
      requests.push({ method: "POST", request });
      return script.post();
    },
    async get(request) {
      requests.push({ method: "GET", request });
      return script.get(requests.filter((r) => r.method === "GET").length);
    },
  };
  const reader = createAdminReader(
    Object.assign(
      {
        http,
        decodeBody: (response) => JSON.parse(response.body.text()),
        base64: (text) => Buffer.from(text).toString("base64"),
        clientId: "client-id",
        clientSecret: "client-secret",
        now: () => clock.t,
      },
      options || {}
    )
  );
  return { reader, requests, clock };
}

test("listAlerts requests a token and then the alerts operation as the contract fixtures document", async () => {
  const alerts = fixture("listGroupAlerts");
  const token = fixture("serviceAccountToken");
  const { reader, requests } = setup({
    post: () => reply(200, TOKEN_BODY),
    get: () => reply(200, alerts.response.body),
  });
  const result = await reader.listAlerts({ groupId: GROUP_ID, status: "OPEN", pageNum: 1, itemsPerPage: 500, includeCount: false });

  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.body, alerts.response.body);

  const tokenRequest = requests[0].request;
  assert.strictEqual(requests[0].method, "POST");
  assert.strictEqual(tokenRequest.url, token.request.url);
  assert.strictEqual(tokenRequest.body, token.request.body);
  assert.deepStrictEqual(tokenRequest.headers, {
    Accept: ["application/json"],
    "Cache-Control": ["no-cache"],
    Authorization: ["Basic " + Buffer.from("client-id:client-secret").toString("base64")],
    "Content-Type": ["application/x-www-form-urlencoded"],
  });

  const getRequest = requests[1].request;
  assert.strictEqual(
    getRequest.url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID + "/alerts?status=OPEN&pageNum=1&itemsPerPage=500&includeCount=false"
  );
  assert.deepStrictEqual(getRequest.headers, {
    Authorization: ["Bearer tok-1"],
    Accept: [alerts.request.headers.Accept],
  });
  assert.strictEqual(alerts.request.url, "https://cloud.mongodb.com/api/atlas/v2/groups/{groupId}/alerts");
});

test("listEvents sends the cluster filter and the allowlist as repeated query keys", async () => {
  const { reader, requests } = setup({
    post: () => reply(200, TOKEN_BODY),
    get: () => reply(200, { links: [], results: [] }),
  });
  await reader.listEvents({
    groupId: GROUP_ID,
    clusterNames: ["cluster1"],
    eventType: ["CLUSTER_MONGOS_IS_MISSING", "CLUSTER_BLOCK_WRITE"],
    minDate: "2026-11-21T09:00:00.000Z",
    pageNum: 2,
    itemsPerPage: 500,
    includeCount: false,
  });
  assert.strictEqual(
    requests[1].request.url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" +
      GROUP_ID +
      "/events?clusterNames=cluster1&eventType=CLUSTER_MONGOS_IS_MISSING&eventType=CLUSTER_BLOCK_WRITE" +
      "&minDate=2026-11-21T09%3A00%3A00.000Z&pageNum=2&itemsPerPage=500&includeCount=false"
  );
});

test("listEvents leaves out a parameter that is not given, so a project-wide read sends no cluster filter", async () => {
  const { reader, requests } = setup({
    post: () => reply(200, TOKEN_BODY),
    get: () => reply(200, { links: [], results: [], totalCount: 0 }),
  });
  await reader.listEvents({
    groupId: GROUP_ID,
    eventType: ["COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE", "FTS_INDEX_STALE"],
    minDate: "2026-11-27T09:20:00.000Z",
    pageNum: 1,
    itemsPerPage: 500,
    includeCount: false,
  });
  assert.strictEqual(
    requests[1].request.url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" +
      GROUP_ID +
      "/events?eventType=COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE&eventType=FTS_INDEX_STALE" +
      "&minDate=2026-11-27T09%3A20%3A00.000Z&pageNum=1&itemsPerPage=500&includeCount=false"
  );
  assert.deepStrictEqual(requests[1].request.headers.Accept, ["application/vnd.atlas.2023-01-01+json"]);
});

test("getSuggestedIndexes targets one process with no trailing query string", async () => {
  const { reader, requests } = setup({
    post: () => reply(200, TOKEN_BODY),
    get: () => reply(200, { shapes: [], suggestedIndexes: [] }),
  });
  const result = await reader.getSuggestedIndexes({ groupId: GROUP_ID, processId: "cluster1-shard-00-00.example.mongodb.net:27017" });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(
    requests[1].request.url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" +
      GROUP_ID +
      "/processes/cluster1-shard-00-00.example.mongodb.net%3A27017/performanceAdvisor/suggestedIndexes"
  );
});

test("a 429 is an incomplete read carrying Retry-After from the header, or from the body when the header is absent", async () => {
  const limited = fixture("rateLimit429");
  const headerReply = reply(429, limited.response.body, {
    "Retry-After": [limited.response.headers["Retry-After"]],
    "RateLimit-Remaining": ["0"],
  });
  const first = setup({ post: () => reply(200, TOKEN_BODY), get: () => headerReply });
  assert.deepStrictEqual(await first.reader.listAlerts({ groupId: GROUP_ID, status: "OPEN", pageNum: 1, itemsPerPage: 500 }), {
    ok: false,
    kind: "rate_limited",
    status: 429,
    retryAfterSeconds: 55,
  });
  const second = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(429, limited.response.body) });
  const result = await second.reader.listAlerts({ groupId: GROUP_ID, status: "OPEN", pageNum: 1, itemsPerPage: 500 });
  assert.strictEqual(result.kind, "rate_limited");
  assert.strictEqual(result.retryAfterSeconds, 55);
});

test("other failures are incomplete reads with a kind and never throw", async () => {
  const ok = () => reply(200, TOKEN_BODY);
  const params = { groupId: GROUP_ID, status: "OPEN", pageNum: 1, itemsPerPage: 500 };
  const cases = [
    [{ post: ok, get: () => reply(401, {}) }, "auth"],
    [{ post: ok, get: () => reply(403, {}) }, "auth"],
    [{ post: ok, get: () => reply(503, {}) }, "http_error"],
    [{ post: ok, get: () => Promise.reject(new Error("ECONNRESET")) }, "network"],
    [{ post: ok, get: () => ({ statusCode: 200, headers: {}, body: { text: () => "not json" } }) }, "bad_response"],
    [{ post: () => reply(401, {}), get: () => reply(200, {}) }, "auth"],
    [{ post: () => Promise.reject(new Error("ETIMEDOUT")), get: () => reply(200, {}) }, "network"],
    [{ post: () => reply(200, {}), get: () => reply(200, {}) }, "bad_response"],
    [{ post: () => ({ statusCode: 200, headers: {}, body: { text: () => "<html>" } }), get: () => reply(200, {}) }, "bad_response"],
    [{ post: () => reply(503, {}), get: () => reply(200, {}) }, "http_error"],
    [{ post: () => reply(429, {}), get: () => reply(200, {}) }, "rate_limited"],
    [{ post: () => reply(400, {}), get: () => reply(200, {}) }, "auth"],
  ];
  for (const [script, kind] of cases) {
    const { reader } = setup(script);
    const result = await reader.listAlerts(params);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.kind, kind);
  }
});

test("a token is reused until shortly before it expires and then requested again", async () => {
  const { reader, requests, clock } = setup({
    post: () => reply(200, TOKEN_BODY),
    get: () => reply(200, { results: [] }),
  });
  const params = { groupId: GROUP_ID, status: "OPEN", pageNum: 1, itemsPerPage: 500 };
  await reader.listAlerts(params);
  await reader.listAlerts(params);
  assert.strictEqual(requests.filter((r) => r.method === "POST").length, 1);
  clock.t += 3600 * 1000 - 30 * 1000;
  await reader.listAlerts(params);
  assert.strictEqual(requests.filter((r) => r.method === "POST").length, 2);
});

test("a token source requests the Agent Engine token the way the service-account docs show", async () => {
  const requests = [];
  const { createTokenSource } = require("./adminReader");
  const source = createTokenSource({
    http: {
      async post(request) {
        requests.push(request);
        return reply(200, TOKEN_BODY);
      },
    },
    decodeBody: (response) => JSON.parse(response.body.text()),
    base64: (text) => Buffer.from(text).toString("base64"),
    clientId: "ae_sa_id_x",
    clientSecret: "ae_sa_secret_y",
    now: () => 0,
    url: "https://agentengine.mongodb.com/api/v1/oauth/token",
  });
  assert.deepStrictEqual(await source.getToken(), { ok: true, accessToken: "tok-1" });
  assert.strictEqual(requests[0].url, "https://agentengine.mongodb.com/api/v1/oauth/token");
  assert.strictEqual(requests[0].body, "grant_type=client_credentials");
  assert.deepStrictEqual(requests[0].headers.Authorization, ["Basic " + Buffer.from("ae_sa_id_x:ae_sa_secret_y").toString("base64")]);
});

test("listDropIndexSuggestions reads the cluster-level drop-index operation with its own 2024-08-05 Accept version and envelope=false, which the API reference defaults to true", async () => {
  const body = { unusedIndexes: [], redundantIndexes: [], hiddenIndexes: [] };
  const { reader, requests } = setup({
    post: () => reply(200, TOKEN_BODY),
    get: () => reply(200, body),
  });
  const result = await reader.listDropIndexSuggestions({ groupId: GROUP_ID, clusterName: "Cluster0" });
  assert.deepStrictEqual(result, { ok: true, body });
  assert.strictEqual(
    requests[1].request.url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID + "/clusters/Cluster0/performanceAdvisor/dropIndexSuggestions?envelope=false"
  );
  assert.deepStrictEqual(requests[1].request.headers, {
    Authorization: ["Bearer tok-1"],
    Accept: ["application/vnd.atlas.2024-08-05+json"],
  });
});

test("listClusterSuggestedIndexes sends envelope=false (the API reference defaults it to true) and an explicit since, with its own 2024-08-05 Accept version", async () => {
  const body = { shapes: [], suggestedIndexes: [] };
  const { reader, requests } = setup({
    post: () => reply(200, TOKEN_BODY),
    get: () => reply(200, body),
  });
  const result = await reader.listClusterSuggestedIndexes({ groupId: GROUP_ID, clusterName: "shopcluster", since: 1795780800000 });
  assert.deepStrictEqual(result, { ok: true, body });
  assert.strictEqual(
    requests[1].request.url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID + "/clusters/shopcluster/performanceAdvisor/suggestedIndexes?envelope=false&since=1795780800000"
  );
  assert.deepStrictEqual(requests[1].request.headers, {
    Authorization: ["Bearer tok-1"],
    Accept: ["application/vnd.atlas.2024-08-05+json"],
  });
});

test("listClusterSuggestedIndexes failures are incomplete reads like the other operations", async () => {
  for (const [status, kind] of [[429, "rate_limited"], [403, "auth"], [500, "http_error"]]) {
    const { reader } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(status, {}) });
    const result = await reader.listClusterSuggestedIndexes({ groupId: GROUP_ID, clusterName: "shopcluster", since: 1795780800000 });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.kind, kind);
  }
});

test("the older operations keep the 2023-01-01 Accept version", async () => {
  const { reader, requests } = setup({
    post: () => reply(200, TOKEN_BODY),
    get: () => reply(200, { shapes: [] }),
  });
  await reader.getSuggestedIndexes({ groupId: GROUP_ID, processId: "p:27017" });
  assert.deepStrictEqual(requests[1].request.headers.Accept, ["application/vnd.atlas.2023-01-01+json"]);
});

test("listSlowQueryLogs reads one process with the 2023-01-01 Accept version, an explicit since, duration and nLogs, and no envelope", async () => {
  const body = { slowQueries: [{ line: "{}", namespace: "a.b" }] };
  const { reader, requests } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, body) });
  const result = await reader.listSlowQueryLogs({ groupId: GROUP_ID, processId: "atlas-ab12cd-shard-00-01.xy9z0.mongodb.net:27017", since: 1795850700000, duration: 14400000, nLogs: 20000 });
  assert.deepStrictEqual(result, { ok: true, body });
  assert.strictEqual(
    requests[1].request.url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID + "/processes/atlas-ab12cd-shard-00-01.xy9z0.mongodb.net%3A27017/performanceAdvisor/slowQueryLogs?since=1795850700000&duration=14400000&nLogs=20000"
  );
  assert.deepStrictEqual(requests[1].request.headers, { Authorization: ["Bearer tok-1"], Accept: ["application/vnd.atlas.2023-01-01+json"] });
});

test("listSlowQueryLogs failures are incomplete reads: 403 is auth with its status, 429 carries Retry-After", async () => {
  for (const [status, kind] of [[429, "rate_limited"], [403, "auth"], [401, "auth"], [500, "http_error"]]) {
    const { reader } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(status, {}) });
    const result = await reader.listSlowQueryLogs({ groupId: GROUP_ID, processId: "h:27017", since: 1, duration: 2, nLogs: 3 });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.kind, kind);
    assert.strictEqual(result.status, status);
  }
});

test("listDropIndexSuggestions failures are incomplete reads like the other operations", async () => {
  for (const [status, kind] of [[429, "rate_limited"], [403, "auth"], [500, "http_error"]]) {
    const { reader } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(status, {}) });
    const result = await reader.listDropIndexSuggestions({ groupId: GROUP_ID, clusterName: "Cluster0" });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.kind, kind);
  }
});

const PROCESS_ID = "atlas-ab12cd-shard-00-01.xy9z0.mongodb.net:27017";
const VITALS_METRICS = ["SYSTEM_MEMORY_USED", "SYSTEM_MEMORY_AVAILABLE", "CACHE_USED_BYTES", "CONNECTIONS", "SYSTEM_NORMALIZED_CPU_USER"];

test("getCluster reads one cluster with the only Accept version the API reference offers, 2024-08-05, and no query string", async () => {
  const body = { name: "shopcluster", replicationSpecs: [] };
  const { reader, requests } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, body) });
  const result = await reader.getCluster({ groupId: GROUP_ID, clusterName: "shopcluster" });
  assert.deepStrictEqual(result, { ok: true, body });
  assert.strictEqual(requests[1].request.url, "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID + "/clusters/shopcluster");
  assert.deepStrictEqual(requests[1].request.headers, {
    Authorization: ["Bearer tok-1"],
    Accept: ["application/vnd.atlas.2024-08-05+json"],
  });
});

test("listGroupProcesses reads the project's processes page by page with the 2023-01-01 Accept version", async () => {
  const body = { links: [], results: [], totalCount: 0 };
  const { reader, requests } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, body) });
  const result = await reader.listGroupProcesses({ groupId: GROUP_ID, pageNum: 2, itemsPerPage: 500, includeCount: false });
  assert.deepStrictEqual(result, { ok: true, body });
  assert.strictEqual(
    requests[1].request.url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID + "/processes?pageNum=2&itemsPerPage=500&includeCount=false"
  );
  assert.deepStrictEqual(requests[1].request.headers.Accept, ["application/vnd.atlas.2023-01-01+json"]);
});

test("getProcessMeasurements asks for the granularity, the period and one repeated m key per measurement name", async () => {
  const body = { granularity: "PT5M", measurements: [] };
  const { reader, requests } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, body) });
  const result = await reader.getProcessMeasurements({ groupId: GROUP_ID, processId: PROCESS_ID, granularity: "PT5M", period: "PT4H", metrics: VITALS_METRICS });
  assert.deepStrictEqual(result, { ok: true, body });
  assert.strictEqual(
    requests[1].request.url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" +
      GROUP_ID +
      "/processes/atlas-ab12cd-shard-00-01.xy9z0.mongodb.net%3A27017/measurements" +
      "?granularity=PT5M&period=PT4H&m=SYSTEM_MEMORY_USED&m=SYSTEM_MEMORY_AVAILABLE&m=CACHE_USED_BYTES&m=CONNECTIONS&m=SYSTEM_NORMALIZED_CPU_USER"
  );
  assert.deepStrictEqual(requests[1].request.headers.Accept, ["application/vnd.atlas.2023-01-01+json"]);
});

test("getProcessDiskMeasurements names the partition in the path and asks for the same granularity and period", async () => {
  const body = { granularity: "PT5M", partitionName: "data", measurements: [] };
  const { reader, requests } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, body) });
  const result = await reader.getProcessDiskMeasurements({
    groupId: GROUP_ID,
    processId: PROCESS_ID,
    partitionName: "data",
    granularity: "PT5M",
    period: "PT4H",
    metrics: ["DISK_PARTITION_SPACE_PERCENT_USED"],
  });
  assert.deepStrictEqual(result, { ok: true, body });
  assert.strictEqual(
    requests[1].request.url,
    "https://cloud.mongodb.com/api/atlas/v2/groups/" +
      GROUP_ID +
      "/processes/atlas-ab12cd-shard-00-01.xy9z0.mongodb.net%3A27017/disks/data/measurements" +
      "?granularity=PT5M&period=PT4H&m=DISK_PARTITION_SPACE_PERCENT_USED"
  );
  assert.deepStrictEqual(requests[1].request.headers.Accept, ["application/vnd.atlas.2023-01-01+json"]);
});

test("a 400 with errorCode INVALID_METRIC_NAME is its own kind, not a 429 and not a plain http error, so the sweep can call it a config error", async () => {
  const bad = { detail: "Invalid measurement name", error: 400, errorCode: "INVALID_METRIC_NAME", reason: "Bad Request" };
  const { reader } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(400, bad) });
  const result = await reader.getProcessMeasurements({ groupId: GROUP_ID, processId: PROCESS_ID, granularity: "PT5M", period: "PT4H", metrics: ["NOPE"] });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.kind, "invalid_metric");
  assert.strictEqual(result.status, 400);
  const other = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(400, { errorCode: "VALIDATION_ERROR" }) });
  const otherResult = await other.reader.getProcessMeasurements({ groupId: GROUP_ID, processId: PROCESS_ID, granularity: "PT5M", period: "PT4H", metrics: ["NOPE"] });
  assert.strictEqual(otherResult.kind, "http_error");
});

test("a group id that needs encoding is encoded in the path of every operation", async () => {
  const groupId = "a/b c?d";
  const calls = [
    ["listAlerts", {}],
    ["listEvents", {}],
    ["getSuggestedIndexes", { processId: PROCESS_ID }],
    ["getCluster", { clusterName: "shopcluster" }],
    ["listGroupProcesses", {}],
    ["getProcessMeasurements", { processId: PROCESS_ID, metrics: [] }],
    ["getProcessDiskMeasurements", { processId: PROCESS_ID, partitionName: "data", metrics: [] }],
    ["listClusterSuggestedIndexes", { clusterName: "shopcluster" }],
    ["listDropIndexSuggestions", { clusterName: "shopcluster" }],
    ["listAccessList", {}],
    ["listDatabaseUsers", {}],
    ["listClusters", {}],
    ["listAccessLogs", { clusterName: "shopcluster" }],
    ["getAuditing", {}],
    ["listBackupSnapshots", { clusterName: "shopcluster" }],
    ["getQueryShapeSummaries", { clusterName: "shopcluster" }],
    ["getRankedNamespaces", { clusterName: "shopcluster" }],
    ["getNamespaceLatency", { clusterName: "shopcluster", databaseName: "shopdb", collectionName: "orders", metrics: [] }],
    ["listAlertConfigs", {}],
    ["getBackupSchedule", { clusterName: "shopcluster" }],
    ["listProcessDatabases", { processId: PROCESS_ID }],
    ["getProcessDatabaseMeasurements", { processId: PROCESS_ID, databaseName: "shopdb", metrics: [] }],
  ];
  for (const [operation, params] of calls) {
    const { reader, requests } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, {}) });
    await reader[operation](Object.assign({ groupId }, params));
    const url = requests[1].request.url;
    assert.ok(url.startsWith("https://cloud.mongodb.com/api/atlas/v2/groups/a%2Fb%20c%3Fd/"), operation + " built " + url);
  }
});

const V2 = "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID;
const DEFAULT_HEADERS = { Authorization: ["Bearer tok-1"], Accept: ["application/vnd.atlas.2023-01-01+json"] };

test("listAccessList, listDatabaseUsers and getAuditing read their 2023-01-01 operations; the list calls page, the audit call takes no query", async () => {
  const cases = [
    ["listAccessList", { pageNum: 2, itemsPerPage: 500, includeCount: false }, V2 + "/accessList?pageNum=2&itemsPerPage=500&includeCount=false"],
    ["listDatabaseUsers", { pageNum: 1, itemsPerPage: 500, includeCount: false }, V2 + "/databaseUsers?pageNum=1&itemsPerPage=500&includeCount=false"],
    ["getAuditing", {}, V2 + "/auditLog"],
  ];
  for (const [operation, params, url] of cases) {
    const body = { results: [] };
    const { reader, requests } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, body) });
    const result = await reader[operation](Object.assign({ groupId: GROUP_ID }, params));
    assert.deepStrictEqual(result, { ok: true, body }, operation);
    assert.strictEqual(requests[1].request.url, url, operation);
    assert.deepStrictEqual(requests[1].request.headers, DEFAULT_HEADERS, operation);
  }
});

test("listClusters reads the project's clusters with the only Accept version the API reference offers, 2024-08-05", async () => {
  const { reader, requests } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, { results: [] }) });
  await reader.listClusters({ groupId: GROUP_ID, pageNum: 1, itemsPerPage: 500, includeCount: false });
  assert.strictEqual(requests[1].request.url, V2 + "/clusters?pageNum=1&itemsPerPage=500&includeCount=false");
  assert.deepStrictEqual(requests[1].request.headers, { Authorization: ["Bearer tok-1"], Accept: ["application/vnd.atlas.2024-08-05+json"] });
});

test("listAccessLogs asks for failed attempts inside start and end (epoch milliseconds, always both) and at most 20000 lines", async () => {
  const { reader, requests } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, { accessLogs: [] }) });
  await reader.listAccessLogs({ groupId: GROUP_ID, clusterName: "shopcluster", authResult: false, start: 1000, end: 2000, nLogs: 20000 });
  assert.strictEqual(requests[1].request.url, V2 + "/dbAccessHistory/clusters/shopcluster?authResult=false&start=1000&end=2000&nLogs=20000");
  assert.deepStrictEqual(requests[1].request.headers, DEFAULT_HEADERS);
});

test("a 403 that names the caller's address is its own kind and carries the address", async () => {
  const body = { errorCode: "IP_ADDRESS_NOT_ON_ACCESS_LIST", detail: "IP address 203.0.113.7 is not allowed to access this resource." };
  const { reader } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(403, body) });
  const result = await reader.listAccessList({ groupId: GROUP_ID });
  assert.deepStrictEqual(result, { ok: false, kind: "ip_not_allowed", status: 403, address: "203.0.113.7" });
});

test("a 403 on the access logs, the audit config or the database users is an auth failure with its status", async () => {
  for (const operation of ["listAccessLogs", "getAuditing", "listDatabaseUsers", "listAccessList", "listClusters"]) {
    const { reader } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(403, {}) });
    const result = await reader[operation]({ groupId: GROUP_ID, clusterName: "shopcluster" });
    assert.deepStrictEqual(result, { ok: false, kind: "auth", status: 403 }, operation);
  }
});

test("listBackupSnapshots pages the cluster's snapshots with the default 2023-01-01 Accept; getBackupSchedule uses 2024-08-05, the only version the API reference offers", async () => {
  const snapshots = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, { results: [] }) });
  await snapshots.reader.listBackupSnapshots({ groupId: GROUP_ID, clusterName: "shopcluster", pageNum: 1, itemsPerPage: 100, includeCount: false });
  assert.strictEqual(snapshots.requests[1].request.url, V2 + "/clusters/shopcluster/backup/snapshots?pageNum=1&itemsPerPage=100&includeCount=false");
  assert.deepStrictEqual(snapshots.requests[1].request.headers, DEFAULT_HEADERS);
  const schedule = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, { policies: [] }) });
  await schedule.reader.getBackupSchedule({ groupId: GROUP_ID, clusterName: "shopcluster" });
  assert.strictEqual(schedule.requests[1].request.url, V2 + "/clusters/shopcluster/backup/schedule");
  assert.deepStrictEqual(schedule.requests[1].request.headers, { Authorization: ["Bearer tok-1"], Accept: ["application/vnd.atlas.2024-08-05+json"] });
});

test("listProcessDatabases and getProcessDatabaseMeasurements read the host's databases and one database's measurements, one repeated m key per name", async () => {
  const list = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, { results: [] }) });
  await list.reader.listProcessDatabases({ groupId: GROUP_ID, processId: PROCESS_ID, pageNum: 1, itemsPerPage: 500, includeCount: false });
  assert.strictEqual(list.requests[1].request.url, V2 + "/processes/atlas-ab12cd-shard-00-01.xy9z0.mongodb.net%3A27017/databases?pageNum=1&itemsPerPage=500&includeCount=false");
  assert.deepStrictEqual(list.requests[1].request.headers, DEFAULT_HEADERS);
  const measured = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(200, { measurements: [] }) });
  await measured.reader.getProcessDatabaseMeasurements({
    groupId: GROUP_ID,
    processId: PROCESS_ID,
    databaseName: "open claw",
    granularity: "PT1H",
    period: "P1D",
    metrics: ["DATABASE_OBJECT_COUNT", "DATABASE_INDEX_SIZE"],
  });
  assert.strictEqual(
    measured.requests[1].request.url,
    V2 + "/processes/atlas-ab12cd-shard-00-01.xy9z0.mongodb.net%3A27017/databases/open%20claw/measurements?granularity=PT1H&period=P1D&m=DATABASE_OBJECT_COUNT&m=DATABASE_INDEX_SIZE"
  );
});

test("a 403 on the snapshot list, the schedule or the database reads is an auth failure with its status", async () => {
  for (const operation of ["listBackupSnapshots", "getBackupSchedule", "listProcessDatabases", "getProcessDatabaseMeasurements"]) {
    const { reader } = setup({ post: () => reply(200, TOKEN_BODY), get: () => reply(403, {}) });
    const result = await reader[operation]({ groupId: GROUP_ID, clusterName: "shopcluster", processId: PROCESS_ID, databaseName: "shopdb", metrics: [] });
    assert.deepStrictEqual(result, { ok: false, kind: "auth", status: 403 }, operation);
  }
});
