"use strict";

const { READ_ONLY, blindSpot, recordBlindSpots } = require("./blindSpots");
const { WATCH_USER_ID, startWake, startFailureText, isKeyFailure, localRefusalText, uncertainCauseText, notAdmittedReasonKey } = require("./wake");
const { DEFAULT_EVENT_SEVERITIES } = require("./eventsDetector");
const { DEFAULT_TIER_RAM_GB, DEFAULT_TIER_MAX_CONNECTIONS, DEFAULT_THRESHOLDS, DEFAULT_PROJECTED_MEMORY_LIMIT_PERCENT } = require("./vitalsDetector");
const { isArray } = require("./gateShared");
const { alertIncident, rememberAlerts } = require("./incidentFile");
const { masked, oneLine } = require("./incidentText");
const { UTC, localDate, localStamp, assertClock } = require("./zoneTime");
const { normalizeWorkload } = require("./workload");

const PAGE_SIZE = 500;
const STATE_ID = "alerts";

function normalizeConfig(raw) {
  const config = raw || {};
  if (!config.groupId) throw new Error("gate config: groupId is required");
  if (!config.clusterName) throw new Error("gate config: clusterName is required");
  const agentUserId = config.agentUserId === undefined ? "owner" : config.agentUserId;
  if (typeof agentUserId !== "string" || agentUserId === "") throw new Error("gate config: agentUserId must be a non-empty string");
  if (agentUserId === WATCH_USER_ID) throw new Error('gate config: agentUserId must not be "' + WATCH_USER_ID + '", the user id of the scheduled runs');
  // A severity the lifecycle does not know would rank below warn, so the finding would never be told.
  Object.keys(config.eventSeverities || {}).forEach((type) => {
    if (["info", "warn", "critical"].indexOf(config.eventSeverities[type]) === -1) {
      throw new Error("gate config: eventSeverities." + type + " must be info, warn or critical");
    }
  });
  try {
    assertClock(config);
  } catch (err) {
    throw new Error("gate config: " + err.message);
  }
  return {
    groupId: config.groupId,
    clusterName: config.clusterName,
    agentUserId,
    dailyBudget: config.dailyBudget === undefined ? 24 : config.dailyBudget,
    maxPages: config.maxPages === undefined ? 20 : config.maxPages,
    workRecoveryMinutes: config.workRecoveryMinutes === undefined ? 10 : config.workRecoveryMinutes,
    seenRetentionHours: config.seenRetentionHours === undefined ? 72 : config.seenRetentionHours,
    eventTypes: config.eventTypes || [],
    eventLookbackMinutes: config.eventLookbackMinutes === undefined ? 60 : config.eventLookbackMinutes,
    maxContextEvents: config.maxContextEvents === undefined ? 50 : config.maxContextEvents,
    maxContextShapes: config.maxContextShapes === undefined ? 10 : config.maxContextShapes,
    dropIndexWarnBytes: config.dropIndexWarnBytes === undefined ? 104857600 : config.dropIndexWarnBytes,
    databaseName: config.databaseName || null,
    slowQueryTopN: config.slowQueryTopN === undefined ? 5 : config.slowQueryTopN,
    slowQueryMinTotalMs: config.slowQueryMinTotalMs === undefined ? 60000 : config.slowQueryMinTotalMs,
    slowQueryP95Ms: config.slowQueryP95Ms === undefined ? 1000 : config.slowQueryP95Ms,
    slowQueryP95MinLines: config.slowQueryP95MinLines === undefined ? 3 : config.slowQueryP95MinLines,
    suggestedIndexMinScore: config.suggestedIndexMinScore === undefined ? 10000 : config.suggestedIndexMinScore,
    suggestedIndexWarnScore: config.suggestedIndexWarnScore === undefined ? 50000 : config.suggestedIndexWarnScore,
    suggestedIndexWindowHours: config.suggestedIndexWindowHours === undefined ? 24 : config.suggestedIndexWindowHours,
    failedLoginWindowHours: config.failedLoginWindowHours === undefined ? 24 : config.failedLoginWindowHours,
    failedLoginBurstMin: config.failedLoginBurstMin === undefined ? 10 : config.failedLoginBurstMin,
    queryTargetingWarn: config.queryTargetingWarn === undefined ? 1000 : config.queryTargetingWarn,
    queryTargetingNote: config.queryTargetingNote === undefined ? 100 : config.queryTargetingNote,
    replicationLagWarnSeconds: config.replicationLagWarnSeconds === undefined ? 240 : config.replicationLagWarnSeconds,
    replicationLagCriticalSeconds: config.replicationLagCriticalSeconds === undefined ? 3600 : config.replicationLagCriticalSeconds,
    oplogWindowWarnHours: config.oplogWindowWarnHours === undefined ? 24 : config.oplogWindowWarnHours,
    oplogWindowCriticalHours: config.oplogWindowCriticalHours === undefined ? 1 : config.oplogWindowCriticalHours,
    cacheFillWarnPercent: config.cacheFillWarnPercent === undefined ? 95 : config.cacheFillWarnPercent,
    hostPingStaleMinutes: config.hostPingStaleMinutes === undefined ? 15 : config.hostPingStaleMinutes,
    hostPingCriticalHours: config.hostPingCriticalHours === undefined ? 24 : config.hostPingCriticalHours,
    backupMarginHours: config.backupMarginHours === undefined ? 1 : config.backupMarginHours,
    backupBehindCriticalHours: config.backupBehindCriticalHours === undefined ? 12 : config.backupBehindCriticalHours,
    dataSwingPercent: config.dataSwingPercent === undefined ? 25 : config.dataSwingPercent,
    dataSwingMinObjects: config.dataSwingMinObjects === undefined ? 1000 : config.dataSwingMinObjects,
    dataSwingMinIndexBytes: config.dataSwingMinIndexBytes === undefined ? 10485760 : config.dataSwingMinIndexBytes,
    eventSeverities: config.eventSeverities || DEFAULT_EVENT_SEVERITIES,
    eventResolveDays: config.eventResolveDays === undefined ? 3 : config.eventResolveDays,
    eventFirstLookbackDays: config.eventFirstLookbackDays === undefined ? 7 : config.eventFirstLookbackDays,
    tierRamGb: config.tierRamGb || DEFAULT_TIER_RAM_GB,
    tierMaxConnections: config.tierMaxConnections || DEFAULT_TIER_MAX_CONNECTIONS,
    projectedMemoryLimitPercent: config.projectedMemoryLimitPercent === undefined ? DEFAULT_PROJECTED_MEMORY_LIMIT_PERCENT : config.projectedMemoryLimitPercent,
    connectionsWarnPercent: config.connectionsWarnPercent === undefined ? DEFAULT_THRESHOLDS.connectionsWarnPercent : config.connectionsWarnPercent,
    connectionsCriticalPercent: config.connectionsCriticalPercent === undefined ? DEFAULT_THRESHOLDS.connectionsCriticalPercent : config.connectionsCriticalPercent,
    diskWarnPercent: config.diskWarnPercent === undefined ? DEFAULT_THRESHOLDS.diskWarnPercent : config.diskWarnPercent,
    diskCriticalPercent: config.diskCriticalPercent === undefined ? DEFAULT_THRESHOLDS.diskCriticalPercent : config.diskCriticalPercent,
    processId: config.processId || null,
    timeZone: config.utcOffsetMinutes === undefined ? config.timeZone || UTC : undefined,
    utcOffsetMinutes: config.utcOffsetMinutes,
    timeZoneLabel: config.timeZoneLabel,
    interruptCriticalCapacity: config.interruptCriticalCapacity === true,
    prepareFixCards: config.prepareFixCards === true,
    expertCheckup: config.expertCheckup === true,
    quietHours: config.quietHours || null,
    workload: normalizeWorkload(config.workload),
  };
}

function minuteOfDay(hhmm) {
  const parts = hhmm.split(":");
  return parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
}

function isQuiet(at, config) {
  if (!config.quietHours) return false;
  const start = minuteOfDay(config.quietHours.start);
  const end = minuteOfDay(config.quietHours.end);
  if (start === end) return false;
  const local = localDate(at, config);
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

function alertInfoOf(alert) {
  return { eventTypeName: alert.eventTypeName, clusterName: alert.clusterName, created: alert.created };
}

// "Alert: <event type> on <cluster>, opened <local time>", one part per alert, at most three, so every text the owner gets starts with what happened.
function alertLineOf(infos, config) {
  const shown = infos.slice(0, 3).map((info) => {
    const opened = info.created && !isNaN(Date.parse(info.created)) ? ", opened " + localStamp(Date.parse(info.created), config) : "";
    return (info.eventTypeName || "an alert of unknown type") + " on " + (info.clusterName || "the project") + opened;
  });
  const more = infos.length > 3 ? " and " + (infos.length - 3) + " more" : "";
  return oneLine("Alert: " + shown.join("; ") + more);
}

function visibilityCauseText(read, localRunner) {
  const kind = read.kind;
  if (kind === "ip_not_allowed") {
    return (
      "Atlas does not allow this computer's address" +
      (read.address ? " (" + read.address + ")" : "") +
      ". Add it to the access list of the service account MongoDBot reads with, in Atlas. If your internet provider changes the address, this happens again."
    );
  }
  if (kind === "rate_limited") return "Atlas is limiting requests.";
  if (kind === "auth") {
    return (
      "Atlas refused the credentials MongoDBot reads alerts with. The service account secret may have expired or been revoked; " +
      (localRunner
        ? "put a current one in ATLAS_SIGNAL_CLIENT_SECRET in secrets.env in the runner's directory (MONGODBOT_LOCAL_DIR), check atlasSignalClientId in values.json there, and restart the runner."
        : "replace it as the deploy runbook describes.")
    );
  }
  if (kind === "network") return "MongoDBot could not reach Atlas.";
  if (kind === "http_error") return "Atlas answered with an error.";
  if (kind === "bad_response") return "Atlas sent an answer MongoDBot could not read.";
  if (kind === "page_cap") return "There are more alerts than MongoDBot reads in one pass.";
  return "An unexpected problem occurred.";
}

async function readAllPages(readPage, maxPages) {
  const items = [];
  for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
    const page = await readPage(pageNum);
    if (!page.ok) {
      return { complete: false, kind: page.kind, status: page.status, retryAfterSeconds: page.retryAfterSeconds, address: page.address, items };
    }
    const results = page.body && page.body.results;
    if (!isArray(results)) return { complete: false, kind: "bad_response", items };
    if (results.length === 0) return { complete: true, items };
    results.forEach((result) => items.push(result));
  }
  return { complete: false, kind: "page_cap", items };
}

async function readContext(deps, config, at) {
  const { reader } = deps;
  const context = {};

  if (config.eventTypes.length === 0) {
    context.events = { skipped: "no_allowlist" };
  } else {
    const minDate = new Date(at - config.eventLookbackMinutes * 60000).toISOString();
    const events = await readAllPages(
      (pageNum) =>
        reader.listEvents({
          groupId: config.groupId,
          clusterNames: [config.clusterName],
          eventType: config.eventTypes,
          minDate,
          pageNum,
          itemsPerPage: PAGE_SIZE,
          includeCount: false,
        }),
      config.maxPages
    );
    context.events = { complete: events.complete };
    if (!events.complete) context.events.kind = events.kind;
    context.events.truncated = events.items.length > config.maxContextEvents;
    context.events.items = events.items.slice(0, config.maxContextEvents).map((event) => ({
      id: event.id,
      created: event.created,
      eventTypeName: event.eventTypeName,
    }));
  }

  if (!config.processId) {
    context.performanceAdvisor = { skipped: "no_process_id" };
  } else {
    const advisor = await reader.getSuggestedIndexes({ groupId: config.groupId, processId: config.processId });
    const shapes = advisor.ok && advisor.body ? advisor.body.shapes : null;
    if (!isArray(shapes)) {
      context.performanceAdvisor = { complete: false, kind: advisor.ok ? "bad_response" : advisor.kind };
    } else {
      context.performanceAdvisor = {
        complete: true,
        shapes: shapes.slice(0, config.maxContextShapes).map((shape) => ({
          id: shape.id,
          namespace: shape.namespace,
          count: shape.count,
          avgMs: shape.avgMs,
          inefficiencyScore: shape.inefficiencyScore,
        })),
      };
    }
  }
  return context;
}

function describeDelta(config, alerts) {
  const parts = alerts.map((alert) => (alert.eventTypeName || "unknown event type") + " (alert " + alert.id + ")");
  return oneLine("New OPEN Atlas alerts on cluster " + config.clusterName + ": " + parts.join(", ") + ".");
}

// A stream processor's error message is free text from outside, and can quote a document or the address it writes to.
function alertForRun(alert) {
  return alert.processorErrorMsg ? Object.assign({}, alert, { processorErrorMsg: masked(alert.processorErrorMsg) }) : alert;
}

async function dispatchWake(deps, config, at, candidateIds, open) {
  const { collections } = deps;
  const unclaimed = [];
  for (const id of candidateIds) {
    const claimed = deps.runner ? await deps.runner.claimOf(id) : await collections.gateState.findOne({ _id: "claim:" + id });
    if (!claimed) unclaimed.push(id);
  }
  if (unclaimed.length === 0) return { cause: "duplicate_claim" };

  const context = await readContext(deps, config, at);
  const incident = await alertIncident(deps, config, unclaimed.map((id) => open[id]), at);

  const hash = deps.sha256Hex(at + ":" + unclaimed.join(",")).slice(0, 32);
  const workId = "work-" + hash;
  const sessionId = "session-" + hash;
  await collections.work.updateOne(
    { _id: workId },
    { $setOnInsert: {
          kind: "alert_delta",
          status: "pending",
          userId: WATCH_USER_ID,
          sessionId,
          candidateIds: unclaimed,
          candidateInfo: unclaimed.map((id) => Object.assign({ id }, alertInfoOf(open[id]))),
          createdAt: new Date(at),
        },
      },
    { upsert: true }
  );

  const ids = [];
  for (const id of unclaimed) {
    // With a runner the claim is the one in its directory, and the row only shows it.
    const won = deps.runner ? await deps.runner.claim(id, workId) : null;
    const claim = await collections.gateState.updateOne(
      { _id: "claim:" + id },
      { $setOnInsert: { claimedAt: new Date(at), workId } },
      { upsert: true }
    );
    if (deps.runner ? won : claim.upsertedId) ids.push(id);
  }
  if (ids.length === 0) {
    await collections.work.updateOne(
      { _id: workId, status: "pending" },
      { $set: { status: "failed", failure: { reason: "duplicate_claim", at: new Date(at) } } }
    );
    return { cause: "duplicate_claim" };
  }

  const payload = {
    kind: "alert_delta",
    groupId: config.groupId,
    clusterName: config.clusterName,
    alerts: ids.map((id) => alertForRun(open[id])),
    context,
    incident,
  };
  const alertInfo = payload.alerts.map(alertInfoOf);
  const alertLine = alertLineOf(alertInfo, config);
  await collections.work.updateOne({ _id: workId }, { $set: { alertIds: ids, alertInfo, alertLine, payload } });

  const day = localDate(at, config).toISOString().slice(0, 10);
  return startWake(deps, config, {
    workId,
    sessionId,
    day,
    at,
    message: describeDelta(config, payload.alerts),
    payload,
    notices: {
      budgetExhausted: () => ({
        cause: "wake_budget_exhausted:" + day,
        text:
          alertLine +
          "\n\nMongoDBot did not diagnose this alert: today's daily limit of " +
          config.dailyBudget +
          " diagnos" +
          (config.dailyBudget === 1 ? "is" : "es") +
          " is used up. It will not report this alert later, and alerts that open later today will not be diagnosed either. Look at the alerts in Atlas.",
      }),
      notAdmitted: (outcome) => {
        const why = !isKeyFailure(outcome)
          ? startFailureText(outcome) + "."
          : deps.localRunner
            ? localRefusalText(outcome) + " Until then MongoDBot cannot diagnose new alerts."
            : "the agent invoker key was refused by Agent Engine. It has probably expired or been rotated. Replace it using the rotation step in the deploy runbook; until then MongoDBot cannot diagnose new alerts.";
        return {
          cause: "wake_not_admitted:" + notAdmittedReasonKey(outcome) + ":" + day + ":" + workId,
          text: alertLine + "\n\nMongoDBot could not start a diagnosis: " + why + " It will not retry this alert. Look at it in Atlas.",
        };
      },
      uncertain: (reason, outcome) => ({
        cause: "work_uncertain:" + workId,
        text:
          alertLine +
          "\n\nMongoDBot tried to start a diagnosis but could not confirm whether the run was admitted (" +
          uncertainCauseText(reason) +
          "). " +
          (outcome.executionId ? "If it was, its result will still be delivered." : "Its result cannot be tracked.") +
          " It will not retry. Look at the alert in Atlas.",
      }),
    },
  });
}

async function sweepStale(deps, config, at) {
  const { work } = deps.collections;
  const cutoff = new Date(at - config.workRecoveryMinutes * 60000);
  const marked = [];
  for (let i = 0; i < 20; i++) {
    const stale = await work.findOne({ kind: "alert_delta", status: "pending", createdAt: { $lt: cutoff } });
    if (!stale) break;
    let owned = isArray(stale.alertIds) ? stale.alertIds : [];
    if (owned.length === 0) {
      for (const id of stale.candidateIds || []) {
        const claim = deps.runner ? { workId: await deps.runner.claimOf(id) } : await deps.collections.gateState.findOne({ _id: "claim:" + id });
        if (claim && claim.workId === stale._id) owned = owned.concat(id);
      }
    }
    if (owned.length === 0) {
      const orphan = await work.updateOne(
        { _id: stale._id, status: "pending" },
        { $set: { status: "failed", failure: { reason: "no_claims", at: new Date(at) } } }
      );
      if (orphan.matchedCount !== 1) break;
      continue;
    }
    const infos = (isArray(stale.candidateInfo) ? stale.candidateInfo : []).filter((info) => owned.indexOf(info.id) !== -1);
    const line = stale.alertLine || (infos.length > 0 ? alertLineOf(infos, config) : "Alert: details were not saved, new alerts on " + config.clusterName);
    await deps.emitNotice({
      cause: "work_uncertain:" + stale._id,
      text: line + "\n\nMongoDBot never confirmed that the diagnosis run for this alert was admitted. It will not retry. Look at the alert in Atlas.",
    });
    const update = await work.updateOne(
      { _id: stale._id, status: "pending" },
      { $set: { status: "uncertain", uncertainReason: "stale_pending", uncertainAt: new Date(at) } }
    );
    if (update.matchedCount !== 1) break;
    marked.push(stale._id);
  }
  return marked;
}

async function recordUnknown(deps, config, state, at, read, staleUncertain) {
  const since = state.unknown ? state.unknown.since : at;
  const noticed = state.unknown ? state.unknown.noticed.slice() : [];
  const cause = "lost_visibility:" + read.kind + ":" + new Date(since).toISOString();
  if (noticed.indexOf(cause) === -1) {
    await deps.emitNotice({
      cause,
      text:
        "MongoDBot cannot see Atlas alerts for " +
        config.clusterName +
        " since " +
        localStamp(since, config) +
        ": " +
        visibilityCauseText(read, deps.localRunner) +
        " New alerts may go unreported until this is fixed.",
    });
    noticed.push(cause);
  }
  await deps.collections.gateState.updateOne(
    { _id: STATE_ID },
    { $set: { unknown: { since, noticed } } },
    { upsert: true }
  );
  const detail = { kind: read.kind };
  if (read.status !== undefined) detail.status = read.status;
  if (read.retryAfterSeconds !== undefined) detail.retryAfterSeconds = read.retryAfterSeconds;
  if (read.address !== undefined) detail.address = read.address;
  await recordBlindSpots(deps.collections, "blind:gate", at, [blindSpot("Alerts", READ_ONLY, detail, deps.localRunner)]);
  const tick = { at: new Date(at), cause: "unknown", read: detail };
  if (staleUncertain.length > 0) tick.staleUncertain = staleUncertain;
  await deps.collections.ticks.insertOne(tick);
  return tick;
}

async function recordConfigError(collections, at, message) {
  const tick = { at: new Date(at), cause: "config_error", error: message };
  await collections.ticks.insertOne(tick);
  return tick;
}

// With a runner, the baseline, the seen alerts and the held ones come from its directory and the row only shows them.
// A runner with no record yet takes only the held alerts from the row: a planted one can add a wake, never stop one.
async function alertMemory(deps, row) {
  if (!deps.runner) return row;
  return (await deps.runner.alertState()) || { pending: row.pending };
}

async function runTick(deps) {
  const { reader, collections, now } = deps;
  let config;
  try {
    config = normalizeConfig(deps.config);
  } catch (err) {
    return recordConfigError(collections, now(), err.message);
  }
  const at = now();
  const staleUncertain = await sweepStale(deps, config, at);
  const state = (await collections.gateState.findOne({ _id: STATE_ID })) || {};

  const read = await readAllPages(
    (pageNum) =>
      reader.listAlerts({
        groupId: config.groupId,
        status: "OPEN",
        pageNum,
        itemsPerPage: PAGE_SIZE,
        includeCount: false,
      }),
    config.maxPages
  );

  if (!read.complete) return recordUnknown(deps, config, state, at, read, staleUncertain);
  if (state.unknown) {
    await deps.emitNotice({
      cause: "visibility_restored:" + new Date(state.unknown.since).toISOString(),
      text:
        "MongoDBot can read Atlas alerts for " +
        config.clusterName +
        " again (it could not since " +
        localStamp(state.unknown.since, config) +
        "). Alerts still open are checked now; one that opened and closed again in that time was not seen.",
    });
  }

  const open = {};
  read.items.forEach((item) => {
    // An alert that names no cluster is about the whole project.
    if (item.status === "OPEN" && (!item.clusterName || item.clusterName === config.clusterName)) open[item.id] = item;
  });
  const openIds = Object.keys(open);
  const incidentMemoryError = await rememberAlerts(deps, openIds.map((id) => open[id]), at);
  const memory = await alertMemory(deps, state);
  const prevSeen = memory.seen || {};
  const retentionMs = config.seenRetentionHours * 3600 * 1000;
  const seen = {};
  Object.keys(prevSeen).forEach((id) => {
    if (at - prevSeen[id] <= retentionMs) seen[id] = prevSeen[id];
  });
  openIds.forEach((id) => {
    seen[id] = at;
  });

  const first = !memory.baselineComplete;
  const newIds = openIds.filter((id) => !(id in prevSeen));
  let cause = "no_change";
  if (first) cause = "baseline";
  const pending = memory.pending || {};
  const pendingIds = Object.keys(pending);
  let nextPending = {};
  let droppedCleared = [];
  let dispatched = {};
  if (!first && isQuiet(at, config)) {
    nextPending = Object.assign({}, pending);
    newIds.forEach((id) => {
      nextPending[id] = { heldAt: new Date(at), info: alertInfoOf(open[id]) };
    });
    if (Object.keys(nextPending).length > 0) cause = "quiet_hold";
  } else if (!first) {
    droppedCleared = pendingIds.filter((id) => !(id in open));
    const gone = droppedCleared.map((id) => pending[id].info).filter(Boolean);
    if (gone.length > 0) {
      await deps.emitNotice({
        cause: "cleared:" + droppedCleared.sort().join(","),
        text: alertLineOf(gone, config) + ". It opened and cleared during quiet hours, so nothing was looked into.",
      });
    }
    const fresh = newIds.concat(pendingIds.filter((id) => id in open)).sort();
    if (fresh.length > 0) {
      dispatched = await dispatchWake(deps, config, at, fresh, open);
      cause = dispatched.cause;
    } else if (droppedCleared.length > 0) {
      cause = "pending_cleared";
    }
  } else {
    pendingIds.filter((id) => id in open).forEach((id) => {
      nextPending[id] = pending[id];
    });
  }

  const clearances = {};
  if (isQuiet(at, config) || pendingIds.length > 0) {
    const count = pendingIds.filter((id) => !(id in open)).length;
    clearances.overnightCleared = count ? { count, at: new Date(at) } : null;
  }
  if (deps.runner) await deps.runner.keepAlertState({ baselineComplete: true, seen, pending: nextPending });
  await collections.gateState.updateOne(
    { _id: STATE_ID },
    { $set: Object.assign(clearances, { baselineComplete: true, seen, pending: nextPending, unknown: null, readAt: new Date(at), open: openIds.map((id) => ({ id, type: [open[id].eventTypeName, open[id].metricName].filter(Boolean).join(" ") })) }) },
    { upsert: true }
  );
  await recordBlindSpots(collections, "blind:gate", at, []);
  const tick = {
    at: new Date(at),
    cause,
    openCount: openIds.length,
    newCount: newIds.length,
    pendingCount: Object.keys(nextPending).length,
  };
  if (droppedCleared.length > 0) tick.droppedCleared = droppedCleared;
  if (staleUncertain.length > 0) tick.staleUncertain = staleUncertain;
  if (dispatched.workId) tick.workId = dispatched.workId;
  if (dispatched.outcome) tick.outcome = dispatched.outcome;
  if (incidentMemoryError) tick.incidentMemoryError = incidentMemoryError;
  await collections.ticks.insertOne(tick);
  return tick;
}

async function runGate(deps) {
  try {
    return await runTick(deps);
  } catch (err) {
    try {
      await deps.collections.ticks.insertOne({ at: new Date(deps.now()), cause: "error", error: err.message });
    } catch (recordErr) {
      // the original error is the one to surface
    }
    throw err;
  }
}

module.exports = { runGate, recordConfigError, isQuiet, normalizeConfig, localDate };
