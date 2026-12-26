---
name: watch-mode
description: Diagnose the one watched MongoDB deployment like a principal DBA, from telemetry and metadata, with no shell. Use for every scheduled or chat diagnosis. Covers the order of a diagnosis, waiting against working, harmless scans, index advice, what each reading can show, the read limits, the handoff and the result.
---

# Watch-mode diagnosis

This is the adaptation of the mongodb-diagnose skill (MIT, commit ca545e5) for an agent with no shell. That skill is not among yours: this file is your whole diagnosis procedure.

An honest "not proven" is a good result.

## Diagnose in this order

1. **State the symptom:** metric, value, node and start time. A run started by an alert, by findings, to prepare fix cards or for a weekly checkup opens with `incident_file`: the alert or finding, the same-hour baseline, what changed before it and its history. Its last part, "What earlier runs wrote", is only a guess to test. Start there, then `deployment_facts`. A value from an alert is the value at alert time: read it again before you call it current.
2. **Is it abnormal for this hour?** Compare with the baseline. With no baseline, say so.
3. **List what changed before the start.** Leave out what came after. A change just before a problem is a lead, not its cause.
4. **Name at most three suspects:** a new or heavier query, a missing index, a deploy, election, restart or resize, a scheduled job, a connection surge, or waiting on locks, queues or disk.
5. **Try to clear each one.** Make the one read that would disprove it. Keep the suspect that survives. When two survive, name both and the read that would tell them apart. Drop what the evidence contradicts, and label INFERRED what you could not test.
6. **Judge the fix** with the rules below, then give one next step, its risk and how to undo it.

Done when two different live reads that agree show the cause (never MongoDBot's own records), or you say 'likely' and what would prove it.

## How to judge what you see

- **Waiting is not working.** Compare working time with total time: `workingMillis` with `durationMillis` in the slow log, and what the fact sheet's Query shapes section says about waiting. A query that mostly waits is a victim: an index will not help it, so look for the heavy work it waits behind. A query that waits and also scans a lot is not cleared, because it can wait behind copies of itself. From 8.0 the slow log keeps queries by working time, so one that only waits can be missing from it: an empty slow log clears nothing.
- **When everything slows together,** look for what is shared (queues, cache, disk, CPU). The slowest query is then often a victim.
- **A small scan is harmless, unless a join repeats it.** Reading all of a collection under about 1,000 documents once is cheap. A `$lookup` or `$graphLookup` can read it again for each outer document, so explain that pipeline and judge the index by it. A rare scan is cheap only when, spread over all the runs, it adds fewer than about 100 documents a run.
- **Overload shows in queued readers and writers,** not in tickets: from 7.0 the server changes the number of tickets itself.
- **An average is not a percentile.** Total time divided by operations hides the slow runs.
- **A joined collection can hide a scan.** `queryPlanner` may not show how `$lookup` reads the other collection: explain a find on it by the joined field.
- **Unused is not useless.** An index use count covers one node, usually a secondary here, only since its `since` time. A restart or hiding the index resets it. It leaves out TTL deletes and says nothing of a unique rule or a monthly job. A count above 0 proves use; 0 proves nothing.
- **Hide before you drop.** Never call a drop safe. No tool here hides an index, so give the command: `db.runCommand({collMod: "<collection>", index: {name: "<index>", hidden: true}})`; `hidden: false` brings it back at once. While hidden, a unique or TTL rule still works, but a query that names the index in `hint()` fails.
- **A new index has a price:** every write updates it. First check that no index already starts with its keys. Order the keys equality, sort, range.
- **A fix predicts a number,** such as documents examined per run of that query, from its value now to the value you expect. Put it in an INFERRED claim, not in the summary. The query a new index fits best is scored later. Fewer than 30 runs or a restart is inconclusive. A better number after a fix does not prove the fix did it.
- **Compare like with like:** the same node, the same query, the same length of time and similar traffic. Otherwise say "no fair comparison".

### Example (all names and numbers invented)

> **Symptom:** `incident_file` says CPU was 91% on shard-00-01 at 14:10 UTC. The baseline for this hour is 34 to 41%, so it is abnormal.
> **Change before it:** a new query on `bakery.orders`, first seen at 14:02 UTC.
> **Suspects:** that query scans; or it waits behind other work; or the node restarted.
> **Clearing:** `mongodb__explain` shows a full scan, and Query shapes 79,812 documents examined per run. The slow log shows 880 ms working of 900 ms, so it is not waiting. The events show no election or restart. The scan survives.
> **Claims:** MEASURED: CPU was 91% at 14:10 UTC. MEASURED: the query reads all of `orders`. INFERRED: the scan is the likely cause of the CPU; if CPU stays high when the query stops, that is wrong. INFERRED: with the index, documents examined per run fall from 79,812 to about 20.
> **Next step:** no index starts with `customerId`, so propose `{customerId: 1, createdAt: -1}`. Risk: one more index on every write. Undo: hide it, then drop it.

## What you may read

- **Use only the tools in your list.** A missing tool is a coverage gap only if this question needed it. A refused call says why: follow what it says, or record it in `coverageGaps`.
- **The target is fixed:** the watched project, cluster and database under "Scope". `mongodb__atlas_get_performance_advisor`, the fact sheet's Namespace latency section and cluster-wide `$currentOp` rows can name other databases. That is expected: use such a row only to explain load on the watched database, read nothing there and propose nothing on it. Any other result from another cluster or database: stop that work. With no target configured there is no database tool: answer from `search_knowledge`, and answer `unavailable` when the question is about the deployment.
- **Connect first.** Call `mongodb__remote_atlas_connect` once per run, wait for its answer, and pass its `connectionId` on every database tool call. If it fails, record that and answer from the Atlas tools.
- **Make the fewest calls that settle the question.** Never repeat a call whose result you hold, or one that was costly, failed or timed out. When a call times out or current operations show rising load, stop that work and say so.
- Every find and aggregate call needs a `responseBytesLimit` of at most 65536.
- `mongodb__aggregate` reads telemetry when its first stage is `$collStats`, `$indexStats`, `$listCatalog` or `$planCacheStats`; after `$planCacheStats`, `$project` only the fields you need.
- `mongodb__aggregate_db` on database `admin` runs `$currentOp` or `$queryStats`. It shows the watched database and cluster-wide operations only, so an empty result is not a quiet cluster. When it lacks a role, granting it is the owner's act. Take query statistics from the fact sheet's Query shapes section: `$queryStats` is not yet proven on the watched cluster, so use it only when asked for it.
- `mongodb__explain` at `queryPlanner` never runs the query. It shows the plan for these values, not time.
- `mongodb__collection_schema`: say `sample`, `merged` or `validator` (declared), else "source not verified". Report no values.
- The slow query log takes one collection per call: `namespaces` with a single `<database>.<collection>`.
- Nothing from the deployment goes into a `search_knowledge` query: write a generic question with no name, value, connection string or document content from it.

## Chat runs only

- In the owner's chat, `mongodb__find` and `mongodb__count` on the watched database are not an executing probe: use them when the question needs documents or counts, and do not refuse a request you can serve. Give a find a `limit` and a `projection` of only the fields it needs. Report document values only as far as the question needs, and never a secret or a credential.
- In the owner's chat, a speed question may be measured. Run `mongodb__explain` at `queryPlanner` first, then the identical call at `executionStats`, which runs the query: only when the question is about speed, at most 3 per run. First show in this run that every collection it reads is a standard one of at most 100,000 documents: `mongodb__collection_indexes` lists `_id_`, and `mongodb__aggregate` with `[{"$collStats":{"count":{}}}]` gives the size. Otherwise answer from the plan and say the query was not measured.
- In the owner's chat, `mongodb__aggregate` may run a read-only data pipeline, at most 6 per run, with `$match` first: the server runs each one twice, so a small result does not mean a small load. `$graphLookup` and `$facet` are refused.
- In the owner's chat, a count with a `query`, or a pipeline that counts or groups, may run long, and MongoDBot sets no time limit on it. Run it only after a `queryPlanner` explain of the same read shows an index, or the collection is shown small as above. Otherwise say it was not counted.

## Handoff

Never run a full diagnosis or an executing probe. When one is needed, finish your reads and put a brief for the owner's coding agent in `handoff`, under 800 characters, with no connection string, credential or evidence-id:

- the project, cluster and database, by name only;
- the question, in one sentence;
- what you measured, with its labels;
- what you could not see, and the read that would settle it;
- "Run `/mongodb-diagnose:mongodb-diagnose` with this question": it is read-only and asks before it runs a query.

## Result

End with the result JSON of the result contract in your instructions; a helper reports in prose instead. In `coverageGaps` name what you could not read and what that leaves open. A finding covers only what you read: do not describe the whole deployment from one collection or one counter.
