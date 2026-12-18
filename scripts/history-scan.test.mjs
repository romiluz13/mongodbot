import "./test-guard.cjs";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";

import { main, REVIEWED, UNPUBLISHABLE } from "./history-scan.mjs";
import { main as releaseScan } from "./release-scan.mjs";

// Everything the scan has to catch is put together at run time, so this file itself holds none of it.
const NAME = ["zelda", "quist"].join("");
const names = new Set([createHash("sha256").update(NAME).digest("hex")]);
const SECRET = "sk-ant-" + "api03-" + "Qz7Lm2Xv9Kp4Rt6Wn3Bd8Hs1Jf5Gc0Ya".repeat(2).slice(0, 40);
const MAIL = "someone@" + "corp.io";
const ADDRESS = [192, 168, 7, 41].join(".");
const CLEAN_AUTHOR = { name: "Dana", email: "dana@example.com" };

async function inRepo(body, init = []) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "history-scan-"));
  const git = (args, author = CLEAN_AUTHOR) =>
    execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email },
    });
  const commit = async (files, { message = "change", author } = {}) => {
    for (const [file, text] of Object.entries(files)) {
      if (text === null) {
        await rm(path.join(dir, file));
        continue;
      }
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), text);
    }
    git(["add", "-A", "-f"]);
    git(["commit", "-q", "--allow-empty", "-m", message], author);
    return git(["rev-parse", "--short=12", "HEAD"]).trim();
  };
  try {
    git(["init", "-q", ...init]);
    await body({ dir, git, commit });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const run = async (scan, root, env) => {
  const printed = [];
  const out = { write: (line) => printed.push(line) };
  const code = await scan(["--root", root], { out, err: out, names, env });
  return { code, text: printed.join("\n") };
};

const holdsNone = (text, values) => {
  for (const value of values) assert.equal(text.toLowerCase().includes(value.toLowerCase()), false, "a finding must not repeat what it found:\n" + text);
};

test("a secret that a later commit removed is still found, on another branch too, and only its place is printed", async () => {
  await inRepo(async ({ dir, git, commit }) => {
    await commit({ "docs/notes.md": "clean\nkey: " + SECRET + "\n" });
    await commit({ "docs/notes.md": "clean\n" });
    git(["checkout", "-q", "-b", "side"]);
    await commit({ "config/target.json": '{"gateway": "' + ADDRESS + '"}\n' });
    git(["checkout", "-q", "-"]);
    const tree = await run(releaseScan, dir);
    assert.equal(tree.code, 0, "the tree itself is clean: " + tree.text);
    const { code, text } = await run(main, dir);
    assert.equal(code, 1, text);
    assert.match(text, /^blob [0-9a-f]{12} docs\/notes\.md:2 {2}secret: Anthropic key$/m);
    assert.match(text, /^blob [0-9a-f]{12} config\/target\.json:1 {2}deployment address$/m);
    assert.match(text, /^history scan: 3 commits, \d+ blobs read, 0 binary, 2 findings$/m);
    holdsNone(text, [SECRET, ADDRESS]);
  });
});

test("a key committed as base64 of compressed data is found in the history", async () => {
  await inRepo(async ({ dir, commit }) => {
    await commit({ "docs/blob.txt": gzipSync("a note long enough to be encoded, with its key: " + SECRET + "\n").toString("base64") + "\n" });
    await commit({ "docs/blob.txt": "clean\n" });
    const { code, text } = await run(main, dir);
    assert.equal(code, 1, text);
    assert.match(text, /^blob [0-9a-f]{12} docs\/blob\.txt:1 {2}secret: Anthropic key \(inside compressed text\)$/m);
    holdsNone(text, [SECRET]);
  });
});

test("commit authors and messages are held to the same rules, and neither is printed", async () => {
  await inRepo(async ({ dir, commit }) => {
    const sha = await commit({ "a.txt": "clean\n" }, { author: { name: NAME, email: MAIL }, message: "ask " + NAME });
    const { code, text } = await run(main, dir);
    assert.equal(code, 1, text);
    for (const line of ["author  mail address", "author  personal or deployment name", "committer  mail address", "message  personal or deployment name"]) {
      assert.ok(text.split("\n").includes("commit " + sha + " " + line), line + " missing:\n" + text);
    }
    assert.match(text, /^history scan: 1 author identities, 1 of them with findings$/m);
    holdsNone(text, [NAME, MAIL]);
  });
});

test("a file name that must never be published is reported without its content being read, and a name inside a path is withheld", async () => {
  await inRepo(async ({ dir, commit }) => {
    const unpublishable = [".env.local", "config/secrets.env", "secrets/token", "certs/server.pem", "run/mcp.out"];
    await commit({ ...Object.fromEntries(unpublishable.map((file) => [file, SECRET + " " + file + "\n"])), ["notes/" + NAME + ".md"]: "clean\n" });
    const tree = await run(releaseScan, dir);
    for (const file of unpublishable) assert.ok(tree.text.includes(file + ":0  file that must not be published"), "the release scan refuses it too: " + file);
    await commit(Object.fromEntries(unpublishable.map((file) => [file, null])));
    const { code, text } = await run(main, dir);
    assert.equal(code, 1, text);
    for (const file of unpublishable) assert.match(text, new RegExp("^blob [0-9a-f]{12} " + file.replaceAll(".", "\\.") + ":0 {2}file that must not be published$", "m"));
    assert.doesNotMatch(text, /Anthropic key/);
    assert.match(text, /^blob [0-9a-f]{12} \(path withheld\):0 {2}personal or deployment name$/m);
    holdsNone(text, [NAME, SECRET]);
  });
});

test("a clean history passes", async () => {
  await inRepo(async ({ dir, commit }) => {
    await commit({ "README.md": "Connect to 127.0.0.1.\n" });
    const { code, text } = await run(main, dir);
    assert.equal(code, 0, text);
    assert.match(text, /^history scan: 1 commits, 1 blobs read, 0 binary, no findings$/m);
  });
});

test("a shallow clone holds only part of the history, so the scan cannot pass", async () => {
  await inRepo(async ({ dir, git, commit }) => {
    await commit({ "a.txt": "one\n" });
    await commit({ "a.txt": "two\n" });
    const shallow = path.join(dir, "shallow");
    git(["clone", "-q", "--depth", "1", "file://" + dir, shallow]);
    const { code, text } = await run(main, shallow);
    assert.equal(code, 2, text);
  });
});

test("branch names, tag names and a tag's own header are held to the rules, and none is repeated", async () => {
  await inRepo(async ({ dir, git, commit }) => {
    const sha = await commit({ "a.txt": "clean\n" });
    git(["branch", "feature/" + NAME]);
    git(["tag", NAME + "-light"]);
    // Renaming the ref leaves the name only in the tag object's "tag" line.
    git(["tag", "-a", NAME, "-m", "a release"]);
    const object = git(["rev-parse", "refs/tags/" + NAME]).trim();
    git(["update-ref", "refs/tags/v1", object]);
    git(["update-ref", "-d", "refs/tags/" + NAME]);
    const { code, text } = await run(main, dir);
    assert.equal(code, 1, text);
    const lines = text.split("\n");
    for (const line of ["ref " + sha + " branch name  personal or deployment name", "ref " + sha + " tag name  personal or deployment name", "tag " + object.slice(0, 12) + " tag name  personal or deployment name"]) {
      assert.ok(lines.includes(line), line + " missing:\n" + text);
    }
    assert.match(text, /, 3 findings$/m);
    holdsNone(text, [NAME]);
  });
});

test("a tag kept inside a merge commit's header is read too", async () => {
  await inRepo(async ({ dir, git, commit }) => {
    await commit({ "a.txt": "clean\n" });
    const head = git(["rev-parse", "HEAD"]).trim();
    const tree = git(["rev-parse", "HEAD^{tree}"]).trim();
    const who = "Dana <dana@example.com> 1700000000 +0000";
    const object = ["tree " + tree, "parent " + head, "author " + who, "committer " + who, "mergetag object " + head, " type commit", " tag " + NAME, " tagger " + NAME + " <" + MAIL + "> 1700000000 +0000", " ", " signed off", "", "merge", ""].join("\n");
    await writeFile(path.join(dir, "object"), object);
    const id = git(["hash-object", "-t", "commit", "-w", "object"]).trim();
    git(["update-ref", "refs/heads/merged", id]);
    const { code, text } = await run(main, dir);
    assert.equal(code, 1, text);
    for (const line of ["tag name  personal or deployment name", "tagger  personal or deployment name", "tagger  mail address"]) {
      assert.ok(text.split("\n").includes("commit " + id.slice(0, 12) + " " + line), line + " missing:\n" + text);
    }
    holdsNone(text, [NAME, MAIL]);
  });
});

const UNREAD = "archive, compressed or other content that cannot be read whole";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("a binary file is a finding, with a withheld path where the path itself is one", async () => {
  await inRepo(async ({ dir, commit }) => {
    await commit({ "docs/shot.png": "\u0089PNG\u0000one", ["docs/" + NAME + ".bin"]: "\u0000two" });
    const { code, text } = await run(main, dir);
    assert.equal(code, 1, text);
    assert.match(text, new RegExp("^blob [0-9a-f]{12} docs/shot\\.png:binary {2}" + UNREAD + "$", "m"));
    assert.match(text, new RegExp("^blob [0-9a-f]{12} \\(path withheld\\):binary {2}" + UNREAD + "$", "m"));
    assert.match(text, /^history scan: 1 commits, 0 blobs read, 2 binary, 3 findings$/m);
    holdsNone(text, [NAME]);
  });
});

test("an archive or compressed blob is a finding whatever it holds, since the scan cannot read inside it", async () => {
  const plain = Array.from({ length: 400 }, (_, at) => "line " + at + " key " + SECRET.slice(0, 8 + (at % 30))).join("\n");
  const tar = Buffer.alloc(1536);
  tar.write("notes.txt", 0);
  tar.write("ustar", 257);
  const files = {
    "a.gz": gzipSync(plain),
    "a.zlib": deflateSync(plain),
    "a.deflate": deflateRawSync(plain),
    "a.br": brotliCompressSync(plain),
    "a.zst": zstdCompressSync(plain),
    "a.zip": Buffer.concat([Buffer.from("PK\u0003\u0004\u0014\u0000\u0000\u0000\u0008\u0000"), deflateRawSync(plain)]),
    "a.tar": tar,
    // The same bytes under a harmless name.
    "notes.txt": gzipSync(plain + "\nmore"),
  };
  await inRepo(async ({ dir, commit }) => {
    await commit(files);
    const { code, text } = await run(main, dir);
    assert.equal(code, 1, text);
    for (const file of Object.keys(files)) assert.match(text, new RegExp("^blob [0-9a-f]{12} " + file.replace(".", "\\.") + ":binary {2}" + UNREAD + "$", "m"), file);
  });
});

test("a binary that was reviewed passes under that name with that content only, and its plain text is still searched", async () => {
  const image = Buffer.from("\u0089PNG\u0000\u0001picture");
  const leaky = Buffer.from("\u0089PNG\u0000" + SECRET);
  const reviewed = { "docs/shot.png": [digest(image), digest(leaky)] };
  const scan = (argv, options) => main(argv, { ...options, reviewed });
  await inRepo(async ({ dir, commit }) => {
    await commit({ "docs/shot.png": image });
    const first = await run(scan, dir);
    assert.equal(first.code, 0, first.text);
    assert.match(first.text, /^history scan: binary, reviewed by name, only its plain text searched: blob [0-9a-f]{12} docs\/shot\.png$/m);
    await commit({ "docs/other.png": image });
    assert.equal((await run(scan, dir)).code, 1, "the same bytes under another name");
    await commit({ "docs/other.png": null, "docs/shot.png": leaky });
    const third = await run(scan, dir);
    assert.match(third.text, /docs\/shot\.png:binary {2}secret: Anthropic key$/m);
    await commit({ "docs/shot.png": Buffer.from("\u0089PNG\u0000changed") });
    assert.match((await run(scan, dir)).text, new RegExp("docs/shot\\.png:binary {2}" + UNREAD, "m"));
  });
});

test("every reviewed binary is in the tree with content that was reviewed", async () => {
  assert.ok(Object.keys(REVIEWED).length > 0);
  for (const [file, digests] of Object.entries(REVIEWED)) assert.ok(digests.includes(digest(await readFile(new URL("../" + file, import.meta.url)))), file + " changed: look at it, then record it");
});

const utf32 = (text, order) => {
  const bytes = Buffer.alloc([...text].length * 4);
  [...text].forEach((char, at) => bytes[order === "be" ? "writeUInt32BE" : "writeUInt32LE"](char.codePointAt(0), at * 4));
  return bytes;
};

test("text that declares UTF-16 or UTF-32 by its byte order mark is read as text, line by line", async () => {
  const text = "clean\nkey: " + SECRET + "\n";
  const files = {
    "wide-le.txt": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]),
    "wide-be.txt": Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, "utf16le").swap16()]),
    "wider-le.txt": Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), utf32(text)]),
    "wider-be.txt": Buffer.concat([Buffer.from([0, 0, 0xfe, 0xff]), utf32(text, "be")]),
  };
  await inRepo(async ({ dir, commit }) => {
    await commit(files);
    const result = await run(main, dir);
    assert.equal(result.code, 1, result.text);
    for (const file of Object.keys(files)) assert.match(result.text, new RegExp("^blob [0-9a-f]{12} " + file.replace(".", "\\.") + ":2 {2}secret: Anthropic key$", "m"), file);
    assert.match(result.text, /^history scan: 1 commits, 4 blobs read, 0 binary, 4 findings$/m);
    holdsNone(result.text, [SECRET]);
  });
});

test("UTF-32 inside a binary is searched in either byte order at any alignment", async () => {
  const files = {};
  for (const order of ["le", "be"]) for (const shift of [0, 1, 2, 3]) files[order + shift + ".dat"] = Buffer.concat([Buffer.alloc(shift, 0x7f), utf32("gateway " + ADDRESS, order)]);
  await inRepo(async ({ dir, commit }) => {
    await commit(files);
    const { text } = await run(main, dir);
    for (const file of Object.keys(files)) assert.match(text, new RegExp("^blob [0-9a-f]{12} " + file.replace(".", "\\.") + ":binary {2}deployment address$", "m"), file + ":\n" + text);
    holdsNone(text, [ADDRESS]);
  });
});

test("text inside a binary blob is held to the rules, UTF-16 of either byte order and alignment included", async () => {
  const wide = (text, order) => (order === "be" ? Buffer.from(text, "utf16le").swap16() : Buffer.from(text, "utf16le"));
  const shifted = (bytes) => Buffer.concat([Buffer.from([0x7f]), bytes]);
  const key = "key: " + SECRET + "\r\n";
  const cases = {
    "plain.bin": [Buffer.concat([Buffer.from([0, 1, 0]), Buffer.from(key), Buffer.from([0])]), "secret: Anthropic key"],
    "little-odd.dat": [shifted(wide("gateway " + ADDRESS)), "deployment address"],
    "big-odd.dat": [shifted(wide("gateway " + ADDRESS, "be")), "deployment address"],
    "who.txt": [wide("ask " + NAME + "\n"), "personal or deployment name"],
  };
  await inRepo(async ({ dir, commit }) => {
    await commit(Object.fromEntries(Object.entries(cases).map(([file, [bytes]]) => [file, bytes])));
    await commit(Object.fromEntries(Object.keys(cases).map((file) => [file, null])));
    const { code, text } = await run(main, dir);
    assert.equal(code, 1, text);
    for (const [file, [, rule]] of Object.entries(cases)) {
      const found = text.split("\n").filter((line) => line.includes(" " + file + ":binary  ") && !line.endsWith(UNREAD));
      assert.deepEqual(found.map((line) => line.split(":binary  ")[1]), [rule], file + ":\n" + text);
    }
    assert.match(text, /^history scan: 2 commits, 0 blobs read, 4 binary, 8 findings$/m);
    holdsNone(text, [SECRET, ADDRESS, NAME]);
  });
});

// Bytes that look like compressed data and are the same on every run: random ones sometimes spell an address.
const noise = (length) => Buffer.concat(Array.from({ length: Math.ceil(length / 32) }, (_, at) => createHash("sha256").update("noise " + at).digest())).subarray(0, length);

test("a binary blob with nothing in its text to find is a finding for being binary, and for nothing else", async () => {
  await inRepo(async ({ dir, commit }) => {
    await commit({ "blob.bin": Buffer.concat([noise(300000), Buffer.from([0]), Buffer.from("connect to 127.0.0.1", "utf16le")]) });
    const { code, text } = await run(main, dir);
    assert.equal(code, 1, text);
    assert.match(text, /^history scan: 1 commits, 0 blobs read, 1 binary, 1 findings$/m);
  });
});

test("in a binary, a few letters count as a name only inside a run of text, since compressed bytes spell them by chance", async () => {
  const short = ["z", "u", "l"].join("");
  const only = { names: new Set([createHash("sha256").update(short).digest("hex")]) };
  const scan = (argv, options) => main(argv, { ...options, ...only });
  await inRepo(async ({ dir, commit }) => {
    await commit({ "noise.bin": Buffer.from("\u0000\u0001" + short + "\u0002\u0000") });
    const quiet = await run(scan, dir);
    assert.match(quiet.text, /, 1 binary, 1 findings$/m);
    const sentence = "made by " + short + " today";
    await commit({ "meta.bin": Buffer.from("\u0000\u0001" + sentence + "\u0002"), "wide.txt": Buffer.from(sentence, "utf16le") });
    const { code, text } = await run(scan, dir);
    assert.equal(code, 1, text);
    for (const file of ["meta.bin", "wide.txt"]) assert.match(text, new RegExp("^blob [0-9a-f]{12} " + file.replace(".", "\\.") + ":binary {2}personal or deployment name$", "m"));
    assert.match(text, /, 3 binary, 5 findings$/m);
    const address = ["a", "b.io"].join("@");
    await commit({ "noise-mail.bin": Buffer.from("\u0000\u0001" + address + "\u0002"), "contact.bin": Buffer.from("\u0000write to " + MAIL + "\u0002") });
    const later = await run(scan, dir);
    assert.doesNotMatch(later.text, /noise-mail\.bin:binary {2}mail address/);
    assert.match(later.text, /^blob [0-9a-f]{12} contact\.bin:binary {2}mail address$/m);
  });
});

test("an object that cannot be read means nothing was checked: exit 2, whichever object it is", async () => {
  for (const which of ["HEAD:a.txt", "HEAD^{tree}", "refs/tags/blob-only"]) {
    await inRepo(async ({ dir, git, commit }) => {
      await commit({ "a.txt": "one\n" });
      await writeFile(path.join(dir, "loose"), "held by a tag alone\n");
      git(["update-ref", "refs/tags/blob-only", git(["hash-object", "-w", "loose"]).trim()]);
      const id = git(["rev-parse", which]).trim();
      await rm(path.join(dir, ".git/objects", id.slice(0, 2), id.slice(2)), { force: true });
      const { code, text } = await run(main, dir);
      assert.equal(code, 2, which + ": " + text);
      assert.match(text, /nothing was checked/);
    });
  }
});

test("a file whose size reads but whose content does not is a failure to read too", async () => {
  await inRepo(async ({ dir, git, commit }) => {
    await commit({ "big.txt": noise(200000).toString("base64") });
    const id = git(["rev-parse", "HEAD:big.txt"]).trim();
    const object = path.join(dir, ".git/objects", id.slice(0, 2), id.slice(2));
    const stored = await readFile(object);
    await rm(object, { force: true });
    await writeFile(object, stored.subarray(0, stored.length >> 1));
    const { code, text } = await run(main, dir);
    assert.equal(code, 2, text);
    assert.match(text, /nothing was checked/);
  });
});

test("a repository with 64-character object ids is read like any other", async () => {
  await inRepo(
    async ({ dir, commit }) => {
      await commit({ "docs/notes.md": "clean\nkey: " + SECRET + "\n" });
      await commit({ "docs/notes.md": "clean\n" });
      const { code, text } = await run(main, dir);
      assert.equal(code, 1, text);
      assert.match(text, /^blob [0-9a-f]{12} docs\/notes\.md:2 {2}secret: Anthropic key$/m);
      assert.match(text, /^history scan: 2 commits, 2 blobs read, 0 binary, 1 findings$/m);
      holdsNone(text, [SECRET]);
    },
    ["--object-format=sha256"],
  );
});

test("a replaced object does not hide the original, which is what a push publishes", async () => {
  await inRepo(async ({ dir, git, commit }) => {
    const sha = await commit({ "docs/notes.md": "key: " + SECRET + "\n" }, { message: "ask " + NAME });
    const original = git(["rev-parse", "HEAD:docs/notes.md"]).trim();
    const tree = git(["rev-parse", "HEAD^{tree}"]).trim();
    await writeFile(path.join(dir, "clean"), "clean\n");
    git(["replace", original, git(["hash-object", "-w", "clean"]).trim()]);
    git(["replace", git(["rev-parse", "HEAD"]).trim(), git(["commit-tree", tree, "-m", "clean"]).trim()]);
    const { code, text } = await run(main, dir);
    assert.equal(code, 1, text);
    assert.match(text, /^blob [0-9a-f]{12} docs\/notes\.md:1 {2}secret: Anthropic key$/m);
    assert.ok(text.split("\n").includes("commit " + sha + " message  personal or deployment name"), text);
    holdsNone(text, [NAME, SECRET]);
  });
});

test("a graft hides history from git and not from a push, so the scan cannot pass", async () => {
  await inRepo(async ({ dir, git, commit }) => {
    await commit({ "a.txt": "gateway " + ADDRESS + "\n" });
    await commit({ "a.txt": "clean\n" });
    // A graft line that names only a commit gives it no parents.
    const graft = git(["rev-parse", "HEAD"]);
    const inside = path.join(dir, ".git/info/grafts");
    const outside = path.join(dir, "elsewhere");
    await mkdir(path.dirname(inside), { recursive: true });
    for (const [file, env] of [[inside, {}], [outside, { GIT_GRAFT_FILE: outside }]]) {
      await writeFile(file, graft);
      const { code, text } = await run(main, dir, env);
      assert.equal(code, 2, file + ": " + text);
      assert.match(text, /nothing was checked: .*graft/);
      await rm(file);
    }
    await writeFile(inside, "# grafts nothing\n\n");
    for (const env of [{}, { GIT_GRAFT_FILE: "/dev/null" }]) {
      const { code, text } = await run(main, dir, env);
      assert.equal(code, 1, text);
    }
  });
});

test("a shallow clone cannot pass when its shallow file is overridden either", async () => {
  await inRepo(async ({ dir, git, commit }) => {
    await commit({ "a.txt": "gateway " + ADDRESS + "\n" });
    await commit({ "a.txt": "clean\n" });
    const shallow = path.join(dir, "shallow");
    git(["clone", "-q", "--depth", "1", "file://" + dir, shallow]);
    const graft = path.join(dir, "graft");
    await writeFile(graft, git(["-C", shallow, "rev-parse", "HEAD"]));
    // The last pair tells git the clone is whole and that its oldest commit has no parent.
    for (const env of [{}, { GIT_SHALLOW_FILE: "" }, { GIT_SHALLOW_FILE: path.join(dir, "none") }, { GIT_SHALLOW_FILE: "", GIT_GRAFT_FILE: graft }]) {
      const { code, text } = await run(main, shallow, env);
      assert.equal(code, 2, JSON.stringify(Object.keys(env)) + ": " + text);
    }
  });
});

test("the never-publish list is the release scan's, compared whole", async () => {
  const written = (await readFile(new URL("./release-scan.mjs", import.meta.url), "utf8")).match(/^const UNPUBLISHABLE = (\/.*\/)([a-z]*);$/m);
  assert.ok(written, "release-scan.mjs no longer writes its list as one pattern");
  assert.equal(String(UNPUBLISHABLE), written[1] + written[2]);
});

test("the release scan fails a current-tree file that is not readable text, committed or not, and still searches its plain text", async () => {
  const files = {
    "data/dump.bin": Buffer.from("clean\0clean"),
    "data/export.gz": gzipSync("gateway " + ADDRESS),
    "docs/latin1.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
  };
  await inRepo(async ({ dir, commit }) => {
    await commit(files);
    await writeFile(path.join(dir, "new.zip"), Buffer.from("PK\u0003\u0004\u0000\u0000"));
    const { code, text } = await run(releaseScan, dir);
    assert.equal(code, 1, text);
    for (const file of [...Object.keys(files), "new.zip"]) assert.match(text, new RegExp("^" + file.replaceAll(".", "\\.") + ":0 {2}" + UNREAD + "$", "m"), file);
  });
  await inRepo(async ({ dir, commit }) => {
    await commit({ "data/blob.bin": Buffer.from("\0\0" + SECRET + "\0") });
    const { text } = await run(releaseScan, dir);
    assert.match(text, /^data\/blob\.bin:0 {2}secret: Anthropic key$/m);
    holdsNone(text, [SECRET]);
  });
});

test("the release scan reads UTF-16 that its byte order mark declares as text", async () => {
  const marked = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  await inRepo(async ({ dir, commit }) => {
    await commit({ "notes.txt": marked("clean\n") });
    const clean = await run(releaseScan, dir);
    assert.equal(clean.code, 0, clean.text);
    await commit({ "notes.txt": marked("clean\ngateway " + ADDRESS + "\n") });
    const { code, text } = await run(releaseScan, dir);
    assert.equal(code, 1, text);
    assert.match(text, /^notes\.txt:2 {2}deployment address$/m);
    assert.doesNotMatch(text, new RegExp(UNREAD));
  });
});

test("the release scan takes the same named allowance: that path with that content only, its plain text still searched", async () => {
  const image = Buffer.from("\u0089PNG\u0000\u0001picture");
  const leaky = Buffer.from("\u0089PNG\u0000" + SECRET);
  const reviewed = { "docs/shot.png": [digest(image), digest(leaky)] };
  const scan = (argv, options) => releaseScan(argv, { ...options, reviewed });
  await inRepo(async ({ dir, commit }) => {
    await commit({ "docs/shot.png": image });
    const first = await run(scan, dir);
    assert.equal(first.code, 0, first.text);
    assert.match(first.text, /^release scan: binary, reviewed by name, only its plain text searched: docs\/shot\.png$/m);
    await commit({ "docs/other.png": image });
    assert.equal((await run(scan, dir)).code, 1, "the same bytes under another name");
    await commit({ "docs/other.png": null, "docs/shot.png": leaky });
    assert.match((await run(scan, dir)).text, /^docs\/shot\.png:0 {2}secret: Anthropic key$/m);
    await commit({ "docs/shot.png": Buffer.from("\u0089PNG\u0000changed") });
    assert.match((await run(scan, dir)).text, new RegExp("^docs/shot\\.png:0 {2}" + UNREAD + "$", "m"));
  });
  await inRepo(async ({ dir, commit }) => {
    const [file] = Object.keys(REVIEWED);
    await commit({ [file]: await readFile(new URL("../" + file, import.meta.url)) });
    const { code, text } = await run(releaseScan, dir);
    assert.equal(code, 0, "the list the history scan uses: " + text);
  });
});
