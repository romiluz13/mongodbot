# Phase 6. Report and fix plan

Read LEDGER.md, QUERIES.md, APP.md, INDEXES.md, the checklist, capabilities and blog records, then run status using `references/shell-and-recording.md`. Write REPORT.md and FIX-PLAN.md under RUN from sanitized evidence. Use chat if files cannot be written privately. Keep raw output out of delivery. Deliver the report only to the human who requested the diagnosis. Keep it out of uploads and commits because it contains deployment details.

## Report order

1. **Summary.** Deployment in five lines and application in three, with services, call sites and “N of the server's M top shapes matched a query row”. Copy the final Validation and Counts lines exactly. Give severity totals, upgrade readiness and section 7 pointer or “on the newest series this hosting model can run”, the four checklist counts, skill load gaps and areas not assessed.
2. **Preflight record.** Include the full skills and tools tables and all the fields in `references/phase-0b-gate-and-intake.md`. List the authorizations the hook recorded in `.hook/authorizations.jsonl` when present, with their original words and source. Attribute their provenance to the run record. Copy each `AUTHORIZATION: identity-change` line from status verbatim on its own line in REPORT.md. Final validation checks for each line.
3. **Coverage.** Member, shard, database, collection, window and query-shape denominators. Include search files/hits/sites and the server shape match count. Use one row per Phase 3 area with its disposition and finding ids, Skill rule, KNOWLEDGE BASE line and sources read. Limit findings to measured coverage.
4. **Findings.** Use the format below and order most severe first.
5. **Leads without a citation.** Name the failed generic knowledge query and the official page fetch attempt, including errors. Use `references/limits.md` or an official page found by search. Assign neither severity nor ticket to a lead.
6. **Opportunities.** Use `references/phase-4-version-and-opportunities.md`.
7. **Upgrade recommendation.** Use the same reference for the published figures, readiness, prerequisites and lifecycle.
8. **Not assessed.** Give each missing area or source, its matrix state, what would unlock it, and any inherited class still held because a source request remains uncertain.
9. **Coverage table.** Every observation tool in the live list gets a counted use from status or a reason: connection-only, excluded, Atlas plane unproven, refused/failed with error, missing on running version, human refusal with words, nothing in measured scope, or human budget elapsed. For time, include the approved limit, status evidence, calls owed and an offer to continue. Documentation remains in scope after database time runs out. Make all remaining available required reads before delivery, within the gates. Never run an executing probe to fill a cell.
10. **For the human.** Put the single decision list for pending probes here, with the finding and cost. Include checklist items inaccessible through these tools in the page's words, and requested human results from `references/access.md`.
11. **Search, vectors and hybrid search.** Give the evidence and fit verdict from `references/phase-3-deep-dives.md`.
12. **Application and query map.** Give services, clients, flows, and the table with Id, Where, Caller, Type, Collection, Shape, Multiplicity, Certainty, Seen, Plan and Verdict. Count remaining call sites in CALLSITES.txt.

For a fresh run authorized against a held sibling, show the operator's words and the sibling's recorded never-repeat list. Use the inherited record for budget totals on a restart. Tell the human that a new session starts its own Phase 0 run instead of reopening the old phase, and that the restart carries the previous limits and never-repeat list. A predecessor citation is historical: include source run, UTC time and target. Use current evidence or `Needs verification:` for current-state claims. The helper resolves exact bytes from the direct predecessor and writes the cited records for review. A citation cannot use another sibling or a two-hop source.

## Finding format

Use the smallest sanitized excerpt. Each finding needs a DOCUMENTED quote for its rule. Make both citation attempts before moving an unsupported candidate to section 5. Keep a supported finding when its proposed fix lacks a citation, and offer no unsupported fix.

~~~text
### F-<n> <title>
Severity: <level> | Confidence: <level> | Area: <area>
Queries: Q-<n>[, Q-<m>]   (or: none, <reason>)
Skill rule: "<words>" (<skill>, <file>)   (or: no MongoDB skill covers this area / nothing in <skill> bears on this)
MEASURED: <tool and redacted arguments> at <UTC time> on <member or "member not shown"> [E-<n>]
  <excerpt, units and omissions>
OPERATOR-PROVIDED: <operator words, time and coverage>   (only if supplied)
KNOWLEDGE BASE: "<generic query>" in <source, version label> [K-<n>] -> <chunk or "no chunk states this rule">
DOCUMENTED: "<words>" <address> [D-<n>:<line>]
INFERRED: <why it matters>
Would be disproved by: <observation>
Valid for: <members, window, coverage>
Fix: T-<n>[, T-<m>]   (or: none proposed, <reason>)
~~~

For code evidence use `path:line [Q-n]`. For direct predecessor evidence use `[{source run}:E-n]` with time and target. An OPERATOR-PROVIDED line may replace or accompany a measurement and is never presented as one. Mark otherwise permitted unresolved claims with `Needs verification: {specific evidence that could confirm it}`: an inference without support, documentation from a different version, a recommendation with an unverified premise, or a human statement adopted as a premise. A marker cannot make an otherwise excluded finding or fix eligible.

- **Critical** means evidence of current data loss, outage or exposure. **High** means measured material cost on a ranked workload, or documented consequence from a resilience or security gap. **Medium** means measured inefficiency or risk with impact unshown. **Low** means hygiene.
- **High confidence** means measurement on the relevant member and window, documentation and attempted disproof. **Medium** means a measurement with a gap or approximation. **Low** means an inference-based lead.

## Tickets

One per supported fix. Use the document basis from the saved page and preserve the exact quote and id.

~~~text
### T-<n> <title> (fixes F-<n>, or: upgrade plan)
Where the change belongs: <application migration, model code, operator, or change process>
Exact change: <command or code for the operator, or plan>
Expected effect: <evidence that should change>
KNOWLEDGE BASE: "<generic query>" in <source, version label> [K-<n>] -> <chunk or "no chunk states this rule">
Documented basis: "<words>" <address> [D-<n>:<line>]
Risk: <locks, build time, plan changes or write overhead>
Test first: <the operator's test on a copy or in staging>
Rollback: <exact undo>
Evidence to rerun: <read-only call from F-<n>> [E-<n>], on <member>
Note: <for example: hiding an index resets its counters>
~~~

## Validation before delivery

Check Phases 1–5 against their completion criteria. Finish every reachable phase and record refusal, error or reason for coverage out of reach. Write the Phase 6 hand-off and run final validate.

Confirm that each E, D, K, Q, F and T id resolves; findings and tickets have their fields; citation lines carry the address, exact saved wording and line; every Q, I and unmet checklist row resolves to a finding, lead or verdict; each checklist item has a row; official skills have a heading or error; observation tools have a use or reason; and each gate ran. Say how many calls were recorded. Never claim every call was recorded. The helper prints Validation, Counts and Calls by tool and writes QUOTES.md. Copy Validation and Counts exactly.

Review what a checker cannot establish from syntax. Verify each skill quote with a focused search or the loaded body. Check that official skills were loaded at their homes or have documented errors. Account for every checklist and capability item, coverage behind each factual claim, and the summary totals. Verify the recommendation for a behind-target deployment and keep published performance figures in section 7. Compare exact quotes with the saved copy even in alternate labels, K-id lines, tables and multiple-quote lines. The checker understands straight or curly double quotes and apostrophe-free single quotes. Check order across short fragments yourself and avoid GitHub `git describe` refs. Keep quotation order and one citation per line with standard quotes. Use source-provided official addresses.

For each reported failure, correct what the evidence supports and retry at most twice. Report remaining failures as printed and identify any checker error. Never write lost evidence from memory. When the helper cannot run, check the same list by hand, put `validated by hand` in place of Validation in the summary, and fill QUOTES.md with each quote, file and line. Done when REPORT.md and FIX-PLAN.md record the checks and remaining gaps, and the summary agrees with them.

## After the report

Hand over with the one probe question if allowed by Phase 3. With explicit approval for a specific ticket, edit the scoped application code without running it against the database. For before-and-after, rerun a ticket's read-only evidence call within R8 and approved limits. Run only the explicitly approved executing probe, update the finding it decides and rerun validate to update the summary. The operator runs write experiments, including on a copy, hiding indexes or changing profiler settings. Read their result. After FINAL passes, the human may have you apply one ticket's database change in this session. Show its Exact change, Risk and Rollback, and ask the human to reply `apply T-{n}`. With that reply, make only that change, once, through the MCP write tool on the confirmed connection. A change no listed tool can make stays the operator's command. Then rerun the ticket's Evidence to rerun call and report both results. Each further change needs its own reply. Before FINAL the session stays read-only.

Phase key: hazel
