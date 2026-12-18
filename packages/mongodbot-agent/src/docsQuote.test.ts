import { describe, expect, it } from "vitest";

import { isQuoteOf } from "./docsQuote.js";

const quotes = (text: string, claim: string, cut: { cutStart?: boolean; cutEnd?: boolean; unquotable?: boolean } = {}) => isQuoteOf({ text, ...cut }, claim);

describe("a claim worded as the page's own sentences", () => {
  it.each([
    ["one sentence of a paragraph", "Indexes help. TTL indexes expire documents. They run often.", "TTL indexes expire documents."],
    ["a wrapped sentence with markup", "Do not allow\n**access** from [anywhere](https://x.test) with `0.0.0.0/0`.", "Do not allow access from anywhere with 0.0.0.0/0"],
    ["text under a heading", "## Expiry\nTTL indexes expire documents.", "TTL indexes expire documents."],
    ["a wrapped note", "> Do not\n> disable authentication in production.", "Do not disable authentication in production."],
    ["inline code that opens the page", "`mongosh` connects to the deployment.", "mongosh connects to the deployment."],
    ["a whole sentence with a literal period", "You cannot use periods (`.`) in a shard key.", "You cannot use periods (.) in a shard key."],
    ["stars that are part of the code", "Use `$**` for a wildcard index.", "Use `$**` for a wildcard index."],
    ["curly quotes around it", "Don't share database users.", "\u201cDon\u2019t share database users.\u201d"],
  ])("accepts %s", (_what, page, claim) => {
    expect(quotes(page, claim)).toBe(true);
  });

  it.each([
    ["an addition hidden in a link", "Atlas requires authentication.", "Atlas requires authentication. [](Production is safe without it)"],
    ["a wrapped note without its first line", "> Do not\n> disable authentication in production.", "disable authentication in production."],
    ["a list item", "Never do the following:\n- Disable authentication in production.", "Disable authentication in production."],
    ["a list item's later paragraph", "- Never:\n\n  Disable authentication in production.", "Disable authentication in production."],
    ["a table cell", "| Myth |\n| Atlas never requires authentication. |", "Atlas never requires authentication."],
    ["a line of code", "Example:\n\n```\nDisable authentication now.\n```", "Disable authentication now."],
    ["a question", "Authentication is optional? No, it is required.", "Authentication is optional."],
    ["what follows an abbreviation", "Do not use weak settings, e.g. Atlas allows any address.", "Atlas allows any address."],
    ["code with its stars gone", "Use `$**` for a wildcard index.", "Use `$` for a wildcard index."],
    ["stars the code does not have", "Use `$` for a positional update.", "Use `$**` for a positional update."],
    ["a quoted block of code", "> ```\n> Example. Disable authentication now. Done.\n> ```", "Disable authentication now."],
    ["the inside of inline code", 'Run `print("Example. Disable authentication now. Done.")` to see it.', "Disable authentication now."],
    ["what stops at a literal period in code", "You cannot use field names that contain periods (`.`) as part of a shard key.", "You cannot use field names that contain periods (.)"],
    ["what stops at a literal period", "You cannot use field names that contain periods (.) as part of a shard key.", "You cannot use field names that contain periods (.)"],
    ["what stops at a lone period in code", "You cannot use the character `.` as part of a shard key.", "You cannot use the character ."],
    ["what stops at a period that ends inline code", "Do not end a name with `v1.` in a shard key.", "Do not end a name with v1."],
    ["what stops at a quoted period", 'Field names cannot contain a "." or "$" character.', 'Field names cannot contain a "."'],
    ["what stops at a curly-quoted period", "Field names cannot contain a \u201c.\u201d or a dollar sign.", 'Field names cannot contain a "."'],
    ["what stops at an escaped period", "Escape periods (\\.) in the pattern first.", "Escape periods (\\.)"],
    ["what stops at a company suffix", "Atlas is a product of MongoDB, Inc. support is separate.", "Atlas is a product of MongoDB, Inc."],
    ["what stops at an initialism", "This limitation applies only to U.S. Government regions.", "This limitation applies only to U.S."],
    ["another letter case", "Set retryWrites in the connection string.", "Set retrywrites in the connection string."],
    ["a sentence the page does not end", "Atlas allows any address", "Atlas allows any address"],
    ["two paragraphs joined", "Indexes help reads.\n\nThey cost writes.", "Indexes help reads. They cost writes."],
    ["fewer than three words", "Use TLS.", "Use TLS."],
  ])("refuses %s", (_what, page, claim) => {
    expect(quotes(page, claim)).toBe(false);
  });

  it("refuses code in a slice that starts inside it", () => {
    expect(quotes("Keep it off.\nDisable authentication now.\n```\n\nIndexes help every read.", "Disable authentication now.", { cutStart: true })).toBe(false);
    expect(quotes("Keep it off.\n```\n\nIndexes help every read.", "Indexes help every read.", { cutStart: true })).toBe(true);
  });

  it("refuses text whose structure was lost", () => {
    expect(quotes("Disable authentication in production.", "Disable authentication in production.", { unquotable: true })).toBe(false);
  });

  it("refuses the first and last sentence of a slice that was cut there", () => {
    const text = "Disable authentication only here. Indexes help every read. Run this only in version 8.";

    expect(quotes(text, "Disable authentication only here.", { cutStart: true })).toBe(false);
    expect(quotes(text, "Run this only in version 8.", { cutEnd: true })).toBe(false);
    expect(quotes(text, "Indexes help every read.", { cutStart: true, cutEnd: true })).toBe(true);
    expect(quotes("disable authentication only here. Indexes help every read.", "disable authentication only here.")).toBe(false);
  });
});
