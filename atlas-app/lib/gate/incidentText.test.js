"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { masked } = require("./incidentText");

test("no value of a filter is kept, however deep, and its field names are", () => {
  const cases = [
    ["{ ssn: 12345, age: { $gt: 44 } } is slow", "{ ssn: <value>, age: { $gt: <value> } } is slow"],
    ["{ age: { $in: [12345, 67890] } }", "{ age: { $in: [<value>, <value>] } }"],
    ['{"name": "Casey Doe", "paid": true}', '{"name": <value>, "paid": <value>}'],
    ["{ name: 'O\"Brien', at: ISODate(\"2026-01-02T03:04:05Z\") }", "{ name: <value>, at: <value> }"],
    ["{ day: 2026-01-02T03:04:05Z }", "{ day: <value> }"],
    ["a cut filter { ssn: 12345, na", "a cut filter { ssn: <value>, <value>"],
  ];
  for (const [text, kept] of cases) assert.strictEqual(masked(text), kept);
});

test("quoted words are not kept, in any quotes", () => {
  for (const quoted of ['"Casey Doe"', "'Casey Doe'", "'O'Brien'", "“Casey Doe”", "‘Casey’", "`Casey Doe`", '"Casey"']) assert.strictEqual(masked("a scan for " + quoted + ", twice"), "a scan for <value>, twice", quoted);
});

test("the names an index advice is made of stay readable", () => {
  for (const text of [
    'Create index {"status": 1, "createdAt": -1} on shop.orders',
    'drop the index "status_1_createdAt_-1" on "shop.orders"',
    "add an index on `status` and use { body: \"text\", place: '2dsphere' }",
  ]) assert.strictEqual(masked(text), text);
});

test("a long number is an identifier unless it is counted or measured", () => {
  assert.strictEqual(masked("read 80000000 documents for customer 54123456"), "read 80000000 documents for customer <number>");
  assert.strictEqual(masked("took 4000000-5000000 ms after a call to 054-123-4567"), "took 4000000-5000000 ms after a call to <number>");
});

test("card, phone and account numbers are not kept, however they are grouped or counted", () => {
  const cases = [
    ["card 4111 1111 1111 1111 failed", "card <number> failed"],
    ["card 4111-1111-1111-1111 rows", "card <number> rows"],
    ["card 3782 822463 10005.", "card <number>."],
    ["call +972 52 123 4567, or 052 123 4567", "call <number>, or <number>"],
    ["call (555) 123-4567 or 555 123 4567", "call (555) <number> or <number>"],
    ["orderId 900112233 rows", "orderId <number> rows"],
    ["for acct 12345678 docs", "for acct <number> docs"],
    ["userId=48213 is slow", "userId=<number> is slow"],
    ["customer 48213 and account no. 5521", "customer <number> and account no. <number>"],
    ["customer_id: 48213", "customer_id: <number>"],
    ["ssn 123-45-6789", "ssn <number>"],
    ["a lookup by customer 48213, one per user 48213", "a lookup by customer <number>, one per user <number>"],
    ["per customer: 900112233", "per customer: <number>"],
    ["for account 12345678 index keys", "for account <number> index keys"],
    ["98765432 Casey documents", "<number> Casey documents"],
  ];
  for (const [text, kept] of cases) assert.strictEqual(masked(text), kept);
});

test("IPv6 addresses, UUIDs and access tokens are not kept", () => {
  const cases = [
    ["host 2001:db8::1 and [fe80::1]:27017", "host <address> and [<address>]:27017"],
    ["from 2001:0db8:85a3:0000:0000:8a2e:0370:7334.", "from <address>."],
    ["session 3f2b8c1e-9d4a-4c6b-8e2f-1a2b3c4d5e6f", "session <id>"],
    ["key sk-" + "live-9aK2jLmN03", "key <token>"],
    ["key sk_" + "live_9aK2jLmN03xx, then gh" + "p_" + "16C7e42F292c6912E7710c838347Ae178B4a", "key <token>, then <token>"],
    ["with mdb_sa_" + "sk_AbCdEf12_3456 signed in", "with <token> signed in"],
    ["Bearer ey" + "JhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abc-DEF_123", "Bearer <token>"],
    ["Bearer " + "0123456789" + "abcdef012345 failed", "Bearer <token> failed"],
    ["key 0123456789" + "abcdef012345", "key <id>"],
    ["token " + "abcdef" + "123456 expired", "token <value> expired"],
    ["secret " + "Zx81" + "abcdefgh", "secret <value>"],
    ["password: hunter2 and api_key=abc", "password: <value> and api_key=<value>"],
    ["password hunter2pass was in the query", "password <value> was in the query"],
  ];
  for (const [text, kept] of cases) assert.strictEqual(masked(text), kept);
});

test("a quote that is opened and never closed is not kept to its end", () => {
  assert.strictEqual(masked('a scan for "Casey Doe of Springfield'), "a scan for <value>");
  assert.strictEqual(masked("a scan for “Casey Doe"), "a scan for <value>");
  assert.strictEqual(masked('a "b {x: 5} c" d'), "a <value>{x: <value>} c<value>");
});

test("ordinary figures, times, versions and names stay readable", () => {
  for (const text of [
    "examined 80000000 documents and returned 1200 in 4000000-5000000 ms",
    "10 000 000 documents, 80,000,000 keys and 12345678 docs",
    "points 1100 1250 1300, then 212 2600 2700",
    "10:20:30 on 2026-12-16, or 2026-12-16T02:10:00Z",
    "MongoDB 9.0.9 on shard-00-01 of atlas-ab12cd-shard-00-02, tier M30",
    "customerId_1_createdAt_-1 on shop.orders2026 with pk_status_1",
    "shape 269282dd took 46% of 3000 connections, up 30% from 12.5 GiB",
    "order 3 fields first; the user CPU was 9100 ms and client waits 30000 ms",
    "It scanned 98765432 index keys and 12345678 matching documents over 1234567 runs",
    "Documents per customer: 12000",
    "Each user: 25000 queries",
    "the token status_1_createdAt_-1 index, the secret collection and the token expired",
    "the bearer authentication is basic information",
    "the password changed 2 times, and an index on { token: 1 } serves it",
    "SYSTEM_NORMALIZED_CPU_USER added a bad cache: 95%",
  ]) assert.strictEqual(masked(text), text);
});
