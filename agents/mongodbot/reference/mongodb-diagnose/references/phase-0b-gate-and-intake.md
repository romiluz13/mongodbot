# Phase 0b. Identity, barrier and intake

Read after 0.3 and before deployment reads. Follow the shell forms and recording in `references/shell-and-recording.md`. Keep the same server and record every 0.4 read with CALL purpose `identity (0.4)`.

## 0.4 Gate observation

Call `list-connections` on the selected server. A connection configured at startup is `preconfigured`. A listed connection is not yet a connected one. Write `Connection: {id}` in STATE.md from the selected result before the first identity read. Use the selected id as `connectionId` in every database call. Both probed versions require it. When both the listing and argument are missing, record that the id is unavailable.

Try these identity forms in order, at most once each. Skip a missing tool. Stop at the first result. A refusal moves to the next form and a timeout ends the gate.

1. `aggregate-db`, database `admin`, pipeline `[{"$currentOp":{"allUsers":false,"idleConnections":false}},{"$limit":1},{"$project":{"_id":0,"host":1,"roles":"$$USER_ROLES"}}]`
2. The same without `"roles":"$$USER_ROLES"`.
3. `list-databases`.

These are the only database reads before barrier evidence. Forms 1 and 2 are refused on Atlas Free by design according to `https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/`. Mark the corresponding server sources unavailable on that tier. If all forms fail, stop. Without `aggregate-db`, mark rung 1 and the server-level `$currentOp` and `$queryStats` sources unavailable in this server version and include that in the freshness warning. Without a configured connection, ask the human to configure one before starting. See `references/tools.md` for excluded connection operations.

In STATE.md write `Target: host {host}, databases {names}`. For form 3 write `host not shown` and the database names. Keep the observation and the human's intended target separate. Compare with identity. The helper compares hosts in lower case and fills in port 27017 when absent. Correct an unparseable target before retrying. Equal database names alone do not identify a deployment. Form 3 also needs fresh confirmation of the configured target. A host or name-set mismatch holds the run. For a host mismatch, tell the human "The server answered as {observed}, not {target}." Ask the human to reply `confirm {host}` for the observed host, `restore {host}` for the recorded host, or `confirm databases {names}` for a mismatch or fresh form 3. Pass the human's reply verbatim with `--confirmed`. The helper accepts the recorded Target host and every individually confirmed member on later comparisons. Copy the recorded words into the report. Human provenance depends on the operator procedure. Confirm a changed `Target:` through identity.

- **Recovery.** Use the current recovery id. Complete identity only after resume passes for that id.
- **Prepared inheritance.** Allow the pinned server's 0.2 knowledge-source listing, 0.4 connection listing and ordered identity reads. With recovery also pending, allow only the common forms. A used-up request class allows no further calls in that class. Used-up database minutes admit only the bounded identity reads, recorded and counted. Wait for an explicit budget increase before any additional database read. Activate after the fresh identity comparison, then finish the barrier, freshness and intake. An invalid, changed or unreadable source closes the restart as `FINAL abandoned` with its reason. A decline leaves the predecessor unchanged. At activation, compare the fresh observation and predecessor target with the set of accepted hosts. For form 3 compare the configured targets. A target difference keeps the inheritance prepared and holds deployment work. Activate before final validation.
- **Same-target hold.** An unfinished sibling, closed or unclosed, can hold a new run after identity. For an unclosed predecessor, the operator confirms it stopped and can append `FINAL abandoned by the operator`. Inherit at most one closed predecessor. Ask the human to reply `inherit {run}`. Pass it verbatim to inherit --prepare, repeat identity and activate. For every other holding sibling, ask the human to reply `fresh run {run}` and pass it verbatim to inherit --fresh-run for that sibling. The hold lifts only when every holding sibling has its own active inheritance or fresh-run authorization. Include each authorization and that sibling's recorded never-repeat list in the report. Fresh-run approval imports no budget from the named sibling.
- **Uncertain predecessor requests.** The inherited record holds each unresolved source step. Name the source step as `{run}:E-n` and show the specific operation and target. Ask the human to reply `resolve {source step}` and pass it verbatim to inherit --resolve for that request. Use `count`, `global-log`, `explain {operation}` or `probe {operation}`. A class stays held until every unresolved request in it has been accounted for. Report any remaining gap. An uncertain request never becomes permission to repeat it.

Done when the 0.4 choice and result are recorded, every required comparison succeeds, any prepared inheritance is active and each sibling hold is lifted. Coverage reads are measured anew except the recorded requests that may never be repeated.

## 0.5 Write barrier, part two

- **Rung 1, measured roles.** Read Citations in `references/phase-4-version-and-opportunities.md` before the first fetch. Use the nonempty role list returned in 0.4. Each role must be `read`, `readAnyDatabase` or `clusterMonitor`, confirmed read-only against the fetched built-in roles page `https://www.mongodb.com/docs/manual/reference/built-in-roles/`. Record a roles error as unavailable. An empty list fails and is a finding. A custom role's name proves nothing. Verify the documented 7.0 floor and Free/Flex restriction for `$$USER_ROLES` before relying on them.
- **Rung 3, operator-provided.** Use when rungs 1 and 2 did not pass and the human offers evidence; never ask for it. Accept the relevant `connectionStatus` roles, Atlas database-user row, AI client access mode, MCP read-only setting or server `--dryRun` output. Label it OPERATOR-PROVIDED. Verify it identifies the selected server or connection and satisfies the same role or read-only-setting test. Reject writable, empty, ambiguous, unrelated or contradictory evidence.

Done when the database barrier has one passing rung with provenance and gaps, or records `Barrier: writable` as 0.3 says. Atlas passes on rung 2 or a shown read-scoped Atlas API identity. Read an unproven Atlas plane only through the observation list.

## 0.6 Names and freshness

After the database barrier, make two reads at most. Hold all other deployment reads until 0.7.

- Call `list-databases` for the names to confirm unless form 3 already returned them.
- Call `aggregate-db` on `admin` with `[{"$currentOp":{"allUsers":false,"idleConnections":true}},{"$match":{"appName":{"$regex":"^MongoDB MCP Server"}}},{"$group":{"_id":"$appName","connections":{"$sum":1}}}]`. One server name is MEASURED. List several without choosing one. With none or no access, record `not measured` and use the harness or ask the human.

Treat freshness as a warning. Record the running MCP version, latest published MCP version, installed plugin version and latest plugin version. Use this exact field shape. Use `unknown: {error}` only after a lookup fails.

~~~text
Versions: MCP server in use 2.1.2; latest MCP server 3.3.0; installed plugin 1.2.1; latest plugin 1.2.1
~~~

Read Citations in `references/phase-4-version-and-opportunities.md` before the first fetch. For the latest MCP version use the exact version lookup or fetch and read `tag_name` at `https://api.github.com/repos/mongodb-js/mongodb-mcp-server/releases/latest`.

```agent-command
npm view mongodb-mcp-server version
```

Read the installed version from the harness plugin list. For the latest plugin fetch `https://api.github.com/repos/mongodb/agent-skills/releases/latest` and read `tag_name`. Record the plugin's server range when shown, otherwise `not read`. Give the human the official update remedy from `references/harnesses.md` and leave the pin, updates and installation to them.

Read Citations in `references/phase-4-version-and-opportunities.md` before the first fetch. Fetch `https://api.github.com/repos/mongodb/agent-skills/contents/skills`. Use it to close the official skills table and mark official missing entries `published, not installed here`. Load `mongodb-mcp-setup` for remedies. Done when the four values, range, gaps and official skills are recorded.

## 0.7 Target and intake

Summarize preflight and ask these together. Answers can arrive in the launch prompt. Approval is the human's own words in this session for that item. Silence, a harness permission mode and an earlier general "go ahead" are not approval. Record "you decide" with the defaults it chooses.

1. **Target.** "I am connected through MCP server `{name}`, connection `{id}`, and it answered as `{host}` with databases `{names}`. Is this the deployment to diagnose?" Report `not shown` for absent facts. A configured connection is not a chosen target.
2. **Mode.** Incident with operation, time window and timezone, comparison period and decision, or baseline review across all areas without a named symptom.
3. **Scope.** Databases, collections, topology and hosting or tier. Treat Atlas Local in Docker as self-managed for checklists and upgrade target and say so.
4. **Member.** Confirm the member class and explain its effect on counters. The primary covers default application reads and writes. A secondary covers its own counters. `readPreference=primary` pins the primary. A direct connection pins one host. Secondary preference alone does not pin one member.
5. **Principal.** Which user and roles? MEASURED when rung 1 returned them, otherwise OPERATOR-PROVIDED.
6. **Query text.** May you read the global log, current operations, existing profiler records, plan-cache entries and Atlas slow-query samples? They can contain query values. Recommended: yes.
7. **Documents.** Default to shapes, types and sizes. Ask before reading any user document values.
8. **Budget.** Default to catalogue and telemetry plus bounded samples for every collection when at most 30. Ask which to read above that. Allow up to ten counts under 32 MB and 100,000 documents, each a full scan. "No counts" disables them. Executing probes wait for per-probe approval with the report. "No probes" skips both the question and counts. "Ask me mid-run" moves the approval request to the end of Phase 3. Allow one global log read and at most 20 planner explains in ten explain minutes. Allow 45 minutes of database work. The tool enforces response size per call through `responseBytesLimit`. Use status for the clock and keep waiting and documentation work outside it. Collect the block's evidence before working on its citations. For a budget increase, ask the human to reply `raise {field} to {total}`. Record it verbatim in STATE.md as `AUTHORIZATION: budget {field} {total} "{words}"`. For manual records use the clock in `references/shell-and-recording.md` at the start and end of each evidence step. If the clock is unavailable, say so and ask for a limit in calls.
9. **Application.** "Is the launch folder the application using this database? Which other folders hold code that does?" Propose it only with a top-level or one-level-down manifest. Ask which actions or jobs matter, which feel slow, whether the mix is read-heavy, write-heavy or balanced, and what other services, scripts or tools use this database. Accept "not known". With no manifest or folder, take the no-repository path.
10. **Output.** "My notes are in `RUN`; say so if you want them elsewhere." Move only on the human's instruction.

Keep work inside preflight until the target and intake are confirmed. On a connection change the human instructs, repeat 0.4–0.7. Record Target, Confirmed, Intake, Barrier, the tools table and phase hand-off, then run the Phase 0 gate. An unproven gate yields a preflight-only result. Authorize and bind as in `references/tools.md`. For connect, use `switch connection {label} to {host}` and check the bound member. Append the new `Barrier:` line.

## Sub-agents

Optional reading only. Test once with `references/briefs.md` before delegation. Require a returned `search-knowledge` tool, the matching heading from 0.1 and a working search. Record passed, failed with reason, or unavailable. A pass covers that sub-agent only. After it passes, use at most three at a time for one service's code, capability rows, checklists, blog posts or the Phase 5 attack as directed. Reproduce three rows or quotes and check all queries against R4. If a check disagrees, discard the return and do that work yourself. Report any database or Atlas call as a breach with the tool name.

## Preflight record

Before Phase 1 print the full skills and tools tables, knowledge sources, barrier rung and provenance per plane, observed target, quoted human confirmation and intake, Versions line, and sub-agent decision. Print both tables again in the report. Done when the Phase 0 gate passes and this record is complete.

```agent-command
python3 -I RUN/tools/diag.py connection --instructed {connection-label} "{words}"
```

```agent-command
python3 -I RUN/tools/diag.py connection {connection-id} --bind {connection-label}
```

Phase key: elm
