exports = async function() {
  const poll = require("mongodbot-poll");
  const telegram = require("mongodbot-telegram");
  const gate = require("mongodbot-gate");
  const invoke = require("mongodbot-invoke");
  const crypto = require("crypto");
  const https = require("https");
  const timers = require("timers");

  const db = context.services.get("mongodb-atlas").db("mongodbot");
  const collections = {
    telegram: db.collection("telegram"),
    work: db.collection("work"),
  };
  const outbox = db.collection("outbox");

  const telegramApi = telegram.createTelegramApi({
    http: context.http,
    decodeBody: (response) => JSON.parse(response.body.text()),
    token: context.values.get("telegramBotToken"),
  });
  const agentEngineToken = gate.createTokenSource({
    url: "https://agentengine.mongodb.com/api/v1/oauth/token",
    clientId: context.values.get("agentEngineClientId"),
    clientSecret: context.values.get("agentEngineClientSecret"),
    http: context.http,
    decodeBody: (response) => EJSON.parse(response.body.text()),
    base64: (text) => BSON.Binary.fromText(text).toBase64(),
    now: () => Date.now(),
  });
  let invokeClient = null;
  let configError;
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
      context.values.get("invokeConfig") || {}
    );
  } catch (err) {
    configError = "invokeConfig: " + err.message;
  }

  // The local runner hands its stamp key and dispatch mark beside the values. The hosted app has no runner and neither.
  const runner = context.runner;
  const gateConfig = Object.assign({}, context.values.get("gateConfig"));
  const pollConfig = context.values.get("pollConfig");
  return poll.runPoll({
    config: Object.assign({ timeZone: gateConfig.timeZone, utcOffsetMinutes: gateConfig.utcOffsetMinutes, timeZoneLabel: gateConfig.timeZoneLabel }, pollConfig, poll.pollIdentity(gateConfig, pollConfig)),
    collections,
    now: () => Date.now(),
    holderId: crypto.randomBytes(16).toString("hex"),
    localRunner: gate.isLocalRunner(context.values.get("agentEngineClientId")),
    trust: runner ? { stamps: poll.createStamps(crypto, runner.stampKey, runner.slot), mark: runner.dispatchMark, keepMark: runner.keepMark, records: runner.records } : null,
    telegramApi,
    startRun: invokeClient ? invokeClient.startRun : null,
    cancelRun: invokeClient ? invokeClient.cancel : null,
    configError,
    emitNotice: async (notice) => {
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
    },
  });
};
