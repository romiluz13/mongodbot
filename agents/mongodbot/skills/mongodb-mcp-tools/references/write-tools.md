# MongoDB MCP write tools

Generated from `mcp-tools.catalogue.json` by `scripts/generate-mcp-tools-skill.mjs`. Do not edit it by hand.

Every tool below changes MongoDB or Atlas and applies only to the watched project, cluster and database, except where its entry says it creates something new; any other target is refused. One marked Destructive removes data or stops or changes a running service, and it cannot be undone with this tool. A drop, delete-many, update-many, rename, cluster upgrade, pause or resume runs only when the owner's whole chat message is its confirmation line (propose_write gives the forms).

### atlas-create-access-list
- Call: propose with propose_write.
- Purpose: Allow Ip/CIDR ranges to access your MongoDB Atlas clusters.
- Arguments: `cidrBlocks`, `comment`, `ipAddresses`, `projectId`
- Class: write
- Risks: Lets the named addresses reach the project's clusters. Name at least one entry in `ipAddresses` or `cidrBlocks`. The all-addresses address is refused, and so are an IPv4 block broader than /16, an IPv6 block broader than /48 and any IPv6 address outside the global unicast block 2000::/3.
- Example: `propose_write({"tool":"atlas-create-access-list","arguments":"{\"projectId\":\"<projectId>\",\"ipAddresses\":[\"203.0.113.10\"],\"comment\":\"<why this address>\"}","expectedEffect":"Adds 203.0.113.10 to the watched project's IP access list."})`

### atlas-create-cluster
- Call: propose with propose_write.
- Purpose: Create a MongoDB Atlas cluster (M10–M80, replica set or single shard, single or multi-region). Compute autoscaling is enabled by default: min instance size is set to the selected instance size, max is set two tiers above. Disk autoscaling is always enabled. For encryption at rest, the CMK provider must already have a valid configuration in the Atlas project. The tool returns immediately, use the atlas-inspect-cluster tool to poll the cluster state for readiness (state: IDLE). Connection strings are unavailable until the cluster reaches IDLE state. Always give `instanceSize`; ask the owner if they named none. If provider and regions are not already known, ask for the provider and desired locations together. Use atlas-get-regions to resolve natural-language locations or uncertain region codes before calling this tool.
- Arguments: `backup`, `clusterName`, `clusterType`, `computeAutoScaling`, `encryptionAtRestProvider`, `instanceSize`, `mongoDBVersion`, `projectId`, `provider`, `regions`, `terminationProtectionEnabled`
- Class: write
- Risks: Off unless the owner has set `_gatedWrites.clusters`; own chat message only; never run live by us. Cost: a dedicated cluster is billed every hour and its disk grows by itself; a free one costs nothing. One region, an allowed instance size; no compute autoscaling or backup. May add the server's IP to the access list, with no expiry.
- Example: `propose_write({"tool":"atlas-create-cluster","arguments":"{\"projectId\":\"<projectId>\",\"clusterName\":\"second-cluster\",\"provider\":\"AWS\",\"regions\":[\"US_EAST_1\"],\"instanceSize\":\"M10\"}","expectedEffect":"Creates the M10 cluster second-cluster in US_EAST_1."})`

### atlas-create-db-user
- Call: propose with propose_write.
- Purpose: Create an MongoDB Atlas database user
- Arguments: `clusters`, `projectId`, `roles`, `username`
- Class: write
- Risks: Gives someone access to data. `clusters` must list only the watched cluster, and each of `roles` must be `read` or `readWrite` on the watched database or a scratch database. Never give a password: the server generates one and it is shown to the owner once, on approval.
- Example: `propose_write({"tool":"atlas-create-db-user","arguments":"{\"projectId\":\"<projectId>\",\"username\":\"<username>\",\"roles\":[{\"roleName\":\"read\",\"databaseName\":\"<db>\"}],\"clusters\":[\"<cluster>\"]}","expectedEffect":"Creates the database user <username>, who can read <db> on the watched cluster."})`

### atlas-create-free-cluster
- Call: propose with propose_write.
- Purpose: Create a free MongoDB Atlas cluster
- Arguments: `name`, `projectId`, `region`
- Class: write
- Risks: Off unless the owner has set `_gatedWrites.clusters`; own chat message only; never run live by us. Cost: a dedicated cluster is billed every hour and its disk grows by itself; a free one costs nothing. `name` is the new cluster's name; `region` must be an allowed one. May add the server's IP to the access list, with no expiry.
- Example: `propose_write({"tool":"atlas-create-free-cluster","arguments":"{\"projectId\":\"<projectId>\",\"name\":\"small-cluster\",\"region\":\"US_EAST_1\"}","expectedEffect":"Creates the free cluster small-cluster in US_EAST_1."})`

### atlas-create-project
- Call: propose with propose_write.
- Purpose: Create a MongoDB Atlas project
- Arguments: `orgId`, `projectName`
- Class: write
- Risks: Off unless the owner has set `_gatedWrites.projects`; own chat message only; never run live by us. Cost: none, but the write credential needs Organization Project Creator. Only in the configured organization.
- Example: `propose_write({"tool":"atlas-create-project","arguments":"{\"orgId\":\"000000000000000000000000\",\"projectName\":\"Sandbox\"}","expectedEffect":"Creates the project Sandbox in the configured organization."})`

### atlas-load-sample-dataset
- Call: propose with propose_write.
- Purpose: Load a MongoDB sample dataset into an Atlas cluster, or check the status of a previously-initiated load. To start a new load, provide `clusterName` — the load runs asynchronously and the response includes a `jobId` and initial state. To check progress, call this tool again with `jobId` (sample dataset loads typically take 1–5 minutes). State can be WORKING, COMPLETED, or FAILED.
- Arguments: `clusterName`, `projectId`
- Class: write
- Risks: Off unless the owner has set `_gatedWrites.sampleData`; own chat message only; never run live by us. Cost: storage for every sample database. The watched cluster only.
- Example: `propose_write({"tool":"atlas-load-sample-dataset","arguments":"{\"projectId\":\"<projectId>\",\"clusterName\":\"<cluster>\"}","expectedEffect":"Loads every sample database onto the watched cluster."})`

### atlas-pause-resume-cluster
- Call: propose with propose_write.
- Purpose: Pause or resume a dedicated (M10+) MongoDB Atlas cluster (Free and Flex clusters cannot be paused). Pause: paused clusters are unavailable for connections and do not incur compute costs. If the cluster being paused is the current active connection, it will be automatically disconnected. Returns an error if the cluster is already paused or not in a pausable state (must be IDLE). Resume: the cluster will not be immediately available after resuming. Use the atlas-inspect-cluster tool to poll the cluster state for readiness (state: IDLE). If the cluster is not paused, resuming it is a no-op.
- Arguments: `action`, `clusterName`, `projectId`
- Class: write
- Risks: Destructive. Off unless the owner has set `_gatedWrites.pauseResume`; own chat message only; never run live by us. Cost: none while paused. Pausing stops the cluster serving traffic until it is resumed.
- Example: `propose_write({"tool":"atlas-pause-resume-cluster","arguments":"{\"projectId\":\"<projectId>\",\"clusterName\":\"<cluster>\",\"action\":\"pause\"}","expectedEffect":"Pauses the watched cluster."})`

### atlas-streams-build
- Call: propose with propose_write.
- Purpose: Create Atlas Stream Processing resources. Use this tool for 'set up a Kafka pipeline', 'create a workspace', 'add a connection', or 'deploy a processor'. Use resource='workspace' to create a new workspace (specify cloud provider, region, and tier). Use resource='connection' to add a data source or sink to an existing workspace. Use resource='processor' to deploy a stream processor with a pipeline. Use resource='privatelink' to set up private networking. Typical workflow: create workspace → add connections → deploy processor.
- Arguments: `autoStart`, `autoscaling`, `cloudProvider`, `connectionConfig`, `connectionName`, `connectionType`, `dlq`, `includeSampleData`, `pipeline`, `processorName`, `processorTier`, `projectId`, `region`, `resource`, `tier`, `workspaceName`
- Class: write
- Risks: Off unless the owner has set `_gatedWrites.streams`; own chat message only; never run live by us. Cost: per hour for each running processor, plus data transfer. `resource`: `workspace` (`cloudProvider`, `region`, `tier`), `connection` (`connectionType` Cluster, `connectionConfig.dbRoleToExecute` `{"role":"readAnyDatabase" or "readWriteAnyDatabase","type":"BUILT_IN"}`) or `processor` (`processorTier`, `pipeline`). Pipelines go from `$source` to `$merge`, each with a fixed watched or scratch `db` on a watched-cluster connection; `$emit`, `$https`, `$out` and other unlisted stages are refused.
- Example: `propose_write({"tool":"atlas-streams-build","arguments":"{\"projectId\":\"<projectId>\",\"resource\":\"workspace\",\"workspaceName\":\"alerts\",\"cloudProvider\":\"AWS\",\"region\":\"VIRGINIA_USA\",\"tier\":\"SP2\"}","expectedEffect":"Creates the stream processing workspace alerts."})`

### atlas-streams-manage
- Call: propose with propose_write.
- Purpose: Manage Atlas Stream Processing resources: start/stop processors, modify pipelines, update configurations. Also use for 'change the pipeline', 'scale up my processor', or 'update my workspace tier'. Common workflow: action='stop-processor' → action='modify-processor' → action='start-processor'. Use `atlas-streams-discover` with action 'inspect-processor' to check state before managing.
- Arguments: `action`, `autoscaling`, `connectionConfig`, `dlq`, `newName`, `newRegion`, `newTier`, `pipeline`, `projectId`, `resourceName`, `resumeFromCheckpoint`, `startAtOperationTime`, `tier`, `workspaceName`
- Class: write
- Risks: Destructive. Off unless the owner has set `_gatedWrites.streams`; own chat message only; never run live by us. Cost: per hour for each running processor, plus data transfer. `action`: `start-processor` (with `tier`), `stop-processor`, `modify-processor`, `update-workspace` or `update-connection`; no peering. Pipelines follow the build rules; `stop-processor` also stops one that breaks them.
- Example: `propose_write({"tool":"atlas-streams-manage","arguments":"{\"projectId\":\"<projectId>\",\"action\":\"stop-processor\",\"workspaceName\":\"alerts\",\"resourceName\":\"totals\"}","expectedEffect":"Stops the processor totals."})`

### atlas-streams-teardown
- Call: propose with propose_write.
- Purpose: Delete Atlas Stream Processing resources. Also use for 'remove my workspace', 'disconnect a source', 'delete all processors', or 'clean up my streams environment'. Performs basic safety checks before deletion: summarizes counts of processors and connections, highlights connections referenced by processors where possible, and surfaces API errors if processors are still running when deletion is attempted. Use `atlas-streams-discover` to review resources before deleting.
- Arguments: `projectId`, `resource`, `resourceName`, `workspaceName`
- Class: write
- Risks: Destructive. Off unless the owner has set `_gatedWrites.streams`; own chat message only; never run live by us. Cost: per hour for each running processor, plus data transfer. Removes only a processor, connection or workspace MongoDBot created.
- Example: `propose_write({"tool":"atlas-streams-teardown","arguments":"{\"projectId\":\"<projectId>\",\"resource\":\"processor\",\"workspaceName\":\"alerts\",\"resourceName\":\"totals\"}","expectedEffect":"Removes the processor totals."})`

### atlas-upgrade-cluster
- Call: propose with propose_write.
- Purpose: Upgrade or scale a MongoDB Atlas cluster. Free and Flex clusters can be upgraded to Flex or M10 Dedicated. Dedicated clusters can be scaled to a different instance size, and compute autoscaling settings can be updated. Always give `targetTier`. Compute autoscaling is off unless `computeAutoScaling` is true.
- Arguments: `clusterName`, `computeAutoScaling`, `maxInstanceSize`, `minInstanceSize`, `projectId`, `provider`, `region`, `targetTier`
- Class: write
- Risks: Destructive. Off unless the owner has set `_gatedWrites.upgrades`; own chat message only; never run live by us. Cost: a higher tier bills more. Listed tiers only; provider and region stay.
- Example: `propose_write({"tool":"atlas-upgrade-cluster","arguments":"{\"projectId\":\"<projectId>\",\"clusterName\":\"<cluster>\",\"targetTier\":\"M20\"}","expectedEffect":"Scales the watched cluster to M20 with compute autoscaling off."})`

### create-collection
- Call: propose with propose_write.
- Purpose: Creates a new collection in a database. If the database doesn't exist, it will be created automatically.
- Arguments: `collection`, `connectionId` (never give it: the runner opens the connection), `database`
- Class: write
- Risks: The shared rule above.
- Example: `propose_write({"tool":"create-collection","arguments":"{\"collection\":\"<coll>\",\"database\":\"<db>\"}","expectedEffect":"<one plain sentence: what changes>"})`

### create-index
- Call: propose with propose_write.
- Purpose: Create an index for a collection
- Arguments: `collection`, `connectionId` (never give it: the runner opens the connection), `database`, `definition`, `name`
- Class: write
- Risks: Builds an index: it uses disk and CPU while it builds and slows writes afterwards.
- Example: `propose_write({"tool":"create-index","arguments":"{\"collection\":\"<coll>\",\"database\":\"<db>\",\"name\":\"<index name>\",\"definition\":[{\"type\":\"classic\",\"keys\":{\"field\":1}}]}","expectedEffect":"Builds the index <name> on <db>.<coll>."})`

### delete-many
- Call: propose with propose_write.
- Purpose: Removes all documents that match the filter from a MongoDB collection
- Arguments: `collection`, `connectionId` (never give it: the runner opens the connection), `database`, `filter`
- Class: write
- Risks: Destructive. Removes every document the filter matches. An empty or missing filter is refused, so name the condition.
- Example: `propose_write({"tool":"delete-many","arguments":"{\"collection\":\"<coll>\",\"database\":\"<db>\",\"filter\":{\"_id\":\"<id>\"}}","expectedEffect":"Removes the documents matching the filter from <db>.<coll>."})`

### drop-collection
- Call: propose with propose_write.
- Purpose: Removes a collection or view from the database. The method also removes any indexes associated with the dropped collection.
- Arguments: `collection`, `connectionId` (never give it: the runner opens the connection), `database`
- Class: write
- Risks: Destructive.
- Example: `propose_write({"tool":"drop-collection","arguments":"{\"collection\":\"<coll>\",\"database\":\"<db>\"}","expectedEffect":"<one plain sentence: what changes>"})`

### drop-database
- Call: propose with propose_write.
- Purpose: Removes the specified database, deleting the associated data files
- Arguments: `connectionId` (never give it: the runner opens the connection), `database`
- Class: write
- Risks: Destructive.
- Example: `propose_write({"tool":"drop-database","arguments":"{\"database\":\"<db>\"}","expectedEffect":"<one plain sentence: what changes>"})`

### drop-index
- Call: propose with propose_write.
- Purpose: Drop an index for the provided database and collection.
- Arguments: `collection`, `connectionId` (never give it: the runner opens the connection), `database`, `indexName`, `type`
- Class: write
- Risks: Destructive. Removes the index; queries that used it may become collection scans. A scheduled check may drop only a plain index: not unique, TTL, text, geospatial, search, partial, sparse, wildcard or collated.
- Example: `propose_write({"tool":"drop-index","arguments":"{\"collection\":\"<coll>\",\"database\":\"<db>\",\"indexName\":\"<index name>\",\"type\":\"classic\"}","expectedEffect":"Drops the index <index name> from <db>.<coll>."})`

### insert-many
- Call: propose with propose_write.
- Purpose: Insert an array of documents into a MongoDB collection. If the list of documents is above com.mongodb/maxRequestPayloadBytes, consider inserting them in batches.
- Arguments: `collection`, `connectionId` (never give it: the runner opens the connection), `database`, `documents`
- Class: write
- Risks: The shared rule above.
- Example: `propose_write({"tool":"insert-many","arguments":"{\"collection\":\"<coll>\",\"database\":\"<db>\"}","expectedEffect":"<one plain sentence: what changes>"})`

### rename-collection
- Call: propose with propose_write.
- Purpose: Renames a collection in a MongoDB database
- Arguments: `collection`, `connectionId` (never give it: the runner opens the connection), `database`, `dropTarget`, `newName`
- Class: write
- Risks: Destructive.
- Example: `propose_write({"tool":"rename-collection","arguments":"{\"collection\":\"<coll>\",\"database\":\"<db>\"}","expectedEffect":"<one plain sentence: what changes>"})`

### update-many
- Call: propose with propose_write.
- Purpose: Updates all documents that match the specified filter for a collection. If the list of documents is above com.mongodb/maxRequestPayloadBytes, consider updating them in batches.
- Arguments: `collection`, `connectionId` (never give it: the runner opens the connection), `database`, `filter`, `update`, `upsert`
- Class: write
- Risks: Destructive. Changes every document the filter matches. An empty or missing filter is refused, so name the condition.
- Example: `propose_write({"tool":"update-many","arguments":"{\"collection\":\"<coll>\",\"database\":\"<db>\",\"filter\":{\"_id\":\"<id>\"},\"update\":{\"$set\":{\"field\":\"<value>\"}}}","expectedEffect":"Sets field on the documents matching the filter in <db>.<coll>."})`
