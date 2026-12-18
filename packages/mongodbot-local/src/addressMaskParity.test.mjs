import assert from "node:assert/strict";
import test from "node:test";

import { maskAddressPasswords } from "./addressMask.mjs";
import { MASK_REGEXES } from "./stackLog.mjs";
import { maskForDisplay, maskText } from "./writeScope.mjs";

// What the card shows of an address is decided twice, here and in the agent package (writeProposal.ts, which holds the same
// expression for the proposal it stores). The two must give the same text for every address, so that the card the owner
// approves is the one the agent recorded. The test skips when the agent package is not built.
const agent = await import("../../mongodbot-agent/dist/writeProposal.js").catch(() => null);

const ADDRESSES = [
  "mongodb://user:hunter2@host:27017/db",
  "mongodb+srv://u:p%40ss@cluster0.example.net/db",
  "see " + "a".repeat(300) + "://user:hunter2@host/db ok",
  "://user:hunter2@host",
  "1x://user:hunter2@host",
  "-://user:hunter2@host",
  "user:p@ss@host",
  "://:hunter2@host",
  "mongodb://user@host:27017/db",
  "mongodb://host:27017/db and http://example.com/a:b@c",
  "a://b:c:d@e/f g://h:i@j",
  "redis://:hunter2@host:6379/0",
  "rediss://:p%40ss@host",
  "cache redis://:hunter2@host and mongodb://u:hunter2@h/db",
  "://:",
  "://:@host",
  "://a:" + "b:".repeat(50),
  "mongodb://user%40example.com:hunter2@host/db",
  "mongodb+srv://us%2Fer:p%40ss@cluster0.example.net/db",
  "mongodb://us%3Aer:hunter2@host:27017",
  "mongodb://a+b:hunter2@host",
  "mongodb://\u00fc:hunter2@host",
  "mongodb://u?x:hunter2@host",
  "mongodb://u=x%23y:hunter2@host",
  "mongodb://100%:hunter2@host",
  "mongodb://%:%@host",
  "see mongodb://u%40v:p1@h1 and mongodb://x%2Fy:p2@h2/db",
  "plain text, a-b-c and 12:30:45",
  "",
];

test("parity: the runner's rule for a password inside an address hides what the agent package's rule hides, in the same text", { skip: agent ? false : "packages/mongodbot-agent is not built (pnpm --filter @mongodbot/agent build)" }, () => {
  for (const text of ADDRESSES) {
    const args = { text, nested: { list: [text] } };
    assert.deepStrictEqual(maskForDisplay("insert-many", args), agent.maskForDisplay("insert-many", args), JSON.stringify(text));
  }
  assert.strictEqual(maskText("mongodb://u:hunter2@h"), "mongodb://u:***@h");
  assert.ok(!JSON.stringify(agent.maskForDisplay("insert-many", { text: "mongodb://u:hunter2@h" })).includes("hunter2"));
});

// The address rule is written four times: plainly in addressMask.mjs and in the agent package (writeProposal.ts), which the
// test above holds to one another, and for the two spellings a log can carry in stackLog.mjs, with the slashes escaped
// (mongodb:\/\/user:password@host) and the address percent-encoded (mongodb%3A%2F%2Fuser%3Apassword%40host). The two spellings
// differ from the plain rule only in the characters that end a name and a password, so for each address of the list above,
// the spelled rule must hide exactly what the plain rule hides in the same address, and nothing else (the
// encoded rule asked for a user name, which the plain one does not, and it refused a "%" in the name, which encoding
// writes for every reserved character of a user name, and kept the password after it in view). The list holds the shapes a
// user name takes: empty, a reserved character that percent-encoding escapes (@ : / ? = # and the percent sign itself), a plus
// sign, a letter outside ASCII. It is a list and not a proof: the rule is the same one wherever the list is silent.
const SPELLINGS = {
  "escaped slashes": { spell: (text) => text.replaceAll("/", "\\/"), rule: MASK_REGEXES.ESCAPED_ADDRESS },
  "percent-encoded": { spell: (text) => encodeURIComponent(text), rule: MASK_REGEXES.ENCODED_ADDRESS },
};

test("parity: the escaped and the percent-encoded address rules hide what the plain rule hides, in the same address", () => {
  for (const [name, { spell, rule }] of Object.entries(SPELLINGS)) {
    for (const text of ADDRESSES) {
      assert.strictEqual(spell(text).replace(rule, "$1***$3"), spell(maskAddressPasswords(text)), name + ": " + JSON.stringify(text));
    }
  }
});

test("parity: the percent-encoded rule hides the password after an empty user name, and keeps the rest", () => {
  assert.strictEqual("redis%3A%2F%2F%3Apw%40host".replace(MASK_REGEXES.ENCODED_ADDRESS, "$1***$3"), "redis%3A%2F%2F%3A***%40host");
  assert.strictEqual(maskAddressPasswords("redis://:pw@host"), "redis://:***@host");
});

test("parity: the percent-encoded rule hides the password after a user name that holds an encoded character", () => {
  for (const user of ["user%40example.com", "us%2Fer", "us%3Aer", "a+b", "\u00fc", "u?x", "u=x%23y", "100%", "%"]) {
    const text = encodeURIComponent("mongodb://" + user + ":hunter2@host/db");
    const masked = text.replace(MASK_REGEXES.ENCODED_ADDRESS, "$1***$3");
    assert.ok(!masked.includes("hunter2"), JSON.stringify(user) + ": " + masked);
    assert.ok(masked.endsWith("%40host%2Fdb"), JSON.stringify(user) + ": the rest stays as written: " + masked);
  }
});
