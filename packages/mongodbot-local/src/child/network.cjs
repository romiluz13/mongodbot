"use strict";
// Runs under Node 10.18.1. The Function's https module and context.http. Every request goes through one host table:
// a host that is not a key is egress_denied. A host whose protocol is "http:" is sent in plain http to the
// local gateway or a stub, and the shim emits secureConnect on its socket once connected, as a TLS socket would
// (invokeClient.js:157-163 and :357 read that event to tell "not admitted" from "uncertain").
var http = require("http");
var https = require("https");
var chatText = require("./chatText.cjs").chatText;

function failure(code, message) {
  var err = new Error(code + ": " + message);
  err.code = code;
  return err;
}

exports.createNetwork = function (hosts) {
  // A host with routes admits only those method and path pairs: a route ending in "/" is a prefix, any other is exact.
  function lookup(hostname, method, requestPath) {
    var name = String(hostname || "").toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(hosts, name)) throw failure("egress_denied", name === "" ? "no host" : name);
    var target = hosts[name];
    if (!target.routes) return target;
    var pathOnly = requestPath.split("?")[0];
    // Each segment, decoded, must be a plain name: a dot segment, or a "/", "\" or ";" that a server acts on, could take
    // the path out of its prefix once the server normalizes it. A percent-encoded ":" (adminReader.js processId) stays allowed.
    var plainSegments = pathOnly.split("/").every(function (segment) {
      var decoded;
      try { decoded = decodeURIComponent(segment); } catch (err) { return false; }
      return decoded !== "." && decoded !== ".." && !/[\/\\;]/.test(decoded);
    });
    var admitted = plainSegments && target.routes.some(function (route) {
      return route[0] === method && (pathOnly === route[1] || (route[1].slice(-1) === "/" && pathOnly.indexOf(route[1]) === 0));
    });
    if (!admitted) throw failure("egress_denied", method + " " + name + pathOnly);
    return target;
  }

  // The method and path are read once, as strings, and those same strings are sent: Node checks an object's path through
  // toString and writes it through valueOf, so an object could pass the check and send another path.
  function requestLine(options) {
    var method = options.method === undefined ? "GET" : options.method;
    var requestPath = options.path === undefined ? "/" : options.path;
    if (typeof method !== "string" || !/^[A-Z]+$/.test(method)) throw failure("egress_denied", "method");
    if (typeof requestPath !== "string" || !/^\/[\x21-\x7e]*$/.test(requestPath)) throw failure("egress_denied", "path");
    return { method: method, path: requestPath };
  }

  // The host table decides the Host; every other header value goes out as the string it is now.
  function headersOf(given) {
    var out = {};
    Object.keys(given || {}).forEach(function (name) {
      if (name.toLowerCase() === "host") return;
      var value = given[name];
      out[name] = Array.isArray(value) ? value.map(String) : String(value);
    });
    return out;
  }

  function request(options, callback) {
    if (options === null || typeof options !== "object") throw failure("unsupported", "https.request takes an options object");
    var line = requestLine(options);
    var target = lookup(options.hostname, line.method, line.path);
    var plain = target.protocol === "http:";
    // Only these options leave the shim: a caller's port, lookup, socket or TLS option cannot redirect an allowed host.
    var forwarded = {
      method: line.method,
      path: line.path,
      headers: headersOf(options.headers),
      agent: false,
      hostname: target.hostname || String(options.hostname).toLowerCase(),
      port: target.port || (plain ? 80 : 443),
    };
    var req = (plain ? http : https).request(forwarded, callback);
    if (plain) {
      req.on("socket", function (socket) {
        if (socket.connecting) socket.once("connect", function () { socket.emit("secureConnect"); });
        else process.nextTick(function () { socket.emit("secureConnect"); });
      });
    }
    return req;
  }

  // Every message a Function sends the owner's chat leaves through context.http, so its text is labelled here.
  function labelled(url, body) {
    if (url.hostname !== "api.telegram.org" || !/\/sendMessage$/.test(url.pathname) || body === undefined) return body;
    var message = JSON.parse(body);
    if (typeof message.text === "string") message.text = chatText(message.text);
    return JSON.stringify(message);
  }

  var HTTP_OPTIONS = ["url", "headers", "body"];

  function send(method, params) {
    return new Promise(function (resolve, reject) {
      Object.keys(params).forEach(function (key) {
        if (HTTP_OPTIONS.indexOf(key) === -1) throw failure("unsupported", "context.http option " + key);
      });
      var url = new URL(params.url);
      if (url.protocol !== "https:" || (url.port !== "" && url.port !== "443")) throw failure("egress_denied", url.protocol + "//" + url.host);
      var body = params.body;
      if (body !== undefined && typeof body !== "string") throw failure("unsupported", "context.http body must be a string");
      body = labelled(url, body);
      var headers = {};
      Object.keys(params.headers || {}).forEach(function (name) {
        headers[name] = params.headers[name];
      });
      if (body !== undefined) headers["Content-Length"] = Buffer.byteLength(body);
      var req = request({ method: method, hostname: url.hostname, path: url.pathname + url.search, headers: headers, agent: false }, function (res) {
        var chunks = [];
        res.on("data", function (chunk) { chunks.push(chunk); });
        res.on("error", reject);
        res.on("end", function () {
          var raw = Buffer.concat(chunks);
          var out = {};
          for (var i = 0; i < res.rawHeaders.length; i += 2) {
            var name = res.rawHeaders[i];
            (out[name] = out[name] || []).push(res.rawHeaders[i + 1]);
          }
          resolve({
            status: res.statusCode + " " + res.statusMessage,
            statusCode: res.statusCode,
            contentLength: raw.length,
            headers: out,
            body: { text: function () { return raw.toString("utf8"); } },
          });
        });
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  return {
    https: { request: request },
    http: {
      get: function (params) { return send("GET", params); },
      post: function (params) { return send("POST", params); },
    },
  };
};
