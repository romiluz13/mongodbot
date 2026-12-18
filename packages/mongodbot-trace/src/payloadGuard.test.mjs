import assert from "node:assert";
import test from "node:test";

import { invokeBodyProblems } from "./payloadGuard.mjs";

test("a body with a top-level message and a payload that holds no message is accepted", () => {
  assert.deepStrictEqual(invokeBodyProblems({ user_id: "owner", message: "hello", payload: { kind: "chat", workId: "w1" } }), []);
  assert.deepStrictEqual(invokeBodyProblems({ user_id: "owner", message: "hello" }), []);
});

test("planted bad bodies are refused: message both at the top level and inside payload", () => {
  const both = invokeBodyProblems({ user_id: "owner", message: "hello", payload: { message: "hello" } });
  assert.deepStrictEqual(both, ["payload.message is set (the platform refuses a request with message in both places)"]);
});

test("planted bad bodies are refused: no top-level message, or a message only inside payload", () => {
  assert.deepStrictEqual(invokeBodyProblems({ user_id: "owner", payload: { kind: "chat" } }), ["top-level message is missing"]);
  assert.deepStrictEqual(invokeBodyProblems({ user_id: "owner", message: "", payload: { kind: "chat" } }), ["top-level message is missing"]);
  assert.deepStrictEqual(invokeBodyProblems({ user_id: "owner", payload: { message: "hello" } }), [
    "top-level message is missing",
    "payload.message is set (the platform refuses a request with message in both places)",
  ]);
});

test("a payload that is not an object, or a body that is not an object, is refused", () => {
  assert.deepStrictEqual(invokeBodyProblems({ message: "m", payload: "x" }), ["payload is not an object"]);
  assert.deepStrictEqual(invokeBodyProblems(null), ["the body is not an object"]);
});
