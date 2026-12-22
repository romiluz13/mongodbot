// The demo's one invented day. MongoDBot's words here are the ones the shipped code writes, and test/demo.test.mjs
// rebuilds them with that code. The Sentinel's reason and the expected effect are a model's sentences, so they are invented.
const suggestion = "Slow query on shop.orders: avg 148 ms, inefficiency 12500; index {status:1, createdAt:-1} suggested";
const effect = "Adds an index on status and createdAt to the orders collection.";
const id = "w-5e2a9c41b7d0";
const vitals = "Vitals: M10, memory 62%, connections 41 of 1500, disk 38%, CPU 7%";
const fine = "Checked, found fine: replication lag 0 s; oplog window 112.5 h; newest backup 1.6 h old, one due every 6 h; nodes pinging 3 of 3, newest ping 2 min ago";
const header = "Morning brief, cluster1:";

export const brief = ["MongoDBot:", header, `Fix ready: ${suggestion}. ${effect} It waits for your Approve or Reject on the chat page.`, vitals, fine];

export const briefAfterApprove = [
  "MongoDBot:",
  header,
  "Index follow-up, shop.orders {status: 1, createdAt: -1}: slow queries on status went from 40 in the 24 h before to 2 in the 24 h after, median documents examined 12500 to 10. That fits the index helping; less traffic would look the same (Atlas slow query log, sampled).",
  vitals,
  fine,
];

export const briefAfterReject = ["MongoDBot:", header, `Still open: ${suggestion}, open 1 day`, vitals, fine];

export const card = {
  id,
  title: `Review create-index (${id})`,
  summary: "creates an index",
  where: "example-project / cluster1 / shop",
  sentinelReason: "The command builds one index on shop.orders, on the two fields the proposal names.",
  sentinel: "The Sentinel is a second model that checks each proposed change before you see it.",
  effect,
  askedBy: "Proposed during a scheduled watch run. No message of yours asked for it.",
  command: "create-index " + JSON.stringify({ database: "shop", collection: "orders", definition: [{ type: "classic", keys: { status: 1, createdAt: -1 } }] }, null, 2),
  followNote: "MongoDBot will compare the slow queries on this collection for 24 hours before and after, and tell you in a morning brief.",
};
