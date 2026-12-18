import "./test-guard.cjs";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deflateRawSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";

import { NAME_HASHES, UNREAD, main, scanText } from "./release-scan.mjs";

// Everything the scan has to catch is put together at run time, so this file itself holds none of it.
const random = (length) => "Qz7Lm2Xv9Kp4Rt6Wn3Bd8Hs1Jf5Gc0Ya".repeat(4).slice(0, length);
const NAME = ["zelda", "quist"].join("");
const deny = new Set([createHash("sha256").update(NAME).digest("hex")]);
const SECRET = "sk-ant-" + "api03-" + random(40);
const ADDRESS = [192, 168, 7, 41].join(".");
const HOST = "cluster0." + "q7w2e" + ".mongodb.net";

const rulesFor = (text, file = "src/a.mjs") => scanText(file, text, { names: deny }).map((finding) => finding.rule);

async function inRepo(files, body) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "release-scan-"));
  try {
    execFileSync("git", ["init", "-q", dir]);
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), text);
    }
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const run = async (argv, options) => {
  const printed = [];
  const code = await main(argv, { out: { write: (line) => printed.push(line) }, err: { write: (line) => printed.push(line) }, names: deny, ...options });
  return { code, text: printed.join("\n") };
};

test("a planted secret, personal name and deployment address each fail the scan, and none is printed", async () => {
  const planted = {
    "docs/notes.md": "key: " + SECRET + "\n",
    "src/owner.mjs": "// ask " + NAME[0].toUpperCase() + NAME.slice(1) + "Admin about it\n",
    "config/target.json": '{"gateway": "' + ADDRESS + '", "host": "' + HOST + '"}\n',
  };
  for (const [file, text] of Object.entries(planted)) {
    await inRepo({ "README.md": "clean\n", [file]: text }, async (dir) => {
      const { code, text: printed } = await run(["--root", dir]);
      assert.equal(code, 1, file + ": " + printed);
      assert.match(printed, new RegExp(file.replace(".", "\\.") + ":1 "));
      for (const value of [SECRET, ADDRESS, HOST, NAME]) assert.equal(printed.toLowerCase().includes(value.toLowerCase()), false, "a finding must not repeat what it found");
    });
  }
});

test("a clean tree passes and says how many files it read", async () => {
  await inRepo({ "README.md": "Connect to 127.0.0.1 or 192.0.2.10, host cluster0.example.mongodb.net.\n", ".gitignore": "ignored/\n", "ignored/x.txt": SECRET }, async (dir) => {
    const { code, text } = await run(["--root", dir]);
    assert.equal(code, 0, text);
    assert.match(text, /2 files, no findings/);
  });
});

test("a file that must never be published is reported by name and not opened", async () => {
  await inRepo({ ".env.local": "x", "config/secrets.env": "x", "secrets/token": "x", "certs/server.pem": "x", "run/mcp.out": "x", "run/stamp-key": "x" }, async (dir) => {
    const opened = [];
    const { code, text } = await run(["--root", dir], { read: async (file) => (opened.push(file), Buffer.from("")) });
    assert.equal(code, 1);
    assert.equal(text.match(/file that must not be published/g).length, 6, text);
    assert.deepEqual(opened, []);
  });
});

test("outside a git checkout nothing can be listed, so the scan cannot pass", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "release-scan-plain-"));
  try {
    const { code, text } = await run(["--root", dir], { env: { GIT_CEILING_DIRECTORIES: os.tmpdir() } });
    assert.equal(code, 2, text);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("secret shapes are caught, and their placeholders are not", () => {
  const caught = [
    SECRET,
    "mdb_sa_" + "sk_" + random(24),
    "pa-" + random(40),
    "ghp_" + random(36),
    "AKIA" + "Q7WERTY2UIOP3ASD",
    "7123456789:" + random(35),
    "-----BEGIN " + "PRIVATE KEY-----\n" + random(64) + "\n",
    "mongodb+srv://app:" + random(14) + "@" + HOST,
    "mongodb://app:" + random(14) + "@127.0.0.1:27017",
  ];
  for (const text of caught) assert.ok(rulesFor(text).length > 0, text.slice(0, 12));
  const placeholders = ["sk-ant-api03-" + "0".repeat(28), "-----BEGIN " + "PRIVATE KEY-----`", "mongodb+srv://app:***@cluster.example.net", "mongodb://<user>:<password>@host", "mongodb.net", "x@c.mongodb.net", "mongodb://app:${password}@127.0.0.1", "pnpm@12.26.0"];
  for (const text of placeholders) assert.deepEqual(rulesFor(text), [], text);
  assert.deepEqual(rulesFor("mongodb://user:secret@db.example:27017", "src/a.test.ts"), [], "a made-up credential for a made-up host, in a test");
  assert.deepEqual(rulesFor("mongodb://user:secret@db.example:27017", "src/a.ts"), ["connection string with a password"]);
});

test("personal names match as words, in any case, and inside identifiers, but not inside other words", () => {
  for (const text of [NAME, "const " + NAME + "Token = 1", "/srv/" + NAME + "13/", NAME.toUpperCase()]) assert.deepEqual(rulesFor(text), ["personal or deployment name"], text);
  assert.deepEqual(rulesFor("x" + NAME + "y and from the room"), []);
  assert.equal(NAME_HASHES.size, 5);
});

test("addresses, hosts, home paths and mail addresses of a real deployment are caught; reserved example ones are not", () => {
  for (const text of [ADDRESS, [10, 20, 30, 40].join(".") + "/32", HOST, "/home/" + "someone/work", "/Users/" + "someone/x", "someone@" + "corp.io"]) assert.ok(rulesFor(text).length > 0, text);
  for (const text of ["198.51.100.7", "203.0.113.0/24", "0.0.0.0/0", "255.255.255.255", "version 1.2.3.4.5", "atlas-x1-shard-00-00.example.mongodb.net", "/home/dana/x", "owner@example.com", "a@db.cluster.example", "@mongodbot/agent"]) assert.deepEqual(rulesFor(text), [], text);
});

test("an exact value is allowed only in the files it is listed for", () => {
  assert.deepEqual(rulesFor("section 2.5.5.2", "packages/mongodbot-local/src/writeScope.mjs"), []);
  assert.deepEqual(rulesFor("section 2.5.5.2", "README.md"), ["deployment address"], "the README no longer quotes that section");
  assert.deepEqual(rulesFor("section 2.5.5.2", "docs/other.md"), ["deployment address"]);
});

// A zip of deflated entries, as written without data descriptors; `flags` 1 marks them encrypted.
function zipOf(entries, { flags = 0 } = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const data = deflateRawSync(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(flags, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    central.push(entry, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const KEY_LINE = "a note long enough to be encoded, with its key: " + SECRET + "\n";
const INSIDE = "secret: Anthropic key (inside compressed text)";

test("a key inside compressed data written as base64 or hex is found, and is not printed", async () => {
  const packed = { gzip: gzipSync(KEY_LINE), zlib: deflateSync(KEY_LINE), zstd: zstdCompressSync(KEY_LINE), zip: zipOf([["notes.txt", KEY_LINE]]) };
  for (const [kind, bytes] of Object.entries(packed)) {
    for (const encoding of ["base64", "base64url", "hex"]) assert.deepEqual(rulesFor('const blob = "' + bytes.toString(encoding) + '";'), [INSIDE], kind + " as " + encoding);
  }
  const wrapped = gzipSync(KEY_LINE + random(32).repeat(8)).toString("base64").match(/.{1,76}/g).join("\n");
  assert.deepEqual(rulesFor("data: |\n" + wrapped.replace(/^/gm, "  ") + "\nnext: value\n"), [INSIDE], "wrapped over lines, as the base64 command writes it");
  const twice = gzipSync("again: " + gzipSync(KEY_LINE).toString("base64") + "\n").toString("base64");
  assert.deepEqual(rulesFor(twice), [INSIDE], "packed twice");
  await inRepo({ "fixtures/blob.txt": gzipSync(KEY_LINE).toString("base64") + "\n" }, async (dir) => {
    const { code, text } = await run(["--root", dir]);
    assert.equal(code, 1, text);
    assert.match(text, /^fixtures\/blob\.txt:1 {2}secret: Anthropic key \(inside compressed text\)$/m);
    assert.ok(!text.includes(SECRET), text);
  });
});

// A 20-character key packs into fewer than 64 characters of base64 (gzip 56, zlib 40), and into fewer than 64 of hex (zlib 56).
test("a short key inside compressed data, under 64 characters, is found, and short encoded text that holds nothing is not", () => {
  const key = "AKIA" + "Q7WERTY2UIOP3ASD";
  const AWS = "secret: AWS access key (inside compressed text)";
  const packed = { gzip: gzipSync(key), zlib: deflateSync(key), zstd: zstdCompressSync(key) };
  for (const [kind, bytes] of Object.entries(packed)) {
    for (const encoding of ["base64", "base64url", "hex"]) {
      const text = bytes.toString(encoding);
      assert.deepEqual(rulesFor('const blob = "' + text + '";'), [AWS], kind + " as " + encoding + " in " + text.length + " characters");
    }
  }
  assert.ok(packed.zlib.toString("base64").length < 64 && packed.zlib.toString("hex").length < 64 && packed.gzip.toString("base64").length < 64);
  for (const [kind, bytes] of Object.entries({ gzip: gzipSync("hello"), zlib: deflateSync("hello world"), zstd: zstdCompressSync("clean words") })) {
    assert.deepEqual(rulesFor("x = " + bytes.toString("base64")), [], kind + " of a clean word");
  }
  const lookAlikes = ["eJxyzabcdefghijkl", "H4sIAAAAAAAAAAAA", "KLUv/QRYabcdefg", "UEsDBAoAAAAAAAAA", "78" + "9c".repeat(9), "1f8b08" + "00".repeat(8), "KLUv_Q" + "A".repeat(10)];
  for (const text of lookAlikes) assert.deepEqual(rulesFor("x = " + text), [], text);
  assert.deepEqual(rulesFor("x = " + packed.gzip.toString("base64").slice(0, 40)), [], "a short piece that is not a whole stream");
  let layered = key;
  for (let layer = 0; layer < 4; layer++) layered = gzipSync(layered).toString("base64");
  assert.ok(rulesFor(layered).includes(UNREAD), "the innermost layer is short, and past the nesting limit it cannot be read");
});

test("a short compressed key is found in a file the scan lists", async () => {
  const text = gzipSync("AKIA" + "Q7WERTY2UIOP3ASD").toString("base64");
  await inRepo({ "fixtures/blob.txt": text + "\n" }, async (dir) => {
    const { code, text: printed } = await run(["--root", dir]);
    assert.equal(code, 1, printed);
    assert.match(printed, /^fixtures\/blob\.txt:1 {2}secret: AWS access key \(inside compressed text\)$/m);
    assert.ok(!printed.includes(text), printed);
  });
});

test("encoded compressed data that cannot be unpacked whole is a finding", () => {
  const gzip = gzipSync(KEY_LINE);
  const cases = {
    "larger than the cap": gzipSync(Buffer.alloc(9 * 1024 * 1024, 97)),
    "cut short": gzipSync(random(32).repeat(200)).subarray(0, 60),
    "bytes after the stream": Buffer.concat([deflateSync("clean text ".repeat(20)), gzip]),
    bzip2: Buffer.concat([Buffer.from("BZh91AY&SY"), Buffer.alloc(60, 7)]),
    "an encrypted zip entry": zipOf([["a.txt", "clean text ".repeat(20)]], { flags: 1 }),
    "a zip without its directory": zipOf([["a.txt", KEY_LINE]]).subarray(0, 70),
    "binary inside": gzipSync(Buffer.from(Array.from({ length: 400 }, (_, at) => at % 256))),
  };
  for (const [what, bytes] of Object.entries(cases)) assert.ok(rulesFor(bytes.toString("base64")).includes(UNREAD), what);
});

test("encoded data that is clean, or not compressed at all, is no finding", () => {
  const clean = "nothing to see in these words ".repeat(10);
  for (const text of [gzipSync(clean).toString("base64"), zipOf([["a.txt", clean]]).toString("hex"), Buffer.from(clean).toString("base64"), createHash("sha512").update("x").digest("hex"), "sha512-" + Buffer.concat([deflateSync(clean)]).toString("base64")]) assert.deepEqual(rulesFor(text), [], text.slice(0, 20));
});

test("the project's own public address may carry its owner's name, and nothing else may", () => {
  const owner = "romil" + "uz13";
  // The scan reads runs of letters, so the digits are not part of the word it looks up.
  const names = new Set([createHash("sha256").update(owner.slice(0, -2)).digest("hex")]);
  const rules = (text) => scanText("README.md", text, { names }).map((finding) => finding.rule);

  assert.deepEqual(rules("git clone https://github.com/" + owner + "/mongodbot.git mongodbot"), []);
  assert.deepEqual(rules("ask " + owner + " about it"), ["personal or deployment name"]);
  assert.deepEqual(rules("https://github.com/" + owner + "/something-else"), ["personal or deployment name"]);
  assert.deepEqual(rules("https://github.com/" + owner + "/mongodbot-private"), ["personal or deployment name"]);
  assert.deepEqual(rules("see https://github.com/" + owner + "/mongodbot/issues and https://github.com/" + owner + "/mongodbot."), []);
});
