// `pnpm trace:mongodbot`: runs every trace case and the offline gates, prints one line per case, and exits 1
// if anything failed. What is simulated is named in the header and again next to every Telegram message.
import { readFileSync } from "node:fs";

import { WRITE_CAPABLE_TOOLS } from "./agentRun.mjs";
import { CASES, observedCalls, runCase } from "./cases.mjs";
import { node10Binary, runNode10Checks } from "./node10.mjs";
import { atlasRuntimeFiles, scanSource } from "./sourceScan.mjs";

const out = (line = "") => process.stdout.write(`${line}\n`);
const indent = (text) => text.split("\n").map((line) => `      | ${line}`).join("\n");
let failures = 0;
let skipped = 0;

out("MongoDBot end-to-end fixture trace");
out("==================================");
out("SIMULATED: the model (a scripted model), Atlas (Admin API and the MCP tools), the knowledge base's HTTP endpoint,");
out("           Agent Engine (invokeStream and execution reads, over a fake https.request) and Telegram (getUpdates,");
out("           getMe and sendMessage).");
out("REAL:      functions/*.js and lib/* of the Atlas app (evaluated in vm with a fake context), and the MongoDBot");
out("           deep agent from @mongodbot/agent (operation policy, evidence ledger, result validator) run on the");
out("           Agent Engine SDK's LangGraphBaseAgent, with search_knowledge served by core's real tool wrapper.");
out("ASSUMED until live probe P1: the platform exposes the agent's final response text as the execution `result`.");
out("");
out("Cases");

const messages = [];
let observedMcp = 0;
let observedAtlas = 0;
for (const item of CASES) {
  try {
    const { outcome, w } = await runCase(item);
    const seen = observedCalls(w);
    observedMcp += seen.mcpCalls.length;
    observedAtlas += seen.atlasLog.length;
    out(`PASS  ${item.id.padEnd(24)} ${outcome}`);
    w.telegram.sent.forEach((message) => messages.push({ id: item.id, text: message.text }));
  } catch (err) {
    failures += 1;
    out(`FAIL  ${item.id.padEnd(24)} ${String(err.message).split("\n")[0]}`);
  }
}

out("");
out("Gates");
const files = atlasRuntimeFiles();
const found = files.flatMap((file) => scanSource(readFileSync(file, "utf8"), file));
const planted = ['const a = Math["floor"](1.5);', "const M = Math;\nM.floor(1.5);"].every((sample) => scanSource(sample, "planted.js").length === 1);
if (found.length === 0 && planted) out(`PASS  source-scan            ${files.length} atlas-app runtime files, 0 unsupported-API findings; planted Math["floor"] and an aliased M.floor are both caught`);
else {
  failures += 1;
  out(`FAIL  source-scan            ${found.length} findings${planted ? "" : ", planted samples not caught"}`);
  found.forEach((finding) => out(`      ${finding.file}:${finding.line} ${finding.rule} ${finding.detail}`));
}

if (node10Binary() === null) {
  skipped += 1;
  out("SKIP  node-10.18.1           no Node 10.18.1 binary: --check, package load and vm evaluation did not run");
} else {
  const node10 = runNode10Checks();
  if (node10.problems.length === 0) {
    out(`PASS  node-10.18.1           ${node10.version}: --check on ${node10.checkedFiles} files; ${Object.keys(node10.report.packages).length} assembled packages load; ${Object.keys(node10.report.functions).length} functions evaluate in vm; dead-man ran (${node10.report.runs.deadman}), gate's first tick ran (${node10.report.runs.gate})`);
  } else {
    failures += 1;
    out("FAIL  node-10.18.1");
    node10.problems.forEach((problem) => out(`      ${problem}`));
  }
}

out("");
out(`No-write contract: a case passes only if each of its agent runs had all ${WRITE_CAPABLE_TOOLS.length} write tools of the MCP catalogue registered in the fake MCP, and no write reached it, the fake Atlas or the fake sandbox. Across all ${CASES.length} cases the simulated agent made ${observedMcp} MCP call(s) that ran and the simulated Atlas saw ${observedAtlas} Admin API request(s).`);
out("");
out("Telegram messages the owner would have received (simulated Telegram, one block per message)");
for (const message of messages) {
  out(`--- case ${message.id}`);
  out(indent(message.text));
}
out("");
out(failures === 0 ? `RESULT: ${CASES.length} cases passed${skipped ? `, ${skipped} gate skipped` : ""}. Model, Atlas, Agent Engine and Telegram were simulated.` : `RESULT: ${failures} failure(s). Model, Atlas, Agent Engine and Telegram were simulated.`);
process.exit(failures === 0 ? 0 : 1);
