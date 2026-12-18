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
  return Object.keys(filter).every((key) => (filter[key] && filter[key].$nin ? filter[key].$nin.indexOf(doc[key]) === -1 : doc[key] === filter[key]));
}

function applyUpdate(doc, update) {
  if (update.$set) Object.assign(doc, clone(update.$set));
}

// Mirrors only what the dead-man uses, with the documented return shapes:
// findOne -> doc | null, find().sort().next() -> doc | undefined,
// updateOne -> { matchedCount, modifiedCount, upsertedId? }.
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
      let sortSpec = null;
      const cursor = {
        sort(spec) {
          sortSpec = spec;
          return cursor;
        },
        async next() {
          const found = docs.filter((doc) => matches(doc, filter || {}));
          if (sortSpec) {
            const key = Object.keys(sortSpec)[0];
            const direction = sortSpec[key];
            found.sort((a, b) => (a[key] < b[key] ? -direction : a[key] > b[key] ? direction : 0));
          }
          return found.length > 0 ? clone(found[0]) : undefined;
        },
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
        applyUpdate(found, update);
        return { matchedCount: 1, modifiedCount: 1 };
      }
      if (options && options.upsert) {
        const fresh = {};
        Object.keys(filter).forEach((key) => {
          fresh[key] = filter[key];
        });
        applyUpdate(fresh, update);
        docs.push(fresh);
        return { matchedCount: 0, modifiedCount: 0, upsertedId: fresh._id };
      }
      return { matchedCount: 0, modifiedCount: 0 };
    },
  };
}

module.exports = { clone, fakeCollection };
