# Read-only roles and operator handoffs

## Read-only principal

Use these measured observations from MongoDB 8.0.38 with access control and the server in read-only mode. All three role combinations passed rung 1.

| Source | `clusterMonitor` + `read` on the database (recommended) | `clusterMonitor` alone (no user document readable) | `read` alone |
|---|---|---|---|
| `list-databases`, `db-stats`, `$collStats` | yes | yes | yes |
| `list-collections`, `collection-indexes`, `collection-schema`, `explain`, `$listCatalog`, `$planCacheStats`, samples | yes | refused | yes |
| `$indexStats`, `$queryStats`, logs, oplog, `local.system.replset`, `system.profile`, other users' operations | yes | yes | refused |
| `admin.system.version`, `admin.system.users` | refused | refused | refused |

The wider combination of readAnyDatabase and clusterMonitor provides the first column across databases. For refused sources ask for the output and record the error and documented privilege. Keep the narrow principal.

## Operator handoff

The baseline servers expose no general command tool. On request the operator runs these in mongosh and shares the output. Label any returned result OPERATOR-PROVIDED.

| Need | Command |
|---|---|
| cache, connections, operation and transaction counters | `db.serverStatus()` |
| member states, lag, elections | `rs.status()`, `rs.printSecondaryReplicationInfo()` |
| feature compatibility version | `db.adminCommand({getParameter: 1, featureCompatibilityVersion: 1})` |
| profiler level and slow threshold | `db.getProfilingStatus()` |
| collection options | `db.getCollectionInfos()` |
| own user and roles | `db.runCommand({connectionStatus: 1})` |
| sharding state and data distribution | `sh.status()`; `$shardedDataDistribution` on `admin` through mongos |
| index counters from the other members | `db.COLLECTION.aggregate([{$indexStats: {}}])` on each data-bearing member |

For CPU, disk and memory ask for the human's monitoring or Atlas charts. Record the member and window.
