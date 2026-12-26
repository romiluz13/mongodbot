"use strict";

const BASE_URL = "https://cloud.mongodb.com";
const TOKEN_URL = BASE_URL + "/api/oauth/token";
const ACCEPT = "application/vnd.atlas.2023-01-01+json";
// listDropIndexSuggestions offers only this version (Atlas Administration API v2 OpenAPI spec, 200 response content type), unlike the 2023-01-01 operations above.
// The same operation has an envelope query parameter that the API spec defaults to true, which wraps the answer as {content, status}; the reader sends envelope=false.
const ACCEPT_DROP_INDEX_SUGGESTIONS = "application/vnd.atlas.2024-08-05+json";
// listClusterSuggestedIndexes offers only this version (OpenAPI 200 response content type). It also has an envelope parameter that defaults to true, so the reader sends envelope=false.
// With no since and no until the API returns the previous 24 hours; the reader sends since explicitly so the window is the caller's.
const ACCEPT_CLUSTER_SUGGESTED_INDEXES = "application/vnd.atlas.2024-08-05+json";
// getCluster offers only this version (OpenAPI 200 response content type).
const ACCEPT_GET_CLUSTER = "application/vnd.atlas.2024-08-05+json";
// listGroupClusters offers only this version (OpenAPI 200 response content type).
const ACCEPT_LIST_CLUSTERS = "application/vnd.atlas.2024-08-05+json";
// getGroupClusterBackupSchedule offers only this version (OpenAPI 200 response content type).
const ACCEPT_BACKUP_SCHEDULE = "application/vnd.atlas.2024-08-05+json";
// listGroupClusterQueryShapeInsightSummaries offers only this version (OpenAPI 200 response content type); 2023-01-01 is refused with VERSION_DATE_IN_THE_PAST.
const ACCEPT_QUERY_SHAPES = "application/vnd.atlas.2025-03-12+json";
// getGroupClusterCollStatNamespaces and listGroupClusterCollStatMeasurements (Namespace Insights) offer only this version (OpenAPI 200 response content type).
const ACCEPT_COLLECTION_LATENCY = "application/vnd.atlas.2023-11-15+json";
const ACCEPT_SERVICE_ACCOUNTS = "application/vnd.atlas.2024-08-05+json";
const ACCEPT_MCP_CONFIGS = "application/vnd.atlas.2025-03-12+json";
const TOKEN_MARGIN_MS = 60 * 1000;

function queryString(query) {
  const parts = [];
  Object.keys(query).forEach((key) => {
    const value = query[key];
    if (value === undefined) return;
    const values = Object.prototype.toString.call(value) === "[object Array]" ? value : [value];
    values.forEach((item) => {
      parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(item)));
    });
  });
  return parts.join("&");
}

function headerValue(headers, name) {
  const wanted = name.toLowerCase();
  const keys = Object.keys(headers || {});
  for (let i = 0; i < keys.length; i++) {
    if (keys[i].toLowerCase() === wanted) {
      const value = headers[keys[i]];
      return Object.prototype.toString.call(value) === "[object Array]" ? value[0] : value;
    }
  }
  return undefined;
}

function createTokenSource(deps) {
  const { http, decodeBody, base64, clientId, clientSecret, now, url } = deps;
  let token = null;

  return {
    async getToken() {
      if (token && now() < token.expiresAt) return { ok: true, accessToken: token.accessToken };
      let response;
      try {
        response = await http.post({
          url,
          headers: {
            Accept: ["application/json"],
            "Cache-Control": ["no-cache"],
            Authorization: ["Basic " + base64(clientId + ":" + clientSecret)],
            "Content-Type": ["application/x-www-form-urlencoded"],
          },
          body: "grant_type=client_credentials",
        });
      } catch (err) {
        return { ok: false, kind: "network", detail: err.message };
      }
      const status = response.statusCode;
      // Only a refusal says anything about the secret; a limit or an outage must not send the owner to rotate it.
      if (status === 429) return { ok: false, kind: "rate_limited", status, retryAfterSeconds: parseInt(headerValue(response.headers, "Retry-After"), 10) || undefined };
      if (status >= 500) return { ok: false, kind: "http_error", status };
      if (status !== 200) return { ok: false, kind: "auth", status };
      let body;
      try {
        body = decodeBody(response);
      } catch (err) {
        return { ok: false, kind: "bad_response", detail: "token response was not JSON" };
      }
      if (!body || !body.access_token) return { ok: false, kind: "bad_response", detail: "token response had no access_token" };
      token = { accessToken: body.access_token, expiresAt: now() + body.expires_in * 1000 - TOKEN_MARGIN_MS };
      return { ok: true, accessToken: token.accessToken };
    },
  };
}

function createAdminReader(deps) {
  const { http, decodeBody } = deps;
  const tokenSource = createTokenSource(Object.assign({ url: TOKEN_URL }, deps));

  async function get(path, query, accept) {
    const search = queryString(query);
    const auth = await tokenSource.getToken();
    if (!auth.ok) return auth;
    let response;
    try {
      response = await http.get({
        url: BASE_URL + path + (search ? "?" + search : ""),
        headers: { Authorization: ["Bearer " + auth.accessToken], Accept: [accept || ACCEPT] },
      });
    } catch (err) {
      return { ok: false, kind: "network", detail: err.message };
    }
    const status = response.statusCode;
    if (status === 429) {
      let retryAfter = parseInt(headerValue(response.headers, "Retry-After"), 10);
      if (isNaN(retryAfter)) {
        try {
          retryAfter = decodeBody(response).parameters[1];
        } catch (err) {
          retryAfter = undefined;
        }
      }
      return { ok: false, kind: "rate_limited", status, retryAfterSeconds: retryAfter };
    }
    if (status === 403) {
      // Atlas answers 403 for a caller whose address is not on the account's access list, a fault no secret fixes.
      try {
        const refused = decodeBody(response);
        if (refused && refused.errorCode === "IP_ADDRESS_NOT_ON_ACCESS_LIST") {
          const named = /IP address (\S+) is not allowed/.exec(String(refused.detail));
          return named ? { ok: false, kind: "ip_not_allowed", status, address: named[1] } : { ok: false, kind: "ip_not_allowed", status };
        }
      } catch (err) {
        // an unreadable 403 is a plain auth failure below
      }
    }
    if (status === 401 || status === 403) return { ok: false, kind: "auth", status };
    if (status === 400) {
      // One bad measurement name fails the whole request with this code; the caller asked for a name Atlas does not know.
      try {
        const bad = decodeBody(response);
        if (bad && bad.errorCode === "INVALID_METRIC_NAME") return { ok: false, kind: "invalid_metric", status, detail: bad.detail };
      } catch (err) {
        // an unreadable 400 is a plain http error below
      }
    }
    if (status < 200 || status > 299) return { ok: false, kind: "http_error", status };
    try {
      return { ok: true, body: decodeBody(response) };
    } catch (err) {
      return { ok: false, kind: "bad_response", status };
    }
  }

  return {
    listAlerts(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/alerts", {
        status: params.status,
        pageNum: params.pageNum,
        itemsPerPage: params.itemsPerPage,
        includeCount: params.includeCount,
      });
    },
    listEvents(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/events", {
        clusterNames: params.clusterNames,
        eventType: params.eventType,
        minDate: params.minDate,
        pageNum: params.pageNum,
        itemsPerPage: params.itemsPerPage,
        includeCount: params.includeCount,
      });
    },
    getSuggestedIndexes(params) {
      return get(
        "/api/atlas/v2/groups/" +
          encodeURIComponent(params.groupId) +
          "/processes/" +
          encodeURIComponent(params.processId) +
          "/performanceAdvisor/suggestedIndexes",
        {}
      );
    },
    getCluster(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/clusters/" + encodeURIComponent(params.clusterName), {}, ACCEPT_GET_CLUSTER);
    },
    listGroupProcesses(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/processes", {
        pageNum: params.pageNum,
        itemsPerPage: params.itemsPerPage,
        includeCount: params.includeCount,
      });
    },
    getProcessMeasurements(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/processes/" + encodeURIComponent(params.processId) + "/measurements", {
        granularity: params.granularity,
        period: params.period,
        m: params.metrics,
      });
    },
    getProcessDiskMeasurements(params) {
      return get(
        "/api/atlas/v2/groups/" +
          encodeURIComponent(params.groupId) +
          "/processes/" +
          encodeURIComponent(params.processId) +
          "/disks/" +
          encodeURIComponent(params.partitionName) +
          "/measurements",
        { granularity: params.granularity, period: params.period, m: params.metrics }
      );
    },
    listClusterSuggestedIndexes(params) {
      return get(
        "/api/atlas/v2/groups/" +
          encodeURIComponent(params.groupId) +
          "/clusters/" +
          encodeURIComponent(params.clusterName) +
          "/performanceAdvisor/suggestedIndexes",
        { envelope: false, since: params.since },
        ACCEPT_CLUSTER_SUGGESTED_INDEXES
      );
    },
    // since and duration are explicit so the window is the caller's; the API's default is the previous 24 hours.
    listSlowQueryLogs(params) {
      return get(
        "/api/atlas/v2/groups/" +
          encodeURIComponent(params.groupId) +
          "/processes/" +
          encodeURIComponent(params.processId) +
          "/performanceAdvisor/slowQueryLogs",
        { since: params.since, duration: params.duration, nLogs: params.nLogs }
      );
    },
    listAccessList(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/accessList", {
        pageNum: params.pageNum,
        itemsPerPage: params.itemsPerPage,
        includeCount: params.includeCount,
      });
    },
    listServiceAccounts(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/serviceAccounts", { pageNum: params.pageNum, itemsPerPage: params.itemsPerPage }, ACCEPT_SERVICE_ACCOUNTS);
    },
    listMcpConfigs(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/mcpConfigs", { pageNum: params.pageNum, itemsPerPage: params.itemsPerPage }, ACCEPT_MCP_CONFIGS);
    },
    listMcpSecrets(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/mcpConfigs/" + encodeURIComponent(params.mcpConfigId) + "/secrets", { pageNum: params.pageNum, itemsPerPage: params.itemsPerPage }, ACCEPT_MCP_CONFIGS);
    },
    listDatabaseUsers(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/databaseUsers", {
        pageNum: params.pageNum,
        itemsPerPage: params.itemsPerPage,
        includeCount: params.includeCount,
      });
    },
    listClusters(params) {
      return get(
        "/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/clusters",
        { pageNum: params.pageNum, itemsPerPage: params.itemsPerPage, includeCount: params.includeCount },
        ACCEPT_LIST_CLUSTERS
      );
    },
    // start and end are epoch milliseconds and the API requires both together; nLogs tops out at 20000.
    listAccessLogs(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/dbAccessHistory/clusters/" + encodeURIComponent(params.clusterName), {
        authResult: params.authResult,
        start: params.start,
        end: params.end,
        nLogs: params.nLogs,
      });
    },
    getQueryShapeSummaries(params) {
      return get(
        "/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/clusters/" + encodeURIComponent(params.clusterName) + "/queryShapeInsights/summaries",
        { since: params.since, until: params.until, nSummaries: params.nSummaries, namespaces: params.namespaces, queryShapeHashes: params.queryShapeHashes },
        ACCEPT_QUERY_SHAPES
      );
    },
    getQueryShapeDetails(params) {
      return get(
        "/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/clusters/" + encodeURIComponent(params.clusterName) + "/queryShapeInsights/" + encodeURIComponent(params.queryShapeHash) + "/details",
        { since: params.since },
        ACCEPT_QUERY_SHAPES
      );
    },
    getRankedNamespaces(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/clusters/" + encodeURIComponent(params.clusterName) + "/PRIMARY/collStats/namespaces", { period: params.period }, ACCEPT_COLLECTION_LATENCY);
    },
    getNamespaceLatency(params) {
      return get(
        "/api/atlas/v2/groups/" +
          encodeURIComponent(params.groupId) +
          "/clusters/" +
          encodeURIComponent(params.clusterName) +
          "/PRIMARY/" +
          encodeURIComponent(params.databaseName) +
          "/" +
          encodeURIComponent(params.collectionName) +
          "/collStats/measurements",
        { period: params.period, metrics: params.metrics },
        ACCEPT_COLLECTION_LATENCY
      );
    },
    listAlertConfigs(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/alertConfigs", {
        pageNum: params.pageNum,
        itemsPerPage: params.itemsPerPage,
        includeCount: params.includeCount,
      });
    },
    getAuditing(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/auditLog", {});
    },
    listBackupSnapshots(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/clusters/" + encodeURIComponent(params.clusterName) + "/backup/snapshots", {
        pageNum: params.pageNum,
        itemsPerPage: params.itemsPerPage,
        includeCount: params.includeCount,
      });
    },
    getBackupSchedule(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/clusters/" + encodeURIComponent(params.clusterName) + "/backup/schedule", {}, ACCEPT_BACKUP_SCHEDULE);
    },
    listProcessDatabases(params) {
      return get("/api/atlas/v2/groups/" + encodeURIComponent(params.groupId) + "/processes/" + encodeURIComponent(params.processId) + "/databases", {
        pageNum: params.pageNum,
        itemsPerPage: params.itemsPerPage,
        includeCount: params.includeCount,
      });
    },
    getProcessDatabaseMeasurements(params) {
      return get(
        "/api/atlas/v2/groups/" +
          encodeURIComponent(params.groupId) +
          "/processes/" +
          encodeURIComponent(params.processId) +
          "/databases/" +
          encodeURIComponent(params.databaseName) +
          "/measurements",
        { granularity: params.granularity, period: params.period, m: params.metrics }
      );
    },
    listDropIndexSuggestions(params) {
      return get(
        "/api/atlas/v2/groups/" +
          encodeURIComponent(params.groupId) +
          "/clusters/" +
          encodeURIComponent(params.clusterName) +
          "/performanceAdvisor/dropIndexSuggestions",
        { envelope: false },
        ACCEPT_DROP_INDEX_SUGGESTIONS
      );
    },
  };
}

module.exports = { createAdminReader, createTokenSource };
