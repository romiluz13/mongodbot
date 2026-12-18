import { isIPv4, isIPv6 } from "node:net";

import { localStamp } from "../../../atlas-app/lib/gate/zoneTime.js";
import { addressNumber, maskText } from "./writeScope.mjs";

// The two removals the write gate runs itself through the Atlas Administration API, because the hosted MCP server has no
// tool for them. Nothing is removed unless the project's access list or database users, and the database access history
// of every cluster, were read in full just before.

const ACCESS_TOOL = "atlas-delete-access-list-entry";
const USER_TOOL = "atlas-delete-db-user";

const entryFor = (name, description, args) => ({ name, class: "write", description, arguments: args, annotations: { readOnlyHint: false, destructiveHint: true } });
// Not catalogue tools: the catalogue lists the hosted server's tools only.
export const REMOVAL_ENTRIES = {
  [ACCESS_TOOL]: entryFor(ACCESS_TOOL, "Removes one existing IP access list entry from the watched project. The runner runs it through the Atlas Administration API.", ["entryValue", "projectId"]),
  [USER_TOOL]: entryFor(USER_TOOL, "Permanently deletes one database user of the watched project. The runner runs it through the Atlas Administration API.", ["databaseName", "projectId", "username"]),
};
export const isRemoval = (tool) => typeof tool === "string" && Object.hasOwn(REMOVAL_ENTRIES, tool);

const BASE_URL = "https://cloud.mongodb.com";
const TOKEN_URL = BASE_URL + "/api/oauth/token";
// The versions each operation answers (Atlas Administration API v2 OpenAPI spec).
const V2023 = "application/vnd.atlas.2023-01-01+json";
const CLUSTERS_VERSION = "application/vnd.atlas.2024-08-05+json";
const FLEX_VERSION = "application/vnd.atlas.2024-11-13+json";
const PAGE_SIZE = 500;
const MAX_PAGES = 20;
// The API refuses a start older than its retention, which it named as 144 hours on this project (HTTP 400 on 2026-12-04);
// the hour between leaves room for the requests themselves.
const HISTORY_HOURS = 143;
// The documented maximum of nLogs. A full answer is cut at its old end, so the read goes on from there.
const MAX_LOG_LINES = 20000;
const MAX_LOG_REQUESTS = 60;
const HOUR_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 30_000;
const NAMED = 20;

const ROLE_NEEDED = { [ACCESS_TOOL]: "Project Network Access Manager", [USER_TOOL]: "Project Database Access Admin" };

class Refusal extends Error {}
const refuse = (reason) => {
  throw new Refusal(reason);
};

function addressOf(text) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(text);
  const address = mapped ? mapped[1] : text;
  const version = isIPv4(address) ? 4 : isIPv6(address) && !address.includes("%") ? 6 : 0;
  return version ? { address, version, number: addressNumber(address, version) } : null;
}

function admits(entry, source) {
  const block = String(entry.cidrBlock ?? entry.ipAddress ?? "");
  const [address, prefix] = block.split("/");
  const base = addressOf(address);
  if (!base || base.version !== source.version) return false;
  const bits = source.version === 4 ? 32 : 128;
  const length = prefix === undefined ? bits : Number(prefix);
  const hostBits = BigInt(bits - length);
  return base.number >> hostBits === source.number >> hostBits;
}

const isLoopback = (address) => address === "::1" || /^127\./.test(address);

function listed(names) {
  return names.slice(0, NAMED).join(", ") + (names.length > NAMED ? " and " + (names.length - NAMED) + " more" : "");
}

export function createRemovals({ signal, removal, write, scope, clock = {}, fetch: send = globalThis.fetch, now = () => new Date(), logger = { log() {} } }) {
  const secrets = [signal, removal, write].map((credential) => credential?.clientSecret).filter(Boolean);
  const hide = (text) => secrets.reduce((shown, secret) => shown.replaceAll(secret, "***"), String(text));
  const stamp = (at) => localStamp(at, clock);
  const group = () => "/api/atlas/v2/groups/" + encodeURIComponent(scope.target.projectId);

  async function tokenFor(credential, what) {
    const reply = await send(TOKEN_URL, {
      method: "POST",
      headers: { authorization: "Basic " + Buffer.from(credential.clientId + ":" + credential.clientSecret).toString("base64"), "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!reply.ok) refuse("Atlas refused " + what + " (HTTP " + reply.status + " for its token)");
    const token = (await reply.json())?.access_token;
    if (typeof token !== "string" || token === "") refuse("Atlas gave no token for " + what);
    return token;
  }

  async function call(token, method, path, version) {
    const reply = await send(BASE_URL + path, { method, headers: { authorization: "Bearer " + token, accept: version }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await reply.text();
    let body = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {}
    return { status: reply.status, ok: reply.status >= 200 && reply.status < 300, body };
  }

  const answered = (reply) => "HTTP " + reply.status + (typeof reply.body?.errorCode === "string" ? " " + reply.body.errorCode : "");

  async function readAll(token, path, version, what) {
    const items = [];
    for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
      const reply = await call(token, "GET", path + "?itemsPerPage=" + PAGE_SIZE + "&pageNum=" + pageNum, version);
      if (!reply.ok || !Array.isArray(reply.body?.results)) refuse(what + " could not be read (" + answered(reply) + ")");
      items.push(...reply.body.results);
      if (reply.body.results.length < PAGE_SIZE) return items;
    }
    return refuse(what + " is longer than the runner reads");
  }

  // The write credential is the caller only while Atlas accepts it; otherwise only the owner can make one that is.
  async function callerToken(tool) {
    const own = "ATLAS_REMOVAL_CLIENT_ID and ATLAS_REMOVAL_CLIENT_SECRET in secrets.env";
    const ownerCan = "Only you can fix this: give a service account the " + ROLE_NEEDED[tool] + " role on this project and set " + own + " (or give the write credential that role), then restart the runner.";
    if (removal) return tokenFor(removal, "the removal credential (" + own + ")");
    if (!write) refuse("no credential can run a removal: " + own + " are not set, and there is no write credential. " + ownerCan);
    const token = await tokenFor(write, "the write credential");
    const probe = await call(token, "GET", group() + "/accessList?itemsPerPage=1", V2023);
    if (!probe.ok) refuse("the write credential cannot call the Atlas Administration API (" + answered(probe) + " reading the access list). " + ownerCan);
    return token;
  }

  async function readerToken(wanted = "the access history") {
    if (!signal) refuse(wanted + " cannot be read: the signal reader (atlasSignalClientId and ATLAS_SIGNAL_CLIENT_SECRET) is not set up");
    return tokenFor(signal, "the signal reader");
  }

  async function readClusters(token) {
    const clusters = await readAll(token, group() + "/clusters", CLUSTERS_VERSION, "the project's cluster list");
    const flex = await readAll(token, group() + "/flexClusters", FLEX_VERSION, "the project's Flex cluster list");
    if (flex.length > 0) refuse("the access history cannot be read for every cluster: Atlas keeps none for Free and Flex clusters, and the project has the Flex cluster " + listed(flex.map((c) => String(c?.name))));
    if (!clusters.every((c) => typeof c?.name === "string" && c.name !== "") || !clusters.some((c) => c.name === scope.target.clusterName)) {
      refuse("the project's cluster list does not hold the watched cluster, so it cannot be taken as complete");
    }
    const free = clusters.filter((c) => (c.replicationSpecs ?? []).some((spec) => (spec?.regionConfigs ?? []).some((region) => region?.providerName === "TENANT")));
    if (free.length > 0) refuse("the access history cannot be read for every cluster: Atlas keeps none for Free and Flex clusters, and the project has the Free cluster " + listed(free.map((c) => c.name)));
    return clusters;
  }

  // Every successful login of one cluster in [from, to], handed to `seen`.
  async function readHistory(token, cluster, from, to, seen) {
    const what = "the access history of cluster " + cluster;
    let end = to;
    for (let request = 0; request < MAX_LOG_REQUESTS; request++) {
      const reply = await call(token, "GET", group() + "/dbAccessHistory/clusters/" + encodeURIComponent(cluster) + "?authResult=true&nLogs=" + MAX_LOG_LINES + "&start=" + from + "&end=" + end, V2023);
      if (!reply.ok || !Array.isArray(reply.body?.accessLogs)) refuse(what + " could not be read (" + answered(reply) + ")");
      let oldest = Infinity;
      for (const line of reply.body.accessLogs) {
        const at = Date.parse(line?.timestamp);
        if (Number.isNaN(at)) refuse(what + " holds a line without a readable time");
        oldest = Math.min(oldest, at);
        if (line.authResult !== false) seen(line, at);
      }
      if (reply.body.accessLogs.length < MAX_LOG_LINES) return;
      // The next read ends just after the oldest line seen, so lines that share its second are not skipped.
      const next = oldest + 999;
      if (!(next < end)) refuse(what + " has more logins in one second than one read returns, so it cannot be read in full");
      end = next;
    }
    refuse(what + " is too long to read in full");
  }

  async function readLogins(token) {
    const to = now().getTime();
    const from = to - HISTORY_HOURS * HOUR_MS;
    const clusters = await readClusters(token);
    const lines = new Map();
    for (const cluster of clusters) {
      await readHistory(token, cluster.name, from, to, (line, at) => {
        const key = JSON.stringify([line.ipAddress ?? null, line.username ?? null]);
        const had = lines.get(key);
        if (!had || at > had.last) lines.set(key, { ipAddress: line.ipAddress, username: line.username, last: at });
      });
    }
    const logins = [...lines.values()];
    if (logins.length === 0) refuse("the access history of the project's clusters shows no successful login at all between " + stamp(from) + " and " + stamp(to) + ", so it cannot show that nobody would be affected");
    const names = clusters.map((c) => c.name);
    const paused = clusters.filter((c) => c.paused === true).map((c) => c.name);
    const window = stamp(from) + " and " + stamp(to);
    const notCovered =
      "A client that connects less often than this window is not covered. Atlas can stop collecting access logs during a spike, so a login may be missing. Only cluster logins are listed." +
      (paused.length > 0 ? " Paused, so nothing could connect and its clients do not appear: " + listed(paused) + "." : "");
    return { logins, window, names, notCovered };
  }

  async function inspectAccess(token, args) {
    const entries = await readAll(token, group() + "/accessList", V2023, "the IP access list");
    const found = entries.filter((e) => e?.cidrBlock === args.entryValue || e?.ipAddress === args.entryValue);
    if (found.length !== 1) refuse(JSON.stringify(args.entryValue) + " is not exactly one IP or CIDR entry of the access list");
    const [entry] = found;
    const rest = entries.filter((e) => e !== entry);
    // A temporary entry stops admitting by itself, so it cannot be what keeps a client connected.
    const lasting = rest.filter((e) => !e.deleteAfterDate);
    const history = await readLogins(token);
    const sources = new Map();
    for (const login of history.logins) {
      const source = typeof login.ipAddress === "string" ? addressOf(login.ipAddress) : null;
      if (!source) refuse("a successful login between " + history.window + " has no readable source address, so who would be locked out cannot be computed");
      if (!isLoopback(source.address)) sources.set(source.address, source);
    }
    const locked = [...sources.values()].filter((source) => !lasting.some((e) => admits(e, source))).map((source) => source.address).sort();
    if (locked.length > 0) {
      const temporary = locked.some((address) => rest.some((e) => admits(e, addressOf(address))));
      refuse(
        "removing " + args.entryValue + " would leave " + locked.length + " source(s) that logged in successfully between " + history.window + " admitted by no remaining " +
          "permanent entry: " + listed(locked) + "." + (temporary ? " A temporary entry that covers some of them does not count, because it expires." : "") + " Add an entry for those you want to keep first."
      );
    }
    const comment = typeof entry.comment === "string" && entry.comment !== "" ? " (comment: " + maskText(entry.comment).slice(0, 80) + ")" : "";
    const highlights = [
      { label: "Entry", text: args.entryValue + comment },
      { label: "History read", text: "Successful logins between " + history.window + " on " + listed(history.names) + ": " + sources.size + " source address(es), each admitted by a remaining permanent entry." },
      { label: "Not covered", text: history.notCovered },
      { label: "Open connections", text: "Connections already open from removed addresses may stay open for a while." },
      ...(/\/0$/.test(args.entryValue) ? [{ label: "Restart", text: "Removing a /0 entry might start a rolling restart of eligible clusters." }] : []),
    ];
    return { subject: JSON.stringify([entry.cidrBlock ?? null, entry.ipAddress ?? null, entry.comment ?? null, entry.deleteAfterDate ?? null]), highlights, warning: null };
  }

  const userPath = (args) => group() + "/databaseUsers/" + encodeURIComponent(args.databaseName) + "/" + encodeURIComponent(args.username);

  async function inspectUser(token, args) {
    const reply = await call(token, "GET", userPath(args), V2023);
    if (reply.status === 404) refuse("there is no database user " + JSON.stringify(args.username) + " in " + args.databaseName);
    const user = reply.body;
    if (!reply.ok || user?.username !== args.username || !Array.isArray(user.roles)) refuse("the database user could not be read (" + answered(reply) + ")");
    const scopes = Array.isArray(user.scopes) ? user.scopes : [];
    // The history names whoever signed in, which for these is not this user entry.
    if (user.awsIAMType === "ROLE" || user.ldapAuthType === "GROUP" || user.oidcAuthType === "IDP_GROUP") {
      refuse("this user stands for an IAM role or a group, whose logins the access history lists under other names, so it cannot show whether it is in use. Remove it in Atlas.");
    }
    if (scopes.some((s) => s?.type !== "CLUSTER")) refuse("this user reaches Data Federation or Stream Processing, which the cluster access history does not cover. Remove it in Atlas.");
    const history = await readLogins(token);
    const mine = history.logins.filter((login) => login.username === args.username);
    if (mine.length > 0) {
      const last = Math.max(...mine.map((login) => login.last));
      refuse("the user " + JSON.stringify(args.username) + " logged in successfully between " + history.window + " (last " + stamp(last) + " from " + listed([...new Set(mine.map((login) => String(login.ipAddress)))]) + "), so it is in use");
    }
    const roles = user.roles.map((r) => r.roleName + " on " + r.databaseName + (r.collectionName ? "." + r.collectionName : "")).join(", ");
    const highlights = [
      { label: "User", text: args.username + " in " + args.databaseName },
      { label: "Roles", text: roles || "none listed" },
      { label: "Scopes", text: scopes.length > 0 ? scopes.map((s) => s.type.toLowerCase() + " " + s.name).join(", ") : "none set: every cluster in the project" },
      ...(user.deleteAfterDate ? [{ label: "Expires", text: stamp(Date.parse(user.deleteAfterDate)) }] : []),
      { label: "Last login", text: "No successful login by this user between " + history.window + " on " + listed(history.names) + "." },
      { label: "Not covered", text: history.notCovered },
      { label: "Cannot be undone", text: "Deleting a database user cannot be undone. Its password is gone with it." },
    ];
    return { subject: JSON.stringify([user.roles, scopes, user.deleteAfterDate ?? null]), highlights, warning: "Warning: Approve deletes this database user. It cannot be undone." };
  }

  async function check(tool, args) {
    if (!scope) refuse("the runner does not know the watched target");
    const caller = await callerToken(tool);
    const reader = await readerToken();
    const preview = tool === ACCESS_TOOL ? await inspectAccess(reader, args) : await inspectUser(reader, args);
    return { caller, reader, preview };
  }

  const reasonOf = (err) => {
    if (err instanceof Refusal) return hide(err.message);
    logger.log("removal_check_error", { error: err?.name });
    return "the safety checks could not be completed (" + (err?.name ?? "error") + "), so nothing is removed";
  };

  async function inspect({ tool, arguments: args }) {
    try {
      const { preview } = await check(tool, args);
      return { ok: true, preview: { checkedAt: now(), ...preview } };
    } catch (err) {
      return { ok: false, reason: reasonOf(err) };
    }
  }

  async function removeOnce({ tool, arguments: args }, shown) {
    let checked;
    try {
      checked = await check(tool, args);
    } catch (err) {
      return { status: "refused", reason: reasonOf(err) };
    }
    if (checked.preview.subject !== shown?.subject) return { status: "refused", reason: "what would be removed changed since the card was made; ask for it again" };
    const what = tool === ACCESS_TOOL ? "access list entry " + args.entryValue : "database user " + args.username;
    // "/" must travel as %2F (Atlas Administration API, deleteGroupAccessListEntry); the colons of an IPv6 address stay.
    const path = tool === ACCESS_TOOL ? group() + "/accessList/" + encodeURIComponent(args.entryValue).replaceAll("%3A", ":") : userPath(args);
    let reply;
    try {
      reply = await call(checked.caller, "DELETE", path, V2023);
    } catch (err) {
      return { status: "failed", text: "The delete call failed (" + (err?.name ?? "error") + "). It may or may not have reached Atlas; check in Atlas before asking again." };
    }
    if (reply.status === 401 || reply.status === 403) {
      return { status: "failed", text: "Atlas refused the delete (" + answered(reply) + "), so nothing was removed. The caller needs the " + ROLE_NEEDED[tool] + " role on this project; granting it is yours." };
    }
    if (reply.status >= 500) return { status: "failed", text: "Atlas answered the delete with " + answered(reply) + ". It may or may not have been removed; check in Atlas before asking again." };
    if (!reply.ok) return { status: "failed", text: "Atlas refused the delete (" + answered(reply) + "), so nothing was removed." };
    const accepted = "Atlas accepted the delete of the " + what + " (HTTP " + reply.status + ")";
    try {
      let there;
      if (tool === ACCESS_TOOL) {
        const entries = await readAll(checked.reader, group() + "/accessList", V2023, "the IP access list");
        there = entries.some((e) => e?.cidrBlock === args.entryValue || e?.ipAddress === args.entryValue);
      } else {
        const after = await call(checked.reader, "GET", userPath(args), V2023);
        if (after.status !== 404 && !after.ok) refuse("the user could not be read back");
        there = after.status !== 404;
      }
      if (there) return { status: "failed", text: accepted + ", but a read after it shows it is still present. Check in Atlas." };
      return { status: "executed", text: accepted + ". A read after it shows it is gone." };
    } catch (err) {
      reasonOf(err);
      return { status: "unconfirmed", text: accepted + ", but reading it back failed, so its removal is not confirmed. Check in Atlas." };
    }
  }

  // One removal at a time: two checked side by side could each count on the entry the other removes.
  let queue = Promise.resolve();
  function execute(proposal, shown) {
    const run = queue.then(() => removeOnce(proposal, shown));
    queue = run.catch(() => {});
    return run;
  }

  // The Atlas MCP server's inspect-cluster answer leaves compute autoscaling out.
  async function computeAutoScaling(clusterName) {
    try {
      const token = await readerToken("the cluster");
      const reply = await call(token, "GET", group() + "/clusters/" + encodeURIComponent(clusterName), CLUSTERS_VERSION);
      const region = reply.body?.replicationSpecs?.[0]?.regionConfigs?.[0];
      if (!reply.ok || !region) refuse("Atlas gave no cluster to read it from (" + answered(reply) + ")");
      return { ok: true, compute: region.autoScaling?.compute ?? { enabled: false } };
    } catch (err) {
      return { ok: false, reason: reasonOf(err) };
    }
  }

  return { inspect, execute, computeAutoScaling };
}
