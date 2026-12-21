import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { renameSync, rmSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { scratchDir } from "./testSupport.mjs";
import { createSkills, rewriteSkillsTest, rewriteVendored } from "./updateSkills.mjs";

const OLD = "967cbea1a51e6b9387304e1e88ebf57151207c70";
const NEW = "abcdef0123456789abcdef0123456789abcdef01";

const VENDORED = `# Vendored skills

- Commit: ${OLD} (2026-11-25T10:22:13-05:00, "feat: old")
- Fetched: 2026-12-02

| Skill | Version in its frontmatter |
|---|---|
| mongodb-connection | 1.1.0 |
| mongodb-schema-design | 1.1.0 |

\`fixtures/mongodb-agent-skills-967cbea.git-blobs\` (\`git ls-tree -r 967cbea\`)
`;

const TEST_TS = `const PIN = "${OLD}";
// fixtures/mongodb-agent-skills-967cbea.git-blobs
readFileSync(path.join(import.meta.dirname, "fixtures/mongodb-agent-skills-967cbea.git-blobs"), "utf8");
it("hold exactly the files of commit 967cbea", () => {});
expect(note).toMatch(/Fetched: 2026-12-0\\d/);
`;

const blobId = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");

test("rewriteVendored moves the commit, date, short sha and table versions", () => {
  const out = rewriteVendored(VENDORED, { oldCommit: OLD, newCommit: NEW, date: "2026-12-01T10:00:00Z", subject: "feat: new", fetched: "2026-12-09", versions: { "mongodb-connection": "1.2.0", "mongodb-schema-design": "1.1.0" } });
  assert.ok(out.includes(`- Commit: ${NEW} (2026-12-01T10:00:00Z, "feat: new")`));
  assert.ok(out.includes("- Fetched: 2026-12-09"));
  assert.ok(out.includes("| mongodb-connection | 1.2.0 |"));
  assert.ok(out.includes("mongodb-agent-skills-abcdef0.git-blobs"));
  assert.equal(out.includes("967cbea"), false);
});

test("rewriteSkillsTest moves the pin and file name and makes the fetched-date check date-agnostic", () => {
  const out = rewriteSkillsTest(TEST_TS, OLD, NEW);
  assert.ok(out.includes(`const PIN = "${NEW}"`));
  assert.equal(out.includes("967cbea"), false);
  assert.ok(out.includes("mongodb-agent-skills-abcdef0.git-blobs"));
  assert.ok(out.includes("/Fetched: \\d{4}-\\d{2}-\\d{2}/"));
});

test("skills.apply copies the same folders at the new commit, writes the manifest and renames the fixture", async () => {
  const root = scratchDir("skills-root-");
  const agent = path.join(root, "agents/mongodbot");
  const skillsDir = path.join(agent, "skills");
  const fixtures = path.join(agent, "src/agent_mongodbot/fixtures");
  mkdirSync(path.join(skillsDir, "mongodb-connection"), { recursive: true });
  mkdirSync(path.join(skillsDir, "mongodb-diagnose"), { recursive: true });
  mkdirSync(fixtures, { recursive: true });
  writeFileSync(path.join(skillsDir, "mongodb-connection/SKILL.md"), "old connection\n");
  writeFileSync(path.join(skillsDir, "mongodb-diagnose/SKILL.md"), "ours, never touched\n");
  writeFileSync(path.join(skillsDir, "LICENSE"), "old license\n");
  writeFileSync(path.join(skillsDir, "VENDORED.md"), VENDORED);
  writeFileSync(path.join(fixtures, "mongodb-agent-skills-967cbea.git-blobs"), `${blobId("old connection\n")}  mongodb-connection/SKILL.md\n${blobId("old license\n")}  LICENSE\n`);
  writeFileSync(path.join(fixtures, "mongodb-diagnose-44e1a54.git-blobs"), "unrelated\n");
  const testFile = path.join(agent, "src/agent_mongodbot/vendoredAgentSkills.test.ts");
  writeFileSync(testFile, TEST_TS);

  const clone = scratchDir("skills-clone-");
  mkdirSync(path.join(clone, "skills/mongodb-connection/references"), { recursive: true });
  mkdirSync(path.join(clone, "skills/mongodb-mcp-setup"), { recursive: true });
  writeFileSync(path.join(clone, "skills/mongodb-connection/SKILL.md"), '---\nmetadata:\n  version: "1.2.0"\n---\nnew connection\n');
  writeFileSync(path.join(clone, "skills/mongodb-connection/references/a.md"), "a\n");
  writeFileSync(path.join(clone, "skills/mongodb-mcp-setup/SKILL.md"), "never vendored\n");
  writeFileSync(path.join(clone, "LICENSE"), "new license\n");
  const lsTree = [
    `100644 blob ${blobId('---\nmetadata:\n  version: "1.2.0"\n---\nnew connection\n')}\tskills/mongodb-connection/SKILL.md`,
    `100644 blob ${blobId("a\n")}\tskills/mongodb-connection/references/a.md`,
    `100644 blob ${blobId("never vendored\n")}\tskills/mongodb-mcp-setup/SKILL.md`,
    `100644 blob ${blobId("new license\n")}\tLICENSE`,
  ].join("\n");
  const commands = [];
  const exec = async (cmd, args) => {
    commands.push([cmd, ...args].join(" "));
    if (args.includes("ls-tree")) return { status: 0, stdout: lsTree + "\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const skills = createSkills({ agentDir: agent, exec, cloneInto: async () => clone, now: () => new Date("2026-12-09T03:30:00Z") });
  assert.deepEqual(await skills.read(), { commit: OLD });

  const candidate = { commit: NEW, date: "2026-12-01", subject: "change" };
  assert.deepEqual((await skills.apply(candidate)).failed, ["added mongodb-mcp-setup"]);
  renameSync(path.join(clone, "skills/mongodb-connection"), path.join(clone, "original"));
  assert.deepEqual((await skills.apply(candidate)).failed, ["added mongodb-mcp-setup", "removed mongodb-connection"]);
  rmSync(path.join(clone, "skills/mongodb-mcp-setup"), { recursive: true });
  assert.deepEqual((await skills.apply(candidate)).failed, ["removed mongodb-connection"]);
  assert.deepEqual(await skills.read(), { commit: OLD });
  assert.equal(readFileSync(path.join(skillsDir, "mongodb-connection/SKILL.md"), "utf8"), "old connection\n");
  renameSync(path.join(clone, "original"), path.join(clone, "skills/mongodb-connection"));
  await skills.apply({ commit: NEW, date: "2026-12-01T10:00:00Z", subject: "feat: new" });

  assert.equal(readFileSync(path.join(skillsDir, "mongodb-connection/references/a.md"), "utf8"), "a\n");
  assert.equal(existsSync(path.join(skillsDir, "mongodb-mcp-setup")), false);
  assert.equal(readFileSync(path.join(skillsDir, "mongodb-diagnose/SKILL.md"), "utf8"), "ours, never touched\n");
  assert.equal(readFileSync(path.join(skillsDir, "LICENSE"), "utf8"), "new license\n");
  assert.deepEqual(readdirSync(fixtures).sort(), ["mongodb-agent-skills-abcdef0.git-blobs", "mongodb-diagnose-44e1a54.git-blobs"]);
  const manifest = readFileSync(path.join(fixtures, "mongodb-agent-skills-abcdef0.git-blobs"), "utf8").trim().split("\n");
  assert.deepEqual(manifest.map((line) => line.split("  ")[1]).sort(), ["LICENSE", "mongodb-connection/SKILL.md", "mongodb-connection/references/a.md"]);
  assert.ok(readFileSync(path.join(skillsDir, "VENDORED.md"), "utf8").includes("- Fetched: 2026-12-09"));
  assert.ok(readFileSync(path.join(skillsDir, "VENDORED.md"), "utf8").includes("| mongodb-connection | 1.2.0 |"));
  assert.ok(readFileSync(testFile, "utf8").includes(`const PIN = "${NEW}"`));
  assert.deepEqual(await skills.read(), { commit: NEW });
});
