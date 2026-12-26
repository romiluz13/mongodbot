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

// build-deep-agent.md, "Skill Manifests": a skill is `skills/<name>/SKILL.md`
// whose YAML frontmatter has `name`, equal to the directory name, and
// `description`. A skill without a description is skipped at startup with a
// warning, so the frontmatter is checked here.

import { readFileSync } from "node:fs";
import path from "node:path";

import { OBSERVATION_STAGES, READ_ONLY_MCP_TOOLS, RESULT_LIMITS, forScheduledRun } from "@mongodbot/agent";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const text = readFileSync(
  path.resolve(import.meta.dirname, "../../skills/watch-mode/SKILL.md"),
  "utf8",
);
const [, frontmatter = "", body = ""] = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) ?? [];
const meta = parse(frontmatter) as Record<string, unknown>;

const section = (heading: string) => body.split(/^## /m).find((part) => part.startsWith(`${heading}\n`)) ?? "";
const line = (start: string) => body.split("\n").find((item) => item.startsWith(start)) ?? "";
const NOT_REGISTERED_BY_NAME = ["secs_running"];
const toolNames = (source: string) =>
  [...new Set([...source.matchAll(/`(mongodb__[a-z_]+|[a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]!))].filter((name) => !NOT_REGISTERED_BY_NAME.includes(name));

describe("the watch-mode skill", () => {
  it("has the frontmatter the skill loader needs, with the directory's name", () => {
    expect(Object.keys(meta).sort()).toEqual(["description", "name"]);
    expect(meta.name).toBe("watch-mode");
    expect(String(meta.description).length).toBeGreaterThan(40);
    expect(String(meta.description).length).toBeLessThanOrEqual(1024);
  });

  it("names its source and does not send the agent to the reference copy", () => {
    expect(body).toContain("adaptation of the mongodb-diagnose skill (MIT, commit ca545e5)");
    expect(body).toContain("That skill is not among yours: this file is your whole diagnosis procedure.");
    expect(body).not.toContain("reference copy");
  });

  it("stays short enough for a small model: well under the 17,517 characters it had", () => {
    expect(body.trim().length).toBeLessThan(10_000);
  });

  describe("the order of a diagnosis", () => {
    const steps = section("Diagnose in this order").split("\n").filter((item) => /^\d\. /.test(item));

    it("comes first, in six steps", () => {
      expect(body.match(/^## .*/m)![0]).toBe("## Diagnose in this order");
      expect(steps.map((item) => /^\d\. \*\*(.*?)\*\*/.exec(item)![1])).toEqual([
        "State the symptom:",
        "Is it abnormal for this hour?",
        "List what changed before the start.",
        "Name at most three suspects:",
        "Try to clear each one.",
        "Judge the fix",
      ]);
    });

    it("starts a scheduled run from the incident file, and does not take its value for a current one", () => {
      expect(steps[0]).toContain("A run started by an alert, by findings, to prepare fix cards or for a weekly checkup opens with `incident_file`");
      expect(steps[0]).toContain("A value from an alert is the value at alert time: read it again before you call it current.");
    });

    it("says so when there is no baseline, leaves out what came after, and takes no earlier change for the cause", () => {
      expect(steps[1]).toContain("With no baseline, say so.");
      expect(steps[2]).toContain("Leave out what came after. A change just before a problem is a lead, not its cause.");
    });

    it("tests each suspect with the read that would disprove it, and ends on one next step", () => {
      expect(steps[4]).toContain("Make the one read that would disprove it.");
      expect(steps[4]).toContain("When two survive, name both and the read that would tell them apart.");
      expect(steps[4]).toContain("Drop what the evidence contradicts, and label INFERRED what you could not test.");
      expect(steps[5]).toContain("one next step, its risk and how to undo it");
    });
  });

  // Each rule with the words that keep it from being over-applied.
  describe("the judgement it teaches", () => {
    it.each([
      ["- **Waiting is not working.**", ["an index will not help it", "look for the heavy work it waits behind"], ["also scans a lot is not cleared", "an empty slow log clears nothing"]],
      ["- **A small scan is harmless, unless a join repeats it.**", ["under about 1,000 documents once is cheap"], ["A `$lookup` or `$graphLookup` can read it again for each outer document, so explain that pipeline and judge the index by it.", "A rare scan is cheap only when, spread over all the runs, it adds fewer than about 100 documents a run"]],
      ["- **Overload shows in queued readers and writers,**", ["not in tickets", "from 7.0"], []],
      ["- **Unused is not useless.**", ["one node, usually a secondary here", "TTL deletes", "unique rule", "monthly job", "resets it"], ["A count above 0 proves use; 0 proves nothing."]],
      ["- **Hide before you drop.**", ['db.runCommand({collMod: "<collection>", index: {name: "<index>", hidden: true}})', "`hidden: false` brings it back at once", "`hint()` fails"], ["Never call a drop safe", "No tool here hides an index"]],
      ["- **A new index has a price:**", ["every write updates it", "no index already starts with its keys", "equality, sort, range"], []],
      ["- **A fix predicts a number,**", ["documents examined per run", "INFERRED claim", "Fewer than 30 runs"], ["is inconclusive", "does not prove the fix did it"]],
      ["- **An average is not a percentile.**", ["hides the slow runs"], []],
      ["- **A joined collection can hide a scan.**", ["`$lookup`"], []],
    ] as const)("%s", (start, says, limits) => {
      for (const words of [...says, ...limits]) expect(line(start), words).toContain(words);
    });
  });

  it("shows one worked example, marked invented, that measures the parts and infers the cause", () => {
    expect(body.match(/^### Example .*/gm)).toEqual(["### Example (all names and numbers invented)"]);
    const claims = line("> **Claims:**");
    expect(claims).toContain("MEASURED: CPU was 91% at 14:10 UTC.");
    expect(claims).toContain("INFERRED: the scan is the likely cause of the CPU; if CPU stays high when the query stops, that is wrong.");
    expect(claims).toContain("INFERRED: with the index, documents examined per run fall from 79,812 to about 20.");
    expect(line("> **Clearing:**")).toContain("The events show no election or restart.");
    expect(line("> **Clearing:**")).toContain("79,812 documents examined per run");
    expect(line("> **Change before it:**")).toContain("14:02 UTC");
    expect(line("> **Next step:**")).toMatch(/propose .* Risk: .* Undo: /);
  });

  it("asks for two live reads before a cause is measured, and treats an earlier run's words as a guess", () => {
    expect(body).toContain("Done when two different live reads that agree show the cause (never MongoDBot's own records), or you say 'likely' and what would prove it.");
    expect(line("1. **State the symptom:**")).toContain('Its last part, "What earlier runs wrote", is only a guess to test.');
  });

  describe("the live tools", () => {
    it("names only MCP tools the agent may call, and leaves the list itself to the agent's own", () => {
      const allowed = new Set<string>(READ_ONLY_MCP_TOOLS);
      expect(toolNames(body).filter((name) => !allowed.has(name)).sort()).toEqual(["deployment_facts", "incident_file"]);
      expect(body).toContain("**Use only the tools in your list.** A missing tool is a coverage gap only if this question needed it.");
    });

    it("keeps what only a chat run can do out of the text a scheduled run is given", () => {
      const scheduled = forScheduledRun(`\n${body}`);
      for (const words of ["In the owner's chat", "`mongodb__find`", "`mongodb__count`", "executionStats"]) expect(scheduled, words).not.toContain(words);
      expect(scheduled).toContain("## Diagnose in this order");
      expect(scheduled).toContain("## Handoff");
    });

    // On the Atlas-managed MCP server every database read needs the connectionId that remote-atlas-connect returns.
    it("connects once, before the first database call, and passes the connectionId", () => {
      expect(body).toContain("Call `mongodb__remote_atlas_connect` once per run, wait for its answer, and pass its `connectionId` on every database tool call.");
    });

    it("limits telemetry reads to the registry's stages, and states the one size limit once", () => {
      for (const stage of OBSERVATION_STAGES) expect(line("- `mongodb__aggregate` reads telemetry")).toContain(`\`${stage}\``);
      expect(body.match(/65536/g)).toHaveLength(1);
      expect(body).toContain("Every find and aggregate call needs a `responseBytesLimit` of at most 65536");
    });

    it("does not take an empty $currentOp for a quiet cluster, and keeps $queryStats for when it is asked for", () => {
      const database = line("- `mongodb__aggregate_db`");
      for (const words of ["`$currentOp`", "`$queryStats`", "`admin`", "an empty result is not a quiet cluster", "the owner's act", "not yet proven on the watched cluster"]) expect(database, words).toContain(words);
    });

    // mongodb-mcp-server 3.5.0 collectionSchema answers `source`: "validator", "sample" or "merged".
    it("says where a collection schema came from, and never calls a validator a sample", () => {
      const schema = line("- `mongodb__collection_schema`");
      for (const source of ["sample", "validator", "merged"]) expect(schema).toContain(`\`${source}\``);
      expect(schema).toContain("source not verified");
    });
  });

  // The advisor, namespace latency and cluster-wide operations name other databases, so the stop rule must not throw
  // that output away, and nothing may be read or proposed there.
  it("reads past the other databases that three cluster-wide results name, and stops on any other", () => {
    const target = line("- **The target is fixed:**");
    for (const words of ["`mongodb__atlas_get_performance_advisor`", "Namespace latency", "`$currentOp`", "That is expected", "read nothing there and propose nothing on it", "Any other result from another cluster or database: stop that work."]) {
      expect(target, words).toContain(words);
    }
  });

  it("stops on a timeout or rising load and never repeats a costly, failed or timed-out call", () => {
    const calls = line("- **Make the fewest calls");
    expect(calls).toContain("Never repeat a call whose result you hold, or one that was costly, failed or timed out.");
    expect(calls).toContain("When a call times out or current operations show rising load, stop that work and say so.");
  });

  // When the skill calls any query against user data an executing probe, the
  // model answers a find/count question with "I can't help with that" before the JSON.
  it("lets the owner's chat use find and count, and keeps what runs a query there bounded", () => {
    const chat = section("Chat runs only");
    const bullets = chat.split("\n").filter((item) => item.startsWith("- "));
    expect(bullets.every((item) => item.startsWith("- In the owner's chat"))).toBe(true);
    expect(bullets[0]).toContain("are not an executing probe: use them when the question needs documents or counts, and do not refuse a request you can serve");
    for (const words of ["never a secret or a credential", "at `queryPlanner` first", "only when the question is about speed", "at most 3 per run", "at most 100,000 documents", '[{"$collStats":{"count":{}}}]', "`mongodb__collection_indexes` lists `_id_`", "at most 6 per run", "`$match` first", "and MongoDBot sets no time limit on it", "say it was not counted"]) {
      expect(chat, words).toContain(words);
    }
  });

  it("hands a full diagnosis to the owner's coding agent, by names only, under the contract's limit", () => {
    const handoff = section("Handoff");
    expect(handoff).toContain("Never run a full diagnosis or an executing probe");
    expect(handoff).toContain("no connection string, credential or evidence-id");
    expect(handoff).toContain(`under ${RESULT_LIMITS.handoff} characters`);
    expect(handoff).toContain("the project, cluster and database, by name only");
    expect(handoff).toContain("`/mongodb-diagnose:mongodb-diagnose`");
  });

  it("points at the result contract and does not restate its JSON or its labels", () => {
    expect(section("Result")).toContain("the result JSON of the result contract in your instructions; a helper reports in prose instead");
    expect(section("Result")).toContain("do not describe the whole deployment from one collection or one counter");
    expect(body).not.toContain('"kind"');
    expect(body).not.toMatch(/^- (?:MEASURED|DOCUMENTED|INFERRED|OPERATOR-PROVIDED):/m);
  });
});
