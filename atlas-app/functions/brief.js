exports = async function() {
  const gate = require("mongodbot-gate");

  const gateConfig = Object.assign({ quietHours: { start: "22:00", end: "07:00" } }, context.values.get("gateConfig"));
  const slot = gate.runWindow(Date.now(), gateConfig, "07:00");
  const invoke = require("mongodbot-invoke");
  const crypto = require("crypto");
  const https = require("https");
  const timers = require("timers");

  const db = context.services.get("mongodb-atlas").db("mongodbot");
  const collections = {
    findings: db.collection("findings"),
    pingRecord: db.collection("pingRecord"),
    gateState: db.collection("gateState"),
    briefTicks: db.collection("briefTicks"),
    work: db.collection("work"),
    maintenanceRuns: db.collection("maintenance_runs"),
    memoryHealth: db.collection("memory_health"),
    outbox: db.collection("outbox"),
    writeApprovals: db.collection("write_approvals"),
    incidents: db.collection("incidents"),
    followUps: db.collection("follow_ups"),
  };

  const http = {
    http: context.http,
    decodeBody: (response) => EJSON.parse(response.body.text()),
    base64: (text) => BSON.Binary.fromText(text).toBase64(),
    now: () => Date.now(),
  };
  const agentEngineToken = gate.createTokenSource(
    Object.assign(
      {
        url: "https://agentengine.mongodb.com/api/v1/oauth/token",
        clientId: context.values.get("agentEngineClientId"),
        clientSecret: context.values.get("agentEngineClientSecret"),
      },
      http
    )
  );

  const invokeConfig = context.values.get("invokeConfig");
  let invokeClient;
  try {
    invokeClient = invoke.createInvokeClient(
      {
        request: https.request,
        clock: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
        getToken: async () => {
          const token = await agentEngineToken.getToken();
          if (!token.ok) throw new Error("Agent Engine token request failed: " + token.kind);
          return token.accessToken;
        },
        bindExecution: async (workId, ids) => {
          const result = await collections.work.updateOne(
            { _id: workId, status: "pending" },
            { $set: { status: "invoked", executionId: ids.executionId, sessionId: ids.sessionId } }
          );
          if (result.matchedCount !== 1) throw new Error("no pending work item " + workId + " to bind the execution to");
        },
      },
      invokeConfig || {}
    );
  } catch (err) {
    return gate.recordBriefConfigError(collections, Date.now(), "invokeConfig: " + err.message);
  }

  const emitNotice = async (notice) => {
    const row = { kind: "notice", cause: notice.cause, text: notice.text, status: "queued", createdAt: new Date() };
    // The brief's row also says which findings it showed, for a firing that has to finish the bookkeeping.
    if (notice.told) row.told = notice.told;
    await collections.outbox.updateOne({ _id: "notice:" + notice.cause }, { $setOnInsert: row }, { upsert: true });
  };
  const sha256Hex = (text) => crypto.createHash("sha256").update(text).digest("hex");

  return gate.runDailyJob("brief", slot, { config: gateConfig, collections, now: () => Date.now(), emitNotice }, (daily) => gate.runBrief({
    daily,
    config: gateConfig,
    collections,
    localRunner: gate.isLocalRunner(context.values.get("agentEngineClientId")),
    runner: context.runner && context.runner.records,
    now: () => Date.now(),
    clock: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
    sha256Hex: gate.dailyHash("brief", daily, sha256Hex),
    startRun: invokeClient.startRun,
    emitNotice,
  }));
};
