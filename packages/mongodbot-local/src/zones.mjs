// The Functions write out only UTC and Asia/Jerusalem (atlas-app lib/gate/zoneTime.js: App Services documents no time zone
// data). The local runner has it, so it hands them any other IANA zone as the offset in force now.
const WRITTEN_OUT = ["UTC", "Asia/Jerusalem"];

function offsetMinutes(zone, at) {
  let format;
  try {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
  } catch {
    throw new Error("gateConfig.timeZone " + JSON.stringify(zone) + " is not an IANA time zone this runner knows");
  }
  const part = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
  return Math.round((Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute) - Math.floor(at / 60000) * 60000) / 60000);
}

function offsetName(minutes) {
  const abs = Math.abs(minutes);
  const rest = abs % 60;
  return "UTC" + (minutes ? (minutes < 0 ? "-" : "+") + Math.floor(abs / 60) + (rest ? ":" + String(rest).padStart(2, "0") : "") : "");
}

export function zonedGateConfig(gateConfig, at = Date.now()) {
  const zone = gateConfig?.timeZone;
  // A zone beside an offset is left for the Functions' own check to refuse.
  if (zone === undefined || WRITTEN_OUT.includes(zone) || gateConfig.utcOffsetMinutes !== undefined) return gateConfig;
  const minutes = offsetMinutes(zone, at);
  const { timeZone, timeZoneLabel, ...rest } = gateConfig;
  return { ...rest, utcOffsetMinutes: minutes, timeZoneLabel: (timeZoneLabel || zone) + " (" + offsetName(minutes) + ")" };
}

// The same, for code in the runner that keeps one config object: each read sees the offset in force then.
export function liveClock(gateConfig, now = Date.now) {
  const current = () => zonedGateConfig(gateConfig, now());
  return {
    quietHours: gateConfig.quietHours,
    interruptCriticalCapacity: gateConfig.interruptCriticalCapacity === true ? true : undefined,
    get timeZone() {
      return current().timeZone;
    },
    get utcOffsetMinutes() {
      return current().utcOffsetMinutes;
    },
    get timeZoneLabel() {
      return current().timeZoneLabel;
    },
  };
}
