// The state-store side of the Telegram stand-in: reads of the Functions' database (mongodbot), for what the page shows.
export function standInLookups({ state, startedAt }) {
  const outbox = state.collection("outbox");
  return {
    // deliver sets sendStartedAt on its claimed row before it calls sendMessage (deliverCore.js:181).
    senderHint: async () => (await outbox.findOne({ status: "claimed", sendStartedAt: { $ne: null } })) !== null,
    // Message numbers go on over a restart, so a row sent since the message arrived is its own.
    async labelOf(messageId, since) {
      const row = await outbox.findOne({ telegramMessageId: messageId, sentAt: { $gte: since === undefined ? startedAt : new Date(since) } });
      if (!row) return null;
      if (row.kind === "notice") return "notice";
      return row.unsolicited ? "finding" : "reply";
    },
    activity: async () => (await state.collection("ticks").find().sort({ at: -1 }).limit(1).toArray())[0] ?? null,
    async conversationStarts(workIds) {
      const rows = await state.collection("work").find({ _id: { $in: workIds }, newConversation: { $exists: true } }).toArray();
      return rows.map((row) => ({ workId: row._id, recap: row.newConversation.recap }));
    },
  };
}
