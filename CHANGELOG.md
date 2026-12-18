# Changelog

Changes that matter to someone who runs MongoDBot. No version has been released yet, so this lists what the first one holds.

## Unreleased

### Added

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
