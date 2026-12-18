exports = async function(changeEvent) {
  const deliver = require("mongodbot-deliver");
  const telegram = require("mongodbot-telegram");
  const gate = require("mongodbot-gate");
  const crypto = require("crypto");

  const db = context.services.get("mongodb-atlas").db("mongodbot");
  const collections = {
    outbox: db.collection("outbox"),
    work: db.collection("work"),
    telegram: db.collection("telegram"),
    findings: db.collection("findings"),
  };

  const telegramApi = telegram.createTelegramApi({
    http: context.http,
    decodeBody: (response) => JSON.parse(response.body.text()),
    token: context.values.get("telegramBotToken"),
  });
  const reader = gate.createAdminReader({
    clientId: context.values.get("atlasSignalClientId"),
    clientSecret: context.values.get("atlasSignalClientSecret"),
    http: context.http,
    decodeBody: (response) => EJSON.parse(response.body.text()),
    base64: (text) => BSON.Binary.fromText(text).toBase64(),
    now: () => Date.now(),
  });

  const gateConfig = Object.assign({ quietHours: { start: "22:00", end: "07:00" } }, context.values.get("gateConfig"));
  const config = Object.assign(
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
  );

  return deliver.deliverOne(
    {
      config,
      collections,
      now: () => Date.now(),
      holderId: crypto.randomBytes(16).toString("hex"),
      isQuiet: gate.isQuiet,
      telegramApi,
      reader,
      emitNotice: async (notice) => {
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
      },
    },
    changeEvent.documentKey._id
  );
};
