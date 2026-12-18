import assert from "node:assert";
import test from "node:test";

import { ERROR_CUT, FIELD_CUT, createLogger, redactor } from "./logger.mjs";

const SECRET = "7391Q4WX8J2KZ5Q9H7XQW3J";

function logged(secrets, fields) {
  const lines = [];
  createLogger({ write: (line) => lines.push(line), secrets }).log("function", fields);
  return lines[0];
}

test("an error field is shown up to the notice bound and any other field up to the field cut", () => {
  assert.strictEqual(FIELD_CUT, 200);
  assert.ok(ERROR_CUT > FIELD_CUT && ERROR_CUT <= 500, String(ERROR_CUT));
  assert.ok(logged([], { error: "e".repeat(ERROR_CUT + 50) }).endsWith(" error=" + "e".repeat(ERROR_CUT)));
  assert.ok(logged([], { note: "n".repeat(FIELD_CUT + 50) }).endsWith(" note=" + "n".repeat(FIELD_CUT)));
});

test("a secret that straddles a field cut is redacted, not cut to a printable prefix, at every offset", () => {
  for (const [name, cut] of [["error", ERROR_CUT], ["note", FIELD_CUT]]) {
    for (let offset = cut - SECRET.length - 2; offset <= cut + 2; offset++) {
      const line = logged([SECRET], { [name]: "x".repeat(offset) + SECRET + "tail" });
      assert.ok(!line.includes(SECRET.slice(0, 4)) && !line.includes(SECRET.slice(-4)), name + " at " + offset + ": " + line);
    }
  }
});

test("the redactor hides a secret and its URL-encoded form, and leaves a short string alone", () => {
  const redact = redactor([SECRET, "a/b c d e", "abc"]);
  assert.strictEqual(redact("x " + SECRET + " y " + encodeURIComponent("a/b c d e") + " abc"), "x <redacted> y <redacted> abc");
  assert.strictEqual(redactor([])("plain"), "plain");
});
