"use strict";

// Four sample suggestions for shopcluster, in the shape listClusterSuggestedIndexes answers with envelope=false.
const NAMESPACES = {
  events: "shopdb.shop_exports",
  catalogText: "shopdb.shop_catalog_pages",
  catalogRegion: "shopdb.shop_catalog_pages",
  deliveries: "shopdb.delivery_notes",
};

// Atlas makes fresh ObjectIds for every shape and index on every call; `salt` stands for one call.
function hexId(salt, n) {
  const text = String(salt * 100 + n);
  return "64f0a1b2c3d4e5f6" + "0".repeat(8 - text.length) + text;
}

function suggestion(salt, n, namespace, keys, impact, weight) {
  return { id: hexId(salt, 50 + n), namespace, index: keys.map((key) => ({ [key]: 1 })), impact, avgObjSize: 1024, weight };
}

function shape(salt, n, namespace, avgMs, count, inefficiencyScore) {
  return { id: hexId(salt, n), namespace, avgMs, count, inefficiencyScore, operations: [] };
}

function fixtureAnswer(salt) {
  const s = salt || 1;
  return {
    shapes: [
      shape(s, 1, NAMESPACES.events, 165, 4, 100563),
      shape(s, 2, NAMESPACES.catalogText, 90, 12, 33520),
      shape(s, 3, NAMESPACES.catalogRegion, 40, 30, 20805),
      shape(s, 4, NAMESPACES.deliveries, 55, 9, 37680),
    ],
    suggestedIndexes: [
      suggestion(s, 1, NAMESPACES.events, ["storeId", "timestamp"], [hexId(s, 1)], 1.74e9),
      suggestion(s, 2, NAMESPACES.catalogText, ["storeId", "supplier", "text", "timestamp", "status"], [hexId(s, 2)], 3.1e8),
      suggestion(s, 3, NAMESPACES.catalogRegion, ["storeId", "region", "regionRef", "supplier"], [hexId(s, 3)], 1.2e8),
      suggestion(s, 4, NAMESPACES.deliveries, ["feedOrigin", "timestamp"], [hexId(s, 4)], 2.2e8),
    ],
  };
}

module.exports = { NAMESPACES, hexId, shape, suggestion, fixtureAnswer };
