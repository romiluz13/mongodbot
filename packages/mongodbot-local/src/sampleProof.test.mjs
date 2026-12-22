import assert from "node:assert/strict";
import test from "node:test";

import { createSampleProof } from "./sampleProof.mjs";

const GIB = 1024 ** 3;
const TARGET = { projectId: "p", clusterName: "c", database: "shop" };
const record = (keys = { status: 1, createdAt: -1 }) => ({ _id: "w-1", arguments: { database: "shop", collection: "orders", definition: [{ keys }] }, target: TARGET });
const documents = (count) => Array.from({ length: count }, (_, i) => ({ _id: i, status: "SECRETVALUE", createdAt: i }));
const ANSWER = { before: { scan: true, sort: true, examined: 1000, returned: 40 }, after: { scan: false, sort: false, examined: 40, returned: 40 } };

function setup({ answer = ANSWER, exec, images = "mongodb/mongodb-atlas-local:8.3.3\nmongodbot-app:latest\nquay.io/mongodb/mongodb-atlas-local:9.0.9\n", indexes = [{ name: "_id_", spec: { key: { _id: 1 } } }], count = 1000, free = 8 * GIB, sampled } = {}) {
  const calls = [];
  const logs = [];
  const asked = [];
  const docker = async (args, options) => {
    calls.push({ args, input: options?.input });
    if (args[0] === "images") return images;
    if (args[0] === "exec") return exec ? exec() : "noise\nPROOF " + JSON.stringify(answer) + "\n";
    return "";
  };
  const proof = createSampleProof({
    docker,
    free: () => free,
    indexes: async () => ({ ok: true, indexes }),
    sample: async (call) => (asked.push(call), sampled ?? { ok: true, documents: documents(count) }),
    logger: { log: (event, detail) => logs.push({ event, ...detail }) },
  });
  return { proof, calls, logs, asked, ran: (name) => calls.filter((call) => call.args[0] === name) };
}

test("the card says what the plan was and is on the sample, with the query tried and no time", async () => {
  const { proof } = setup();
  const { label, text } = await proof(record());
  assert.equal(label, "Tried on a sample");
  assert.equal(
    text,
    "On 1,000 documents of shop.orders, for a query on one value of status, sorted by createdAt. Now: reads the whole collection, 1,000 documents read for 40 returned, sorted in memory. With this index: uses an index, 40 documents read for 40 returned. This shows the plan, not the speed, and your own query may differ (MongoDB 9.0.9, copied fields only, already deleted)."
  );
});

test("the container has no network and no published port, keeps its data in memory, ends itself, pulls nothing and is always removed", async () => {
  const { proof, ran } = setup();
  await proof(record());
  const args = ran("run")[0].args;
  const after = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(after("--network"), "none");
  assert.equal(after("--pull"), "never");
  assert.match(after("--tmpfs"), /^\/data\/proof:/);
  assert.ok(args.includes("--rm") && args.includes("--read-only"));
  assert.ok(!args.some((arg) => arg === "-p" || arg.startsWith("--publish")));
  assert.match(args.at(-1), /timeout 60 mongod/);
  assert.ok(args.includes("quay.io/mongodb/mongodb-atlas-local:9.0.9"));
  assert.deepEqual(ran("rm")[0].args, ["rm", "--force", "--volumes", after("--name")]);
});

test("it reads only the fields the indexes name, and copies the existing index that could serve the query", async () => {
  const { proof, asked, ran } = setup({ indexes: [{ name: "_id_", spec: { key: { _id: 1 } } }, { name: "status_1_total_1", spec: { key: { status: 1, total: 1 } } }, { name: "other_1", spec: { key: { other: 1 } } }] });
  await proof(record());
  assert.deepEqual(asked[0].projection, { status: 1, createdAt: 1, total: 1 });
  assert.equal(asked[0].limit, 1000);
  const sent = JSON.parse(ran("exec")[0].input.split("\n")[0]);
  assert.deepEqual(sent.existing, [{ status: 1, total: 1 }]);
  assert.deepEqual(sent.shape, { equal: ["status"], sort: { createdAt: -1 } });
});

test("no value of a document reaches the card, the log or a command line", async () => {
  for (const over of [{}, { answer: { failed: 'E11000 "SECRETVALUE"' } }, { exec: () => { throw new Error("SECRETVALUE"); } }, { exec: () => "SECRETVALUE\n" }]) {
    const { proof, calls, logs } = setup(over);
    const { text } = await proof(record());
    assert.doesNotMatch(text, /SECRETVALUE/);
    assert.doesNotMatch(JSON.stringify(calls.map((call) => call.args)), /SECRETVALUE/);
    assert.doesNotMatch(JSON.stringify(logs), /SECRETVALUE/);
  }
});

const SPECIAL = (over) => [{ name: "x", spec: { key: { status: 1 }, ...over } }];
for (const [name, over, keys, why] of [
  ["little memory", { free: 2 * GIB }, undefined, /short of memory/],
  ["no image", { images: "redis:7\n" }, undefined, /no MongoDB image/],
  ["a small collection", { count: 99 }, undefined, /fewer than 100 documents/],
  ["an unreadable sample", { sampled: { ok: false } }, undefined, /sample could not be read/],
  ["a text index", {}, { title: "text" }, /not one a sample can try/],
  ["the same index already there", { indexes: [{ name: "x", spec: { key: { status: 1, createdAt: -1 } } }] }, undefined, /already has this index/],
  ["a partial index on the same field", { indexes: SPECIAL({ partialFilterExpression: { a: 1 } }) }, undefined, /special index/],
  ["a sparse index on the same field", { indexes: SPECIAL({ sparse: true }) }, undefined, /special index/],
  ["a wildcard index on the whole document", { indexes: [{ name: "all", spec: { key: { "$**": 1 } } }] }, undefined, /wildcard index/],
  ["a wildcard index in a compound one", { indexes: [{ name: "part", spec: { key: { tenant: 1, "meta.$**": 1 } } }] }, undefined, /wildcard index/],
  ["only arrays in the field", { answer: { why: "no sampled document has a plain value in every field the index starts with" } }, undefined, /plain value/],
  ["an answer with no numbers", { answer: { before: {}, after: {} } }, undefined, /cannot|can be read|no answer/],
]) {
  test("with " + name + " the card says it was not tried, and why", async () => {
    const { proof, ran } = setup(over);
    const { text } = await proof(record(keys));
    assert.match(text, /^Not tried: /);
    assert.match(text, why);
    assert.equal(ran("run").length, ran("rm").length);
  });
}

test("a trial that hangs or fails still removes its container and never throws", async () => {
  const { proof, ran } = setup({ exec: () => { throw new Error("timed out"); } });
  assert.equal((await proof(record())).text, "Not tried: the trial could not be run.");
  assert.equal(ran("rm").length, 1);
});

test("an index that changes nothing on the sample is said to change nothing", async () => {
  const side = { scan: true, sort: false, examined: 1000, returned: 1000 };
  assert.match((await setup({ answer: { before: side, after: side } }).proof(record())).text, /On this sample the index changed nothing\./);
});
