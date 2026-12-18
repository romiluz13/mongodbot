"use strict";

const BASE_URL = "https://api.telegram.org";
const GET_UPDATES_PARAMS = ["offset", "limit", "timeout", "allowed_updates"];
const SEND_MESSAGE_PARAMS = ["chat_id", "text", "parse_mode", "link_preview_options"];

function isArray(value) {
  return Object.prototype.toString.call(value) === "[object Array]";
}

function pick(params, names) {
  const out = {};
  names.forEach((name) => {
    if (params[name] !== undefined) out[name] = params[name];
  });
  return out;
}

function createTelegramApi(deps) {
  const { http, decodeBody, token } = deps;

  function redact(text) {
    return String(text).split(token).join("<redacted>");
  }

  async function call(method, params, accept) {
    let response;
    try {
      response = await http.post({
        url: BASE_URL + "/bot" + token + "/" + method,
        headers: { "Content-Type": ["application/json"] },
        body: JSON.stringify(params),
      });
    } catch (err) {
      return { ok: false, kind: "network_error", detail: redact(err && err.message).slice(0, 200) };
    }
    const status = response.statusCode;
    let envelope;
    try {
      envelope = decodeBody(response);
    } catch (err) {
      return { ok: false, kind: status < 200 || status > 299 ? "http_error" : "bad_response", status };
    }
    if (envelope === null || typeof envelope !== "object" || typeof envelope.ok !== "boolean") {
      return { ok: false, kind: status < 200 || status > 299 ? "http_error" : "bad_response", status };
    }
    if (envelope.ok === false) {
      const failure = { ok: false, kind: "telegram_error", status, errorCode: envelope.error_code };
      if (envelope.description !== undefined) failure.description = redact(envelope.description);
      const retryAfter = envelope.parameters && envelope.parameters.retry_after;
      if (retryAfter !== undefined) {
        failure.kind = "rate_limited";
        failure.retryAfterSeconds = retryAfter;
      }
      return failure;
    }
    const value = accept(envelope.result);
    if (value === null) return { ok: false, kind: "bad_response", status };
    return value;
  }

  return {
    getMe() {
      return call("getMe", {}, (result) => (result !== null && typeof result === "object" && typeof result.id === "number" && result.is_bot === true ? { ok: true, bot: result } : null));
    },
    getUpdates(params) {
      return call("getUpdates", pick(params, GET_UPDATES_PARAMS), (result) => {
        if (!isArray(result)) return null;
        const wellFormed = result.every((update) => update !== null && typeof update === "object" && typeof update.update_id === "number");
        return wellFormed ? { ok: true, updates: result } : null;
      });
    },
    sendMessage(params) {
      return call("sendMessage", pick(params, SEND_MESSAGE_PARAMS), (result) =>
        result !== null && typeof result === "object" && typeof result.message_id === "number" ? { ok: true, message: result } : null
      );
    },
  };
}

module.exports = { createTelegramApi };
