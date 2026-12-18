import { decode, encode } from "./codec.mjs";

export class OpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const unsupported = (what) => new OpError("unsupported", "unsupported: " + what);

function only(options, allowed, method) {
  const given = options === undefined ? {} : options;
  if (given === null || typeof given !== "object" || Array.isArray(given)) throw unsupported(method + " options must be an object");
  for (const key of Object.keys(given)) if (!allowed.includes(key)) throw unsupported(method + " option " + key);
  return given;
}

function arity(args, min, max, method) {
  if (args.length < min || args.length > max) throw unsupported(method + " with " + args.length + " arguments");
}

// Each method takes the decoded arguments and returns what App Services documents for it
// (app-services/functions/mongodb/api.md "Return Value" of the same method).
const METHODS = {
  async findOne(collection, args) {
    arity(args, 0, 1, "findOne");
    return (await collection.findOne(args[0] ?? {})) ?? null;
  },
  async find(collection, args) {
    arity(args, 1, 2, "find");
    const { sort, limit } = only(args[1], ["sort", "limit"], "find");
    let cursor = collection.find(args[0] ?? {});
    if (sort !== undefined) cursor = cursor.sort(sort);
    if (limit !== undefined) cursor = cursor.limit(limit);
    return cursor.toArray();
  },
  async insertOne(collection, args) {
    arity(args, 1, 1, "insertOne");
    const result = await collection.insertOne(args[0]);
    return { insertedId: result.insertedId };
  },
  async updateOne(collection, args) {
    arity(args, 2, 3, "updateOne");
    const { upsert } = only(args[2], ["upsert"], "updateOne");
    const result = await collection.updateOne(args[0], args[1], upsert === undefined ? {} : { upsert });
    const out = { matchedCount: result.matchedCount, modifiedCount: result.modifiedCount };
    if (result.upsertedId !== null && result.upsertedId !== undefined) out.upsertedId = result.upsertedId;
    return out;
  },
  async findOneAndUpdate(collection, args) {
    arity(args, 2, 3, "findOneAndUpdate");
    const { returnNewDocument } = only(args[2], ["returnNewDocument"], "findOneAndUpdate");
    const found = await collection.findOneAndUpdate(args[0], args[1], { returnDocument: returnNewDocument === true ? "after" : "before" });
    return found ?? null;
  },
};

export function createProxy({ client, allowedDatabases }) {
  return async function handle({ db, coll, method, args }) {
    if (!allowedDatabases.includes(db)) throw new OpError("database_not_allowed", "database_not_allowed: " + db);
    if (!Object.hasOwn(METHODS, method)) throw unsupported("method " + method);
    const collection = client.db(db).collection(coll);
    return encode(await METHODS[method](collection, decode(args)));
  };
}
