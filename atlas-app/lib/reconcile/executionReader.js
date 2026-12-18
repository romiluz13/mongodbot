"use strict";

// Reads one execution through the documented endpoint
//   GET /api/v1/projects/{project_id}/executions/{execution_id}?workspace_id={workspace_id}
// (agent-engine docs deploy/invoke-agent.md, "Other Endpoints"), pinned with the same
// versioned Accept header the invoke client sends (reference/limitations.md, "Follow-Up
// Reads with Pinning"). It is bounded: a timer per attempt, a byte cap and an attempt count.
const DEFAULT_HOST = "agentengine.mongodb.com";
const RETRIED_STATUSES = [429, 500, 502, 503, 504];

function requireString(value, name) {
  if (typeof value !== "string" || value === "") throw new TypeError("config." + name + " must be a non-empty string");
}

function requirePositive(value, name) {
  if (typeof value !== "number" || !(value > 0)) throw new TypeError("config." + name + " must be a positive number");
}

function detailOf(err) {
  return String(err && err.message ? err.message : err).slice(0, 200);
}

function isObject(value) {
  return value !== null && typeof value === "object" && Object.prototype.toString.call(value) !== "[object Array]";
}

function destroyRequest(req) {
  if (typeof req.abort === "function") req.abort();
  else if (typeof req.destroy === "function") req.destroy();
}

function createExecutionReader(deps, config) {
  const StringDecoder = require("string_decoder").StringDecoder;
  ["request", "getToken"].forEach((name) => {
    if (typeof deps[name] !== "function") throw new TypeError("deps." + name + " must be a function");
  });
  if (!deps.clock || typeof deps.clock.setTimeout !== "function" || typeof deps.clock.clearTimeout !== "function") {
    throw new TypeError("deps.clock must provide setTimeout and clearTimeout");
  }
  requireString(config.projectId, "projectId");
  requireString(config.workspaceId, "workspaceId");
  requireString(config.apiVersion, "apiVersion");
  requirePositive(config.timeoutMs, "timeoutMs");
  requirePositive(config.maxBytes, "maxBytes");
  requirePositive(config.attempts, "attempts");
  const host = config.host || DEFAULT_HOST;
  const versionedMediaType = "application/vnd.agent-engine-" + config.apiVersion + "+json";

  function pathFor(executionId) {
    return (
      "/api/v1/projects/" +
      encodeURIComponent(config.projectId) +
      "/executions/" +
      encodeURIComponent(executionId) +
      "?workspace_id=" +
      encodeURIComponent(config.workspaceId)
    );
  }

  // One attempt. Resolves { done: outcome } when the answer is final or { retry: outcome } when another attempt may help.
  function attempt(executionId, token) {
    return new Promise((resolve) => {
      let settled = false;
      let req = null;
      let bytes = 0;
      let body = "";
      const decoder = new StringDecoder("utf8");
      const timer = deps.clock.setTimeout(() => settle({ retry: { ok: false, kind: "transient", reason: "timeout" } }), config.timeoutMs);

      function settle(result) {
        if (settled) return;
        settled = true;
        deps.clock.clearTimeout(timer);
        if (req) destroyRequest(req);
        resolve(result);
      }

      function onResponse(res) {
        const status = res.statusCode;
        if (status === 200) {
          res.on("data", (chunk) => {
            if (settled) return;
            bytes += chunk.length;
            if (bytes > config.maxBytes) {
              settle({ done: { ok: false, kind: "too_large" } });
              return;
            }
            body += decoder.write(chunk);
          });
          res.on("end", () => {
            let parsed;
            try {
              parsed = JSON.parse(body + decoder.end());
            } catch (err) {
              parsed = undefined;
            }
            if (isObject(parsed)) settle({ done: { ok: true, body: parsed } });
            else settle({ retry: { ok: false, kind: "transient", reason: "bad_body" } });
          });
          res.on("aborted", () => settle({ retry: { ok: false, kind: "transient", reason: "response_aborted" } }));
          res.on("error", (err) => settle({ retry: { ok: false, kind: "transient", reason: "response_error", detail: detailOf(err) } }));
          return;
        }
        if (status === 404) settle({ done: { ok: false, kind: "not_found", status } });
        else if (status === 401 || status === 403) settle({ done: { ok: false, kind: "auth", status } });
        else if (RETRIED_STATUSES.indexOf(status) !== -1) settle({ retry: { ok: false, kind: "transient", reason: "http_status", status } });
        else settle({ done: { ok: false, kind: "request_rejected", status } });
      }

      try {
        req = deps.request(
          {
            method: "GET",
            hostname: host,
            path: pathFor(executionId),
            headers: { Authorization: "Bearer " + token, Accept: versionedMediaType },
            agent: false,
          },
          onResponse
        );
        req.on("error", (err) => settle({ retry: { ok: false, kind: "transient", reason: "request_error", detail: detailOf(err) } }));
        req.end();
      } catch (err) {
        settle({ retry: { ok: false, kind: "transient", reason: "request_failed", detail: detailOf(err) } });
      }
    });
  }

  async function read(executionId) {
    let last = null;
    for (let i = 0; i < config.attempts; i++) {
      let token;
      try {
        token = await deps.getToken();
        if (typeof token !== "string" || token === "") throw new Error("empty token");
      } catch (err) {
        last = { ok: false, kind: "transient", reason: "token_failed", detail: detailOf(err) };
        continue;
      }
      const result = await attempt(executionId, token);
      if (result.done) return result.done;
      last = result.retry;
    }
    return last;
  }

  return { read };
}

module.exports = { createExecutionReader };
