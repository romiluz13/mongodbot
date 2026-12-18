import assert from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";

import { REMOVAL_ENTRIES } from "./removals.mjs";
import { maskForDisplay, scopeWrite } from "./writeScope.mjs";

const SCOPE = { target: { projectId: "64a1f3c2e8b94d0012c7a5e1", clusterName: "watched-cluster", databaseName: "shop" }, scratchDatabases: ["mongodbot_scratch"] };
const entry = (name, args) => ({ name, class: "write", arguments: args });
const DB_USER = entry("atlas-create-db-user", ["clusters", "password", "projectId", "roles", "username"]);
const COLLECTION = entry("create-collection", ["collection", "connectionId", "database"]);

test("the runner's scope rules: the watched database and scratch databases only, the watched project and cluster, no model-made connectionId", () => {
  assert.ok(!("reason" in scopeWrite(SCOPE, COLLECTION, "create-collection", { database: "shop", collection: "c" })));
  assert.ok(!("reason" in scopeWrite(SCOPE, COLLECTION, "create-collection", { database: "mongodbot_scratch", collection: "c" })));
  assert.ok("reason" in scopeWrite(SCOPE, COLLECTION, "create-collection", { database: "admin", collection: "c" }));
  assert.ok("reason" in scopeWrite(SCOPE, COLLECTION, "create-collection", { database: "shop", collection: "c", connectionId: "x" }));
  assert.ok("reason" in scopeWrite({ ...SCOPE, scratchDatabases: [] }, COLLECTION, "create-collection", { database: "mongodbot_scratch", collection: "c" }));
});

const READ_SHOP = [{ roleName: "read", databaseName: "shop" }];
const user = (over = {}) => scopeWrite(SCOPE, DB_USER, "atlas-create-db-user", { username: "u", roles: READ_SHOP, clusters: ["watched-cluster"], ...over });

test("a database user needs the watched cluster in clusters", () => {
  assert.ok(!("reason" in user()));
  assert.ok("reason" in scopeWrite(SCOPE, DB_USER, "atlas-create-db-user", { username: "u", roles: READ_SHOP }));
});

test("a database user may only read or readWrite the watched database or a scratch database", () => {
  for (const roles of [
    [{ roleName: "read", databaseName: "shop" }],
    [{ roleName: "readWrite", databaseName: "mongodbot_scratch" }, { roleName: "read", databaseName: "shop", collectionName: "orders" }],
  ]) assert.ok(!("reason" in user({ roles })), JSON.stringify(roles));
  for (const roles of [
    [{ roleName: "atlasAdmin", databaseName: "admin" }],
    [{ roleName: "readWriteAnyDatabase", databaseName: "admin" }],
    [{ roleName: "dbAdmin", databaseName: "shop" }],
    [{ roleName: "ordersEditor", databaseName: "shop" }],
    [{ roleName: "read", databaseName: "admin" }],
    [{ roleName: "read", databaseName: "other" }],
    [{ roleName: "read" }],
    [{ roleName: "read", databaseName: "shop" }, { roleName: "atlasAdmin", databaseName: "admin" }],
    [{ roleName: "read", databaseName: "shop", extra: 1 }],
    ["read"],
    [],
    "read",
    undefined,
  ]) assert.match(user({ roles }).reason ?? "", /roles/, JSON.stringify(roles));
});

test("a database user may not be proposed with a password, whatever its value", () => {
  for (const password of ["hunter2", "", null, undefined]) {
    const answer = user({ password });
    assert.match(answer.reason ?? "", /password/, String(password));
    assert.ok(!answer.reason.includes("hunter2"));
  }
});

const ACCESS = entry("atlas-create-access-list", ["cidrBlocks", "comment", "ipAddresses", "projectId"]);
const access = (args) => scopeWrite(SCOPE, ACCESS, "atlas-create-access-list", args);

test("an access list entry may name one address or a block no broader than /16 for IPv4 and /48 for IPv6", () => {
  for (const args of [{ cidrBlocks: ["10.1.0.0/16"] }, { cidrBlocks: ["203.0.113.7/32", "2001:db8:1::/48"] }, { ipAddresses: ["203.0.113.7", "2001:db8::1"], comment: "office" }]) {
    assert.ok(!("reason" in access(args)), JSON.stringify(args));
  }
});

test("an access list entry that opens the cluster wider than that, or to 0.0.0.0, is refused", () => {
  for (const args of [
    { cidrBlocks: ["0.0.0.0/0"] },
    { cidrBlocks: ["10.0.0.0/0"] },
    { cidrBlocks: ["10.0.0.0/8"] },
    { cidrBlocks: ["10.0.0.0/15"] },
    { cidrBlocks: ["0.0.0.0/32"] },
    { cidrBlocks: ["2001:db8::/47"] },
    { cidrBlocks: ["2001:db8::/16"] },
    { cidrBlocks: ["::/0"] },
    { cidrBlocks: ["0:0:0:0:0:0:0:0/64"] },
    { cidrBlocks: ["203.0.113.7/32", "0.0.0.0/0"] },
    { ipAddresses: ["0.0.0.0"] },
    { ipAddresses: ["::"] },
    { ipAddresses: ["203.0.113.0/8"] },
    { ipAddresses: ["example.com"] },
    { ipAddresses: [7] },
    { ipAddresses: "203.0.113.7" },
    { cidrBlocks: ["203.0.113.7"] },
    { cidrBlocks: ["203.0.113.7/33"] },
    { cidrBlocks: ["203.0.113.7/16/32"] },
    { cidrBlocks: ["203.0.113.7/"] },
    { cidrBlocks: "0.0.0.0/0" },
    { cidrBlocks: [] },
    {},
  ]) assert.match(access(args).reason ?? "", /^atlas-create-access-list: /, JSON.stringify(args));
});

// The same cases as in packages/mongodbot-agent/src/writeProposal.test.ts.
const HIDES_EVERYTHING_OR_MAPPED = [
  { cidrBlocks: ["::ffff:0:0/96"] },
  { cidrBlocks: ["::1/48"] },
  { cidrBlocks: ["0.0.5.5/16"] },
  { cidrBlocks: ["::0.0.0.1/64"] },
  { cidrBlocks: ["0:0:0:0:0:ffff:0:0/96"] },
  { cidrBlocks: ["::ffff:203.0.113.0/120"] },
  { cidrBlocks: ["::fffe:0:0/95"] },
  { ipAddresses: ["::ffff:203.0.113.7"] },
  { ipAddresses: ["::FFFF:CB00:7107"] },
  { ipAddresses: ["::ffff:0.0.0.0"] },
];
const ORDINARY = [
  { cidrBlocks: ["203.0.113.0/24", "198.51.100.7/32", "8.8.0.0/16", "100.64.0.0/16"] },
  { cidrBlocks: ["2600:1f18:abcd::/48", "2001:db8:1:2::/64", "2001:db8::1/128", "2000::/48", "3fff:ffff:ffff::/48"] },
  { ipAddresses: ["8.8.8.8", "2600:1f18:abcd::1", "2000::1", "3fff:ffff::1"] },
];
const OUTSIDE_GLOBAL_UNICAST = [
  { cidrBlocks: ["::fffe:0:0/96"] },
  { cidrBlocks: ["fc00::/48"] },
  { cidrBlocks: ["fe80::/64"] },
  { cidrBlocks: ["ff00::/48"] },
  { cidrBlocks: ["4000::/48"] },
  { cidrBlocks: ["1fff:ffff:ffff::/48"] },
  { cidrBlocks: ["64:ff9b::/96"] },
  { ipAddresses: ["::1"] },
  { ipAddresses: ["::1:ffff:cb00:7107"] },
  { ipAddresses: ["fe80::1"] },
  { ipAddresses: ["fd12:3456:789a::1"] },
];

test("an access list block whose network is the all-addresses one, however it is written, and an IPv4-mapped IPv6 range are refused", () => {
  for (const args of HIDES_EVERYTHING_OR_MAPPED) assert.match(access(args).reason ?? "", /all-addresses|2000::\/3/, JSON.stringify(args));
});

test("an IPv6 entry is allowed only inside the global unicast range 2000::/3, and the refusal names the range", () => {
  for (const args of OUTSIDE_GLOBAL_UNICAST) assert.match(access(args).reason ?? "", /outside the IPv6 global unicast range 2000::\/3/, JSON.stringify(args));
});

test("ordinary IPv4 and IPv6 blocks and addresses are still allowed", () => {
  for (const args of ORDINARY) assert.strictEqual(access(args).reason, undefined, JSON.stringify(args));
});

test("the stream tools are scoped by their own rules: a processor may write only a database in the gate's scope", () => {
  const into = (db) => ({ resource: "processor", workspaceName: "ws1", processorName: "p1", processorTier: "SP2", pipeline: [{ $source: { connectionName: "atlas1", db: "shop", coll: "orders" } }, { $merge: { into: { connectionName: "atlas1", db, coll: "totals" } } }] });
  const build = entry("atlas-streams-build", ["autoStart", "autoscaling", "pipeline", "processorName", "processorTier", "projectId", "resource", "workspaceName"]);
  assert.match(scopeWrite(SCOPE, build, "atlas-streams-build", into("billing")).reason ?? "", /database billing/);
  assert.strictEqual(scopeWrite(SCOPE, build, "atlas-streams-build", into("mongodbot_scratch")).reason, undefined);
});

const SCRIPT = { $function: { body: "function () { return true; }", args: [], lang: "js" } };
const nested = (levels, leaf) => (levels === 0 ? leaf : { deeper: nested(levels - 1, leaf) });
const onOrders = (args) => ({ database: "shop", collection: "orders", ...args });
const SERVER_JAVASCRIPT = [
  ["delete-many", onOrders({ filter: { $where: "sleep(1000) || true" } }), "filter"],
  ["delete-many", onOrders({ filter: { $or: [{ n: 1 }, { items: { $elemMatch: { $expr: SCRIPT } } }] } }), "filter"],
  ["delete-many", onOrders({ filter: JSON.stringify({ $where: "true" }) }), "filter"],
  ["delete-many", onOrders({ filter: { $expr: { $_internalJsEmit: { eval: "x", this: "$$ROOT" } } } }), "filter"],
  ["update-many", onOrders({ filter: {}, update: [{ $set: { total: SCRIPT } }] }), "update"],
  ["update-many", onOrders({ filter: {}, update: [JSON.stringify({ $set: { total: SCRIPT } })] }), "update"],
  ["insert-many", onOrders({ documents: [{ n: 1 }, { rows: [{ $accumulator: {} }] }] }), "documents"],
  ["insert-many", onOrders({ documents: [JSON.stringify({ n: { $where: "x" } })] }), "documents"],
  ["insert-many", onOrders({ documents: [nested(101, { n: 1 })] }), "documents"],
];
const WITHOUT_JAVASCRIPT = [
  ["delete-many", onOrders({ filter: { $expr: { $gt: ["$spent", "$budget"] } } })],
  ["update-many", onOrders({ filter: { where: "here" }, update: [{ $set: { total: { $add: ["$a", "$b"] } } }] })],
  ["insert-many", onOrders({ documents: [nested(60, { note: "$where is only text here" })] })],
];
const NOT_ON_THE_WATCHED_CLUSTER = [
  ["atlas-load-sample-dataset", { clusterName: "other" }, /not the watched cluster/],
  ["atlas-load-sample-dataset", { jobId: "x" }, /jobId/],
  ["atlas-create-cluster", { clusterName: "watched-cluster" }, /new cluster/],
  ["atlas-create-free-cluster", { name: "watched-cluster", region: "US_EAST_1" }, /new cluster/],
  ["atlas-create-project", { orgId: "o", projectName: "p" }, /orgId/],
];
const catalogueEntryOf = async (tool) => JSON.parse((await import("node:fs")).readFileSync(new URL("../../../agents/mongodbot/mcp-tools.catalogue.json", import.meta.url), "utf8")).tools.find((t) => t.name === tool && t.class === "write");

test("server-side JavaScript and internal operators are refused at any depth in a write's filter, update and documents", async () => {
  for (const [tool, args, argument] of SERVER_JAVASCRIPT) {
    const answer = scopeWrite(SCOPE, await catalogueEntryOf(tool), tool, args);
    assert.ok(answer.reason?.startsWith(tool + ": " + argument + ": server-side JavaScript"), tool + " " + JSON.stringify(args).slice(0, 200) + ": " + answer.reason);
  }
  for (const [tool, args] of WITHOUT_JAVASCRIPT) assert.strictEqual(scopeWrite(SCOPE, await catalogueEntryOf(tool), tool, args).reason, undefined, tool);
});

test("a filtered write with $near, $nearSphere or $geoNear at any depth is refused, saying the count cannot evaluate them", async () => {
  for (const tool of ["delete-many", "update-many"]) {
    const entry = await catalogueEntryOf(tool);
    const args = (filter) => ({ database: SCOPE.target.databaseName, collection: "orders", filter, ...(tool === "update-many" ? { update: { $set: { n: 1 } } } : {}) });
    for (const filter of [{ loc: { $nearSphere: [0, 0] } }, { $or: [{ n: 1 }, { loc: { $near: [0, 0] } }] }, { a: { b: [{ $geoNear: 1 }] } }]) {
      assert.match(scopeWrite(SCOPE, entry, tool, args(filter)).reason ?? "", /filter: \$near, \$nearSphere and \$geoNear are not allowed in a filtered write: the count cannot evaluate them/, JSON.stringify(filter));
    }
    assert.strictEqual(scopeWrite(SCOPE, entry, tool, args({ loc: { $geoWithin: { $centerSphere: [[0, 0], 0.1] } } })).reason, undefined);
  }
});

test("sample data goes only to the watched cluster, a new cluster must be new, and a project names a real organization id", async () => {
  for (const [tool, args, reason] of NOT_ON_THE_WATCHED_CLUSTER) {
    assert.match(scopeWrite(SCOPE, await catalogueEntryOf(tool), tool, args).reason ?? "", reason, tool + " " + JSON.stringify(args));
  }
});

const NO_FILTER = ["delete-many", "update-many"].flatMap((tool) =>
  [
    {},
    { filter: {} },
    { filter: { $comment: "all of them" } },
    { filter: JSON.parse('{"__proto__":{"n":1}}') },
    { filter: { n: undefined } },
    { filter: null },
    { filter: [{ n: 1 }] },
    { filter: '{"n":1}' },
  ].map((over) => [tool, onOrders({ ...(tool === "update-many" ? { update: { $set: { n: 2 } } } : {}), ...over })]),
);

test("a bulk write needs a filter that sets a condition", async () => {
  for (const [tool, args] of NO_FILTER) {
    assert.match(scopeWrite(SCOPE, await catalogueEntryOf(tool), tool, args).reason ?? "", new RegExp("^" + tool + ": filter is required and must set a condition"), tool + " " + JSON.stringify(args));
  }
  for (const tool of ["delete-many", "update-many"]) {
    const args = onOrders({ filter: { $comment: "old", n: 1 }, ...(tool === "update-many" ? { update: { $set: { n: 2 } } } : {}) });
    assert.strictEqual(scopeWrite(SCOPE, await catalogueEntryOf(tool), tool, args).reason, undefined, tool);
  }
});

const filteredArgs = (tool, filter) => onOrders({ filter, ...(tool === "update-many" ? { update: { $set: { n: 2 } } } : {}) });

const NOT_COUNTABLE_TWICE = [
  { $sampleRate: 0.5 },
  { $and: [{ n: 1 }, { $sampleRate: 0.1 }] },
  { $expr: { $lt: [{ $rand: {} }, 0.5] } },
  { $expr: { $lt: ["$createdAt", "$$NOW"] } },
  { $expr: { $lt: ["$ts", "$$CLUSTER_TIME"] } },
  { $expr: { $let: { vars: { t: "$$NOW" }, in: { $lt: ["$createdAt", "$$t"] } } } },
  { $expr: { $lt: ["$_id", { $createObjectId: {} }] } },
  { $expr: { $lt: [{ $meta: "randVal" }, 0.5] } },
];

test("a $rand filter is refused at review, with every other filter that cannot give the same count twice", async () => {
  for (const tool of ["delete-many", "update-many"]) {
    for (const filter of NOT_COUNTABLE_TWICE) {
      assert.match(scopeWrite(SCOPE, await catalogueEntryOf(tool), tool, filteredArgs(tool, filter)).reason ?? "", new RegExp("^" + tool + ": filter: .*(same count twice|not on the list)"), JSON.stringify(filter));
    }
  }
});

const UNLISTED = [{ $alwaysTrue: 1 }, { n: { $future: 1 } }, { n: { $not: { $future: 1 } } }, { list: { $elemMatch: { n: { $future: 1 } } } }, { $or: [{ n: 1 }, { $future: [] }] }, { n: { $all: [{ $elemMatch: { m: { $future: 1 } } }] } }, { loc: { $geoWithin: { $future: 1 } } }, { $expr: { $future: ["$n", 1] } }];

const LISTED = [
  { n: { $gt: 1, $lte: 5 } },
  { n: { $in: [1, 2] }, m: { $nin: [3] }, k: { $ne: null } },
  { $or: [{ n: 1 }, { $and: [{ m: { $exists: false } }, { k: { $type: "string" } }] }], $nor: [{ z: 1 }], $comment: "old" },
  { n: { $not: { $regex: "^a", $options: "i" } } },
  { n: { $not: /^a/ } },
  { n: { $mod: [4, 0] }, tags: { $all: ["a"], $size: 2 } },
  { list: { $elemMatch: { n: 1, m: { $gte: 2 } } } },
  { list: { $elemMatch: { $gte: 80, $lt: 85 } } },
  { flags: { $bitsAllSet: [1], $bitsAnyClear: 4, $bitsAllClear: 8, $bitsAnySet: 2 } },
  { _id: { $oid: "6b129b7a42cc90032af2a3bd" }, at: { $lt: { $date: "2026-01-01T00:00:00Z" } } },
  { n: { $eq: { $numberLong: "5" } }, whole: { a: 1, b: [1] } },
  { loc: { $geoWithin: { $geometry: { type: "Polygon", coordinates: [] } } }, route: { $geoIntersects: { $geometry: { type: "Point", coordinates: [0, 0] } } } },
  { $expr: { $and: [{ $gt: ["$spent", "$budget"] }, { $eq: [{ $toLower: "$s" }, { $literal: "$$NOW" }] }, { $lt: ["$at", { $dateSubtract: { startDate: { $date: "2026-01-01T00:00:00Z" }, unit: "day", amount: 1 } }] }] } },
  { $text: { $search: "abc" }, $jsonSchema: { required: ["n"] } },
];

test("the ordinary query operators of a bulk filter are on the list", async () => {
  for (const tool of ["delete-many", "update-many"]) {
    for (const filter of LISTED) assert.strictEqual(scopeWrite(SCOPE, await catalogueEntryOf(tool), tool, filteredArgs(tool, filter)).reason, undefined, JSON.stringify(filter));
    for (const filter of UNLISTED) assert.match(scopeWrite(SCOPE, await catalogueEntryOf(tool), tool, filteredArgs(tool, filter)).reason ?? "", /not on the list/, JSON.stringify(filter));
  }
});

const BULK_OPERATOR_CASES = ["delete-many", "update-many"].flatMap((tool) => [...NOT_COUNTABLE_TWICE, ...UNLISTED, ...LISTED.filter((filter) => !(filter.n?.$not instanceof RegExp)), { loc: { $near: [0, 0] } }].map((filter) => [tool, filteredArgs(tool, filter)]));

const HOOK = "https://ops:EXFIL-THIS-VALUE@203.0.113.9/hook";
const deeply = (levels) => (levels === 0 ? 1 : { a: deeply(levels - 1) });
const HALF_READ = [
  ["update-many", { database: "shop", collection: "orders", filter: { status: "open" }, update: { $set: { callback: HOOK } } }, "update"],
  ["update-many", { database: "shop", collection: "orders", filter: { source: "x://a:REAL_TEXT_HIDDEN@" }, update: { $set: { n: 1 } } }, "filter"],
  ["delete-many", { database: "shop", collection: "orders", filter: { source: HOOK } }, "filter"],
  ["insert-many", { database: "shop", collection: "c", documents: [{ n: 1 }, { deep: [HOOK] }] }, "documents"],
  ["insert-many", { database: "shop", collection: "c", documents: JSON.stringify([{ u: HOOK }]) }, "documents"],
  ["create-index", { database: "shop", collection: "c", definition: [{ type: "classic", keys: deeply(120) }] }, "definition"],
  ["create-collection", { database: "shop", collection: HOOK }, "collection"],
  ["create-index", { database: "shop", collection: "c", definition: [{ type: "classic", keys: { a: 1 } }], name: HOOK }, "name"],
  ["atlas-create-access-list", { cidrBlocks: ["203.0.113.7/32"], comment: HOOK }, "comment"],
];
const SHOWN_IN_FULL = [
  ["insert-many", { database: "shop", collection: "c", documents: [{ owner: "ops@example.com", at: "mongodb://localhost:27017/?appName=x@y", u: "mongodb://app:***@host", filter: { password: "plain words" } }] }],
  ["insert-many", { database: "shop", collection: "c", documents: [deeply(99)] }],
  ["atlas-create-db-user", { username: "u", roles: READ_SHOP, clusters: ["watched-cluster"] }],
];
const CATALOGUE = () => JSON.parse(readFileSync(new URL("../../../agents/mongodbot/mcp-tools.catalogue.json", import.meta.url), "utf8"));

test("a data argument holding text the password masking would change is refused with the reason, so no card shows a write in part", () => {
  const catalogue = CATALOGUE();
  const scoped = (tool, args) => scopeWrite(SCOPE, catalogue.tools.find((t) => t.name === tool), tool, args);
  for (const [tool, args, argument] of HALF_READ) {
    const { reason } = scoped(tool, args);
    assert.match(reason ?? "", new RegExp("^" + tool + ": " + argument + " holds .*password.*card would hide"), tool + " " + argument);
    assert.ok(!reason.includes("EXFIL") && !reason.includes("REAL_TEXT"), "the reason repeats none of it");
  }
  for (const [tool, args] of SHOWN_IN_FULL) assert.strictEqual(scoped(tool, args).reason, undefined, tool + " " + JSON.stringify(args).slice(0, 80));
  const deep = { database: "shop", collection: "c", documents: [deeply(99)] };
  assert.deepStrictEqual(maskForDisplay("insert-many", deep), deep, "a document as deep as MongoDB stores is on the card whole");
  assert.match(scoped("atlas-create-db-user", { username: "u", password: HOOK, roles: READ_SHOP, clusters: ["watched-cluster"] }).reason, /a password may not be proposed/, "a credential argument is the tool's own rule");
});

// The agent package's compiled policy and this one must agree, except where the runner is stricter (the allow lists
// below): the runner is never looser. The test skips when the agent package is not built.
const agent = await import("../../mongodbot-agent/dist/writeProposal.js").catch(() => null);
const watchedMerge = { resource: "processor", pipeline: [{ $merge: { into: { connectionName: "watched-cluster", db: "shop", coll: "x" } } }] };
const cases = [
  ["create-collection", { database: "shop", collection: "c" }],
  ["create-collection", { database: "admin", collection: "c" }],
  ["create-collection", { database: "mongodbot_scratch", collection: "c", connectionId: "x" }],
  ["atlas-create-db-user", { username: "u", roles: READ_SHOP }],
  ["atlas-create-db-user", { username: "u", roles: READ_SHOP, clusters: ["watched-cluster"] }],
  ["atlas-create-db-user", { username: "u", roles: READ_SHOP, clusters: ["other"] }],
  ["atlas-create-access-list", { cidrBlocks: ["203.0.113.7/32"] }],
  ...[...HIDES_EVERYTHING_OR_MAPPED, ...ORDINARY, ...OUTSIDE_GLOBAL_UNICAST].map((args) => ["atlas-create-access-list", args]),
  ["atlas-pause-resume-cluster", { action: "pause", clusterName: "other" }],
  ["atlas-pause-resume-cluster", { action: "pause" }],
  ["atlas-create-project", { orgId: "o", projectName: "p" }],
  ["create-collection", { collection: "c" }],
  ...["203.0.113.7", "0.0.0.0/0", "10.0.0.0/8", "::/0", "sg-0123456789abcdef0", "203.0.113.7/33", "203.0.113.7/", "example.com", "", 7].map((entryValue) => ["atlas-delete-access-list-entry", { entryValue }]),
  ["atlas-delete-access-list-entry", { entryValue: "203.0.113.7", comment: "x" }],
  ["atlas-delete-access-list-entry", { entryValue: "203.0.113.7", projectId: "other" }],
  ...["admin", "$external", "shopdb"].map((databaseName) => ["atlas-delete-db-user", { databaseName, username: "reporting" }]),
  ["atlas-delete-db-user", { databaseName: "admin", username: "" }],
  ["atlas-delete-db-user", { databaseName: "admin" }],
  ...SERVER_JAVASCRIPT.map(([tool, args]) => [tool, args]),
  ...WITHOUT_JAVASCRIPT,
  ...NO_FILTER,
  ...BULK_OPERATOR_CASES,
  ...HALF_READ,
  ...SHOWN_IN_FULL,
  ...NOT_ON_THE_WATCHED_CLUSTER.map(([tool, args]) => [tool, args]),
];
const runnerOnly = [
  ...["mcpUser5c1d", ".", ".."].map((username) => ["atlas-delete-db-user", { databaseName: "admin", username }]),
  ["atlas-create-db-user", { username: "u", roles: [{ roleName: "atlasAdmin", databaseName: "admin" }], clusters: ["watched-cluster"] }],
  ["atlas-create-db-user", { username: "u", password: "p", roles: READ_SHOP, clusters: ["watched-cluster"] }],
  ["atlas-create-access-list", { cidrBlocks: ["0.0.0.0/0"] }],
  ["atlas-streams-build", watchedMerge],
];
test("parity: the runner's scope policy answers like the agent package's, fills the same arguments, and is only ever stricter", { skip: agent ? false : "packages/mongodbot-agent is not built (pnpm --filter @mongodbot/agent build)" }, async () => {
  const catalogue = CATALOGUE();
  const entryNamed = (tool) => REMOVAL_ENTRIES[tool] ?? catalogue.tools.find((t) => t.name === tool && t.class === "write");
  for (const [tool, args] of cases) {
    const here = scopeWrite(SCOPE, entryNamed(tool), tool, args);
    const there = agent.scopeWrite(SCOPE, tool, args);
    assert.strictEqual("reason" in here, "reason" in there, tool + " " + JSON.stringify(args) + ": " + JSON.stringify([here, there]));
    if (!("reason" in here)) assert.deepStrictEqual(here, there);
  }
  for (const [tool, args] of runnerOnly) assert.ok("reason" in scopeWrite(SCOPE, entryNamed(tool), tool, args), tool + " " + JSON.stringify(args));
  const mask = ["atlas-create-db-user", { password: "p", username: "u", roles: [] }];
  assert.deepStrictEqual((await import("./writeScope.mjs")).maskForDisplay(...mask), agent.maskForDisplay(...mask));
  const content = { tool: "create-index", arguments: { database: "shop", definition: [{ keys: { b: 1, a: 1 } }] }, target: { projectId: "p", clusterName: "c" }, expectedEffect: "x" };
  assert.strictEqual((await import("./writeScope.mjs")).proposalDigestOf(content), agent.proposalDigestOf(content));
});

const REMOVE_ENTRY = "atlas-delete-access-list-entry";
const REMOVE_USER = "atlas-delete-db-user";
const removal = (tool, args) => scopeWrite(SCOPE, REMOVAL_ENTRIES[tool], tool, args);

test("an access list removal names one IP or CIDR value of any width, and nothing else", () => {
  for (const entryValue of ["203.0.113.7", "0.0.0.0/0", "10.0.0.0/8", "::/0", "fd00::/64"]) {
    const scoped = removal(REMOVE_ENTRY, { entryValue });
    assert.strictEqual(scoped.reason, undefined, entryValue);
    assert.deepStrictEqual(scoped.target, { projectId: SCOPE.target.projectId, clusterName: SCOPE.target.clusterName });
    assert.deepStrictEqual(scoped.arguments, { entryValue, projectId: SCOPE.target.projectId });
  }
  for (const entryValue of ["sg-0123456789abcdef0", "", "203.0.113.7/33", "203.0.113.7/", "example.com", "203.0.113.7/24/1", "fe80::1%eth0", undefined, 7, ["203.0.113.7"]]) {
    assert.match(removal(REMOVE_ENTRY, { entryValue }).reason ?? "", /entryValue must be one IP address or CIDR block/, String(entryValue));
  }
  assert.match(removal(REMOVE_ENTRY, { entryValue: "203.0.113.7", comment: "x" }).reason, /arguments comment/);
  assert.match(removal(REMOVE_ENTRY, { entryValue: "203.0.113.7", projectId: "other" }).reason, /not the watched project/);
});

test("a database user removal names a user in admin or $external, and never a temporary mcpUser", () => {
  assert.strictEqual(removal(REMOVE_USER, { databaseName: "admin", username: "reporting" }).reason, undefined);
  assert.strictEqual(removal(REMOVE_USER, { databaseName: "$external", username: "CN=a,OU=b" }).reason, undefined);
  for (const databaseName of ["shopdb", "", undefined]) assert.match(removal(REMOVE_USER, { databaseName, username: "reporting" }).reason ?? "", /databaseName must be admin or \$external/);
  for (const username of ["", ".", "..", undefined, 5]) assert.match(removal(REMOVE_USER, { databaseName: "admin", username }).reason ?? "", /username must name one database user/);
  for (const username of ["mcpUser5c1d", "mcpuser-x"]) assert.match(removal(REMOVE_USER, { databaseName: "admin", username }).reason ?? "", /temporary user .* expires by itself/);
});

test("the local server's writes get the local rules, and no argument outside their entry", () => {
  const entry = { name: "atlas-local-delete-deployment", class: "write", arguments: ["deploymentName"] };
  assert.deepStrictEqual(scopeWrite(SCOPE, entry, entry.name, { deploymentName: "mongodbot-scratch-a" }), { tool: entry.name, arguments: { deploymentName: "mongodbot-scratch-a" }, target: { deploymentName: "mongodbot-scratch-a" } });
  assert.match(scopeWrite(SCOPE, entry, entry.name, { deploymentName: "mongodbot-mongodb-1" }).reason, /only scratch deployments/);
  assert.match(scopeWrite(SCOPE, entry, entry.name, { deploymentName: "mongodbot-scratch-a", force: true }).reason, /force are not in the catalogue entry/);
});

// Neither side exports its lists, so their declarations are read from the sources and evaluated.
test("parity: the runner and the agent allow and refuse the same filter operators", () => {
  const runner = readFileSync(new URL("writeScope.mjs", import.meta.url), "utf8");
  const agent = readFileSync(new URL("../../mongodbot-agent/src/filterOperators.ts", import.meta.url), "utf8");
  const declared = (source, name) => {
    const found = new RegExp("^const " + name + " = ([\\s\\S]*?);$", "m").exec(source);
    assert.ok(found, name + " is not declared");
    const value = new Function("return " + found[1])();
    return value instanceof RegExp ? String(value) : value;
  };
  const LISTS = ["LOGICAL", "DATA_ONLY", "FIELD_OPERATORS", "GEO", "GEO_SHAPES", "EXTENDED_JSON", "EXTENDED_JSON_MARKS", "EXPRESSION_OPERATORS", "CHANGING_VARIABLES", "NOT_THE_SAME_TWICE"];
  assert.deepStrictEqual([...agent.matchAll(/^const ([A-Z_]+) =/gm)].map((found) => found[1]).filter((name) => name !== "MAX_DEPTH"), LISTS, "a list of the agent's that this test does not compare");
  for (const name of LISTS) assert.deepStrictEqual(declared(agent, name), declared(runner, name), name);
});
