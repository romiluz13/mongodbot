import { describe, expect, it } from "vitest";

import { skillAt } from "./expertOpening.js";

describe("skillAt", () => {
  it("names MongoDB's own skills, and never this project's list of tools", () => {
    expect(skillAt("/skills/mongodb-query-optimizer/SKILL.md")).toBe("mongodb-query-optimizer");
    expect(skillAt("/skills/mongodb-mcp-setup/SKILL.md")).toBe("mongodb-mcp-setup");
    expect(skillAt("/skills/mongodb-mcp-tools/SKILL.md")).toBeUndefined();
    expect(skillAt("/skills/watch-mode/SKILL.md")).toBeUndefined();
  });
});
