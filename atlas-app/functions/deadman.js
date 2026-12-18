exports = async function() {
  const deadman = require("mongodbot-deadman");

  const db = context.services.get("mongodb-atlas").db("mongodbot");
  const botToken = context.values.get("telegramBotToken");
  const chatId = context.values.get("telegramChatId");

  const redact = (text) => {
    let out = String(text);
    [botToken, encodeURIComponent(botToken)].forEach((secret) => {
      if (secret) out = out.split(secret).join("<redacted>");
    });
    return out;
  };

  const gateConfig = Object.assign({}, context.values.get("gateConfig"));
  return deadman.runDeadman({
    timeZone: gateConfig.timeZone,
    utcOffsetMinutes: gateConfig.utcOffsetMinutes,
    timeZoneLabel: gateConfig.timeZoneLabel,
    collections: { ticks: db.collection("ticks"), gateState: db.collection("gateState") },
    now: () => Date.now(),
    send: async (text) => {
      let response;
      try {
        response = await context.http.post({
          url: "https://api.telegram.org/bot" + botToken + "/sendMessage",
          headers: { "Content-Type": ["application/json"] },
          body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
        });
      } catch (err) {
        throw new Error("Telegram sendMessage request failed: no response");
      }
      let result;
      try {
        result = EJSON.parse(response.body.text());
      } catch (err) {
        result = null;
      }
      if (!result || result.ok !== true) {
        throw new Error("Telegram sendMessage failed: " + (result && result.description ? redact(result.description) : "HTTP " + response.statusCode));
      }
    },
  });
};
