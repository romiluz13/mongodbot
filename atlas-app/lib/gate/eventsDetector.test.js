"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { eventsDetector, DEFAULT_EVENT_SEVERITIES } = require("./eventsDetector");
const { normalizeConfig } = require("./gateCore");
const { clone } = require("./testSupport");
const { GROUP_ID, event, liveEventsBody } = require("./eventsSupport");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-27T10:00:00Z");
const AUTOSCALE = "COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE";

function config(overrides) {
  const zone = overrides && overrides.utcOffsetMinutes !== undefined ? {} : { timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" };
  return normalizeConfig(Object.assign({ groupId: GROUP_ID, clusterName: "shopcluster" }, zone, overrides || {}));
}

function fakeReader(pages) {
  const calls = [];
  return {
    calls,
    async listEvents(params) {
      calls.push(clone(params));
      const page = pages[calls.length - 1];
      return typeof page === "function" ? page(params) : { ok: true, body: clone(page) };
    },
  };
}

function manyEvents(count, start) {
  const results = [];
  for (let i = 0; i < count; i++) {
    results.push(event("7a1b2c3d4e5f6071829" + String(start + i).padStart(5, "0"), "2026-11-27T09:00:00Z", "INDEX_FAILED_INDEX_BUILD", "shopcluster"));
  }
  return { links: [], results, totalCount: 0 };
}

async function read(pages, options) {
  const opts = options || {};
  const reader = fakeReader(pages);
  const result = await eventsDetector.read({ reader }, opts.config || config(), opts.state || {}, opts.at || NOW);
  return { result, reader };
}

test("the live-like body gives one finding per type on the watched cluster and one for the project, and ignores the other clusters, an event with no type and a type off the list", async () => {
  const { result } = await read([liveEventsBody()]);
  assert.strictEqual(result.ok, true);
  const byId = {};
  result.candidates.forEach((c) => {
    byId[c.fingerprint] = c;
  });
  assert.deepStrictEqual(Object.keys(byId).sort(), [
    "event:project:GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING",
    "event:shopcluster:CLUSTER_UPDATE_COMPLETED",
    "event:shopcluster:" + AUTOSCALE,
  ]);
  const autoscale = byId["event:shopcluster:" + AUTOSCALE];
  assert.strictEqual(autoscale.severity, "warn");
  assert.deepStrictEqual(autoscale.evidence, {
    count: 1,
    firstCreated: "2026-11-23T11:02:39.000Z",
    lastCreated: "2026-11-23T11:02:39.000Z",
    latestEventId: "6a1b2c3d4e5f607182930001",
  });
  assert.strictEqual(autoscale.lastSeen.getTime(), Date.parse("2026-11-23T11:02:39Z"));
  assert.strictEqual(autoscale.title, AUTOSCALE + " on shopcluster: 1 event, last 2026-11-23 13:02 Israel time");

  const update = byId["event:shopcluster:CLUSTER_UPDATE_COMPLETED"];
  assert.strictEqual(update.severity, "info");
  assert.deepStrictEqual(update.evidence, {
    count: 2,
    firstCreated: "2026-11-24T08:00:00.000Z",
    lastCreated: "2026-11-25T08:30:00.000Z",
    latestEventId: "6a1b2c3d4e5f607182930003",
  });
  assert.strictEqual(update.title, "CLUSTER_UPDATE_COMPLETED on shopcluster: 2 events, last 2026-11-25 10:30 Israel time");

  const project = byId["event:project:GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING"];
  assert.strictEqual(project.severity, "warn");
  assert.strictEqual(project.title, "GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING on the project: 1 event, last 2026-11-26 12:00 Israel time");
});

test("an empty answer is a complete read with no candidates", async () => {
  const { result } = await read([{ links: [], results: [], totalCount: 0 }]);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.candidates, []);
});

test("the read asks for the allow list, no cluster filter, 500 per page and no count, in the documented 2023-01-01 operation", async () => {
  const { reader } = await read([liveEventsBody()]);
  assert.deepStrictEqual(reader.calls, [
    {
      groupId: GROUP_ID,
      eventType: Object.keys(DEFAULT_EVENT_SEVERITIES),
      minDate: new Date(NOW - 7 * DAY).toISOString(),
      pageNum: 1,
      itemsPerPage: 500,
      includeCount: false,
    },
  ]);
});

test("the default allow list holds the fourteen types with their severities", () => {
  assert.deepStrictEqual(DEFAULT_EVENT_SEVERITIES, {
    COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE: "warn",
    DISK_AUTO_SCALE_MAX_DISK_SIZE_FAIL: "critical",
    INDEX_FAILED_INDEX_BUILD: "warn",
    FTS_INDEX_STALE: "warn",
    FTS_INDEX_BUILD_FAILED: "warn",
    HOST_MONGOT_CRASHING_OOM: "critical",
    GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING: "warn",
    COMPUTE_AUTO_SCALE_INITIATED_BASE: "info",
    CLUSTER_UPDATE_COMPLETED: "info",
    CLUSTER_DELETED: "critical",
    PROJECT_SCHEDULED_MAINTENANCE: "warn",
    CPS_SNAPSHOT_FAILED: "warn",
    CPS_SNAPSHOT_FALLBACK_FAILED: "warn",
    CPS_COPY_SNAPSHOT_FAILED: "warn",
  });
});

test("the allow list, its severities and both windows come from configuration, with defaults", async () => {
  const defaults = config();
  assert.deepStrictEqual(defaults.eventSeverities, DEFAULT_EVENT_SEVERITIES);
  assert.strictEqual(defaults.eventResolveDays, 3);
  assert.strictEqual(defaults.eventFirstLookbackDays, 7);

  const custom = config({ eventSeverities: { HOST_DOWN: "critical", [AUTOSCALE]: "info" }, eventResolveDays: 5, eventFirstLookbackDays: 2 });
  assert.deepStrictEqual(custom.eventSeverities, { HOST_DOWN: "critical", [AUTOSCALE]: "info" });
  const { result, reader } = await read([liveEventsBody()], { config: custom });
  assert.deepStrictEqual(reader.calls[0].eventType, ["HOST_DOWN", AUTOSCALE]);
  assert.strictEqual(reader.calls[0].minDate, new Date(NOW - 2 * DAY).toISOString());
  const severities = {};
  result.candidates.forEach((c) => {
    severities[c.fingerprint] = c.severity;
  });
  assert.deepStrictEqual(severities, { "event:shopcluster:HOST_DOWN": "critical", ["event:shopcluster:" + AUTOSCALE]: "info" });
  assert.throws(() => config({ eventSeverities: { HOST_DOWN: "urgent" } }), /eventSeverities.*HOST_DOWN.*info, warn or critical/);
});

test("after a successful read the next one starts ten minutes before it, and the first look-back is only used when there is no last read", async () => {
  const lastReadAt = new Date(NOW - 30 * 60000);
  const { reader } = await read([liveEventsBody()], { state: { lastReadAt } });
  assert.strictEqual(reader.calls[0].minDate, new Date(NOW - 40 * 60000).toISOString());
});

test("an event id already counted is not counted again, and only ids the next read can meet again are remembered", async () => {
  const body = liveEventsBody();
  const recent = event("8a1b2c3d4e5f607182930001", new Date(NOW - 5 * 60000).toISOString(), "INDEX_FAILED_INDEX_BUILD", "shopcluster");
  const late = event("8a1b2c3d4e5f607182930002", new Date(NOW - 2 * 60000).toISOString(), "INDEX_FAILED_INDEX_BUILD", "shopcluster");
  body.results.push(recent, late);
  const first = await read([body], { state: { lastReadAt: new Date(NOW - 30 * 60000) } });
  const failed = first.result.candidates.find((c) => c.fingerprint === "event:shopcluster:INDEX_FAILED_INDEX_BUILD");
  assert.strictEqual(failed.evidence.count, 2);
  assert.deepStrictEqual(first.result.seenEvents.map((e) => e.id).sort(), ["8a1b2c3d4e5f607182930001", "8a1b2c3d4e5f607182930002"]);

  const again = await read([body], { state: { lastReadAt: new Date(NOW), seenEvents: first.result.seenEvents }, at: NOW + 30 * 60000 });
  assert.strictEqual(again.result.candidates.find((c) => c.fingerprint === "event:shopcluster:INDEX_FAILED_INDEX_BUILD"), undefined);
  assert.deepStrictEqual(again.result.seenEvents, [], "the events are older than the next overlap, so nothing is kept");

  const overlap = await read([body], { state: { lastReadAt: new Date(NOW), seenEvents: [first.result.seenEvents[0]] }, at: NOW + 3 * 60000 });
  const counted = overlap.result.candidates.find((c) => c.fingerprint === "event:shopcluster:INDEX_FAILED_INDEX_BUILD");
  assert.strictEqual(counted.evidence.count, 1);
  assert.strictEqual(counted.evidence.latestEventId, "8a1b2c3d4e5f607182930002");
});

test("a full page asks for the next one and a short page ends the read", async () => {
  const { result, reader } = await read([manyEvents(500, 0), manyEvents(120, 500)]);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(reader.calls.map((c) => c.pageNum), [1, 2]);
  assert.strictEqual(result.candidates[0].evidence.count, 620);
});

test("five full pages make the read incomplete, and an incomplete read counts nothing", async () => {
  const pages = [0, 1, 2, 3, 4, 5].map((i) => manyEvents(500, i * 500));
  const { result, reader } = await read(pages);
  assert.deepStrictEqual(reader.calls.map((c) => c.pageNum), [1, 2, 3, 4, 5]);
  assert.deepStrictEqual(result, { ok: false, kind: "page_cap" });
});

test("a failed page, a 429 and an answer without a results list are incomplete reads that keep their cause", async () => {
  const limited = await read([{ ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 90 }].map((r) => () => r));
  assert.deepStrictEqual(limited.result, { ok: false, kind: "rate_limited", status: 429, retryAfterSeconds: 90 });

  const midway = await read([manyEvents(500, 0), () => ({ ok: false, kind: "http_error", status: 500 })]);
  assert.deepStrictEqual(midway.result, { ok: false, kind: "http_error", status: 500, retryAfterSeconds: undefined });

  const enveloped = await read([{ content: liveEventsBody(), status: 200 }]);
  assert.deepStrictEqual(enveloped.result, { ok: false, kind: "bad_response" });
});

test("an event whose created time cannot be parsed is counted at the read time, not dropped or crashed on", async () => {
  const body = { links: [], totalCount: 2, results: [{ eventTypeName: AUTOSCALE, clusterName: "shopcluster", id: "9a1b2c3d4e5f607182930001", created: "not a date" }] };
  const { result } = await read([body]);
  assert.strictEqual(result.candidates[0].evidence.lastCreated, new Date(NOW).toISOString());
});

test("a finding of a moment resolves only after the configured days without a recurrence, and says since when", () => {
  const cfg = config({ eventResolveDays: 3 });
  const finding = { lastSeen: new Date(Date.parse("2026-11-23T11:02:39Z")) };
  const last = finding.lastSeen.getTime();
  assert.strictEqual(eventsDetector.shouldResolve(cfg)(finding, last + 3 * DAY - 1), false);
  assert.strictEqual(eventsDetector.shouldResolve(cfg)(finding, last + 3 * DAY), true);
  assert.deepStrictEqual(eventsDetector.describeResolution(finding, undefined, config()), { observed: "no recurrence since 2026-11-23 13:02 Israel time" });
});

test("an event in summer time is titled and resolved at UTC+3, not at the winter UTC+2", async () => {
  const summer = "2027-07-01T11:02:39Z";
  const { result } = await read([{ links: [], results: [event("6a1b2c3d4e5f607182930001", summer, AUTOSCALE, "shopcluster")], totalCount: 1 }], { at: Date.parse("2027-07-01T12:00:00Z") });
  assert.strictEqual(result.candidates[0].title, AUTOSCALE + " on shopcluster: 1 event, last 2027-07-01 14:02 Israel time");
  assert.deepStrictEqual(eventsDetector.describeResolution({ lastSeen: new Date(Date.parse(summer)) }, undefined, config()), { observed: "no recurrence since 2027-07-01 14:02 Israel time" });
});

test("an explicit utcOffsetMinutes in the config still decides the stamp, labelled with its offset", async () => {
  const cfg = config({ utcOffsetMinutes: 60 });
  const { result } = await read([liveEventsBody()], { config: cfg });
  const autoscale = result.candidates.find((c) => c.fingerprint === "event:shopcluster:" + AUTOSCALE);
  assert.strictEqual(autoscale.title, AUTOSCALE + " on shopcluster: 1 event, last 2026-11-23 12:02 UTC+1");
});

test("a finding still waiting to be told never resolves, however long ago its last event was; one that is not waiting resolves as before", () => {
  const cfg = config({ eventResolveDays: 3 });
  const last = Date.parse("2026-11-23T11:02:39Z");
  const waiting = { lastSeen: new Date(last), tellPending: true };
  const told = { lastSeen: new Date(last), tellPending: false };
  assert.strictEqual(eventsDetector.shouldResolve(cfg)(waiting, last + 30 * DAY), false);
  assert.strictEqual(eventsDetector.shouldResolve(cfg)(told, last + 3 * DAY), true);
});

// The owner's acknowledge or snooze leaves tellPending as it was, and the lifecycle never tells such a finding, so it must not wait to be told.
test("a held finding that the owner acknowledged or snoozed resolves like a told one", () => {
  const cfg = config({ eventResolveDays: 3 });
  const last = Date.parse("2026-11-23T11:02:39Z");
  for (const state of ["acknowledged", "snoozed"]) {
    const held = { lastSeen: new Date(last), tellPending: true, state };
    assert.strictEqual(eventsDetector.shouldResolve(cfg)(held, last + 3 * DAY), true, state);
    assert.strictEqual(eventsDetector.shouldResolve(cfg)(held, last + 3 * DAY - 1), false, state);
  }
});

// The names come from the EventTypeForNdsGroup enum of the Atlas Administration API v2 spec. The live CLUSTER_DELETED event carries no clusterName.
const ADDED_TYPES = [
  ["CLUSTER_DELETED", "critical", undefined],
  ["PROJECT_SCHEDULED_MAINTENANCE", "warn", undefined],
  ["CPS_SNAPSHOT_FAILED", "warn", "shopcluster"],
  ["CPS_SNAPSHOT_FALLBACK_FAILED", "warn", "shopcluster"],
  ["CPS_COPY_SNAPSHOT_FAILED", "warn", "shopcluster"],
];

for (const [type, severity, cluster] of ADDED_TYPES) {
  test(type + " is on the default allowlist, is asked for, and becomes one " + severity + " finding", async () => {
    const created = new Date(NOW - 5 * 60000).toISOString();
    const { result, reader } = await read([{ links: [], results: [event("6a1b2c3d4e5f6071829a0001", created, type, cluster)], totalCount: 1 }]);
    assert.ok(reader.calls[0].eventType.indexOf(type) !== -1);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.candidates.length, 1);
    const found = result.candidates[0];
    assert.strictEqual(found.fingerprint, "event:" + (cluster || "project") + ":" + type);
    assert.strictEqual(found.severity, severity);
    assert.match(found.title, new RegExp("^" + type + " on " + (cluster || "the project") + ": 1 event, last "));
  });
}
