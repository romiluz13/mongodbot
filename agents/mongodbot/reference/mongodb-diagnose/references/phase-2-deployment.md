# Phase 2. Map deployment and workload

Read `app/QUERIES.md`, `app/MODELS.md`, `deployment/TOOLS.md` and the evidence matrix in `references/shell-and-recording.md`. Apply the recorded scope, member, budget and query-text permission. Start with the catalogue, rank the available workload, then reconcile it against the code.

## A. Deployment

1. **Names.** Use `list-databases`, then `db-stats` and `list-collections` by in-scope database for names only. Cover every name. With at most 30 in-scope collections, run steps 2–4 on each. Above 30 ask which collections or name patterns to read first. There is no size ordering without one call per collection. Count unread collections in the denominator.
2. **Collection statistics.** On each selected collection run this `aggregate`:
   `[{"$collStats":{"storageStats":{},"latencyStats":{},"queryExecStats":{}}},{"$project":{"ns":1,"host":1,"localTime":1,"count":"$storageStats.count","size":"$storageStats.size","avgObjSize":"$storageStats.avgObjSize","storageSize":"$storageStats.storageSize","freeStorageSize":"$storageStats.freeStorageSize","nindexes":"$storageStats.nindexes","totalIndexSize":"$storageStats.totalIndexSize","indexSizes":"$storageStats.indexSizes","capped":"$storageStats.capped","timeseries":"$storageStats.timeseries.bucketCount","latencyStats":1,"queryExecStats":1}}]`

   A collection is plain when the returned ns matches the request and no timeseries value returns. View and time-series shapes differ. The old probes returned a view error on 8.0.38 and 9.0.8, and time series metadata without count, under system.buckets in 8.0.38 and its own namespace in 9.0.8. Classify from the actual response.
3. **Indexes.** Use `aggregate` with `[{"$indexStats":{}}]` for spec (unique, TTL, partial filter, sparse, collation, hidden), accesses.ops, accesses.since and host. Give each index an I id and verdict in `deployment/INDEXES.md`, pending until Phase 3. Use `collection-indexes` for names, keys and Search and Vector Search indexes where supported. Compare `collection-storage-size` with the sizes from collStats.
4. **Options.** Use `aggregate` with `[{"$listCatalog":{}}]` on the collection and read md.options for validator, validation level, capped and time-series options. Label the stage observed, not documented. It worked in the 8.0.38 and 9.0.8 probes without a public manual page. On failure ask the human for `db.getCollectionInfos()`.
5. **Version.** Read serverInfo.version from a queryPlanner explain result, then try `atlas-inspect-cluster` where authorized, then ask the human for `db.version()`. Write `Series:` as major.minor only. Set `Current:` from `https://www.mongodb.com/docs/manual/release-notes/`. Fetch uses both to select a series.
6. **FCV.** Use `find` on `admin.system.version` with `{"_id":"featureCompatibilityVersion"}`. If refused, ask the human for `db.adminCommand({getParameter: 1, featureCompatibilityVersion: 1})`.
7. **Replica set and oplog.** Read `local.system.replset` for settings and members (votes, priorities, hidden, delay and arbiters). On `local.oplog.rs` use `[{"$collStats":{"storageStats":{}}},{"$project":{"host":1,"localTime":1,"size":"$storageStats.size","maxSize":"$storageStats.maxSize","count":"$storageStats.count"}}]`, then `[{"$limit":1},{"$project":{"_id":0,"ts":1,"wall":1}}]` for the first natural-order entry. The observed window is localTime minus wall for that member.
8. **Shards.** Use `find` on `config.shards` and `config.settings`. This path was not probed in the baseline. Ask the human for `sh.status()` if needed.
9. **Connected clients.** Use `aggregate-db` on admin:
   `[{"$currentOp":{"allUsers":true,"idleConnections":true}},{"$match":{"clientMetadata":{"$exists":true}}},{"$group":{"_id":{"driver":"$clientMetadata.driver.name","version":"$clientMetadata.driver.version","app":"$appName"},"connections":{"$sum":1}}},{"$sort":{"connections":-1}},{"$limit":50}]`
   Record drivers, versions, applications and counts without query text.
10. **Local deployment.** Use `atlas-local-list-deployments` once if the human or hosting answer says local/Docker, or if hosting is unknown and 9 shows mongot clients. Record that a local Atlas deployment on this version runs on this machine. Label a match with the target INFERRED, omit other deployments' names and open no connection.
11. **Startup warnings.** Use `mongodb-logs` with `type: "startupWarnings"`. The observed configuration warnings have no query text. They do not consume the global log read.

## B. Workload

Use the available permitted sources and name which ones determine the ranking.

1. **Query stats, preferred.** Use `aggregate-db` on admin with `[{"$queryStats":{}},{"$limit":1}]` to see the shape of the source. Build the sort, limit and projection from returned fields because the manual does not guarantee a stable layout. Counts cover only collected workload. Read `references/limits.md`.
2. **Slow query log, with permission.** Use `mongodb-logs`, `type: "global"`, `limit: 1024`, once. The baseline returned about 400,000 characters. Search any harness-saved result for `Slow query` with a file tool. Tell the human that file's location and that it holds raw logs. Keep it outside RUN. On truncation record the shorter window and do not retry. Group by namespace and shape, using fields returned such as ns, queryShapeHash, durationMillis, workingMillis, keysExamined, docsExamined, nreturned, numYields and appName. Ask the human for the slow threshold from `db.getProfilingStatus()`.
3. **Current operations, with permission.** Use `aggregate-db` on admin:
   `[{"$currentOp":{"allUsers":true,"idleConnections":false}},{"$project":{"host":1,"op":1,"ns":1,"secs_running":1,"planSummary":1,"waitingForLock":1,"commandKeys":{"$map":{"input":{"$objectToArray":{"$ifNull":["$command",{}]}},"as":"c","in":"$$c.k"}}}}]`
   Record command keys and omit their values.
4. **Profiler, with permission and existing data.** Use `find` on the database's system.profile, projection ts, op, ns, millis, planSummary, keysExamined, docsExamined, nreturned, sort `{"ts":-1}`, limit 100. Preserve the profiler's configured level.
5. **Atlas, proven plane and M10 or larger.** Choose operations for `atlas-get-performance-advisor` from suggestedIndexes, dropIndexSuggestions and schemaSuggestions. Include slowQueryLogs only with query-text permission.

## C. Reconcile code and server

- Match each shape against Q rows by collection, operation, filter fields, sort and pipeline. Give matches Seen both and add their server counts. A dynamic row can match several shapes.
- Give each unmatched server shape a Q row, Seen server, Where `-` and the reported application and driver in Caller. Ask who sends it in the report. Advance the lead to a finding and ticket only for a recurring application client, excluding shells, GUIs and your own MCP client.
- Compare MODELS.md with the catalogue. List code-declared collections missing on the server, code-declared indexes missing on the server with known reasons, and server indexes absent from code.
- In APP.md state how many of the server's top shapes matched a Q row. With no repository, use server rows and ask who sends each of the ten costliest.

Done when every in-scope collection and index has a row or an explicit coverage gap, the member/database/collection denominators are shown, ranked shapes carry source/window/member or refusal, each query row has Seen code/server/both, and the Phase 2 hand-off and gate are recorded.

Phase key: cedar
