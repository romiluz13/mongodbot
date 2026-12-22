#!/usr/bin/env node
// Refuses a tree that holds a secret, a personal name or an address of a real deployment. CI and scripts/gate.sh
// run it. It never prints what it found, only where, since its output lands in logs. A file that is not text from end to
// end, an archive or compressed one included, is a finding unless a person has reviewed it by name.
import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const SELF = "scripts/release-scan.mjs";

// Hashes of the lower-cased words that name a person or their machines, so the tree never spells them.
export const NAME_HASHES = new Set([
  "1a0806c20104d3461d8ede70362f16734dbd6a17db24005d1841a7387c9b2405",
  "776f49007a01981a8b99a174610d5dac5c07a402ccd5c2d23fdc3cab3fc0f396",
  "dae69e08e96d1b207f81f73f50dc72bb95086064892e0a7ac6d3a06fdecd01dc",
  "9ec9495b9126413b9d5f112814da0e56ff40ab67eca53ad3a8302531b90daa8d",
  "96a4bc2602655473120fcc571ee3d8cfe5f8801f8038ccc06323d305e323331c",
]);

// A person's public attribution, kept by its licence.
const ATTRIBUTED = [
  "agents/mongodbot/reference/mongodb-diagnose/LICENSE",
  "agents/mongodbot/skills/VENDORED.md",
  "agents/mongodbot/src/agent_mongodbot/vendoredDiagnose.test.ts",
];

// The repository's own public address, which names its owner by necessity. Only the name check looks past it.
const PUBLIC_ADDRESS = "github.com/romiluz13/mongodbot";
// The whole address only: a repository whose name merely starts the same way is not this one.
const OWN_ADDRESS = new RegExp("(?<![A-Za-z0-9_.-])" + PUBLIC_ADDRESS.replaceAll(".", "\\.") + "(?![A-Za-z0-9_-])", "g");

// Exact values that look like an address and are none (a section number) or are made-up inputs of address checks.
const SCOPE_TESTS = ["packages/mongodbot-agent/src/writeProposal.test.ts", "packages/mongodbot-local/src/writeScope.test.mjs"];
const ALLOWED = {
  "2.5.5.2": ["docs/approvals.md", "packages/mongodbot-agent/src/writeProposal.ts", "packages/mongodbot-local/src/writeScope.mjs", "scripts/release-scan.test.mjs"],
  "203.0.0.0": ["agents/mongodbot/src/agent_mongodbot/mcpToolsSkill.test.ts"],
  "0.0.0.1": SCOPE_TESTS,
  "0.0.5.5": SCOPE_TESTS,
  "8.8.0.0": SCOPE_TESTS,
  "8.8.8.8": SCOPE_TESTS,
  "10.0.0.0": SCOPE_TESTS,
  "10.1.0.0": SCOPE_TESTS,
  "100.64.0.0": SCOPE_TESTS,
  "10.0.0.1": ["packages/mongodbot-local/src/gateway.test.mjs"],
  "10.0.0.5": ["packages/mongodbot-local/src/stack.test.mjs"],
  "10.8.0.4": ["packages/mongodbot-local/src/removals.test.mjs"],
  "pw@www.mongodb.com": ["packages/mongodbot-agent/src/finalResult.test.ts", "packages/mongodbot-agent/src/docsAndWeb.test.ts"],
  ...Object.fromEntries(["alice", "carol", "dave", "test"].map((who) => [who + "@ex.com", ["agents/mongodbot/skills/mongodb-schema-design/references/pattern-schema-versioning.md"]])),
};
const allowed = (value, file) => Object.hasOwn(ALLOWED, value) && (file === SELF || ALLOWED[value].includes(file));

const UNPUBLISHABLE = /(?:^|\/)(?:\.env[^/]*|secrets\.env|stamp-key|[^/]*\.(?:pem|key|out))$|(?:^|\/)secrets\//;

const mixed = (text) => /[a-z]/.test(text) && /[A-Z]/.test(text) && /\d/.test(text);
const SECRETS = [
  ["Anthropic key", /sk-ant-[a-z0-9]+-[A-Za-z0-9_-]{20,}/g],
  ["Atlas service account", /mdb_sa_(?:id|sk)_[A-Za-z0-9_-]{16,}/g],
  ["Voyage key", /\b(?:pa|al)-[A-Za-z0-9_-]{40,}/g, mixed],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}|\bgithub_pat_[A-Za-z0-9_]{50,}/g],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/g],
  ["Telegram bot token", /\b\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{20,}/g],
  ["signed token", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
];
const isFiller = (value) => new Set(value.slice(-20)).size < 4;

const KEY_HEADER = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/;
const KEY_BODY = /^\s*[A-Za-z0-9+/]{40,}={0,2}\s*$/;
const KEY_INLINE = /PRIVATE KEY-----(?:\\r|\\n|\s)+[A-Za-z0-9+/]{40,}/;

const PLACEHOLDER_CLUSTERS = new Set(["example", "abcde", "abc12", "xy9z0", "xxxxx"]);
const reservedDomain = (host) => /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/i.test(host);
const placeholderHost = (host) => {
  const name = host.split(",")[0].replace(/:\d+$/, "").toLowerCase();
  // Atlas never gives a cluster a one-letter label.
  if (name.endsWith(".mongodb.net")) return PLACEHOLDER_CLUSTERS.has(name.split(".").at(-3)) || name.split(".").at(-3).length === 1;
  return !name.includes(".") || /^127\./.test(name) || reservedDomain(name);
};
const URI = /mongodb(?:\+srv)?:\/\/[^\s:@/"'`<>]*:([^\s/"'`<>]*)@([^\s/"'`?\\)<>@]+)/g;
const TEST_FILE = /\.test\.[cm]?[jt]s$/;

const IPV4 = /(?<![\w.])(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?!\w|\.\d)/g;
const RESERVED_IPV4 = /^(?:127\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)|^0\.0\.0\.0$|^255\.255\.255\.255$/;
const CLUSTER_HOST = /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9-]+)*\.mongodb\.net\b/gi;
const HOME = /(?<![\w.])\/(?:Users|home)\/([A-Za-z][\w.-]*)/g;
const PLACEHOLDER_USERS = new Set(["dana", "runner", "node", "user", "you"]);
const MAIL = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g;

// A lockfile's integrity hashes are long enough to spell any short word by chance.
const INTEGRITY = /\bsha(?:1|256|384|512)-[A-Za-z0-9+/]+=*/g;
const wordsOf = (line) => (line.replace(INTEGRITY, " ").match(/[A-Za-z]+/g) ?? []).flatMap((run) => [run, ...(run.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? [])]);
const hashed = new Map();
function hashOf(word) {
  const lower = word.toLowerCase();
  if (!hashed.has(lower)) hashed.set(lower, createHash("sha256").update(lower).digest("hex"));
  return hashed.get(lower);
}

// Each with what shows that a match is only a piece of a run in the other base64 alphabet. A run of LONG_RUN characters
// or more that starts like a compressed stream is a finding when it cannot be unpacked whole. A shorter one is read
// only when it unpacks, since a word or a hash can start like a stream by chance; the shortest stream, a zlib or zstd
// frame of a few bytes, is 12 base64 and 16 hex characters. A 20-character key packs into 40 to 56 base64 characters.
const LONG_RUN = 64;
const ENCODED = [
  [/[A-Za-z0-9+/]{12,}={0,2}/g, "base64", (run, after) => /[_-]/.test(after)],
  [/[A-Za-z0-9_-]{12,}={0,2}/g, "base64", (run, after) => !/[_-]/.test(run) || /[+/]/.test(after)],
  [/[0-9A-Fa-f]{16,}/g, "hex", () => false],
];
const ENCODED_LINE = /^[A-Za-z0-9+/_-]+={0,2}$/;
export const INFLATE_CAP = 8 * 1024 * 1024;
const NESTED_MOST = 3;
const INSIDE = " (inside compressed text)";

function compressionOf(bytes) {
  const starts = (...magic) => magic.every((byte, at) => bytes[at] === byte);
  if (starts(0x1f, 0x8b, 0x08)) return "gzip";
  // RFC 1950: deflate with the usual 32 KiB window, no preset dictionary, and a header that divides by 31.
  if (bytes[0] === 0x78 && (bytes[1] & 0x20) === 0 && bytes.readUInt16BE(0) % 31 === 0) return "zlib";
  if (starts(0x50, 0x4b, 0x03, 0x04)) return "zip";
  if (starts(0x28, 0xb5, 0x2f, 0xfd)) return "zstd";
  if (starts(0x42, 0x5a, 0x68) && bytes[3] >= 0x31 && bytes[3] <= 0x39) return "bzip2";
  return null;
}

const INFLATERS = { gzip: zlib.gunzipSync, zlib: zlib.inflateSync, zstd: zlib.zstdDecompressSync };

// What a compressed payload holds, and whether any of it stayed unread: a fault, the cap, or bytes after the stream,
// which zlib and zstd pass over without a word.
function inflate(bytes, kind) {
  try {
    if (kind === "zip") return unzip(bytes);
    if (!INFLATERS[kind]) return { parts: [], whole: false };
    const { buffer, engine } = INFLATERS[kind](bytes, { info: true, maxOutputLength: INFLATE_CAP });
    return { parts: [buffer], whole: bytes.subarray(engine.bytesWritten).every((byte) => byte === 0) };
  } catch {
    return { parts: [], whole: false };
  }
}

// By the central directory (APPNOTE.TXT 4.3), which must account for every byte before it: anything else would be a
// part nobody reads.
function unzip(bytes) {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end === -1) return { parts: [], whole: false };
  const count = bytes.readUInt16LE(end + 10);
  const parts = [bytes.subarray(end + 22)];
  let at = bytes.readUInt32LE(end + 16);
  const directory = at;
  const spans = [];
  let room = INFLATE_CAP;
  let whole = true;
  for (let n = 0; n < count; n++) {
    if (bytes.readUInt32LE(at) !== 0x02014b50) return { parts, whole: false };
    const [flags, method, size] = [bytes.readUInt16LE(at + 8), bytes.readUInt16LE(at + 10), bytes.readUInt32LE(at + 20)];
    const [nameLength, extra, comment, local] = [bytes.readUInt16LE(at + 28), bytes.readUInt16LE(at + 30), bytes.readUInt16LE(at + 32), bytes.readUInt32LE(at + 42)];
    parts.push(bytes.subarray(at + 46, at + 46 + nameLength + extra + comment));
    at += 46 + nameLength + extra + comment;
    if (bytes.readUInt32LE(local) !== 0x04034b50) return { parts, whole: false };
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    spans.push({ local, end: start + size, described: (flags & 8) !== 0 });
    const data = bytes.subarray(start, start + size);
    if ((flags & 1) !== 0 || (method !== 0 && method !== 8) || data.length !== size) {
      whole = false;
      continue;
    }
    const content = method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: Math.max(room, 1) });
    room -= content.length;
    if (room < 0) return { parts, whole: false };
    parts.push(content);
  }
  let covered = 0;
  let descriptor = false;
  for (const span of [...spans.sort((a, b) => a.local - b.local), { local: directory }]) {
    const gap = span.local - covered;
    if (gap !== 0 && !(descriptor && [12, 16, 20, 24].includes(gap))) whole = false;
    covered = span.end;
    descriptor = span.described;
  }
  return { parts, whole };
}

// A run that fills its line may go on over the next ones, as the base64 command wraps it: lines of one length, the last
// one shorter.
function wrapped(run, lines, index) {
  let joined = run;
  if (!lines[index].trimEnd().endsWith(run) || run.endsWith("=")) return joined;
  for (let next = index + 1; next < lines.length; next++) {
    const line = lines[next].trim();
    if (!ENCODED_LINE.test(line) || line.length > run.length) break;
    joined += line;
    if (line.length < run.length || line.endsWith("=")) break;
  }
  return joined;
}

// The rules broken inside compressed data that a line holds as base64 or hex text.
function encodedRules(file, lines, index, names, depth) {
  const line = lines[index].replace(INTEGRITY, " ");
  const rules = [];
  for (const [pattern, encoding, piece] of ENCODED) {
    for (const match of line.matchAll(pattern)) {
      const [run] = match;
      const kind = compressionOf(Buffer.from(run.slice(0, 8), encoding));
      if (!kind || piece(run, line.charAt(match.index + run.length))) continue;
      const short = run.length < LONG_RUN;
      if (depth >= NESTED_MOST) {
        rules.push(UNREAD);
        continue;
      }
      // A short run is also tried alone, since the line after it may only look like the rest of it.
      const joined = wrapped(run, lines, index);
      let unpacked = inflate(Buffer.from(joined, encoding), kind);
      if (short && unpacked.parts.length === 0 && joined !== run) unpacked = inflate(Buffer.from(run, encoding), kind);
      if (short && unpacked.parts.length === 0) continue;
      const { parts, whole } = unpacked;
      if (!whole) rules.push(UNREAD);
      for (const part of parts) {
        const text = wholeText(part);
        const found = text === null ? [UNREAD, ...plainRules(file, part, names, depth + 1)] : scanText(file, text, { names, depth: depth + 1 }).map((finding) => finding.rule);
        rules.push(...found.map((rule) => (rule === UNREAD || rule.endsWith(INSIDE) ? rule : rule + INSIDE)));
      }
    }
  }
  return rules;
}

export function scanText(file, text, { names = NAME_HASHES, depth = 0 } = {}) {
  const findings = [];
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const rules = new Set();
    for (const [kind, pattern, also] of SECRETS) {
      if ((line.match(pattern) ?? []).some((value) => !isFiller(value) && (!also || also(value)))) rules.add("secret: " + kind);
    }
    if (KEY_HEADER.test(line) && (KEY_INLINE.test(line) || lines.slice(index + 1, index + 4).some((next) => KEY_BODY.test(next)))) rules.add("secret: private key");
    for (const [, password, host] of line.matchAll(URI)) {
      if (password === "" || /^(?:\*+$|\$|\{)/.test(password)) continue;
      if (!(TEST_FILE.test(file) && placeholderHost(host))) rules.add("connection string with a password");
    }
    for (const value of line.match(IPV4) ?? []) if (!RESERVED_IPV4.test(value) && !allowed(value, file)) rules.add("deployment address");
    for (const host of line.match(CLUSTER_HOST) ?? []) if (!placeholderHost(host)) rules.add("deployment address");
    for (const [, user] of line.matchAll(HOME)) if (!PLACEHOLDER_USERS.has(user)) rules.add("home directory path");
    for (const [value, domain] of line.matchAll(MAIL)) {
      const made = reservedDomain(domain) || (domain.endsWith(".mongodb.net") && placeholderHost(domain));
      if (!made && !allowed(value, file)) rules.add("mail address");
    }
    if (!ATTRIBUTED.includes(file) && wordsOf(line.replace(OWN_ADDRESS, " ")).some((word) => names.has(hashOf(word)))) rules.add("personal or deployment name");
    for (const rule of encodedRules(file, lines, index, names, depth)) rules.add(rule);
    for (const rule of rules) findings.push({ file, line: index + 1, rule });
  });
  return findings;
}

// Binary files a person has opened and found publishable, each under its path with the SHA-256 of the content seen, so a
// changed file has to be opened again.
export const REVIEWED = {
  // A screenshot of the chat page filled with invented data; its only PNG chunks are IHDR, IDAT and IEND.
  "site/public/card.jpg": ["41b27e24337fa7e1024f9bdb553435476a0d4b9b135f7120cdb9c32ff5b2a6c7"],
  "site/src/assets/hero.jpg": ["df3ac736631dc136afc081815ee5db812cdba78d929b5f6349c72f0b83a8e7d9"],
  "site/src/assets/night-wide.jpg": ["b90bec7f2c017abda2605ace77d8f0165b066730977daa4cec307357e6b9f83f"],
  "site/src/assets/night-tall.jpg": ["5a3dd382e35cba3380cf6f06ce15f2a011b6f9f753f8b34f68519e5be5853ea6"],
  "site/src/assets/dawn.jpg": ["a2635de8df764a8f4cee26f4ac516a6538b1e85220a25e188c512bdc54ac8367"],
  "site/src/assets/gate.jpg": ["a1f2645197cf747e2cc7a975281cdccf7ae5ee0a0342fc5ac91759ef70fb1e0a"],
  "docs/images/chat-page.png": ["a4b31269d98ae8141728224532cc46b6315ea794f509462ca7da11ccb5323737"],
};
export const UNREAD = "archive, compressed or other content that cannot be read whole";

export const isReviewed = (file, bytes, reviewed) => Object.hasOwn(reviewed, file) && reviewed[file].includes(createHash("sha256").update(bytes).digest("hex"));

function utf32(bytes, little) {
  let text = "";
  for (let at = 0; at + 4 <= bytes.length; at += 4) {
    const point = little ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at);
    text += point <= 0x10ffff ? String.fromCodePoint(point) : "\0";
  }
  return text;
}

const utf16 = (bytes, little) => {
  const pairs = bytes.subarray(0, bytes.length & ~1);
  return (little ? pairs : Buffer.from(pairs).swap16()).toString("utf16le");
};

// The file as text when it is text from end to end: UTF-8, or UTF-16 or UTF-32 that its byte order mark declares, with no
// NUL and nothing the encoding cannot hold. Anything else is null.
export function wholeText(bytes) {
  const marked = (...mark) => mark.every((byte, at) => bytes[at] === byte);
  let encoding = "utf-8";
  if (marked(0, 0, 0xfe, 0xff) || marked(0xff, 0xfe, 0, 0)) encoding = "utf-32";
  else if (marked(0xfe, 0xff) || marked(0xff, 0xfe)) encoding = "utf-16";
  let text;
  if (encoding === "utf-8") {
    if (!isUtf8(bytes)) return null;
    text = bytes.toString("utf8");
  } else if (encoding === "utf-16") {
    if (bytes.length % 2 !== 0) return null;
    text = utf16(bytes.subarray(2), bytes[0] === 0xff);
  } else {
    if (bytes.length % 4 !== 0) return null;
    text = utf32(bytes.subarray(4), bytes[0] === 0xff);
  }
  // A lone surrogate is what bytes that are not this encoding decode to.
  return text.includes("\0") || !text.isWellFormed() ? null : text;
}

// The plain text that can still be found in a file that is not text: UTF-8 and ASCII runs, and UTF-16 and UTF-32 of
// either byte order at every alignment. What is compressed stays unread, which is why such a file is a finding.
function textsOf(bytes) {
  const texts = [bytes.toString("utf8")];
  for (const little of [true, false]) {
    for (const start of [0, 1]) texts.push(utf16(bytes.subarray(start), little));
    for (const start of [0, 1, 2, 3]) texts.push(utf32(bytes.subarray(start), little));
  }
  return texts.map((text) => text.replaceAll("\0", "\n"));
}

// A name or a short mail address is a few characters, which compressed bytes spell by chance, and a finding in history
// cannot be edited away. In a binary these two therefore count only inside eight or more printable characters.
const SHORT_RULES = new Set(["personal or deployment name", "mail address"]);
const longRuns = (text) => (text.match(/[\t\x20-\x7e]{8,}/g) ?? []).join("\n");

export function plainRules(file, bytes, names, depth = 0) {
  const rules = (text) => scanText(file, text, { names, depth }).map((finding) => finding.rule);
  return [...new Set(textsOf(bytes).flatMap((plain) => [...rules(plain).filter((rule) => !SHORT_RULES.has(rule)), ...rules(longRuns(plain)).filter((rule) => SHORT_RULES.has(rule))]))];
}

// What a push would publish: tracked files and new ones git does not ignore.
function publishable(root, env) {
  const git = (args) => execFileSync("git", ["-C", root, ...args], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  return [...new Set(git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean))].sort();
}

async function contentOf(file, read) {
  const info = await lstat(file);
  if (info.isSymbolicLink()) return readlink(file);
  if (!info.isFile()) return null;
  return read(file);
}

export async function main(argv, { out = { write: console.log }, err = { write: console.error }, names = NAME_HASHES, read = readFile, reviewed = REVIEWED, env = {} } = {}) {
  const at = argv.indexOf("--root");
  const root = path.resolve(at === -1 ? path.join(path.dirname(fileURLToPath(import.meta.url)), "..") : argv[at + 1]);
  let files;
  try {
    files = publishable(root, { ...process.env, ...env });
  } catch (error) {
    err.write("release scan: cannot list the files of " + root + " with git, so nothing was checked: " + String(error.stderr || error.message).trim().split("\n")[0]);
    return 2;
  }
  const findings = [];
  let scanned = 0;
  for (const file of files) {
    if (UNPUBLISHABLE.test(file)) {
      findings.push({ file, line: 0, rule: "file that must not be published" });
      continue;
    }
    findings.push(...scanText(file, file, { names }).map((finding) => ({ ...finding, line: 0 })));
    let content;
    try {
      content = await contentOf(path.join(root, file), read);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (content === null) continue;
    scanned += 1;
    const text = typeof content === "string" ? content : wholeText(content);
    if (text !== null) {
      findings.push(...scanText(file, text, { names }));
      continue;
    }
    if (isReviewed(file, content, reviewed)) out.write("release scan: binary, reviewed by name, only its plain text searched: " + file);
    else findings.push({ file, line: 0, rule: UNREAD });
    findings.push(...plainRules(file, content, names).map((rule) => ({ file, line: 0, rule })));
  }
  for (const finding of findings) out.write(finding.file + ":" + finding.line + "  " + finding.rule);
  out.write("release scan: " + scanned + " files, " + (findings.length === 0 ? "no findings" : findings.length + " findings"));
  return findings.length === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
