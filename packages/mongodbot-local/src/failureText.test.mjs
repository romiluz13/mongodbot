import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";

import { failureText } from "./failureText.mjs";

const fetchFailed = (cause) => Object.assign(new TypeError("fetch failed"), { cause });

test("a failed request names the host and the cause that Node keeps in `cause`", () => {
  assert.strictEqual(failureText(fetchFailed(Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND", hostname: "api.github.com" }))), "fetch failed (api.github.com: ENOTFOUND)");
  assert.strictEqual(failureText(fetchFailed(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3000"), { code: "ECONNREFUSED", address: "127.0.0.1", port: 3000 }))), "fetch failed (127.0.0.1:3000: ECONNREFUSED)");
  const several = Object.assign(new AggregateError([Object.assign(new Error("x"), { code: "ECONNREFUSED", address: "::1", port: 8001 })]), { code: "ECONNREFUSED" });
  assert.strictEqual(failureText(fetchFailed(several)), "fetch failed (::1:8001: ECONNREFUSED)");
  assert.strictEqual(failureText(fetchFailed(Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" })), "api.github.com"), "fetch failed (api.github.com: UND_ERR_CONNECT_TIMEOUT)");
  assert.strictEqual(failureText(fetchFailed(new Error("certificate has expired")), "registry.npmjs.org"), "fetch failed (registry.npmjs.org: certificate has expired)");
});

test("a request cut off by its time limit says the host and that it ran out of time", () => {
  const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  assert.strictEqual(failureText(timeout, "api.github.com"), "The operation was aborted due to timeout (api.github.com: timed out)");
});

test("an error that is not a failed request, and a failed request that says nothing more, keep their own words", () => {
  assert.strictEqual(failureText(new Error("registry unreachable")), "registry unreachable");
  assert.strictEqual(failureText(fetchFailed(undefined)), "fetch failed");
  assert.strictEqual(failureText("plain text"), "plain text");
  assert.strictEqual(failureText(undefined), "undefined");
});

test("a real refused connection, as Node's fetch reports it, is named by its address and code", async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  let seen;
  try {
    await fetch("http://127.0.0.1:" + port + "/");
  } catch (error) {
    seen = error;
  }
  assert.strictEqual(failureText(seen), "fetch failed (127.0.0.1:" + port + ": ECONNREFUSED)");
});

test("an error that already carries its description is not described again", () => {
  const dns = fetchFailed(Object.assign(new Error("getaddrinfo ENOTFOUND api.github.com"), { code: "ENOTFOUND", hostname: "api.github.com" }));
  const wrapped = new Error(failureText(dns, "api.github.com"), { cause: dns });
  assert.strictEqual(failureText(wrapped), "fetch failed (api.github.com: ENOTFOUND)");
  assert.strictEqual(failureText(wrapped, "api.github.com"), "fetch failed (api.github.com: ENOTFOUND)");
  const slow = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const wrappedSlow = new Error(failureText(slow, "api.github.com"), { cause: slow });
  assert.strictEqual(failureText(wrappedSlow), "The operation was aborted due to timeout (api.github.com: timed out)");
  const failedCommand = new Error("systemctl --user restart mongodbot-stack failed; the failed container's log is in /h/stack-failed-start.log", { cause: new Error("systemctl failed (exit 1): Job for x failed | See y") });
  assert.strictEqual(failureText(failedCommand), failedCommand.message);
  const refused = new Error("could not run docker", { cause: Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }) });
  assert.strictEqual(failureText(refused), "could not run docker");
});

test("a time limit that DOMException numbers with its legacy code 23 is named by its words, not by the number", () => {
  const slow = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  assert.strictEqual(slow.code, 23);
  assert.strictEqual(failureText(slow, "api.github.com"), "The operation was aborted due to timeout (api.github.com: timed out)");
  assert.strictEqual(failureText(fetchFailed(Object.assign(new Error("x"), { code: 23 })), "api.github.com"), "fetch failed (api.github.com: x)");
});
