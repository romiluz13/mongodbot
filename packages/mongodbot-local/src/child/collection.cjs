"use strict";

function unsupported(what) {
  var err = new Error("unsupported: " + what);
  err.code = "unsupported";
  return err;
}

function makeCursor(op, filter) {
  var sort;
  var limit;
  var buffer = null;
  var position = 0;
  function load() {
    if (buffer) return Promise.resolve(buffer);
    var options = {};
    if (sort !== undefined) options.sort = sort;
    if (limit !== undefined) options.limit = limit;
    return op("find", [filter, options]).then(function (docs) {
      buffer = docs;
      return docs;
    });
  }
  var cursor = {
    sort: function (spec) {
      sort = spec;
      return guarded;
    },
    limit: function (n) {
      limit = n;
      return guarded;
    },
    toArray: function () {
      return load();
    },
    next: function () {
      return load().then(function (docs) {
        return position < docs.length ? docs[position++] : undefined;
      });
    },
  };
  var guarded = new Proxy(cursor, {
    get: function (target, name) {
      if (name in target || typeof name === "symbol" || name === "then") return target[name];
      return function () {
        throw unsupported("cursor method " + String(name));
      };
    },
  });
  return guarded;
}

exports.createCollection = function (call, dbName, collName) {
  function op(method, args) {
    return call(dbName, collName, method, args);
  }
  var collection = {
    find: function (filter) {
      if (arguments.length > 1) throw unsupported("find with " + arguments.length + " arguments");
      return makeCursor(op, filter === undefined ? {} : filter);
    },
  };
  return new Proxy(collection, {
    get: function (target, name) {
      if (name in target) return target[name];
      if (typeof name === "symbol" || name === "then") return undefined;
      return function () {
        return op(String(name), Array.prototype.slice.call(arguments));
      };
    },
  });
};
