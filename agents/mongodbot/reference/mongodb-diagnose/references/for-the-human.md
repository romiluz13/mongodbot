# For the human

Invoke mongodb-diagnose explicitly in your application's repository. The agent maps the application's client calls, reconciles them against measured server shapes, and gives you a read-only diagnosis and fix tickets. The report includes sanitized evidence, public quotes, upgrade readiness, production checklists and Search/Vector Search fit. You decide which fixes to run.

## Prepare the session

1. Set up MongoDB agent skills and its MCP server. Use `references/harnesses.md` for your harness.
2. Optional: set `MDB_MCP_READ_ONLY=true` or `--readOnly` for the server and restart it. The diagnosis calls no write tool either way.
3. Set the server's connection, `MDB_MCP_CONNECTION_STRING`, in the environment the harness starts from, then quit the harness completely and start it again from the application folder. A dedicated read-only user is the safest choice, not a requirement. The usual roles are clusterMonitor and read on each in-scope database. See `references/access.md` for narrower choices. On a self-managed deployment create the user in admin and add authSource=admin when the URI names another database. See `https://www.mongodb.com/docs/manual/reference/connection-string-options/`. Create an Atlas user in Atlas.
4. Supply Python 3.9 or later and curl for the helper. The manual path uses equivalent records where tools and permissions permit.

For self-managed setup, the administrator's mongosh form from the baseline is:

~~~javascript
db.getSiblingDB("admin").createUser({user: "mdb_diagnose", pwd: passwordPrompt(), roles: [{role: "clusterMonitor", db: "admin"}, {role: "read", db: "YOUR_DB"}]})
~~~

## What to expect

The first permitted shell action installs a read-only copy of the run packet under `mongodb-diagnostics/{UTC stamp}/`. It also creates the ignore file beside the run folder if absent. The agent shows the operational notes path, confirms the target and asks for intake. “You decide” selects the recorded defaults. It may first ask which server to use, for barrier evidence, or later which collections to read above 30. It queues costly probes and remaining application questions for delivery unless you explicitly ask for the mid-run approval step.

Allow only the documented forms in `references/shell-and-recording.md` and the applicable phase or harness reference. Approve install, the setting check, version lookup and repository grep per invocation. For standing approval pin the exact helper path for this run. Keep `Edit(mongodb-diagnostics/*/tools/**)` denied in Claude Code. A Write-only deny does not cover Edit. The edit rule governs file tools. Do not grant a shell wildcard or stand-alone Python command pattern. If the harness cannot enforce the file-tool deny, approve helper calls individually. Use the manual path if you decline a command or cannot protect the packet.

## Helper

The source at scripts/diag.py opens steps, stores official pages and citation rows, and checks report records. Install verifies and copies it with the rest of the manifest. A matching hash verifies the bytes of the copy. The helper runs with `python3 -I` and takes no arbitrary file path. It makes no database call and reads no credential or environment variable. It writes within the run except for install's sibling ignore file. After install, inherit and validate may read one named sibling and identity may read direct siblings' target and closure lines. Public fetch uses curl and checks every destination and redirect against the address rule in `references/phase-4-version-and-opportunities.md`. Read the source when deciding which helper to trust.

## Data and costs

Read-only mode is optional: the agent calls no write tool. Through the harness and its provider, reads and application source can appear in the session transcript. The default covers statistics, shapes and field names and up to ten bounded counts, with separate permission for document values and probes. A local run can list local Atlas containers. The agent sends generic knowledge queries, keeps environment files closed, and records a connection string only by location. It consults application code only in folders you confirmed.
