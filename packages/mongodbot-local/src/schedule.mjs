import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// scheduled-triggers.md "Cron Expressions": executed on UTC time; a Function call is limited to 300 s (functions.md "Constraints").
export const FUNCTION_TIMEOUT_MS = 300000;
// A timer can wake a few ms before the boundary, which would run the previous minute again.
export const BOUNDARY_SLACK_MS = 50;
// A wake this long after the one before means the machine slept, the clock jumped or the process stalled.
export const CLOCK_GAP_MS = 120000;
// A catch-up runs these one after another: the checks before the brief that reports them, the dead-man after the gate
// has made a tick again. The others run at once.
const IN_TURN = ["sweep", "gate", "advisor", "brief", "deadman"];

const RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
];

function fieldMatches(field, value, [low, high]) {
  return field.split(",").some((part) => {
    const [range, step] = part.split("/");
    const stride = step === undefined ? 1 : Number(step);
    let from = low;
    let to = high;
    if (range !== "*") {
      const [a, b] = range.split("-");
      from = Number(a);
      to = b === undefined ? (step === undefined ? from : high) : Number(b);
    }
    return value >= from && value <= to && (value - from) % stride === 0;
  });
}

export function cronMatches(expression, date) {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error("a cron expression has five fields: " + expression);
  const values = [date.getUTCMinutes(), date.getUTCHours(), date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCDay()];
  return fields.every((field, i) => fieldMatches(field, values[i], RANGES[i]));
}

export function loadScheduledTriggers(dir) {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => JSON.parse(readFileSync(path.join(dir, file), "utf8")))
    .filter((trigger) => trigger.type === "SCHEDULED" && trigger.disabled !== true)
    .map((trigger) => ({ name: trigger.name, schedule: trigger.config.schedule, functionName: trigger.event_processors.FUNCTION.config.function_name }));
}

const realClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) };

// At most one run per trigger at a time: a tick that comes due mid-run is skipped. Missed minutes are not replayed one by
// one: at start and after a clock gap each trigger runs once, and the Functions decide what that run still owes.
export function createScheduler({ triggers, run, clock = realClock }) {
  const events = new EventEmitter();
  const running = new Map();
  const woken = new Map();
  const catching = new Set();
  let catchingUp = null;
  let lastWake = clock.now();
  let timer = null;
  // Wakes count only between start() and stop().
  let stopped = true;
  const minuteOf = (date) => new Date(Math.floor(date.getTime() / 60000) * 60000);

  async function execute(trigger, minute) {
    const started = clock.now();
    events.emit("start", { trigger: trigger.name, minute: minute.toISOString() });
    let ok = false;
    let result;
    try {
      result = await run(trigger.functionName ?? trigger.name, { timeoutMs: FUNCTION_TIMEOUT_MS });
      ok = result?.ok !== false;
    } catch (err) {
      result = { ok: false, error: { message: String(err?.message ?? err) } };
    } finally {
      running.delete(trigger.name);
    }
    events.emit("end", { trigger: trigger.name, ok, ms: clock.now() - started, result });
  }

  function fire(trigger, minute) {
    if (running.has(trigger.name)) {
      events.emit("skip", { trigger: trigger.name, minute: minute.toISOString(), reason: "overlap" });
      return Promise.resolve();
    }
    // Held from before the run starts, so a second call in the same turn sees it.
    running.set(trigger.name, null);
    const done = execute(trigger, minute);
    if (running.has(trigger.name)) running.set(trigger.name, done);
    return done;
  }

  // Runs a trigger now for something that just happened. While it runs, any number of wakes make one run after it.
  function wake(name) {
    const trigger = triggers.find((t) => t.name === name);
    if (!trigger || stopped) return Promise.resolve();
    if (!running.has(name)) return fire(trigger, minuteOf(new Date(clock.now())));
    if (!woken.has(name)) {
      woken.set(
        name,
        Promise.resolve(running.get(name)).then(() => {
          woken.delete(name);
          return wake(name);
        })
      );
    }
    return woken.get(name);
  }

  // A wake can come a little late and pass over a minute: each trigger due since the last wake runs, once.
  async function tick(date, since = date) {
    const minute = minuteOf(date);
    const minutes = [];
    for (let at = Math.min(minuteOf(since).getTime() + 60000, minute.getTime()); at <= minute.getTime(); at += 60000) minutes.push(new Date(at));
    const due = triggers.filter((trigger) => minutes.some((each) => cronMatches(trigger.schedule, each)));
    await Promise.all(
      due.map((trigger) => {
        if (!catching.has(trigger.name)) return fire(trigger, minute);
        events.emit("skip", { trigger: trigger.name, minute: minute.toISOString(), reason: "catch_up" });
      })
    );
  }

  function catchUp() {
    if (catchingUp) return catchingUp;
    const minute = minuteOf(new Date(clock.now()));
    const turn = IN_TURN.map((name) => triggers.find((t) => t.name === name)).filter(Boolean);
    const rest = triggers.filter((trigger) => !turn.includes(trigger));
    turn.forEach((trigger) => catching.add(trigger.name));
    const inTurn = async () => {
      for (const trigger of turn) {
        if (!stopped) await fire(trigger, minute);
        catching.delete(trigger.name);
      }
    };
    catchingUp = Promise.all([...rest.map((trigger) => fire(trigger, minute)), inTurn()]).then(() => {
      catchingUp = null;
    });
    return catchingUp;
  }

  function arm() {
    const now = clock.now();
    timer = clock.setTimeout(() => {
      const woke = clock.now();
      const since = lastWake;
      const gap = woke - since;
      lastWake = woke;
      // Each trigger fires on its own minutes (scheduled-triggers.md), so the next minute is armed before this
      // minute's runs are awaited; a run still going when its trigger comes due again is skipped by fire().
      if (gap > CLOCK_GAP_MS) {
        events.emit("gap", { ms: gap });
        catchUp();
      } else tick(new Date(woke), new Date(since));
      arm();
    }, 60000 - (now % 60000) + BOUNDARY_SLACK_MS);
  }

  return {
    events,
    tick,
    wake,
    // The time of the minute loop's last wake, for the heartbeat.
    lastWake: () => lastWake,
    start() {
      stopped = false;
      lastWake = clock.now();
      arm();
      return catchUp();
    },
    stop() {
      stopped = true;
      clock.clearTimeout(timer);
    },
  };
}
