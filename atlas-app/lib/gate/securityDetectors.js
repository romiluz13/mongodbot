"use strict";

const { isArray } = require("./gateShared");
const { READ_ONLY, CLUSTER_LOG_VIEWER, OWNER } = require("./blindSpots");
const { localStamp } = require("./zoneTime");

const PAGE_SIZE = 500;
const MAX_PAGES = 10;
const HOUR_MS = 60 * 60 * 1000;
// The documented maximum of nLogs for the access logs (Atlas Administration API v2, getGroupDbAccessHistoryCluster).
const MAX_LOG_LINES = 20000;
const SHOWN = 3;
const OPEN_FIX = "Fix: remove it and list only the addresses that need access.";
const LOGIN_FIX = "Fix: if these are not yours, limit the IP access list to known addresses; if the user is one of yours, change its password.";
// Atlas only filters client connections by the access list, and an attempt from loopback started on the database host itself
// (https://www.mongodb.com/docs/atlas/security/ip-access-list/).
const LOOPBACK_NOTE = "These started on the database server itself, so the IP access list does not apply.";
const LOOPBACK_ASK = " If you do not know what runs there, ask MongoDB support.";
// The user MongoDB's automation creates for its agent (https://www.mongodb.com/docs/cloud-manager/tutorial/configure-mongodb-agent-for-scram/).
const AGENT_USER = "mms-automation";
const AGENT_NOTE = " " + AGENT_USER + " is the name MongoDB's automation creates for its agent, so this is most likely Atlas's own; if it keeps growing, ask MongoDB support.";

function isLoopback(ip) {
  return ip === "::1" || /^127\./.test(ip);
}
// Roles that reach every database; readAnyDatabase is read-only and is left out.
const BROAD_ROLES = ["atlasAdmin", "readWriteAnyDatabase", "dbAdminAnyDatabase"];
const TEMPORARY_COMMENT = /\b(temp|temporary|tmp|expires?|expiring|teardown|tear down|(remove|delete) (at|after|when|by|me|later))\b/i;
const COMMENT_SHOWN = 80;

function failureOf(read) {
  const out = { ok: false, kind: read.kind };
  if (read.status !== undefined) out.status = read.status;
  if (read.address !== undefined) out.address = read.address;
  if (read.retryAfterSeconds !== undefined) out.retryAfterSeconds = read.retryAfterSeconds;
  if (read.detail !== undefined) out.detail = read.detail;
  return out;
}

async function safely(work) {
  try {
    return await work();
  } catch (err) {
    return { ok: false, kind: "error", detail: err.message };
  }
}

async function readPages(readPage) {
  const items = [];
  for (let pageNum = 1; pageNum <= MAX_PAGES; pageNum++) {
    const page = await readPage(pageNum);
    if (!page.ok) return failureOf(page);
    const results = page.body && page.body.results;
    if (!isArray(results)) return { ok: false, kind: "bad_response" };
    results.forEach((result) => items.push(result));
    if (results.length < PAGE_SIZE) return { ok: true, items };
  }
  return { ok: false, kind: "page_cap" };
}

function plural(count, word, many) {
  return count + " " + (count === 1 ? word : many || word + "s");
}

function namesText(names) {
  const shown = names.slice(0, SHOWN).join(", ");
  return names.length > SHOWN ? shown + " and " + (names.length - SHOWN) + " more" : shown;
}

function sortedKeys(counter) {
  return Object.keys(counter).sort();
}

// IP access list: an entry open to the world, or one that was meant to be temporary.
function readAccessList(reader, config, at) {
  return safely(async () => {
    const got = await readPages((pageNum) => reader.listAccessList({ groupId: config.groupId, pageNum, itemsPerPage: PAGE_SIZE, includeCount: false }));
    return got.ok ? { ok: true, body: { entries: got.items, at } } : got;
  });
}

function entryValueOf(entry) {
  return entry.cidrBlock || entry.ipAddress || entry.awsSecurityGroup;
}

// Atlas documents any IPv4 /0 as access from anywhere (https://www.mongodb.com/docs/atlas/security/ip-access-list/); an IPv6 /0 is the same rule, inferred.
function isOpenToWorld(entry) {
  return typeof entry.cidrBlock === "string" && /\/0$/.test(entry.cidrBlock);
}

function detectAccessList(body, config) {
  if (!body || !isArray(body.entries)) return { complete: false, candidates: [] };
  const candidates = [];
  const listed = { open: [], temporary: [], other: [] };
  body.entries.forEach((entry) => {
    const value = entryValueOf(entry || {});
    if (typeof value !== "string") return;
    const evidence = { entry: value, cidrBlock: entry.cidrBlock || null, comment: entry.comment || "", deleteAfterDate: entry.deleteAfterDate || null };
    if (isOpenToWorld(entry)) {
      candidates.push({
        fingerprint: "access_list:open:" + value,
        severity: "critical",
        title: "Open to the world: IP access list entry " + value + " lets any address try to connect. " + OPEN_FIX,
        evidence,
      });
    }
    const deleteAt = typeof entry.deleteAfterDate === "string" ? Date.parse(entry.deleteAfterDate) : NaN;
    const expired = !isNaN(deleteAt) && deleteAt < body.at;
    const commented = typeof entry.comment === "string" && TEMPORARY_COMMENT.test(entry.comment);
    const line =
      value + (isOpenToWorld(entry) ? " open to any address" : "") + (isNaN(deleteAt) ? "" : " deleteAfterDate " + localStamp(deleteAt, config)) +
      (entry.comment ? ' "' + String(entry.comment).slice(0, COMMENT_SHOWN) + '"' : "");
    listed[isOpenToWorld(entry) ? "open" : expired || commented ? "temporary" : "other"].push(line);
    if (expired || commented) {
      candidates.push({
        fingerprint: "access_list:temporary:" + value,
        severity: "warn",
        title: expired
          ? "IP access list entry " + value + " is past its deleteAfterDate (" + localStamp(deleteAt, config) + ") but still on the list. Fix: remove it."
          : "IP access list entry " + value + ' is marked temporary ("' + entry.comment.slice(0, 80) + '"). Fix: remove it when the work it was for is done.',
        evidence,
      });
    }
  });
  const lines = listed.open.concat(listed.temporary, listed.other);
  const facts = [plural(lines.length, "entry", "entries") + ", " + listed.open.length + " open to any address"].concat(lines);
  return { complete: true, candidates, facts };
}

function describeAccessListResolution() {
  return { observed: "no longer on the access list" };
}

// Failed logins: Atlas's database access history, which keeps 7 days and may skip lines during a log spike (https://www.mongodb.com/docs/atlas/access-tracking/).
function readFailedLogins(reader, config, at) {
  return safely(async () => {
    const start = at - config.failedLoginWindowHours * HOUR_MS;
    const got = await reader.listAccessLogs({ groupId: config.groupId, clusterName: config.clusterName, authResult: false, start, end: at, nLogs: MAX_LOG_LINES });
    if (!got.ok) return failureOf(got);
    const entries = got.body && got.body.accessLogs;
    if (!isArray(entries)) return { ok: false, kind: "bad_response" };
    return { ok: true, body: { entries, start, end: at } };
  });
}

// The Admin API reference says ISO 8601, an answer can also read "Sun Nov 29 22:07:59 GMT 2026"; Date.parse reads both, and the log line's own $date is the fallback.
function loginTimeOf(entry) {
  const direct = Date.parse(entry.timestamp);
  if (!isNaN(direct)) return direct;
  try {
    return Date.parse(JSON.parse(entry.logLine).t.$date);
  } catch (err) {
    return NaN;
  }
}

function addTo(groups, key, field, entry, t) {
  let group = groups[key];
  if (!group) {
    group = { count: 0, first: t, last: t, users: {}, ips: {}, reasons: {} };
    groups[key] = group;
  }
  group.count++;
  if (t < group.first) group.first = t;
  if (t > group.last) group.last = t;
  group.users[entry.user] = true;
  group.ips[entry.ip] = true;
  if (typeof entry.reason === "string") {
    const reason = entry.reason.split(":")[0];
    group.reasons[reason] = (group.reasons[reason] || 0) + 1;
  }
}

function topReason(group) {
  let best = null;
  Object.keys(group.reasons).forEach((reason) => {
    if (best === null || group.reasons[reason] > group.reasons[best]) best = reason;
  });
  return best;
}

// A user name is outside data: it must not add lines to a notice, and a full stop before a space would end a shortened title
// early, so an invisible word joiner is put between them.
function plainName(name) {
  return name.replace(/\s+/g, " ").replace(/\.(?= |$)/g, ".\u2060");
}

function loginCandidate(kind, key, group, config, listedApart) {
  const users = sortedKeys(group.users);
  const ips = sortedKeys(group.ips);
  const window = config.failedLoginWindowHours;
  const last = localStamp(group.last, config);
  const count = plural(group.count, "failed login");
  const loopback = ips.every(isLoopback);
  const agentOnly = loopback && users.length === 1 && users[0] === AGENT_USER;
  const own = ", the database server's own loopback address,";
  const subject =
    kind === "ip"
      ? count + " from " + key + (loopback ? own : "") + " for " + (users.length === 1 ? "user " + plainName(users[0]) : plural(users.length, "user") + " (" + namesText(users.map(plainName)) + ")")
      : count + " for user " + plainName(key) + " from " + (loopback ? "the database server's own loopback address" : plural(ips.length, "address", "addresses")) + (listedApart ? " besides those listed separately" : "");
  const advice = loopback ? LOOPBACK_NOTE + (agentOnly ? AGENT_NOTE : LOOPBACK_ASK) : LOGIN_FIX;
  const title = subject + " in the last " + window + " h, last " + last + ". " + advice;
  return {
    fingerprint: "failed_logins:" + kind + ":" + key,
    severity: agentOnly ? "info" : "warn",
    title,
    lastSeen: new Date(group.last),
    // First, because a run is shown the first fields that fit.
    evidence: {
      source: "Atlas database access history, which keeps 7 days and may skip lines, so this is what Atlas kept",
      count: group.count,
      ip: kind === "ip" ? key : null,
      users: users.slice(0, SHOWN * 2),
      addressCount: ips.length,
      topReason: topReason(group),
      firstAt: localStamp(group.first, config),
      lastAt: last,
      windowHours: window,
    },
  };
}

// A burst is failedLoginBurstMin failures from one address, or for one user from several addresses. Below that, a pattern still in the window sustains its open finding.
// A read that returned the 20000-line maximum may have missed lines, so it raises what it saw and resolves nothing.
function detectFailedLogins(body, config) {
  if (!body || !isArray(body.entries)) return { complete: false, candidates: [] };
  const byIp = {};
  const byUser = {};
  const failures = [];
  body.entries.forEach((raw) => {
    if (!raw || raw.authResult !== false) return;
    const t = loginTimeOf(raw);
    if (isNaN(t) || t < body.start || t > body.end) return;
    const entry = { ip: typeof raw.ipAddress === "string" ? raw.ipAddress : "unknown address", user: typeof raw.username === "string" ? raw.username : "unknown user", reason: raw.failureReason };
    failures.push({ entry, t });
    addTo(byIp, entry.ip, "ip", entry, t);
  });
  const min = config.failedLoginBurstMin;
  const candidates = [];
  const sustain = [];
  const raisedIps = {};
  sortedKeys(byIp).forEach((ip) => {
    const candidate = loginCandidate("ip", ip, byIp[ip], config);
    if (byIp[ip].count >= min) {
      raisedIps[ip] = true;
      candidates.push(candidate);
    } else sustain.push(candidate);
  });
  // A failure from an address with its own finding is already listed there, so a user's finding counts only the others.
  const listedApart = {};
  failures.forEach(({ entry, t }) => {
    if (raisedIps[entry.ip]) listedApart[entry.user] = true;
    else addTo(byUser, entry.user, "user", entry, t);
  });
  sortedKeys(byUser).forEach((user) => {
    const candidate = loginCandidate("user", user, byUser[user], config, Boolean(listedApart[user]));
    if (byUser[user].count >= min) candidates.push(candidate);
    else sustain.push(candidate);
  });
  const capped = body.entries.length >= MAX_LOG_LINES;
  const stats = { lineCount: body.entries.length, failedCount: failures.length, windowHours: config.failedLoginWindowHours };
  if (capped) stats.held = "the read returned all " + MAX_LOG_LINES + " lines";
  return { complete: true, resolveAbsent: !capped, candidates, sustain, stats };
}

function describeFailedLoginsResolution(finding, at, config) {
  const who = /^failed_logins:user:/.test(finding._id) ? "for this user besides any listed under their own address" : "from this address";
  return { observed: "no failed logins " + who + " in the last " + config.failedLoginWindowHours + " h" };
}

// Database users: scoped to a cluster the project no longer has, and users with broad roles.
function readDatabaseUsers(reader, config) {
  return safely(async () => {
    const users = await readPages((pageNum) => reader.listDatabaseUsers({ groupId: config.groupId, pageNum, itemsPerPage: PAGE_SIZE, includeCount: false }));
    if (!users.ok) return users;
    // Without the cluster list nothing can be said about missing clusters, so a failed list fails the whole read.
    const clusters = await readPages((pageNum) => reader.listClusters({ groupId: config.groupId, pageNum, itemsPerPage: PAGE_SIZE, includeCount: false }));
    if (!clusters.ok) return clusters;
    return { ok: true, body: { users: users.items, clusterNames: clusters.items.map((cluster) => cluster.name) } };
  });
}

function rolesText(roles, only) {
  return roles.filter((role) => !only || only.indexOf(role.roleName) !== -1).map((role) => role.roleName + "@" + role.databaseName);
}

function detectDatabaseUsers(body) {
  if (!body || !isArray(body.users) || !isArray(body.clusterNames)) return { complete: false, candidates: [] };
  const exists = {};
  body.clusterNames.forEach((name) => {
    exists[name] = true;
  });
  const candidates = [];
  const broad = [];
  const listed = [];
  body.users.forEach((user) => {
    if (!user || typeof user.username !== "string") return;
    const roles = isArray(user.roles) ? user.roles : [];
    const scopes = isArray(user.scopes) ? user.scopes : [];
    const missing = scopes.filter((scope) => scope.type === "CLUSTER" && !exists[scope.name]).map((scope) => scope.name);
    if (missing.length > 0) {
      candidates.push({
        fingerprint: "db_users:missing_cluster:" + user.databaseName + "/" + user.username,
        severity: "warn",
        title:
          "Database user " + user.username + " is limited to " + (missing.length === 1 ? "cluster " : "clusters ") + missing.join(", ") + ", which no longer " + (missing.length === 1 ? "exists" : "exist") +
          " in this project. Fix: delete the user in Atlas (Database Access), or give it a cluster that exists.",
        evidence: { username: user.username, databaseName: user.databaseName, missingClusters: missing, roles: rolesText(roles) },
      });
    }
    const broadRoles = rolesText(roles, BROAD_ROLES);
    if (broadRoles.length > 0) broad.push({ username: user.username, roles: broadRoles });
    const limits = scopes.map((scope) => String(scope.type).toLowerCase().replace("_", " ") + " " + scope.name);
    listed.push({
      broad: broadRoles.length > 0,
      username: user.username,
      line: user.username + "@" + user.databaseName + ": " + (rolesText(roles).join(", ") || "no roles") + (limits.length > 0 ? "; limited to " + limits.join(", ") : ""),
    });
  });
  listed.sort((a, b) => b.broad - a.broad || (a.username < b.username ? -1 : 1));
  const facts = [plural(listed.length, "database user") + ", " + broad.length + " with a broad role"].concat(listed.map((user) => user.line));
  if (broad.length > 0) {
    broad.sort((a, b) => (a.username < b.username ? -1 : 1));
    candidates.push({
      fingerprint: "db_users:broad_roles",
      severity: "info",
      title:
        "Broad database roles: " + plural(broad.length, "user") + " hold atlasAdmin or a write-anywhere role (" + namesText(broad.map((user) => user.username)) +
        "). A posture note, not an alarm. Fix: keep each only if it needs that reach.",
      evidence: { users: broad },
    });
  }
  return { complete: true, candidates, facts };
}

function describeDatabaseUsersResolution(finding) {
  return { observed: finding._id === "db_users:broad_roles" ? "no user holds a broad role any more" : "the user is gone or its scope names an existing cluster" };
}

// Auditing: the project's audit configuration, a posture note when it is off.
function readAuditing(reader, config) {
  return safely(async () => {
    const got = await reader.getAuditing({ groupId: config.groupId });
    return got.ok ? { ok: true, body: got.body } : failureOf(got);
  });
}

function detectAuditing(body) {
  if (body === null || typeof body !== "object" || typeof body.enabled !== "boolean") return { complete: false, candidates: [] };
  if (body.enabled) return { complete: true, candidates: [] };
  return {
    complete: true,
    candidates: [
      {
        fingerprint: "auditing:off",
        severity: "info",
        title: "Database auditing is off, so Atlas keeps no audit log of who did what. A posture note. Fix: turn it on in Atlas (Security, Database Auditing) if you need that trail.",
        evidence: { enabled: false, configurationType: body.configurationType || null },
      },
    ],
  };
}

function describeAuditingResolution() {
  return { observed: "auditing is on" };
}

// Each is optional like the slow query read: a refusal is a blind spot naming its role and never changes the tick's cause.
const SECURITY_DETECTORS = [
  { name: "access_list", source: "IP access list", role: READ_ONLY, optional: true, unreadableStatus: "unavailable", read: readAccessList, detect: detectAccessList, describeResolution: describeAccessListResolution },
  { name: "db_users", source: "Database users", role: READ_ONLY, optional: true, unreadableStatus: "unavailable", read: readDatabaseUsers, detect: detectDatabaseUsers, describeResolution: describeDatabaseUsersResolution },
  { name: "auditing", source: "Database auditing", role: OWNER, optional: true, unreadableStatus: "unavailable", read: readAuditing, detect: detectAuditing, describeResolution: describeAuditingResolution },
];

// A burst of failed logins is an attack in progress, so it runs in the 30-minute sweep, which has its own detector shape: read answers candidates, sustain and resolveAbsent.
const failedLoginsDetector = {
  name: "failed_logins",
  source: "Database access history",
  role: CLUSTER_LOG_VIEWER,
  async read(deps, config, state, at) {
    const got = await readFailedLogins(deps.reader, config, at);
    if (!got.ok) return got;
    const detected = detectFailedLogins(got.body, config);
    if (!detected.complete) return { ok: false, kind: "bad_response" };
    return { ok: true, candidates: detected.candidates, sustain: detected.sustain, resolveAbsent: detected.resolveAbsent, stats: detected.stats };
  },
  shouldResolve: () => () => true,
  describeResolution: (finding, read, config) => describeFailedLoginsResolution(finding, null, config),
};

module.exports = { SECURITY_DETECTORS, failedLoginsDetector, safely, readPages };
