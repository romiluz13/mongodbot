import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

// The plugin folders under plugins/ leave the front-door `mongodb` skill out; skills/ holds every one.
const SKILLS_PATH = "skills/";
const short = (commit) => commit.slice(0, 7);
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function rewriteVendored(md, { oldCommit, newCommit, date, subject, fetched, versions }) {
  let out = md.replace(/^- Commit: .*$/m, `- Commit: ${newCommit} (${date}, "${subject}")`).replace(/^- Fetched: .*$/m, `- Fetched: ${fetched}`);
  out = out.replaceAll(short(oldCommit), short(newCommit));
  for (const [name, version] of Object.entries(versions)) {
    out = out.replace(new RegExp(`^\\| ${escape(name)} \\| [^|]* \\|$`, "m"), `| ${name} | ${version} |`);
  }
  return out;
}

// The test pins the commit and the manifest file name, and checks a "Fetched: 2026-12-0N" date that would fail from the tenth.
export function rewriteSkillsTest(ts, oldCommit, newCommit) {
  return ts
    .replaceAll(oldCommit, newCommit)
    .replaceAll(short(oldCommit), short(newCommit))
    .replace(/\/Fetched: [^/]*\//, "/Fetched: \\d{4}-\\d{2}-\\d{2}/");
}

const versionOf = (skillMd) => /^\s+version:\s*"?([^"\n]+)"?\s*$/m.exec(skillMd)?.[1];

// agentDir is agents/mongodbot. exec runs a command (git) and returns {status, stdout, stderr}; cloneInto(commit) returns a
// checkout of that commit, so a test supplies a prepared folder.
export function createSkills({ agentDir, exec, cloneInto, now }) {
  const skillsDir = path.join(agentDir, "skills");
  const fixturesDir = path.join(agentDir, "src/agent_mongodbot/fixtures");
  const testFile = path.join(agentDir, "src/agent_mongodbot/vendoredAgentSkills.test.ts");
  const manifestName = () => readdirSync(fixturesDir).find((name) => /^mongodb-agent-skills-[0-9a-f]+\.git-blobs$/.test(name));
  return {
    async read() {
      const match = /^- Commit: ([0-9a-f]{40})/m.exec(readFileSync(path.join(skillsDir, "VENDORED.md"), "utf8"));
      if (!match) throw new Error("skills/VENDORED.md has no Commit line");
      return { commit: match[1] };
    },
    async apply({ commit, date, subject }) {
      const oldCommit = (await this.read()).commit;
      const oldManifest = manifestName();
      if (!oldManifest) throw new Error("no mongodb-agent-skills manifest in " + fixturesDir);
      const names = [...new Set(readFileSync(path.join(fixturesDir, oldManifest), "utf8").trim().split("\n").map((line) => line.split("  ")[1]).filter((file) => file.includes("/")).map((file) => file.split("/")[0]))];
      const checkout = await cloneInto(commit);
      const upstream = readdirSync(path.join(checkout, SKILLS_PATH), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(path.join(checkout, SKILLS_PATH, entry.name, "SKILL.md")))
        .map((entry) => entry.name);
      const failed = [
        ...upstream.filter((name) => !names.includes(name)).map((name) => "added " + name),
        ...names.filter((name) => !upstream.includes(name)).map((name) => "removed " + name),
      ];
      if (failed.length) return { ok: false, failed, reason: "held: review changed skill folders" };
      for (const name of names) {
        const from = path.join(checkout, SKILLS_PATH, name);
        rmSync(path.join(skillsDir, name), { recursive: true, force: true });
        cpSync(from, path.join(skillsDir, name), { recursive: true });
      }
      cpSync(path.join(checkout, "LICENSE"), path.join(skillsDir, "LICENSE"));
      const listed = await exec("git", ["-C", checkout, "ls-tree", "-r", commit]);
      if (listed.status !== 0) throw new Error("git ls-tree failed: " + String(listed.stderr).trim());
      const wanted = new Set(names);
      const lines = [];
      for (const line of listed.stdout.trim().split("\n")) {
        const match = /^\d+ blob ([0-9a-f]{40})\t(.+)$/.exec(line);
        if (!match) continue;
        if (match[2] === "LICENSE") lines.push(`${match[1]}  LICENSE`);
        else if (match[2].startsWith(SKILLS_PATH) && wanted.has(match[2].slice(SKILLS_PATH.length).split("/")[0])) lines.push(`${match[1]}  ${match[2].slice(SKILLS_PATH.length)}`);
      }
      lines.sort((a, b) => (a.split("  ")[1] < b.split("  ")[1] ? -1 : 1));
      rmSync(path.join(fixturesDir, oldManifest));
      writeFileSync(path.join(fixturesDir, `mongodb-agent-skills-${short(commit)}.git-blobs`), lines.join("\n") + "\n");
      const versions = {};
      for (const name of names) versions[name] = versionOf(readFileSync(path.join(skillsDir, name, "SKILL.md"), "utf8")) ?? "unknown";
      const vendored = path.join(skillsDir, "VENDORED.md");
      writeFileSync(vendored, rewriteVendored(readFileSync(vendored, "utf8"), { oldCommit, newCommit: commit, date, subject, fetched: now().toISOString().slice(0, 10), versions }));
      writeFileSync(testFile, rewriteSkillsTest(readFileSync(testFile, "utf8"), oldCommit, commit));
    },
  };
}
