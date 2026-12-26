exports = async function() {
  const reconcile = require("mongodbot-reconcile");
  const deliver = require("mongodbot-deliver");
  const telegram = require("mongodbot-telegram");
  const gate = require("mongodbot-gate");
  const crypto = require("crypto");
  const https = require("https");
  const timers = require("timers");

  const db = context.services.get("mongodb-atlas").db("mongodbot");
  const collections = {
    work: db.collection("work"),
    outbox: db.collection("outbox"),
    gateState: db.collection("gateState"),
    telegram: db.collection("telegram"),
    ownerPreferences: db.collection("ownerPreferences"),
  };
  const emitNotice = async (notice) => {
    await collections.outbox.updateOne(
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

  const agentEngineToken = gate.createTokenSource({
    url: "https://agentengine.mongodb.com/api/v1/oauth/token",
    clientId: context.values.get("agentEngineClientId"),
    clientSecret: context.values.get("agentEngineClientSecret"),
    http: context.http,
    decodeBody: (response) => EJSON.parse(response.body.text()),
    base64: (text) => BSON.Binary.fromText(text).toBase64(),
    now: () => Date.now(),
  });
  const invokeConfig = context.values.get("invokeConfig") || {};
  let executionReader = null;
  let configError;
  try {
    executionReader = reconcile.createExecutionReader(
      {
        request: https.request,
        clock: { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout },
        getToken: async () => {
          const token = await agentEngineToken.getToken();
          if (!token.ok) throw new Error("Agent Engine token request failed: " + token.kind);
          return token.accessToken;
        },
      },
      Object.assign(
        { timeoutMs: 15000, maxBytes: 262144, attempts: 3 },
        context.values.get("reconcileConfig"),
        { projectId: invokeConfig.projectId, workspaceId: invokeConfig.workspaceId, apiVersion: invokeConfig.apiVersion, host: invokeConfig.host }
      )
    );
  } catch (err) {
    configError = "invokeConfig: " + err.message;
  }

  let reconciled;
  if (executionReader) {
    reconciled = await reconcile.runReconcile({
      config: context.values.get("reconcileConfig"),
      collections,
      now: () => Date.now(),
      emitNotice,
      readExecution: executionReader.read,
      rememberResult: (row, result, at) => gate.rememberResult(db.collection("incidents"), row, result, at),
    });
  } else {
    reconciled = { at: new Date(), configError };
    await collections.gateState.updateOne({ _id: "reconcile" }, { $set: { lastRun: reconciled } }, { upsert: true });
  }

  const gateConfig = Object.assign({ quietHours: { start: "22:00", end: "07:00" } }, context.values.get("gateConfig"));
  const delivered = await deliver.recoverOutbox({
    config: Object.assign(
      {
        groupId: gateConfig.groupId,
        clusterName: gateConfig.clusterName,
        quietHours: gateConfig.quietHours,
        timeZone: gateConfig.timeZone,
        utcOffsetMinutes: gateConfig.utcOffsetMinutes,
        timeZoneLabel: gateConfig.timeZoneLabel,
      },
      context.values.get("deliverConfig"),
      { chatId: context.values.get("telegramChatId") }
    ),
    collections: { outbox: collections.outbox, work: collections.work, telegram: collections.telegram, findings: db.collection("findings") },
    now: () => Date.now(),
    holderId: crypto.randomBytes(16).toString("hex"),
    isQuiet: gate.isQuiet,
    telegramApi: telegram.createTelegramApi({
      http: context.http,
      decodeBody: (response) => JSON.parse(response.body.text()),
      token: context.values.get("telegramBotToken"),
    }),
    reader: gate.createAdminReader({
      clientId: context.values.get("atlasSignalClientId"),
      clientSecret: context.values.get("atlasSignalClientSecret"),
      http: context.http,
      decodeBody: (response) => EJSON.parse(response.body.text()),
      base64: (text) => BSON.Binary.fromText(text).toBase64(),
      now: () => Date.now(),
    }),
    emitNotice,
  });

  return { reconcile: reconciled, deliver: delivered };
};
