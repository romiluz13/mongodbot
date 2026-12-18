import { describe, expect, it } from "vitest";

import { readMongoDBotConfig } from "./config.js";

describe("readMongoDBotConfig", () => {
  // env.sample ships the label as `none`, so that changing the zone alone never leaves another zone's label on it.
  it("takes a zone label of none as not set", () => {
    expect(readMongoDBotConfig({ MONGODBOT_TIME_ZONE: "Europe/Paris", MONGODBOT_TIME_ZONE_LABEL: "none" }).timeZoneLabel).toBeUndefined();
  });

  it("ships no deployment: the watched target is empty and the owner is generic", () => {
    const config = readMongoDBotConfig({});

    expect(config.watchedTarget).toEqual({ projectId: "", clusterName: "", databaseName: "" });
    expect(config.ownerName).toBe("the owner");
    expect(config.timeZone).toBe("UTC");
    expect(config.timeZoneLabel).toBeUndefined();
  });

  it("takes the watched target, owner name and time zone from the environment", () => {
    const config = readMongoDBotConfig({
      MONGODBOT_PROJECT_ID: "64a1f3c2e8b94d0012c7a5e1",
      MONGODBOT_CLUSTER_NAME: "watched-cluster",
      MONGODBOT_DATABASE_NAME: "shop",
      MONGODBOT_OWNER_NAME: "Dana",
      MONGODBOT_TIME_ZONE: "Europe/Paris",
      MONGODBOT_TIME_ZONE_LABEL: "Paris time",
    });

    expect(config.watchedTarget).toEqual({
      projectId: "64a1f3c2e8b94d0012c7a5e1",
      clusterName: "watched-cluster",
      databaseName: "shop",
    });
    expect(config.ownerName).toBe("Dana");
    expect(config.timeZone).toBe("Europe/Paris");
    expect(config.timeZoneLabel).toBe("Paris time");
  });

  it("treats a blank variable as unset", () => {
    const config = readMongoDBotConfig({ MONGODBOT_OWNER_NAME: "  ", MONGODBOT_PROJECT_ID: "" });

    expect(config.ownerName).toBe("the owner");
    expect(config.watchedTarget.projectId).toBe("");
  });

  it("refuses a time zone the runtime does not know, so a typo fails at start", () => {
    expect(() => readMongoDBotConfig({ MONGODBOT_TIME_ZONE: "Mars/Olympus" })).toThrow(/MONGODBOT_TIME_ZONE/);
  });

  it("keeps Claude as the model with no backup unless one is named", () => {
    for (const env of [{}, { MONGODBOT_MODEL: "none", MONGODBOT_BACKUP_MODEL: "none" }]) {
      const config = readMongoDBotConfig(env);
      expect(config.llm).toEqual({ provider: "anthropic", model: "claude-haiku-5-5", maxTokens: 64000 });
      expect(config.backupLlm).toBeUndefined();
    }
  });

  // A stranger may have only one model key. Asking for Claude with no Anthropic key fails at the build, after the
  // stack started; the default follows the key that is there, and `none` (what env.sample ships) is not a key.
  it("starts on the one key the installation has", () => {
    expect(readMongoDBotConfig({ GEMINI_API_KEY: "g-key" }).llm).toEqual({ provider: "google", model: "gemini-4-hydrogen", maxTokens: 64000 });
    expect(readMongoDBotConfig({ ANTHROPIC_API_KEY: "none", GEMINI_API_KEY: "g-key" }).llm.provider).toBe("google");
    expect(readMongoDBotConfig({ ANTHROPIC_API_KEY: "a-key", GEMINI_API_KEY: "none" }).llm.provider).toBe("anthropic");
    expect(readMongoDBotConfig({ ANTHROPIC_API_KEY: "none", GEMINI_API_KEY: "none" }).llm.provider).toBe("anthropic");
    expect(readMongoDBotConfig({ ANTHROPIC_API_KEY: "NONE", GEMINI_API_KEY: "g-key" }).llm.provider).toBe("google");
    expect(readMongoDBotConfig({ MONGODBOT_MODEL: "anthropic/claude-haiku-5-5", GEMINI_API_KEY: "g-key" }).llm.provider).toBe("anthropic");
  });

  it("takes the model and its backup as provider/model", () => {
    const config = readMongoDBotConfig({ MONGODBOT_MODEL: "google/gemini-4-hydrogen", MONGODBOT_BACKUP_MODEL: "anthropic/claude-haiku-5-5", GEMINI_API_KEY: "g-key", ANTHROPIC_API_KEY: "a-key" });
    expect(config.llm).toEqual({ provider: "google", model: "gemini-4-hydrogen", maxTokens: 64000 });
    expect(config.backupLlm).toEqual({ provider: "anthropic", model: "claude-haiku-5-5", maxTokens: 64000 });
  });

  it("refuses a model it cannot build, so a typo fails at start", () => {
    for (const value of ["gemini-4-hydrogen", "openai/gpt-x", "google/"]) {
      expect(() => readMongoDBotConfig({ MONGODBOT_MODEL: value })).toThrow(/MONGODBOT_MODEL/);
    }
  });

  it("starts without a backup it cannot build, and says why without repeating the value", () => {
    for (const value of ["gemini-4-hydrogen", "openai/gpt-x", "google/"]) {
      const config = readMongoDBotConfig({ MONGODBOT_BACKUP_MODEL: value });

      expect(config.backupLlm).toBeUndefined();
      expect(config.backupProblem).toBe("MONGODBOT_BACKUP_MODEL is not written anthropic/<model> or google/<model>");
    }
  });

  // "A backup is offered only with its own key": a Gemini backup is no use to an installation whose only key is Anthropic,
  // and the answer must say which key it wants rather than fail under the owner at the first model error.
  it("offers a backup only when its own provider's key is set", () => {
    const googleBackup = { MONGODBOT_BACKUP_MODEL: "google/gemini-4-hydrogen", ANTHROPIC_API_KEY: "a-key", GEMINI_API_KEY: "none" };
    expect(readMongoDBotConfig(googleBackup).backupLlm).toBeUndefined();
    expect(readMongoDBotConfig(googleBackup).backupProblem).toMatch(/GEMINI_API_KEY/);

    const withItsKey = { ...googleBackup, GEMINI_API_KEY: "g-key" };
    expect(readMongoDBotConfig(withItsKey).backupLlm).toEqual({ provider: "google", model: "gemini-4-hydrogen", maxTokens: 64000 });
    expect(readMongoDBotConfig(withItsKey).backupProblem).toBeUndefined();

    const claudeBackup = { MONGODBOT_BACKUP_MODEL: "anthropic/claude-haiku-5-5", ANTHROPIC_API_KEY: "none", GEMINI_API_KEY: "g-key" };
    expect(readMongoDBotConfig(claudeBackup).backupLlm).toBeUndefined();
    expect(readMongoDBotConfig(claudeBackup).backupProblem).toMatch(/ANTHROPIC_API_KEY/);
  });
});
