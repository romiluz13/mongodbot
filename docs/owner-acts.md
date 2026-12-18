# Owner acts

These need your account, your money, your machine or your decision. Each act gives its steps and what stays unproven until you do it. None of them has been done for you.

## Give the agent a read-only configuration of its own

If the agent and the runner use the same MCP client id, the agent can write to your cluster without Approve.

1. Make a read-only MCP configuration as in [the README](setup.md#2-make-the-read-only-atlas-mcp-configuration).
2. Put its id and secret in `agents/mongodbot/.env` as `ATLAS_MCP_CLIENT_ID` and `ATLAS_MCP_CLIENT_SECRET`, and the id alone in the runner's `secrets.env`.
3. Make a second configuration for writes and put it only in `secrets.env` ([variables](configuration.md#secretsenv)).
4. [Restart the stack and the runner](operating.md#restarting).

**Unproven until then:** that your agent cannot write. The runner turns writes off when the two ids are equal, but that does not show that the agent's configuration is read-only.

## Create the removal credential

1. In Atlas, in the watched project, open **Project Identity & Access**, the **Applications** tab, then **Service Accounts** ([manage project access](https://www.mongodb.com/docs/atlas/configure-api-access-project/); you need Project Owner). Create a service account with Project Network Access Manager and Project Database Access Admin, and add this machine's address to its API access list.
2. Put `ATLAS_REMOVAL_CLIENT_ID` and `ATLAS_REMOVAL_CLIENT_SECRET` in `secrets.env` and [restart the runner](operating.md#restarting).
3. Add an access list entry that nothing connects from. In chat, ask for its removal, naming the entry as written, then read the card and press Approve.

**Unproven until then:** a removal run end to end. A project with a Free or Flex cluster cannot use removals ([why](approvals.md#removing-an-access-list-entry-or-a-database-user)).

## Cap tokens per session

1. In the Agent Engine UI, open **Manage > Policies** in your project. The REST API does the same ([Policy Engine](https://www.mongodb.com/docs/agentengine/manage/governance/policy-engine/)).
2. Create a `MAX_TOKENS_PER_SESSION` policy with your cap.
3. Work out your [worst case](limits.md#costs-and-limits). The platform can exceed a session cap by the calls in flight, and the cap does not count memory extraction.

**Unproven until then:** any cap on tokens. Whether a policy set there reaches the local stack has not been established.

## Set a time limit on reads

Without it, nothing on the server stops a slow read the agent starts; the agent's own 30-second wait [does not reliably stop it](limits.md#where-its-checks-stop).

1. Use a cluster on MongoDB 8.0 or later: the setting does not exist before it ([manual](https://www.mongodb.com/docs/manual/reference/cluster-parameters/defaultMaxTimeMS/), read 2026-12-06).
2. In Atlas, open your cluster's **Edit Cluster** page, then **Additional Settings**, **More Configuration Options**, switch **Default Timeout for Read Operations** to Yes and enter a number of milliseconds above 0 ([Atlas page](https://www.mongodb.com/docs/atlas/resilient-application/), read 2026-12-06); the Administration API's cluster advanced configuration has the same setting as `defaultMaxTimeMS`.
3. Choose the number with your own applications in mind: it stops every `find`, `count`, `distinct` and `aggregate` on the cluster that runs longer, theirs too, unless the read carries its own `maxTimeMS`, so reports that run long need one.
4. In chat, ask for a read that is slow on your cluster and see that the answer says the operation exceeded its time limit.

**Unproven until then:** the setting on Atlas, on the database user of the hosted MCP server, on the tiers that offer it, and on an `explain` at `executionStats`, which the manual's list of reads leaves out. It stopped `find`, `count` and `aggregate` through the MongoDB MCP server on a throwaway `mongod` 8.3.3, and nothing else was tried.

## Cap the stack database's memory

The stack's database grows toward the MongoDB manual's default cache size: the larger of 50% of (RAM - 1GB) or 0.256 GB ([WiredTiger storage engine](https://www.mongodb.com/docs/manual/core/wiredtiger/), read 2026-12-07). On a 15 GB host that is about 7 GB, and one held about 6.1 GB there, which can keep the [weekly update](operating.md#the-weekly-update) under the 5 GB it needs.

1. Read what the database holds now: `docker stats --no-stream mongodbot-mongodb-1`.
2. Choose a size with the host's other work in mind. The manual's setting is `--wiredTigerCacheSizeGB` (the file option `storage.wiredTiger.engineConfig.cacheSizeGB`), at least 0.256 GB, and it advises against raising the cache above its default.
3. Hand it to the stack's database. The Agent Engine CLI's [local-run page](https://www.mongodb.com/docs/agentengine/build/run-local/) documents no way to pass a database option (`dev.yaml` takes `services.mongodb.local` and `.port`), so choose the way yourself. The manual documents a runtime route as well, the parameter `wiredTigerEngineRuntimeConfig`, and warns against it in its own words: "Avoid modifying the `wiredTigerEngineRuntimeConfig` unless under the direction from MongoDB engineers as this setting has major implication across both WiredTiger and MongoDB" (MongoDB Server Parameters for a Self-Managed Deployment, manual 9.0, read 2026-12-07), and neither route has been tried on this stack. Do not restart a stack container by hand: stop the stack with `pnpm run local:stack:stop` and start it with `pnpm run local:stack`.
4. Read `docker stats` again after a day of use, and the next weekly update's record.

**Unproven until then:** how to hand the option to this stack, that the database keeps working with it, and that the update then finds its 5 GB. MongoDBot sets no cache size and does not change the running trial.

## Set provider spend limits

1. Anthropic: set a monthly limit under [Spend limits](https://platform.claude.com/spending/spend-limits) in the Claude Console. With a Gemini key instead, check the billing limits of the Google Cloud project that bills it; whether AI Studio offers the same kind of cap has not been established here.
2. Atlas: add a billing alert on the organization's **Alerts** page ([billing](https://www.mongodb.com/docs/atlas/billing/)). It notifies a person when a bill passes the amount you set, and is not a cap.
3. Voyage AI and Monid: whether either offers a spending limit has not been established here. Check your account.

**Unproven until then:** any cap in money. MongoDBot has none.

## Stop a run that is executing

1. In chat, ask a question that takes a while, and press **Stop** while the run is executing.
2. Check that the chat shows the run as [stopped](operating.md#stopping-a-run), and that no reply or card from it arrives afterwards.

**Unproven until then:** that Stop ends a run that is executing. It has been tested against stand-ins only.

## Run each write you will use, once, on scratch data

1. Give the agent [its own read-only configuration](#give-the-agent-a-read-only-configuration-of-its-own) first.
2. In chat, ask for one write, read the card and press Approve. For a change to data, use the `mongodbot_scratch` database. For a database user or an access list entry, which belong to the project, use a name or address you can remove afterwards.
3. Check the result in Atlas and note the role of the write configuration that allowed it. Repeat for each tool you intend to use.

**Unproven until then:** which role each write tool needs through the Managed MCP server, and that a filtered delete or update gets past the [read of the collection's type](limits.md#where-its-checks-stop) there.

## Switch on a spending tool and run it once

Use a disposable Atlas project with a billing alert, and watch that project, not one you care about. The [nine switched tools](approvals.md#tools-that-spend-money-or-create-resources) cost money, create resources or change the cluster.

1. Point `gateConfig` and the agent's `MONGODBOT_*` target at the disposable project, with a write configuration on it.
2. Creating a project needs the organization role Organization Project Creator on that configuration. Loading sample data needs Project Owner.
3. Switch on one family in [`_gatedWrites`](configuration.md#spending-switches), listing one tier and region.
4. Ask for the call in chat. Read the whole card, including the cost, then press Approve.
5. Check the result in Atlas. Remove what was made: stream resources through teardown, clusters and projects in Atlas.
6. Set `"enabled": false` again.

**Unproven until each of the nine has had one approved live run:** that the second model check allows the call; that the hosted server's answers have the shape the runner reads; that the write configuration may connect and call the read tools the runner uses first (stream discovery, the access list, cluster and project lists, and the database list before a sample load); and that the printed prices are current.

## Grant monitoring on an M10 or larger cluster

1. Watch an M10 or larger cluster. It is billed while it exists.
2. In Atlas, open **Database & Network Access**, then **Database Users** ([database users](https://www.mongodb.com/docs/atlas/security-add-mongodb-users/)), and grant the [`clusterMonitor` role](https://www.mongodb.com/docs/manual/reference/built-in-roles/) to the user the MCP server reads with, keeping its read role. Which user that is on the Managed MCP server has not been established here.
3. In chat, ask what operations are running now, then ask for query statistics.
4. Read the next morning's brief for index advice, query shapes and namespace latency.

**Unproven until then:** `$currentOp` and `$queryStats` through MongoDBot on your cluster. The filters MongoDBot adds ran on a throwaway `mongod` 8.3.3, the `$currentOp` one as a user with `clusterMonitor` and `readAnyDatabase`, and the `$queryStats` one with query statistics switched on by an internal server parameter, with access control on: a user with `clusterMonitor` and `readAnyDatabase` got only the watched database's query shapes and no client block, and a user with `readAnyDatabase` alone was refused as unauthorized. Neither has run on Atlas or through the hosted server. Also unproven: Namespace Insights and its measurement names, and index advice.

## Read your audit log yourself

MongoDBot has no code that reads audit logs.

1. As Project Owner or Organization Owner, configure [database auditing](https://www.mongodb.com/docs/atlas/database-auditing/) for the project. Free and Flex clusters do not have it.
2. With Project Data Access Read Only access or higher, [download the audit log](https://www.mongodb.com/docs/atlas/mongodb-logs/) of the cluster.

**Unproven until then:** nothing here. With the read-only roles, enabling auditing changes nothing MongoDBot reads.

## Switch on the daily extraction test

Each test costs an extraction model call on your key and leaves an episodic copy that [cannot be deleted](limits.md#what-it-cannot-delete).

1. Set `"_memoryCanary": true` in `values.json` and [restart the runner](operating.md#restarting).
2. About half an hour later, look for a `memory_canary` line in the runner's log, and read the next morning's brief.

**Unproven until then:** that your memory server turns the test exchange into a memory. If the extraction model keeps no semantic memory from it, a working extraction reads as failing.

## Try the memory card

It uses model calls and Voyage embeddings on your keys.

1. In your chat, send a `Remember:` preference and talk about its subject for a few turns, so long-term memory has something to extract.
2. Ask for the saved preferences and send `Forget:` with its number.
3. If a `replace-memories` card appears on the chat page, read it and press Approve. Then ask about the subject again.

**Unproven until then:** the card against a live memory server, and that your recall returns the note.

## Try the local MCP server on your cluster

1. Set `"_localServer": {"enabled": true}` in `values.json`.
2. For a preconfigured connection, create a database user that only reads the watched database, and put its connection string in `secrets.env` as `MDB_LOCAL_CONNECTION_STRING`. For `atlas-connect-cluster`, put an Atlas service account's client id and secret in `MDB_LOCAL_API_CLIENT_ID` and `MDB_LOCAL_API_CLIENT_SECRET`. Which roles it needs has not been established here.
3. [Restart the runner](operating.md#restarting). In chat, ask to connect to your cluster, read the card and press Approve. The temporary user it creates reads every database of the cluster for 4 hours, and your IP address may be added to the access list.
4. Ask for the server's log lines, then export a few documents from the watched database.

**Unproven until then:** `atlas-connect-cluster` against Atlas, whether its read-only user may read logs, and a preconfigured connection to a real cluster.

## Try a real Telegram bot

1. Set up the bot as in [Chat page or Telegram](configuration.md#chat-page-or-telegram).
2. Send a question. Then ask for a change: expect a refusal that names the reason and the chat page.
3. If a proposal was waiting when you switched, expect one notice that names it.

**Unproven until then:** delivery of runner notices by a bot, and the wording of replies in a real chat. Write approval stays on the chat page; keeping it there is the recommendation.

## Try the Hebrew forms on a phone

1. From your phone, send `זכור:` followed by a preference, then `שכח:` and its number.
2. Save two more and ask for the saved preferences. Send `שכח:` with the Hebrew word for one listed number, such as `שכח: שלוש`, then `Forget:` with a range of two others, such as `Forget: 4-5`.
3. Save a further preference ending in `(במקום N)`, where N is the number of one to replace, and check the parentheses arrive the right way round.

**Unproven until then:** the Hebrew replace ending, which the code reads and MongoDBot does not offer; Hebrew number words from a phone keyboard; and that the model removes on the newer forms.

## Install on a clean machine, on macOS and on Apple Silicon

1. Take a machine or VM with its own Docker and no other MongoDBot.
2. Follow the [Quickstart](../README.md#quickstart) from a fresh clone, and note each step as passed, failed or not run.
3. On Linux with systemd, install the [sample units](operating.md#running-as-services-and-the-weekly-update-optional-linux-with-systemd), reboot, and note the time until the stack and runner are healthy.
4. On a Mac, repeat steps 1 and 2.
5. On the Mac, run `pnpm run local:stack` from the clone you registered with `agentengine init`, then `pnpm run local:stack:stop`, and check that no `agentengine dev` process stays behind.

**Unproven until then:** a clean-host install from the README, this version on macOS or Windows, starting the stack copy from a clone bound by `agentengine init`, how the stack's processes are found on a Mac, and recovery after a reboot. No macOS LaunchAgent ships.

## Move an install that ran the stack from the clone

1. Follow [the move steps](operating.md#moving-an-install-that-ran-the-stack-from-the-clone). They stop MongoDBot while they run and remove its old containers.
2. After the move, ask a question that needs an Atlas read, and read the next morning's brief.

**Unproven until then:** the move on a real install, the agent's Atlas sign-in after it, and [restoring the backup](operating.md#restoring-the-backup) on a real install; both were rehearsed on a throwaway one.

## Turn on the sample services and the weekly update

1. [Install the sample services](operating.md#running-as-services-and-the-weekly-update-optional-linux-with-systemd), reboot, and check that the chat page answers again.
2. Read [what the weekly update does](operating.md#the-weekly-update). If you want more than GitHub's 60 calls an hour per address, put a `GITHUB_TOKEN` in `updater.env` (the update reads public data only, so give it no permissions; it hands the token to its GitHub reader alone and keeps it out of every process it starts). Then enable its timer.
3. After its first run, read the morning brief and `journalctl --user -u mongodbot-update`.

**Unproven until then:** the written units on a real install, recovery after a reboot or a restart of the Docker daemon, the stack unit's limit of five starts an hour there and its notice through a real bot, and a whole weekly run that succeeds on your install, a run there rolled back by a failed health check and a run under the real unit file and its timer, the tool count comparison included. A whole run that succeeded, one rolled back by a forced failure and one refused for low memory ran on a throwaway install, the last three under a transient systemd user unit that carried the real unit's memory limits (`MemoryHigh=5G`, `MemoryMax=6G`, `OOMPolicy=continue`), which they never reached. Renewing the package volumes ran on a real Docker and the real npm registry.

## Deploy to the cloud

1. Answer the questions at the top of the [deploy runbook](deploy-runbook.md) and follow it on a disposable project. Every billed step is yours to grant.
2. Add one guardrail rule and check that it fires.

**Unproven until then:** the whole runbook, including the Atlas Functions in the cloud, scheduled runs as the user `watch` there, saving a preference inside a deployed run, cancelling a run on the hosted platform, guardrails, policies and monitoring.

## Decisions

| Decision | What to know | Recommendation |
| --- | --- | --- |
| Grant an auditing role | Reading whether auditing is on needs Project Owner, which can change and delete anything in the project. MongoDBot downloads no audit log with any role; [reading it is yours](#read-your-audit-log-yourself) | Do not grant it |
| Grant a billing role | Nothing here reads invoices or costs, so the role would change nothing | Do not grant it |
| Declare a custom memory type | The memory SDK 0.11.17, as read then, has no call that removes a record of one, and the memory documentation read on 2026-12-05 does not describe changing or removing a declared type: treat declaring one as one-way | Leave it undeclared |
| Run ephemeral cluster creation | The `mongodb` skill gives advice only; every command in it is yours to run, and MongoDBot never creates an ephemeral cluster | Run it yourself if you want one |
| What the platform keeps | It records your chat turns and may derive long-term memories from them, which [cannot be deleted](limits.md#what-it-cannot-delete). After a removal a [memory card](operating.md#copies-in-long-term-memory) may replace some in recall; earlier versions stay stored | Accept, or do not tell MongoDBot what must not be kept |
| Removing a preference | It takes `Forget:` with numbers, so two messages unless you know them. There is no "Forget all" | Accept |
| Removing a user with a plain-word name | Names such as `old` or `admin` must be in quotation marks in your message | Accept |
| A held skill update | A new or changed code fence in the `mongodb` or `mongodb-mcp-setup` skill holds the update until someone reads it | Read it, then approve it as [CONTRIBUTING](../CONTRIBUTING.md#tests) says |
| Require immutable CI action releases | Without it a new tag moved before the weekly update first saw it is not detected; with it, a pin whose releases are not immutable would stop moving by itself, which is not built | Not required today |
| An alarm outside your machine | On the local setup a stopped or sleeping machine sends nothing, and nothing outside it tells you. An alarm needs code, and a resource or a sign-up | Build it only if a missed day matters |
| Export traces to an outside tool | An [export](https://www.mongodb.com/docs/agentengine/manage/inspect-traces/) sends the full content of traces, prompts and tool results included | Leave it off |
