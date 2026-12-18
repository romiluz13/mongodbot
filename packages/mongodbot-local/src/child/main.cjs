"use strict";
// Runs under Node 10.18.1. It evaluates one shipped Function file in vm, the way
// packages/mongodbot-trace/src/node10Harness.cjs does (sandbox { context, require, EJSON, BSON }),
// and sends every collection call to the parent over IPC.
var fs = require("fs");
var path = require("path");
var vm = require("vm");
var codec = require("./codec.cjs");
var collections = require("./collection.cjs");
var createNetwork = require("./network.cjs").createNetwork;

// Fail closed: only the built-ins the shipped Functions use. The network modules are reached through the shims.
var ALLOWED_MODULES = ["crypto", "timers", "buffer", "string_decoder", "util", "events", "url", "querystring", "path", "stream", "zlib", "assert"];

var pending = {};
var nextId = 1;

function send(message) {
  return new Promise(function (resolve) {
    process.send(message, resolve);
  });
}

function ask(message) {
  return new Promise(function (resolve, reject) {
    message.id = nextId++;
    pending[message.id] = { resolve: resolve, reject: reject };
    send(message);
  });
}

function call(db, coll, method, args) {
  return ask({ t: "op", db: db, coll: coll, method: method, args: codec.encode(args) });
}

// What only the local runner can give a Function: its stamp key, and the records it keeps in its own directory.
function runnerOf(given) {
  var records = {};
  (given.records || []).forEach(function (name) {
    records[name] = function () {
      return ask({ t: "record", name: name, args: Array.prototype.slice.call(arguments) });
    };
  });
  return {
    stampKey: given.stampKey,
    slot: given.slot,
    dispatchMark: given.dispatchMark,
    keepMark: function (mark) {
      return ask({ t: "keep", mark: mark });
    },
    records: records,
  };
}

function makeContext(job, network) {
  var context = {
    http: network.http,
    values: {
      get: function (name) {
        return Object.prototype.hasOwnProperty.call(job.values, name) ? job.values[name] : undefined;
      },
    },
    services: {
      get: function (name) {
        if (name !== "mongodb-atlas") return undefined;
        return {
          db: function (dbName) {
            return {
              collection: function (collName) {
                return collections.createCollection(call, dbName, collName);
              },
            };
          },
        };
      },
    },
  };
  if (job.runner) context.runner = runnerOf(job.runner);
  return context;
}

function sandboxFor(job) {
  var network = createNetwork(job.hosts || {});
  return {
    context: makeContext(job, network),
    require: function (name) {
      if (job.nodeModules && /^mongodbot-[a-z0-9-]+$/.test(name)) return require(path.join(job.nodeModules, name));
      if (name === "https") return network.https;
      if (ALLOWED_MODULES.indexOf(name) === -1) throw new Error("module_not_allowed: " + name);
      return require(name);
    },
    EJSON: { parse: JSON.parse },
    BSON: {
      Binary: {
        fromText: function (text) {
          return { toBase64: function () { return Buffer.from(text).toString("base64"); } };
        },
      },
    },
  };
}

function run(job) {
  var sandbox = sandboxFor(job);
  return Promise.resolve()
    .then(function () {
      // vm is not a security boundary: Function code can reach the real process through any host object. The module
      // allow-list and the egress table stop mistakes in the shipped Functions, not deliberately hostile code.
      vm.runInNewContext(fs.readFileSync(job.file, "utf8"), sandbox, { filename: job.file });
      if (typeof sandbox.exports !== "function") throw new Error("the Function file did not set exports to a function");
      return sandbox.exports.apply(null, codec.decode(job.args));
    })
    .then(
      function (value) {
        var encoded;
        try {
          encoded = codec.encode(value);
        } catch (err) {
          return send({ t: "fail", message: String(err && err.message), code: "unsupported" });
        }
        return send({ t: "done", value: encoded });
      },
      function (err) {
        return send({ t: "fail", message: String(err && err.message), code: err && err.code });
      }
    )
    .then(function () {
      process.disconnect();
    });
}

// The parent owns this process: if the channel closes, stop.
process.on("disconnect", function () {
  process.exit(1);
});

process.on("message", function (message) {
  if (message.t === "run") {
    run(message.job);
  } else if (message.t === "reply") {
    var waiting = pending[message.id];
    delete pending[message.id];
    if (message.ok) waiting.resolve(codec.decode(message.value));
    else {
      var err = new Error(message.error.message);
      err.code = message.error.code;
      waiting.reject(err);
    }
  }
});
