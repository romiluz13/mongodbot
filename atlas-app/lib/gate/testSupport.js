"use strict";

function clone(value) {
  if (value instanceof Date) return new Date(value.getTime());
  if (value === null || typeof value !== "object") return value;
  if (Object.prototype.toString.call(value) === "[object Array]") return value.map(clone);
  const out = {};
  Object.keys(value).forEach((key) => {
    out[key] = clone(value[key]);
  });
  return out;
}

function matches(doc, filter) {
  return Object.keys(filter).every((key) => {
    if (key === "$or") return filter.$or.some((branch) => matches(doc, branch));
    const want = filter[key];
    if (want === null) return doc[key] === null || doc[key] === undefined;
    if (want !== null && typeof want === "object" && !(want instanceof Date)) {
      if ("$lt" in want && "$gt" in want) return doc[key] < want.$lt && doc[key] > want.$gt;
      if ("$lt" in want) return doc[key] < want.$lt;
      if ("$ne" in want) return want.$ne === null ? doc[key] !== null && doc[key] !== undefined : doc[key] !== want.$ne;
      if ("$in" in want) return want.$in.indexOf(doc[key]) !== -1;
      if ("$nin" in want) return want.$nin.indexOf(doc[key]) === -1;
      if ("$gt" in want) return doc[key] > want.$gt;
      if ("$gte" in want) return doc[key] >= want.$gte;
      throw new Error("fake collection: unsupported operator in " + JSON.stringify(want));
    }
    return doc[key] === want;
  });
}

function applyUpdate(doc, update, inserting) {
  if (update.$setOnInsert && inserting) Object.assign(doc, clone(update.$setOnInsert));
  if (update.$set) Object.assign(doc, clone(update.$set));
  if (update.$inc) {
    Object.keys(update.$inc).forEach((key) => {
      doc[key] = (doc[key] || 0) + update.$inc[key];
    });
  }
}

function fakeCollection(name) {
  const docs = [];
  return {
    name,
    docs,
    async findOne(filter) {
      const found = docs.find((doc) => matches(doc, filter));
      return found ? clone(found) : null;
    },
    find(filter) {
      let found = docs.filter((doc) => matches(doc, filter || {}));
      const cursor = {
        sort(spec) {
          const key = Object.keys(spec)[0];
          found = found.slice().sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0) * spec[key]);
          return cursor;
        },
        limit(count) {
          found = found.slice(0, count);
          return cursor;
        },
        toArray: async () => found.map(clone),
      };
      return cursor;
    },
    async insertOne(doc) {
      const copy = clone(doc);
      if (copy._id === undefined) copy._id = name + "-" + (docs.length + 1);
      docs.push(copy);
      return { insertedId: copy._id };
    },
    async updateOne(filter, update, options) {
      const found = docs.find((doc) => matches(doc, filter));
      if (found) {
        const before = JSON.stringify(found);
        applyUpdate(found, update, false);
        return { matchedCount: 1, modifiedCount: JSON.stringify(found) === before ? 0 : 1 };
      }
      if (options && options.upsert) {
        const fresh = {};
        Object.keys(filter).forEach((key) => {
          if (typeof filter[key] !== "object") fresh[key] = filter[key];
        });
        applyUpdate(fresh, update, true);
        docs.push(fresh);
        return { matchedCount: 0, modifiedCount: 0, upsertedId: fresh._id };
      }
      return { matchedCount: 0, modifiedCount: 0 };
    },
    async findOneAndUpdate(filter, update, options) {
      const found = docs.find((doc) => matches(doc, filter));
      if (!found) return null;
      const before = clone(found);
      applyUpdate(found, update, false);
      return options && options.returnNewDocument ? clone(found) : before;
    },
  };
}

module.exports = { clone, fakeCollection };
