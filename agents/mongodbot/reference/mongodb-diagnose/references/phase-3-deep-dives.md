# Phase 3. Deep dives

Read APP.md, QUERIES.md, INDEXES.md and `references/shell-and-recording.md`. Run the following areas as separate blocks. For each block open an evidence step, load its home skills, and record their load in STATE.md. Read Citations in `references/phase-4-version-and-opportunities.md` before the first fetch. Collect, record a generic knowledge query and K row, fetch its page and judge against the actual workload. Open the relevant skill reference. Every block verdict and finding carries `Skill rule: "{words}" ({skill}, {file})`. Use the skill quote as a lead. Use a fetched page as the DOCUMENTED basis. Quote a skill sentence only if it states the pattern. If no skill covers the area, record `no MongoDB skill covers this area`. If the home skill says nothing after you search for the pattern, record `nothing in {skill} bears on this`.

Use the verdicts findings, `no issue found in what was read`, `not applicable` after the skill is loaded, or `not assessed` with the missing source. An advisor, plan or skill result is a lead until tested against the workload.

## Queries and plans

Load `mongodb-query-optimizer` and `mongodb-natural-language-querying` for shapes and proposed ticket queries. Explain ranked shapes first, then human priorities and remaining literal or resolved shapes. Use server-observed shapes for dynamic cases, never an invented dynamic query. Approximate a write as a find on its filter and label the approximation. The tool supports find, aggregate and count.

Budget at most 20 planner explains unless raised, and ten explain minutes. Open `explain group {n}` with planned operations before calls. Group five with query-text permission and take the Phase 2 current-operations read between groups. Stop when an explain from this session is still running or an operation is waiting for a lock. Use groups of three without that permission. Record CALL lines when the group returns. Mark each skipped row `not explained: {limit}` and give the report count.

For each explained row match application filter, sort, projection and limit. Pass `"limit": 0` for unlimited find because the tool defaults to ten. The current schema lacks collation, hint, read concern, read preference, maxTimeMS and skip. If relevant options, real parameter values or the workload window are missing, describe the approximation and ask for an existing representative plan or trace. Withhold a cost or causal conclusion until then. A planner result cannot establish production latency. Use queryPlanner. Treat executionStats as an executing probe.

Record a plan or reason and verdict per Q row. For a per-item loop, report the plan cost for each result of its outer query. For unbounded results identify the practical bound or its absence. For joins record what the joined documents carry, with sizes from the schema block.

For plan cache use `aggregate` with `[{"$planCacheStats":{}},{"$project":{"createdFromQuery":0,"cachedPlan":0,"creationExecStats":0,"candidatePlanScores":0}},{"$limit":100}]`. Read excluded fields only with query-text permission.

## Indexes

Load `mongodb-query-optimizer` and `mongodb-schema-design`. Use Phase 2 specs, sizes, usage and build state. Classify every I row as supports Q-n, redundant with I-n, unused in this window, low-selectivity lead, or unexplained by code. Then write its verdict. Read `references/limits.md` for member and reset limits.

Test leads for unsupported ranked shapes or call sites, compatible prefix redundancy, zero counters, a single field of low cardinality, unexplained indexes and index size disproportionate to data. Use a Boolean type as evidence of limited cardinality. For other fields count distinct values in the sample only with `[{"$sample":{"size":N}},{"$group":{"_id":"$FIELD"}},{"$count":"distinct"}]`. Report D distinct values in a sample of N.

For an index serving no mapped queries while outside clients exist, write `not explained by the code read; clients outside it exist` and ask the human. Use unused only for observed members and the window since accesses.since. A drop proposal requires counters for every data-bearing member that serves reads, supplied by the human.

## Schema and document shape

Load `mongodb-schema-design`. Use one N per plain collection. With more than 100 documents, N is below 5% of count and at most 200 (at most 74 for 1,500). Confirm the random-cursor rule at `https://www.mongodb.com/docs/manual/reference/operator/aggregation/sample/`. At 100 or fewer the server scans: sample only under 32 MB, up to count. Skip empty collections. Use the probe path for views, time series and samples outside these conditions. The 200 and 32 MB caps are the skill's limits.

Use collection-schema with sampleSize N, and these sizes:
`[{"$sample":{"size":N}},{"$group":{"_id":null,"n":{"$sum":1},"avgBytes":{"$avg":{"$bsonSize":"$$ROOT"}},"maxBytes":{"$max":{"$bsonSize":"$$ROOT"}}}}]`

For an array in the schema add `"maxItems":{"$max":{"$cond":[{"$isArray":"$FIELD"},{"$size":"$FIELD"},0]}}` to the group. Say the sample "may not represent the full schema". If avgObjSize from collStats is clearly higher, record the missed large documents and queue the maximum probe `[{"$group":{"_id":null,"maxBytes":{"$max":{"$bsonSize":"$$ROOT"}}}}]`. Alert the human before sampling when keys are data.

Compare samples with the validator and MODELS.md. For mixed, missing and contradicted types, list every Q shape naming the field and how minority values affect it. Cite numeric-only sum behavior and comparison order from `https://www.mongodb.com/docs/manual/reference/operator/aggregation/sum/` and `https://www.mongodb.com/docs/manual/reference/bson-type-comparison-order/`. If a business-facing total, ranking or date filter can silently change, carry a distinct finding with its Q row.

## Storage and lifecycle

Load `mongodb-schema-design`. Compare db-stats and collStats data, storage and free size, index footprint, average document size, capped and time-series settings and TTL indexes. Use two readings or the human for growth. For cache pressure, disk and CPU use `references/access.md`.

## Replication and resilience

Use local.system.replset config, the oplog window and application's write concern and preference. Member states, lag and elections are operator handoffs. Treat atlas-inspect-cluster as control-plane metadata when the Atlas barrier passed.

## Sharding

Read config.shards, queryPlanner targeting for a representative shape, and shard keys in the catalogue. For data distribution use the operator handoff.

## Connections and client configuration

Load `mongodb-connection`. Use the Phase 2 client inventory, listLocalSessions through aggregate-db if needed, and APP.md client construction. Compare lifetime, pool limits, timeouts and retry settings by process/request. Ask for application telemetry for pool wait.

## Security posture

Use the gate's roles. An empty list is a finding. For admin.system.users use find with projection `{"credentials":0}`. On a proven Atlas plane use atlas-list-db-users and atlas-inspect-access-list. Use connection-string locations only and TLS options from APP.md. Name the diagnostic principal and narrowest sufficient option in `references/access.md`. Record audit and transport settings as OPERATOR-PROVIDED.

## Search, vectors and hybrid search

Load `mongodb-search-and-ai` and its references for each discovered search type, always including its hybrid-search.md. Assess every deployment. Use listSearchIndexes, collection-indexes, mongot clients and hosting. Search the confirmed code for search, vectorSearch, rankFusion, scoreFusion, text, text regex, embedding logic and other engine clients. Look in samples for fixed-length numeric arrays or binary vectors. Compare index definitions with actual queries.

For report section 11, quote what hybrid search is from `https://www.mongodb.com/docs/vector-search/hybrid-search/hybrid-search-overview/` and the skill reference. Quote required stage versions and supported hosting. Give an INFERRED fit verdict with a measured reason. `Does not fit here` is valid. Keep original commentary within 120 words. Execute no search stage. Ask for the owner's eval set for retrieval quality.

## Special workloads

Load `mongodb-atlas-stream-processing` and `mongodb-qe-size-estimation`. Read time-series settings and collStats buckets, change-stream consumers and oplog window, and transaction activity and settings. Never open a live stream. For stream processing use atlas-streams-discover only on a proven Atlas plane, otherwise use repository consumers. Use human-supplied counts only for Queryable Encryption sizing.

## Atlas advisors and alerts

With the plane proven, use the selected scope and `references/tools.md`. Run atlas-get-performance-advisor and atlas-list-alerts for OPEN and then CLOSED history. List organisations and projects only to resolve the named target. If tools are missing, describe skipped coverage and its remedy.

## Backup and recovery

The tools provide no snapshot or restore job list. Ask the human for the policy, last successful restore test and recovery objectives. Record OPERATOR-PROVIDED or not assessed. A schedule alone does not prove a restorable backup.

## Checklists

After the areas, use `references/briefs.md` to fill CHECKLISTS.md. Measured unmet items become candidates for Phase 5 and share one finding when they have one cause. At delivery every unmet row names F-n, L-n or a dismissal reason.

## Counts and executing probes

Run R5 bounded counts for candidate findings whose number rests on a sample, unless refused. Resolve type/missing-field or oversized-array counts against the collection's recorded bounds. For each executing probe give member, decision, finding and documents and bytes scanned from collStats. Report them as awaiting approval and ask once with delivery. Explain that the tool has no time limit and a call cannot be stopped once started.

If the human asked to be prompted mid-run, ask here and execute only approved probes. Carry the declined and later probes into the report, asking again only for later proposals. A bare yes covers only probes with every collection read inside bounded-count limits and no document returned. The human must name other probes and grant separate document permission where needed. In an incident or rising load, report the list without asking.

Done when every area has a disposition, every Q row has a plan or explicit reason, every Q and I row has a verdict, and remaining pending rows name Phase 5 candidates in LEDGER.md. Record the hand-off and run the Phase 3 gate.

Phase key: chestnut
