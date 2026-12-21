"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { runSweep } = require("./sweepCore");
const { runAdvisor } = require("./advisorCore");
const { shortTitle } = require("./learnedPing");
const { clone, fakeCollection } = require("./testSupport");
const { GROUP_ID } = require("./eventsSupport");
const { PRIMARY, SECONDARY_A, SECONDARY_B, vitalsReader, vitalsEnv } = require("./vitalsSupport");
const { withHealthyNodes, withQuietDatabases } = require("./healthSupport");

const fixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "security", name + ".json"), "utf8"));
const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
const MORNING = Date.parse("2026-11-30T04:45:00Z");
const ATTACKER = "198.51.100.77";

function calmNodes() {
  const calm = { SYSTEM_MEMORY_USED: [2000000] };
  return { [PRIMARY]: calm, [SECONDARY_A]: calm, [SECONDARY_B]: calm };
}

// The failed-login read belongs to the 30-minute sweep: a burst reaches the owner at the next check, not at the next morning's advisor.
function harness(options) {
  const opts = options || {};
  const env = { logs: [], logsFailure: null, vitals: vitalsEnv({ values: calmNodes() }) };
  const clock = { t: opts.at || MORNING };
  const collections = {
    findings: fakeCollection("findings"),
    gateState: fakeCollection("gateState"),
    work: fakeCollection("work"),
    sweepTicks: fakeCollection("sweepTicks"),
    advisorTicks: fakeCollection("advisorTicks"),
  };
  const startRunCalls = [];
  const logCalls = [];
  const reader = Object.assign(vitalsReader(env.vitals, clock), {
    async listEvents() {
      return { ok: true, body: { links: [], results: [], totalCount: 0 } };
    },
    async listAccessLogs(params) {
      logCalls.push(clone(params));
      if (env.logsFailure) return clone(env.logsFailure);
      const inside = env.logs.filter((entry) => {
        const t = Date.parse(entry.timestamp);
        return t >= params.start && t <= params.end;
      });
      return { ok: true, body: { accessLogs: clone(inside) } };
    },
    async listDropIndexSuggestions() {
      return { ok: true, body: { unusedIndexes: [], redundantIndexes: [], hiddenIndexes: [] } };
    },
    async listClusterSuggestedIndexes() {
      return { ok: true, body: { shapes: [], suggestedIndexes: [] } };
    },
    async listAccessList() {
      return { ok: true, body: { results: [], totalCount: 0 } };
    },
    async listDatabaseUsers() {
      return { ok: true, body: { results: [], totalCount: 0 } };
    },
    async listClusters() {
      return { ok: true, body: { results: [{ name: "shopcluster" }], totalCount: 1 } };
    },
    async getAuditing() {
      return { ok: true, body: { enabled: true } };
    },
  });
  withHealthyNodes(reader, clock);
  withQuietDatabases(reader, "shopcluster");
  const deps = {
    config: Object.assign({ groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" }, opts.config || {}),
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
    logCalls,
    async sweep() {
      await runSweep(deps);
      const ticks = collections.sweepTicks.docs;
      return ticks[ticks.length - 1];
    },
    async advise() {
      await runAdvisor(deps);
      const ticks = collections.advisorTicks.docs;
      return ticks[ticks.length - 1];
    },
    findings() {
      return collections.findings.docs.filter((doc) => doc.detector === "failed_logins");
    },
    finding(id) {
      return collections.findings.docs.find((doc) => doc._id === id);
    },
    spots() {
      const doc = collections.gateState.docs.find((d) => d._id === "blind:sweep");
      return doc ? doc.spots : [];
    },
  };
}

function ids(findings) {
  return findings.map((finding) => finding._id).sort();
}

test("a failed-login burst is raised by the sweep and told in a findings_delta run, with its count, address, user and Israel times", async () => {
  const h = harness({ config: { failedLoginWindowHours: 72 } });
  h.env.logs = fixture("accessLogsFailed").accessLogs;
  const tick = await h.sweep();
  assert.deepStrictEqual(h.logCalls, [{ groupId: GROUP_ID, clusterName: "shopcluster", authResult: false, start: MORNING - 72 * HOUR, end: MORNING, nLogs: 20000 }]);
  assert.strictEqual(tick.detectors.failed_logins.status, "read");
  assert.strictEqual(tick.detectors.failed_logins.failedCount, 49, "48 from the attacker and the one abandoned attempt by another address");
  assert.strictEqual(tick.cause, "wake");
  const found = h.findings();
  assert.deepStrictEqual(ids(found), ["failed_logins:ip:" + ATTACKER]);
  assert.strictEqual(found[0].severity, "warn");
  assert.strictEqual(found[0].evidence.count, 48);
  assert.strictEqual(found[0].evidence.ip, ATTACKER);
  assert.deepStrictEqual(found[0].evidence.users, ["guess-admin"]);
  assert.strictEqual(found[0].evidence.firstAt, "2026-11-28 23:06 Israel time");
  assert.strictEqual(found[0].evidence.lastAt, "2026-11-30 00:07 Israel time");
  assert.match(found[0].title, /48 failed logins from 198\.51\.100\.77 for user guess-admin/);
  assert.strictEqual(found[0].toldCount, 1);
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("the daily advisor no longer reads the access logs; the other security detectors stay in it", async () => {
  const h = harness({ config: { failedLoginWindowHours: 72 } });
  h.env.logs = fixture("accessLogsFailed").accessLogs;
  const tick = await h.advise();
  assert.strictEqual(h.logCalls.length, 0);
  assert.strictEqual(tick.detectors.failed_logins, undefined);
  ["access_list", "db_users", "auditing"].forEach((name) => assert.strictEqual(tick.detectors[name].status, "read", name));
  assert.deepStrictEqual(h.findings(), []);
});

test("only failed attempts count, even when Atlas hands back successful ones", async () => {
  const h = harness({ config: { failedLoginWindowHours: 72 } });
  const logs = fixture("accessLogsFailed").accessLogs;
  const successes = logs.slice(0, 30).map((entry) => Object.assign({}, entry, { authResult: true, failureReason: null }));
  h.env.logs = logs.concat(successes);
  await h.sweep();
  assert.strictEqual(h.finding("failed_logins:ip:" + ATTACKER).evidence.count, 48);
});

test("with the default 24 hour window only the last day's failures are counted", async () => {
  const h = harness();
  h.env.logs = fixture("accessLogsFailed").accessLogs;
  await h.sweep();
  assert.strictEqual(h.logCalls[0].start, MORNING - 24 * HOUR);
  assert.strictEqual(h.finding("failed_logins:ip:" + ATTACKER).evidence.count, 24);
});

test("a burst is told once; a sweep half an hour later with the same logs updates it without telling again", async () => {
  const h = harness({ config: { failedLoginWindowHours: 72 } });
  h.env.logs = fixture("accessLogsFailed").accessLogs;
  await h.sweep();
  h.clock.t += 30 * MIN;
  const second = await h.sweep();
  assert.strictEqual(second.cause, "no_change");
  assert.strictEqual(h.startRunCalls.length, 1);
  assert.strictEqual(h.finding("failed_logins:ip:" + ATTACKER).toldCount, 1);
});

test("a burst that fades below the threshold stays one open finding with the new count, and one absent on a later sweep resolves", async () => {
  const h = harness({ config: { failedLoginWindowHours: 72, failedLoginBurstMin: 30 } });
  h.env.logs = fixture("accessLogsFailed").accessLogs;
  await h.sweep();
  assert.strictEqual(h.finding("failed_logins:ip:" + ATTACKER).evidence.count, 48);

  h.clock.t = Date.parse("2026-12-02T21:30:00Z");
  await h.sweep();
  const sustained = h.finding("failed_logins:ip:" + ATTACKER);
  assert.strictEqual(sustained.state, "open");
  assert.strictEqual(sustained.evidence.count, 16);
  assert.strictEqual(sustained.toldCount, 1);
  assert.strictEqual(h.findings().length, 1);
  assert.strictEqual(h.startRunCalls.length, 1);

  h.clock.t = Date.parse("2026-12-04T06:00:00Z");
  await h.sweep();
  const resolved = h.finding("failed_logins:ip:" + ATTACKER);
  assert.strictEqual(resolved.state, "resolved");
  assert.match(resolved.resolution.observed, /no failed logins from this address/);
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("one address below the threshold raises nothing: the fixture's single abandoned attempt by another address is ignored", async () => {
  const h = harness({ config: { failedLoginWindowHours: 72 } });
  h.env.logs = fixture("accessLogsFailed").accessLogs;
  await h.sweep();
  assert.strictEqual(h.finding("failed_logins:ip:203.0.113.10"), undefined);
  assert.strictEqual(h.finding("failed_logins:user:owner-a"), undefined);
});

test("failures against one user from many addresses raise one user finding and no address finding", async () => {
  const h = harness();
  const base = Date.parse("2026-11-30T03:00:00Z");
  for (let i = 0; i < 12; i++) {
    h.env.logs.push({ authResult: false, authSource: "admin", failureReason: "AuthenticationFailed", ipAddress: "198.51.100." + (100 + i), username: "app-user", timestamp: new Date(base + i * 1000).toUTCString() });
  }
  await h.sweep();
  assert.deepStrictEqual(ids(h.findings()), ["failed_logins:user:app-user"]);
  const found = h.finding("failed_logins:user:app-user");
  assert.strictEqual(found.evidence.count, 12);
  assert.strictEqual(found.evidence.addressCount, 12);
  assert.match(found.title, /12 failed logins for user app-user from 12 addresses/);
});

test("a 403 on the access logs is a blind spot naming the role, raises nothing and leaves an open finding alone", async () => {
  const { blindSpotLine } = require("./blindSpots");
  const h = harness({ config: { failedLoginWindowHours: 72 } });
  h.env.logs = fixture("accessLogsFailed").accessLogs;
  await h.sweep();
  h.env.logsFailure = { ok: false, kind: "auth", status: 403 };
  const tick = await h.sweep();
  assert.deepStrictEqual(tick.detectors.failed_logins, { status: "skipped" });
  assert.deepStrictEqual(h.spots().map(blindSpotLine), [
    "Cannot read: Database access history: Atlas refused access (403). Fix: grant the signal service account the Project Cluster Log Viewer role.",
  ]);
  assert.strictEqual(h.finding("failed_logins:ip:" + ATTACKER).state, "open");
});

test("a 403 on the access logs from a fresh start raises no finding at all", async () => {
  const h = harness();
  h.env.logsFailure = { ok: false, kind: "auth", status: 403 };
  await h.sweep();
  assert.deepStrictEqual(h.findings(), []);
  assert.strictEqual(h.spots().length, 1);
});

test("a read that returns the 20000-line maximum raises what it saw and resolves nothing", async () => {
  const h = harness({ config: { failedLoginWindowHours: 72, failedLoginBurstMin: 30 } });
  h.env.logs = fixture("accessLogsFailed").accessLogs;
  await h.sweep();
  assert.strictEqual(h.finding("failed_logins:ip:" + ATTACKER).state, "open");
  const noise = [];
  for (let i = 0; i < 20000; i++) {
    noise.push({ authResult: false, authSource: "admin", failureReason: "x", ipAddress: "192.0.2." + (i % 250), username: "u" + i, timestamp: "Mon Nov 30 03:00:00 GMT 2026" });
  }
  h.env.logs = noise;
  const tick = await h.sweep();
  assert.strictEqual(h.finding("failed_logins:ip:" + ATTACKER).state, "open");
  assert.match(tick.detectors.failed_logins.held, /20000/);
});

function attempts(count, ipAddress, username, from) {
  return Array.from({ length: count }, (_, i) => ({ authResult: false, authSource: "admin", failureReason: "AuthenticationAbandoned", ipAddress, username, timestamp: new Date(from + i * 1000).toUTCString() }));
}
const EARLY = Date.parse("2026-11-30T03:00:00Z");

test("mms-automation failing from loopback is one info finding that wakes nothing; its few other addresses raise no second finding", async () => {
  const h = harness();
  h.env.logs = attempts(861, "127.0.0.1", "mms-automation", EARLY).concat(attempts(3, "198.51.100.1", "mms-automation", EARLY), attempts(2, "198.51.100.2", "mms-automation", EARLY));
  await h.sweep();
  assert.deepStrictEqual(ids(h.findings()), ["failed_logins:ip:127.0.0.1"]);
  const found = h.findings()[0];
  assert.strictEqual(found.severity, "info");
  assert.strictEqual(h.startRunCalls.length, 0);
  assert.strictEqual(
    found.title,
    "861 failed logins from 127.0.0.1, the database server's own loopback address, for user mms-automation in the last 24 h, last 2026-11-30 05:14 Israel time. These started on the database server itself, so the IP access list does not apply. mms-automation is the name MongoDB's automation creates for its agent, so this is most likely Atlas's own; if it keeps growing, ask MongoDB support."
  );
});

test("any other user failing from loopback stays a warning, with no access list advice", async () => {
  const h = harness();
  h.env.logs = attempts(12, "::1", "app-user", EARLY);
  await h.sweep();
  const found = h.finding("failed_logins:ip:::1");
  assert.strictEqual(found.severity, "warn");
  assert.match(found.title, /own loopback address, for user app-user .*the IP access list does not apply\. If you do not know what runs there, ask MongoDB support\.$/);
});

test("mms-automation from an address that is not loopback stays a warning with the access list advice", async () => {
  const h = harness();
  h.env.logs = attempts(12, "198.51.100.9", "mms-automation", EARLY);
  await h.sweep();
  const found = h.finding("failed_logins:ip:198.51.100.9");
  assert.strictEqual(found.severity, "warn");
  assert.match(found.title, /Fix: if these are not yours, limit the IP access list to known addresses; if the user is one of yours, change its password\.$/);
});

test("a user finding counts only addresses without their own finding, keeps the smaller numbers below the burst, and resolves when none are left", async () => {
  const h = harness();
  const spread = (count) => Array.from({ length: count }, (_, i) => attempts(1, "198.51.100." + (50 + i), "app-user", EARLY + i * 1000)[0]);
  const burst = attempts(40, "203.0.113.5", "app-user", EARLY);

  h.env.logs = burst.concat(spread(11));
  await h.sweep();
  assert.deepStrictEqual(ids(h.findings()), ["failed_logins:ip:203.0.113.5", "failed_logins:user:app-user"]);
  const user = () => h.finding("failed_logins:user:app-user");
  assert.strictEqual(user().evidence.count, 11);
  assert.match(user().title, /^11 failed logins for user app-user from 11 addresses besides those listed separately /);

  h.env.logs = burst.concat(spread(4));
  await h.sweep();
  assert.strictEqual(user().state, "open");
  assert.strictEqual(user().evidence.count, 4);
  assert.match(user().title, /^4 failed logins for user app-user from 4 addresses besides those listed separately /);

  h.env.logs = burst;
  await h.sweep();
  assert.strictEqual(user().state, "resolved");
  assert.strictEqual(user().resolution.observed, "no failed logins for this user besides any listed under their own address in the last 24 h");
  assert.strictEqual(h.finding("failed_logins:ip:203.0.113.5").state, "open");
});

test("an info finding that another user joins below the burst is still told when the burst comes", async () => {
  const h = harness();
  h.env.logs = attempts(12, "127.0.0.1", "mms-automation", EARLY);
  await h.sweep();
  h.env.logs = attempts(2, "127.0.0.1", "mms-automation", EARLY).concat(attempts(1, "127.0.0.1", "app-user", EARLY + 60000));
  await h.sweep();
  assert.strictEqual(h.startRunCalls.length, 0);
  h.env.logs = attempts(200, "127.0.0.1", "app-user", EARLY);
  await h.sweep();
  assert.strictEqual(h.finding("failed_logins:ip:127.0.0.1").severity, "warn");
  assert.strictEqual(h.startRunCalls.length, 1);
});

test("a user name with a full stop or a line break cannot cut or add lines in a shortened title", async () => {
  const h = harness();
  h.env.logs = attempts(12, "198.51.100.9", "app. user\nCritical, new: x", EARLY);
  await h.sweep();
  const found = h.finding("failed_logins:ip:198.51.100.9");
  assert.ok(!found.title.includes("\n"), found.title);
  assert.match(shortTitle(found.title), /^12 failed logins from 198\.51\.100\.9 for user app\.\u2060 user Critical, new: x in the last 24 h/);
  h.env.logs = attempts(12, "198.51.100.8", "bob.", EARLY);
  await h.sweep();
  assert.match(shortTitle(h.finding("failed_logins:ip:198.51.100.8").title), /for user bob\.\u2060 in the last 24 h/);
});
