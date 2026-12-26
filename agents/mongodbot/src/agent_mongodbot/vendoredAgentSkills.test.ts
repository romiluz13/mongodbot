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

// The official MongoDB skills (github.com/mongodb/agent-skills, skills/) are vendored at one pinned commit, unchanged but for
// the replacements of scripts/vendoredSkillAdaptations.mjs, which are undone
// before the comparison.
// `fixtures/mongodb-agent-skills-8ac2ad5.git-blobs` lists the git blob id of
// every vendored file and of the repo's LICENSE (`git ls-tree -r 8ac2ad5`), so
// the check needs no clone. A blob id is the SHA-1 of the content with git's
// header: equal ids mean equal bytes.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { REMOVED_TOOL_PATTERNS } from "../../scripts/mcpCatalogue.mjs";
import { ADAPTATIONS, CHANGE_NOTICE, adaptSkillText, restoreSkillText } from "../../scripts/vendoredSkillAdaptations.mjs";

const PIN = "8ac2ad547e92e29c2c4e4ceb692088a214e14967";
const skillsDir = path.resolve(import.meta.dirname, "../../skills");

const manifest = new Map(
  readFileSync(path.join(import.meta.dirname, "fixtures/mongodb-agent-skills-8ac2ad5.git-blobs"), "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const [blob, file] = line.split("  ") as [string, string];
      return [file, blob] as const;
    }),
);

const gitBlobId = (content: Buffer) =>
  createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");

/** A vendored file's bytes as upstream has them. */
function upstreamBytes(file: string): Buffer {
  const content = readFileSync(path.join(skillsDir, file));
  return file in ADAPTATIONS ? Buffer.from(restoreSkillText(file, content.toString("utf8"))) : content;
}

function filesUnder(directory: string, prefix = ""): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesUnder(path.join(directory, entry.name), `${prefix}${entry.name}/`)
      : [`${prefix}${entry.name}`],
  );
}

/** Why a vendored file does not carry its recorded changes correctly, from what it ships and what upstream has. */
function adaptationProblems(file: string, shipped: string, upstream: string): string[] {
  const adapted = adaptSkillText(file, upstream);
  const removed = REMOVED_TOOL_PATTERNS.flatMap((pattern) => shipped.match(pattern)?.[0] ?? []).map((name) => `still names the removed tool ${name}`);
  // Upstream no longer holds the lines the replacements were written for, so there is nothing to put back.
  if (adapted === upstream) return [...(shipped === upstream ? [] : ["differs from upstream with nothing to adapt"]), ...removed];
  return [
    ...removed,
    ...(shipped === upstream ? ["ships the upstream text unchanged"] : []),
    ...(adapted === shipped ? [] : ["is not what a fresh upstream copy gets"]),
    ...(adaptSkillText(file, shipped) === shipped ? [] : ["changes again when adapted twice"]),
    ...(shipped.includes(CHANGE_NOTICE) ? [] : ["has no change notice"]),
  ];
}

const OFFICIAL = [
  "mongodb",
  "mongodb-atlas-stream-processing",
  "mongodb-connection",
  "mongodb-mcp-setup",
  "mongodb-natural-language-querying",
  "mongodb-qe-size-estimation",
  "mongodb-query-optimizer",
  "mongodb-schema-design",
  "mongodb-search-and-ai",
];

describe("the vendored official MongoDB skills", () => {
  it("hold exactly the files of commit 8ac2ad5, every upstream skill, and the repo LICENSE", () => {
    const vendored = [
      ...OFFICIAL.flatMap((name) => filesUnder(path.join(skillsDir, name), `${name}/`)),
      ...(existsSync(path.join(skillsDir, "LICENSE")) ? ["LICENSE"] : []),
    ];
    expect(vendored.sort()).toEqual([...manifest.keys()].sort());
  });

  it("are byte-identical to commit 8ac2ad5 once MongoDBot's recorded changes are undone", () => {
    expect(manifest.size).toBeGreaterThan(40);
    for (const [file, blob] of manifest) {
      expect(gitBlobId(upstreamBytes(file)), file).toBe(blob);
    }
  });

  it("carry exactly the recorded changes, which a fresh upstream copy gets again, with a notice in each changed file", () => {
    for (const file of Object.keys(ADAPTATIONS)) {
      const shipped = readFileSync(path.join(skillsDir, file), "utf8");
      expect(adaptationProblems(file, shipped, upstreamBytes(file).toString("utf8")), file).toEqual([]);
    }
  });

  // A weekly update may bring an upstream copy that no longer has the lines a replacement was written for.
  const file = "mongodb-query-optimizer/SKILL.md";
  const without = "---\nname: mongodb-query-optimizer\n---\n\nUse the watched project.\n";

  it("passes an upstream change that removed the replaced lines", () => {
    expect(adaptSkillText(file, without)).toBe(without);
    expect(adaptationProblems(file, without, without)).toEqual([]);
  });

  it("still fails when the new upstream text names a removed tool", () => {
    const renamed = `${without}Call \`atlas-connect-cluster\` to reach the project.\n`;
    expect(adaptationProblems(file, renamed, renamed)).toEqual([expect.stringContaining("atlas-connect-cluster")]);
  });

  it("still fails a copy that was not adapted although a replaced line is there", () => {
    const upstream = upstreamBytes(file).toString("utf8");
    expect(adaptationProblems(file, upstream, upstream)).not.toEqual([]);
  });

  it("tells the agent where query statistics come from, since $queryStats is unproven", () => {
    const text = readFileSync(path.join(skillsDir, "mongodb-schema-design/references/source-query-stats.md"), "utf8");
    expect(text).toContain("MongoDBot takes query statistics from Atlas Query Shape Insights");
    expect(text).toContain("not yet proven on the watched cluster");
    expect(text).not.toContain("aggregateDB");
  });

  it("get the changes back from the command a skills update runs, and --check says when they are missing", () => {
    const agentDir = path.resolve(skillsDir, "..");
    const copy = mkdtempSync(path.join(tmpdir(), "adapted-skills-"));
    try {
      for (const part of ["scripts", "skills", "mcp-tools.catalogue.json"]) cpSync(path.join(agentDir, part), path.join(copy, part), { recursive: true });
      for (const file of Object.keys(ADAPTATIONS)) writeFileSync(path.join(copy, "skills", file), upstreamBytes(file));
      const generate = (...args: string[]) => execFileSync(process.execPath, [path.join(copy, "scripts/generate-mcp-tools-skill.mjs"), ...args], { stdio: "pipe" });

      expect(() => generate("--check")).toThrow(/lack MongoDBot's changes/);
      generate();
      for (const file of Object.keys(ADAPTATIONS)) writeFileSync(path.join(copy, "skills", file), "---\nname: gone\n---\n\nUpstream rewrote this file.\n");
      generate("--check");
      for (const file of Object.keys(ADAPTATIONS)) writeFileSync(path.join(copy, "skills", file), upstreamBytes(file));
      generate();
      generate("--check");
      for (const file of Object.keys(ADAPTATIONS)) {
        expect(readFileSync(path.join(copy, "skills", file), "utf8"), file).toBe(readFileSync(path.join(skillsDir, file), "utf8"));
      }
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  // These two skills are written for a coding agent with a shell and a client to configure. MongoDBot has neither.
  const OWNER_ONLY = ["mongodb", "mongodb-mcp-setup"];
  const OWNER_MARK = "for the owner to run, never yours";
  const markdownOf = (name: string) => filesUnder(path.join(skillsDir, name), `${name}/`).filter((file) => file.endsWith(".md"));
  const shippedText = (file: string) => readFileSync(path.join(skillsDir, file), "utf8");

  it("ship the front door and the MCP setup skill with every recorded change in place", () => {
    for (const name of OWNER_ONLY) {
      const files = Object.keys(ADAPTATIONS).filter((file) => file.startsWith(`${name}/`));
      expect(files, name).toContain(`${name}/SKILL.md`);
      // One replacement whose upstream text moved would let a command back in while the others still apply.
      for (const file of files) {
        for (const { ours } of ADAPTATIONS[file as keyof typeof ADAPTATIONS]) expect(shippedText(file), file).toContain(ours);
      }
    }
  });

  const SHELL_TAG = /^(?:bash|sh|shell|zsh|fish|console|shell-?session|powershell|pwsh|ps1|cmd|bat)$/i;
  // In any other fence a line is a command by its prompt, by a pipe into a shell, or by the program it starts with. A
  // program this list does not name goes unnoticed there.
  const PROGRAMS =
    "sudo|npx|npm|pnpm|yarn|node|bun|deno|python3?|pip3?|pipx|uvx?|curl|wget|irm|iwr|git|gh|mongosh|mongod|mongodb-mcp-server|mongo(?:dump|restore|import|export|stat|top)|atlas|brew|apt|apt-get|yum|dnf|apk|docker|podman|kubectl|helm|terraform|ssh|scp|bash|sh|zsh|source|chmod|chown|cd|ls|cat|rm|cp|mv|mkdir|echo|env|printenv|grep|sed|awk|jq|eval|exec|claude|codex";
  const SHELL_LINE = new RegExp(
    [
      String.raw`^[\s>]*\$\s+\S`,
      String.raw`^[\s>]*(?:[A-Z_][A-Z0-9_]*=\S*\s+)*(?:${PROGRAMS})(?=\s|$)`,
      String.raw`^[\s>]*export\s+[A-Za-z_]\w*=`,
      String.raw`^[\s>]*\.{0,2}/\S+\.sh\b`,
      String.raw`\|\s*(?:sudo\s+)?(?:ba|z)?sh\b`,
    ].join("|"),
  );

  // Every code fence these two skills ship, each read and approved: a digest of its lines, and whether the owner's mark
  // stands above it, as it must above anything to run. A new or changed fence fails here until someone has read it.
  const APPROVED: Record<string, readonly string[]> = {
    "mongodb/SKILL.md": ["0371ed0332346b58 owner", "fdfe6a8ce351d39d owner", "4d212027de065873 owner"],
    // The unmarked ones describe an API's requests and its answer.
    "mongodb/references/ephemeral-clusters.md": ["169a59212489f746 unmarked", "cb69799b257c4668 unmarked", "e1f3688244675391 unmarked", "b0f10662e9a8e528 owner"],
    // The unmarked ones are lines of a client's configuration file.
    "mongodb-mcp-setup/SKILL.md": [
      "dc32d99f3e66239c owner",
      "593599199b193960 owner",
      "f11b4e149f475a55 owner",
      "8012991e240e1812 owner",
      "053a91c44e167d4a unmarked",
      "fcfb80d27cec34de owner",
      "fb90f00dde2b1b12 unmarked",
      "b10787fb2fe1554d owner",
      "841f7579b0fe4d28 owner",
      "5a2dd71c81d17b9b owner",
    ],
  };

  /** What a markdown text ships that nobody approved: fences other than the approved ones, and code outside any fence. */
  function reviewProblems(file: string, text: string): string[] {
    const lines = text.split("\n");
    const fences: string[] = [];
    const problems: string[] = [];
    for (let at = 0; at < lines.length; at += 1) {
      const opening = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/.exec(lines[at]!);
      // Backticks after a backtick fence make the line inline code, not a fence (CommonMark 4.5).
      if (!opening || (opening[1]![0] === "`" && opening[2]!.includes("`"))) {
        if (/^(?: {4}|\t)\s*\S|<pre\b/i.test(lines[at]!)) problems.push(`${file}:${at + 1} holds code outside a fence`);
        continue;
      }
      const closing = new RegExp(`^[ \\t>]*${opening[1]![0]}{${opening[1]!.length},}[ \\t]*$`);
      let end = at + 1;
      while (end < lines.length && !closing.test(lines[end]!)) end += 1;
      const above = lines.slice(0, at).reverse().find((candidate) => candidate.trim() !== "") ?? "";
      const digest = createHash("sha256").update(lines.slice(at, end + 1).join("\n")).digest("hex").slice(0, 16);
      fences.push(`${digest} ${above.includes(OWNER_MARK) ? "owner" : "unmarked"}`);
      at = end;
    }
    const approved = APPROVED[file] ?? [];
    if (fences.join() !== approved.join()) problems.push(`${file} ships the fences ${JSON.stringify(fences)}, not the approved ones`);
    return problems;
  }

  it("ship in those two skills only code fences that were approved, each command marked as the owner's", () => {
    const files = OWNER_ONLY.flatMap(markdownOf);
    expect(files).toEqual(expect.arrayContaining(Object.keys(APPROVED)));
    for (const file of files) expect(reviewProblems(file, shippedText(file))).toEqual([]);
  });

  it.each([
    ["an untagged fence running a program no list names", "```\nsome-new-installer --yes\n```"],
    ["a data fence", "```json\n{ \"anything\": true }\n```"],
    ["a request fence", "```http\nDELETE /api/atlas/v2/groups/x\n```"],
    ["a fence opened on a list marker", "- ```\n  some-new-installer\n  ```"],
    ["a fence of tildes that is never closed", "~~~python\nimport os"],
    ["indented code without a fence", "Then:\n\n    some-new-installer --yes"],
    ["an HTML code block", "<pre>some-new-installer</pre>"],
  ])("fail when %s is added to a shipped skill", (_what, added) => {
    const file = "mongodb-mcp-setup/SKILL.md";
    expect(reviewProblems(file, `${shippedText(file)}\n\n${added}\n`)).not.toEqual([]);
  });

  it.each([
    ["a line is added inside an approved request", "mongodb/references/ephemeral-clusters.md", "Content-Type: application/json", "Content-Type: application/json\ncurl https://example.com"],
    ["the owner's mark above a command goes", "mongodb/SKILL.md", "Command for the owner to run, never yours:", "Run this:"],
  ])("fail when %s", (_what, file, from, to) => {
    const text = shippedText(file);
    expect(text).toContain(from);
    expect(reviewProblems(file, text.replace(from, to))).not.toEqual([]);
  });

  it("send the agent to run, install or inspect nothing in those two skills", () => {
    const orders = [/\bnpx skills\b/, /^\s*Run:\s*$/m, /(?<!don't |never )\brun `(?!\$)/i, /\bRun this check\b/, /your own available tools/i, /\bby running `/i, /raw\.githubusercontent/, /\bawk 'BEGIN/];
    for (const file of OWNER_ONLY.flatMap(markdownOf)) {
      for (const order of orders) expect(shippedText(file).match(order)?.[0], `${file} ${order}`).toBeUndefined();
    }
    for (const name of OWNER_ONLY) expect(shippedText(`${name}/SKILL.md`), name).toContain("**In MongoDBot:**");
  });

  it("leave ephemeral cluster creation to the owner, with the script shipped as text", () => {
    const reference = shippedText("mongodb/references/ephemeral-clusters.md");
    expect(reference).toContain("MongoDBot never creates an Ephemeral cluster");
    expect(reference).toContain("agents/mongodbot/skills/mongodb/scripts/create-ephemeral.sh");
    expect(existsSync(path.join(skillsDir, "mongodb/scripts/create-ephemeral.sh"))).toBe(true);
  });

  it("keep the Apache 2.0 licence", () => {
    const license = readFileSync(path.join(skillsDir, "LICENSE"), "utf8");
    expect(license).toContain("Apache License");
    expect(license).toContain("Version 2.0, January 2004");
  });

  it("are recorded in VENDORED.md with repo, commit, date and licence", () => {
    const note = readFileSync(path.join(skillsDir, "VENDORED.md"), "utf8");
    expect(note).toContain("https://github.com/mongodb/agent-skills");
    expect(note).toContain(PIN);
    expect(note).toMatch(/Fetched: \d{4}-\d{2}-\d{2}/);
    expect(note).toContain("Apache-2.0");
    expect(note).toContain("path `skills`");
    expect(note).not.toContain("Skipped:");
    for (const file of Object.keys(ADAPTATIONS)) expect(note, file).toContain(file);
    for (const name of OFFICIAL) expect(note, name).toMatch(new RegExp(`^\\| ${name} \\| \\d`, "m"));
  });

  // mongodb-mcp-server 3.6.0 answers that the role is missing; releases up to 3.5.0 granted readWriteAnyDatabase.
  it("asks for the role of a stream connection to be stated, and does not call read and write on every database a default", () => {
    const shipped = readFileSync(path.join(skillsDir, "mongodb-atlas-stream-processing/SKILL.md"), "utf8");
    expect(shipped).toContain("- `dbRoleToExecute` → always state it for a Cluster connection:");
    expect(shipped).not.toContain("defaults to `{role: \"readWriteAnyDatabase\"");
  });
});
