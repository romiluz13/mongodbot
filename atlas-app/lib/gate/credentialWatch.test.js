"use strict";

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { runSweep } = require("./sweepCore");
const { clone, fakeCollection } = require("./testSupport");

const GROUP_ID = "0123456789abcdef01234567";
const DAY = 24 * 60 * 60 * 1000;
const NOON = Date.parse("2026-12-14T10:00:00Z");

const secretFor = (days, at = NOON) => ({ expiresAt: new Date(at + days * DAY).toISOString() });

// Only the credential reads answer; the other sweep checks fail on the missing methods, which is their own blind spot.
function harness() {
  const env = { accounts: [], configs: [], secrets: {}, failure: null };
  const clock = { t: NOON };
  const runs = [];
  const collections = {};
  for (const name of ["findings", "gateState", "work", "sweepTicks", "responses", "episodes"]) collections[name] = fakeCollection(name);
  const page = (results) => (env.failure ? { ok: false, ...env.failure } : { ok: true, body: { results: clone(results), totalCount: results.length } });
  const deps = {
    config: { groupId: GROUP_ID, clusterName: "shopcluster", timeZone: "Asia/Jerusalem", timeZoneLabel: "Israel time" },
    reader: {
      listServiceAccounts: async () => page(env.accounts),
      listMcpConfigs: async () => page(env.configs),
      listMcpSecrets: async ({ mcpConfigId }) => page(env.secrets[mcpConfigId] || []),
    },
    collections,
    now: () => clock.t,
    sha256Hex: (text) => crypto.createHash("sha256").update(text).digest("hex"),
    emitNotice: async () => {},
    startRun: async (request) => {
      runs.push(clone(request));
      return { state: "started", executionId: "exec-" + request.workId.slice(-6), sessionId: request.sessionId };
    },
  };
  return {
    env,
    clock,
    deps,
    runs,
    collections,
    sweep: () => runSweep(deps),
    found: () => collections.findings.docs.filter((doc) => doc.detector === "credentials" || doc.detector === "mcp_credentials"),
    spots: () => (collections.gateState.docs.find((doc) => doc._id === "blind:sweep") || { spots: [] }).spots.filter((spot) => spot.source === "Atlas service account expiry" || spot.source === "Atlas MCP secret expiry"),
  };
}

test("a service account secret that expires within 14 days is told once, with its name and date", async () => {
  const h = harness();
  h.env.accounts = [{ clientId: "mdb_sa_id_1", name: "mongodbot-signal-reader", secrets: [secretFor(9)] }];
  await h.sweep();
  const [finding] = h.found();
  assert.strictEqual(finding.severity, "warn");
  assert.match(finding.title, /mongodbot-signal-reader/);
  assert.match(finding.title, /2026-12-23 12:00 Israel time/);
  assert.strictEqual(h.runs.length, 1);
  await h.sweep();
  assert.strictEqual(h.runs.length, 1);
});

test("an MCP configuration's secret is watched too", async () => {
  const h = harness();
  h.env.configs = [{ mcpConfigId: "cfg1", mcpConfigName: "mongodbot-local" }];
  h.env.secrets.cfg1 = [secretFor(5)];
  await h.sweep();
  assert.deepStrictEqual(h.found().map((doc) => [doc._id, doc.severity]), [["credential:mcp:cfg1", "warn"]]);
  assert.match(h.found()[0].title, /mongodbot-local/);
});

test("the warning comes again at 7 days, at 3 days as critical, at 1 day and when expired", async () => {
  const h = harness();
  h.env.accounts = [{ clientId: "a", name: "reader", secrets: [secretFor(13)] }];
  const told = [];
  for (const left of [13, 10, 6.5, 2.5, 0.5, -0.5, -1.5]) {
    h.clock.t = NOON + (13 - left) * DAY;
    const before = h.runs.length;
    await h.sweep();
    told.push([left, h.runs.length > before, h.found()[0].severity]);
  }
  assert.deepStrictEqual(told, [
    [13, true, "warn"],
    [10, false, "warn"],
    [6.5, true, "warn"],
    [2.5, true, "critical"],
    [0.5, true, "critical"],
    [-0.5, true, "critical"],
    [-1.5, false, "critical"],
  ]);
  assert.match(h.found()[0].title, /expired/);
});

test("a newer secret does not hide an older one that is still unexpired, which something may still use", async () => {
  const h = harness();
  h.env.accounts = [{ clientId: "a", name: "reader", secrets: [secretFor(9)] }];
  await h.sweep();
  h.env.accounts[0].secrets.push(secretFor(90));
  await h.sweep();
  assert.strictEqual(h.found()[0].state, "open");
  assert.match(h.found()[0].title, /^An older Atlas secret of service account reader expires on .* A newer one exists: check that nothing still uses the older one/);
  h.env.accounts[0].secrets.shift();
  await h.sweep();
  assert.strictEqual(h.found()[0].state, "resolved");
});

test("when the newest secret is dying too, the account is what is warned about", async () => {
  const h = harness();
  h.env.accounts = [{ clientId: "a", name: "reader", secrets: [secretFor(5), secretFor(6)] }];
  await h.sweep();
  assert.match(h.found()[0].title, /^The Atlas secret of service account reader expires on .*, and whatever signs in with it stops working then/);
  assert.strictEqual(h.found()[0].evidence.expiresAt, secretFor(6).expiresAt);
});

test("an acknowledged or snoozed warning comes back when the secret is 3 days from dying", async () => {
  for (const state of ["acknowledged", "snoozed"]) {
    const h = harness();
    h.env.accounts = [{ clientId: "a", name: "reader", secrets: [secretFor(13)] }];
    await h.sweep();
    Object.assign(h.collections.findings.docs.find((doc) => doc.detector === "credentials"), { state, snoozedUntil: state === "snoozed" ? new Date(NOON + 30 * DAY) : null });
    h.clock.t = NOON + 6 * DAY;
    await h.sweep();
    assert.strictEqual(h.found()[0].state, state, "a step that is no more severe leaves the owner's word standing");
    const before = h.runs.length;
    h.clock.t = NOON + 10.5 * DAY;
    await h.sweep();
    assert.strictEqual(h.found()[0].state, "open");
    assert.ok(h.found()[0].respondedAt, "the owner did answer the earlier warning, so it is never learned as ignored");
    assert.ok(h.runs.length > before, "told again");
  }
});

test("MCP secrets that cannot be read do not hide an expiring service account", async () => {
  const h = harness();
  h.env.accounts = [{ clientId: "a", name: "reader", secrets: [secretFor(2)] }];
  h.deps.reader.listMcpConfigs = async () => ({ ok: false, kind: "http", status: 403 });
  await h.sweep();
  assert.strictEqual(h.found().length, 1);
  assert.strictEqual(h.spots().length, 1, "and the refused read is reported as unchecked");
});

test("nothing is raised more than 14 days ahead", async () => {
  const h = harness();
  h.env.accounts = [{ clientId: "a", name: "reader", secrets: [secretFor(15)] }, { clientId: "b", name: "empty", secrets: [] }];
  await h.sweep();
  assert.deepStrictEqual(h.found(), []);
  assert.strictEqual(h.runs.length, 0);
});

test("a refused read is reported as unchecked, not as no expiry", async () => {
  const h = harness();
  h.env.accounts = [{ clientId: "a", name: "reader", secrets: [secretFor(9)] }];
  await h.sweep();
  h.env.failure = { kind: "auth", status: 403 };
  await h.sweep();
  assert.strictEqual(h.found()[0].state, "open");
  assert.strictEqual(h.spots().length, 2);
});
