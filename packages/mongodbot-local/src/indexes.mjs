// docs/deploy-runbook.md section 6 "Indexes": the secondary indexes, in database mongodbot. They keep scans and sorts small.
export const INDEXES = {
  ticks: [{ at: -1 }],
  work: [{ status: 1, createdAt: 1 }, { status: 1, outboxQueuedAt: 1 }, { noticeBy: 1, noticeQueuedAt: 1 }],
  outbox: [{ status: 1, createdAt: 1 }, { status: 1, claimedAt: 1 }],
  telegram: [{ kind: 1, status: 1, stagedAt: 1, updateId: 1 }, { kind: 1, workId: 1 }, { kind: 1, chatId: 1, updateId: 1 }],
};

// Pass check, as the runbook says: getIndexes lists each index.
export async function ensureIndexes(db) {
  const missing = [];
  for (const [name, keys] of Object.entries(INDEXES)) {
    const collection = db.collection(name);
    for (const key of keys) await collection.createIndex(key);
    const present = (await collection.indexes()).map((index) => JSON.stringify(index.key));
    for (const key of keys) if (!present.includes(JSON.stringify(key))) missing.push(name + " " + JSON.stringify(key));
  }
  return { missing };
}
