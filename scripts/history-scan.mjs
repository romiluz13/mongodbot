#!/usr/bin/env node
// Holds what a push of the whole repository would publish, its commits, files and branch and tag names, to the release
// scan's rules. The release scan reads only the current tree, so it passes a tree whose history still holds what was
// removed. Like it, this never prints what it found, only where. A file that is not text from end to end, an archive or
// compressed one included, is a finding unless a person has reviewed it by name.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { NAME_HASHES, REVIEWED, UNREAD, isReviewed, plainRules, scanText, wholeText } from "./release-scan.mjs";

export { REVIEWED };

// The release scan's rule for files that are reported by name and never opened; history-scan.test.mjs holds the two together.
export const UNPUBLISHABLE = /(?:^|\/)(?:\.env[^/]*|secrets\.env|stamp-key|[^/]*\.(?:pem|key|out))$|(?:^|\/)secrets\//;

function reader(root, env) {
  // A push sends the original of a replaced object, so the scan reads originals too.
  return (args, input) => execFileSync("git", ["--no-replace-objects", "-C", root, ...args], { env, input, maxBuffer: 1024 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
}

function objects(git, ids) {
  if (ids.length === 0) return new Map();
  const output = git(["cat-file", "--batch"], ids.join("\n") + "\n");
  const found = new Map();
  for (let at = 0; at < output.length; ) {
    const end = output.indexOf(10, at);
    const [id, type, size] = output.toString("utf8", at, end).split(" ");
    if (size === undefined) throw new Error("git cannot read object " + id);
    found.set(id, { type, bytes: output.subarray(end + 1, end + 1 + Number(size)) });
    at = end + 2 + Number(size);
  }
  return found;
}

// A graft gives a commit other parents for local reads only: a push still sends the real ones.
function grafted(git) {
  // git resolves the path itself, so a GIT_GRAFT_FILE override is the file read here.
  const file = git(["rev-parse", "--path-format=absolute", "--git-path", "info/grafts"]).toString().replace(/\n$/, "");
  try {
    return readFileSync(file, "utf8").split("\n").some((line) => line.trim() !== "" && !line.startsWith("#"));
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function history(git) {
  if (git(["rev-parse", "--is-shallow-repository"]).toString().trim() === "true") throw new Error("the clone is shallow, so part of the history is missing");
  if (grafted(git)) throw new Error("a graft file (info/grafts or GIT_GRAFT_FILE) hides part of the history from git");
  // An id is 40 or 64 characters, by the repository's hash.
  const listed = git(["rev-list", "--all", "--objects"]).toString().split("\n").filter(Boolean).map((line) => {
    const [id, ...name] = line.split(" ");
    return [id, name.join(" ")];
  });
  const types = new Map(
    git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], listed.map(([id]) => id).join("\n") + "\n").toString().split("\n").filter(Boolean).map((line) => line.split(" ")),
  );
  const lost = listed.find(([id]) => types.get(id) === "missing");
  if (lost) throw new Error("git cannot read object " + lost[0]);
  const records = listed.map(([id]) => id).filter((id) => types.get(id) === "commit" || types.get(id) === "tag");
  const places = new Map();
  const place = (id, file) => places.set(id, (places.get(id) ?? new Set()).add(file));
  // rev-list names each blob once, while one blob may have been committed under several names.
  for (const commit of records.filter((id) => types.get(id) === "commit")) {
    for (const entry of git(["ls-tree", "-r", "-z", "--full-tree", commit]).toString().split("\0").filter(Boolean)) {
      const tab = entry.indexOf("\t");
      const [, type, id] = entry.slice(0, tab).split(" ");
      if (type === "blob") place(id, entry.slice(tab + 1));
    }
  }
  for (const [id, file] of listed) if (types.get(id) === "blob" && !places.has(id)) place(id, file);
  const refs = git(["for-each-ref", "--format=%(objectname) %(refname)"]).toString().split("\n").filter(Boolean).map((line) => line.split(" "));
  const wanted = [...places].filter(([, files]) => [...files].some((file) => !UNPUBLISHABLE.test(file))).map(([id]) => id);
  return { places, refs, blobs: objects(git, wanted), commits: objects(git, records) };
}

// The people, names and words a commit or tag object publishes.
function partsOf(text) {
  const split = text.indexOf("\n\n");
  const header = split === -1 ? text : text.slice(0, split);
  const parts = [...header.matchAll(/^(author|committer|tagger) (.*) \d+ [+-]\d{4}$/gm)].map(([, role, who]) => [role, who]);
  for (const [, name] of header.matchAll(/^tag (.*)$/gm)) parts.push(["tag name", name]);
  // A merge of a tag keeps the whole tag object in the commit's header, each further line indented by one space.
  for (const [, first, rest] of header.matchAll(/^mergetag (.*)((?:\n .*)*)/gm)) parts.push(...partsOf(first + rest.replaceAll("\n ", "\n")));
  if (split !== -1) parts.push(["message", text.slice(split + 2)]);
  return parts;
}

export async function main(argv, { out = { write: console.log }, err = { write: console.error }, names = NAME_HASHES, reviewed = REVIEWED, env = {} } = {}) {
  const at = argv.indexOf("--root");
  const root = path.resolve(at === -1 ? path.join(path.dirname(fileURLToPath(import.meta.url)), "..") : argv[at + 1]);
  const git = reader(root, { ...process.env, ...env });
  let places, refs, blobs, commits;
  try {
    ({ places, refs, blobs, commits } = history(git));
  } catch (error) {
    err.write("history scan: cannot read the whole history of " + root + ", so nothing was checked: " + String(error.stderr || error.message).trim().split("\n")[0]);
    return 2;
  }
  const rules = (file, text) => [...new Set(scanText(file, text, { names }).map((finding) => finding.rule))];
  let findings = 0;
  const report = (line) => {
    findings += 1;
    out.write(line);
  };

  let read = 0;
  let binary = 0;
  for (const [id, files] of places) {
    const bytes = blobs.get(id)?.bytes;
    const text = bytes ? wholeText(bytes) : null;
    if (bytes) {
      if (text === null) binary += 1;
      else read += 1;
    }
    for (const file of files) {
      const inName = rules(file, file);
      const shown = "blob " + id.slice(0, 12) + " " + (inName.length ? "(path withheld)" : file);
      for (const rule of inName) report(shown + ":0  " + rule);
      if (UNPUBLISHABLE.test(file)) report(shown + ":0  file that must not be published");
      else if (text !== null) for (const finding of scanText(file, text, { names })) report(shown + ":" + finding.line + "  " + finding.rule);
      else {
        if (isReviewed(file, bytes, reviewed)) out.write("history scan: binary, reviewed by name, only its plain text searched: " + shown);
        else report(shown + ":binary  " + UNREAD);
        for (const rule of plainRules(file, bytes, names)) report(shown + ":binary  " + rule);
      }
    }
  }

  for (const [id, ref] of refs) {
    const kind = ref.startsWith("refs/heads/") ? "branch" : ref.startsWith("refs/tags/") ? "tag" : "other";
    for (const rule of rules("ref", ref)) report("ref " + id.slice(0, 12) + " " + kind + " name  " + rule);
  }

  const authors = new Map();
  for (const [id, { type, bytes }] of commits) {
    for (const [role, value] of partsOf(bytes.toString("utf8"))) {
      const found = rules(type, value);
      if (role === "author") authors.set(value, found.length > 0);
      for (const rule of found) report(type + " " + id.slice(0, 12) + " " + role + "  " + rule);
    }
  }

  const total = [...commits.values()].filter((record) => record.type === "commit").length;
  out.write("history scan: " + authors.size + " author identities, " + [...authors.values()].filter(Boolean).length + " of them with findings");
  out.write("history scan: " + total + " commits, " + read + " blobs read, " + binary + " binary, " + (findings === 0 ? "no findings" : findings + " findings"));
  return findings === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
