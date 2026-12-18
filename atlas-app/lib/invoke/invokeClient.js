"use strict";

var DEFAULT_HOST = "agentengine.mongodb.com";
var STREAM_MEDIA_TYPE = "text/event-stream";
var CONFIRMED_REJECTION_STATUSES = [400, 401, 403, 404, 422];
var SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function createSseParser() {
  var buffer = "";
  var started = false;
  var skipLeadingLF = false;
  var dataBuffer = "";
  var hasData = false;

  function processLine(line, events) {
    if (line === "") {
      if (hasData) {
        events.push(dataBuffer.slice(0, -1));
      }
      dataBuffer = "";
      hasData = false;
      return;
    }
    if (line.charAt(0) === ":") return;
    var colon = line.indexOf(":");
    var field = colon === -1 ? line : line.slice(0, colon);
    var value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.charAt(0) === " ") value = value.slice(1);
    if (field === "data") {
      dataBuffer += value + "\n";
      hasData = true;
    }
  }

  return {
    push: function (text) {
      var events = [];
      if (!started) {
        started = true;
        if (text.charAt(0) === "\uFEFF") text = text.slice(1);
      }
      if (skipLeadingLF) {
        skipLeadingLF = false;
        if (text.charAt(0) === "\n") text = text.slice(1);
      }
      buffer += text;
      for (;;) {
        var match = /[\r\n]/.exec(buffer);
        if (!match) break;
        var i = match.index;
        var line = buffer.slice(0, i);
        if (buffer.charAt(i) === "\r") {
          if (i + 1 < buffer.length) {
            buffer = buffer.slice(buffer.charAt(i + 1) === "\n" ? i + 2 : i + 1);
          } else {
            buffer = "";
            skipLeadingLF = true;
          }
        } else {
          buffer = buffer.slice(i + 1);
        }
        processLine(line, events);
      }
      return events;
    },
  };
}

function requireString(value, name) {
  if (typeof value !== "string" || value === "") throw new TypeError("config." + name + " must be a non-empty string");
}

function requirePositive(value, name) {
  if (typeof value !== "number" || !(value > 0)) throw new TypeError("config." + name + " must be a positive number");
}

function createInvokeClient(deps, config) {
  var StringDecoder = require("string_decoder").StringDecoder;
  var Buffer = require("buffer").Buffer;
  ["request", "getToken", "bindExecution"].forEach(function (name) {
    if (typeof deps[name] !== "function") throw new TypeError("deps." + name + " must be a function");
  });
  if (!deps.clock || typeof deps.clock.setTimeout !== "function" || typeof deps.clock.clearTimeout !== "function") {
    throw new TypeError("deps.clock must provide setTimeout and clearTimeout");
  }
  requireString(config.projectId, "projectId");
  requireString(config.workspaceId, "workspaceId");
  requireString(config.apiVersion, "apiVersion");
  requirePositive(config.idleTimeoutMs, "idleTimeoutMs");
  requirePositive(config.absoluteTimeoutMs, "absoluteTimeoutMs");
  requirePositive(config.maxBytes, "maxBytes");
  var host = config.host || DEFAULT_HOST;
  var blocking = config.blocking === true;
  var versionedMediaType = "application/vnd.agent-engine-" + config.apiVersion + "+json";

  function path() {
    return (
      "/api/v1/projects/" +
      encodeURIComponent(config.projectId) +
      "/workspaces/" +
      encodeURIComponent(config.workspaceId) +
      (blocking ? "/invoke" : "/invokeStream")
    );
  }

  function acceptsMediaType(mediaType) {
    if (blocking) return mediaType === "application/json" || mediaType === versionedMediaType;
    return mediaType === STREAM_MEDIA_TYPE;
  }

  function detailOf(err) {
    return String(err && err.message ? err.message : err).slice(0, 200);
  }

  function invalidInput(input) {
    if (!input || typeof input.workId !== "string" || input.workId === "") return "workId";
    if (typeof input.userId !== "string" || input.userId === "") return "userId";
    if (input.sessionId !== undefined && !SESSION_ID_PATTERN.test(input.sessionId)) return "sessionId";
    if (input.payload !== undefined && (input.payload === null || typeof input.payload !== "object")) {
      return "payload";
    }
    return null;
  }

  function isObject(value) {
    return value !== null && typeof value === "object" && Object.prototype.toString.call(value) !== "[object Array]";
  }

  function parseFrame(data) {
    var frame;
    try {
      frame = JSON.parse(data);
    } catch (err) {
      return null;
    }
    if (!isObject(frame) || typeof frame.chunk_type !== "string") return null;
    if (frame.execution_id !== undefined && typeof frame.execution_id !== "string") return null;
    if (frame.error !== undefined && typeof frame.error !== "string") return null;
    if (frame.metadata !== undefined) {
      if (!isObject(frame.metadata)) return null;
      if (frame.metadata.execution_id !== undefined && typeof frame.metadata.execution_id !== "string") {
        return null;
      }
    }
    return frame;
  }

  function extractId(frame) {
    var id = frame.execution_id;
    if (!id && frame.metadata) id = frame.metadata.execution_id;
    return id || undefined;
  }

  function run(input) {
    return new Promise(function (resolve) {
      var settled = false;
      var binding = false;
      var req = null;
      var idleTimer = null;
      var absoluteTimer = null;
      var bytes = 0;
      var socketSeen = false;
      var secureConnected = false;
      var executionId;
      var sessionHeader;
      var decoder = new StringDecoder("utf8");
      var parser = createSseParser();
      var blockingBody = "";

      function settle(outcome) {
        if (settled) return;
        settled = true;
        deps.clock.clearTimeout(idleTimer);
        deps.clock.clearTimeout(absoluteTimer);
        if (req) destroyRequest(req);
        resolve(outcome);
      }

      function armIdle() {
        deps.clock.clearTimeout(idleTimer);
        idleTimer = deps.clock.setTimeout(function () {
          fail("idle_timeout");
        }, config.idleTimeoutMs);
      }

      function fail(reason, err) {
        if (binding) return;
        var detail = err ? detailOf(err) : undefined;
        var outcome;
        if (!req) {
          outcome = { state: "not_admitted", reason: "token_failed", detail: detail || reason };
        } else if (socketSeen && !secureConnected) {
          outcome = { state: "not_admitted", reason: "connect_failed", detail: detail || reason };
        } else {
          outcome = { state: "uncertain", reason: reason };
          if (detail) outcome.detail = detail;
        }
        settle(outcome);
      }

      function bind(id) {
        binding = true;
        executionId = id;
        deps.clock.clearTimeout(idleTimer);
        var sessionId = sessionHeader || input.sessionId;
        if (!sessionId) {
          settle({ state: "uncertain", reason: "no_session_id", executionId: id });
          return;
        }
        new Promise(function (resolveBind) {
          resolveBind(deps.bindExecution(input.workId, { executionId: id, sessionId: sessionId }));
        }).then(
          function () {
            settle({ state: "started", executionId: id, sessionId: sessionId });
          },
          function (err) {
            settle({ state: "uncertain", reason: "bind_failed", executionId: id, detail: detailOf(err) });
          }
        );
      }

      function onData(chunk) {
        if (settled || binding) return;
        bytes += chunk.length;
        if (bytes > config.maxBytes) {
          fail("byte_cap");
          return;
        }
        armIdle();
        if (blocking) {
          blockingBody += decoder.write(chunk);
          return;
        }
        var events = parser.push(decoder.write(chunk));
        for (var i = 0; i < events.length; i++) {
          var data = events[i].trim();
          if (data === "" || data === "[DONE]") continue;
          var frame = parseFrame(data);
          if (!frame) {
            fail("malformed_frame");
            return;
          }
          var id = extractId(frame);
          if (id) {
            bind(id);
            return;
          }
          if (frame.error) {
            fail("stream_error");
            return;
          }
        }
      }

      function onBlockingEnd() {
        var frame;
        try {
          frame = JSON.parse(blockingBody);
        } catch (err) {
          frame = null;
        }
        if (!isObject(frame) || (frame.execution_id !== undefined && typeof frame.execution_id !== "string")) {
          fail("malformed_frame");
          return;
        }
        if (!frame.execution_id) {
          fail("no_execution_id");
          return;
        }
        bind(frame.execution_id);
      }

      function onResponse(res) {
        var status = res.statusCode;
        if (status < 200 || status > 299) {
          if (CONFIRMED_REJECTION_STATUSES.indexOf(status) !== -1) {
            settle({ state: "not_admitted", reason: "http_status", status: status });
          } else {
            settle({ state: "uncertain", reason: "http_status_unconfirmed", status: status });
          }
          return;
        }
        var mediaType = String(res.headers["content-type"] || "")
          .split(";")[0]
          .trim()
          .toLowerCase();
        if (!acceptsMediaType(mediaType)) {
          settle({ state: "uncertain", reason: "wrong_media_type", mediaType: mediaType });
          return;
        }
        sessionHeader = res.headers["x-session-id"];
        armIdle();
        res.on("data", onData);
        res.on("end", function () {
          if (blocking) onBlockingEnd();
          else fail("stream_ended");
        });
        res.on("aborted", function () {
          fail("response_aborted");
        });
        res.on("error", function (err) {
          fail("response_error", err);
        });
        res.on("close", function () {
          fail("response_closed");
        });
      }

      absoluteTimer = deps.clock.setTimeout(function () {
        if (binding) {
          settle({ state: "uncertain", reason: "absolute_timeout", executionId: executionId });
        } else {
          fail("absolute_timeout");
        }
      }, config.absoluteTimeoutMs);

      new Promise(function (resolveToken) {
        resolveToken(deps.getToken());
      }).then(
        function (token) {
          if (settled) return;
          if (typeof token !== "string" || token === "") throw new Error("empty token");
          send(token);
        }
      ).catch(function (err) {
        if (!settled && !req) {
          settle({ state: "not_admitted", reason: "token_failed", detail: detailOf(err) });
        }
      });

      function send(token) {
        var body = { user_id: input.userId };
        if (input.message !== undefined) body.message = input.message;
        if (input.sessionId) body.session_id = input.sessionId;
        // The run carries its work item's id, so the local runner and a proposal made in the run can name it.
        if (input.payload !== undefined) body.payload = Object.assign({ workId: input.workId }, input.payload);
        var json;
        var headers;
        try {
          json = JSON.stringify(body);
          headers = {
            Authorization: "Bearer " + token,
            "Content-Type": "application/json",
            Accept: blocking ? versionedMediaType : STREAM_MEDIA_TYPE + ", " + versionedMediaType,
            "Content-Length": Buffer.byteLength(json),
          };
          if (input.sessionId) headers["X-Session-ID"] = input.sessionId;
          req = deps.request(
            { method: "POST", hostname: host, path: path(), headers: headers, agent: false },
            onResponse
          );
        } catch (err) {
          settle({ state: "not_admitted", reason: "request_failed", detail: detailOf(err) });
          return;
        }
        req.on("socket", function (socket) {
          socketSeen = true;
          socket.on("secureConnect", function () {
            secureConnected = true;
          });
        });
        req.on("error", function (err) {
          fail("request_error", err);
        });
        armIdle();
        req.end(json);
      }
    });
  }

  function startRun(input) {
    var invalid = invalidInput(input);
    if (invalid) {
      return Promise.resolve({ state: "not_admitted", reason: "invalid_input", detail: invalid });
    }
    return run(input);
  }

  // deploy/invoke-agent.md "Cancel an Execution": a POST with no body, and "cancelled" is false when the run had
  // already ended. True only when the platform says that it cancelled the run.
  function cancel(executionId) {
    return new Promise(function (resolve) {
      var req = null;
      var settled = false;
      var timer = deps.clock.setTimeout(function () {
        settle(false);
      }, config.idleTimeoutMs);

      function settle(cancelled) {
        if (settled) return;
        settled = true;
        deps.clock.clearTimeout(timer);
        if (req) destroyRequest(req);
        resolve(cancelled);
      }

      function onResponse(res) {
        var text = "";
        res.on("data", function (chunk) {
          text += chunk;
          if (text.length > config.maxBytes) settle(false);
        });
        res.on("end", function () {
          var body = null;
          try {
            body = JSON.parse(text);
          } catch (err) {
            body = null;
          }
          settle(res.statusCode === 200 && isObject(body) && body.cancelled === true);
        });
        res.on("aborted", function () {
          settle(false);
        });
        res.on("error", function () {
          settle(false);
        });
      }

      new Promise(function (resolveToken) {
        resolveToken(deps.getToken());
      })
        .then(function (token) {
          if (settled) return;
          if (typeof token !== "string" || token === "") throw new Error("empty token");
          req = deps.request(
            {
              method: "POST",
              hostname: host,
              path:
                "/api/v1/projects/" +
                encodeURIComponent(config.projectId) +
                "/executions/" +
                encodeURIComponent(executionId) +
                "/cancel?workspace_id=" +
                encodeURIComponent(config.workspaceId),
              headers: { Authorization: "Bearer " + token, Accept: versionedMediaType, "Content-Length": 0 },
              agent: false,
            },
            onResponse
          );
          req.on("error", function () {
            settle(false);
          });
          req.end();
        })
        .catch(function () {
          settle(false);
        });
    });
  }

  return { startRun: startRun, cancel: cancel };
}

function destroyRequest(req) {
  if (typeof req.abort === "function") req.abort();
  else if (typeof req.destroy === "function") req.destroy();
}

module.exports = { createInvokeClient: createInvokeClient };
