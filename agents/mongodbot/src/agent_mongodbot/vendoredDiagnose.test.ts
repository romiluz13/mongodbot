/**
 * Copyright 2026 MongoDB, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// mongodb-diagnose is vendored unchanged at commit ca545e5 with its
// MIT notice, as the reference copy `watch-mode` adapts. It is kept outside the
// skills folder, so the agent does not load it.
// `fixtures/mongodb-diagnose-ca545e5.git-blobs` lists the git blob id of every
// file of that commit's skill folder, of the six gateway files that hold the
// rules, of docs/design.md and of its LICENSE (`git ls-tree -r ca545e5`), so the
// check needs no clone. A blob id is the SHA-1 of the content with git's header:
// equal ids mean equal bytes.
// When a clone of mongodb-diagnose sits beside this repository, the manifest and
// every byte are also checked against the commit itself.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const PIN = "ca545e5e3445fa31481e1b13866ef854be456080";
const PLUGIN_PATH = "plugins/mongodb-diagnose";
const SKILL_PATH = `${PLUGIN_PATH}/skills/mongodb-diagnose`;
// The files the rules in `watch-mode` are taken from.
const GATEWAY_FILES = ["explain", "referee", "score", "shapes", "slowlog", "survey"].map((name) => `gateway/${name}.py`);
const vendored = path.resolve(import.meta.dirname, "../../reference/mongodb-diagnose");
const upstream = path.resolve(import.meta.dirname, "../../../../../mongodb-diagnose");

const manifest = new Map(
  readFileSync(path.join(import.meta.dirname, "fixtures/mongodb-diagnose-ca545e5.git-blobs"), "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const [blob, file] = line.split("  ") as [string, string];
      return [file, blob] as const;
    }),
);

const gitBlobId = (content: Buffer) =>
  createHash("sha1")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");

function filesUnder(directory: string, prefix = ""): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesUnder(path.join(directory, entry.name), `${prefix}${entry.name}/`)
      : [`${prefix}${entry.name}`],
  );
}

const git = (...args: string[]) =>
  execFileSync("git", ["-C", upstream, ...args], { maxBuffer: 64 * 1024 * 1024 });

const upstreamHasPin = (() => {
  try {
    return existsSync(upstream) && git("cat-file", "-t", PIN).toString().trim() === "commit";
  } catch {
    return false;
  }
})();

describe("the vendored mongodb-diagnose skill", () => {
  it("holds exactly the skill, the rules, the design and the LICENSE of commit ca545e5", () => {
    expect(filesUnder(vendored).sort()).toEqual([...manifest.keys()].sort());
    expect([...manifest.keys()]).toEqual(expect.arrayContaining(["SKILL.md", "docs/design.md", "LICENSE", ...GATEWAY_FILES]));
  });

  it("is byte-identical to commit ca545e5", () => {
    for (const [file, blob] of manifest) {
      expect(gitBlobId(readFileSync(path.join(vendored, file))), file).toBe(blob);
    }
  });

  it("keeps the MIT notice", () => {
    const license = readFileSync(path.join(vendored, "LICENSE"), "utf8");

    expect(license).toMatch(/^MIT License\n/);
    expect(license).toContain("Copyright (c) 2026 romiluz13");
    expect(license).toContain("Permission is hereby granted, free of charge");
  });

  it("is recorded in VENDORED.md with where it came from, at the commit watch-mode names", () => {
    const record = readFileSync(path.resolve(import.meta.dirname, "../../skills/VENDORED.md"), "utf8");
    for (const fact of ["https://github.com/romiluz13/mongodb-diagnose", SKILL_PATH, PIN, "../reference/mongodb-diagnose/", "Licence: MIT"]) {
      expect(record, fact).toContain(fact);
    }
    const watchMode = readFileSync(path.resolve(import.meta.dirname, "../../skills/watch-mode/SKILL.md"), "utf8");
    expect(watchMode).toContain(`commit ${PIN.slice(0, 7)})`);
  });

  it.skipIf(!upstreamHasPin)("matches the commit in the local clone, byte for byte", () => {
    const vendoredAs = (file: string) => file.replace(`${SKILL_PATH}/`, "").replace(`${PLUGIN_PATH}/`, "");
    const listed = git("ls-tree", "-r", PIN, "--", "LICENSE", "docs/design.md", SKILL_PATH, ...GATEWAY_FILES.map((file) => `${PLUGIN_PATH}/${file}`))
      .toString()
      .trim()
      .split("\n")
      .map((line) => {
        const [meta, file] = line.split("\t") as [string, string];
        return { file, blob: meta.split(" ")[2]! };
      });
    expect(new Map(listed.map(({ file, blob }) => [vendoredAs(file), blob]))).toEqual(manifest);

    for (const { file } of listed) {
      expect(readFileSync(path.join(vendored, vendoredAs(file))).equals(git("show", `${PIN}:${file}`)), file).toBe(true);
    }
  });
});
