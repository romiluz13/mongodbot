"use strict";

const GROUP_ID = "32b6e34b3d91647abb20e7b8";
const ORG_ID = "6a1b2c3d4e5f60718293a4b5";

function link(id) {
  return [{ href: "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID + "/events/" + id, rel: "self" }];
}

function event(id, created, eventTypeName, clusterName) {
  const out = { created, groupId: GROUP_ID, id, isGlobalAdmin: false, links: link(id) };
  if (eventTypeName) out.eventTypeName = eventTypeName;
  if (clusterName) out.clusterName = clusterName;
  return out;
}

// A listGroupEvents answer: no envelope, events carry clusterName, a few have no eventTypeName, and the project can hold other clusters.
// Without `now` the events carry fixed dates; with it they happened just before `now`, for tests that run a sweep clock.
function liveEventsBody(now) {
  const MIN = 60000;
  const at = (liveDate, minutesBefore) => (now === undefined ? liveDate : new Date(now - minutesBefore * MIN).toISOString());
  const results = [
    event("6a1b2c3d4e5f607182930001", at("2026-11-23T11:02:39Z", 20), "COMPUTE_AUTO_SCALE_MAX_INSTANCE_SIZE_FAIL_BASE", "shopcluster"),
    event("6a1b2c3d4e5f607182930002", at("2026-11-24T08:00:00Z", 180), "CLUSTER_UPDATE_COMPLETED", "shopcluster"),
    event("6a1b2c3d4e5f607182930003", at("2026-11-25T08:30:00Z", 120), "CLUSTER_UPDATE_COMPLETED", "shopcluster"),
    event("6a1b2c3d4e5f607182930004", at("2026-11-23T12:00:00Z", 60), "COMPUTE_AUTO_SCALE_INITIATED_BASE", "othercluster"),
    event("6a1b2c3d4e5f607182930005", at("2026-11-22T07:00:00Z", 300), "CLUSTER_UPDATE_COMPLETED", "retired-cluster"),
    event("6a1b2c3d4e5f607182930006", at("2026-11-26T10:00:00Z", 90), "GROUP_SERVICE_ACCOUNT_SECRETS_EXPIRING"),
    event("6a1b2c3d4e5f607182930007", at("2026-11-26T11:00:00Z", 45), "HOST_DOWN", "shopcluster"),
    { created: at("2026-11-26T12:00:00Z", 30), groupId: GROUP_ID, id: "6a1b2c3d4e5f607182930008", links: link("6a1b2c3d4e5f607182930008"), orgId: ORG_ID },
  ];
  return {
    links: [{ href: "https://cloud.mongodb.com/api/atlas/v2/groups/" + GROUP_ID + "/events?pageNum=1&itemsPerPage=500", rel: "self" }],
    results,
    totalCount: results.length,
  };
}

module.exports = { GROUP_ID, event, liveEventsBody };
