// Writes skills/mongodb-mcp-tools (SKILL.md and its references) from mcp-tools.catalogue.json, and puts MongoDBot's
// changes back into the vendored skills (vendoredSkillAdaptations.mjs):
//
//   node scripts/generate-mcp-tools-skill.mjs [--check]
//
// No network, no credentials. --check writes nothing and exits 1 when a file on
// disk is not what this would write.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { renderToolsSkill } from "./mcpToolsSkill.mjs";
import { applyAdaptations, pendingAdaptations } from "./vendoredSkillAdaptations.mjs";

const agentDir = new URL("../", import.meta.url);
const skillDir = new URL("skills/mongodb-mcp-tools/", agentDir);
const skillsPath = fileURLToPath(new URL("skills/", agentDir));
const catalogue = JSON.parse(readFileSync(new URL("mcp-tools.catalogue.json", agentDir), "utf8"));
const files = Object.entries(renderToolsSkill(catalogue));

if (process.argv.includes("--check")) {
  const stale = files.filter(([file, text]) => {
    const target = new URL(file, skillDir);
    return !existsSync(target) || readFileSync(target, "utf8") !== text;
  });
  const unadapted = pendingAdaptations(skillsPath).map(({ file }) => file);
  if (unadapted.length > 0) {
    console.error(`vendored skills lack MongoDBot's changes (${unadapted.join(", ")}): run node scripts/generate-mcp-tools-skill.mjs`);
    process.exit(1);
  }
  if (stale.length > 0) {
    console.error(`skills/mongodb-mcp-tools is out of date (${stale.map(([file]) => file).join(", ")}): run node scripts/generate-mcp-tools-skill.mjs`);
    process.exit(1);
  }
  console.log(`skills/mongodb-mcp-tools matches the catalogue (${catalogue.tools.length} tools, ${files.length} files)`);
} else {
  for (const [file, text] of files) {
    const target = new URL(file, skillDir);
    mkdirSync(new URL("./", target), { recursive: true });
    writeFileSync(target, text);
    console.log(`wrote skills/mongodb-mcp-tools/${file} (${text.length} characters)`);
  }
  for (const file of applyAdaptations(skillsPath)) console.log(`changed vendored skills/${file}`);
}
