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

// skills/mongodb-mcp-tools (SKILL.md and its references) is generated from
// mcp-tools.catalogue.json by scripts/generate-mcp-tools-skill.mjs. These tests
// fail when the skill and the catalogue disagree: a tool missing from the skill,
// a tool the catalogue does not have, a changed class, an example that uses an
// argument the tool does not take, or any byte the generator would not write.

import { AIMessage, ToolMessage } from "@langchain/core/messages";
import { readFileSync, readdirSync } from "node:fs";

import { DATA_STAGES, GATED_WRITE_TOOLS, enveloped, OBSERVATION_STAGES, REMOVAL_TOOLS, SHAPING_STAGES, canonicalWriteTool, findOperationViolation, scopeWrite, type WriteScope } from "@mongodbot/agent";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  compareSkillToCatalogue,
  renderToolsSkill,
  toolsInSkill,
} from "../../scripts/mcpToolsSkill.mjs";
import { CATALOGUE_ADAPTATIONS } from "../../scripts/vendoredSkillAdaptations.mjs";
import type { Catalogue } from "../../scripts/mcpCatalogue.mjs";

const agentDir = new URL("../../", import.meta.url);
const catalogue: Catalogue = JSON.parse(readFileSync(new URL("mcp-tools.catalogue.json", agentDir), "utf8"));
const skillDir = new URL("skills/mongodb-mcp-tools/", agentDir);
const onDisk = Object.fromEntries(
  readdirSync(skillDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = `${entry.parentPath}/${entry.name}`.slice(new URL(skillDir).pathname.length).replace(/^\//, "");
      return [file, readFileSync(new URL(file, skillDir), "utf8")];
    }),
);
const skillMd = onDisk["SKILL.md"] ?? "";
const entriesOf = (files: Record<string, string>) => `${files["references/read-tools.md"] ?? ""}\n${files["references/write-tools.md"] ?? ""}`;
const skillText = entriesOf(onDisk);
const listed = catalogue.tools;
const refusedByPolicy = (name: string) => entryOf(skillText, name).includes("propose_write refuses it");

function entryOf(text: string, name: string): string {
  const start = text.indexOf(`\n### ${name}\n`);
  expect(start, name).toBeGreaterThan(-1);
  const ends = [text.indexOf("\n### ", start + 1), text.indexOf("\n# ", start + 1)].filter((index) => index !== -1);
  return text.slice(start, ends.length === 0 ? undefined : Math.min(...ends));
}

function without(text: string, name: string): string {
  const start = text.indexOf(`\n### ${name}\n`);
  expect(start, name).toBeGreaterThan(-1);
  const next = text.indexOf("\n### ", start + 1);
  return text.slice(0, start) + (next === -1 ? "\n" : text.slice(next));
}

describe("the mongodb-mcp-tools skill", () => {
  it("is exactly the files the generator writes from the catalogue", () => {
    expect(onDisk).toEqual(renderToolsSkill(catalogue));
    expect(Object.keys(onDisk).sort()).toEqual(["SKILL.md", "references/read-tools.md", "references/write-tools.md"]);
  });

  // Deep Agents docs, "Write effective skills": a SKILL.md body under 5,000 tokens and 500 lines, detail in supporting files.
  it("keeps SKILL.md within the documented body budget and each reference within one read_file result", () => {
    expect(Buffer.byteLength(skillMd) / 4).toBeLessThan(5000);
    expect(skillMd.split("\n").length).toBeLessThan(500);
    for (const file of ["references/read-tools.md", "references/write-tools.md"]) {
      const text = onDisk[file] ?? "";
      expect(text.length + 8 * text.split("\n").length, file).toBeLessThan(19_000);
    }
  });

  it("says in SKILL.md what each reference holds, when to read it and how to read it whole", () => {
    expect(skillMd).toMatch(/`references\/read-tools\.md`[^\n]*Read it before calling a read tool you are unsure of/);
    expect(skillMd).toMatch(/`references\/write-tools\.md`[^\n]*Read it before proposing a change with `propose_write`/);
    expect(skillMd).toContain("`limit` 1000");
    expect(skillMd).toContain("A write tool is never called directly.");
  });

  it("never tells the model to leave out the instance size a new cluster needs, by a recorded replacement in the tool's description", () => {
    const created = entryOf(skillText, "atlas-create-cluster");
    expect(created).not.toMatch(/omit instance size/i);
    expect(Object.keys(CATALOGUE_ADAPTATIONS)).toContain("atlas-create-cluster");
    for (const [name, changes] of Object.entries(CATALOGUE_ADAPTATIONS)) {
      for (const { upstream, ours } of changes) {
        expect(listed.find((tool) => tool.name === name)?.description, name).toContain(upstream);
        expect(entryOf(skillText, name), name).toContain(ours);
      }
    }
  });

  it("says that a stream processor which breaks the pipeline rules can still be stopped", () => {
    expect(entryOf(skillText, "atlas-streams-manage")).toContain("`stop-processor` also stops one that breaks them");
  });

  it("indexes every listed tool in SKILL.md under its class", () => {
    const section = (title: string) => skillMd.split(`\n## ${title}\n`)[1]?.split("\n## ")[0] ?? "";
    for (const tool of listed) {
      const [own, other] = tool.class === "read" ? ["Read tools", "Write tools"] : ["Write tools", "Read tools"];
      expect(section(own), tool.name).toContain(`\`${tool.name}\``);
      expect(section(other), tool.name).not.toContain(`\`${tool.name}\``);
    }
  });

  it("states the rule every write tool shares once, and marks each destructive one", () => {
    const writes = onDisk["references/write-tools.md"] ?? "";
    expect(writes.match(/applies only to the watched project, cluster and database/g)).toHaveLength(1);
    expect(Object.values(onDisk).join("\n").match(/any other target is refused/g)).toHaveLength(1);
    for (const tool of listed.filter((item) => item.class === "write")) {
      const marked = entryOf(skillText, tool.name).includes("- Risks: Destructive.");
      expect(marked, tool.name).toBe(tool.annotations?.destructiveHint === true);
    }
  });

  it("has the frontmatter the skill loader needs, with the directory's name", () => {
    const [, front = ""] = skillMd.match(/^---\n([\s\S]*?)\n---\n/) ?? [];
    const meta = parse(front) as Record<string, unknown>;
    expect(Object.keys(meta).sort()).toEqual(["description", "name"]);
    expect(meta.name).toBe("mongodb-mcp-tools");
    expect(String(meta.description).length).toBeGreaterThan(40);
    expect(String(meta.description).length).toBeLessThanOrEqual(1024);
  });

  it("has one entry for every tool of the catalogue the agent holds or proposes, and no other", () => {
    const entries = toolsInSkill(skillText);
    expect(catalogue.counts.total).toBe(catalogue.tools.length);
    expect(entries).toHaveLength(catalogue.counts.total);
    expect(entries.filter((entry) => entry.class === "read")).toHaveLength(catalogue.counts.read);
    expect(entries.filter((entry) => entry.class === "write")).toHaveLength(catalogue.counts.write);
    expect(entries.map((entry) => entry.name).sort()).toEqual(listed.map((tool) => tool.name).sort());
    expect(compareSkillToCatalogue(skillText, catalogue)).toEqual({ missing: [], extra: [], wrongClass: [] });
  });

  it("gives every entry its purpose and class, and every tool the agent can use its arguments, risks and example", () => {
    for (const tool of listed) {
      const entry = entryOf(skillText, tool.name);
      for (const label of refusedByPolicy(tool.name) ? ["Call:", "Purpose:", "Class:"] : ["Purpose:", "Arguments:", "Class:", "Risks:", "Example:"]) {
        expect(entry, `${tool.name} ${label}`).toContain(`- ${label}`);
      }
      expect(entry, tool.name).toContain(`- Class: ${tool.class}`);
    }
  });

  it("tells the agent to propose every write tool the policy takes with propose_write, and no read tool", () => {
    for (const tool of listed.filter((item) => !refusedByPolicy(item.name))) {
      const entry = entryOf(skillText, tool.name);
      if (tool.class === "write") {
        expect(entry, tool.name).toContain("propose with propose_write");
        expect(entry, tool.name).toContain("propose_write({");
      } else {
        expect(entry, tool.name).not.toContain("propose with propose_write");
      }
    }
  });

  it("calls a read tool by its agent-side name and uses only arguments the catalogue lists", () => {
    for (const tool of listed.filter((item) => !refusedByPolicy(item.name))) {
      const entry = entryOf(skillText, tool.name);
      const example = entry.match(/- Example: `(.+)`$/m)?.[1] ?? "";
      const body = example.match(/^[a-z_]+\((\{.*\})\)$/)?.[1];
      expect(body, `${tool.name} example: ${example}`).toBeDefined();
      const call = JSON.parse(body ?? "{}") as Record<string, unknown>;
      // A proposal carries the arguments as JSON text.
      const given = tool.class === "write" ? (JSON.parse(String(call["arguments"])) as Record<string, unknown>) : call;
      for (const key of Object.keys(given)) {
        expect(tool.arguments, `${tool.name} example argument ${key}`).toContain(key);
      }
      if (tool.class === "write") expect(call["tool"]).toBe(tool.name);
    }
  });

  it("names the pipeline stages the operation policy allows, so the aggregate advice cannot drift from it", () => {
    const entry = entryOf(skillText, "aggregate");
    for (const stage of [...OBSERVATION_STAGES, ...SHAPING_STAGES, ...DATA_STAGES]) expect(entry, stage).toContain(stage);
    for (const words of ["owner's chat only", "every aggregate needs a `responseBytesLimit` of at most 65536", "at most 6 per run", "$match first", "a second time to count"]) expect(entry, words).toContain(words);
  });

  it("states what aggregate-db and the two cut lists give", () => {
    for (const words of ["$currentOp", "$queryStats", "$documents", "$changeStream", "$listLocalSessions", "`admin`", "clusterMonitor", "never a reading"]) {
      expect(entryOf(skillText, "aggregate-db"), words).toContain(words);
    }
    expect(entryOf(skillText, "atlas-list-projects")).toContain("watched project alone");
    expect(entryOf(skillText, "atlas-list-orgs")).toContain("`mongodb__atlas_list_projects` first");
  });

  it("states the bounds on find, executionStats and access list entries", () => {
    expect(entryOf(skillText, "find")).toContain("`responseBytesLimit` of at most 65536");
    for (const gone of ["262144", "131072"]) expect(Object.values(onDisk).join("\n")).not.toContain(gone);
    for (const name of ["find", "aggregate"]) expect(entryOf(skillText, name), name).toContain('"responseBytesLimit":65536');
    for (const words of ["executionStats", "owner's chat only", "at `queryPlanner` first", "only when the question is about speed", "at most 3 per run"]) {
      expect(entryOf(skillText, "explain"), words).toContain(words);
    }
    for (const words of ["/16", "/48", "2000::/3"]) expect(entryOf(skillText, "atlas-create-access-list"), words).toContain(words);
  });

  it("states what the gate refuses before a bulk write or a measured explain", () => {
    for (const name of ["delete-many", "update-many"]) expect(entryOf(skillText, name), name).toContain("An empty or missing filter is refused");
    for (const words of ["refused until", "in this same run", "at or under 100,000 documents", "Do not run `mongodb__count` with no query", "$collStats", "`mongodb__collection_storage_size`"]) {
      expect(entryOf(skillText, "explain"), words).toContain(words);
    }
  });

  const answered = (name: string, id: string, args: object, structuredContent: object) => [
    new AIMessage({ content: "", tool_calls: [{ id, name, args: args as Record<string, unknown> }] }),
    new ToolMessage({ content: enveloped(new ToolMessage({ content: JSON.stringify({ content: [{ type: "text", text: "read" }], isError: false, structuredContent }), name, tool_call_id: id })), name, tool_call_id: id }),
  ];
  const smallCollectionReads = (database: string, collection: string) => [
    ...answered("mongodb__collection_indexes", "i", { database, collection }, { classicIndexes: [{ name: "_id_", key: { _id: 1 } }], searchIndexes: [] }),
    ...answered("mongodb__aggregate", "m", { database, collection, pipeline: [{ $collStats: { count: {} } }], responseBytesLimit: 65536 }, { documents: [{ ns: `${database}.${collection}`, count: 3 }], count: 1, appliedLimits: [] }),
  ];

  // mongodb-mcp-server's collection-schema answers `source`: "sample", "validator" or "merged".
  it("calls a collection schema sampled unless it is the collection's whole validator", () => {
    const risks = entryOf(skillText, "collection-schema").match(/^- Risks: (.*)$/m)?.[1];
    expect(risks).toBe("Infers the schema from a sample, so rare shapes may be missing: say it is sampled, unless the answer's `source` says validator. With merged, some fields still come from the sample.");
  });

  it("says in the count entry what the policy asks before it counts every document", () => {
    const risks = entryOf(skillText, "count").match(/^- Risks: (.*)$/m)?.[1] ?? "";
    for (const words of ["every document", "mongodb__collection_indexes", '[{"$collStats":{"count":{}}}]', "100,000 documents", "metadata count"]) expect(risks, words).toContain(words);
    expect(risks).not.toContain("so on a big collection with no index it can be slow");
  });

  // The placeholders the examples use stand for the watched target.
  it.each([["the owner's chat", true], ["a watch run", false]])("gives only read examples the operation policy accepts in %s", (_label, fromOwnerChat) => {
    const target = { projectId: "<projectId>", clusterName: "<cluster>", databaseName: "<db>" };
    const refused = listed.filter((tool) => tool.class === "read").flatMap((tool) => {
      const example = entryOf(skillText, tool.name).match(/- Example: `([a-z_]+)\((\{.*\})\)`$/m);
      expect(example, tool.name).not.toBeNull();
      // The organization list is read after a project list of the same run named the watched project's organization.
      const projects = new ToolMessage({ content: JSON.stringify({ structuredContent: { projects: [{ id: "<projectId>", orgId: "<orgId>" }] } }), name: "mongodb__atlas_list_projects", tool_call_id: "p" });
      // A count with no query reads every document, so it runs after the reads the entry's risks name show a small collection.
      const reads = tool.name === "count" ? smallCollectionReads(target.databaseName, "<coll>") : [];
      const violation = findOperationViolation({ target, toolCall: { id: "c", name: example![1]!, args: JSON.parse(example![2]!) }, fromOwnerChat, messages: [projects, ...reads] });
      return violation === undefined ? [] : [violation.reason];
    });
    expect(refused).toEqual([]);
  });

  it("offers each removal with an example the gate accepts from the owner's chat and refuses from a watch run", () => {
    const section = skillMd.split("\n## Removals\n")[1] ?? "";
    expect(section).toContain("in their own chat message");
    const examples = [...section.matchAll(/`propose_write\((\{.*\})\)`/g)].map((match) => JSON.parse(match[1]!) as { tool: string; arguments: string });
    expect(examples.map((example) => example.tool).sort()).toEqual(Object.keys(REMOVAL_TOOLS).sort());
    const target = { projectId: "<projectId>", clusterName: "<cluster>", databaseName: "<db>" };
    for (const example of examples) {
      expect(scopeWrite({ target, scratchDatabases: [] }, canonicalWriteTool(example.tool)!, JSON.parse(example.arguments) as Record<string, unknown>)).not.toHaveProperty("reason");
      const call = { id: "c", name: "propose_write", args: example };
      expect(findOperationViolation({ target, toolCall: call, fromOwnerChat: true })).toBeUndefined();
      expect(findOperationViolation({ target, toolCall: call })?.reason).toContain("own chat");
    }
  });

  it("goes red when one tool is removed from the skill", () => {
    const removed = without(skillText, "find");
    expect(removed).not.toBe(skillText);
    expect(removed).not.toBe(entriesOf(renderToolsSkill(catalogue)));
    expect(toolsInSkill(removed)).toHaveLength(listed.length - 1);
    expect(compareSkillToCatalogue(removed, catalogue).missing).toEqual(["find"]);
  });

  it("goes red for a write tool removed, a tool the catalogue lacks, and a changed class", () => {
    expect(compareSkillToCatalogue(without(skillText, "drop-database"), catalogue).missing).toEqual(["drop-database"]);

    const smaller: Catalogue = {
      ...catalogue,
      counts: { total: 43, read: 23, write: 20 },
      tools: catalogue.tools.filter((tool) => tool.name !== "count"),
    };
    expect(compareSkillToCatalogue(skillText, smaller).extra).toEqual(["count"]);

    const reclassed: Catalogue = {
      ...catalogue,
      tools: catalogue.tools.map((tool) => (tool.name === "find" ? { ...tool, class: "write" as const } : tool)),
    };
    expect(compareSkillToCatalogue(skillText, reclassed).wrongClass).toEqual(["find"]);
  });

  it("is rewritten by the generator when the catalogue gains a tool", () => {
    const grown: Catalogue = {
      ...catalogue,
      counts: { total: 45, read: 25, write: 20 },
      tools: [
        ...catalogue.tools,
        {
          name: "zz-new-reader",
          class: "read",
          description: "A new read tool.",
          schemaHash: "0".repeat(64),
          arguments: ["database"],
          annotations: { readOnlyHint: true, destructiveHint: false },
        },
      ],
    };
    const rendered = entriesOf(renderToolsSkill(grown));
    expect(toolsInSkill(rendered).map((entry) => entry.name)).toContain("zz-new-reader");
    expect(compareSkillToCatalogue(skillText, grown).missing).toEqual(["zz-new-reader"]);
  });
});

describe("the write reference offers only proposals the gate accepts", () => {
  // The placeholders the examples use stand for the watched target.
  const scope: WriteScope = { target: { projectId: "<projectId>", clusterName: "<cluster>", databaseName: "<db>" }, scratchDatabases: [] };
  const writes = listed.filter((tool) => tool.class === "write");
  const exampleOf = (name: string) => {
    const body = entryOf(skillText, name).match(/- Example: `propose_write\((\{.*\})\)`$/m)?.[1];
    if (body === undefined) return undefined;
    const call = JSON.parse(body) as { tool: string; arguments: string; expectedEffect: string };
    return { ...call, arguments: JSON.parse(call.arguments) as Record<string, unknown> };
  };
  const verdict = (name: string, args: Record<string, unknown>) => {
    const tool = canonicalWriteTool(name);
    expect(tool, name).toBeDefined();
    const scoped = scopeWrite(scope, tool!, args);
    return "reason" in scoped ? scoped.reason : "accepted";
  };

  it("gives only examples the write policy accepts as written", () => {
    const refused = writes.flatMap((tool) => {
      const example = exampleOf(tool.name);
      if (example === undefined) return [];
      const answer = verdict(example.tool, example.arguments);
      return answer === "accepted" ? [] : [answer];
    });
    expect(refused).toEqual([]);
  });

  it("offers a proposal for every write tool, and says the spending and creating ones are off until the owner switches them on", () => {
    expect(writes.filter((tool) => exampleOf(tool.name) === undefined).map((tool) => tool.name)).toEqual([]);
    expect(skillMd).not.toContain("propose_write refuses these");
    const gated = writes.filter((tool) => GATED_WRITE_TOOLS.has(tool.name));
    expect(gated).toHaveLength(9);
    for (const tool of gated) {
      const entry = entryOf(skillText, tool.name);
      expect(entry, tool.name).toContain("Off unless the owner has set `_gatedWrites.");
      expect(entry, tool.name).toContain("own chat message");
      expect(entry, tool.name).toContain("never run live by us");
    }
    for (const tool of writes.filter((tool) => !GATED_WRITE_TOOLS.has(tool.name))) expect(entryOf(skillText, tool.name), tool.name).not.toContain("_gatedWrites");
  });

  it("shows a database user with every argument it needs, and never a password to give", () => {
    const example = exampleOf("atlas-create-db-user")!;
    expect(Object.keys(example.arguments).sort()).toEqual(["clusters", "projectId", "roles", "username"]);
    expect(entryOf(skillText, "atlas-create-db-user").match(/^- Arguments: (.*)$/m)?.[1]).not.toContain("password");
    for (const tool of writes) expect(Object.keys(exampleOf(tool.name)?.arguments ?? {}), tool.name).not.toContain("password");
    expect(verdict("atlas-create-db-user", { ...example.arguments, password: "x" })).toMatch(/password may not be proposed/);
  });

  it("states the role and address limits the policy holds", () => {
    const user = exampleOf("atlas-create-db-user")!.arguments;
    const role = (roleName: string, databaseName: string) => verdict("atlas-create-db-user", { ...user, roles: [{ roleName, databaseName }] });
    expect(entryOf(skillText, "atlas-create-db-user")).toContain("`read` or `readWrite`");
    expect(role("readWrite", "<db>")).toBe("accepted");
    expect(role("dbAdmin", "<db>")).not.toBe("accepted");
    expect(role("read", "admin")).not.toBe("accepted");

    const block = (cidr: string) => verdict("atlas-create-access-list", { cidrBlocks: [cidr] });
    expect(entryOf(skillText, "atlas-create-access-list")).toContain("broader than /16");
    expect(block("203.0.0.0/16")).toBe("accepted");
    expect(block("203.0.0.0/15")).not.toBe("accepted");
    expect(verdict("atlas-create-access-list", { ipAddresses: ["0.0.0.0"] })).not.toBe("accepted");
  });
});
