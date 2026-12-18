// The gateway's record of the runs it forwarded, kept in the state store's mongodbotLocal.executions.
// It never reports a run as completed without a done frame, and a lost run reads as 404.
export function createLedger(collection) {
  const now = () => new Date();
  return {
    async recoverOrphans() {
      const orphans = await collection.find({ status: "running" }, { projection: { _id: 1 } }).toArray();
      if (orphans.length > 0) await collection.updateMany({ status: "running" }, { $set: { status: "lost", lostReason: "restart", updatedAt: now() } });
      return orphans.map((row) => ({ executionId: row._id, reason: "restart" }));
    },
    async start(executionId, sessionId) {
      await collection.updateOne({ _id: executionId }, { $set: { status: "running", sessionId: sessionId ?? null, updatedAt: now() }, $setOnInsert: { startedAt: now() } }, { upsert: true });
    },
    async complete(executionId, content) {
      await collection.updateOne({ _id: executionId }, { $set: { status: "completed", result: content ?? null, updatedAt: now() } });
    },
    async fail(executionId, message) {
      await collection.updateOne({ _id: executionId }, { $set: { status: "error", error: message ?? null, updatedAt: now() } });
    },
    async cancel(executionId) {
      await collection.updateOne({ _id: executionId }, { $set: { status: "cancelled", updatedAt: now() } });
    },
    async lose(executionId, reason) {
      await collection.updateOne({ _id: executionId, status: "running" }, { $set: { status: "lost", lostReason: reason, updatedAt: now() } });
    },
    // The body the execution-read route answers with, or null for a 404.
    async read(executionId) {
      const row = await collection.findOne({ _id: executionId });
      if (!row || row.status === "lost") return null;
      const execution = { execution_id: row._id, status: row.status, session_id: row.sessionId };
      if (row.status === "completed" && row.result !== null && row.result !== undefined) execution.result = row.result;
      if (row.status === "error" && row.error) execution.error = row.error;
      return { success: true, execution };
    },
  };
}
