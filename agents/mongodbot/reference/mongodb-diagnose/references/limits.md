# Documented limits

Before relying on a check below, fetch and quote its page as guided in `references/phase-4-version-and-opportunities.md`. Verify the running-series match.

- `$indexStats` (`https://www.mongodb.com/docs/manual/reference/operator/aggregation/indexstats/`): counters apply only to the node where the query runs and count only user-driven access, so TTL deletion, chunk migration and replication are not counted; they reset on restart, on drop and recreate, and when the index is modified with `collMod`.
- `$collStats` (`https://www.mongodb.com/docs/manual/reference/operator/aggregation/collstats/`): in `latencyStats`, `latency` is the total in microseconds and `ops` the number of operations since startup; `queryExecStats.collectionScans.total` is the number of queries that performed a collection scan (the page names no start point).
- Hidden indexes (`https://www.mongodb.com/docs/manual/core/index-hidden/`): hiding or unhiding an index resets its `$indexStats`.
- `$sample` (`https://www.mongodb.com/docs/manual/reference/operator/aggregation/sample/`): the random cursor needs `$sample` first, a size under 5% of the documents and more than 100 documents; on a view it is never the first stage and scans.
- `explain` verbosity (`https://www.mongodb.com/docs/manual/reference/method/cursor.explain/`): `queryPlanner` runs the query optimizer to choose the winning plan; `executionStats` also executes the winning plan to completion.
- `getLog` (`https://www.mongodb.com/docs/manual/reference/command/getlog/`): the most recent 1024 events from memory; events over 1024 characters are truncated.
- `$queryStats` (`https://www.mongodb.com/docs/manual/reference/operator/aggregation/querystats/`): held in memory; documented as enabled on Atlas M10 and above; from MongoDB 9.0 it records a 1% sample of operations by default, so its counts are of sampled operations.
- Profiler (`https://www.mongodb.com/docs/manual/tutorial/manage-the-database-profiler/`): profiling can degrade performance, which is why its level is the operator's to change.
- Free and Flex clusters (`https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/`): unsupported stages and commands.

Production notes are at `https://www.mongodb.com/docs/manual/administration/production-notes/`. For production checklists read `references/briefs.md`. Prefer the knowledge base for unlisted questions.

- Index design: selectivity `https://www.mongodb.com/docs/manual/tutorial/create-queries-that-ensure-selectivity/`; the equality, sort, range guideline `https://www.mongodb.com/docs/manual/tutorial/equality-sort-range-guideline/`; sorting with indexes `https://www.mongodb.com/docs/manual/tutorial/sort-results-with-indexes/`; unnecessary indexes `https://www.mongodb.com/docs/manual/data-modeling/design-antipatterns/unnecessary-indexes/`; TTL indexes `https://www.mongodb.com/docs/manual/core/index-ttl/`.
- Schema design: unbounded arrays `https://www.mongodb.com/docs/manual/data-modeling/design-antipatterns/unbounded-arrays/`; bloated documents `https://www.mongodb.com/docs/manual/data-modeling/design-antipatterns/bloated-documents/`; `$lookup` use `https://www.mongodb.com/docs/manual/data-modeling/design-antipatterns/reduce-lookup-operations/`; schema validation `https://www.mongodb.com/docs/manual/core/schema-validation/`.
- Queries and clients: `$regex` and index use `https://www.mongodb.com/docs/manual/reference/operator/query/regex/`; `skip` `https://www.mongodb.com/docs/manual/reference/method/cursor.skip/`; connection pools `https://www.mongodb.com/docs/manual/administration/connection-pool-overview/`.
