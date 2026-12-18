// What a text the owner receives must mean, checked by meaning and not by one wording: it names the alert, the cluster and
// a local time, it gives a plain cause and, where there is something to do, the action, and it carries no internal
// identifier. Raw cause tokens are kept out of these texts, and each assertion here still passes when the
// shipped wording changes but its meaning does not.
import assert from "node:assert";

import { WATCHED } from "./agentRun.mjs";

export const ALERT_EVENT = "OUTSIDE_METRIC_THRESHOLD";
export const LOCAL_TIME = /\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC[+-]\d{1,2}(?::\d{2})?/;

const INTERNAL_IDS = [
  [/\bwork-[0-9a-f]{8,}\b/, "a raw work id"],
  [/\bsession-[0-9a-f]{8,}\b/, "a raw session id"],
  [/\bexec-\d+\b/, "a raw execution id"],
  [/\bal(?:\d+|-endless-\d+)\b/, "a raw alert id"],
  [/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/, "a raw ISO timestamp"],
];
const CAUSE_TOKENS = [
  [/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/, "a snake_case token"],
  [/\(\s*[a-z]+\s*\)/, "a bare cause word in parentheses"],
];

function assertNone(text, patterns, what) {
  for (const [pattern, name] of patterns) assert.doesNotMatch(text, pattern, `${what} shows ${name}: ${JSON.stringify(text)}`);
}

/** A finding or a reply: model-written words (index names have underscores) are allowed, internal ids are not. */
export function assertNoInternalIds(text) {
  assertNone(text, INTERNAL_IDS, "the text");
}

/** A status notice is wholly MongoDBot's own words: no internal id and no cause token. */
export function assertPlainNotice(text) {
  assertNone(text, [...INTERNAL_IDS, ...CAUSE_TOKENS], "the notice");
}

/** The first line says which alert this is about: its type, the cluster and the local time it opened. */
export function assertNamesAlert(text) {
  const [first] = text.split("\n");
  assert.match(first, /^Alert:/, `the text does not start with the alert it is about: ${JSON.stringify(first)}`);
  assert.ok(first.includes(ALERT_EVENT), `the alert line does not name the alert type: ${first}`);
  assert.ok(first.includes(WATCHED.clusterName), `the alert line does not name the cluster: ${first}`);
  assert.match(first, LOCAL_TIME, `the alert line has no local time with an offset label: ${first}`);
  return first;
}

const LOST_CAUSES = {
  rate_limited: /limit/i,
  auth: /refused|expired|revoked/i,
  page_cap: /more alerts than/i,
};

/** The lost-visibility notice: cluster, local time since when, a plain cause, the consequence, and the action for a credential failure. */
export function assertLostVisibility(text, cause) {
  assert.ok(text.includes(WATCHED.clusterName), `the notice does not name the cluster: ${text}`);
  assert.match(text, LOCAL_TIME, "the notice has no local time with an offset label");
  assert.match(text, LOST_CAUSES[cause], `the notice does not give a plain cause for ${cause}: ${text}`);
  assert.match(text, /may go unreported/i, "the notice does not say what the loss means");
  if (cause === "auth") assert.match(text, /replace|rotat/i, "a credential failure gives no action");
  assertPlainNotice(text);
  return text.match(LOCAL_TIME)[0];
}
