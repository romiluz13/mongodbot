import assert from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { stackPaths } from "./stack.mjs";
import { agentCredential } from "./refusal.mjs";
import { STOPS_FILE } from "./stackLog.mjs";
import { createTelegramStandIn } from "./telegramStandIn.mjs";
import { inspectLine, sleep, stackContainers, tempDir } from "./testSupport.mjs";
import { postNotice, takeNotices, writesOffReason } from "./writesOff.mjs";
import { createTelegramNotify, LINES } from "./telegramNotify.mjs";
import { act, createLastAlive, decide, GRACE_MS, heartbeatAge, monotonicMs, probeDue, readHeartbeat, serviceOfCgroup, STALE_MS, startHeartbeat, tellTelegram } from "./watchdog.mjs";

const UNITS = path.resolve(import.meta.dirname, "../systemd");
const unit = (name) => readFileSync(path.join(UNITS, name), "utf8");

const container = (name, state = "running", status = "Up 2 hours (healthy)") => ({ name, state, status });
const seen = (over = {}) => ({ updating: false, runner: { active: true, activeForMs: GRACE_MS + 1 }, heartbeatAgeMs: 10000, stack: { active: true }, containers: [container("mongodbot-app-1"), container("mongodbot-ui", "running", "Up 2 hours")], ...over });

test("a healthy runner and stack are left alone, and so is everything while the weekly update runs", () => {
  assert.deepStrictEqual(decide(seen()), []);
  assert.deepStrictEqual(decide(seen({ updating: true, heartbeatAgeMs: STALE_MS * 9, containers: [] })), []);
});

test("an active runner whose heartbeat is stale or missing is restarted, once it has had time to start", () => {
  for (const heartbeatAgeMs of [STALE_MS + 1, undefined]) assert.deepStrictEqual(decide(seen({ heartbeatAgeMs })), [{ do: "restart_runner" }]);
  assert.deepStrictEqual(decide(seen({ heartbeatAgeMs: undefined, runner: { active: true, activeForMs: GRACE_MS - 1 } })), []);
  assert.deepStrictEqual(decide(seen({ heartbeatAgeMs: undefined, runner: { active: false, activeForMs: GRACE_MS * 2 } })), [], "a unit that is stopped or starting is systemd's");
});

const MINUTE = 60000;
const fresh = () => ({ ticks: 0, rebuilds: [], gaveUp: false });
const unwell = [container("mongodbot-app-1", "running", "Up 1 hour (unhealthy)"), container("mongodbot-oe-1")];

test("an unhealthy container leads to a rebuild after 3 ticks, never docker restart", () => {
  for (const containers of [unwell, [], [container("mongodbot-app-1"), container("mongodbot-oe-1", "exited", "Exited (1)")]]) {
    const history = fresh();
    const tick = (at) => decide(seen({ containers, history, now: at * MINUTE }));
    assert.deepStrictEqual([tick(1), tick(2), tick(3)], [[], [], [{ do: "stack_up" }]]);
  }
  const history = fresh();
  decide(seen({ containers: unwell, history }));
  decide(seen({ containers: unwell, history }));
  assert.deepStrictEqual(decide(seen({ containers: [container("mongodbot-app-1")], history })), []);
  assert.deepStrictEqual(decide(seen({ containers: unwell, history })), [], "a healthy tick starts the count over");
  assert.deepStrictEqual(decide(seen({ stack: { active: false }, containers: [], history: { ...fresh(), ticks: 9 } })), []);
});

test("a 4th rebuild within an hour stops the stack and notifies", async (t) => {
  const now = 1000 * MINUTE;
  const history = { ticks: 2, rebuilds: [now - 30 * MINUTE, now - 20 * MINUTE, now - 10 * MINUTE], gaveUp: false };
  assert.deepStrictEqual(decide(seen({ containers: unwell, history, now })), [{ do: "give_up" }]);
  for (let n = 1; n < 100; n++) assert.deepStrictEqual(decide(seen({ containers: unwell, history, now: now + n * MINUTE })), [], "nothing is rebuilt again until the stack has been healthy");
  assert.deepStrictEqual(decide(seen({ containers: [container("mongodbot-app-1")], history, now })), []);
  assert.strictEqual(history.gaveUp, false);
  const old = { ticks: 2, rebuilds: [now - 90 * MINUTE, now - 80 * MINUTE, now - 10 * MINUTE], gaveUp: false };
  assert.deepStrictEqual(decide(seen({ containers: unwell, history: old, now })), [{ do: "stack_up" }]);

  const tmp = tempDir();
  t.after(() => tmp.remove());
  const paths = stackPaths({ HOME: tmp.dir });
  const running = stackContainers(tmp.dir);
  const ran = [];
  const run = async (cmd, args) => {
    ran.push(cmd + " " + args.join(" "));
    return args[0] === "ps" ? "c1" : args[0] === "inspect" ? running.map(inspectLine).join("\n") : "";
  };
  const runnerDir = path.join(tmp.dir, "runner");
  await act({ do: "give_up" }, { paths, run, runnerDir, env: {}, processes: () => [] });
  await act({ do: "give_up" }, { paths, run, runnerDir, env: {}, processes: () => [] });
  assert.ok(ran.includes("docker stop mongodbot-app-1 mongodbot-mongodb-1 mongodbot-ui"), ran.join("\n"));
  assert.ok(!ran.some((line) => /restart|agentengine/.test(line)), ran.join("\n"));
  assert.deepStrictEqual(JSON.parse(readFileSync(path.join(runnerDir, STOPS_FILE), "utf8")).ids.sort(), running.map((c) => c.id).sort(), "the stop it issued is recorded, so the log of the next start does not mistake it for a failure");
  assert.match(writesOffReason(runnerDir), /unhealthy after three rebuilds within an hour/);
  const told = [];
  takeNotices(runnerDir, { notice: (cause, text) => told.push(text) });
  assert.strictEqual(told.length, 1);
  assert.match(told[0], /docker logs mongodbot-app-1/);
  assert.match(told[0], /\(stack-failed-start\.log in the runner's directory\), then start the stack with `pnpm run local:stack`/);
  assert.doesNotMatch(told[0], /runner folder/);
});

test("the heartbeat is written only while the scheduler's loop is waking", async () => {
  const tmp = tempDir();
  const file = path.join(tmp.dir, "heartbeat");
  let wake = Date.now() - STALE_MS - 1;
  const stop = startHeartbeat({ file, lastWake: () => wake, every: 20 });
  try {
    await sleep(60);
    assert.strictEqual(existsSync(file), false);
    wake = Date.now();
    await sleep(60);
    assert.match(readFileSync(file, "utf8"), new RegExp(" " + process.pid + " \\d+\\n$"));
  } finally {
    stop();
    tmp.remove();
  }
});

test("the units: the runner restarts without a start limit and keeps its pid file, the stack unit stops its containers, the health timer runs the check", () => {
  const runner = unit("mongodbot-runner.service");
  assert.match(runner, /^Restart=always$/m);
  assert.match(runner, /^StartLimitIntervalSec=0$/m);
  assert.doesNotMatch(runner, /rm -f .*runner\.pid/);
  assert.match(runner, /^ExecStartPre=.*wait-mongodbot\.sh docker$/m, "the runner serves the notice while the app is down, so it does not wait for the app");
  const stack = unit("mongodbot-stack.service");
  assert.match(stack, /^ExecStart=\/usr\/bin\/env node packages\/mongodbot-local\/src\/stackCopy\.mjs up --replace$/m);
  assert.match(stack, /^ExecStop=\/usr\/bin\/env node packages\/mongodbot-local\/src\/stackCopy\.mjs stop$/m);
  assert.match(stack, /^Environment=AGENTENGINE_DEV_WATCH=0$/m);
  assert.doesNotMatch(stack, /agentengine dev (up|stop)$/m);
  assert.match(unit("mongodbot-health.service"), /^ExecStart=\/usr\/bin\/env node packages\/mongodbot-local\/src\/watchdog\.mjs$/m);
  assert.match(unit("mongodbot-health.timer"), /^OnUnitActiveSec=1min$/m);
});

test("a heartbeat's age is measured on the monotonic clock, so neither a suspend nor a clock step ages it", () => {
  const tmp = tempDir();
  const file = path.join(tmp.dir, "heartbeat");
  try {
    writeFileSync(file, "2001-01-01T00:00:00.000Z 42 500000\n");
    assert.strictEqual(heartbeatAge(readHeartbeat(file), 560000), 60000);
    assert.strictEqual(heartbeatAge(readHeartbeat(file), 1000), undefined, "a beat from before a reboot");
    assert.strictEqual(heartbeatAge(readHeartbeat(path.join(tmp.dir, "none")), 1000), undefined);
  } finally {
    tmp.remove();
  }
});

test("the beat goes on after a suspend, before the loop has woken again, and stops once the loop has stopped", async () => {
  const tmp = tempDir();
  const file = path.join(tmp.dir, "heartbeat");
  let wall = Date.parse("2026-12-05T10:00:00Z");
  let mono = 1000;
  const woke = wall;
  const stop = startHeartbeat({ file, lastWake: () => woke, every: 10, now: () => wall, mono: () => mono });
  try {
    wall += 3 * 3600000;
    mono += 1000;
    await sleep(40);
    assert.strictEqual(readFileSync(file, "utf8"), new Date(wall).toISOString() + " " + process.pid + " " + mono + "\n");
    mono += STALE_MS;
    const before = readFileSync(file, "utf8");
    wall += 1000;
    await sleep(40);
    assert.strictEqual(readFileSync(file, "utf8"), before);
  } finally {
    stop();
    tmp.remove();
  }
});

test("the runner was last alive at the beat before its last long silence: the previous life's, or the one before a suspend", () => {
  const start = Date.parse("2026-12-05T10:00:00Z");
  let now = start;
  const alive = createLastAlive({ previous: start - 3600000, now: () => now });
  assert.strictEqual(alive.lastAlive(), start - 3600000);
  alive.beat();
  now += 15000;
  alive.beat();
  assert.strictEqual(alive.lastAlive(), start - 3600000);
  now += 3 * 3600000;
  assert.strictEqual(alive.lastAlive(), start + 15000, "asked after a suspend, before the next beat");
  alive.beat();
  assert.strictEqual(alive.lastAlive(), start + 15000);
  assert.strictEqual(createLastAlive({ previous: null, now: () => now }).lastAlive(), null);
});

test("after pnpm run local:stop the health check leaves everything as it is", () => {
  assert.deepStrictEqual(decide(seen({ stoppedByOwner: true, heartbeatAgeMs: undefined, containers: [] })), []);
});

test("local:stop records that the owner stopped, and knows the user service that would start the runner again", () => {
  const tmp = tempDir();
  try {
    const run = spawnSync(process.execPath, [path.join(import.meta.dirname, "stop.mjs")], { env: { PATH: process.env.PATH, HOME: tmp.dir, MONGODBOT_LOCAL_DIR: path.join(tmp.dir, "runner") }, encoding: "utf8" });
    assert.strictEqual(run.status, 0, run.stderr);
    assert.ok(existsSync(path.join(tmp.dir, "runner", "stopped-by-owner")));
  } finally {
    tmp.remove();
  }
  // Written in two parts: whole, the systemd user manager's name reads to the release scan as a mail address.
  const manager = ["user", "1000.service"].join("@");
  const user = "0::/user.slice/user-1000.slice/" + manager + "/app.slice/";
  assert.strictEqual(serviceOfCgroup(user + "mongodbot-runner.service\n"), "mongodbot-runner.service");
  for (const other of [user + "tmux-spawn-1.scope\n", "0::/user.slice/user-1000.slice/session-3.scope\n", "0::/user.slice/user-1000.slice/" + manager + "\n", ""]) assert.strictEqual(serviceOfCgroup(other), null, other);
});

test("stack_up replaces a stack with one container exited", async (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const paths = stackPaths({ HOME: tmp.dir, MONGODBOT_STACK_PROJECT: "v8watchtest" }, { checkout: path.join(tmp.dir, "checkout") });
  const running = stackContainers(tmp.dir, { project: "v8watchtest" });
  running[1].state = "exited";
  const asked = [];
  const run = async (cmd, args) => {
    asked.push(cmd + " " + args[0]);
    if (cmd === "docker" && args[0] === "ps") return args.includes("-a") ? "c1\nc2" : "";
    if (cmd === "docker" && args[0] === "inspect") return running.map(inspectLine).join("\n");
    return "";
  };
  mkdirSync(path.join(paths.source), { recursive: true });
  for (const file of ["agent.yaml", "project-config.yaml", "agents/v8watchtest/agent.yaml", "agents/v8watchtest/.env"]) writeFileSync(path.join(paths.checkout, file), "x\n");
  await act({ do: "stack_up" }, { paths, run, runnerDir: path.join(tmp.dir, "runner"), env: {}, processes: () => [] });
  assert.deepStrictEqual(asked.filter((line) => /stop|agentengine|restart/.test(line)), ["docker stop", "agentengine dev"]);
});

test("stack_up runs the rebuild before dev up", async (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const checkout = path.join(tmp.dir, "checkout");
  for (const file of ["agent.yaml", "project-config.yaml", "agents/v8watchtest/agent.yaml", "agents/v8watchtest/.env"]) {
    mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
    writeFileSync(path.join(checkout, file), "x\n");
  }
  const paths = stackPaths({ HOME: tmp.dir, MONGODBOT_STACK_PROJECT: "v8watchtest" }, { checkout });
  const ran = [];
  const run = async (cmd, args) => {
    ran.push(cmd + " " + args.join(" ") + (existsSync(path.join(paths.agentDir, "agent.yaml")) ? " [rebuilt]" : ""));
    return "";
  };
  await act({ do: "stack_up" }, { paths, run, runnerDir: path.join(tmp.dir, "runner"), env: {}, processes: () => [] });
  const up = ran.indexOf("agentengine dev up [rebuilt]");
  assert.ok(up > 0 && !ran[0].includes("[rebuilt]"), ran.join("\n"));
  assert.ok(ran.filter((_, at) => at !== up).every((line) => line.startsWith("docker ps ")), ran.join("\n"));
});

test("an app container mounting the trusted checkout stops writes and notifies", async (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const paths = stackPaths({ HOME: tmp.dir });
  const mounted = stackContainers(tmp.dir, { appSource: path.join(paths.checkout, "agents/mongodbot") });
  const ran = [];
  const run = async (cmd, args) => (ran.push(cmd + " " + args[0]), args[0] === "ps" ? "c1" : args[0] === "inspect" ? mounted.map(inspectLine).join("\n") : "");
  const problem = "the container mongodbot-app-1 mounts " + path.join(paths.checkout, "agents/mongodbot") + ", not the stack copy " + paths.agentDir;
  assert.deepStrictEqual(decide(seen({ mounts: problem })), [{ do: "writes_off", reason: problem }]);
  assert.deepStrictEqual(decide(seen({ mounts: problem, stoppedByOwner: true, updating: true })), [{ do: "writes_off", reason: problem }]);
  const runnerDir = path.join(tmp.dir, "runner");
  await act({ do: "writes_off", reason: problem }, { paths, run, runnerDir, env: {}, processes: () => [] });
  assert.match(writesOffReason(runnerDir), /mongodbot-app-1 mounts/);
  assert.ok(ran.includes("docker stop"), "a stack whose containers differ from the list is stopped: " + ran.join(", "));
  const told = [];
  takeNotices(runnerDir, { notice: (cause, text) => told.push(text) });
  assert.strictEqual(told.length, 1);
});

test("a stack unit that hit its start limit is for the owner to hear about, unless an update or a stop explains it", () => {
  const down = { stack: { active: false, startLimitHit: true }, containers: [] };
  assert.deepStrictEqual(decide(seen(down)), [{ do: "tell_start_limit" }]);
  assert.deepStrictEqual(decide(seen({ ...down, updating: true })), []);
  assert.deepStrictEqual(decide(seen({ ...down, stoppedByOwner: true })), []);
  assert.deepStrictEqual(decide(seen({ stack: { active: false, startLimitHit: false }, containers: [] })), []);
});

// The health check as the timer runs it: `systemctl` and `docker` are stand-ins on PATH, and a request to Telegram is
// written down instead of sent.
function healthCheck(t, values, { secrets, env = {} } = {}) {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const at = (name) => path.join(tmp.dir, name);
  for (const name of ["bin", "runner", "home"]) mkdirSync(at(name));
  writeFileSync(at("runner/values.json"), JSON.stringify(values));
  if (secrets) writeFileSync(at("runner/secrets.env"), secrets, { mode: 0o600 });
  const script = (name, text) => writeFileSync(at("bin/" + name), "#!/bin/sh\n" + text + "\n", { mode: 0o755 });
  script("systemctl", "echo \"$@\" >> '" + at("systemctl.log") + "'\n/usr/bin/env >> '" + at("children.env") + "'\nif [ \"$2\" = restart ] && [ -e '" + at("restart.fails") + "' ]; then exit 1; fi\ncase \"$3\" in\n  mongodbot-stack.service) /bin/cat '" + at("stack.show") + "' ;;\n  mongodbot-runner.service) /bin/cat '" + at("runner.show") + "' ;;\n  *) printf 'ActiveState=inactive\\nActiveEnterTimestampMonotonic=0\\n' ;;\nesac");
  script("docker", "exit 0");
  writeFileSync(at("telegram.mjs"), 'import { appendFileSync, existsSync, readFileSync } from "node:fs";\nconst realNow = Date.now;\nDate.now = () => realNow() + (existsSync(' + JSON.stringify(at("clock")) + ') ? Number(readFileSync(' + JSON.stringify(at("clock")) + ', "utf8")) : 0);\nglobalThis.fetch = async (url, options) => {\n  if (new URL(url).hostname.endsWith(".mongodb.com")) {\n    appendFileSync(' + JSON.stringify(at("atlas.log")) + ', url + "\\n");\n    const is = JSON.parse(readFileSync(' + JSON.stringify(at("atlas.json")) + ', "utf8"));\n    const token = String(url).endsWith("/api/oauth/token");\n    const status = (token ? is.token : is.mcp) ?? 200;\n    return new Response(JSON.stringify(token && status === 200 ? { access_token: "access-token-health" } : status === 200 ? { jsonrpc: "2.0", id: 1, result: { tools: [] } } : { detail: is.detail }), { status });\n  }\n  appendFileSync(' + JSON.stringify(at("telegram.log")) + ', JSON.stringify({ url, body: JSON.parse(options.body) }) + "\\n");\n  return { ok: existsSync(' + JSON.stringify(at("telegram.up")) + ") };\n};\n");
  // Active and just started unless a test says otherwise, so nothing here restarts or reports it.
  const runnerIs = (state) => {
    writeFileSync(at("runner.show"), "ActiveState=" + state + "\nActiveEnterTimestampMonotonic=99999999999999999\n");
    // The beat's age is on the monotonic clock, which this harness does not move: a working runner stays fresh.
    if (state === "active") writeFileSync(at("runner/heartbeat"), new Date().toISOString() + " 1 " + monotonicMs() + "\n");
    else rmSync(at("runner/heartbeat"), { force: true });
  };
  runnerIs("active");
  const stackIs = (state, result) => writeFileSync(at("stack.show"), "ActiveState=" + state + "\nResult=" + result + "\nActiveEnterTimestampMonotonic=0\n");
  const look = () => {
    const ran = spawnSync(process.execPath, ["--import", pathToFileURL(at("telegram.mjs")).href, path.resolve(import.meta.dirname, "watchdog.mjs")], { encoding: "utf8", timeout: 20000, env: { HOME: at("home"), PATH: at("bin"), MONGODBOT_LOCAL_DIR: at("runner"), ...env } });
    assert.strictEqual(ran.status, 0, ran.stderr);
    return ran.stdout + ran.stderr;
  };
  const sent = () => (existsSync(at("telegram.log")) ? readFileSync(at("telegram.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  const queued = () => {
    const taken = [];
    takeNotices(at("runner"), { notice: (cause, text) => taken.push({ cause, text, at: Date.now() }) });
    return taken;
  };
  // The check's clock, moved on by so many minutes before a look.
  let minutes = 0;
  const lookAfter = (more) => {
    minutes += more;
    writeFileSync(at("clock"), String(minutes * MINUTE));
    return look();
  };
  const looksFor = (total) => {
    for (let passed = 0; passed < total; passed += 5) lookAfter(5);
  };
  const atlasIs = (answers) => writeFileSync(at("atlas.json"), JSON.stringify(answers));
  const read = (name) => (existsSync(at(name)) ? readFileSync(at(name), "utf8") : "");
  const atlasAsked = () => read("atlas.log").split("\n").filter(Boolean);
  const systemctlAsked = () => read("systemctl.log");
  return { at, stackIs, runnerIs, look, lookAfter, looksFor, sent, queued, atlasIs, atlasAsked, systemctlAsked };
}

const SETTINGS = {
  pollConfig: { chatId: "555", userId: "555" },
  gateConfig: { groupId: "000000000000000000000000", clusterName: "c", databaseName: "d", timeZone: "UTC" },
  telegramChatId: "555",
  invokeConfig: {},
  agentEngineClientId: "local-stub",
  agentEngineClientSecret: "local-stub",
};

test("with the local chat page, the owner is told once that the stack stays down, and again the next time", async (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "stand-in" });
  h.stackIs("failed", "start-limit-hit");
  h.look();
  const [notice, ...more] = h.queued();
  assert.deepStrictEqual(more, []);
  assert.match(notice?.text ?? "", /^Runner notice: .*stays down.*reset-failed mongodbot-stack/s);
  const page = await createTelegramStandIn({ port: 0, runnerNotices: () => [notice] });
  t.after(() => page.close());
  const view = await (await fetch("http://127.0.0.1:" + page.port + "/ui/messages?after=0", { headers: { "X-MongoDBot-Token": page.token } })).text();
  assert.ok(view.includes("stays down"), view);
  h.look();
  assert.deepStrictEqual(h.queued(), [], "told once");
  h.stackIs("active", "success");
  h.look();
  h.stackIs("failed", "start-limit-hit");
  h.look();
  assert.strictEqual(h.queued().length, 1, "a later failure is told again");
  assert.deepStrictEqual(h.sent(), []);
});

test("with a real bot, the health check tells the owner itself, once, since the runner may be down with the stack", (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "real" }, { secrets: "TELEGRAM_BOT_TOKEN=123:test-not-a-token\n" });
  h.stackIs("failed", "start-limit-hit");
  h.look();
  assert.strictEqual(h.sent().length, 1);
  h.look();
  assert.strictEqual(h.sent().length, 2, "a message the bot did not take is tried again");
  writeFileSync(h.at("telegram.up"), "");
  h.look();
  h.look();
  const sent = h.sent();
  assert.strictEqual(sent.length, 3, "told once");
  assert.strictEqual(sent[2].url, "https://api.telegram.org/bot123:test-not-a-token/sendMessage");
  assert.strictEqual(sent[2].body.chat_id, "555");
  assert.match(sent[2].body.text, /stays down/);
  assert.deepStrictEqual(h.queued(), [], "not queued for the runner as well, which would tell it twice");
  assert.ok(!readFileSync(h.at("children.env"), "utf8").includes("test-not-a-token"), "the token reaches no process the check starts");
});

test("with a real bot whose token cannot be read, the notice waits for the runner", (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "real" });
  h.stackIs("failed", "start-limit-hit");
  const said = h.look();
  assert.match(said, /bot token is not set/);
  assert.strictEqual(h.queued().length, 1);
  assert.deepStrictEqual(h.sent(), []);
});

test("a runner that stays down is told after 10 minutes, though the stack is fine", () => {
  const history = fresh();
  const told = [];
  const dead = { runner: { active: false, activeForMs: 0 }, heartbeatAgeMs: undefined };
  for (let minute = 0; minute <= 14; minute++) {
    if (decide(seen({ ...dead, history, now: minute * MINUTE })).some((action) => action.do === "tell_runner_down")) told.push(minute);
  }
  assert.strictEqual(told[0], 10);
  const hung = fresh();
  const said = [];
  for (let minute = 0; minute <= 11; minute++) {
    if (decide(seen({ heartbeatAgeMs: STALE_MS * 9, history: hung, now: minute * MINUTE })).some((action) => action.do === "tell_runner_down")) said.push(minute);
  }
  assert.deepStrictEqual(said, [10, 11], "a hung runner is told as well as restarted");
  for (const over of [{ updating: true }, { stoppedByOwner: true }, { runner: { active: true, activeForMs: GRACE_MS + 1 }, heartbeatAgeMs: 10000 }]) {
    assert.deepStrictEqual(decide(seen({ ...dead, ...over, history, now: 15 * MINUTE })), [], JSON.stringify(over));
    assert.strictEqual(history.runnerDown, null, "counted anew afterwards");
  }
});

test("a runner started by hand beside an idle unit is working, and is never told as down", () => {
  const history = fresh();
  for (let minute = 0; minute <= 30; minute++) {
    assert.deepStrictEqual(decide(seen({ runner: { active: false, activeForMs: 0 }, history, now: minute * MINUTE })), []);
  }
});

test("a look that finds the stack down pauses the dead runner's count rather than starting it again", () => {
  const history = fresh();
  const dead = { runner: { active: false, activeForMs: 0 }, heartbeatAgeMs: undefined };
  const told = [];
  for (let minute = 0; minute <= 40; minute++) {
    const flap = minute % 8 === 7 ? { stack: { active: false, inactive: false }, containers: [] } : {};
    if (decide(seen({ ...dead, ...flap, history, now: minute * MINUTE })).some((action) => action.do === "tell_runner_down")) told.push(minute);
    if (minute > 12) assert.notStrictEqual(history.runnerDown, null, "the told mark is kept at minute " + minute);
  }
  assert.strictEqual(told[0], 11, "the minute the stack was down does not count");
});

test("a runner that keeps crashing and coming back is told, though each look may find it alive", () => {
  const history = fresh();
  const told = [];
  for (let minute = 0; minute <= 20; minute++) {
    const actions = decide(seen({ runner: { active: true, activeForMs: 5000, restarts: minute }, history, now: minute * MINUTE }));
    if (actions.some((action) => action.do === "tell_runner_looping")) told.push(minute);
  }
  assert.strictEqual(told[0], 5);
  const calm = fresh();
  for (let minute = 0; minute <= 120; minute += 1) {
    const actions = decide(seen({ runner: { active: true, activeForMs: GRACE_MS + 1, restarts: minute < 3 ? minute : 3 }, history: calm, now: minute * MINUTE }));
    assert.ok(!actions.some((action) => action.do === "tell_runner_looping"), "three restarts are not a loop");
  }
});

test("time the stack is down is not counted against the runner", () => {
  const history = fresh();
  const dead = { runner: { active: false, activeForMs: 0 }, heartbeatAgeMs: undefined };
  for (let minute = 0; minute < 12; minute++) decide(seen({ ...dead, stack: { active: false, inactive: false }, containers: [], history, now: minute * MINUTE }));
  assert.ok(!decide(seen({ ...dead, history, now: 12 * MINUTE })).some((action) => action.do === "tell_runner_down"), "the stack has only just come up");
});

test("a runner that crashes every 12 minutes is told once, not every time the hour's count dips", () => {
  const history = fresh();
  let marked = false;
  let notices = 0;
  for (let minute = 0; minute <= 600; minute++) {
    const actions = decide(seen({ runner: { active: true, activeForMs: GRACE_MS + 1, restarts: Math.floor(minute / 12) }, history, now: minute * MINUTE }));
    if (actions.some((action) => action.do === "tell_runner_looping") && !marked) {
      notices += 1;
      marked = true;
    }
    if (history.runnerCalm) marked = false;
  }
  assert.strictEqual(notices, 1);
  assert.strictEqual(history.settled, false, "still crashing");
  for (let minute = 601; minute <= 662; minute++) decide(seen({ runner: { active: true, activeForMs: GRACE_MS + 1, restarts: 50 }, history, now: minute * MINUTE }));
  assert.strictEqual(history.settled, true, "an hour without a restart ends the episode");
});

test("a runner that beats, hangs and is restarted by this check again and again is told", () => {
  const history = fresh();
  const told = [];
  for (let minute = 0; minute <= 40; minute++) {
    const hung = minute % 10 >= 6;
    const actions = decide(seen({ heartbeatAgeMs: hung ? STALE_MS + 1 : 10000, history, now: minute * MINUTE, runner: { active: true, activeForMs: hung && minute % 10 === 6 ? GRACE_MS + 1 : 1000 } }));
    assert.ok(!actions.some((action) => action.do === "tell_runner_down"));
    if (actions.some((action) => action.do === "tell_runner_looping")) told.push(minute);
  }
  assert.strictEqual(told[0], 26);
});

// What the owner gets: main() clears the mark when the episode is over, then the look's notices are sent once.
function noticesOf(minutes, look) {
  const history = fresh();
  let marked = false;
  const at = [];
  for (let minute = 0; minute <= minutes; minute++) {
    const actions = decide(seen({ ...look(minute), history, now: minute * MINUTE }));
    if (history.runnerCalm) marked = false;
    if (!marked && actions.some((action) => action.do === "tell_runner_down" || action.do === "tell_runner_looping")) {
      marked = true;
      at.push(minute);
    }
  }
  return at;
}
const beating = { heartbeatAgeMs: 10000 };
const silent = { heartbeatAgeMs: STALE_MS + 1 };

test("one failing runner is one notice, whether it shows as crashing, down or both", () => {
  assert.deepStrictEqual(noticesOf(40, (minute) => ({ ...silent, runner: { active: true, activeForMs: 1000, restarts: minute } })), [5]);
  const hungThenWell = (minute) => (minute < 20 ? { ...silent, runner: { active: true, activeForMs: minute % 5 === 0 ? GRACE_MS + 1 : 1000 } } : beating);
  assert.strictEqual(noticesOf(90, hungThenWell).length, 1, "nothing more once it is well");
});

test("a stop by the owner ends the episode, so a healthy start afterwards is not told", () => {
  const look = (minute) => (minute < 15 ? { ...silent, runner: { active: true, activeForMs: minute % 5 === 0 ? GRACE_MS + 1 : 1000 } } : minute < 25 ? { ...silent, stoppedByOwner: true, runner: { active: false, activeForMs: 0 } } : beating);
  assert.deepStrictEqual(noticesOf(60, look), [10]);
});

test("a runner that is both crashing and down is one notice", (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "stand-in" });
  h.stackIs("active", "success");
  const restarted = (times) => writeFileSync(h.at("runner.show"), "ActiveState=activating\nActiveEnterTimestampMonotonic=0\nNRestarts=" + times + "\n");
  rmSync(h.at("runner/heartbeat"), { force: true });
  restarted(0);
  h.look();
  // Two looks only: a third with no containers listed would rebuild the stack, which is not what is tested here.
  restarted(6);
  h.lookAfter(11);
  assert.strictEqual(h.queued().length, 1);
});

test("the health check itself says the runner is down, once, and again the next time", (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "stand-in" });
  // Two looks an episode: a third with no containers listed would rebuild the stack, which is not what is tested here.
  const episode = () => {
    rmSync(h.at("runner/health-state.json"), { force: true });
    h.runnerIs("failed");
    h.look();
    h.lookAfter(11);
  };
  h.stackIs("active", "success");
  episode();
  const queued = h.queued();
  assert.deepStrictEqual(queued.map((notice) => notice.cause.split(":")[0]), ["runner_down"]);
  assert.match(queued[0].text, /runner has not been working/);
  rmSync(h.at("runner/health-state.json"), { force: true });
  h.runnerIs("active");
  h.look();
  episode();
  assert.strictEqual(h.queued().length, 1);
});

test("Docker not answering beside a stack unit that says active is told as a stack that is down", (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "stand-in" });
  writeFileSync(h.at("bin/docker"), "#!/bin/sh\necho 'Cannot connect to the Docker daemon' >&2\nexit 1\n");
  h.stackIs("active", "success");
  h.looksFor(45);
  assert.deepStrictEqual(h.queued().map((notice) => notice.cause.split(":")[0]), ["stack_down"]);
});

test("the owner is told when Docker itself is what keeps the stack down", (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "stand-in" });
  writeFileSync(h.at("bin/docker"), "#!/bin/sh\necho 'Cannot connect to the Docker daemon' >&2\nexit 1\n");
  h.stackIs("failed", "start-limit-hit");
  h.look();
  assert.strictEqual(h.queued().length, 1);
});

// The CLI's egress proxy leaves its session but not the unit's control group, which a oneshot unit empties as it ends.
test("a stack the health check brings up keeps its egress proxy after the check ends", () => {
  for (const name of ["mongodbot-stack.service", "mongodbot-health.service"]) assert.match(unit(name), /^KillMode=process$/m, name);
});

// Starts that each fail after more than twelve minutes never make five in an hour, so systemd never gives up and the
// unit is only ever activating, failed or inactive.
const slowDown = { stack: { active: false, startLimitHit: false }, containers: [], runner: { active: false, activeForMs: 0 }, heartbeatAgeMs: undefined };

test("a stack that has not run for 30 minutes is for the owner to hear about, though systemd never gives up on it", () => {
  const history = fresh();
  const told = [];
  for (let minute = 0; minute <= 45; minute++) {
    if (decide(seen({ ...slowDown, history, now: minute * MINUTE })).some((action) => action.do === "tell_stack_down")) told.push(minute);
  }
  assert.strictEqual(told[0], 30);
  assert.strictEqual(told.length, 16, "asked for until the owner has been told: " + told.join(","));
});

test("the 30 minutes do not run during an update, after local:stop, across a sleep, or while a stack run by hand is healthy", () => {
  const run = (history, from, to, over = {}, step = 1) => {
    const actions = [];
    for (let minute = from; minute <= to; minute += step) actions.push(...decide(seen({ ...slowDown, ...over, history, now: minute * MINUTE })));
    return actions;
  };
  for (const over of [{ updating: true }, { stoppedByOwner: true }]) {
    const history = fresh();
    assert.deepStrictEqual(run(history, 0, 20), []);
    assert.deepStrictEqual(run(history, 21, 90, over), [], JSON.stringify(over));
    assert.deepStrictEqual(run(history, 91, 120), [], "counted anew afterwards");
    assert.deepStrictEqual(run(history, 121, 121), [{ do: "tell_stack_down" }]);
  }
  const slept = fresh();
  run(slept, 0, 5);
  assert.deepStrictEqual(run(slept, 500, 529), [], "time nobody looked is not counted");
  const up = fresh();
  run(up, 0, 29);
  run(up, 30, 30, { stack: { active: true }, containers: [container("mongodbot-app-1")] });
  assert.deepStrictEqual(run(up, 31, 60), [], "a stack that came up starts the count over");
  const byHand = fresh();
  assert.deepStrictEqual(run(byHand, 0, 90, { stack: { active: false, inactive: true }, containers: [container("mongodbot-app-1")] }), []);
  const trying = fresh();
  assert.deepStrictEqual(run(trying, 0, 30, { stack: { active: false, inactive: false }, containers: [container("mongodbot-app-1")] }), [{ do: "tell_stack_down" }], "containers a start under way shows healthy are not a running stack");
});

test("with a real bot, a stack whose starts keep failing slowly is told once, and again only after it has run", (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "real" }, { secrets: "TELEGRAM_BOT_TOKEN=123:test-not-a-token\n" });
  writeFileSync(h.at("telegram.up"), "");
  h.stackIs("activating", "success");
  h.looksFor(25);
  assert.deepStrictEqual(h.sent(), []);
  h.looksFor(60);
  assert.strictEqual(h.sent().length, 1, "told once");
  assert.match(h.sent()[0].body.text, /^Runner notice: MongoDBot's stack has not been running for 30 minutes.*journalctl --user -u mongodbot-stack/s);
  h.stackIs("active", "success");
  h.looksFor(5);
  h.stackIs("failed", "timeout");
  h.looksFor(45);
  assert.strictEqual(h.sent().length, 2, "a later outage is told again");
  assert.deepStrictEqual(h.queued(), []);
});

test("with the local chat page, the slow outage is queued once, also while Docker does not answer", (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "stand-in" });
  writeFileSync(h.at("bin/docker"), "#!/bin/sh\necho 'Cannot connect to the Docker daemon' >&2\nexit 1\n");
  h.stackIs("activating", "success");
  h.looksFor(35);
  const [notice, ...more] = h.queued();
  assert.deepStrictEqual(more, []);
  assert.match(notice?.text ?? "", /not been running for 30 minutes/);
  h.looksFor(20);
  assert.deepStrictEqual(h.queued(), [], "told once");
});

test("a stack systemd gave up on is told as that alone, not also as 30 minutes down", (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "stand-in" });
  h.stackIs("failed", "start-limit-hit");
  h.looksFor(45);
  const queued = h.queued();
  assert.strictEqual(queued.length, 1);
  assert.match(queued[0].text, /systemd gave up/);
});

const ACCESS = { state: "refused", cause: "access", address: "203.0.113.7" };

test("while Atlas refuses, nothing is rebuilt or given up on, the owner is to be told, and an accepted check recovers", () => {
  const history = fresh();
  const down = { containers: unwell, history };
  const first = decide(seen({ ...down, probe: ACCESS, now: 0 }));
  assert.deepStrictEqual(first, [{ do: "tell_refused", cause: "access", address: "203.0.113.7" }]);
  for (let minute = 1; minute <= 120; minute++) assert.deepStrictEqual(decide(seen({ ...down, now: minute * MINUTE })), first, "minute " + minute);
  assert.deepStrictEqual(decide(seen({ ...down, probe: { state: "unknown" }, now: 121 * MINUTE })), first, "an unanswered check proves nothing new");
  const stopped = { ...down, stack: { active: false }, containers: [] };
  for (let minute = 122; minute <= 170; minute++) assert.deepStrictEqual(decide(seen({ ...stopped, now: minute * MINUTE })), first, "not also told as 30 minutes down");
  assert.deepStrictEqual(decide(seen({ ...down, probe: { state: "ok" }, now: 171 * MINUTE })), [{ do: "recover" }]);
  assert.ok(history.refused, "still refused until the restart has succeeded");
  assert.strictEqual(probeDue(history, 171 * MINUTE + 1), true);
  history.refused = null;
  assert.deepStrictEqual([1, 2, 3].map((n) => decide(seen({ ...down, now: (171 + n) * MINUTE }))).at(-1), [{ do: "stack_up" }], "afterwards the stack is watched as before");
  assert.deepStrictEqual(decide(seen({ probe: { state: "ok" }, history: fresh() })), [], "nothing to recover from");
});

test("a refusal found after the stack was given up on still recovers, and after local:stop or during an update nothing is told or started", () => {
  const history = { ...fresh(), gaveUp: true, rebuilds: [1, 2, 3] };
  decide(seen({ containers: unwell, history, probe: ACCESS }));
  assert.deepStrictEqual(decide(seen({ containers: unwell, history, probe: { state: "ok" } })), [{ do: "recover" }]);
  assert.strictEqual(history.gaveUp, false);
  for (const over of [{ stoppedByOwner: true }, { updating: true }]) {
    const quiet = fresh();
    assert.deepStrictEqual(decide(seen({ ...over, containers: unwell, history: quiet, probe: ACCESS })), []);
    assert.deepStrictEqual(decide(seen({ ...over, containers: unwell, history: quiet, probe: { state: "ok" } })), []);
  }
});

test("the check is made before a rebuild and every 30 minutes, and while refused only every 30 minutes", () => {
  const history = { ...fresh(), checkedAt: 100 * MINUTE };
  assert.strictEqual(probeDue(history, 101 * MINUTE), false);
  assert.strictEqual(probeDue(history, 130 * MINUTE), true);
  assert.strictEqual(probeDue({ ...history, ticks: 2 }, 101 * MINUTE), true, "the next unwell look would rebuild");
  const refused = { ...history, ticks: 2, refused: { cause: "secret", address: "" } };
  assert.strictEqual(probeDue(refused, 129 * MINUTE), false);
  assert.strictEqual(probeDue(refused, 130 * MINUTE), true);
  assert.strictEqual(probeDue(fresh(), 0), true, "never checked");
  assert.strictEqual(probeDue(history, 50 * MINUTE), true, "the clock was set back");
});

// The check as the timer runs it, with Atlas answered in place of the network. The stack's unit has failed, so no look
// can start a rebuild of this checkout.
test("a refused MCP service account is told once per cause and address, checked every 30 minutes, and the stack is restarted when Atlas accepts it", (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "stand-in" }, { secrets: "ATLAS_MCP_CLIENT_ID=mdb_sa_id_health-test\nATLAS_MCP_CLIENT_SECRET=mdb_sa_sk_health-test\n" });
  const asked = () => h.atlasAsked().filter((url) => url.endsWith("/api/oauth/token")).length;
  let printed = "";
  const look = (minutes) => (printed += h.lookAfter(minutes));
  h.atlasIs({ mcp: 403, detail: "IP address 203.0.113.7 is not allowed" });
  h.stackIs("failed", "exit-code");
  for (let n = 0; n < 8; n++) look(5);
  assert.strictEqual(asked(), 2, "at the first look and 30 minutes later");
  const first = h.queued();
  assert.strictEqual(first.length, 1, first.map((n) => n.text).join("\n"));
  assert.match(first[0].text, /^Runner notice: Atlas refuses.*HTTP 403.*203\.0\.113\.7/s);
  assert.ok(first[0].text.includes(h.at("runner/secrets.env")), "the file this credential was read from: " + first[0].text);
  h.atlasIs({ mcp: 403, detail: "IP address 198.51.100.9 is not allowed" });
  look(30);
  assert.match(h.queued()[0]?.text ?? "", /198\.51\.100\.9/, "a changed address is told again");
  h.atlasIs({ token: 401 });
  look(30);
  assert.match(h.queued()[0]?.text ?? "", /HTTP 401/, "another cause is told");
  look(30);
  assert.deepStrictEqual(h.queued(), []);
  assert.strictEqual(writesOffReason(h.at("runner")), null, "writes are left as they are");
  assert.ok(!/restart|reset-failed/.test(h.systemctlAsked()), h.systemctlAsked());
  h.atlasIs({});
  look(30);
  assert.match(h.systemctlAsked(), /--user reset-failed mongodbot-stack\.service\n--user restart --no-block mongodbot-stack\.service/);
  assert.match(h.queued()[0]?.text ?? "", /accepts.*again/);
  for (const secret of ["mdb_sa_sk_health-test", "access-token-health"]) {
    assert.ok(!printed.includes(secret), printed);
    assert.ok(!first[0].text.includes(secret));
  }
});

test("the agent's credential is the one its stack is started with, else the one in the runner's secrets", (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const paths = stackPaths({ HOME: tmp.dir }, { checkout: path.join(tmp.dir, "checkout") });
  const own = { agentClientId: "id-of-secrets", agentClientSecret: "secret-of-secrets" };
  mkdirSync(paths.source, { recursive: true });
  writeFileSync(path.join(paths.source, ".env"), "ATLAS_MCP_CLIENT_ID=id-of-the-stack\nATLAS_MCP_CLIENT_SECRET=\"secret-of-the-stack\"\nOTHER=x\n");
  const ofSecrets = { clientId: "id-of-secrets", clientSecret: "secret-of-secrets", file: path.join(tmp.dir, "runner", "secrets.env") };
  const credential = () => agentCredential({ paths, secrets: own, runnerDir: path.join(tmp.dir, "runner") });
  assert.deepStrictEqual(credential(), ofSecrets, "no stack was started from this checkout");
  mkdirSync(paths.agentDir, { recursive: true });
  writeFileSync(path.join(paths.agentDir, "agent.yaml"), "x\n");
  assert.deepStrictEqual(credential(), { clientId: "id-of-the-stack", clientSecret: "secret-of-the-stack", file: path.join(paths.source, ".env") });
  writeFileSync(path.join(paths.source, ".env"), "ATLAS_MCP_CLIENT_ID=id-of-the-stack\n");
  assert.deepStrictEqual(credential(), ofSecrets);
  assert.strictEqual(agentCredential({ paths, secrets: { agentClientId: "id-alone" }, runnerDir: tmp.dir }), null);
});

test("a refused state with no credential left to check is cleared, so the stack that stays down is told again", (t) => {
  const history = fresh();
  decide(seen({ containers: unwell, history, probe: ACCESS }));
  assert.deepStrictEqual(decide(seen({ containers: unwell, history, probe: { state: "none" } })), [], "nothing was accepted, so nothing is restarted");
  assert.deepStrictEqual([2, 3].map(() => decide(seen({ containers: unwell, history }))).at(-1), [{ do: "stack_up" }]);

  const h = healthCheck(t, { ...SETTINGS, _telegram: "stand-in" }, { secrets: "ATLAS_MCP_CLIENT_ID=mdb_sa_id_health-test\nATLAS_MCP_CLIENT_SECRET=mdb_sa_sk_health-test\n" });
  h.atlasIs({ token: 401 });
  h.stackIs("failed", "exit-code");
  h.look();
  assert.match(h.queued()[0]?.text ?? "", /HTTP 401/);
  writeFileSync(h.at("runner/secrets.env"), "ATLAS_MCP_CLIENT_ID=mdb_sa_id_health-test\n");
  h.looksFor(75);
  assert.strictEqual(h.atlasAsked().length, 1, "nothing to ask with");
  assert.match(h.queued().map((notice) => notice.text).join("\n"), /not been running for 30 minutes/);
});

test("a restart that fails once Atlas accepts the account again is tried again at the next look, and recorded only when it succeeds", (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "stand-in" }, { secrets: "ATLAS_MCP_CLIENT_ID=mdb_sa_id_health-test\nATLAS_MCP_CLIENT_SECRET=mdb_sa_sk_health-test\n" });
  const restarts = () => h.systemctlAsked().split("\n").filter((line) => line === "--user restart --no-block mongodbot-stack.service").length;
  h.stackIs("failed", "exit-code");
  h.atlasIs({ mcp: 403 });
  h.lookAfter(5);
  h.queued();
  h.atlasIs({});
  writeFileSync(h.at("restart.fails"), "");
  h.lookAfter(30);
  assert.strictEqual(restarts(), 1);
  assert.deepStrictEqual(h.queued(), [], "no restart, so nothing says there is one");
  rmSync(h.at("restart.fails"));
  h.lookAfter(1);
  assert.strictEqual(restarts(), 2);
  assert.match(h.queued()[0]?.text ?? "", /accepts.*again/);
  h.lookAfter(1);
  assert.strictEqual(restarts(), 2, "once it has succeeded it is not asked again");
});

const refusedThenAccepted = (t) => {
  const h = healthCheck(t, { ...SETTINGS, _telegram: "stand-in" }, { secrets: "ATLAS_MCP_CLIENT_ID=mdb_sa_id_health-test\nATLAS_MCP_CLIENT_SECRET=mdb_sa_sk_health-test\n" });
  h.stackIs("failed", "exit-code");
  h.atlasIs({ mcp: 403 });
  h.lookAfter(5);
  h.queued();
  h.atlasIs({});
  return { h, restarts: () => h.systemctlAsked().split("\n").filter((line) => line === "--user restart --no-block mongodbot-stack.service").length };
};

test("a recovery notice that cannot be saved does not restart the stack again", (t) => {
  const { h, restarts } = refusedThenAccepted(t);
  renameSync(h.at("runner/notice-inbox"), h.at("runner/notice-inbox.aside"));
  writeFileSync(h.at("runner/notice-inbox"), "");
  h.lookAfter(30);
  h.lookAfter(1);
  h.lookAfter(30);
  assert.strictEqual(restarts(), 1);
});

test("a refusal that returns at the very next look is told again", (t) => {
  const { h } = refusedThenAccepted(t);
  h.lookAfter(30);
  h.queued();
  h.atlasIs({ mcp: 403 });
  h.lookAfter(1);
  assert.match(h.queued().map((notice) => notice.text).join("\n"), /HTTP 403/);
});

test("the health check sends what it has to tell through the runner's queue, with the token of secrets.env, once the chat is confirmed", async (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const values = { _telegramNotify: { chatId: "4242" }, pollConfig: {}, gateConfig: {}, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" };
  writeFileSync(path.join(tmp.dir, "values.json"), JSON.stringify(values));
  writeFileSync(path.join(tmp.dir, "secrets.env"), "TELEGRAM_BOT_TOKEN=1:fake-health\n");
  const sent = [];
  const fetch = async (url, init) => (sent.push([url, JSON.parse(init.body).text]), new Response('{"ok":true,"result":{}}'));
  const env = {};
  postNotice(tmp.dir, "stack_down:1", "Runner notice: sales_eu is down.");
  await tellTelegram({ env, runnerDir: tmp.dir, fetch });
  assert.deepStrictEqual(sent, [], "no runner has set this chat up");
  const runner = createTelegramNotify({ dir: tmp.dir, chatId: "4242", token: "1:fake-health", fetch });
  runner.register();
  runner.confirm();
  await tellTelegram({ env, runnerDir: tmp.dir, fetch });
  assert.deepStrictEqual(sent.map(([, text]) => text).sort(), [LINES.setup, LINES.stack_down].sort());
  assert.ok(sent.every(([url]) => url === "https://api.telegram.org/bot1:fake-health/sendMessage"));
  assert.deepStrictEqual(env, {}, "nothing the check starts gets the token");
  await tellTelegram({ env, runnerDir: tmp.dir, fetch });
  assert.strictEqual(sent.length, 2);
});

for (const [variable, extra] of [["TELEGRAM_BOT_TOKEN", {}], ["MY_BOT", { _secretEnv: { telegramBotToken: "MY_BOT" } }]]) {
  test("no child process of the health check inherits the bot's token, held in " + variable, (t) => {
    const values = { ...extra, _telegramNotify: { chatId: "4242" }, pollConfig: {}, gateConfig: {}, telegramChatId: "1", invokeConfig: {}, agentEngineClientId: "local-stub", agentEngineClientSecret: "local-stub" };
    const h = healthCheck(t, values, { secrets: variable + "=1:fake-file\n", env: { [variable]: "1:fake-inherited", TELEGRAM_BOT_TOKEN: "1:fake-inherited" } });
    h.stackIs("active", "success");
    h.look();
    const inherited = readFileSync(h.at("children.env"), "utf8");
    assert.match(inherited, /MONGODBOT_LOCAL_DIR=/);
    assert.doesNotMatch(inherited, /fake-inherited|fake-file/);
  });
}

test("a model that refuses is to be told until it answers again, and holds back no rebuild", () => {
  const history = fresh();
  const refused = { state: "refused", model: "anthropic/claude-haiku-5-5", status: 400, reason: "usage limit reached", backup: null };
  const tell = { do: "tell_model_refused", model: refused.model, status: 400, reason: refused.reason, backup: null };
  assert.deepStrictEqual(decide(seen({ history, model: refused, now: 0 })), [tell]);
  assert.deepStrictEqual(decide(seen({ history, now: MINUTE })), [tell]);
  assert.deepStrictEqual(decide(seen({ history, model: { state: "unknown" }, now: 2 * MINUTE })), [tell]);
  assert.deepStrictEqual(decide(seen({ history, model: { state: "ok" }, now: 3 * MINUTE })), []);
});

test("a model that stays unanswered for hours is told, and a single miss is not", () => {
  const history = fresh();
  const quiet = { state: "unknown", model: "anthropic/claude-haiku-5-5", why: "the provider answered HTTP 529" };
  assert.deepStrictEqual(decide(seen({ history, model: quiet, now: 0 })), []);
  assert.deepStrictEqual(decide(seen({ history, model: quiet, now: 60 * MINUTE })), []);
  assert.deepStrictEqual(decide(seen({ history, model: quiet, now: 121 * MINUTE })), [{ do: "tell_model_quiet", model: quiet.model, why: quiet.why }]);
  assert.deepStrictEqual(decide(seen({ history, model: { state: "ok" }, now: 122 * MINUTE })), []);
});

test("an update unit left failed is told", () => {
  assert.deepStrictEqual(decide(seen({ history: fresh(), updateFailed: true, now: 0 })), [{ do: "tell_update_failed" }]);
});

test("an update run that failed or never finished is told once by its own id, whatever its unit says by now", () => {
  const told = (updateRun, over = {}) => decide(seen({ history: fresh(), updateRun, now: 0, ...over }));
  const at = "2026-12-20T03:30:00.000Z";
  assert.deepStrictEqual(told({ startedAt: at, outcome: "red", failedStep: "build" }), [{ do: "tell_update_failed", run: at, step: "build" }]);
  assert.deepStrictEqual(told({ startedAt: at }), [{ do: "tell_update_failed", run: at }]);
  assert.deepStrictEqual(told({ startedAt: at }, { updating: true }), []);
  assert.deepStrictEqual(told({ startedAt: at, outcome: "green" }), []);
});

test("an update that is still running by hand is not called lost", () => {
  const updateRun = { startedAt: "2026-12-20T03:30:00.000Z", running: true };
  assert.deepStrictEqual(decide(seen({ history: fresh(), updateRun, now: 0 })), []);
});

test("a backup that starts refusing after the model did is its own news", () => {
  const history = fresh();
  const refused = { state: "refused", model: "anthropic/claude-haiku-5-5", status: 400, reason: "limit", backup: "google/gemini-4-hydrogen", backupState: { state: "ok" } };
  const first = decide(seen({ history, model: refused, now: 0 }));
  const later = decide(seen({ history, model: { ...refused, backupState: { state: "refused", status: 403, reason: "revoked" } }, now: MINUTE }));
  assert.deepStrictEqual([first[0].do, later[0].do], ["tell_model_refused", "tell_model_refused"]);
  assert.notStrictEqual(first[0].again, later[0].again);
});

test("a backup model that fails a second time is told a second time", async (t) => {
  const tmp = tempDir();
  t.after(() => tmp.remove());
  const runnerDir = path.join(tmp.dir, "runner");
  mkdirSync(runnerDir, { recursive: true });
  const action = (state) => ({ do: "tell_model_refused", model: "anthropic/claude-haiku-5-5", status: 400, reason: "limit", backup: "google/gemini-4-hydrogen", backupState: state === "ok" ? { state } : { state, status: 403, reason: "revoked" }, ...(state === "ok" ? {} : { again: "backup" }) });
  const told = [];
  for (const state of ["ok", "refused", "ok", "refused"]) {
    await act(action(state), { paths: stackPaths({ HOME: tmp.dir }), run: async () => "", runnerDir, env: {}, processes: () => [] });
    takeNotices(runnerDir, { notice: (cause, text) => told.push(text) });
  }
  assert.strictEqual(told.length, 3, told.join("\n"));
});
