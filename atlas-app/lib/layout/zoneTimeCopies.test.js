"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const read = (dir) => fs.readFileSync(path.join(__dirname, "..", dir, "zoneTime.js"), "utf8");

test("lib/deadman and lib/poll hold byte-identical copies of lib/gate/zoneTime.js, so the Israel rule has one source", () => {
  assert.strictEqual(read("deadman"), read("gate"));
  assert.strictEqual(read("poll"), read("gate"));
});
