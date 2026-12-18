import assert from "node:assert";
import test from "node:test";

import { createRemovals } from "./removals.mjs";

const PROJECT = "64a1f3c2e8b94d0012c7a5e1";
const SCOPE = { target: { projectId: PROJECT, clusterName: "watched-cluster", databaseName: "shopdb" }, scratchDatabases: [] };
const NOW = new Date("2026-12-04T12:00:00Z");
const CLOCK = { timeZone: "Asia/Jerusalem" };
const GROUP = "/api/atlas/v2/groups/" + PROJECT;
const ACCESS = "atlas-delete-access-list-entry";
const USER = "atlas-delete-db-user";

const entry = (cidrBlock, over = {}) => ({ cidrBlock, ...(cidrBlock.endsWith("/32") ? { ipAddress: cidrBlock.slice(0, -3) } : {}), comment: "", groupId: PROJECT, ...over });
const login = (ipAddress, username = "app", over = {}) => ({ authResult: true, authSource: "admin", ipAddress, username, timestamp: "Thu Dec 03 10:00:00 GMT 2026", hostname: "h", logLine: "x", ...over });
const dbUser = (username, over = {}) => ({ databaseName: "admin", username, roles: [{ roleName: "readWrite", databaseName: "shopdb" }], scopes: [{ type: "CLUSTER", name: "watched-cluster" }], awsIAMType: "NONE", ldapAuthType: "NONE", oidcAuthType: "NONE", x509Type: "NONE", ...over });

// A stand-in for cloud.mongodb.com: the Admin API operations the two removals use, with the statuses a live project gave
// on 2026-12-04 (the write credential answered 401 USER_CANNOT_ACCESS_GROUP).
function atlas(over = {}) {
  const env = {
    entries: [entry("203.0.113.0/24", { comment: "office" }), entry("198.51.100.7/32"), entry("192.0.2.0/24")],
    users: { old: dbUser("old") },
    clusters: [{ name: "watched-cluster", paused: false }, { name: "second", paused: false }],
    flex: [],
    // Atlas Admin API getCluster: replicationSpecs[].regionConfigs[].autoScaling.compute.
    watched: { name: "watched-cluster", replicationSpecs: [{ regionConfigs: [{ providerName: "AWS", autoScaling: { compute: { enabled: true, minInstanceSize: "M10", maxInstanceSize: "M40" } } }] }] },
    history: { "watched-cluster": [login("198.51.100.7")], second: [] },
    fail: {},
    writeCanRead: false,
    deleteStatus: 204,
    deleteKeeps: false,
    deleteThrows: false,
    readBackFails: false,
    deleted: false,
    ...over,
  };
  const calls = [];
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (body === undefined ? "" : JSON.stringify(body)), json: async () => body });
  async function fetch(url, init) {
    const { pathname, search, searchParams } = new URL(url);
    if (pathname === "/api/oauth/token") {
      const who = Buffer.from(init.headers.authorization.slice(6), "base64").toString().split(":")[0];
      return reply(200, { access_token: "tok-" + who });
    }
    const who = init.headers.authorization.replace("Bearer tok-", "");
    const raw = url.slice("https://cloud.mongodb.com".length).split("?")[0];
    calls.push({ method: init.method, path: raw, search, who, accept: init.headers.accept });
    if (who === "write-id" && !env.writeCanRead) return reply(401, { errorCode: "USER_CANNOT_ACCESS_GROUP" });
    for (const [part, status] of Object.entries(env.fail)) if (raw.includes(part)) return reply(status, { errorCode: "NOPE" });
    if (init.method === "DELETE") {
      if (env.deleteThrows) throw new TypeError("fetch failed");
      if (env.deleteStatus !== 204) return reply(env.deleteStatus, { errorCode: "USER_UNAUTHORIZED" });
      env.deleted = true;
      if (!env.deleteKeeps) {
        const value = decodeURIComponent(raw.slice(raw.lastIndexOf("/") + 1));
        if (raw.includes("/accessList/")) env.entries = env.entries.filter((e) => e.cidrBlock !== value && e.ipAddress !== value);
        else delete env.users[value];
      }
      return reply(204);
    }
    if (env.deleted && env.readBackFails) return reply(500, { errorCode: "BROKEN" });
    const rest = pathname.slice(GROUP.length);
    if (rest === "/accessList") return reply(200, { results: env.entries });
    if (rest === "/clusters") return reply(200, { results: env.clusters });
    if (rest === "/clusters/watched-cluster") return reply(200, env.watched);
    if (rest === "/flexClusters") return reply(200, { results: env.flex });
    const history = /^\/dbAccessHistory\/clusters\/([^/]+)$/.exec(rest);
    if (history) {
      const lines = env.history[decodeURIComponent(history[1])];
      return reply(200, { accessLogs: typeof lines === "function" ? lines(Number(searchParams.get("start")), Number(searchParams.get("end"))) : lines });
    }
    const user = /^\/databaseUsers\/[^/]+\/([^/]+)$/.exec(rest);
    if (user) {
      const found = env.users[decodeURIComponent(user[1])];
      return found ? reply(200, found) : reply(404, { errorCode: "USERNAME_NOT_FOUND" });
    }
    return reply(404, { errorCode: "RESOURCE_NOT_FOUND" });
  }
  return { env, calls, fetch };
}

const SIGNAL = { clientId: "signal-id", clientSecret: "signal-secret" };
const REMOVAL = { clientId: "removal-id", clientSecret: "removal-secret" };
const WRITE = { clientId: "write-id", clientSecret: "write-secret" };

function setup(over = {}, credentials = { signal: SIGNAL, removal: REMOVAL, write: WRITE }) {
  const fake = atlas(over);
  const removals = createRemovals({ ...credentials, scope: SCOPE, clock: CLOCK, fetch: fake.fetch, now: () => NOW });
  return { ...fake, removals, deletes: () => fake.calls.filter((c) => c.method === "DELETE") };
}

const removeEntry = (entryValue) => ({ tool: ACCESS, arguments: { entryValue, projectId: PROJECT } });
const removeUser = (username, databaseName = "admin") => ({ tool: USER, arguments: { databaseName, projectId: PROJECT, username } });

async function refusedFor(ctx, proposal, pattern) {
  const answer = await ctx.removals.inspect(proposal);
  assert.strictEqual(answer.ok, false, "expected a refusal");
  assert.match(answer.reason, pattern);
  assert.deepStrictEqual(ctx.deletes(), []);
  return answer.reason;
}

test("lockout: removing the only entry that admits a source which logged in is refused and names the address", async () => {
  const ctx = setup({ history: { "watched-cluster": [login("203.0.113.9"), login("198.51.100.7")], second: [] } });
  await refusedFor(ctx, removeEntry("203.0.113.0/24"), /would leave 1 source\(s\) that logged in successfully between 2026-11-28 .* and 2026-12-04 14:00 Asia\/Jerusalem admitted by no remaining permanent entry: 203\.0\.113\.9\./);
});

test("lockout is computed over every cluster of the project, not only the watched one", async () => {
  const ctx = setup({ history: { "watched-cluster": [login("198.51.100.7")], second: [login("203.0.113.40")] } });
  await refusedFor(ctx, removeEntry("203.0.113.0/24"), /203\.0\.113\.40/);
});

test("lockout: a temporary entry that covers the source does not count as remaining", async () => {
  const ctx = setup({ entries: [entry("203.0.113.0/24"), entry("203.0.113.9/32", { deleteAfterDate: "2026-12-04T18:00:00Z" }), entry("198.51.100.7/32")], history: { "watched-cluster": [login("203.0.113.9")], second: [] } });
  await refusedFor(ctx, removeEntry("203.0.113.0/24"), /203\.0\.113\.9\. A temporary entry that covers some of them does not count/);
});

test("lockout: a source no entry admits at all also refuses every removal, as nothing remaining admits it", async () => {
  const ctx = setup({ history: { "watched-cluster": [login("10.8.0.4")], second: [] } });
  await refusedFor(ctx, removeEntry("192.0.2.0/24"), /10\.8\.0\.4/);
});

test("an entry no recent source depends on gets a card that names the window read, what it does not cover and the connections left open", async () => {
  const ctx = setup({ clusters: [{ name: "watched-cluster" }, { name: "second", paused: true }], history: { "watched-cluster": [login("198.51.100.7"), login("127.0.0.1", "mms-automation"), login("::ffff:198.51.100.7")], second: [] } });
  const answer = await ctx.removals.inspect(removeEntry("203.0.113.0/24"));
  assert.strictEqual(answer.ok, true, answer.reason);
  const card = Object.fromEntries(answer.preview.highlights.map((h) => [h.label, h.text]));
  assert.strictEqual(card.Entry, "203.0.113.0/24 (comment: office)");
  assert.match(card["History read"], /between 2026-11-28 15:00 Asia\/Jerusalem and 2026-12-04 14:00 Asia\/Jerusalem on watched-cluster, second: 1 source address\(es\)/);
  assert.match(card["Not covered"], /connects less often than this window is not covered/);
  assert.match(card["Not covered"], /Paused, so nothing could connect and its clients do not appear: second\./);
  assert.match(card["Open connections"], /may stay open/);
  assert.strictEqual(card.Restart, undefined);
  const history = ctx.calls.filter((c) => c.path.includes("dbAccessHistory"));
  assert.deepStrictEqual(history.map((c) => [c.who, c.search.includes("authResult=true"), c.search.includes("end=" + NOW.getTime()), c.search.includes("start=" + (NOW.getTime() - 143 * 3600000))]), [["signal-id", true, true, true], ["signal-id", true, true, true]]);
});

test("removing 0.0.0.0/0 says it might start a rolling restart", async () => {
  const ctx = setup({ entries: [entry("0.0.0.0/0"), entry("198.51.100.7/32")] });
  const answer = await ctx.removals.inspect(removeEntry("0.0.0.0/0"));
  assert.strictEqual(answer.ok, true, answer.reason);
  assert.ok(answer.preview.highlights.some((h) => h.label === "Restart"));
});

test("history unreadable: a refused or failing read on any one cluster refuses both removals", async () => {
  for (const status of [400, 403, 429, 500]) {
    const ctx = setup({ fail: { "dbAccessHistory/clusters/second": status } });
    await refusedFor(ctx, removeEntry("203.0.113.0/24"), new RegExp("access history of cluster second could not be read \\(HTTP " + status));
    await refusedFor(ctx, removeUser("old"), /access history of cluster second could not be read/);
  }
});

test("history missing: no successful login anywhere, an unreadable answer, a source without an address, or no signal reader refuse", async () => {
  await refusedFor(setup({ history: { "watched-cluster": [], second: [] } }), removeEntry("203.0.113.0/24"), /shows no successful login at all/);
  await refusedFor(setup({ history: { "watched-cluster": undefined, second: [] } }), removeUser("old"), /could not be read/);
  await refusedFor(setup({ history: { "watched-cluster": [login(undefined)], second: [] } }), removeEntry("203.0.113.0/24"), /no readable source address/);
  await refusedFor(setup({ history: { "watched-cluster": [login("198.51.100.7", "app", { timestamp: "later" })], second: [] } }), removeUser("old"), /without a readable time/);
  await refusedFor(setup({}, { signal: null, removal: REMOVAL }), removeEntry("203.0.113.0/24"), /signal reader .* is not set up/);
});

test("history partial: a Flex cluster, a cluster list without the watched cluster, or an unreadable cluster list refuse", async () => {
  await refusedFor(setup({ flex: [{ name: "flexy" }] }), removeEntry("203.0.113.0/24"), /keeps none for Free and Flex clusters, and the project has the Flex cluster flexy/);
  await refusedFor(setup({ clusters: [{ name: "second" }] }), removeUser("old"), /does not hold the watched cluster/);
  await refusedFor(setup({ fail: { "/flexClusters": 403 } }), removeUser("old"), /Flex cluster list could not be read \(HTTP 403/);
  await refusedFor(setup({ fail: { "/accessList": 403 } }), removeEntry("203.0.113.0/24"), /IP access list could not be read/);
});

const FULL = 20000;
const stamp = (ms) => new Date(ms).toISOString();

test("a full history answer is read on from its oldest line until it is complete, and a source found there still locks out", async () => {
  const newest = NOW.getTime() - 3600000;
  const ctx = setup({
    history: {
      "watched-cluster": (start, end) =>
        end === NOW.getTime() ? Array.from({ length: FULL }, (unused, i) => login("198.51.100.7", "app", { timestamp: stamp(newest - i) })) : [login("203.0.113.77", "app", { timestamp: stamp(start + 5000) })],
      second: [],
    },
  });
  await refusedFor(ctx, removeEntry("203.0.113.0/24"), /203\.0\.113\.77/);
  const ends = ctx.calls.filter((c) => c.path.endsWith("/watched-cluster") && c.path.includes("dbAccessHistory")).map((c) => Number(new URLSearchParams(c.search).get("end")));
  assert.deepStrictEqual(ends, [NOW.getTime(), newest - (FULL - 1) + 999]);
});

test("history that cannot be read to its end refuses: one second fuller than a read, or more reads than the runner makes", async () => {
  const same = stamp(NOW.getTime() - 10);
  const stuck = setup({ history: { "watched-cluster": () => Array.from({ length: FULL }, () => login("198.51.100.7", "app", { timestamp: same })), second: [] } });
  await refusedFor(stuck, removeEntry("203.0.113.0/24"), /more logins in one second than one read returns/);
  const endless = setup({ history: { "watched-cluster": (start, end) => Array.from({ length: FULL }, () => login("198.51.100.7", "app", { timestamp: stamp(end - 2000) })), second: [] } });
  await refusedFor(endless, removeEntry("203.0.113.0/24"), /too long to read in full/);
});

test("not an exact entry: an address inside a block, another spelling or a security group is refused", async () => {
  for (const value of ["203.0.113.9", "203.0.113.0/25", "198.51.100.7/31", "2001:db8::/48"]) {
    await refusedFor(setup(), removeEntry(value), /is not exactly one IP or CIDR entry/);
  }
  assert.strictEqual((await setup().removals.inspect(removeEntry("192.0.2.0/24"))).ok, true);
});

test("active user: a successful login in the window refuses the deletion and names the last one", async () => {
  const ctx = setup({ history: { "watched-cluster": [login("198.51.100.7")], second: [login("192.0.2.8", "old", { timestamp: "Wed Dec 02 06:30:00 GMT 2026" })] } });
  await refusedFor(ctx, removeUser("old"), /the user "old" logged in successfully between .* \(last 2026-12-02 08:30 Asia\/Jerusalem from 192\.0\.2\.8\), so it is in use/);
});

test("a user the history cannot follow is refused: absent, an IAM role, an LDAP or OIDC group, a Data Federation scope", async () => {
  await refusedFor(setup(), removeUser("ghost"), /no database user "ghost" in admin/);
  for (const over of [{ awsIAMType: "ROLE" }, { ldapAuthType: "GROUP" }, { oidcAuthType: "IDP_GROUP" }]) {
    await refusedFor(setup({ users: { old: dbUser("old", over) } }), removeUser("old"), /stands for an IAM role or a group/);
  }
  await refusedFor(setup({ users: { old: dbUser("old", { scopes: [{ type: "DATA_LAKE", name: "lake" }] }) } }), removeUser("old"), /Data Federation or Stream Processing/);
});

test("an idle user's card shows roles, scopes, that it has not logged in in the window, and that deletion cannot be undone", async () => {
  const answer = await setup({ users: { old: dbUser("old", { scopes: [], deleteAfterDate: "2026-12-09T00:00:00Z" }) } }).removals.inspect(removeUser("old"));
  assert.strictEqual(answer.ok, true, answer.reason);
  const card = Object.fromEntries(answer.preview.highlights.map((h) => [h.label, h.text]));
  assert.strictEqual(card.User, "old in admin");
  assert.strictEqual(card.Roles, "readWrite on shopdb");
  assert.strictEqual(card.Scopes, "none set: every cluster in the project");
  assert.strictEqual(card.Expires, "2026-12-09 02:00 Asia/Jerusalem");
  assert.match(card["Last login"], /^No successful login by this user between .* on watched-cluster, second\.$/);
  assert.match(card["Cannot be undone"], /cannot be undone/);
  assert.match(card["Not covered"], /connects less often/);
  assert.match(answer.preview.warning, /cannot be undone/);
});

test("caller: while the write credential cannot call the Admin API and no removal credential is set, both stay refused naming what the owner must create", async () => {
  const ctx = setup({}, { signal: SIGNAL, removal: null, write: WRITE });
  const reason = await refusedFor(ctx, removeEntry("203.0.113.0/24"), /the write credential cannot call the Atlas Administration API \(HTTP 401 USER_CANNOT_ACCESS_GROUP reading the access list\)/);
  assert.match(reason, /Project Network Access Manager role on this project and set ATLAS_REMOVAL_CLIENT_ID and ATLAS_REMOVAL_CLIENT_SECRET/);
  await refusedFor(ctx, removeUser("old"), /Project Database Access Admin role/);
  assert.deepStrictEqual(ctx.calls.map((c) => c.method + " " + c.who + " " + c.path.slice(GROUP.length)), ["GET write-id /accessList", "GET write-id /accessList"]);
  await refusedFor(setup({}, { signal: SIGNAL, removal: null, write: null }), removeUser("old"), /no credential can run a removal/);
});

test("caller: the write credential runs the removal once Atlas accepts it, and a removal credential is preferred when set", async () => {
  for (const [credentials, who] of [[{ signal: SIGNAL, removal: null, write: WRITE }, "write-id"], [{ signal: SIGNAL, removal: REMOVAL, write: WRITE }, "removal-id"]]) {
    const ctx = setup({ writeCanRead: true }, credentials);
    const card = await ctx.removals.inspect(removeEntry("192.0.2.0/24"));
    const done = await ctx.removals.execute(removeEntry("192.0.2.0/24"), card.preview);
    assert.strictEqual(done.status, "executed", done.reason ?? done.text);
    assert.deepStrictEqual(ctx.deletes().map((c) => c.who), [who]);
  }
});

async function approved(over, proposal) {
  const ctx = setup(over);
  const card = await ctx.removals.inspect(proposal);
  assert.strictEqual(card.ok, true, card.reason);
  return { ctx, card: card.preview };
}

test("after a 2xx the entry is read back: the slash travels as %2F and the result says it is gone", async () => {
  const { ctx, card } = await approved({}, removeEntry("192.0.2.0/24"));
  const done = await ctx.removals.execute(removeEntry("192.0.2.0/24"), card);
  assert.deepStrictEqual(done, { status: "executed", text: "Atlas accepted the delete of the access list entry 192.0.2.0/24 (HTTP 204). A read after it shows it is gone." });
  assert.deepStrictEqual(ctx.deletes().map((c) => [c.path, c.accept]), [[GROUP + "/accessList/192.0.2.0%2F24", "application/vnd.atlas.2023-01-01+json"]]);
  assert.strictEqual(ctx.calls.at(-1).method + " " + ctx.calls.at(-1).path, "GET " + GROUP + "/accessList");
});

test("an IPv6 entry keeps its colons in the path", async () => {
  const { ctx, card } = await approved({ entries: [entry("2001:db8:1::/48"), entry("198.51.100.7/32")] }, removeEntry("2001:db8:1::/48"));
  await ctx.removals.execute(removeEntry("2001:db8:1::/48"), card);
  assert.strictEqual(ctx.deletes()[0].path, GROUP + "/accessList/2001:db8:1::%2F48");
});

test("a deleted user is read back, with the database name and username percent-encoded", async () => {
  const users = { "CN=old,OU=a/b": dbUser("CN=old,OU=a/b", { databaseName: "$external" }) };
  const { ctx, card } = await approved({ users }, removeUser("CN=old,OU=a/b", "$external"));
  const done = await ctx.removals.execute(removeUser("CN=old,OU=a/b", "$external"), card);
  assert.deepStrictEqual(done, { status: "executed", text: "Atlas accepted the delete of the database user CN=old,OU=a/b (HTTP 204). A read after it shows it is gone." });
  assert.strictEqual(ctx.deletes()[0].path, GROUP + "/databaseUsers/%24external/CN%3Dold%2COU%3Da%2Fb");
});

test("a read back that still shows it, or that fails, is never reported as gone", async () => {
  for (const proposal of [removeEntry("192.0.2.0/24"), removeUser("old")]) {
    const kept = await approved({ deleteKeeps: true }, proposal);
    const still = await kept.ctx.removals.execute(proposal, kept.card);
    assert.strictEqual(still.status, "failed");
    assert.match(still.text, /Atlas accepted the delete .* but a read after it shows it is still present/);
    const blind = await approved({ readBackFails: true }, proposal);
    const unknown = await blind.ctx.removals.execute(proposal, blind.card);
    assert.strictEqual(unknown.status, "unconfirmed");
    assert.match(unknown.text, /reading it back failed, so its removal is not confirmed/);
    assert.doesNotMatch(unknown.text, /it is gone/);
  }
});

test("a refused delete names the role, and a call that may have arrived says so", async () => {
  const forbidden = await approved({ deleteStatus: 403 }, removeEntry("192.0.2.0/24"));
  assert.deepStrictEqual(await forbidden.ctx.removals.execute(removeEntry("192.0.2.0/24"), forbidden.card), { status: "failed", text: "Atlas refused the delete (HTTP 403 USER_UNAUTHORIZED), so nothing was removed. The caller needs the Project Network Access Manager role on this project; granting it is yours." });
  const user = await approved({ deleteStatus: 403 }, removeUser("old"));
  assert.match((await user.ctx.removals.execute(removeUser("old"), user.card)).text, /Project Database Access Admin/);
  for (const over of [{ deleteThrows: true }, { deleteStatus: 500 }]) {
    const lost = await approved(over, removeUser("old"));
    const answer = await lost.ctx.removals.execute(removeUser("old"), lost.card);
    assert.strictEqual(answer.status, "failed");
    assert.match(answer.text, /may or may not/);
  }
});

test("everything is read again before the delete: a new login, an unreadable history or a changed subject refuses", async () => {
  const fresh = await approved({}, removeEntry("203.0.113.0/24"));
  fresh.ctx.env.history.second = [login("203.0.113.5")];
  const locked = await fresh.ctx.removals.execute(removeEntry("203.0.113.0/24"), fresh.card);
  assert.strictEqual(locked.status, "refused");
  assert.match(locked.reason, /203\.0\.113\.5/);
  const gone = await approved({}, removeUser("old"));
  gone.ctx.env.fail = { dbAccessHistory: 500 };
  assert.strictEqual((await gone.ctx.removals.execute(removeUser("old"), gone.card)).status, "refused");
  const changed = await approved({}, removeUser("old"));
  changed.ctx.env.users.old.roles = [{ roleName: "atlasAdmin", databaseName: "admin" }];
  assert.match((await changed.ctx.removals.execute(removeUser("old"), changed.card)).reason, /changed since the card/);
  assert.match((await changed.ctx.removals.execute(removeUser("old"), undefined)).reason, /changed since the card/);
  for (const each of [fresh, gone, changed]) assert.deepStrictEqual(each.ctx.deletes(), []);
});

test("two removals approved together run one at a time, so they cannot each count on the other's entry", async () => {
  const ctx = setup({ entries: [entry("198.51.100.0/24"), entry("198.51.100.7/32")] });
  const first = (await ctx.removals.inspect(removeEntry("198.51.100.0/24"))).preview;
  const second = (await ctx.removals.inspect(removeEntry("198.51.100.7/32"))).preview;
  const [a, b] = await Promise.all([ctx.removals.execute(removeEntry("198.51.100.0/24"), first), ctx.removals.execute(removeEntry("198.51.100.7/32"), second)]);
  assert.strictEqual(a.status, "executed");
  assert.strictEqual(b.status, "refused");
  assert.strictEqual(ctx.deletes().length, 1);
});

test("no refusal or result ever holds a client secret", async () => {
  const ctx = setup({}, { signal: SIGNAL, removal: REMOVAL });
  ctx.env.fail = {};
  const broken = createRemovals({ signal: SIGNAL, removal: REMOVAL, scope: SCOPE, clock: CLOCK, now: () => NOW, fetch: async () => { throw new Error("boom removal-secret"); } });
  const answer = await broken.inspect(removeUser("old"));
  assert.strictEqual(answer.ok, false);
  assert.doesNotMatch(answer.reason, /secret/);
});

// The Admin API spec on the access logs: "You can't use this feature on tenant-tier clusters (M0, M2, M5)"; the cluster list marks them with providerName TENANT.
test("history unreadable: a Free cluster in the list refuses both removals, even when its history read answers with nothing", async () => {
  const clusters = [{ name: "watched-cluster", paused: false }, { name: "tiny", paused: false, replicationSpecs: [{ regionConfigs: [{ providerName: "TENANT", backingProviderName: "AWS" }] }] }];
  const over = { clusters, history: { "watched-cluster": [login("198.51.100.7")], tiny: [] } };
  await refusedFor(setup(over), removeEntry("192.0.2.0/24"), /Atlas keeps none for Free and Flex clusters, and the project has the Free cluster tiny/);
  await refusedFor(setup(over), removeUser("old"), /the project has the Free cluster tiny/);
});

test("history: a dedicated cluster's provider settings do not refuse a removal", async () => {
  const clusters = [{ name: "watched-cluster", paused: false, replicationSpecs: [{ regionConfigs: [{ providerName: "AWS" }] }] }, { name: "second", paused: false, replicationSpecs: [] }];
  assert.strictEqual((await setup({ clusters }).removals.inspect(removeUser("old"))).ok, true);
});

test("the cluster's compute autoscaling is read with the signal reader, and an answer without regions is no reading", async () => {
  const ctx = setup();
  assert.deepStrictEqual(await ctx.removals.computeAutoScaling("watched-cluster"), { ok: true, compute: { enabled: true, minInstanceSize: "M10", maxInstanceSize: "M40" } });
  assert.deepStrictEqual(ctx.calls.map((c) => [c.method, c.path, c.who, c.accept]), [["GET", GROUP + "/clusters/watched-cluster", "signal-id", "application/vnd.atlas.2024-08-05+json"]]);
  for (const [over, credentials, why] of [
    [{ watched: { name: "watched-cluster" } }, undefined, /answer|HTTP 200/],
    [{ fail: { "/clusters/watched-cluster": 403 } }, undefined, /HTTP 403/],
    [{}, { removal: REMOVAL, write: WRITE }, /signal reader/],
  ]) {
    const answer = await setup(over, credentials).removals.computeAutoScaling("watched-cluster");
    assert.strictEqual(answer.ok, false);
    assert.match(answer.reason, why);
  }
});
