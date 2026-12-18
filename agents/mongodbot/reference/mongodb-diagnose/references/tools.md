# MongoDB tool boundary

Read for 0.2, before judging an uncertain tool, and whenever connecting under the human's instructions. Use the live list and the selected namespace. Apply R2, R3 and R7 to every row.

## Observation list

### Database plane

| Tool | Evidence | Class and notes | Required use |
|---|---|---|---|
| `list-connections` | connection ids and state | no database call | step 0.4 |
| `list-databases`, `list-collections`, `db-stats` | names, sizes, database statistics | catalogue; `list-collections` returns names only | Phase 2, step 1 |
| `collection-indexes` | index names and keys, search and vector search indexes | catalogue; options come from `$indexStats` | each collection read in Phase 2, steps 2 to 4 |
| `collection-storage-size` | one size figure | catalogue; `$collStats` gives more | the same collections |
| `collection-schema` | field names and types from a sample | bounded sample | each plain collection inside the sample limits |
| `explain` | plan and `serverInfo` | `queryPlanner` is catalogue; other verbosities are executing probes | each row of the query table |
| `aggregate` | `$collStats`, `$indexStats`, `$listCatalog`, `$planCacheStats`, `$listSearchIndexes`; `$sample` first; `$limit` 1 first where the skill names the read | by first stage, per R2 and R5; `$natural` sort is unavailable here | as written |
| `aggregate-db` | on `admin`: `$currentOp`, `$queryStats`, `$listLocalSessions` | catalogue; `$changeStream` is excluded | as written |
| `find` | the named small collections only | elsewhere an executing probe | Phase 2, steps 6 to 8; Security posture |
| `count` | a filtered count | a bounded count under R5; otherwise an executing probe | each sample-based finding inside R5's limits |
| `mongodb-logs` | recent log events, startup warnings | catalogue; the global log needs query-text permission, startup warnings do not | Phase 2, step 11; Phase 2, part B, with permission |
| `search-knowledge`, `list-knowledge-sources` | citations | generic queries only | step 0.2; each area's row in section 3, every finding and ticket, and section 7 |
| `atlas-local-list-deployments` | local Atlas deployments on this machine: name, state, version | reads containers, not the database | Phase 2, step 10, local target only |

### Atlas plane

Use these tools only when the Atlas plane is evidenced.

| Tool | Evidence | Required use |
|---|---|---|
| `atlas-list-orgs`, `atlas-list-projects`, `atlas-list-clusters` | organisations, projects, clusters | only to resolve the target the human named |
| `atlas-inspect-cluster` | tier, version, topology and configuration, control-plane only | the confirmed cluster |
| `atlas-get-performance-advisor` | index, drop-index and schema suggestions; slow-query sample (up to 50) | the confirmed cluster, M10 or larger |
| `atlas-list-alerts` | triggered alerts by status | the confirmed project |
| `atlas-inspect-access-list`, `atlas-list-db-users` | network access entries, database users | the confirmed project |
| `atlas-streams-discover` | stream processing workspaces, processors, diagnostics | the confirmed project |
| `atlas-get-regions` | not needed by this procedure | none |

The Atlas-managed remote server serves Atlas clusters and has its own catalogue. Treat its behavior as documented and record the exact names from the running server.

## Excluded

The presence of a write tool fails rung 2. Never call the following:

- Write tools (their presence in the live list fails rung 2): `insert-many`, `update-many`, `delete-many`, `create-index`, `drop-index`, `create-collection`, `drop-collection`, `rename-collection`, `drop-database`, `atlas-local-create-deployment`, `atlas-local-delete-deployment`, `atlas-create-access-list`, `atlas-create-cluster`, `atlas-create-db-user`, `atlas-create-free-cluster`, `atlas-create-project`, `atlas-load-sample-dataset`, `atlas-pause-resume-cluster`, `atlas-upgrade-cluster`, `atlas-streams-build`, `atlas-streams-manage`, `atlas-streams-teardown`.
- `export` (present in read-only mode; it writes query results out of the database) and the stages `$out`, `$merge`, `$changeStream`.
- `atlas-connect-cluster`: it stays listed in read-only mode, and it can create a temporary database user (`https://www.mongodb.com/docs/mcp-server/tools/`) and add your IP address to the project access list (`ensureCurrentIpInAccessList` in `https://github.com/mongodb-js/mongodb-mcp-server/blob/v3.3.0/packages/tools-atlas/src/tools/connect/connectCluster.ts`).
- Any tool not named in the observation list above or below.

## On the human's explicit instruction

Use the preconfigured connection in ordinary runs. These forms need the human's words in this session:

- `connect`, `disconnect`, `atlas-local-connect-deployment`: only when the human tells you to in this session. Use the call’s `connectionName`, `connectionId` or `deploymentName`, respectively, as its label. Ask the human to reply `switch connection {label} to {host}` for connect or `switch connection {label}` for disconnect and Atlas Local. Pass it verbatim to `connection --instructed {label} "{words}"` before the call. Use a safe label without spaces, a connection string or credentials. Each authorization admits one call. For an opened connection, use `connection {id} --bind {label}` with the returned ID, then rerun steps 0.4 to 0.7. For connect, the named host must be in the URI host list. During identity, accept a seed host or a member under the SRV domain. For a two-part SRV name require another domain level. For form 3, compare the database set. Record only the seed hosts from the URI. Disconnect needs no bind. If it closes the pinned connection, hold database reads and arrange a replacement. With no hook, use a preconfigured connection or have the human configure one before starting.
- `remote-atlas-connect` (Atlas-managed remote server only, where it is the one way a session gets a database connection): once, on the human's instruction naming the project and cluster, after the live list shows no write tools and the human has shown the organisation's AI client access mode or the MCP configuration's read-only setting (rung 3). Then rerun 0.4 to 0.7. Report it as a connection opened through the managed server, and tell the human that Atlas issues short-lived credentials for it (`https://www.mongodb.com/docs/mcp-server/remote-mcp/security/`). Use `{project}/{cluster}` as the label. Before the call, ask the human to reply `switch connection {label}` and pass it verbatim to `connection --instructed {label} "{words}"`. Use `connection {id} --bind {label}` with the returned ID before identity. Each additional call needs a new authorization.
