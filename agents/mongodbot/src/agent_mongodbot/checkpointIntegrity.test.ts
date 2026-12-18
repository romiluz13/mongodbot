/**
 * Copyright 2026 MongoDB, Inc.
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

import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire, findPackageJSON, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { type RunnableConfig } from "@langchain/core/runnables";
import { type BaseCheckpointSaver, type CheckpointTuple, emptyCheckpoint, MemorySaver } from "@langchain/langgraph";
import {
  type AttemptContext, runWithAttemptContext, runWithExecutionContext,
} from "@mongodb-js/agent-engine-runner-shared";
import { createAgentEngineDeepAgent } from "@mongodb-js/agent-engine-sdk-langgraph";
import { assembleDeepAgent, buildMongoDBotAgentOptions, evidenceIdFor } from "@mongodbot/agent";
import { FilesystemBackend } from "deepagents";
import { tool } from "langchain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

const exec = promisify(execFile);
const container = "mongodbot-checkpoint-gate";
const localUri = "mongodb://127.0.0.1:27119/?directConnection=true";

type Writes = Parameters<BaseCheckpointSaver["putWrites"]>[1];
type MongoSaver = BaseCheckpointSaver & {
  setup(): Promise<void>;
  putWrites(config: RunnableConfig, writes: Writes, taskId: string, taskPath?: string): Promise<void>;
};
type MongoClient = {
  db(name: string): { command(command: { ping: 1 }): Promise<unknown> };
  close(): Promise<void>;
};

function packageFile(name: string, from = import.meta.url): string {
  const file = findPackageJSON(name, from);
  if (file === undefined) throw new Error(`Cannot resolve ${name} from ${from}`);
  return realpathSync(file);
}

const sdkManifest = packageFile("@mongodb-js/agent-engine-sdk-langgraph");

let dockerHost: string | undefined;
let ownsContainer = false;
let unavailable: string | undefined;
let client: MongoClient | undefined;

function docker(args: string[], timeout: number) {
  return exec("docker", dockerHost ? ["--host", dockerHost, ...args] : args, { timeout });
}

async function openMongo() {
  const externalUri = process.env.CHECKPOINT_MONGO_URI;
  if (externalUri) {
    // An already running Atlas Local: no container is created or removed here.
    const saver = packageFile("@langchain/langgraph-checkpoint-mongodb", sdkManifest);
    const { MongoClient } = createRequire(saver)("mongodb") as {
      MongoClient: new (uri: string, options: { serverSelectionTimeoutMS: number }) => MongoClient;
    };
    client = new MongoClient(externalUri, { serverSelectionTimeoutMS: 20_000 });
    await client.db("admin").command({ ping: 1 });
    return;
  }
  const configuredHost = process.env.DOCKER_CONTEXT ? undefined : process.env.DOCKER_HOST;
  const endpoint = configuredHost ??
    (await docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], 4_000)
      .catch(() => undefined))?.stdout.trim();
  if (!endpoint?.startsWith("unix://")) {
    unavailable = "A local Docker daemon is required for the loopback MongoDB fixture";
    return;
  }
  dockerHost = endpoint;
  if (!await docker(["info", "--format", "{{.ServerVersion}}"], 5_000).catch(() => undefined)) {
    unavailable = "Docker daemon is not running or is inaccessible";
    return;
  }
  await docker([
    "run", "-d", "--name", container, "-p", "127.0.0.1:27119:27017",
    "mongodb/mongodb-atlas-local:9.0.9",
  ], 60_000);
  ownsContainer = true;

  const saver = packageFile("@langchain/langgraph-checkpoint-mongodb", sdkManifest);
  const { MongoClient } = createRequire(saver)("mongodb") as {
    MongoClient: new (uri: string, options: { serverSelectionTimeoutMS: number }) => MongoClient;
  };
  client = new MongoClient(localUri, { serverSelectionTimeoutMS: 20_000 });
  await client.db("admin").command({ ping: 1 });
}

// A server that outlives one run (CHECKPOINT_MONGO_URI) would otherwise hand the next run this run's threads.
const runSuffix = process.env.CHECKPOINT_MONGO_URI ? `_${Date.now().toString(36)}` : "";

async function mongoSaver(baseName: string): Promise<MongoSaver> {
  const dbName = baseName + runSuffix;
  if (!client) throw new Error("MongoDB fixture was not started");
  const saver = packageFile("@langchain/langgraph-checkpoint-mongodb", sdkManifest);
  const entry = new URL("./dist/index.js", pathToFileURL(saver)).href;
  const { MongoDBSaver } = await import(entry) as {
    MongoDBSaver: new (options: { client: MongoClient; dbName: string }) => MongoSaver;
  };
  const store = new MongoDBSaver({ client, dbName });
  await store.setup();
  return store;
}

const scopes = [
  { name: "alpha", taskId: "z-task", taskPath: "00/alpha" },
  { name: "beta", taskId: "a-task", taskPath: "01/beta" },
] as const;

function toolResult(scope: typeof scopes[number]): ToolMessage {
  return new ToolMessage({
    id: `result-${scope.name}`,
    name: "observe",
    tool_call_id: scope.name,
    content: scope.name,
  });
}

async function readControlOrder(
  saver: BaseCheckpointSaver & { putWrites: MongoSaver["putWrites"] },
  mode: "forwarded" | "dropped",
  passPath = mode === "forwarded",
) {
  const config = await saver.put(
    { configurable: { thread_id: mode, checkpoint_ns: "sensitivity" } },
    emptyCheckpoint(),
    { source: "input", step: -1, parents: {} },
    {},
  );
  await Promise.all(scopes.map(async (scope) => {
    const writes: Writes = [["messages", [toolResult(scope)]]];
    await saver.putWrites(config, writes, scope.taskId, passPath ? scope.taskPath : undefined);
  }));
  const readBack = await saver.getTuple(config);
  return readBack?.pendingWrites?.map(([, , messages]) => {
    if (!Array.isArray(messages) || messages.length !== 1 || !ToolMessage.isInstance(messages[0])) {
      throw new Error("Expected one persisted ToolMessage per fixture write");
    }
    return String(messages[0].content);
  });
}

type Branch = "native" | "durable";
type Lane = "shipped" | "reference";
type Scope = typeof scopes[number];

const fixtureStart = "Collect both observations";
const fixtureProbe = "Report the retained observations in order";

function observations(messages: BaseMessage[]) {
  return messages.filter((message): message is ToolMessage =>
    ToolMessage.isInstance(message) &&
    scopes.some((scope) => message.tool_call_id === scope.name),
  ).map((message) => String(message.content));
}

class FixtureModel extends BaseChatModel {
  constructor(private readonly scope?: Scope) {
    super({});
  }

  _llmType() {
    return "checkpoint-fixture";
  }

  bindTools() {
    return this;
  }

  async _generate(messages: BaseMessage[]) {
    const last = messages.at(-1);
    const message = this.reply(messages, last);
    return { generations: [{ text: String(message.content), message }] };
  }

  private reply(messages: BaseMessage[], last: BaseMessage | undefined): AIMessage {
    if (this.scope) {
      if (last && ToolMessage.isInstance(last)) {
        return new AIMessage({ content: String(last.content) });
      }
      return new AIMessage({
        content: "",
        tool_calls: [{ id: `observe-${this.scope.name}`, name: "observe", args: {} }],
      });
    }

    if (last && HumanMessage.isInstance(last) && last.content === fixtureStart) {
      return new AIMessage({
        id: "parallel-delegation",
        content: "",
        tool_calls: scopes.map(({ name }) => ({
          id: name, name: "task", args: { description: `Observe ${name}`, subagent_type: name },
        })),
      });
    }
    return new AIMessage({ content: observations(messages).join(" > ") });
  }
}

function makeConversation() {
  const started = new Set<Scope["name"]>();
  let release: () => void = () => {};
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const subagents = scopes.map((scope) => ({
    name: scope.name,
    description: `Return the ${scope.name} observation`,
    systemPrompt: `Read the ${scope.name} fixture using observe`,
    model: new FixtureModel(scope),
    tools: [tool(async () => {
      started.add(scope.name);
      if (started.size === scopes.length) release();
      await ready;
      return scope.name;
    }, { name: "observe", description: "Read the in-process fixture", schema: z.object({}) })],
  }));

  return (checkpointer: BaseCheckpointSaver) =>
    createAgentEngineDeepAgent(new FixtureModel(), undefined, { checkpointer, subagents });
}

function messageView(messages: BaseMessage[]) {
  return messages.map((message) => ({
    type: message.getType(),
    content: message.content,
    ...(AIMessage.isInstance(message) && { calls: message.tool_calls }),
    ...(ToolMessage.isInstance(message) && { callId: message.tool_call_id }),
  }));
}

function writeMessages(writes: Writes | NonNullable<CheckpointTuple["pendingWrites"]>) {
  return writes.flatMap((write) => {
    const [channel, value] = write.length === 3 ? [write[1], write[2]] : write;
    if (channel !== "messages") return [];
    return Array.isArray(value) ? value : [value];
  });
}

async function pendingObservations(store: BaseCheckpointSaver, config: RunnableConfig) {
  for await (const checkpoint of store.list(config)) {
    const pending = observations(writeMessages(checkpoint.pendingWrites ?? []));
    if (pending.length === scopes.length) return pending;
  }
  return [];
}

type PutWrites = MongoSaver["putWrites"];
type PlatformSaver = BaseCheckpointSaver & {
  putWrites: PutWrites;
  deepAgentView(): PlatformSaver;
};
type PlatformConstructor = new (options: {
  native: BaseCheckpointSaver | null;
  scratch?: MemorySaver;
  clientFactory?: () => {
    finalizeStep: () => Promise<[]>;
    completeExecution: () => Promise<void>;
  };
}) => PlatformSaver;
type PlatformModule = { PlatformCheckpointer: PlatformConstructor };

async function loadCheckpointers() {
  const entry = import.meta.resolve("@mongodb-js/agent-engine-sdk-langgraph");
  const shippedUrl = new URL("./platform_checkpointer.js", entry);
  const referenceUrl = new URL(shippedUrl);
  referenceUrl.search = "checkpoint-integrity-reference=1";

  // Load a source copy that forwards taskPath wherever the shipped wrapper still drops it: its signature and
  // the native-branch and scratch-branch calls. A call that already forwards it is left as shipped (0.11.17
  // forwards on the durable branch and drops on the native one), so the reference differs from the shipped
  // wrapper only by what the shipped wrapper loses.
  const hook = registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== referenceUrl.href) return loaded;
      if (!loaded.source) throw new Error("Cannot read the shipped checkpoint wrapper");
      let source = typeof loaded.source === "string"
        ? loaded.source
        : Buffer.from(new Uint8Array(loaded.source as ArrayBuffer)).toString("utf8");
      for (const [drops, forwards] of [
        ["async putWrites(config, writes, taskId)", "async putWrites(config, writes, taskId, taskPath)"],
        ["this.requireNative().putWrites(config, writes, taskId);",
          "this.requireNative().putWrites(config, writes, taskId, taskPath);"],
        ["this.scratch.putWrites(this.durableConfig(config, attempt), writes, taskId);",
          "this.scratch.putWrites(this.durableConfig(config, attempt), writes, taskId, taskPath);"],
      ]) {
        if (source.split(forwards).length === 2) continue;
        if (source.split(drops).length !== 2) {
          throw new Error(`Checkpoint wrapper changed; recheck the forwarding reference: ${drops}`);
        }
        source = source.replace(drops, forwards);
      }
      return { ...loaded, source };
    },
  });
  try {
    const shipped = await import(/* @vite-ignore */ shippedUrl.href) as PlatformModule;
    const reference = await import(/* @vite-ignore */ referenceUrl.href) as PlatformModule;
    return {
      Shipped: shipped.PlatformCheckpointer,
      referencePutWrites: reference.PlatformCheckpointer.prototype.putWrites,
    };
  } finally {
    hook.deregister();
  }
}

function durableScope(executionId: string) {
  const attempt: AttemptContext = {
    $typeName: "mongodb.agentic.workflow.v1.AttemptContext",
    workflowIdentity: {
      $typeName: "mongodb.agentic.workflow.v1.WorkflowIdentity",
      executionId,
      sessionId: "fixture-session",
    },
    attemptId: "fixture-attempt",
    fencingToken: 1n,
    ownerId: "fixture",
    replayMode: false,
    heartbeatIntervalMs: 1_000n,
  };
  return <T>(action: () => Promise<T>) => runWithExecutionContext(
    { executionId, wrapper: null, oeUrl: "http://127.0.0.1:1" },
    () => runWithAttemptContext(attempt, action),
  );
}

async function checkpointLane(
  branch: Branch, lane: Lane, sample: number, { Shipped, referencePutWrites }: Awaited<ReturnType<typeof loadCheckpointers>>,
) {
  const dbName = `checkpoint_${lane}`;
  const native = branch === "native" ? await mongoSaver(dbName) : null;
  const scratch = branch === "durable" ? new MemorySaver() : undefined;
  const run = branch === "durable"
    ? durableScope(`fixture-${lane}-${sample}`)
    : <T>(action: () => T) => action();
  let acknowledged = 0;
  const open = (nativeSaver = native) => {
    const store = new Shipped({
      native: nativeSaver,
      scratch,
      clientFactory: () => ({
        finalizeStep: async () => { acknowledged++; return []; },
        completeExecution: async () => {},
      }),
    });
    if (lane === "reference") {
      store.putWrites = referencePutWrites;
      const makeView = store.deepAgentView.bind(store);
      store.deepAgentView = () => {
        const view = makeView();
        view.putWrites = referencePutWrites;
        return view;
      };
    }
    return store;
  };
  const reopen = async () => open(branch === "native" ? await mongoSaver(dbName) : null);
  return { open, reopen, run, acknowledged: () => acknowledged };
}

async function compareBranches(branch: Branch, sample: number) {
  const constructors = await loadCheckpointers();
  const shipped = await checkpointLane(branch, "shipped", sample, constructors);
  const reference = await checkpointLane(branch, "reference", sample, constructors);
  return reference.run(async () => {
    const inReference = AsyncLocalStorage.snapshot();
    return shipped.run(async () => {
      const config = { configurable: { thread_id: `conversation-${sample}`, checkpoint_ns: "" } };
      const graph = makeConversation();
      const writer = shipped.open();
      const other = reference.open().deepAgentView();
      const originalView = writer.deepAgentView.bind(writer);
      const batches = new Map<string, Map<string, string>>();
      const lossProbe = {
        ship: await readControlOrder(writer, "dropped", true),
        ref: await inReference(() => readControlOrder(other, "forwarded")),
      };

      // Mirror the first turn's exact checkpoint IDs and task IDs. Independent
      // first turns create different UUIDs, which also change fallback write order.
      writer.deepAgentView = () => {
        const view = originalView();
        const put = view.put.bind(view);
        const putWrites = view.putWrites.bind(view);
        view.put = async (...args) => {
          const [result] = await Promise.all([
            put(...args),
            inReference(() => other.put(...args)),
          ]);
          return result;
        };
        view.putWrites = async (...args) => {
          const checkpointId = args[0].configurable?.["checkpoint_id"];
          if (typeof checkpointId === "string" && args[3] !== undefined &&
              observations(writeMessages(args[1])).length === 1) {
            let batch = batches.get(checkpointId);
            if (!batch) {
              batch = new Map();
              batches.set(checkpointId, batch);
            }
            batch.set(args[2], args[3]);
          }
          await Promise.all([putWrites(...args), inReference(() => other.putWrites(...args))]);
        };
        return view;
      };

      await graph(writer).invoke({ messages: [new HumanMessage(fixtureStart)] }, config);

      const reload = async (lane: Awaited<ReturnType<typeof checkpointLane>>) => {
        const reader = await lane.reopen();
        const reloaded = graph(reader);
        const state = await reloaded.getState(config);
        const messages = messageView(state.values.messages ?? []);
        const pending = await pendingObservations(reader, config);
        const next = await reloaded.invoke({ messages: [new HumanMessage(fixtureProbe)] }, config);
        return { messages, pending, reply: next.messages.at(-1)?.content };
      };

      const ship = await reload(shipped).catch((error: unknown) => ({
        reloadError: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      }));
      const ref = await inReference(() => reload(reference));
      if (branch === "durable") {
        expect(shipped.acknowledged()).toBeGreaterThan(0);
        expect(reference.acknowledged()).toBeGreaterThan(0);
      }
      const pair = [...batches.values()].find((batch) => new Set(batch.values()).size === scopes.length);
      let inverted = false;
      if (pair) {
        const [[firstId, firstPath], [secondId, secondPath]] = [...pair];
        // Fixture task IDs and paths are ASCII, so string order equals code-point order.
        inverted = (firstId < secondId) !== (firstPath < secondPath);
      }
      return { ship, ref, lossProbe, pathPair: !!pair, inverted };
    });
  });
}

const PROJECT = "64a1f3c2e8b94d0012c7a5e1";
const ALERTS = "mongodb__atlas_list_alerts";

class DelegatingModel extends BaseChatModel {
  constructor() {
    super({});
  }

  _llmType() {
    return "helper-fixture";
  }

  bindTools() {
    return this;
  }

  async _generate(messages: BaseMessage[]) {
    const task = messages.find((message) => HumanMessage.isInstance(message) && String(message.content).startsWith("HELPER "));
    const read = messages.some((message) => ToolMessage.isInstance(message));
    let message: AIMessage;
    if (task) {
      const name = String(task.content).slice(7);
      message = read ? new AIMessage("report") : new AIMessage({ content: "", tool_calls: [{ id: `${name}-read`, name: ALERTS, args: { projectId: PROJECT } }] });
    } else if (!read) {
      message = new AIMessage({ content: "", tool_calls: ["alpha", "beta"].map((name) => ({ id: name, name: "task", args: { description: `HELPER ${name}`, subagent_type: "general-purpose" } })) });
    } else {
      const claims = ["alpha", "beta"].map((name) => ({ text: `${name} holds.`, label: "MEASURED", evidenceIds: [evidenceIdFor(`${name}-read`)] }));
      message = new AIMessage(JSON.stringify({ kind: "reply", workId: "w", summary: "Looked.", claims, coverageGaps: [] }));
    }
    return { generations: [{ text: String(message.content), message }] };
  }
}

/** The agent as main.ts assembles it, over a directory in place of the sandbox. */
function shippedAgent() {
  const root = mkdtempSync(path.join(tmpdir(), "helper-gate-"));
  const skills = path.resolve(import.meta.dirname, "../../skills");
  cpSync(skills, path.join(root, "skills"), { recursive: true });
  roots.push(root);
  const options = buildMongoDBotAgentOptions({
    config: { llm: { provider: "anthropic", model: "test-model" }, watchedTarget: { projectId: PROJECT, clusterName: "c", databaseName: "shop" }, inputGuard: { mode: "enforce" }, diagnostics: { logRuntimeLifecycle: false } },
    tools: [tool(async () => "ONE-ALERT-OPEN", { name: ALERTS, description: ALERTS, schema: z.object({}).passthrough() })],
  });
  const assembled = assembleDeepAgent(options, {
    backend: new FilesystemBackend({ rootDir: root, virtualMode: true }),
    skillSources: () => ["/skills/"],
    watchMode: readFileSync(path.join(skills, "watch-mode/SKILL.md"), "utf8"),
    onStep: async () => {},
  });
  return (checkpointer: BaseCheckpointSaver) =>
    createAgentEngineDeepAgent(new DelegatingModel() as never, assembled.backend as never, { ...assembled, checkpointer } as never) as unknown as {
      invoke: (input: unknown, config: unknown) => Promise<{ messages: BaseMessage[] }>;
      getState: (config: unknown) => Promise<{ values: Record<string, unknown> }>;
    };
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const requirePackage = createRequire(import.meta.url);
const deepAgentsManifest = packageFile("deepagents", sdkManifest);
const langChainManifest = packageFile("langchain", deepAgentsManifest);
const graphVersion: string = requirePackage(packageFile("@langchain/langgraph", langChainManifest)).version;
const deepAgentsVersion: string = requirePackage(deepAgentsManifest).version;
const [graphMajor, graphMinor] = graphVersion.split(".").map(Number);
const graphSendsTaskPath = graphMajor > 1 || (graphMajor === 1 && graphMinor >= 5);

let sensitivity: Promise<boolean> | undefined;
function measureSensitivity() {
  return sensitivity ??= (async () => {
    const saver = await mongoSaver("checkpoint_sensitivity");
    const forwarded = await readControlOrder(saver, "forwarded");
    const dropped = await readControlOrder(saver, "dropped");
    console.info(`checkpoint sensitivity forwarded=${JSON.stringify(forwarded)} dropped=${JSON.stringify(dropped)}`);
    return isDeepStrictEqual(forwarded, ["alpha", "beta"]) &&
      isDeepStrictEqual(dropped, ["beta", "alpha"]);
  })();
}

async function measureBranch(branch: Branch) {
  let sample = 0;
  for (;;) {
    const { ship, ref, lossProbe, pathPair, inverted } = await compareBranches(branch, sample);
    const matches = isDeepStrictEqual(ship, ref);
    const hasWitness = !graphSendsTaskPath || (pathPair && (inverted || !matches));

    // If both sorts happened to agree, try fresh checkpoint IDs before allowing keep.
    if (graphSendsTaskPath && pathPair && !hasWitness && ++sample < 24) continue;

    console.info(`checkpoint ${branch} pathPair=${pathPair} inverted=${inverted} matched=${matches} shipped=${JSON.stringify(ship)} reference=${JSON.stringify(ref)}`);
    console.info(`checkpoint ${branch} explicit taskPath shipped=${JSON.stringify(lossProbe.ship)} reference=${JSON.stringify(lossProbe.ref)}`);
    // The reference must keep an explicit taskPath order. Whether the shipped wrapper does is what
    // `ship` measures per branch (it drops it on the SDK's native branch in 0.11.17), so it is printed, not pinned.
    expect(lossProbe.ref).toEqual(["alpha", "beta"]);
    expect(ref.messages.filter(({ type }) => type === "tool").map(({ content }) => content).sort())
      .toEqual(["alpha", "beta"]);
    expect([...ref.pending].sort()).toEqual(["alpha", "beta"]);
    expect(String(ref.reply).split(" > ").sort()).toEqual(["alpha", "beta"]);
    return hasWitness ? matches : undefined;
  }
}

const branchResults = new Map<Branch, ReturnType<typeof measureBranch>>();
function measuredBranch(branch: Branch) {
  const existing = branchResults.get(branch);
  if (existing) return existing;
  const result = measureBranch(branch);
  branchResults.set(branch, result);
  return result;
}

type Verdict = "keep" | "partial" | "fall back" | "inconclusive";

function declaresDurableWorkflow(): boolean {
  const manifest = readFileSync(new URL("../../agent.yaml", import.meta.url), "utf8");
  return /^\s*durable_workflow:\s*true\b/m.test(manifest);
}

function checkpointVerdict(sensitive: boolean, native?: boolean, durable?: boolean, options: { durableOnly?: boolean } = {}): Verdict {
  if (options.durableOnly) {
    if (!sensitive || durable === undefined) return "inconclusive";
    return durable ? "keep" : "fall back";
  }
  if (!sensitive || native === undefined || durable === undefined) return "inconclusive";
  if (native && durable) return "keep";
  if (native || durable) return "partial";
  return "fall back";
}

function checkpointBranches(native?: boolean, durable?: boolean): string {
  const describeBranch = (name: Branch, matched?: boolean) => matched === undefined
    ? `${name} branch not measured`
    : `${name} branch ${matched ? "reloads parallel results in the reference order" : "reorders parallel results against the reference"}`;
  return `${describeBranch("native", native)}; ${describeBranch("durable", durable)}`;
}

it.each([
  [true, true, true, "keep"],
  [true, true, false, "partial"],
  [true, false, true, "partial"],
  [true, false, false, "fall back"],
  [false, true, true, "inconclusive"],
  [true, undefined, true, "inconclusive"],
  [true, true, undefined, "inconclusive"],
] as const)("classifies sensitivity %s and native/durable matches %s/%s as %s", (sensitive, native, durable, expected) => {
  expect(checkpointVerdict(sensitive, native, durable)).toBe(expected);
});

// An agent that declares durable_workflow runs every turn on the durable branch: the SDK picks the native session only
// when no attempt context exists (session_factory.js), and the runner leaves an attempt out only for an ineligible request
// or an old orchestrator ("An old OE (bare 404) stays native", runner-shared server/aer.js). So the durable result
// decides; the native result is still printed.
it.each([
  [true, false, true, "keep"],
  [true, true, true, "keep"],
  [true, true, false, "fall back"],
  [true, false, false, "fall back"],
  [true, false, undefined, "inconclusive"],
  [false, false, true, "inconclusive"],
] as const)("for a durable_workflow agent classifies sensitivity %s and native/durable matches %s/%s as %s", (sensitive, native, durable, expected) => {
  expect(checkpointVerdict(sensitive, native, durable, { durableOnly: true })).toBe(expected);
});

it("reads durable_workflow from the shipped agent.yaml", () => {
  expect(declaresDurableWorkflow()).toBe(true);
});

// `pnpm test:gate` sets CHECKPOINT_GATE, so a fixture the gate cannot run
// fails the gate instead of skipping it: the runbook's step 4.5 passes on
// every exit 0, so a silent skip would pass the tripwire without exercising
// it. A plain vitest run keeps the skip.
function skipOrFail(skip: (reason?: string) => void, reason: string): void {
  if (process.env.CHECKPOINT_GATE === "1") {
    throw new Error(`checkpoint gate failed: ${reason}`);
  }
  skip(reason);
}

describe("checkpoint integrity against Atlas Local", () => {
  beforeAll(async () => {
    await openMongo();
    if (unavailable) console.info(`checkpoint integrity skipped: ${unavailable}`);
  }, 90_000);

  afterAll(async () => {
    try {
      await client?.close();
    } finally {
      if (ownsContainer) await docker(["rm", "-f", "-v", container], 20_000);
    }
  }, 25_000);

  it("reads two parallel subagent tool writes in different orders when taskPath is absent", async ({ skip }) => {
    if (unavailable) return skipOrFail(skip, unavailable);
    expect(await measureSensitivity()).toBe(true);
  }, 15_000);

  for (const branch of ["native", "durable"] as const) {
    it(`reloads both parallel subagent results through the ${branch} SDK branch`, async ({ skip }) => {
      if (unavailable) return skipOrFail(skip, unavailable);
      if (!(await measureSensitivity())) return skipOrFail(skip, "MongoDB saver sensitivity was not demonstrated");
      expect(await measuredBranch(branch), "fixture did not exercise competing task orders").not.toBeUndefined();
    }, 60_000);
  }

  it("keeps two parallel helpers' reads citable through the durable SDK branch, and their key out of the stored state", async ({ skip }) => {
    if (unavailable) return skipOrFail(skip, unavailable);
    const lane = await checkpointLane("durable", "shipped", 100, await loadCheckpointers());
    await lane.run(async () => {
      const graph = shippedAgent();
      const config = { configurable: { thread_id: "helper-records", checkpoint_ns: "" } };

      const first = await graph(lane.open().deepAgentView()).invoke({ messages: [new HumanMessage("look")] }, config);
      const claimed = (JSON.parse(String(first.messages.at(-1)!.content)) as { claims: { evidenceIds: string[] }[] }).claims;
      const { values } = await graph((await lane.reopen()).deepAgentView()).getState(config);

      expect(claimed.map((claim) => claim.evidenceIds)).toEqual([[evidenceIdFor("alpha-read")], [evidenceIdFor("beta-read")]]);
      expect(values).not.toHaveProperty("helperEvidence");
      const reports = (values.messages as BaseMessage[]).filter((message): message is ToolMessage => ToolMessage.isInstance(message) && message.name === "task");
      expect(reports.map((report) => (report.additional_kwargs["mongodbotEvidence"] as { helper: { id: string }[] }).helper.map((record) => record.id)))
        .toEqual([[evidenceIdFor("alpha-read")], [evidenceIdFor("beta-read")]]);
      expect(lane.acknowledged()).toBeGreaterThan(0);
    });
  }, 60_000);

  it("prints the checkpoint verdict with the installed versions and keeps the installed set", async ({ skip }) => {
    if (unavailable) return skipOrFail(skip, unavailable);
    const sensitive = await measureSensitivity();
    const native = sensitive ? await measuredBranch("native").catch(() => undefined) : undefined;
    const durable = sensitive ? await measuredBranch("durable").catch(() => undefined) : undefined;
    const durableOnly = declaresDurableWorkflow();
    const verdict = checkpointVerdict(sensitive, native, durable, { durableOnly });
    console.info(`checkpoint-verdict langgraph=${graphVersion} deepagents=${deepAgentsVersion} verdict=${verdict} sensitivity=${sensitive} native=${native} durable=${durable} durableOnly=${durableOnly}`);
    if (durableOnly && native === false) console.info("checkpoint-upstream-defect: the SDK's native branch still drops taskPath; this agent declares durable_workflow, so its turns take the durable branch");
    // The gate is a tripwire. An upgrade of langgraph or
    // deepagents into the range where taskPath no longer reaches the
    // MongoDB saver (langgraph passes it, the SDK's platform checkpointer
    // drops it) turns this verdict away from "keep", and the suite fails
    // instead of shipping the regression silently.
    expect(
      verdict,
      `checkpoint verdict ${verdict}: ${checkpointBranches(native, durable)}`,
    ).toBe("keep");
  }, 120_000);
});
