"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { runAdvisor } = require("./advisorCore");
const { clone, fakeCollection } = require("./testSupport");
const { withQuietDatabases } = require("./healthSupport");

const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const FIXTURES = path.join(__dirname, "fixtures", "security");
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name + ".json"), "utf8"));
const MORNING = Date.parse("2026-11-30T04:45:00Z");

function harness(options) {
  const opts = options || {};
  const env = {
    accessList: [{ cidrBlock: "198.51.100.0/24", comment: "office", groupId: GROUP_ID }],
    accessListFailure: null,
    users: [],
    usersFailure: null,
    clusters: ["cluster1"],
    clustersFailure: null,
    auditing: { enabled: true, configurationType: "FILTER_BUILDER", auditAuthorizationSuccess: false },
    auditingFailure: null,
  };
  const clock = { t: opts.at || MORNING };
  const collections = {
    findings: fakeCollection("findings"),
    gateState: fakeCollection("gateState"),
    work: fakeCollection("work"),
    advisorTicks: fakeCollection("advisorTicks"),
  };
  const startRunCalls = [];
  const fail = (failure) => clone(failure);
  const reader = {
    async listDropIndexSuggestions() {
      return { ok: true, body: { unusedIndexes: [], redundantIndexes: [], hiddenIndexes: [] } };
    },
    async listClusterSuggestedIndexes() {
      return { ok: true, body: { shapes: [], suggestedIndexes: [] } };
    },
    async listAccessList() {
      if (env.accessListFailure) return fail(env.accessListFailure);
      return { ok: true, body: { results: clone(env.accessList), totalCount: env.accessList.length } };
    },
    async listDatabaseUsers() {
      if (env.usersFailure) return fail(env.usersFailure);
      return { ok: true, body: { results: clone(env.users), totalCount: env.users.length } };
    },
    async getCluster() {
      return { ok: true, body: { replicationSpecs: [] } };
    },
    async listGroupProcesses() {
      return { ok: true, body: { results: [{ id: "h:27017", userAlias: "cluster1-shard-00-00.abcde.mongodb.net", typeName: "REPLICA_PRIMARY" }] } };
    },
    async getProcessDiskMeasurements() {
      return { ok: true, body: { measurements: [] } };
    },
    async listClusters() {
      if (env.clustersFailure) return fail(env.clustersFailure);
      return { ok: true, body: { results: env.clusters.map((name) => ({ name })), totalCount: env.clusters.length } };
    },
    async getAuditing() {
      if (env.auditingFailure) return fail(env.auditingFailure);
      return { ok: true, body: clone(env.auditing) };
    },
  };
  withQuietDatabases(reader, "cluster1");
  const deps = {
    config: Object.assign({ groupId: GROUP_ID, clusterName: "cluster1" }, opts.config || {}),
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async () => {},
    startRun: async (request) => {
      startRunCalls.push(clone(request));
      return { state: "started", executionId: "exec-" + request.workId.slice(-6), sessionId: request.sessionId };
    },
  };
  return {
    env,
    clock,
    collections,
    startRunCalls,
    async tick() {
      await runAdvisor(deps);
      const ticks = collections.advisorTicks.docs;
      return ticks[ticks.length - 1];
    },
    findings(detector) {
      return collections.findings.docs.filter((doc) => doc.detector === detector);
    },
    finding(id) {
      return collections.findings.docs.find((doc) => doc._id === id);
    },
    spots() {
      const doc = collections.gateState.docs.find((d) => d._id === "blind:advisor");
      // The slow query read needs databaseName, which these tests leave unset on purpose.
      return doc ? doc.spots.filter((spot) => spot.source !== "Slow queries") : [];
    },
  };
}

function ids(findings) {
  return findings.map((finding) => finding._id).sort();
}

test("the access list with 0.0.0.0/0 raises one open-access finding and the temporary host a second; the Auto Setup entry raises nothing", async () => {
  const h = harness();
  h.env.accessList = fixture("accessList").results;
  await h.tick();
  assert.deepStrictEqual(ids(h.findings("access_list")), ["access_list:open:0.0.0.0/0", "access_list:temporary:203.0.113.10/32"]);
  const open = h.finding("access_list:open:0.0.0.0/0");
  assert.strictEqual(open.severity, "critical");
  assert.strictEqual(open.state, "open");
  assert.match(open.title, /0\.0\.0\.0\/0/);
  assert.match(open.title, /any address/);
  assert.match(open.title, /Fix: /);
  assert.strictEqual(open.evidence.cidrBlock, "0.0.0.0/0");
  const temporary = h.finding("access_list:temporary:203.0.113.10/32");
  assert.strictEqual(temporary.severity, "warn");
  assert.match(temporary.title, /load test host; remove at campaign teardown/);
  assert.match(temporary.title, /Fix: /);
});

test("an IPv6 /0 entry is open to the world too, and an entry past its deleteAfterDate is a finding", async () => {
  const h = harness();
  h.env.accessList = [
    { cidrBlock: "::/0", comment: "", groupId: GROUP_ID },
    { cidrBlock: "198.51.100.9/32", ipAddress: "198.51.100.9", comment: "contractor", deleteAfterDate: "2026-11-29T00:00:00Z", groupId: GROUP_ID },
    { cidrBlock: "198.51.100.10/32", ipAddress: "198.51.100.10", comment: "contractor", deleteAfterDate: "2026-12-05T00:00:00Z", groupId: GROUP_ID },
  ];
  await h.tick();
  assert.deepStrictEqual(ids(h.findings("access_list")), ["access_list:open:::/0", "access_list:temporary:198.51.100.9/32"]);
  assert.match(h.finding("access_list:temporary:198.51.100.9/32").title, /past its deleteAfterDate/);
});

test("a clean access list raises nothing, and an entry that leaves the list resolves its finding", async () => {
  const h = harness();
  assert.strictEqual((await h.tick()).cause, "no_change");
  assert.deepStrictEqual(h.collections.findings.docs, []);
  assert.deepStrictEqual(h.spots(), []);

  h.env.accessList = fixture("accessList").results;
  await h.tick();
  h.env.accessList = [{ cidrBlock: "198.51.100.0/24", comment: "office", groupId: GROUP_ID }];
  await h.tick();
  assert.strictEqual(h.finding("access_list:open:0.0.0.0/0").state, "resolved");
  assert.match(h.finding("access_list:open:0.0.0.0/0").resolution.observed, /no longer on the access list/);
});

test("users scoped to a cluster the project no longer has raise one finding each, and nothing else about them", async () => {
  const h = harness();
  h.env.users = fixture("databaseUsers").results;
  await h.tick();
  assert.deepStrictEqual(ids(h.findings("db_users")).filter((id) => /missing_cluster/.test(id)), [
    "db_users:missing_cluster:admin/user-a",
    "db_users:missing_cluster:admin/user-b",
    "db_users:missing_cluster:admin/user-c",
    "db_users:missing_cluster:admin/user-d",
  ]);
  const found = h.finding("db_users:missing_cluster:admin/user-a");
  assert.strictEqual(found.severity, "warn");
  assert.match(found.title, /user-a/);
  assert.match(found.title, /old-cluster/);
  assert.match(found.title, /no longer exist/);
  assert.match(found.title, /Fix: /);
  assert.deepStrictEqual(found.evidence.missingClusters, ["old-cluster"]);
});

test("atlasAdmin and write-anywhere roles are listed once as an info posture note", async () => {
  const h = harness();
  h.env.users = fixture("databaseUsers").results;
  await h.tick();
  const posture = h.findings("db_users").filter((finding) => /broad_roles/.test(finding._id));
  assert.strictEqual(posture.length, 1);
  assert.strictEqual(posture[0]._id, "db_users:broad_roles");
  assert.strictEqual(posture[0].severity, "info");
  assert.deepStrictEqual(posture[0].evidence.users.map((user) => user.username), ["owner-a", "user-d"]);
  assert.deepStrictEqual(posture[0].evidence.users[0].roles, ["atlasAdmin@admin"]);
  assert.match(posture[0].title, /owner-a/);
  assert.match(posture[0].title, /user-d/);
  assert.strictEqual(posture[0].tellPending, false);
});

test("a user scoped to a cluster that exists, with ordinary roles, raises nothing; a deleted user resolves its finding", async () => {
  const h = harness();
  const users = fixture("databaseUsers").results;
  h.env.users = [{ databaseName: "admin", username: "app-user", roles: [{ databaseName: "appdb", roleName: "readWrite" }], scopes: [{ name: "cluster1", type: "CLUSTER" }, { name: "stream1", type: "STREAM" }] }];
  await h.tick();
  assert.deepStrictEqual(h.findings("db_users"), []);

  h.env.users = users;
  await h.tick();
  h.env.users = [];
  await h.tick();
  assert.strictEqual(h.finding("db_users:missing_cluster:admin/user-a").state, "resolved");
  assert.strictEqual(h.finding("db_users:broad_roles").state, "resolved");
});

test("when the cluster list cannot be read the database users are a blind spot, not a guess", async () => {
  const h = harness();
  h.env.users = fixture("databaseUsers").results;
  h.env.clustersFailure = { ok: false, kind: "auth", status: 403 };
  const tick = await h.tick();
  assert.deepStrictEqual(h.findings("db_users"), []);
  assert.strictEqual(tick.detectors.db_users.status, "unavailable");
  assert.deepStrictEqual(h.spots(), [{ source: "Database users", reason: "Atlas refused access (403)", fix: "grant the signal service account the Project Read Only role." }]);
});

test("auditing off is one info posture note and clears when auditing is on", async () => {
  const h = harness();
  h.env.auditing = fixture("auditingOff");
  await h.tick();
  const found = h.finding("auditing:off");
  assert.strictEqual(found.severity, "info");
  assert.match(found.title, /auditing is off/);
  assert.match(found.title, /Fix: /);
  assert.strictEqual(found.tellPending, false);

  h.env.auditing = { enabled: true, configurationType: "FILTER_BUILDER", auditAuthorizationSuccess: false };
  await h.tick();
  assert.strictEqual(h.finding("auditing:off").state, "resolved");
});

test("a refused audit config stays unread because it needs Project Owner, with no advice to grant it, and raises nothing", async () => {
  const h = harness();
  h.env.auditingFailure = { ok: false, kind: "auth", status: 403 };
  const tick = await h.tick();
  assert.deepStrictEqual(h.findings("auditing"), []);
  assert.strictEqual(tick.cause, "no_change");
  assert.deepStrictEqual(h.spots(), [{ source: "Database auditing", reason: "left unread because it needs the Project Owner role" }]);
});

test("an answer without the enabled flag is not read as auditing off", async () => {
  const h = harness();
  h.env.auditing = { content: {}, status: 200 };
  const tick = await h.tick();
  assert.deepStrictEqual(h.findings("auditing"), []);
  assert.strictEqual(tick.detectors.auditing.status, "unavailable");
});

test("the line the owner reads for the unread audit config ends at the reason", async () => {
  const { blindSpotLine } = require("./blindSpots");
  const h = harness();
  h.env.auditingFailure = { ok: false, kind: "auth", status: 403 };
  await h.tick();
  assert.deepStrictEqual(h.spots().map(blindSpotLine), [
    "Cannot read: Database auditing: left unread because it needs the Project Owner role.",
  ]);
});
