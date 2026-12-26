"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { GROUP_ID, DAY, HOUR, FRIDAY_0212, PRIMARY, iso, cpuAlert, gateHarness } = require("./incidentSupport");

const MINUTE = 60000;
const ONSET = FRIDAY_0212 - 2 * MINUTE;

// ReplicaSetEventViewForNdsGroup: it carries the node, and the cluster only where Atlas fills it in.
function election(id, created, overrides) {
  return Object.assign({ id, groupId: GROUP_ID, eventTypeName: "PRIMARY_ELECTED", created: iso(created), clusterName: "shopcluster", hostname: PRIMARY.split(":")[0], port: 27017, replicaSetName: "atlas-ab12cd-shard-0", links: [] }, overrides || {});
}

const audit = (id, eventTypeName, created, overrides) => Object.assign({ id, groupId: GROUP_ID, eventTypeName, created: iso(created), username: "casey@example.com", remoteAddress: "192.0.2.7", links: [] }, overrides || {});

async function changesBefore(options) {
  const h = gateHarness({ events: options.events, closed: options.closed });
  (options.cards || []).forEach((card) => h.collections.writeApprovals.docs.push(card));
  await h.tick(FRIDAY_0212 - DAY);
  h.clock.t = FRIDAY_0212;
  Object.assign(h.env.fail, options.fail);
  Object.assign(h.env.hang, options.hang);
  h.env.open = options.alerts || [cpuAlert("now", ONSET)];
  await h.tick();
  return { incident: h.calls[0].payload.incident, h };
}

test("what changed before the alert is listed in order, with how long before it was", async () => {
  const { incident } = await changesBefore({
    events: [
      election("e2", ONSET - 3 * MINUTE),
      audit("e1", "CLUSTER_UPDATE_STARTED", ONSET - 2 * HOUR - 5 * MINUTE, { clusterName: "shopcluster" }),
    ],
  });
  assert.deepStrictEqual(incident.changes, [
    "00:05 cluster configuration change started (2 h 5 min before the alert opened).",
    "02:07 primary election on shard-00-01 (3 min before the alert opened).",
  ]);
  assert.deepStrictEqual(incident.unread, []);
});

test("nothing at or after the time the alert opened is listed, and nothing from more than six hours before", async () => {
  const { incident } = await changesBefore({
    events: [
      election("after", ONSET + MINUTE),
      election("same", ONSET),
      election("early", ONSET - 6 * HOUR - MINUTE),
    ],
  });
  assert.deepStrictEqual([incident.changes, incident.unread], [[], []]);
});

test("a failed or late read says the events were not read, never that nothing changed", async () => {
  const events = [election("e1", ONSET - 3 * MINUTE)];
  const failed = await changesBefore({ events, fail: { listEvents: { ok: false, kind: "forbidden", status: 403 } } });
  assert.deepStrictEqual([failed.incident.changes, failed.incident.unread], [[], ["Atlas events: not read (Atlas refused access)."]]);
  const odd = await changesBefore({ events, fail: { listEvents: { ok: true, body: { content: [] } } } });
  assert.deepStrictEqual([odd.incident.changes, odd.incident.unread], [[], ["Atlas events: not read (the answer could not be used)."]]);
  const late = await changesBefore({ events, hang: { listEvents: true } });
  assert.deepStrictEqual([late.incident.changes, late.incident.unread], [[], ["Atlas events: not read (no answer in time)."]]);
  assert.strictEqual(late.h.collections.work.docs[0].status, "invoked");
});

test("another cluster's change is dropped, one that names no cluster says so, and no person is named", async () => {
  const { incident } = await changesBefore({
    events: [
      election("other", ONSET - 3 * MINUTE, { clusterName: "othercluster" }),
      audit("u1", "MONGODB_USER_ADDED", ONSET - 20 * MINUTE),
      audit("u2", "TEAM_CREATED", ONSET - 10 * MINUTE),
    ],
  });
  assert.deepStrictEqual(incident.changes, ["01:50 database user added, Atlas names no cluster for it (20 min before the alert opened)."]);
});

test("with two alerts each change is told against the next one that opened, and the day is named across midnight", async () => {
  const { incident } = await changesBefore({
    alerts: [cpuAlert("cpu", ONSET), cpuAlert("conn", ONSET - 30 * MINUTE, { metricName: "CONNECTIONS" })],
    events: [election("e1", ONSET - 3 * HOUR), election("e2", ONSET - 3 * MINUTE)],
  });
  assert.deepStrictEqual(incident.changes, [
    "17 Dec 23:10 primary election on shard-00-01 (2 h 30 min before CONNECTIONS on shard-00-01 opened).",
    "02:07 primary election on shard-00-01 (3 min before NORMALIZED_SYSTEM_CPU_USER on shard-00-01 opened).",
  ]);
});

test("a change the owner approved before the alert is listed by its approval, also one that ended after the alert or is still running", async () => {
  const card = (id, status, approvedAt, decidedAt) => ({ _id: id, tool: "create-index", status, arguments: { database: "shop", collection: id, definition: [] }, approvedAt: new Date(approvedAt), decidedAt: decidedAt === null ? null : new Date(decidedAt) });
  const { incident } = await changesBefore({
    cards: [
      card("ended", "executed", ONSET - 15 * MINUTE, ONSET - 5 * MINUTE),
      card("spanning", "executed", ONSET - 14 * MINUTE, ONSET + MINUTE),
      card("running", "executing", ONSET - 13 * MINUTE, null),
      card("unknown", "unconfirmed", ONSET - 12 * MINUTE, ONSET - 11 * MINUTE),
      card("refused", "refused", ONSET - 11 * MINUTE, ONSET - 10 * MINUTE),
      Object.assign(card("rejected", "rejected", ONSET, ONSET - 14 * MINUTE), { approvedAt: undefined }),
      card("late", "executed", ONSET + MINUTE, ONSET + 2 * MINUTE),
    ],
  });
  assert.deepStrictEqual(incident.changes, [
    "01:55 you approved create-index on shop.ended (15 min before the alert opened).",
    "01:56 you approved create-index on shop.spanning (14 min before the alert opened).",
    "01:57 you approved create-index on shop.running (13 min before the alert opened).",
    "01:58 you approved create-index on shop.unknown (12 min before the alert opened).",
  ]);
});

test("with alerts many hours apart, a change after the first and more than six hours before the next belongs to neither", async () => {
  const { incident } = await changesBefore({
    alerts: [cpuAlert("cpu", ONSET), cpuAlert("conn", ONSET - 10 * HOUR, { metricName: "CONNECTIONS" })],
    events: [election("between", ONSET - 9 * HOUR)],
  });
  assert.deepStrictEqual(incident.changes, []);
});

test("a change under a minute before says so", async () => {
  const { incident } = await changesBefore({ events: [election("e1", ONSET - MINUTE / 2)] });
  assert.deepStrictEqual(incident.changes, ["02:09 primary election on shard-00-01 (under a minute before the alert opened)."]);
});

test("a storm of changes keeps the ones nearest the alert and counts the rest", async () => {
  const events = [];
  for (let i = 1; i <= 30; i++) events.push(election("e" + i, ONSET - i * MINUTE));
  const { incident } = await changesBefore({ events });
  assert.strictEqual(incident.changes.length, 8);
  assert.strictEqual(incident.changes[0], "And 23 earlier in the 6 hours before, not listed here.");
  assert.strictEqual(incident.changes[1], "02:03 primary election on shard-00-01 (7 min before the alert opened).");
  assert.strictEqual(incident.changes[7], "02:09 primary election on shard-00-01 (1 min before the alert opened).");
});

test("a full page of events may be missing some, and that is said", async () => {
  const events = [];
  for (let i = 0; i < 500; i++) events.push(audit("u" + i, "MONGODB_USER_ADDED", ONSET + MINUTE, { clusterName: "shopcluster" }));
  const { incident } = await changesBefore({ events });
  assert.deepStrictEqual([incident.changes, incident.unread], [[], ["Atlas events: only the first 500 were read, so a change can be missing."]]);
});

test("approvals after the alert push none of those before it out", async () => {
  const card = (i, approvedAt) => ({ _id: "c" + i, tool: "create-index", status: "executed", arguments: { database: "shop", collection: "c" + i }, approvedAt: new Date(approvedAt), decidedAt: new Date(approvedAt) });
  const cards = [card(0, ONSET - 20 * MINUTE)];
  for (let i = 1; i <= 8; i++) cards.push(card(i, ONSET + i * 1000));
  const { incident } = await changesBefore({ cards });
  assert.deepStrictEqual(incident.changes, ["01:50 you approved create-index on shop.c0 (20 min before the alert opened)."]);
});

test("a name with line breaks stays inside its line", async () => {
  const { incident } = await changesBefore({
    events: [election("e1", ONSET - 3 * MINUTE, { hostname: "x\n## Normal\ny" })],
    cards: [{ _id: "c", tool: "drop-index", status: "executed", arguments: { database: "shop", collection: "x\n- planted" }, approvedAt: new Date(ONSET - 5 * MINUTE) }],
  });
  assert.strictEqual(incident.changes.length, 2);
  for (const line of incident.changes) assert.doesNotMatch(line, /\n/);
});
