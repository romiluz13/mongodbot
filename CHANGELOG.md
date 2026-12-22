# Changelog

Changes that matter to someone who runs MongoDBot. No version has been released yet, so this lists what the first one holds.

## Unreleased

### Added

- A day after you approve an index, a morning brief says once whether slow queries on its first field became fewer ([how it compares](docs/approvals.md)).
- Each diagnosis opens with the MongoDB skill for its subject and a search of the MongoDB knowledge base, made by the code and not left to the model. The answer names the skills it read.
- Disk forecast: a warning when a node's disk is on course to reach 90% within 30 days.
- "What changed?" reads findings, Atlas events and approved changes of the last 1 to 168 hours, and an alert's diagnosis opens with it.
- A weekly expert checkup of your schema, queries, search and connections, one subject a morning, off unless you turn it on.
- A proposed index can be tried on a sample first, so the card shows the query plan before and after. Off unless you turn it on ([what it copies](docs/approvals.md)).
- A page that plays one night with MongoDBot, on made-up data, in `site/`.
- A new home page for the site: one night in 3D, in under 200 words. The details it held are in the README and `docs/`.
- Fix cards for up to three suggested indexes, prepared by one run a day, off unless you turn it on. The brief names the cards that wait for you.
- An opt-in short notice when sustained disk or connection usage becomes critical during quiet hours.
- A preference can have a last day, `(until 2027-01-15)`; the list knows when each was saved, and saving names an older one on the same subject.
- The brief groups findings you have already been told about three times, so they do not bury new ones.
- The brief says when the weekly update has stopped running, and chat can answer which versions are held and why.
- Run setup again to correct a mistyped project, cluster, model key or sign-in. Setup also asks for the time zone and turns on lingering on Linux.
- `pnpm run doctor` says when the runner is not running or not watching.
- Three first questions on the empty chat page.
- Ask in your own chat how the cluster is doing: live Atlas measurements of each node over the last hour, day or week.
- Slow query logs reach the model as one short summary per query shape, with the values masked.
- `propose_write` takes a change's arguments as JSON text, so the order of index keys is kept.
- The runner stamps the messages it stages and the cards it reviews, and keeps its own record of runs, budget and approvals in its directory.
- Nine tools that spend money, create resources or change the cluster (upgrade, pause and resume among them), each off until switched on. [None has been run live](docs/limits.md#not-yet-run-live).
- A drop of a database or collection, `delete-many`, `update-many`, every rename, and a cluster upgrade, pause or resume run only when your whole message is the confirmation line for that action and target, and a scheduled check may propose dropping only a plain index ([the rule](docs/approvals.md#what-an-approved-write-can-be)).
- The agent's file tools reach only its skill and reference folders, saved large results and the conversation history.
- A local MongoDB MCP server for scratch deployments, off until switched on.
- A **Stop** button on the chat page.
- After a stop or a sleep the runner runs each check once, and a gap over an hour is summarized. A health timer sample restarts a hung runner and rebuilds an unhealthy stack, a limited number of times an hour. The catch-up is tested with a fake clock; it has not been proven across a real sleep or reboot, and the sample units have not been tried across a reboot.
- Reads of `$currentOp` and `$queryStats` in a fixed shape, and Namespace Insights in the daily review.
- All nine skills of `mongodb/agent-skills`.
- [Owner acts](docs/owner-acts.md): what only you can do, with steps.
- The runner tells you once when the daily review, the morning brief or the answer to a message was [not sent in time](docs/operating.md#what-the-runner-tells-you-is-missing).
- A [daily test of memory extraction](docs/configuration.md#valuesjson), off unless you switch it on.
- `Forget:` takes ranges such as `2-4` and number words from one to twenty in English and Hebrew.
- After you remove a saved preference, the local chat page may offer a card that [replaces the semantic memories holding its words](docs/operating.md#copies-in-long-term-memory); their earlier versions stay stored. Not run against a live memory server.
- When Atlas refuses the agent's credential, the health check says so instead of rebuilding the stack ([When Atlas refuses](docs/operating.md#when-atlas-refuses)). Not run against Atlas.
- A public site, in `site/`.
- [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), [NOTICE](NOTICE), issue forms and a pull request template.
- `node scripts/history-scan.mjs`, which holds the whole git history to the release scan's rules.
