// The deliver trigger: a change stream on outbox inserts, opened at "now" on each start with no resume token,
// run in order one event at a time (deliver.json: operation_types INSERT, unordered false, full_document true).
// database-triggers.md "Database Events": the Function gets the change event; deliver.js reads documentKey._id.
export async function startDeliver({ client, database = "mongodbot", collection = "outbox", run, onError = () => {} }) {
  const stream = client.db(database).collection(collection).watch([{ $match: { operationType: "insert" } }]);
  // A change stream opens its cursor on the first read; read once now so "now" is the moment of start. An insert that
  // lands during that read is the first event, not a probe result to throw away.
  const first = await stream.tryNext();
  let stopped = false;

  async function handle(change) {
    const event = { operationType: "insert", documentKey: change.documentKey, fullDocument: change.fullDocument, ns: change.ns };
    try {
      await run(event);
    } catch (err) {
      onError(err, event);
    }
  }

  const loop = (async () => {
    let failure = null;
    try {
      if (first) await handle(first);
      for await (const change of stream) await handle(change);
    } catch (err) {
      failure = err;
    }
    // database-triggers.md: a trigger whose change stream cannot continue is suspended, not silently resumed. The
    // runner reports the end (event null) and does not reopen at "now", which would skip what happened meanwhile.
    if (!stopped) onError(failure ?? new Error("the change stream ended"), null);
  })();

  return {
    async stop() {
      stopped = true;
      await stream.close();
      await loop;
    },
  };
}
