"use strict";

// Run by restricted.test.js in a child process. It removes the built-ins the Atlas JavaScript support page marks
// unsupported (Array/Number statics, Math, Proxy, Reflect, WeakSet, BigInt) and the Buffer global, then drives
// executionReader, reconcileCore, deliverCore and render end to end.
const { EventEmitter } = require("events");
const BufferClass = require("buffer").Buffer;
const assert = require("assert");
const { fakeCollection, noticeEmitter } = require("./testSupport");
const reconcile = require("./index");
const deliver = require("../deliver/index");
const gate = require("../gate/index");

delete Array.isArray;
delete Array.from;
delete Array.of;
Object.getOwnPropertyNames(Number).forEach((key) => {
  if (typeof Number[key] === "function" && key !== "prototype") delete Number[key];
});
Math = undefined;
Reflect = undefined;
Proxy = undefined;
WeakSet = undefined;
BigInt = undefined;
delete global.Buffer;

const NOW = Date.parse("2026-11-21T12:00:00Z");

async function main() {
  const collections = { work: fakeCollection("work"), outbox: fakeCollection("outbox"), gateState: fakeCollection("gateState"), telegram: fakeCollection("telegram") };
  collections.work.docs.push({
    _id: "work-a1",
    kind: "alert_delta",
    status: "invoked",
    sessionId: "s1",
    executionId: "e1",
    alertIds: ["al1"],
    createdAt: new Date(NOW - 600000),
    invokedAt: new Date(NOW - 540000),
  });
  const body = JSON.stringify({
    execution: {
      execution_id: "e1",
      status: "completed",
      session_id: "s1",
      result: { kind: "finding", workId: "unknown", summary: "Scans rose.", coverageGaps: ["x"], claims: [{ text: "Scans rose", label: "MEASURED", evidenceIds: ["E1"] }] },
    },
  });
  const reader = reconcile.createExecutionReader(
    {
      clock: { setTimeout: setTimeout, clearTimeout: clearTimeout },
      getToken: async () => "tok",
      request(options, callback) {
        const req = new EventEmitter();
        req.abort = () => {};
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = {};
          callback(res);
          res.emit("data", BufferClass.from(body));
          res.emit("end");
        };
        return req;
      },
    },
    { projectId: "p", workspaceId: "w", apiVersion: "2026-01-01", timeoutMs: 1000, maxBytes: 65536, attempts: 2 }
  );
  const emitNotice = noticeEmitter(collections.outbox, () => NOW);
  const summary = await reconcile.runReconcile({ collections, now: () => NOW, emitNotice, readExecution: reader.read });
  assert.strictEqual(summary.succeeded, 1);
  const sent = [];
  const delivered = await deliver.recoverOutbox({
    config: { chatId: "1", groupId: "g", clusterName: "c", quietHours: { start: "22:00", end: "07:00" }, utcOffsetMinutes: 120 },
    collections: { outbox: collections.outbox, work: collections.work, telegram: collections.telegram },
    now: () => NOW,
    holderId: "h",
    isQuiet: gate.isQuiet,
    telegramApi: {
      async sendMessage(params) {
        sent.push(params.text);
        return { ok: true, message: { message_id: 1 } };
      },
    },
    reader: { listAlerts: async (p) => ({ ok: true, body: { results: p.pageNum === 1 ? [{ id: "al1", status: "OPEN", clusterName: "c" }] : [] } }) },
    emitNotice,
  });
  assert.strictEqual(delivered.outcomes.sent, 1);
  assert.ok(/Scans rose/.test(sent[0]));
}

main().then(
  () => console.log("restricted scenario ok"),
  (err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
  }
);
