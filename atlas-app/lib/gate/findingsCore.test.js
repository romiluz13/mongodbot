"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { applyDetectorRun, markTold, markBriefed } = require("./findingsCore");
const { fakeCollection } = require("./testSupport");

const T0 = Date.parse("2026-11-27T04:45:00Z");
const DAY = 24 * 60 * 60 * 1000;

function candidate(name, overrides) {
  return Object.assign(
    {
      fingerprint: "drop_index:shop.orders:" + name,
      severity: "warn",
      title: "Unused index " + name + " on shop.orders",
      evidence: { sizeBytes: 841000000, accessCount: 0, since: "2026-10-01T00:00:00Z", kind: "unused" },
    },
    overrides || {}
  );
}

function harness() {
  const clock = { t: T0 };
  const findings = fakeCollection("findings");
  const deps = { collections: { findings }, now: () => clock.t };
  return {
    clock,
    findings,
    async run(candidates, options) {
      const opts = options || {};
      const result = await applyDetectorRun(deps, {
        detector: "drop_index",
        complete: opts.complete === undefined ? true : opts.complete,
        candidates,
        describeResolution: opts.describeResolution,
      });
      clock.t += DAY;
      return result;
    },
    async told(result) {
      await markTold(deps, result.toTell);
    },
    doc(id) {
      return findings.docs.find((d) => d._id === id);
    },
  };
}

const ID = "drop_index:shop.orders:text_idx";

test("a new fingerprint opens a finding and is to tell; the same candidate on the next run tells nothing", async () => {
  const h = harness();
  const first = await h.run([candidate("text_idx")]);
  assert.deepStrictEqual(first.toTell.map((f) => f._id), [ID]);
  const doc = h.doc(ID);
  assert.strictEqual(doc.detector, "drop_index");
  assert.strictEqual(doc.state, "open");
  assert.strictEqual(doc.severity, "warn");
  assert.strictEqual(doc.title, "Unused index text_idx on shop.orders");
  assert.strictEqual(doc.evidence.sizeBytes, 841000000);
  assert.strictEqual(doc.firstSeen.getTime(), T0);
  assert.strictEqual(doc.lastSeen.getTime(), T0);
  assert.strictEqual(doc.toldCount, 0);
  assert.strictEqual(doc.lastToldAt, null);

  await h.told(first);
  assert.strictEqual(h.doc(ID).toldCount, 1);
  assert.strictEqual(h.doc(ID).lastToldAt.getTime(), T0 + DAY);

  const second = await h.run([candidate("text_idx")]);
  assert.deepStrictEqual(second.toTell, []);
  assert.strictEqual(h.doc(ID).toldCount, 1);
  assert.strictEqual(h.doc(ID).lastSeen.getTime(), T0 + DAY);
  assert.strictEqual(h.doc(ID).firstSeen.getTime(), T0);
  assert.strictEqual(h.findings.docs.length, 1);
});

test("a title is stored on one line when the finding opens and when it is seen again", async () => {
  const h = harness();
  const named = (name) => [candidate("a_1", { title: "Unused index " + name + " on shop.orders" })];
  await h.run(named("x\n\ny"));
  assert.strictEqual(h.findings.docs[0].title, "Unused index x y on shop.orders");
  await h.run(named("x\n\nz"));
  assert.strictEqual(h.findings.docs[0].title, "Unused index x z on shop.orders");
});

test("a finding that was held and never told stays to tell on the next run", async () => {
  const h = harness();
  await h.run([candidate("text_idx")]);
  const again = await h.run([candidate("text_idx")]);
  assert.deepStrictEqual(again.toTell.map((f) => f._id), [ID]);
  assert.strictEqual(h.doc(ID).toldCount, 0);
});

test("a new info finding is created but not to tell; a new warn or critical finding is to tell", async () => {
  const h = harness();
  const run = await h.run([
    candidate("info_idx", { severity: "info" }),
    candidate("warn_idx", { severity: "warn" }),
    candidate("crit_idx", { severity: "critical" }),
  ]);
  assert.deepStrictEqual(run.toTell.map((f) => f._id).sort(), ["drop_index:shop.orders:crit_idx", "drop_index:shop.orders:warn_idx"]);
  const info = h.doc("drop_index:shop.orders:info_idx");
  assert.strictEqual(info.state, "open");
  assert.strictEqual(info.tellPending, false);
  assert.strictEqual(info.toldCount, 0);
  assert.strictEqual(info.lastToldAt, null);
});

test("a severity rise of an open finding to warn is to tell, and a fall is not", async () => {
  const h = harness();
  const created = await h.run([candidate("text_idx", { severity: "info" })]);
  assert.deepStrictEqual(created.toTell, []);
  const rise = await h.run([candidate("text_idx", { severity: "warn" })]);
  assert.deepStrictEqual(rise.toTell.map((f) => f._id), [ID]);
  assert.strictEqual(h.doc(ID).severity, "warn");
  await h.told(rise);
  assert.strictEqual(h.doc(ID).toldCount, 1);

  const fall = await h.run([candidate("text_idx", { severity: "info" })]);
  assert.deepStrictEqual(fall.toTell, []);
  assert.strictEqual(h.doc(ID).severity, "info");
});

test("absent from a complete run resolves with the observed change, bytes freed, and is no longer to tell", async () => {
  const h = harness();
  await h.told(await h.run([candidate("text_idx")]));
  const run = await h.run([], {
    describeResolution: (finding) => ({ observed: "no longer suggested for drop", bytesFreed: finding.evidence.sizeBytes }),
  });
  assert.deepStrictEqual(run.toTell, []);
  assert.deepStrictEqual(run.resolved.map((f) => f._id), [ID]);
  const doc = h.doc(ID);
  assert.strictEqual(doc.state, "resolved");
  assert.strictEqual(doc.resolvedAt.getTime(), T0 + DAY);
  assert.deepStrictEqual(doc.resolution, { observed: "no longer suggested for drop", bytesFreed: 841000000 });

  const next = await h.run([]);
  assert.deepStrictEqual(next.resolved, []);
  assert.strictEqual(h.doc(ID).resolvedAt.getTime(), T0 + DAY);
});

test("a held finding that vanishes before it was told is resolved and dropped from to tell", async () => {
  const h = harness();
  await h.run([candidate("text_idx")]);
  const run = await h.run([]);
  assert.deepStrictEqual(run.toTell, []);
  assert.strictEqual(h.doc(ID).state, "resolved");
  assert.strictEqual(h.doc(ID).tellPending, false);
});

test("only findings of the run's detector are resolved", async () => {
  const h = harness();
  await h.findings.insertOne({ _id: "events:x:y", detector: "events", state: "open", tellPending: false });
  await h.run([candidate("text_idx")]);
  await h.run([]);
  assert.strictEqual(h.doc("events:x:y").state, "open");
});

test("an acknowledged or snoozed finding absent from a complete run is resolved too", async () => {
  const h = harness();
  await h.run([candidate("a_idx"), candidate("b_idx")]);
  await h.findings.updateOne({ _id: "drop_index:shop.orders:a_idx" }, { $set: { state: "acknowledged" } });
  await h.findings.updateOne({ _id: "drop_index:shop.orders:b_idx" }, { $set: { state: "snoozed", snoozedUntil: new Date(T0 + 10 * DAY) } });
  await h.run([]);
  assert.strictEqual(h.doc("drop_index:shop.orders:a_idx").state, "resolved");
  assert.strictEqual(h.doc("drop_index:shop.orders:b_idx").state, "resolved");
});

test("an incomplete run changes nothing and tells nothing", async () => {
  const h = harness();
  await h.told(await h.run([candidate("text_idx")]));
  const before = JSON.stringify(h.findings.docs);
  const failed = await h.run([], { complete: false });
  assert.strictEqual(failed.complete, false);
  assert.deepStrictEqual(failed.toTell, []);
  assert.deepStrictEqual(failed.resolved, []);
  assert.strictEqual(JSON.stringify(h.findings.docs), before);

  const withCandidates = await h.run([candidate("other_idx")], { complete: false });
  assert.deepStrictEqual(withCandidates.toTell, []);
  assert.strictEqual(JSON.stringify(h.findings.docs), before);
});

test("a resolved warn finding that reappears reopens as a new episode and is to tell again", async () => {
  const h = harness();
  await h.told(await h.run([candidate("text_idx")]));
  await h.run([]);
  assert.strictEqual(h.doc(ID).state, "resolved");

  const back = await h.run([candidate("text_idx", { severity: "warn" })]);
  assert.deepStrictEqual(back.toTell.map((f) => f._id), [ID]);
  const doc = h.doc(ID);
  assert.strictEqual(doc.state, "open");
  assert.strictEqual(doc.firstSeen.getTime(), T0 + 2 * DAY);
  assert.strictEqual(doc.resolvedAt, null);
  assert.strictEqual(doc.resolution, null);
  assert.strictEqual(doc.toldCount, 1);
  await h.told(back);
  assert.strictEqual(h.doc(ID).toldCount, 2);
});

test("a resolved finding that reappears as info reopens but is not to tell", async () => {
  const h = harness();
  await h.told(await h.run([candidate("text_idx")]));
  await h.run([]);
  const back = await h.run([candidate("text_idx", { severity: "info" })]);
  assert.deepStrictEqual(back.toTell, []);
  const doc = h.doc(ID);
  assert.strictEqual(doc.state, "open");
  assert.strictEqual(doc.severity, "info");
  assert.strictEqual(doc.tellPending, false);
  assert.strictEqual(doc.toldCount, 1);
});

test("a snoozed finding stays snoozed and silent until snoozedUntil, then returns to open without being told", async () => {
  const h = harness();
  await h.told(await h.run([candidate("text_idx")]));
  await h.findings.updateOne({ _id: ID }, { $set: { state: "snoozed", snoozedUntil: new Date(T0 + 3 * DAY) } });

  const during = await h.run([candidate("text_idx")]);
  assert.deepStrictEqual(during.toTell, []);
  assert.strictEqual(h.doc(ID).state, "snoozed");

  const after = await h.run([candidate("text_idx")]);
  assert.deepStrictEqual(after.toTell, []);
  assert.strictEqual(h.doc(ID).state, "snoozed");

  const expired = await h.run([candidate("text_idx")]);
  assert.deepStrictEqual(expired.toTell, []);
  assert.strictEqual(h.doc(ID).state, "open");
  assert.strictEqual(h.doc(ID).snoozedUntil, null);
});

test("an open finding whose condition changes to a worse one is told again and keeps its severity", async () => {
  const h = harness();
  const first = await h.run([candidate("text_idx", { severity: "critical" })]);
  await h.told(first);
  const turned = await h.run([candidate("text_idx", { severity: "warn", evidence: { condition: "no_snapshot" } })]);
  assert.deepStrictEqual(turned.toTell.map((f) => f._id), [ID]);
  assert.strictEqual(h.doc(ID).severity, "critical");
  await h.told(turned);
  const same = await h.run([candidate("text_idx", { severity: "warn", evidence: { condition: "no_snapshot" } })]);
  assert.deepStrictEqual(same.toTell, []);
});

test("an acknowledged finding is not told again, even when its severity rises", async () => {
  const h = harness();
  await h.run([candidate("text_idx", { severity: "info" })]);
  await h.findings.updateOne({ _id: ID }, { $set: { state: "acknowledged" } });
  const run = await h.run([candidate("text_idx", { severity: "warn" })]);
  assert.deepStrictEqual(run.toTell, []);
  assert.strictEqual(h.doc(ID).state, "acknowledged");
});

// The owner acknowledges or snoozes a finding in chat. The tools write only state and snoozedUntil, so a finding that was held
// (quiet hours, budget, a failed start) still carries tellPending when it changes state, and the lifecycle must not tell it.
test("a held finding that the owner acknowledges is no longer to tell", async () => {
  const h = harness();
  await h.run([candidate("text_idx")]);
  assert.strictEqual(h.doc(ID).tellPending, true);
  await h.findings.updateOne({ _id: ID }, { $set: { state: "acknowledged", snoozedUntil: null } });

  const next = await h.run([candidate("text_idx")]);

  assert.deepStrictEqual(next.toTell, []);
});

test("a held finding that the owner snoozes is not to tell while snoozed, and returns to open silently when the snooze ends", async () => {
  const h = harness();
  await h.run([candidate("text_idx")]);
  await h.findings.updateOne({ _id: ID }, { $set: { state: "snoozed", snoozedUntil: new Date(T0 + 2 * DAY) } });

  const during = await h.run([candidate("text_idx")]);
  assert.deepStrictEqual(during.toTell, []);
  assert.strictEqual(h.doc(ID).state, "snoozed");

  const expired = await h.run([candidate("text_idx")]);
  assert.deepStrictEqual(expired.toTell, []);
  assert.strictEqual(h.doc(ID).state, "open");
  assert.strictEqual(h.doc(ID).tellPending, false);

  const after = await h.run([candidate("text_idx")]);
  assert.deepStrictEqual(after.toTell, []);
});

test("a held finding that the owner acknowledged and that later resolves and reappears is told again as a regression", async () => {
  const h = harness();
  await h.run([candidate("text_idx")]);
  await h.findings.updateOne({ _id: ID }, { $set: { state: "acknowledged", snoozedUntil: null } });
  await h.run([]);
  assert.strictEqual(h.doc(ID).state, "resolved");

  const back = await h.run([candidate("text_idx")]);

  assert.deepStrictEqual(back.toTell.map((f) => f._id), [ID]);
});

const MOMENT = "event:cluster1:COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE";

function momentCandidate(lastSeen, overrides) {
  return Object.assign(
    { fingerprint: MOMENT, severity: "warn", title: "autoscale fail", lastSeen: new Date(lastSeen), evidence: { count: 1 } },
    overrides || {}
  );
}

function momentHarness() {
  const clock = { t: T0 };
  const findings = fakeCollection("findings");
  const deps = { collections: { findings }, now: () => clock.t };
  const stillWithinThreeDays = (finding, at) => at - finding.lastSeen.getTime() < 3 * DAY;
  return {
    clock,
    findings,
    run(candidates) {
      return applyDetectorRun(deps, {
        detector: "events",
        complete: true,
        candidates,
        shouldResolve: (finding, at) => !stillWithinThreeDays(finding, at),
        describeResolution: (finding) => ({ observed: "no recurrence since " + finding.lastSeen.toISOString() }),
      });
    },
    doc() {
      return findings.docs.find((d) => d._id === MOMENT);
    },
  };
}

test("a detector's resolve rule keeps a finding open while it says so, and resolves it once the rule allows", async () => {
  const h = momentHarness();
  await h.run([momentCandidate(T0)]);
  h.clock.t = T0 + 2 * DAY;
  const early = await h.run([]);
  assert.deepStrictEqual(early.resolved, []);
  assert.strictEqual(h.doc().state, "open");
  h.clock.t = T0 + 3 * DAY;
  const late = await h.run([]);
  assert.deepStrictEqual(late.resolved.map((f) => f._id), [MOMENT]);
  assert.strictEqual(h.doc().state, "resolved");
  assert.strictEqual(h.doc().resolvedAt.getTime(), T0 + 3 * DAY);
  assert.strictEqual(h.doc().resolution.observed, "no recurrence since " + new Date(T0).toISOString());
});

test("an open finding keeps the title it was stored with until a candidate for it arrives, then takes the new one; nothing rewrites old titles", async () => {
  const h = momentHarness();
  await h.run([momentCandidate(T0, { title: "autoscale fail: 1 event, last 2026-11-23 11:02 UTC" })]);
  h.clock.t = T0 + DAY;
  await h.run([]);
  assert.strictEqual(h.doc().title, "autoscale fail: 1 event, last 2026-11-23 11:02 UTC");
  await h.run([momentCandidate(T0 + DAY, { title: "autoscale fail: 1 event, last 2026-11-24 13:02 Israel time" })]);
  assert.strictEqual(h.doc().title, "autoscale fail: 1 event, last 2026-11-24 13:02 Israel time");
});

test("a candidate may carry its own lastSeen; firstSeen stays the sighting time, and an older lastSeen never moves a newer one back", async () => {
  const h = momentHarness();
  const eventTime = T0 - 2 * DAY;
  await h.run([momentCandidate(eventTime)]);
  assert.strictEqual(h.doc().firstSeen.getTime(), T0);
  assert.strictEqual(h.doc().lastSeen.getTime(), eventTime);
  h.clock.t = T0 + 600000;
  await h.run([momentCandidate(eventTime + DAY)]);
  assert.strictEqual(h.doc().lastSeen.getTime(), eventTime + DAY);
  h.clock.t = T0 + 1200000;
  await h.run([momentCandidate(eventTime)]);
  assert.strictEqual(h.doc().lastSeen.getTime(), eventTime + DAY);
});

test("a repeat inside the window tells nothing again, and a recurrence after resolution reopens and tells", async () => {
  const h = momentHarness();
  const first = await h.run([momentCandidate(T0)]);
  await markTold({ collections: { findings: h.findings }, now: () => h.clock.t }, first.toTell);
  h.clock.t = T0 + DAY;
  const repeat = await h.run([momentCandidate(T0 + DAY)]);
  assert.deepStrictEqual(repeat.toTell, []);
  assert.strictEqual(h.doc().toldCount, 1);

  h.clock.t = T0 + 5 * DAY;
  await h.run([]);
  assert.strictEqual(h.doc().state, "resolved");
  h.clock.t = T0 + 6 * DAY;
  const back = await h.run([momentCandidate(T0 + 6 * DAY)]);
  assert.deepStrictEqual(back.toTell.map((f) => f._id), [MOMENT]);
  assert.strictEqual(h.doc().state, "open");
});

test("without a resolve rule an absent finding still resolves at once, as before", async () => {
  const h = harness();
  await h.run([candidate("text_idx")]);
  const gone = await h.run([]);
  assert.deepStrictEqual(gone.resolved.map((f) => f._id), [ID]);
});

// run.sustain and run.resolveAbsent: only the slow-query detector sets them (slowQueryDetector.js).
function counted() {
  const findings = fakeCollection("findings");
  const reads = { findOne: 0, find: 0 };
  const wrapped = Object.assign({}, findings, {
    docs: findings.docs,
    async findOne(filter) {
      reads.findOne++;
      return findings.findOne(filter);
    },
    find(filter) {
      reads.find++;
      return findings.find(filter);
    },
  });
  return { findings: wrapped, reads };
}

const SUSTAIN_ID = "drop_index:shop.orders:sustained";

async function runWith(findings, run) {
  return applyDetectorRun({ collections: { findings }, now: () => T0 }, Object.assign({ detector: "drop_index", complete: true, candidates: [] }, run));
}

test("sustain: a finding already open takes the new numbers and keeps its state; none is opened, none reopened, and a sustained id is not resolved", async () => {
  const { findings } = counted();
  await runWith(findings, { candidates: [candidate("sustained"), candidate("gone")] });
  findings.docs.find((d) => d._id === "drop_index:shop.orders:gone").state = "resolved";
  const result = await runWith(findings, {
    sustain: [candidate("sustained", { title: "new\n\ntitle", evidence: { n: 2 } }), candidate("never_raised"), candidate("gone", { title: "back" })],
  });
  const doc = findings.docs.find((d) => d._id === SUSTAIN_ID);
  assert.strictEqual(doc.state, "open");
  assert.strictEqual(doc.title, "new title");
  assert.deepStrictEqual(doc.evidence, { n: 2 });
  assert.strictEqual(findings.docs.find((d) => d._id === "drop_index:shop.orders:never_raised"), undefined);
  assert.strictEqual(findings.docs.find((d) => d._id === "drop_index:shop.orders:gone").state, "resolved");
  assert.strictEqual(findings.docs.find((d) => d._id === "drop_index:shop.orders:gone").title, "Unused index gone on shop.orders");
  assert.deepStrictEqual(result.resolved, []);
});

test("sustain costs no read per pattern: 500 sustained patterns make no more reads than a run without any", async () => {
  const base = counted();
  await runWith(base.findings, { candidates: [candidate("sustained")] });
  base.reads.findOne = 0;
  base.reads.find = 0;
  await runWith(base.findings, { candidates: [candidate("sustained")] });
  const plain = base.reads.findOne + base.reads.find;
  const many = counted();
  await runWith(many.findings, { candidates: [candidate("sustained")] });
  many.reads.findOne = 0;
  many.reads.find = 0;
  const sustain = [];
  for (let i = 0; i < 500; i++) sustain.push(candidate("p" + i));
  await runWith(many.findings, { candidates: [candidate("sustained")], sustain });
  assert.ok(many.reads.findOne + many.reads.find <= plain + 1, many.reads.findOne + " findOne, " + many.reads.find + " find, against " + plain);
});

test("resolveAbsent false: nothing is resolved, new candidates are opened, a resolved one is reopened, and an open finding keeps its stored numbers", async () => {
  const { findings } = counted();
  await runWith(findings, { candidates: [candidate("sustained"), candidate("absent"), candidate("old")] });
  findings.docs.find((d) => d._id === "drop_index:shop.orders:old").state = "resolved";
  const before = JSON.stringify(findings.docs.find((d) => d._id === SUSTAIN_ID));
  const result = await runWith(findings, {
    resolveAbsent: false,
    candidates: [candidate("sustained", { title: "partial", evidence: { n: 1 } }), candidate("fresh"), candidate("old")],
    sustain: [candidate("absent", { title: "partial too" })],
  });
  assert.deepStrictEqual(result.resolved, []);
  assert.strictEqual(JSON.stringify(findings.docs.find((d) => d._id === SUSTAIN_ID)), before);
  assert.strictEqual(findings.docs.find((d) => d._id === "drop_index:shop.orders:absent").title, "Unused index absent on shop.orders");
  assert.strictEqual(findings.docs.find((d) => d._id === "drop_index:shop.orders:absent").state, "open");
  assert.strictEqual(findings.docs.find((d) => d._id === "drop_index:shop.orders:fresh").state, "open");
  assert.strictEqual(findings.docs.find((d) => d._id === "drop_index:shop.orders:old").state, "open");
});

test("a run without sustain and resolveAbsent resolves what is absent, as before", async () => {
  const { findings } = counted();
  await runWith(findings, { candidates: [candidate("a"), candidate("b")] });
  const result = await runWith(findings, { candidates: [candidate("a")] });
  assert.deepStrictEqual(result.resolved.map((f) => f._id), ["drop_index:shop.orders:b"]);
});

test("lastSeen only moves forward, on a candidate and on a sustained finding", async () => {
  const { findings } = counted();
  await runWith(findings, { candidates: [candidate("sustained", { lastSeen: new Date(T0 + 5000) })] });
  await runWith(findings, { candidates: [candidate("sustained", { lastSeen: new Date(T0 + 1000) })] });
  assert.strictEqual(findings.docs.find((d) => d._id === SUSTAIN_ID).lastSeen.getTime(), T0 + 5000);
  await runWith(findings, { sustain: [candidate("sustained", { lastSeen: new Date(T0 + 2000) })] });
  assert.strictEqual(findings.docs.find((d) => d._id === SUSTAIN_ID).lastSeen.getTime(), T0 + 5000);
  await runWith(findings, { sustain: [candidate("sustained", { lastSeen: new Date(T0 + 9000) })] });
  assert.strictEqual(findings.docs.find((d) => d._id === SUSTAIN_ID).lastSeen.getTime(), T0 + 9000);
});

// Learning when to ping: the record of what the owner did lives beside the findings, in MongoDBot's own database.
function learningHarness() {
  const h = harness();
  const pingRecord = fakeCollection("pingRecord");
  const deps = { collections: { findings: h.findings, pingRecord }, now: () => h.clock.t };
  return Object.assign(h, {
    pingRecord,
    async run(candidates) {
      const result = await applyDetectorRun(deps, { detector: "drop_index", complete: true, candidates });
      h.clock.t += DAY;
      return result;
    },
    async told(result) {
      await markTold(deps, result.toTell);
    },
    async briefed(ids) {
      await markBriefed(deps, h.findings.docs.filter((d) => ids.indexOf(d._id) !== -1));
    },
  });
}

test("a new finding stores its kind and the learning marks, empty", async () => {
  const h = learningHarness();
  await h.run([candidate("text_idx")]);
  const doc = h.doc(ID);
  assert.strictEqual(doc.kind, "drop_index");
  assert.strictEqual(doc.firstToldAt, null);
  assert.strictEqual(doc.respondedAt, null);
  assert.strictEqual(doc.ignoredRecordedAt, null);
});

test("telling a finding sets firstToldAt once; a later telling moves lastToldAt only", async () => {
  const h = learningHarness();
  const first = await h.run([candidate("text_idx")]);
  const toldAt = h.clock.t;
  await h.told(first);
  assert.strictEqual(h.doc(ID).firstToldAt.getTime(), toldAt);
  h.clock.t += 5 * DAY;
  await h.briefed([ID]);
  assert.strictEqual(h.doc(ID).firstToldAt.getTime(), toldAt);
  assert.strictEqual(h.doc(ID).lastToldAt.getTime(), h.clock.t);
});

test("a finding that resolves within three days of the last telling records one recovery for its kind", async () => {
  const h = learningHarness();
  await h.told(await h.run([candidate("text_idx")]));
  await h.run([]);
  assert.strictEqual(h.doc(ID).state, "resolved");
  assert.deepStrictEqual(h.pingRecord.docs.map((d) => [d._id, d.resolved]), [["drop_index", 1]]);
});

test("a finding that resolves four days after the last telling, or was never told, records nothing", async () => {
  const h = learningHarness();
  await h.told(await h.run([candidate("text_idx")]));
  h.clock.t += 4 * DAY;
  await h.run([]);
  assert.strictEqual(h.doc(ID).state, "resolved");
  const quiet = learningHarness();
  await quiet.run([candidate("text_idx", { severity: "info" })]);
  await quiet.run([]);
  assert.strictEqual(quiet.doc(ID).state, "resolved");
  assert.deepStrictEqual(h.pingRecord.docs.concat(quiet.pingRecord.docs), []);
});

test("a finding that reopens starts a new episode: the telling and the response marks are cleared", async () => {
  const h = learningHarness();
  await h.told(await h.run([candidate("text_idx")]));
  await h.findings.updateOne({ _id: ID }, { $set: { respondedAt: new Date(h.clock.t), ignoredRecordedAt: new Date(h.clock.t) } });
  await h.run([]);
  await h.run([candidate("text_idx")]);
  const doc = h.doc(ID);
  assert.strictEqual(doc.state, "open");
  assert.strictEqual(doc.firstToldAt, null);
  assert.strictEqual(doc.respondedAt, null);
  assert.strictEqual(doc.ignoredRecordedAt, null);
});

test("a failing record never breaks the run: the finding still resolves", async () => {
  const h = learningHarness();
  await h.told(await h.run([candidate("text_idx")]));
  h.pingRecord.updateOne = async () => {
    throw new Error("record down");
  };
  await h.run([]);
  assert.strictEqual(h.doc(ID).state, "resolved");
});

test("a snooze that ends marks the episode as answered, so the finding is never counted as ignored for it", async () => {
  const h = learningHarness();
  await h.told(await h.run([candidate("text_idx")]));
  const until = h.clock.t + DAY;
  await h.findings.updateOne({ _id: ID }, { $set: { state: "snoozed", snoozedUntil: new Date(until) } });
  h.clock.t += 2 * DAY;
  await h.run([candidate("text_idx")]);
  const doc = h.doc(ID);
  assert.strictEqual(doc.state, "open");
  assert.strictEqual(doc.respondedAt.getTime(), h.clock.t - DAY);
});

test("a warning set aside by the owner reopens once when critical, including after recovery", async () => {
  for (const state of ["snoozed", "acknowledged"]) {
    const h = harness();
    const warn = candidate("text_idx", { severity: "warn" });
    const critical = candidate("text_idx", { severity: "critical" });
    await h.told(await h.run([warn]));
    await h.findings.updateOne({ _id: ID }, { $set: { state, snoozedUntil: state === "snoozed" ? new Date(T0 + DAY) : null } });
    assert.deepStrictEqual((await h.run([warn])).toTell, []);
    const worse = await h.run([critical]);
    assert.deepStrictEqual(worse.toTell.map((f) => f._id), [ID]);
    assert.strictEqual(h.doc(ID).state, "open");
    assert.strictEqual(h.doc(ID).snoozedUntil, null);
    await h.told(worse);
    assert.deepStrictEqual((await h.run([critical])).toTell, []);
    await h.run([]);
    assert.strictEqual((await h.run([critical])).toTell.length, 1);
  }
});

test("each telling counts in the episode, and a reopening, a worse severity or a snooze's end starts the count again while the life count goes on", async () => {
  const h = harness();
  await h.told(await h.run([candidate("text_idx")]));
  const brief = () => markBriefed({ collections: { findings: h.findings }, now: () => h.clock.t }, [h.doc(ID)]);
  const counts = () => [h.doc(ID).episodeTold, h.doc(ID).toldCount];
  await brief();
  assert.deepStrictEqual(counts(), [2, 2]);
  await h.run([candidate("text_idx")]);
  assert.deepStrictEqual(counts(), [2, 2], "an unchanged run keeps the count");
  await h.told(await h.run([candidate("text_idx", { severity: "critical" })]));
  assert.deepStrictEqual(counts(), [1, 3]);
  await h.run([]);
  await h.told(await h.run([candidate("text_idx")]));
  assert.deepStrictEqual(counts(), [1, 4]);
  await h.findings.updateOne({ _id: ID }, { $set: { state: "snoozed", snoozedUntil: new Date(h.clock.t - 1) } });
  await h.run([candidate("text_idx")]);
  assert.deepStrictEqual(counts(), [0, 4]);
});
