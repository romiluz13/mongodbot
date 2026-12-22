import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { freemem } from "node:os";

import { dockerHostOf } from "./localServer.mjs";
import { maskText } from "./writeScope.mjs";

// What a proposed index does to a query plan, tried on a small copy before the owner decides. The copy holds only the
// fields the indexes name, of at most SAMPLE documents, in the memory of a container that has no network and removes
// itself. What leaves the container is counts and stage names: never a value, never a time.
const SAMPLE = 1_000;
const MIN_SAMPLE = 100;
const MAX_KEYS = 5;
const FLOOR_BYTES = 3 * 1024 ** 3;
const RUN_MS = 30_000;
const CLEAN_MS = 20_000;
// The container ends itself a little after the runner gives up, so a runner that dies leaves none behind.
const LIFE_SECONDS = 60;
const IMAGE = /^(?:[\w.-]+\/)*mongodb-atlas-local:(\d+)\.(\d+)\.(\d+)$/;
const DIR = "/data/proof";
const ANSWER = "PROOF ";
const LABEL = "Tried on a sample";

const refused = (why) => Object.assign(new Error(why), { why });
const plain = (keys) => Object.values(keys).every((direction) => direction === 1 || direction === -1);
// Set on an index, each of these keeps it from serving every query its keys would.
const limited = (spec) => ["partialFilterExpression", "sparse", "collation", "hidden"].some((option) => spec[option] !== undefined && spec[option] !== false);

// The query an index of these keys is shaped for: equality on every key but the last and a sort on it, or equality alone.
function shapeOf(keys) {
  const fields = Object.keys(keys);
  return fields.length === 1 ? { equal: fields, sort: null } : { equal: fields.slice(0, -1), sort: { [fields.at(-1)]: keys[fields.at(-1)] } };
}

function keysOf(definition) {
  const keys = Array.isArray(definition) && definition.length === 1 ? definition[0]?.keys : undefined;
  if (keys === null || typeof keys !== "object" || Object.keys(keys).length === 0) throw refused("only a single index on named fields can be tried");
  const fields = Object.keys(keys);
  if (!plain(keys) || fields.length > MAX_KEYS || fields.some((field) => field.includes("$"))) throw refused("this kind of index is not one a sample can try");
  return keys;
}

// The existing indexes that could serve the tried query. One that could but cannot be copied as it is would make "before" untrue.
function copied(indexes, keys, shape) {
  // It may serve any field, and nothing here says which.
  if (indexes.some((index) => Object.keys(index.spec.key ?? {}).some((field) => field.includes("$**")))) throw refused("the collection has a wildcard index, which a sample cannot stand for");
  const tried = [...shape.equal, ...Object.keys(shape.sort ?? {})];
  const near = indexes.map((index) => index.spec).filter((spec) => tried.includes(Object.keys(spec.key ?? {})[0]));
  if (near.some((spec) => JSON.stringify(Object.entries(spec.key)) === JSON.stringify(Object.entries(keys)) && !limited(spec))) throw refused("the collection already has this index");
  if (near.some((spec) => !plain(spec.key) || limited(spec))) throw refused("the collection has a special index on the same fields, which a sample cannot stand for");
  return near.map((spec) => spec.key);
}

// Runs inside the container's mongosh. It prints one line, and on any failure only the failure's name.
const trial = `
const { documents, existing, keys, shape } = EJSON.parse(require("fs").readFileSync("${DIR}/in.json", "utf8"));
const valuesAt = (document, path) => path.split(".").reduce((value, name) => (value === null || typeof value !== "object" || Array.isArray(value) ? undefined : value[name]), document);
const scalar = (value) => value !== undefined && value !== null && !Array.isArray(value) && (typeof value !== "object" || value instanceof Date || typeof value._bsontype === "string");
function facts(collection, query) {
  const explained = collection.find(query).sort(shape.sort ?? {}).explain("executionStats");
  const stages = [];
  const walk = (node) => {
    if (node === null || typeof node !== "object") return;
    if (typeof node.stage === "string") stages.push(node.stage);
    for (const child of [node.queryPlan, node.inputStage, ...(node.inputStages ?? [])]) walk(child);
  };
  walk(explained.queryPlanner.winningPlan);
  return { scan: stages.includes("COLLSCAN"), sort: stages.some((stage) => stage.startsWith("SORT") && stage !== "SORT_MERGE"), examined: Number(explained.executionStats.totalDocsExamined), returned: Number(explained.executionStats.nReturned) };
}
let answer;
try {
  const collection = db.getSiblingDB("proof").sample;
  collection.insertMany(documents);
  for (const key of existing) collection.createIndex(key);
  const usable = documents.filter((document) => shape.equal.every((field) => scalar(valuesAt(document, field))));
  if (usable.length === 0) answer = { why: "no sampled document has a plain value in every field the index starts with" };
  else {
    const chosen = usable[Math.floor(usable.length / 2)];
    const query = Object.fromEntries(shape.equal.map((field) => [field, valuesAt(chosen, field)]));
    const before = facts(collection, query);
    collection.createIndex(keys);
    answer = { before, after: facts(collection, query) };
  }
} catch (error) {
  answer = { failed: String(error.codeName ?? error.name) };
}
print("${ANSWER}" + JSON.stringify(answer));
`;

// mongod builds no index with under 500 MB of free disk unless told otherwise; the copy is a few MB.
const START = `mkdir -p ${DIR}/db && cd ${DIR} && exec timeout ${LIFE_SECONDS} mongod --dbpath ${DIR}/db --wiredTigerCacheSizeGB 0.25 --setParameter indexBuildMinAvailableDiskSpaceMB=0 --bind_ip 127.0.0.1 --port 27017 --quiet > /dev/null`;
const TRY = `cat > ${DIR}/all && head -n 1 ${DIR}/all > ${DIR}/in.json && tail -n +2 ${DIR}/all > ${DIR}/trial.js && for i in $(seq 40); do mongosh --quiet --norc --port 27017 --eval 'db.adminCommand({ping:1}).ok' > /dev/null 2>&1 && break; sleep 0.5; done && mongosh --quiet --norc --port 27017 --file ${DIR}/trial.js`;

// Resolves the command's output; a failure carries no output, which could quote a document.
export function dockerRunner(env = process.env) {
  const asked = { PATH: env.PATH ?? "", HOME: env.HOME ?? "", DOCKER_HOST: dockerHostOf(env) };
  return (args, { input, timeout = CLEAN_MS } = {}) =>
    new Promise((resolve, reject) => {
      const child = execFile("docker", args, { env: asked, timeout, maxBuffer: 1024 * 1024 }, (error, stdout) => (error ? reject(new Error("docker " + args[0] + " failed")) : resolve(stdout)));
      child.stdin.on("error", () => {});
      child.stdin.end(input ?? "");
    });
}

// The newest image the local stack already brought: nothing is ever pulled for this.
async function imageOf(docker) {
  const found = (await docker(["images", "--format", "{{.Repository}}:{{.Tag}}"])).split("\n").map((name) => IMAGE.exec(name.trim())).filter(Boolean);
  const newest = found.sort((a, b) => b[1] - a[1] || b[2] - a[2] || b[3] - a[3])[0];
  if (!newest) throw refused("this machine has no MongoDB image to try it in");
  return { name: newest[0], version: newest.slice(1, 4).join(".") };
}

async function tryIn(docker, image, input) {
  const name = "mongodbot-sample-proof-" + randomBytes(6).toString("hex");
  try {
    await docker(["run", "--detach", "--rm", "--pull", "never", "--name", name, "--network", "none", "--read-only", "--tmpfs", DIR + ":rw,size=512m,mode=1777", "--tmpfs", "/tmp:rw,size=64m,mode=1777", "--env", "HOME=" + DIR, "--memory", "1g", "--memory-swap", "1g", "--pids-limit", "256", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--log-driver", "none", "--entrypoint", "sh", image, "-c", START]);
    const out = await docker(["exec", "--interactive", name, "sh", "-c", TRY], { input, timeout: RUN_MS });
    const line = out.split("\n").find((text) => text.startsWith(ANSWER));
    if (line === undefined) throw refused("the trial gave no answer");
    return JSON.parse(line.slice(ANSWER.length));
  } finally {
    await docker(["rm", "--force", "--volumes", name]).catch(() => {});
  }
}

const grouped = (number) => number.toLocaleString("en-US");
const planText = ({ scan, sort, examined, returned }) => (scan ? "reads the whole collection" : "uses an index") + ", " + grouped(examined) + " documents read for " + grouped(returned) + " returned" + (sort ? ", sorted in memory" : "");

function resultText({ before, after }, { count, namespace, version, shape }) {
  const numbers = [before, after].flatMap((side) => [side?.examined, side?.returned]);
  if (!numbers.every(Number.isInteger)) throw refused("the trial gave no answer that can be read");
  const query = "one value of " + shape.equal.join(" and one of ") + (shape.sort ? ", sorted by " + Object.keys(shape.sort)[0] : "");
  const same = after.examined >= before.examined && after.sort === before.sort;
  return (
    "On " + grouped(count) + " documents of " + namespace + ", for a query on " + query + ". Now: " + planText(before) + ". With this index: " + planText(after) + "." +
    (same ? " On this sample the index changed nothing." : "") +
    " This shows the plan, not the speed, and your own query may differ (MongoDB " + version + ", copied fields only, already deleted)."
  );
}

// Resolves the card's line, and never throws: a trial that cannot be made says why and blocks nothing.
export function createSampleProof({ docker = dockerRunner(), sample, indexes, free = freemem, logger = { log() {} } }) {
  return async ({ _id: id, arguments: { database, collection, definition }, target }) => {
    try {
      const keys = keysOf(definition);
      const shape = shapeOf(keys);
      if (free() < FLOOR_BYTES) throw refused("this machine is short of memory right now");
      const image = await imageOf(docker);
      const read = await indexes({ database, collection, target });
      if (!read.ok) throw refused("the collection's indexes could not be read");
      const existing = copied(read.indexes, keys, shape);
      const fields = [...new Set([keys, ...existing].flatMap(Object.keys))].filter((field) => field !== "_id");
      // A projection may not name both a path and its parent, so the parent alone is asked for.
      const wanted = fields.filter((field) => !fields.some((other) => field.startsWith(other + ".")));
      const got = await sample({ database, collection, target, projection: wanted.length === 0 ? { _id: 1 } : Object.fromEntries(wanted.map((field) => [field, 1])), limit: SAMPLE });
      if (!got.ok) throw refused("the sample could not be read");
      if (got.documents.length < MIN_SAMPLE) throw refused("the collection gave fewer than " + MIN_SAMPLE + " documents");
      const answer = await tryIn(docker, image.name, JSON.stringify({ documents: got.documents, existing, keys, shape }) + "\n" + trial);
      if (answer.why) throw refused(answer.why);
      if (answer.failed) throw refused("the trial failed (" + (/^\w{1,40}$/.test(answer.failed) ? answer.failed : "error") + ")");
      return { label: LABEL, text: maskText(resultText(answer, { count: got.documents.length, namespace: database + "." + collection, version: image.version, shape })) };
    } catch (err) {
      logger.log("sample_proof_skipped", { id, reason: err?.why ?? err?.name ?? "error" });
      return { label: LABEL, text: "Not tried: " + (err?.why ?? "the trial could not be run") + "." };
    }
  };
}
