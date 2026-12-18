"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { sizeText } = require("./gateShared");

// Sizes are bytes end to end; Atlas shows binary units (disk metrics "gibibytes (GiB)" labelled GB).
test("sizeText prints bytes as B, KiB, MiB and GiB with 1024 steps, so a non-zero size never reads as 0", () => {
  const cases = [
    [0, "0 B"],
    [1, "1 B"],
    [1023, "1023 B"],
    [1024, "1 KiB"],
    [36864, "36 KiB"],
    [1048575, "1.0 MiB"],
    [1048576, "1.0 MiB"],
    [841019392, "802.1 MiB"],
    [841 * 1048576, "841.0 MiB"],
    [1073741823, "1.0 GiB"],
    [1073741824, "1.0 GiB"],
    [5 * 1073741824, "5.0 GiB"],
    [2199023255552, "2.0 TiB"],
  ];
  cases.forEach(([bytes, text]) => assert.strictEqual(sizeText(bytes), text, bytes + " bytes"));
});
