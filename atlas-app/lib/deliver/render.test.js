"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { renderResult, ownerMessageContaining } = require("./render");

const OWNERS = "please do not drop the logs collection, the nightly job is not paused";

function result(kind, over) {
  return Object.assign({ kind, workId: "w1", summary: "Summary words.", coverageGaps: [], claims: [] }, over);
}

function claim(text, label, evidenceIds, extra) {
  return Object.assign({ text, label, evidenceIds: evidenceIds || [] }, extra || {});
}

const WHEN = new Date("2026-11-21T10:05:00Z");
const LINE = "Alert: OUTSIDE_METRIC_THRESHOLD on cluster1, opened 2026-11-21 11:00 UTC+2";

test("a finding shows its summary as the agent's words and each claim with its label and evidence ids", () => {
  const text = renderResult(
    { resultKind: "finding", unsolicited: true, observedAt: WHEN, alertLine: LINE, result: result("finding", { claims: [claim("Scans rose 4x", "MEASURED", ["E1", "E2"])], coverageGaps: ["no profiler"], handoff: "Check the orders index." }) },
    {}
  );
  assert.ok(text.startsWith(LINE + "\n\nMongoDBot finding\n\nSummary: Summary words."), text);
  assert.doesNotMatch(text, /UTC\)|started/);
  assert.match(text, /Summary: Summary words\./);
  assert.match(text, /1\. \[MEASURED\] Scans rose 4x \(evidence: E1, E2\)/);
  assert.match(text, /Not covered:\n- no profiler/);
  assert.match(text, /MongoDBot's suggestion: Check the orders index\./);
  assert.doesNotMatch(text, /Next step/);
});

test("a finding stored before alert lines existed has no alert line and still renders", () => {
  const text = renderResult({ resultKind: "finding", unsolicited: true, observedAt: WHEN, result: result("finding", { claims: [claim("c", "MEASURED", ["E1"])] }) }, {});
  assert.ok(text.startsWith("MongoDBot finding\n\nSummary: Summary words."), text);
});

test("a DOCUMENTED claim names its knowledge-base source and a claim without ids says so", () => {
  const text = renderResult(
    {
      resultKind: "finding",
      unsolicited: true,
      observedAt: WHEN,
      result: result("finding", { claims: [claim("Doc says X", "DOCUMENTED", ["E3"], { basis: "knowledge-base" }), claim("Probably Y", "INFERRED", [])] }),
    },
    {}
  );
  assert.match(text, /1\. \[DOCUMENTED\] Doc says X \(evidence: E3; source: MongoDB knowledge base\)/);
  assert.match(text, /2\. \[INFERRED\] Probably Y \(no evidence ids cited\)/);
});

test("an OPERATOR-PROVIDED claim never appears in unsolicited output, even when the owner's message is available", () => {
  const text = renderResult(
    {
      resultKind: "finding",
      unsolicited: true,
      observedAt: WHEN,
      result: result("finding", { claims: [claim("drop the logs collection", "OPERATOR-PROVIDED", []), claim("Scans rose", "MEASURED", ["E1"])] }),
    },
    { ownerMessage: OWNERS }
  );
  assert.doesNotMatch(text, /OPERATOR-PROVIDED/);
  assert.doesNotMatch(text, /logs collection/);
  assert.doesNotMatch(text, /You wrote/);
  assert.match(text, /1\. \[MEASURED\] Scans rose/);
});

test("quoterender: an operator-provided fragment renders as the owner's whole stored message, marked as the owner's words", () => {
  const text = renderResult({ resultKind: "reply", unsolicited: false, result: result("reply", { claims: [claim("drop the logs collection", "OPERATOR-PROVIDED", [])] }) }, { ownerMessage: OWNERS });
  assert.match(text, /1\. \[OPERATOR-PROVIDED\] You wrote: "please do not drop the logs collection, the nightly job is not paused"/);
  assert.doesNotMatch(text, /"drop the logs collection"/);
});

test("quoterender: the reply fragments all render as the whole message, once", () => {
  const fragments = ["drop the logs collection", '"the nightly job is"', "job is not", "a", "DROP THE LOGS COLLECTION", "“job is not”"];
  const text = renderResult(
    { resultKind: "reply", unsolicited: false, result: result("reply", { claims: fragments.map((f) => claim(f, "OPERATOR-PROVIDED", [])) }) },
    { ownerMessage: OWNERS }
  );
  const quotes = text.split("You wrote:").length - 1;
  assert.strictEqual(quotes, 1);
  assert.match(text, /You wrote: "please do not drop the logs collection, the nightly job is not paused"/);
});

test("quoterender: a claim that is not in the owner's message, or no stored message at all, omits the claim", () => {
  const notThere = renderResult({ resultKind: "reply", unsolicited: false, result: result("reply", { claims: [claim("restart the primary", "OPERATOR-PROVIDED", []), claim("Measured", "MEASURED", ["E1"])] }) }, { ownerMessage: OWNERS });
  assert.doesNotMatch(notThere, /restart/);
  assert.doesNotMatch(notThere, /OPERATOR-PROVIDED/);
  assert.match(notThere, /1\. \[MEASURED\] Measured/);
  for (const ownerMessage of [undefined, null, ""]) {
    const none = renderResult({ resultKind: "reply", unsolicited: false, result: result("reply", { claims: [claim("drop the logs collection", "OPERATOR-PROVIDED", [])] }) }, { ownerMessage });
    assert.doesNotMatch(none, /You wrote/);
    assert.doesNotMatch(none, /logs/);
  }
});

test("a reply starts with its summary and an unavailable result says MongoDBot could not finish", () => {
  const reply = renderResult({ resultKind: "reply", unsolicited: false, result: result("reply", { summary: "Yes, it is safe." }) }, {});
  assert.match(reply, /^Yes, it is safe\./);
  const unavailable = renderResult({ resultKind: "unavailable", unsolicited: true, observedAt: WHEN, alertLine: LINE, result: result("unavailable", { summary: "No access to metrics.", coverageGaps: ["metrics"] }) }, {});
  assert.ok(unavailable.startsWith(LINE + "\n\nMongoDBot could not finish this diagnosis. Reply to ask it to look again, or check the alert in Atlas.\n\n"), unavailable);
  assert.match(unavailable, /Summary: No access to metrics\./);
  assert.match(unavailable, /Not covered:\n- metrics/);
  const chat = renderResult({ resultKind: "unavailable", unsolicited: false, result: result("unavailable", { summary: "No access." }) }, {});
  assert.match(chat, /^MongoDBot could not answer this\./);
});

test("the text never exceeds the 4096 characters Telegram accepts, and drops whole claims first", () => {
  const big = result("finding", {
    summary: "s".repeat(800),
    handoff: "h".repeat(800),
    coverageGaps: new Array(8).fill("g".repeat(200)),
    claims: new Array(8).fill(claim("c".repeat(350), "MEASURED", ["E1", "E2", "E3", "E4", "E5", "E6"])),
  });
  const text = renderResult({ resultKind: "finding", unsolicited: true, observedAt: WHEN, result: big }, {});
  assert.ok(text.length <= 4096, "length " + text.length);
  assert.match(text, /Summary: s{800}/);
  assert.match(text, /more claims? not shown/);
  const small = renderResult({ resultKind: "finding", unsolicited: true, observedAt: WHEN, result: result("finding", { claims: [claim("c", "MEASURED", ["E1"])] }) }, {});
  assert.doesNotMatch(small, /not shown/);
});

test("a result with an unexpected shape renders nothing rather than guessing", () => {
  assert.throws(() => renderResult({ resultKind: "finding", unsolicited: true, result: null }, {}), /result/);
});

function quoted(message, claimText) {
  const text = renderResult({ resultKind: "reply", unsolicited: false, result: result("reply", { claims: [claim(claimText, "OPERATOR-PROVIDED", [])] }) }, { ownerMessage: message });
  const i = text.indexOf("1. ");
  return i === -1 ? null : text.slice(i);
}

test("wholemessage: every shape of the owner's message renders whole, so a quote never loses its negation", () => {
  const cases = [
    "Please do not drop the logs collection",
    "Please do not\ndrop the logs collection",
    "Please do not\r\ndrop the logs collection.",
    "Please do not\n\ndrop the logs collection",
    "Please don't... drop the logs collection",
    "Please do not\u2026 drop the logs collection",
    "I do not want you to e.g. drop the logs collection",
    "Do not do it. Fine? Yes! But drop the logs collection later, Mr. Smith said no",
    "Fine.\nPlease do not\ndrop the logs. Thanks.",
  ];
  cases.forEach((message) => {
    const claimText = message.indexOf("logs collection") !== -1 ? "drop the logs collection" : "drop the logs";
    assert.strictEqual(quoted(message, claimText), '1. [OPERATOR-PROVIDED] You wrote: "' + message + '"', JSON.stringify(message));
  });
});

test("wholemessage: a message of exactly 500 characters is shown whole and one of 501 omits the claim", () => {
  const filler = (n) => "x".repeat(n);
  const at500 = "do not drop the logs collection " + filler(500 - "do not drop the logs collection ".length);
  assert.strictEqual(at500.length, 500);
  assert.strictEqual(quoted(at500, "drop the logs collection"), '1. [OPERATOR-PROVIDED] You wrote: "' + at500 + '"');
  const at501 = at500 + "x";
  assert.strictEqual(quoted(at501, "drop the logs collection"), null);
  const text = renderResult({ resultKind: "reply", unsolicited: false, result: result("reply", { claims: [claim("drop the logs collection", "OPERATOR-PROVIDED", []), claim("Measured", "MEASURED", ["E1"])] }) }, { ownerMessage: at501 });
  assert.doesNotMatch(text, /You wrote|OPERATOR-PROVIDED|xxxx/);
  assert.match(text, /1\. \[MEASURED\] Measured/);
});

test("wholemessage: matching ignores case, spacing and one pair of quotes; a claim not in the message, an empty claim or no message omits the claim", () => {
  assert.strictEqual(quoted("Line one.  Drop   the logs.", '"drop the LOGS"'), '1. [OPERATOR-PROVIDED] You wrote: "Line one.  Drop   the logs."');
  assert.strictEqual(quoted("Do not\ndrop it. Do it.", "do not drop it"), '1. [OPERATOR-PROVIDED] You wrote: "Do not\ndrop it. Do it."');
  assert.strictEqual(quoted("Please do not drop the logs", "restart the primary"), null);
  assert.strictEqual(quoted("Hello. World.", ""), null);
  assert.strictEqual(quoted("Hello. World.", "   "), null);
  assert.strictEqual(quoted(undefined, "hello"), null);
  assert.strictEqual(quoted("Hello", 7), null);
});

test("wholemessage: two claims from one message render the message once, and the old sentence helpers are gone", () => {
  const text = renderResult({ resultKind: "reply", unsolicited: false, result: result("reply", { claims: [claim("Do not", "OPERATOR-PROVIDED", []), claim("the logs", "OPERATOR-PROVIDED", [])] }) }, { ownerMessage: "Do not drop. The logs matter." });
  assert.strictEqual(text.split("You wrote:").length - 1, 1);
  const render = require("./render");
  assert.strictEqual(render.ownerSentenceContaining, undefined);
  assert.strictEqual(typeof ownerMessageContaining, "function");
});

function sourced(sources, extra) {
  return renderResult(
    { resultKind: "finding", unsolicited: true, alertLine: LINE, result: result("finding", { claims: [claim("Scans rose", "MEASURED", ["E1"], Object.assign({ sources }, extra || {}))] }) },
    {}
  );
}

test("sourcesrender: a claim with sources shows each tool name in place of the bare evidence id", () => {
  const text = sourced([{ evidenceId: "E1", tool: "get_index_stats" }, { evidenceId: "E2", tool: "get_collection_stats" }]);
  assert.match(text, /1\. \[MEASURED\] Scans rose \(from get_index_stats, get_collection_stats\)/);
  assert.doesNotMatch(text, /E1|evidence:/);
});

test("sourcesrender: a knowledge source shows its title and URL, a bare knowledge result shows the tool name", () => {
  const text = sourced([{ evidenceId: "E1", tool: "search_knowledge", title: "Index Statistics", url: "https://www.mongodb.com/docs/manual/reference/operator/aggregation/indexStats/" }]);
  assert.match(text, /\(from Index Statistics - https:\/\/www\.mongodb\.com\/docs\/manual\/reference\/operator\/aggregation\/indexStats\/\)/);
  const titleOnly = sourced([{ evidenceId: "E1", tool: "search_knowledge", title: "Index Statistics" }]);
  assert.match(titleOnly, /\(from Index Statistics\)/);
  const bare = sourced([{ evidenceId: "E1", tool: "search_knowledge" }], { basis: "knowledge-base", label: "DOCUMENTED" });
  assert.match(bare, /\(from search_knowledge\)/);
  assert.doesNotMatch(bare, /MongoDB knowledge base/);
});

test("sourcesrender: repeated tools show once, more than three sources are counted, and hostile titles and urls are cleaned", () => {
  const repeated = sourced([{ evidenceId: "E1", tool: "find" }, { evidenceId: "E2", tool: "find" }]);
  assert.match(repeated, /\(from find\)/);
  const many = sourced(["a", "b", "c", "d", "e"].map((t, i) => ({ evidenceId: "E" + i, tool: t })));
  assert.match(many, /\(from a, b, c and 2 more\)/);
  const hostile = sourced([{ evidenceId: "E1", tool: "search_knowledge", title: "Line one\nLine two\u202e" + "t".repeat(300), url: "javascript:alert(1)" }]);
  assert.doesNotMatch(hostile, /javascript:/);
  assert.doesNotMatch(hostile, /Line one\nLine two/);
  assert.match(hostile, /Line one Line two/);
  assert.ok(hostile.length < 700);
});

test("sourcesrender: an empty sources array renders as a claim without sources", () => {
  const text = sourced([]);
  assert.match(text, /1\. \[MEASURED\] Scans rose \(evidence: E1\)/);
});

test("wording: an unavailable findings result names the finding and the morning brief, never an alert", () => {
  const line = "Finding: shopcluster hit its autoscale ceiling";
  const text = renderResult({ resultKind: "unavailable", unsolicited: true, workKind: "findings_delta", alertLine: line, result: result("unavailable", { summary: "The answer did not follow the result contract." }) }, {});
  assert.ok(text.startsWith(line + "\n\nMongoDBot could not finish explaining this finding. It stays open and will appear in the morning brief.\n\nSummary: "), text);
  assert.doesNotMatch(text, /alert/i);
});

test("naming: an unavailable unsolicited result names the alert and gives a next step, without internal sentences about evidence ids", () => {
  const text = renderResult({ resultKind: "unavailable", unsolicited: true, alertLine: LINE, result: result("unavailable", { summary: "I could not read the cluster." }) }, {});
  assert.match(text, /Reply to ask it to look again, or check the alert in Atlas\./);
  assert.ok(text.startsWith(LINE));
});

const CUT_MARK = "cites more results than are listed, so a figure may rest on one not listed";
const cutGap = (named) => named + " cited more than 6 results; only 6 are listed, so a figure may rest on one not listed";
const longClaim = (n) => claim("Claim " + n + " " + "x".repeat(450), "MEASURED", ["E" + n]);

test("cut sources: the warning is on each claim it names, and stays when the message is too long for the coverage gaps", () => {
  const claims = [longClaim(1), longClaim(2), longClaim(3), longClaim(4), longClaim(5), longClaim(6), longClaim(7)];
  const text = renderResult({ resultKind: "reply", result: result("reply", { claims, coverageGaps: [cutGap("claims 1, 3 and 4"), "y".repeat(900)] }) }, {});
  assert.match(text, /\(coverage gaps not shown\)/);
  const marked = text.split("\n").filter((line) => line.indexOf(CUT_MARK) !== -1).map((line) => line.slice(0, 22));
  assert.deepStrictEqual(marked, ["1. [MEASURED] Claim 1 ", "3. [MEASURED] Claim 3 ", "4. [MEASURED] Claim 4 "]);
});

test("cut sources: an omitted claim of the owner's words cannot move the warning onto another claim", () => {
  const claims = [claim("words he never wrote", "OPERATOR-PROVIDED", []), claim("Scans rose", "MEASURED", ["E1"]), claim("Disk is fine", "MEASURED", ["E2"])];
  const text = renderResult({ resultKind: "reply", result: result("reply", { claims, coverageGaps: [cutGap("claim 2"), "no profiler"] }) }, {});
  assert.match(text, new RegExp("1\\. \\[MEASURED\\] Scans rose \\(evidence: E1; " + CUT_MARK + "\\)"));
  assert.match(text, /2\. \[MEASURED\] Disk is fine \(evidence: E2\)/);
  assert.match(text, /Not covered:\n- no profiler$/);
  assert.doesNotMatch(text, /claim 2 cited/);
});

test("cut sources: with no other gap there is no empty Not covered list, and an ordinary gap is never read as the note", () => {
  const claims = [claim("Scans rose", "MEASURED", ["E1"])];
  const only = renderResult({ resultKind: "reply", result: result("reply", { claims, coverageGaps: [cutGap("claim 1")] }) }, {});
  assert.doesNotMatch(only, /Not covered/);
  const other = renderResult({ resultKind: "reply", result: result("reply", { claims, coverageGaps: ["the third claim cited more than I read"] }) }, {});
  assert.match(other, /Not covered:\n- the third claim cited more than I read/);
  assert.doesNotMatch(other, new RegExp(CUT_MARK));
});

test("cut sources: a note that names a claim the result does not hold is kept as a gap", () => {
  const text = renderResult({ resultKind: "reply", result: result("reply", { claims: [claim("c", "MEASURED", ["E1"])], coverageGaps: [cutGap("claim 5")] }) }, {});
  assert.match(text, /Not covered:\n- claim 5 cited more than 6 results/);
});

test("a page reached twice is listed once, with its title whichever source came first", () => {
  const url = "https://www.mongodb.com/docs/manual/core/index-ttl";
  const titled = { evidenceId: "E1", tool: "search_knowledge", title: "TTL Indexes", url };
  const bare = { evidenceId: "E2", tool: "mongodb_docs_fetch", url: url + "/" };
  for (const sources of [[titled, bare], [bare, titled]]) {
    const text = renderResult({ resultKind: "reply", unsolicited: false, result: result("reply", { claims: [claim("c", "DOCUMENTED", ["E1", "E2"], { sources })] }) }, {});
    assert.match(text, /\[DOCUMENTED\] c \(from TTL Indexes - https:\/\/www\.mongodb\.com\/docs\/manual\/core\/index-ttl\)$/m, text);
  }
});

test("an answer ends with the MongoDB skills the run read, and says nothing when it read none", () => {
  const rendered = (skillsUsed) => renderResult({ resultKind: "reply", unsolicited: false, result: result("reply", skillsUsed ? { skillsUsed } : {}) }, {});
  assert.ok(rendered(["mongodb-query-optimizer"]).endsWith("\n\nMongoDB skill used: query optimizer"), rendered(["mongodb-query-optimizer"]));
  assert.ok(rendered(["mongodb-search-and-ai", "mongodb"]).endsWith("\n\nMongoDB skills used: search and ai, MongoDB basics"));
  assert.doesNotMatch(rendered(), /skill/);
  const full = renderResult({ resultKind: "reply", unsolicited: false, result: result("reply", { summary: "x".repeat(4090), skillsUsed: ["mongodb"] }) }, {});
  assert.ok(full.length <= 4096);
});
