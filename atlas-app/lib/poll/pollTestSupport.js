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

function same(have, want) {
  if (want instanceof Date) return have instanceof Date && have.getTime() === want.getTime();
  return have === want;
}

function isOperatorObject(want) {
  return want !== null && typeof want === "object" && !(want instanceof Date) && Object.keys(want).some((key) => key[0] === "$");
}

function valueMatches(have, want) {
  if (isOperatorObject(want)) {
    return Object.keys(want).every((op) => {
      if (op === "$lt") return have !== undefined && have !== null && have < want.$lt;
      if (op === "$in") return want.$in.some((item) => same(have, item));
      throw new Error("fake collection: unsupported operator " + op);
    });
  }
  if (want === null) return have === null || have === undefined;
  return same(have, want);
}

function matches(doc, filter) {
  return Object.keys(filter).every((key) => valueMatches(doc[key], filter[key]));
}

function applyUpdate(doc, update, inserting) {
  Object.keys(update).forEach((op) => {
    if (op !== "$set" && op !== "$setOnInsert") throw new Error("fake collection: unsupported update operator " + op);
  });
  if (update.$setOnInsert && inserting) Object.assign(doc, clone(update.$setOnInsert));
  if (update.$set) Object.assign(doc, clone(update.$set));
}

function fakeCollection(name) {
  const docs = [];
  const collection = {
    name,
    docs,
    failWhen: null,
    guard(op, filter, update) {
      if (collection.failWhen && collection.failWhen(op, filter, update)) throw new Error("injected " + name + "." + op + " failure");
    },
    async findOne(filter) {
      collection.guard("findOne", filter);
      const found = docs.find((doc) => matches(doc, filter));
      return found ? clone(found) : null;
    },
    find(filter) {
      let order = null;
      let max = null;
      const cursor = {
        sort(spec) {
          order = spec;
          return cursor;
        },
        limit(n) {
          max = n;
          return cursor;
        },
        async toArray() {
          collection.guard("find", filter);
          let found = docs.filter((doc) => matches(doc, filter)).map(clone);
          if (order) {
            const keys = Object.keys(order);
            found.sort((a, b) => {
              for (const key of keys) {
                if (a[key] < b[key]) return -order[key];
                if (a[key] > b[key]) return order[key];
              }
              return 0;
            });
          }
          if (max !== null) found = found.slice(0, max);
          return found;
        },
      };
      return cursor;
    },
    async updateOne(filter, update, options) {
      collection.guard("updateOne", filter, update);
      const found = docs.find((doc) => matches(doc, filter));
      if (found) {
        applyUpdate(found, update, false);
        return { matchedCount: 1, modifiedCount: 1 };
      }
      if (options && options.upsert) {
        const fresh = {};
        Object.keys(filter).forEach((key) => {
          if (!isOperatorObject(filter[key])) fresh[key] = clone(filter[key]);
        });
        applyUpdate(fresh, update, true);
        docs.push(fresh);
        return { matchedCount: 0, modifiedCount: 0, upsertedId: fresh._id };
      }
      return { matchedCount: 0, modifiedCount: 0 };
    },
    async findOneAndUpdate(filter, update, options) {
      collection.guard("findOneAndUpdate", filter, update);
      const found = docs.find((doc) => matches(doc, filter));
      if (!found) return null;
      const before = clone(found);
      applyUpdate(found, update, false);
      return options && options.returnNewDocument ? clone(found) : before;
    },
  };
  return collection;
}

module.exports = { clone, fakeCollection };
