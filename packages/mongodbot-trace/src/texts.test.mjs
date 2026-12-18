import assert from "node:assert";
import test from "node:test";

import { assertLostVisibility, assertNamesAlert, assertNoInternalIds, assertPlainNotice } from "./texts.mjs";

const LINE = "Alert: OUTSIDE_METRIC_THRESHOLD on cluster1, opened 2026-11-21 11:58 UTC+2";

test("a notice with a raw work id, alert id, execution id, cause token or ISO time is refused", () => {
  const leaks = [
    "MongoDBot work-10c43bfecb874e59320bfbca9ff11b18 failed.",
    "Alert al3 was refused.",
    "Run exec-4 ended.",
    "It stopped (budget_exhausted).",
    "Atlas refused (auth).",
    "Recorded at 2026-11-21T09:15:00.000Z.",
  ];
  for (const leak of leaks) assert.throws(() => assertPlainNotice(leak), assert.AssertionError, leak);
  assertPlainNotice(`${LINE}\n\nMongoDBot could not start a diagnosis: the agent invoker key was refused. It will not retry.`);
});

test("a finding may carry model-written index names but no internal id", () => {
  assertNoInternalIds("orders_idx_status has had 0 reads");
  assert.throws(() => assertNoInternalIds("work-10c43bfecb874e59320bfbca9ff11b18 finished"), assert.AssertionError);
});

test("the first line must name the alert type, the cluster and a local time", () => {
  assert.strictEqual(assertNamesAlert(`${LINE}\n\nbody`), LINE);
  for (const bad of ["MongoDBot finding", "Alert: OUTSIDE_METRIC_THRESHOLD on cluster1", "Alert: HOST_DOWN on cluster1, opened 2026-11-21 11:58 UTC+2", "Alert: OUTSIDE_METRIC_THRESHOLD on other, opened 2026-11-21 11:58 UTC+2"]) {
    assert.throws(() => assertNamesAlert(bad), assert.AssertionError, bad);
  }
});

test("a lost-visibility notice needs the cluster, a local time, a plain cause, the consequence and, for credentials, an action", () => {
  const since = "2026-11-21 12:05 UTC+2";
  const ok = `MongoDBot cannot see Atlas alerts for cluster1 since ${since}: Atlas refused the credentials. Replace the secret. New alerts may go unreported until this is fixed.`;
  assert.strictEqual(assertLostVisibility(ok, "auth"), since);
  assert.throws(() => assertLostVisibility(ok.replace("Replace the secret. ", ""), "auth"), assert.AssertionError);
  assert.throws(() => assertLostVisibility(ok.replace("cluster1", "a cluster"), "auth"), assert.AssertionError);
  assert.throws(() => assertLostVisibility(`${ok} (auth)`, "auth"), assert.AssertionError);
});
