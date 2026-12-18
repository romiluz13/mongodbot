"use strict";
// Runs under Node 10.18.1 only (no node:test, no ESM). usage: node10 node10Harness.cjs <assembled node_modules> <atlas-app>
// It loads every assembled mongodbot-* package, evaluates every functions/*.js source in vm with a fake
// context, and runs the dead-man and the gate's first tick through that fake context.
var fs = require("fs");
var path = require("path");
var vm = require("vm");

var nodeModules = process.argv[2];
var app = process.argv[3];
var report = { version: process.version, packages: {}, functions: {}, runs: {} };

fs.readdirSync(nodeModules).sort().forEach(function (name) {
  var loaded = require(path.join(nodeModules, name));
  report.packages[name] = Object.keys(loaded).sort();
});

var baseCollection = require(path.join(app, "lib/reconcile/testSupport.js")).fakeCollection;

function fakeCollection(name) {
  var collection = baseCollection(name);
  var find = collection.find;
  collection.find = function (filter) {
    var cursor = find(filter || {});
    cursor.next = function () {
      return cursor.toArray().then(function (found) { return found[0]; });
    };
    return cursor;
  };
  return collection;
}

function makeContext(values, httpHandlers) {
  var collections = {};
  return {
    collections: collections,
    context: {
      values: { get: function (name) { return values[name]; } },
      services: {
        get: function () {
          return {
            db: function () {
              return {
                collection: function (name) {
                  if (!collections[name]) collections[name] = fakeCollection(name);
                  return collections[name];
                },
              };
            },
          };
        },
      },
      http: httpHandlers,
    },
  };
}

function sandboxFor(context) {
  return {
    context: context,
    require: function (name) {
      if (name.indexOf("mongodbot-") === 0) return require(path.join(nodeModules, name));
      return require(name);
    },
    EJSON: { parse: JSON.parse },
    BSON: { Binary: { fromText: function (text) { return { toBase64: function () { return Buffer.from(text).toString("base64"); } }; } } },
  };
}

function evaluate(name, context) {
  var file = path.join(app, "functions", name + ".js");
  var sandbox = sandboxFor(context);
  vm.runInNewContext(fs.readFileSync(file, "utf8"), sandbox, { filename: file });
  return sandbox.exports;
}

function reply(status, body) {
  return { statusCode: status, headers: {}, body: { text: function () { return JSON.stringify(body); } } };
}

var names = ["gate", "telegramPoll", "reconcile", "deliver", "deadman"];
var plain = makeContext({}, {});
names.forEach(function (name) {
  var fn = evaluate(name, plain.context);
  report.functions[name] = { type: typeof fn, async: fn && fn.constructor && fn.constructor.name === "AsyncFunction" };
});

var steps = [];
var deadman = makeContext({ telegramBotToken: "123456:ABC", telegramChatId: "1" }, {
  post: function () { return Promise.resolve(reply(200, { ok: true, result: { message_id: 1 } })); },
});
steps.push(
  evaluate("deadman", deadman.context)().then(function (result) {
    report.runs.deadman = result.cause;
  })
);

var gateEnv = makeContext(
  {
    gateConfig: { groupId: "32b6e34b3d91647abb20e7b8", clusterName: "cluster1" },
    invokeConfig: { projectId: "p", workspaceId: "w", apiVersion: "2026-01-01", idleTimeoutMs: 1000, absoluteTimeoutMs: 5000, maxBytes: 65536 },
    atlasSignalClientId: "id",
    atlasSignalClientSecret: "secret",
    agentEngineClientId: "ae_id",
    agentEngineClientSecret: "ae_secret",
  },
  {
    post: function () { return Promise.resolve(reply(200, { access_token: "t", expires_in: 3600 })); },
    get: function (request) {
      var page = /pageNum=(\d+)/.exec(request.url)[1];
      return Promise.resolve(reply(200, { results: page === "1" ? [{ id: "a1", status: "OPEN", clusterName: "cluster1", eventTypeName: "X" }] : [] }));
    },
  }
);
steps.push(
  evaluate("gate", gateEnv.context)().then(function (tick) {
    report.runs.gate = tick.cause;
  })
);

Promise.all(steps).then(
  function () {
    process.stdout.write(JSON.stringify(report) + "\n");
  },
  function (err) {
    process.stderr.write((err && err.stack ? err.stack : String(err)) + "\n");
    process.exit(1);
  }
);
