# Phase 4. Versions, upgrade and opportunities

Run in every mode. Read the deployment's series, driver, FCV and topology. Use Citations whenever a phase needs a MongoDB rule, then return to that phase.

## Citations

For every rule, ask the MongoDB knowledge base a generic question (R4), using query, limit and dataSources from 0.2. Use the source name and version label from the live listing. Record each query and returned addresses as a K row. Cite its K id on a `KNOWLEDGE BASE:` line in each finding, ticket, readiness item and area verdict. Mark different version when the running-version label is absent. If the tool fails or is missing, write `KNOWLEDGE BASE: not available ({error})` and use the official page for the claim. Before delivery inspect all queries for deployment identifiers. Tell the human if any leaked and sanitize before a rerun.

Fetch the official page, then quote from the saved copy. When the knowledge result lacks the page behind a limit, use `https://www.mongodb.com/docs/llms.txt` or its product index to find the official path and fetch its Markdown page. Use the source's path rather than guessing. Addresses from pages or tools must still pass the address rule.

## Fetch and quote

Use the forms in `references/shell-and-recording.md`. Single-quote the address and quote text so the shell preserves question marks, ampersands and dollar signs. Escape an embedded single quote as `'\''`. Fetch saves the page and D row. For docs it prefers Markdown and the running series. For HTML it keeps the served page and a searchable text copy. If a note offers tabs, fetch once more with `?allTabs=true` and quote the relevant tab. Fetch removes `utm_source` before the request and recording and reports the count.

Use quote with a D id and exact plain words. Drop markup from the input. A missing or repeated passage is a refusal. Use a unique phrase or the exact line with D-n:line. Use quote without an id to search every saved page. Use `quote` only for pages saved by `fetch`. For every citation on the helper path, paste `quote`'s complete output on one line:

~~~text
DOCUMENTED: "Indexes support efficient execution of queries" https://www.mongodb.com/docs/v8.0/indexes/ [D-1:3]
~~~

Under Documented basis or in a row reuse the part after DOCUMENTED. Use straight double quotation marks. Every quotation on that line must be in the saved page. For a table quote cells with text and name the columns and empty cells outside the quotes. Use the exact line for repeated cells. Quote the skill separately on the Skill rule line.

## Address rule

Use only these prefixes:
- `https://www.mongodb.com/`
- `https://raw.githubusercontent.com/mongodb/`
- `https://raw.githubusercontent.com/mongodb-js/`
- `https://api.github.com/repos/mongodb/`
- `https://api.github.com/repos/mongodb-js/`

After the prefix, allow characters from A–Z, a–z, 0–9 and `. _ ~ / # ? = & -`. Refuse dots in a `..` sequence, a dot path segment and empty internal segments. Rewrite a github.com blob URL under either MongoDB organization to its raw URL and recheck. Rewrite mongodb.com with or without https to www.mongodb.com and recheck.

On www.mongodb.com allow `/docs/`, `/company/blog/`, `/legal/` and `/products/`. Exclude community, forums and events. For raw GitHub the ref names a branch or tag using letters, digits, dot, underscore and hyphen. Refuse all-hex refs, refs and pull, and later path segments of 7–40 hex characters. For api.github.com allow releases/latest, releases/tags/{tag} and contents/{path}. An optional ref uses the same ref check. Other GitHub pages carry untrusted public text, such as issues and forks. Recheck every redirect before requesting it. Record refusals and move on.

Use MongoDB websites, its two GitHub organizations and published package registry entries as official sources within the procedure. Use web search or third-party pages only to find an official source. For blog citations apply `references/briefs.md`. A tool that summarizes a page gives INFERRED information, `seen in a summary`, and no quotation. If no route can save the page, save a knowledge-base chunk by hand under research/pages with a D row and identify that fallback in the report.

### By hand

Use the following form only when the helper cannot be used and the harness has no guard for this run. Check the address yourself first and ask for the running-series path first. For a /docs/ page strip the final slash and append .md. Check each response and repeat only after a 3xx redirect passes the same address rule. Save the D id, asked and served addresses, file, series and time.

```agent-command-hookless
curl -q -sS --proto '=https' --max-time 30 --max-filesize 12000000 -w '%{http_code} %{redirect_url}\n' -o 'RUN/research/pages/D-<n>.md' 'ADDRESS'
```

Compare the served path or named version before quoting. With a mismatch record different version and treat applicability as INFERRED. Search the saved copy for the quote and use the citation line above. With a guarded run, use the failure and closure options in `references/shell-and-recording.md`.

## Version match

The helper tries the running series path (for example /docs/v8.0/), reads Series and Current from STATE.md and qualifies the result by its final address. It can use the current manual when Current equals Series. In every other case keep `quote`'s `(different version: …)` note on the citation line. Keep the quote as the source's wording, treat the applicability as INFERRED and add the confirmation you need under `Needs verification:`. The baseline served versioned paths for 7.0, 8.0 and 8.3. Verify on this run. Fetch release notes as addressed. Refetch a rule page whose source row says series not recorded.

## Upgrade recommendation

Keep binary, FCV, driver, plugin MCP range, latest GA release and hosting support track separate. Upcoming is not GA. Fetch the release-notes index, versions page, lifecycle schedule and running-series release notes. Fetch driver compatibility when a driver is known. For an older series fetch up to six release-note and six compatibility pages through target, nearest first, plus the topology-specific procedure. List failed fetches with errors and flag an index fallback that does not serve the requested release.

Use `https://www.mongodb.com/docs/manual/release-notes/` for current recommendation, `https://www.mongodb.com/docs/mongodb-versions/` for the hosting track, and `https://www.mongodb.com/legal/support-policy/lifecycles` for dates. Target the newest series the host supports and say when it differs from the index. For a behind-target deployment quote the source and write a summary recommendation, section 7 and a planning ticket.

1. **What is gained.** In section 7 alone, make `MongoDB's published figures, not measured here` a table. Include every Performance Improvements line and announcement number for crossed releases, source, baseline and caveat. Match measured workload to documented claims and show the confirming test. Keep published performance figures out of findings, summary and ticket effects. The upgrade replaces no ticket.
2. **Prerequisites.** Name relevant compatibility changes, known issues (touches, does not, or not readable), the row from `https://www.mongodb.com/docs/drivers/compatibility/`, FCV and the right topology procedure. Verify headings name the intended release and starting version. Within the release-notes index look for `9.0/`, `9.0-compatibility/` and `9.0-upgrade-replica-set/`, `9.0-upgrade-standalone/` or `9.0-upgrade-sharded-cluster/`. For a jump from 8.0 use the corresponding `9.0-upgrade-from-8.0-{topology}/` path. Baseline paths used the release series plus compatibility or upgrade topology suffix. For 9.0 the straight paths start at 8.3, and 8.0 uses upgrade-from-8.0. For 8.3 the straight paths start at 8.2, and 8.0 uses upgrade-from-8.0. The baseline served 7.0, 8.0, 8.2, 8.3 and 9.0 pages. Recheck rather than treating an index redirect as a procedure.
3. **Lifecycle.** Include the published dates.
4. **Readiness.** Choose ready to plan, after prerequisites, or path not fully assessed with missing pages.

In the ticket give the procedure and prerequisites or the missing reads. Quote downgrade guidance or state none found. Keep upgrade commands for the operator. On target, quote the latest-patch rule and recommend patching if behind. Without hosting give index current and path not fully assessed without a target. With no reachable index write upgrade status not assessed and errors. The current label from list-knowledge-sources may supply a documented fallback. Record the human's reason for staying as OPERATOR-PROVIDED beside the recommendation.

## Opportunities

Use `references/briefs.md` for all capabilities across crossed releases and blog posts. Write CAPABILITIES.md and BLOG.md. Put yes rows in section 6 as INFERRED opportunities, with measured fit, page, release and supported tier/edition/host, GA status, adoption cost and confirming test. Link upgrade cost to section 7. Give counts of other rows and include the blog table. Opportunities have no severity or ticket and are outside the findings count.

Done when the section 7 sources were attempted and their quotations or errors recorded, capabilities and blog work is complete, and the Phase 4 hand-off and gate are recorded.

Phase key: cypress
