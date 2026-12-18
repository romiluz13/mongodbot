# Phase 1. Learn the application

Read the application answer in `STATE.md`. Map what the application asks MongoDB, where, how often and in which order. Start with workload as in `https://www.mongodb.com/docs/manual/data-modeling/schema-design-process/identify-workload/`. Use code and package evidence only during this phase.

## Services and clients

- **Incident.** Map the named operation's flow and every client construction. Mark the rest unmapped in APP.md and continue.
- **Scope.** Search only the confirmed folders, never above the launch folder. Find manifests and lockfiles. Record service, runtime, driver and ODM or framework with resolved versions and source. Name how each process runs: web server, worker, job, serverless function or script. From code, record the environment variable names it reads.
- **External services.** Record a service named by the human whose code lies outside scope. It has no code rows. Reconcile its workload from the server in Phase 2.
- **Client construction.** Record path:line, scope or frequency (process/request/invocation), options for pools, timeouts, retries, preference, concern and TLS. Put a connection string, username, password, key or certificate passphrase into the Security candidates by location and option name only. Never copy its value.

## Call-site search

Derive terms from the installed driver's or ODM's API, including operation methods, builder/model methods, aggregation helpers, raw commands, bulk and transactions, change streams, and index or collection creation. Add application wrappers found during the search.

Search the confirmed folders with the file tools. Exclude dependencies and build output based on manifests and ignore rules. Exclude `.env*`. Save the terms and exclusions on line one of `app/CALLSITES.txt`, then one `path:line` per hit without source text. For a large repository use the exact search below, once, with the human's approval for that invocation. Search within the confirmed folders. Exclude the filesystem root, home and any ancestor of the launch folder as search roots.

```agent-command
grep -rnIE --exclude='.env*' --exclude-dir='<dependency folder>' --exclude-dir=.ssh --exclude-dir=.aws --exclude-dir=.gnupg --exclude-dir=gcloud --exclude-dir=.azure --exclude-dir=.kube -e '<term>|<term>' <confirmed folders> | cut -d: -f1,2
```

Record files searched, files with hits and call sites in APP.md. A call site sends a command. A client constructor, continued builder chain, wrapper declaration or in-memory sort stays a counted hit without a row.

## Query map

Write one row per query shape at a call site to `app/QUERIES.md`.

| Column | Record |
|---|---|
| Id | Q-1, Q-2 and onward. |
| Where | path:line from CALLSITES.txt. |
| Caller | Route, job, consumer or command. Use test, migration, seeder or script where applicable. |
| Action | User or system action that triggers it. |
| Type | Read or write, server command and the code method if it differs. Commands include find, aggregate, update, delete, insert, findAndModify, count and distinct. |
| Collection | Name in code. |
| Shape | Filter fields and operators, sort, projection, limit and skip, or an ordered pipeline with each lookup source. Replace values with `?`. Keep field names, operation, direction, projection flags, limit and skip. |
| Information | Fields written or returned. |
| Multiplicity | once, per item of Q-n, or unbounded result. |
| Certainty | literal, resolved with package/version/path:line, dynamic with builder and possible fields, or unresolved. |
| Frequency, Priority | Human's words or not known. Add server count in Phase 2. |
| Seen | code now, both or server as Phase 2 finds evidence. |
| Plan | Fill in Phase 3. |
| Verdict | pending, no issue, F-n, L-n, dismissed with reason, or not explained with reason. |

Map every call site up to 150. Above 150 write rows for the named flows and add all shapes the server ranks in Phase 2. Keep other hits in CALLSITES.txt and report their count. Tests have rows, are never explained and are outside the cap. Give migrations, seeders and scripts their own caller word so their indexes can be traced later.

## Resolve package behavior

Use the server's shape when Phase 2 provides it. Otherwise search the installed package for the method and each call it passes down to the driver. Use file searches and focused reads in confirmed folders. Mark outside-scope or compiled packages unresolved (for example a jar, Go module cache or NuGet package), and ask for the relevant folder with the report. Base the answer on the server's recorded shape or the installed package source. Keep it unresolved when neither shows the command.

Record the command in Type. Confirm MongoDB drivers' `countDocuments` aggregation against `https://www.mongodb.com/docs/manual/reference/method/db.collection.countdocuments/`. An ODM count that calls it has the aggregate shape with match and group. Confirm findOne's find and limit from source. Mark package interpretation INFERRED with package, version and path:line. Consult MongoDB's driver docs through the citation procedure for DOCUMENTED claims. Find hidden calls from lazy references, populate/select_related, save, paginators, hooks and middleware.

## Flows and models

Write up to ten flows in APP.md, with named actions first and then callers with most rows. Use ordered Q ids and mark loops. Note reads per item, full reads followed by client filtering and repeated fetches.

In `app/MODELS.md` list each named collection's fields and types, index and validation declarations with path:line, and reference, embedded-copy or lookup relationships. For each ODM record whether it creates declared indexes and where that setting appears.

Record each loaded skill's prerequisites in APP.md: for example Environmental Context, Access Pattern Analysis and Discovery Phase. For each item give the code answer, `from the server in Phase 2`, or `ask the human`. Save any remaining questions for the report and continue the run.

## No repository and hand-off

If there is no confirmed folder or manifest, mark that in APP.md, MODELS.md and the first line of CALLSITES.txt. Put `NO ROWS: no code read` in QUERIES.md and report a server-only map. When the Phase 0 sub-agent test passed, one sub-agent may read a service using `references/briefs.md`. Reproduce three of each returned rows from the code.

Done when all four files exist, every hit is a row or a counted line, and the Phase 1 hand-off and gate in `references/shell-and-recording.md` are recorded.

Phase key: birch
