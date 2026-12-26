exports = async function() {
  const gate = require("mongodbot-gate");

  const gateConfig = Object.assign({ quietHours: { start: "22:00", end: "07:00" } }, context.values.get("gateConfig"));
  const slot = gate.runWindow(Date.now(), gateConfig, "06:45");
  const invoke = require("mongodbot-invoke");
  const crypto = require("crypto");
  const https = require("https");
  const timers = require("timers");

  const db = context.services.get("mongodb-atlas").db("mongodbot");
  const collections = {
    findings: db.collection("findings"),
    pingRecord: db.collection("pingRecord"),
    gateState: db.collection("gateState"),
    advisorTicks: db.collection("advisorTicks"),
    work: db.collection("work"),
    writeApprovals: db.collection("write_approvals"),
    incidents: db.collection("incidents"),
    localRequests: db.collection("local_requests"),
  };
  const outbox = db.collection("outbox");

  const http = {
    http: context.http,
    decodeBody: (response) => EJSON.parse(response.body.text()),
    base64: (text) => BSON.Binary.fromText(text).toBase64(),
    now: () => Date.now(),
  };
  const reader = gate.createAdminReader(
    Object.assign(
      {
        clientId: context.values.get("atlasSignalClientId"),
        clientSecret: context.values.get("atlasSignalClientSecret"),
      },
      http
    )
  );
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
    return gate.recordAdvisorConfigError(collections, Date.now(), "invokeConfig: " + err.message);
  }

  const emitNotice = async (notice) => {
    await outbox.updateOne(
      { _id: "notice:" + notice.cause },
      {
        $setOnInsert: {
          kind: "notice",
          cause: notice.cause,
          text: notice.text,
          status: "queued",
          createdAt: new Date(),
        },
      },
      { upsert: true }
    );
  };
  const sha256Hex = (text) => crypto.createHash("sha256").update(text).digest("hex");

  return gate.runDailyJob("advisor", slot, { config: gateConfig, collections, now: () => Date.now(), emitNotice, runner: context.runner && context.runner.records }, (daily) => gate.runAdvisor({
    daily,
    config: gateConfig,
    reader,
    collections,
    localRunner: gate.isLocalRunner(context.values.get("agentEngineClientId")),
    runner: context.runner && context.runner.records,
    now: () => Date.now(),
    clock: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
    sha256Hex: gate.dailyHash("advisor", daily, sha256Hex),
    startRun: invokeClient.startRun,
    emitNotice,
  }));
};
