// A skill is the agent's procedure: one that names a tool the agent no longer
// holds sends it on a call that can only fail.

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { REMOVED_TOOL_PATTERNS } from "../../scripts/mcpCatalogue.mjs";

const skillsDir = path.resolve(import.meta.dirname, "../../skills");
const files = readdirSync(skillsDir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => path.join(entry.parentPath, entry.name));

const REMOVED = [
  ...REMOVED_TOOL_PATTERNS,
  // The file tools deepagents would build and the agent does not.
  /\b(write_file|edit_file)\b/,
  /`(ls|glob)`/,
];

describe("no skill names a removed tool", () => {
  it("scans every file of every skill, the generated references included", () => {
    const names = files.map((file) => path.relative(skillsDir, file));
    expect(names).toEqual(expect.arrayContaining(["watch-mode/SKILL.md", "mongodb-mcp-tools/references/write-tools.md", "mongodb-query-optimizer/SKILL.md"]));
  });

  it("finds none", () => {
    const named = files.flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .flatMap((line, index) => REMOVED.filter((pattern) => pattern.test(line)).map((pattern) => `${path.relative(skillsDir, file)}:${index + 1} ${line.match(pattern)![0]}`)),
    );
    expect(named).toEqual([]);
  });
});
