"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { runAdvisor } = require("./advisorCore");
const { runSweep } = require("./sweepCore");
const { runGate } = require("./gateCore");
const { runBrief } = require("./briefCore");
const { clone, fakeCollection } = require("./testSupport");
const { slowLogReader } = require("./slowQuerySupport");
const { liveEventsBody } = require("./eventsSupport");
const { PRIMARY, SECONDARY_A, SECONDARY_B, vitalsReader, vitalsEnv } = require("./vitalsSupport");
const { withHealthyNodes, withQuietDatabases } = require("./healthSupport");

const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ADVISOR_TIME = Date.parse("2026-11-29T04:45:00Z");
const AUTH_401 = { ok: false, kind: "auth", status: 401 };

function calmNodes() {
  const calm = { SYSTEM_MEMORY_USED: [2000000] };
  return { [PRIMARY]: calm, [SECONDARY_A]: calm, [SECONDARY_B]: calm };
}

// One cluster, one gateState: the advisor, sweep and gate write what they could not read, the brief reads it.
function cluster(options) {
  const opts = options || {};
  const clock = { t: ADVISOR_TIME };
  const collections = {
    findings: fakeCollection("findings"),
    gateState: fakeCollection("gateState"),
    work: fakeCollection("work"),
    advisorTicks: fakeCollection("advisorTicks"),
    sweepTicks: fakeCollection("sweepTicks"),
    ticks: fakeCollection("ticks"),
    briefTicks: fakeCollection("briefTicks"),
    outbox: fakeCollection("outbox"),
    maintenanceRuns: fakeCollection("maintenance_runs"),
    memoryHealth: fakeCollection("memory_health"),
  };
  const env = { slowFailure: null, dropIndexFailure: null, eventsFailure: null, alertsFailure: null, slowRows: [] };
  const slow = slowLogReader({ rows: [], failure: () => env.slowFailure });
  const vitals = vitalsReader(vitalsEnv({ values: calmNodes() }), clock);
  const reader = Object.assign({}, slow, vitals, {
    async listDropIndexSuggestions() {
      if (env.dropIndexFailure) return clone(env.dropIndexFailure);
      return { ok: true, body: { unusedIndexes: [], redundantIndexes: [], hiddenIndexes: [] } };
    },
    async listClusterSuggestedIndexes() {
      return { ok: true, body: { shapes: [], suggestedIndexes: [] } };
    },
    async listAccessList() {
      return { ok: true, body: { results: [] } };
    },
    async listDatabaseUsers() {
      return { ok: true, body: { results: [] } };
    },
    async listClusters() {
      return { ok: true, body: { results: [] } };
    },
    async listAccessLogs() {
      return { ok: true, body: { accessLogs: [] } };
    },
    async getAuditing() {
      return { ok: true, body: { enabled: true } };
    },
    async listEvents() {
      if (env.eventsFailure) return clone(env.eventsFailure);
      return { ok: true, body: { links: [], results: liveEventsBody(clock.t).results, totalCount: 0 } };
    },
    async listAlerts() {
      if (env.alertsFailure) return clone(env.alertsFailure);
      return { ok: true, body: { links: [], results: [] } };
    },
  });
  withHealthyNodes(reader, clock);
  withQuietDatabases(reader, "shopcluster");
  const notices = [];
  const deps = {
    config: Object.assign({ groupId: GROUP_ID, clusterName: "shopcluster", databaseName: "shopdb", quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 120 }, opts.config || {}),
    reader,
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async (notice) => {
      notices.push(clone(notice));
    },
    startRun: async ({ workId, sessionId }) => ({ state: "started", executionId: "exec-" + workId.slice(-6), sessionId }),
  };
  return {
    env,
    clock,
    collections,
    notices,
    deps,
    advisor: () => runAdvisor(deps),
    sweep: () => runSweep(deps),
    gate: () => runGate(deps),
    async brief() {
      clock.t = Math.floor(clock.t / DAY) * DAY + 5 * HOUR;
      // The database checks have just run, as they have on a live install: these tests are about the other sources.
      const swept = collections.gateState.docs.find((doc) => doc._id === "sweep");
      if (swept) swept.ranAt = new Date(clock.t - 60000);
      else collections.gateState.docs.push({ _id: "sweep", ranAt: new Date(clock.t - 60000) });
      await runBrief(deps);
      const sent = notices.filter((notice) => /^brief:/.test(notice.cause));
      return sent[sent.length - 1].text;
    },
    nextDay() {
      clock.t += DAY;
    },
  };
}

test("a slow query log refused with 401 shows in the brief with the source, the reason and the role to grant", async () => {
  const c = cluster();
  c.env.slowFailure = AUTH_401;
  await c.advisor();
  await c.gate();
  const text = await c.brief();
  assert.strictEqual(
    text,
    [
      "Morning brief, shopcluster: nothing new, open or resolved, but 1 source could not be read.",
      "Cannot read: Slow queries: Atlas refused access (401). Fix: grant the signal service account the Project Observability Viewer role.",
    ].join("\n")
  );
});

test("a source refused for this machine's address says so and names the access list", async () => {
  const c = cluster();
  c.env.slowFailure = { ok: false, kind: "ip_not_allowed", status: 403, address: "203.0.113.7" };
  await c.advisor();
  await c.gate();
  const text = await c.brief();
  assert.match(text, /Cannot read: Slow queries: Atlas does not allow this computer's address \(203\.0\.113\.7\)\. Fix: add it to the service account's access list in Atlas\./);
});

test("a source that reads again drops off the next brief", async () => {
  const c = cluster();
  c.env.slowFailure = AUTH_401;
  await c.advisor();
  assert.match(await c.brief(), /Cannot read: Slow queries/);

  c.env.slowFailure = null;
  c.nextDay();
  c.clock.t = Math.floor(c.clock.t / DAY) * DAY + 4 * HOUR + 45 * 60 * 1000;
  await c.advisor();
  await c.gate();
  assert.strictEqual(await c.brief(), "Morning brief, shopcluster: all quiet. Nothing new, open or resolved since 2026-11-29.");
});

test("slow queries that were skipped because no database is configured say what to set", async () => {
  const c = cluster({ config: { databaseName: undefined } });
  await c.advisor();
  assert.match(await c.brief(), /Cannot read: Slow queries: no database is configured to read\. Fix: set databaseName in gateConfig\./);
});

test("each source the advisor, sweep and gate could not read gets its own line, and a rate limit says it retries by itself", async () => {
  const c = cluster();
  c.env.dropIndexFailure = AUTH_401;
  c.env.eventsFailure = { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 55 };
  c.env.alertsFailure = AUTH_401;
  await c.advisor();
  await c.sweep();
  await c.gate();
  const lines = (await c.brief()).split("\n");
  assert.deepStrictEqual(lines.slice(1).filter((line) => /^Cannot read/.test(line)).sort(), [
    "Cannot read: Alerts: Atlas refused access (401). Fix: grant the signal service account the Project Read Only role.",
    "Cannot read: Atlas events: Atlas is limiting requests (429). Fix: none, it retries by itself.",
    "Cannot read: Unused index suggestions: Atlas refused access (401). Fix: grant the signal service account the Project Read Only role.",
  ]);
  assert.match(lines[0], /but 3 sources could not be read\.$/);
});

test("a finding in the brief and a blind spot appear together", async () => {
  const c = cluster();
  c.env.slowFailure = AUTH_401;
  await c.advisor();
  await c.collections.findings.insertOne({
    _id: "f1",
    detector: "drop_index",
    severity: "warn",
    state: "open",
    snoozedUntil: null,
    firstSeen: new Date(ADVISOR_TIME - HOUR),
    lastSeen: new Date(ADVISOR_TIME - HOUR),
    lastToldAt: null,
    toldCount: 0,
    evidence: {},
    title: "Unused index a_idx on shop.orders",
    resolvedAt: null,
    resolution: null,
    tellPending: false,
  });
  const lines = (await c.brief()).split("\n");
  assert.strictEqual(lines[0], "Morning brief, shopcluster:");
  assert.strictEqual(lines[1], "New: Unused index a_idx on shop.orders");
  assert.match(lines[2], /^Cannot read: Slow queries/);
});

test("under the local runner a configuration cause names the key and the file; a cloud app keeps its wording", () => {
  const { blindSpot } = require("./blindSpots");
  assert.strictEqual(blindSpot("S", "R", { kind: "config_error" }, true).fix, "check gateConfig.clusterName and gateConfig.databaseName in values.json in the runner's directory.");
  assert.strictEqual(blindSpot("S", "R", { kind: "no_processes" }, true).fix, "check gateConfig.clusterName in values.json in the runner's directory.");
  assert.strictEqual(blindSpot("S", "R", { kind: "config_error" }).fix, "check the cluster and database names in gateConfig.");
  assert.strictEqual(blindSpot("S", "R", { kind: "bad_response" }).fix, "tell the engineer if it lasts.");
});

test("a stalled extraction is named as memory extraction, since the owner's local time, and a search failure keeps its wording", () => {
  const { memoryLine } = require("./blindSpots");
  const since = new Date("2026-11-27T03:00:00Z");
  const israel = { timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" };
  assert.strictEqual(
    memoryLine({ reason: "extraction stalled", since }, israel),
    "Memory extraction: stalled since 2026-11-27 05:00 Israel time: the memory server is not working through its extraction queue. Fix: read the memory server log (docker logs mongodbot-memory-server 2>&1 | cat -v)."
  );
  assert.match(memoryLine({ reason: "timeout", since }, israel), /^Memory search: not working since 2026-11-27 05:00 Israel time: the memory server did not answer in time\. /);
});

test("a failed extraction canary is told as the daily test that failed, not as a stalled queue", () => {
  const { memoryLine, memoryHeadline } = require("./blindSpots");
  const since = new Date("2026-11-27T03:00:00Z");
  const israel = { timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" };
  assert.strictEqual(
    memoryLine({ reason: "canary not extracted", since }, israel),
    "Memory extraction: failing since 2026-11-27 05:00 Israel time: MongoDBot's daily test exchange was not turned into a memory within 30 minutes. Fix: read the memory server log (docker logs mongodbot-memory-server 2>&1 | cat -v) and check the extraction LLM key."
  );
  assert.match(memoryLine({ reason: "canary not extracted", since }, israel, true), / check the key that memory\.extraction_llm in project-config\.yaml names, in agents\/mongodbot\/\.env\.$/);
  assert.strictEqual(
    memoryLine({ reason: "canary not sent", since }, israel, true),
    "Memory extraction: failing since 2026-11-27 05:00 Israel time: the memory server did not take MongoDBot's daily test exchange. Fix: read the memory server log (docker logs mongodbot-memory-server 2>&1 | cat -v)."
  );
  assert.strictEqual(memoryHeadline({ reason: "canary not extracted" }), "memory extraction failed its daily test");
  assert.strictEqual(memoryHeadline({ reason: "canary not sent" }), "memory extraction failed its daily test");
  assert.strictEqual(memoryHeadline({ reason: "extraction stalled" }), "memory extraction is stalled");
});
