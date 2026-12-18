import assert from "node:assert";
import test from "node:test";

import { BOUNDARY_SLACK_MS, FUNCTION_TIMEOUT_MS, createScheduler, cronMatches, loadScheduledTriggers } from "./schedule.mjs";
import { runFunction } from "./runner.mjs";
import { APP, NODE10, node10Skip, sleep, tempDir, writeFunction } from "./testSupport.mjs";
import { zonedGateConfig } from "./zones.mjs";
import dailyJob from "../../../atlas-app/lib/gate/dailyJob.js";

const { runWindow } = dailyJob;

const at = (iso) => new Date(iso);

test("the shipped scheduled triggers load with their cron expressions", () => {
  const triggers = loadScheduledTriggers(APP + "/triggers");
  assert.deepStrictEqual(
    triggers.map((t) => [t.name, t.schedule]).sort(),
    [["advisor", "*/15 * * * *"], ["brief", "*/15 * * * *"], ["deadman", "0 * * * *"], ["gate", "*/5 * * * *"], ["reconcile", "* * * * *"], ["sweep", "2,32 * * * *"], ["telegramPoll", "* * * * *"]]
  );
});

// The first firing of a local date at which the Function's own gate finds the job due, as a local time of day.
function firstDue(trigger, zone, date, due) {
  const start = Date.parse(date + "T00:00:00Z") - 24 * 60 * 60000;
  for (let at = start; at < start + 72 * 60 * 60000; at += 60000) {
    if (!cronMatches(trigger.schedule, new Date(at))) continue;
    const window = runWindow(at, zonedGateConfig({ timeZone: zone }, at), due);
    if (window.date === date && window.minute >= Number(due.slice(0, 2)) * 60 + Number(due.slice(3))) return new Date(window.minute * 60000).toISOString().slice(11, 16);
  }
  return null;
}

test("the shipped advisor and brief first fire at exactly 06:45 and 07:00 local time, in zones offset by half and quarter hours and on the days clocks change", () => {
  const triggers = Object.fromEntries(loadScheduledTriggers(APP + "/triggers").map((t) => [t.name, t]));
  const days = {
    UTC: ["2026-12-14"],
    "Asia/Jerusalem": ["2026-12-14", "2027-03-26", "2027-10-31"],
    "Asia/Hebron": ["2026-12-14"],
    "Asia/Kolkata": ["2026-12-14"],
    "Asia/Kathmandu": ["2026-12-14"],
    "America/St_Johns": ["2026-12-14", "2027-03-14", "2027-11-07"],
    "Australia/Lord_Howe": ["2027-04-04", "2027-07-01", "2027-10-03"],
    "Pacific/Chatham": ["2026-12-14", "2027-04-04", "2027-09-26"],
    "Pacific/Marquesas": ["2026-12-14"],
  };
  for (const [zone, dates] of Object.entries(days)) {
    for (const date of dates) {
      assert.deepStrictEqual([firstDue(triggers.advisor, zone, date, "06:45"), firstDue(triggers.brief, zone, date, "07:00")], ["06:45", "07:00"], zone + " " + date);
    }
  }
});

test("cron fields match on UTC minute boundaries: */5, every minute, minute 0 each hour, lists, ranges, steps", () => {
  assert.strictEqual(cronMatches("*/5 * * * *", at("2026-11-22T07:05:00Z")), true);
  assert.strictEqual(cronMatches("*/5 * * * *", at("2026-11-22T07:07:00Z")), false);
  assert.strictEqual(cronMatches("* * * * *", at("2026-11-22T07:07:00Z")), true);
  assert.strictEqual(cronMatches("0 * * * *", at("2026-11-22T08:00:00Z")), true);
  assert.strictEqual(cronMatches("0 * * * *", at("2026-11-22T08:01:00Z")), false);
  assert.strictEqual(cronMatches("0,30 9-10 * * *", at("2026-11-22T10:30:00Z")), true);
  assert.strictEqual(cronMatches("0,30 9-10 * * *", at("2026-11-22T11:30:00Z")), false);
  assert.strictEqual(cronMatches("*/20 */6 * * *", at("2026-11-22T12:40:00Z")), true);
  assert.strictEqual(cronMatches("0 0 22 11 0", at("2026-11-22T00:00:00Z")), true, "2026-11-22 is a Sunday (weekday 0)");
  assert.throws(() => cronMatches("* * * *", at("2026-11-22T00:00:00Z")), /five fields/);
});

test("the time zone is UTC even when the process runs in another zone", () => {
  const was = process.env.TZ;
  process.env.TZ = "Asia/Kolkata";
  try {
    const when = at("2026-11-22T07:00:00Z");
    assert.strictEqual(when.getMinutes(), 30, "the local minute differs, so a local-time implementation would fail below");
    assert.strictEqual(cronMatches("0 * * * *", when), true);
    assert.strictEqual(cronMatches("0 7 * * *", when), true);
    assert.strictEqual(cronMatches("30 12 * * *", when), false);
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
});

function schedulerWith(run, extra = {}) {
  const log = [];
  const scheduler = createScheduler({
    triggers: [
      { name: "gate", schedule: "*/5 * * * *" },
      { name: "telegramPoll", schedule: "* * * * *" },
      { name: "deadman", schedule: "0 * * * *" },
    ],
    run,
    ...extra,
  });
  scheduler.events.on("start", (e) => log.push(["start", e.trigger]));
  scheduler.events.on("skip", (e) => log.push(["skip", e.trigger, e.reason]));
  scheduler.events.on("end", (e) => log.push(["end", e.trigger, e.ok]));
  return { scheduler, log };
}

test("a tick starts exactly the triggers that are due, each with the 300 s limit", async () => {
  const calls = [];
  const { scheduler } = schedulerWith(async (name, options) => (calls.push([name, options.timeoutMs]), { ok: true }));
  await scheduler.tick(at("2026-11-22T07:05:00Z"));
  await scheduler.tick(at("2026-11-22T07:06:00Z"));
  await scheduler.tick(at("2026-11-22T08:00:00Z"));
  assert.strictEqual(FUNCTION_TIMEOUT_MS, 300000);
  assert.deepStrictEqual(calls, [
    ["gate", 300000], ["telegramPoll", 300000],
    ["telegramPoll", 300000],
    ["gate", 300000], ["telegramPoll", 300000], ["deadman", 300000],
  ]);
});

test("a tick that comes due while the same trigger still runs is skipped and logged, and the next one runs", async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let polls = 0;
  const { scheduler, log } = schedulerWith(async (name) => {
    if (name === "telegramPoll" && ++polls === 1) await held;
    return { ok: true };
  });
  const first = scheduler.tick(at("2026-11-22T07:01:00Z"));
  await scheduler.tick(at("2026-11-22T07:02:00Z"));
  assert.deepStrictEqual(log.filter((entry) => entry[0] === "skip"), [["skip", "telegramPoll", "overlap"]]);
  release();
  await first;
  await scheduler.tick(at("2026-11-22T07:03:00Z"));
  assert.strictEqual(polls, 2, "the first poll, and the one after the release; the overlapping tick started none");
});

test("a run that throws is logged as a failed end and does not stop the next tick", async () => {
  let n = 0;
  const { scheduler, log } = schedulerWith(async (name) => {
    if (name === "telegramPoll" && ++n === 1) throw new Error("boom");
    return { ok: true };
  });
  await scheduler.tick(at("2026-11-22T07:01:00Z"));
  await scheduler.tick(at("2026-11-22T07:02:00Z"));
  assert.deepStrictEqual(log.filter((e) => e[0] === "end" && e[1] === "telegramPoll").map((e) => e[2]), [false, true]);
});

function handClock(iso) {
  const clock = { at: at(iso).getTime(), timers: [], now: () => clock.at, setTimeout: (fn, ms) => (clock.timers.push({ fn, ms, at: clock.at + ms }), clock.timers.length), clearTimeout: () => {} };
  return clock;
}

test("start runs every trigger once, and forty missed minutes after a sleep run each once, not forty times", async () => {
  const clock = handClock("2026-11-22T07:00:30Z");
  const starts = [];
  const { scheduler } = schedulerWith(async () => ({ ok: true }), { clock });
  scheduler.events.on("start", (e) => starts.push([e.trigger, e.minute]));
  await scheduler.start();
  assert.deepStrictEqual(starts.map((s) => s[0]), ["telegramPoll", "gate", "deadman"], "the dead-man after the gate");
  assert.strictEqual(clock.timers[0].ms, 30000 + BOUNDARY_SLACK_MS, "the first wake is just after the next minute boundary");
  starts.length = 0;
  clock.at = at("2026-11-22T07:01:00Z").getTime();
  clock.timers.shift().fn();
  await sleep(0);
  assert.deepStrictEqual(starts.map((s) => s[0]), ["telegramPoll"]);
  starts.length = 0;
  clock.at = at("2026-11-22T07:41:07Z").getTime();
  clock.timers.shift().fn();
  await sleep(0);
  await sleep(0);
  assert.deepStrictEqual(starts.map((s) => s[0]).sort(), ["deadman", "gate", "telegramPoll"]);
  scheduler.stop();
});

test("a wake after a gap of two minutes or less is an ordinary tick", async () => {
  const clock = handClock("2026-11-22T07:01:00Z");
  const starts = [];
  const { scheduler } = schedulerWith(async () => ({ ok: true }), { clock });
  await scheduler.start();
  scheduler.events.on("start", (e) => starts.push(e.trigger));
  clock.at += 120000;
  clock.timers.shift().fn();
  await sleep(0);
  assert.deepStrictEqual(starts, ["telegramPoll"]);
  scheduler.stop();
});

test("a short stall that passes over a trigger's minute runs it once at the next wake, and every due trigger only once", async () => {
  const clock = handClock("2026-11-22T07:03:30Z");
  const starts = [];
  const { scheduler } = schedulerWith(async () => ({ ok: true }), { clock });
  await scheduler.start();
  scheduler.events.on("start", (e) => starts.push(e.trigger));
  clock.at = at("2026-11-22T07:04:00.050Z").getTime();
  clock.timers.shift().fn();
  await sleep(0);
  assert.deepStrictEqual(starts.splice(0), ["telegramPoll"]);
  clock.at = at("2026-11-22T07:06:00.020Z").getTime();
  clock.timers.shift().fn();
  await sleep(0);
  assert.deepStrictEqual(starts.splice(0), ["gate", "telegramPoll"], "07:05 was passed over");
  clock.at = at("2026-11-22T07:07:00.050Z").getTime();
  clock.timers.shift().fn();
  await sleep(0);
  assert.deepStrictEqual(starts, ["telegramPoll"], "a minute already covered is not run again");
  scheduler.stop();
});

test("a wake runs a trigger now, and any number of wakes during a run make one run after it, never two at once", async () => {
  let release;
  let block = false;
  let live = 0;
  let most = 0;
  let calls = 0;
  const { scheduler } = schedulerWith(async (name) => {
    if (!block) return { ok: true };
    assert.strictEqual(name, "telegramPoll");
    calls++;
    most = Math.max(most, ++live);
    if (calls === 1) await new Promise((resolve) => (release = resolve));
    live--;
    return { ok: true };
  }, { clock: handClock("2026-11-22T07:00:30Z") });
  await scheduler.wake("telegramPoll");
  await scheduler.start();
  block = true;
  const first = scheduler.wake("telegramPoll");
  const second = scheduler.wake("telegramPoll");
  const third = scheduler.wake("telegramPoll");
  assert.strictEqual(calls, 1);
  release();
  await Promise.all([first, second, third]);
  assert.deepStrictEqual([calls, most], [2, 1]);
  await scheduler.wake("no-such-trigger");
  scheduler.stop();
  await scheduler.wake("telegramPoll");
  assert.strictEqual(calls, 2, "no wake runs anything after stop");
});

test("in the live loop, a run that outlasts its minute stops no other trigger, and its own due tick is skipped and logged", async () => {
  let now = at("2026-11-22T07:04:30Z").getTime();
  const timers = [];
  const clock = { now: () => now, setTimeout: (fn, ms) => (timers.push({ fn, at: now + ms }), timers.length), clearTimeout: () => {} };
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const { scheduler, log } = schedulerWith(async (name) => (name === "gate" ? held : { ok: true }), { clock });
  const caughtUp = scheduler.start();
  await sleep(0);
  for (const minute of ["07:05", "07:06", "07:07", "07:08", "07:09", "07:10"]) {
    const timer = timers.shift();
    assert.ok(timer, "a timer is armed for " + minute + " while gate still runs");
    now = timer.at;
    timer.fn();
    await sleep(0);
  }
  scheduler.stop();
  release();
  await caughtUp;
  assert.strictEqual(log.filter((e) => e[0] === "start" && e[1] === "telegramPoll").length, 7, "telegramPoll ran at start and every minute");
  assert.deepStrictEqual(log.filter((e) => e[0] === "start" && e[1] === "gate").length, 1);
  assert.deepStrictEqual(log.filter((e) => e[0] === "skip"), [["skip", "gate", "catch_up"], ["skip", "gate", "catch_up"]], "gate's 07:05 and 07:10 ticks came due mid-run");
});

const nodeSkip = node10Skip();
test("a child that runs past the limit is killed, and its process is gone", { skip: nodeSkip }, async () => {
  const tmp = tempDir();
  try {
    const file = writeFunction(tmp.dir, "spin", `exports = async function () { while (true) {} };`);
    const started = Date.now();
    const result = await runFunction({ file, node10: NODE10, client: null, allowedDatabases: [], timeoutMs: 600 });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.killed, true);
    assert.match(result.error.message, /^killed: ran past 600 ms/);
    assert.ok(Date.now() - started < 5000);
    await sleep(100);
    assert.throws(() => process.kill(result.pid, 0), /ESRCH/);
  } finally {
    tmp.remove();
  }
});
