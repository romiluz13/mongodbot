import { describe, expect, it } from "vitest";

import { DEFAULT_OWNER_NAME, localStamp, resolveOwner } from "./owner.js";

describe("resolveOwner", () => {
  it("is generic and UTC with no settings", () => {
    const owner = resolveOwner();

    expect(owner).toEqual({ name: DEFAULT_OWNER_NAME, possessive: "the owner's", timeZone: "UTC", zoneLabel: "UTC" });
  });

  it("names the owner and the zone from the settings, and labels the zone with its own name unless told otherwise", () => {
    expect(resolveOwner({ ownerName: "Dana", timeZone: "Europe/Paris" })).toEqual({
      name: "Dana",
      possessive: "Dana's",
      timeZone: "Europe/Paris",
      zoneLabel: "Europe/Paris",
    });
    expect(resolveOwner({ timeZone: "Europe/Paris", timeZoneLabel: "Paris time" }).zoneLabel).toBe("Paris time");
  });

  it("refuses a zone Intl does not know", () => {
    expect(() => resolveOwner({ timeZone: "Mars/Olympus" })).toThrow(RangeError);
  });
});

describe("localStamp", () => {
  const paris = resolveOwner({ timeZone: "Europe/Paris", timeZoneLabel: "Paris time" });

  it("writes YYYY-MM-DD HH:MM and the zone label at the offset in force: UTC+1 in winter, UTC+2 in summer", () => {
    expect(localStamp(new Date("2026-11-23T11:02:39Z"), paris)).toBe("2026-11-23 12:02 Paris time");
    expect(localStamp(new Date("2027-07-01T11:02:00Z"), paris)).toBe("2027-07-01 13:02 Paris time");
  });

  it("changes offset at 01:00 UTC on the last Sunday of March and of October", () => {
    expect(localStamp(new Date("2027-03-28T00:59:00Z"), paris)).toBe("2027-03-28 01:59 Paris time");
    expect(localStamp(new Date("2027-03-28T01:00:00Z"), paris)).toBe("2027-03-28 03:00 Paris time");
    expect(localStamp(new Date("2027-10-31T00:59:00Z"), paris)).toBe("2027-10-31 02:59 Paris time");
    expect(localStamp(new Date("2027-10-31T01:00:00Z"), paris)).toBe("2027-10-31 02:00 Paris time");
  });

  it("is UTC by default and writes midnight as 00:00, not 24:00", () => {
    expect(localStamp(new Date("2026-11-22T00:00:00Z"), resolveOwner())).toBe("2026-11-22 00:00 UTC");
  });

  it("returns null for a value that is not a valid date", () => {
    expect(localStamp(null, paris)).toBeNull();
    expect(localStamp("2026-11-23", paris)).toBeNull();
    expect(localStamp(new Date(Number.NaN), paris)).toBeNull();
  });
});
