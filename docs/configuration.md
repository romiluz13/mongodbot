# Configuration

The steps that create these files are in the [README's Quickstart](../README.md#quickstart).

None of the filled-in files belongs in git.

## `agents/mongodbot/.env`

Read by the agent's stack. Start from [`env.sample`](../agents/mongodbot/env.sample). Fill in what is marked required, and set one of the two model keys, `ANTHROPIC_API_KEY` or `GEMINI_API_KEY`: no other key has to be filled in for the agent to start. The rest ships with a value: leave it or change it, but do not empty a name that `agent.yaml` lists, because `agentengine dev up` then refuses to start the stack. `none` means not set.

| Variable | Needed for |
| --- | --- |
| `ANTHROPIC_API_KEY` | optional, because either model key satisfies the requirement: set this one, then the agent's model, memory extraction and the proposal check use Claude. Ships as `none` |
| `MONGODBOT_MODEL` | optional: the model that answers, as `anthropic/<model>` or `google/<model>`. Ships as `none`, which is the model your key is for: `anthropic/claude-haiku-5-5`, or `google/gemini-4-hydrogen` when the only key is a Gemini one |
| `MONGODBOT_BACKUP_MODEL` | optional: a model in the same form that answers a call the first one failed, for example `google/gemini-4-hydrogen` when your Anthropic limit is used up. Never used for a request the model refused or the platform's policy blocked. It answers only when its own provider's key is set: a `google/` backup needs `GEMINI_API_KEY`, an `anthropic/` one `ANTHROPIC_API_KEY` ([where the keys go](#the-two-model-keys)). A backup that cannot be built does not stop the start: the agent runs without one and says so under "Not covered" in each answer the model writes. Ships as `none`. Memory extraction has no backup: it stays as `project-config.yaml` says ([running it on Gemini](#memory-extraction-on-gemini)) |
| `GEMINI_API_KEY` | optional, because either model key satisfies the requirement: set this one when your key is a [Google AI Studio key](https://ai.google.dev/gemini-api/docs/api-key), and the agent and the proposal check use Gemini (memory extraction needs [the block below](#memory-extraction-on-gemini)). What that model reads goes to Google. Ships as `none` |
| `VOYAGE_API_KEY` | long-term memory: the platform's [run-local page](https://www.mongodb.com/docs/agentengine/build/run-local/) says it is "Required for generating memory embeddings" (read 2026-12-06). With it empty the stack still starts (shown with the shipped `env.sample`), but memory search answers an error, a memory cannot be written and nothing is extracted; only the short-term turn store works. The CLI's own start message says memory then runs "without vector search"; that is not what happened. Once two of the runner's probes in a row fail (it probes at start and every 30 minutes), the morning brief says: "Memory search: not working since TIME: the memory server answered with status 500. Fix: check VOYAGE_API_KEY (and VOYAGE_URL if the key starts with al-) in agents/mongodbot/.env and restart the stack." Add the key and restart the stack. A deploy requires it |
| `VOYAGE_URL` | only for a model API key created in Atlas (begins `al-`): `https://ai.mongodb.com/v1` or your key's scoped endpoint |
| `ATLAS_MCP_CLIENT_ID`, `ATLAS_MCP_CLIENT_SECRET` | required: the Atlas and MongoDB tools, from the read-only configuration |
| `MONGODB_DATABASE` | ships as `mongodbot`: leave it; the local stack supplies the connection string |
| `MONGODBOT_PROJECT_ID`, `MONGODBOT_CLUSTER_NAME`, `MONGODBOT_DATABASE_NAME` | required: the one project, cluster and database the agent may look at |
| `MONGODBOT_OWNER_NAME` | optional: how it refers to you. Ships as `the owner` |
| `MONGODBOT_TIME_ZONE`, `MONGODBOT_TIME_ZONE_LABEL` | optional: an IANA zone, shipped as `UTC`, and what to call it, shipped as `none` (the zone's own name) |
| `MONID_API_KEY` | optional: web search with your Monid key. Ships as `none` |

### The two model keys

One model key is enough. Set `ANTHROPIC_API_KEY` in `agents/mongodbot/.env` and leave `GEMINI_API_KEY=none`, or the other way round. With only a Gemini key the agent answers through `google/gemini-4-hydrogen`, the proposal check asks Gemini alone, and memory extraction needs the three values under [Memory extraction on Gemini](#memory-extraction-on-gemini) in `project-config.yaml`. Naming a model of a provider whose key you do not have fails when the agent builds, with the name of the missing key, instead of at the first answer. Only the `.env` file names the keys for the agent (`none` means not set, because `agentengine dev up` refuses an empty listed secret); the proposal check reads its keys from the runner's `secrets.env`, which is a separate file and needs the same key there: `pnpm run onboard` copies the agent's keys over it at each run.

## `secrets.env`

Read by the runner, in its directory. Start from [`secrets.sample`](../packages/mongodbot-local/secrets.sample).

| Variable | Needed for |
| --- | --- |
| `ATLAS_SIGNAL_CLIENT_SECRET` | the scheduled checks (the service account's secret) |
| `ANTHROPIC_API_KEY` | the check of each write proposal; with neither model key proposals wait |
| `GEMINI_API_KEY` | optional: `gemini-4-hydrogen` checks a proposal when the Claude call fails, or alone when there is no Anthropic key |
| `ATLAS_MCP_WRITE_CLIENT_ID`, `ATLAS_MCP_WRITE_CLIENT_SECRET` | running an approved write, and counting on its card what a bulk change would touch; without them an approved write fails without running |
| `ATLAS_REMOVAL_CLIENT_ID`, `ATLAS_REMOVAL_CLIENT_SECRET` | [the two removals](approvals.md#removing-an-access-list-entry-or-a-database-user); without them a removal is refused unless the write credential can call the Atlas Administration API |
| `ATLAS_MCP_CLIENT_ID` | needed for writes: the agent's client id. The runner turns writes off without it, or when the write credential is the agent's own. Do not put the agent's secret here |
| `TELEGRAM_BOT_TOKEN` | real Telegram, or [Telegram notices](#telegram-notices) beside the chat page |
| `MDB_LOCAL_API_CLIENT_ID`, `MDB_LOCAL_API_CLIENT_SECRET` | `atlas-connect-cluster` on the [local MCP server](approvals.md#the-local-mcp-server) |
| `MDB_LOCAL_CONNECTION_STRING` | optional: one preconfigured connection for the local MCP server |

The runner takes the Atlas, Anthropic, MCP, local-server and Telegram variables out of its environment after reading them, so the processes it starts do not inherit them. The health check does the same with the Telegram token before it starts anything.

## Memory extraction on Gemini

Long-term memory is extracted by the model named under `memory.extraction_llm` in [`project-config.yaml`](../project-config.yaml), which ships as Claude. With only a Gemini key, or when the Anthropic key is over its limit, set the three values below, keep `GEMINI_API_KEY` in `agents/mongodbot/.env`, and [restart](operating.md#restarting) the stack:

```yaml
  extraction_llm:
    provider: gemini
    model: gemini-3.5-flash-lite
    api_key_secret: GEMINI_API_KEY
```

Google then receives the conversation text that extraction processes. Use a light model: the memory server caps each answer at 2,000 tokens, and a model that thinks at length spends them before it answers, so extraction fails with `empty model response` (seen with `gemini-4-hydrogen`). An Anthropic key needs no edit: the shipped block already names `claude-haiku-5-5` and `ANTHROPIC_API_KEY`.

## `values.json`

Holds no secrets. Start from [`values.example.json`](../packages/mongodbot-local/values.example.json).

| Key | What to put there |
| --- | --- |
| `gateConfig.groupId`, `clusterName`, `databaseName` | the Atlas project id (24 hex), cluster and database to watch. The runner takes the limits of every write from these and `_scratchDatabases` |
| `_writes` | optional: `false` switches every change off, whatever write credentials are set; `pnpm run onboard` writes it from your answer |
| `_scratchDatabases` | optional: the databases besides the watched one that a write may name (default `mongodbot_scratch`) |
| `gateConfig.timeZone` | an IANA zone name such as `UTC` or `Europe/Berlin`. The local runner accepts any. In the cloud the Functions accept only `UTC`, `Asia/Jerusalem`, or `utcOffsetMinutes`, a fixed offset that you change when your clocks change |
| `gateConfig.interruptCriticalCapacity` | Off unless explicitly set to `true`. Guided setup asks once. During quiet hours, a fresh sweep with three consecutive critical five-minute readings on one node sends one short notice each time disk or connection usage becomes critical. Other findings wait until morning. Turn it off with `false` and restart the runner. |
| `gateConfig.prepareFixCards` | optional, off unless `true`: once a day MongoDBot may prepare fix cards for suggested indexes. Nothing runs until you press Approve; it costs up to one extra model run a day. Guided setup asks with full control |
| `gateConfig.expertCheckup` | optional, off unless `true`: at 06:45 from Sunday to Wednesday MongoDBot checks one subject, in turn schema, queries, search and connections, against the matching MongoDB skill, and the brief gives the result in at most three lines. Up to four extra model runs a week, within the daily budget. Guided setup asks |
| `gateConfig.workload` | optional, off when absent: what you know of your workload, for example `{ "critical": ["orders"], "batch": [{ "name": "nightly-import", "days": ["Mon", "Tue"], "start": "02:00", "end": "03:00" }], "targets": [{ "namespace": "shop.orders", "ms": 50 }] }`. See [Describe your workload](#describe-your-workload) |
| `gateConfig.quietHours` | optional, for example `{ "start": "22:00", "end": "07:00" }` |
| `gateConfig.dailyBudget` | optional: the daily cap on diagnoses you did not ask for (default 24) |
| `gateConfig.agentUserId` | optional: the user id your memories and saved preferences are kept under (default `owner`) |
| `atlasSignalClientId` | the service account's client id |
| `invokeConfig.projectId`, `invokeConfig.workspaceId` | the two ids in the `Invoke` URL |
| `agentEngineClientId`, `agentEngineClientSecret` | leave as `local-stub` |
| `_telegram` | `stand-in` (default, the local chat page) or `real` |
| `_telegramNotify` | optional: `{"chatId": "your private chat id"}` sends [Telegram notices](#telegram-notices) beside the chat page |
| `_gatedWrites` | optional: the [spending switches](#spending-switches) |
| `_localServer` | optional: `{"enabled": true}` switches on the [local MCP server](approvals.md#the-local-mcp-server) |
| `_memoryCanary` | optional, `false` by default: the daily extraction test. Once a day the runner writes one short exchange to the memory server under a new memory user and looks 30 minutes later for any memory extracted from it; if none appears, the morning brief says the daily test of memory extraction failed. Each test costs an extraction model call on your key and leaves an episodic copy that [cannot be deleted](limits.md#what-it-cannot-delete). Restart the runner after changing it. Never run against a live memory server |
| `_sampleProof` | optional, `false` by default: before an index card opens, the runner [tries the index on a sample](approvals.md#cards-for-indexes). It copies the indexed fields of up to 1,000 documents into the memory of this machine. Restart the runner after a change. Guided setup asks with full control |
| `pollConfig.chatId`, `pollConfig.userId`, `telegramChatId` | `real` mode only |

Keys that start with `_` are runner settings: `_stack` overrides the `projectId` or `playgroundUrl` that the runner reads from the stack's containers with `docker inspect`, and `_secretEnv` renames the variables that hold the Telegram token and the signal secret.

## Describe your workload

`gateConfig.workload` tells MongoDBot what it cannot measure. Every part is optional, and a mistake in it is refused when the runner starts, with the place that is wrong.

| Key | What to put there |
| --- | --- |
| `critical` | up to 20 collections that matter most, as `orders` or `shop.orders` |
| `batch` | up to 10 jobs with a `name` (40 characters at most), a `start` and an `end` in your zone (`HH:MM`), and `days` from `Sun` to `Sat` when it does not run every day. A window over midnight belongs to the day it starts on |
| `targets` | up to 20 latency targets, each a `namespace` and its `ms`. MongoDBot repeats a target beside its findings; it does not measure against it |

This description adds lines to the fact sheet, to the incident file and to the end of the morning brief, for example `inside your batch window nightly-import, 02:00 to 03:00`. When two findings are otherwise equal, the one on a critical collection goes first, among those the message shows anyway. It never lowers a severity, and never hides or delays a finding in a message to you. In the fact sheet its lines take room, so a crowded sheet can list a few findings fewer; it counts those it left out. Restart the runner after a change.

## Spending switches

`_gatedWrites` in `values.json` in the runner directory switches on the [tools that spend money or create resources](approvals.md#tools-that-spend-money-or-create-resources). Each family is off until it says `"enabled": true`, and an unreadable file leaves every family off. The runner reads this key and `_localServer` at each use, so a change needs no restart. For example:

```json
{
  "_gatedWrites": {
    "streams": { "enabled": true, "tiers": ["SP2"], "regions": ["AWS/VIRGINIA_USA"] },
    "clusters": { "enabled": true, "tiers": ["M10"], "regions": ["AWS/US_EAST_1"], "freeRegions": ["US_EAST_1"] },
    "sampleData": { "enabled": true },
    "projects": { "enabled": true, "organizationId": "<24-hex organization id>" },
    "upgrades": { "enabled": true, "tiers": ["M10", "M20"] },
    "pauseResume": { "enabled": true }
  }
}
```

A call is refused unless its tier and region, or its organization, are listed. `upgrades.tiers` lists the target tiers an upgrade may reach, its autoscaling maximum included (`FLEX` or `M10` to `M80`). Nothing listed here has been [run live by us](limits.md#not-yet-run-live).

## What else the runner directory holds

The runner directory is `~/.mongodbot`, or `MONGODBOT_LOCAL_DIR`. Keep it outside the repository.

| File | What it is |
| --- | --- |
| `stamp-key` | the key the runner stamps messages and cards with |
| `trust-state.json`, `history.jsonl` | what the runner decides from, and its record of approvals and runs |
| `mcp-tools.catalogue.json` | the runner's pinned copy of the tool catalogue. When the one in your clone differs, the runner starts with the pinned copy and writes off, and says so. `pnpm run local:pin-catalogue` accepts the new one; restart the runner after it |
| `writes-off` | while it exists, no write runs; it holds the reason. [Check first](operating.md#the-local-stack), then delete it |
| `stopped-by-owner` | written by `pnpm run local:stop`: the health check starts nothing until the runner starts again |
| `heartbeat`, `health-state.json`, `stack-start-limit-told` | what the health check reads, and its note that it told you systemd gave up on the stack |
| `created-resources.json` | what the [spending tools](approvals.md#tools-that-spend-money-or-create-resources) tried to create |
| `watched-calls.json` | calls of the spending tools that did not answer as done and are still being looked for |
| `ci-tags.json` | the commit each CI action tag pointed to when the weekly update first saw it. Deleting it forgets every first sighting |
| `expected.json` | what the runner expects to be sent: the daily review, the morning brief and an answer to each message it gave the agent |
| `chat-journal.json` | the chat page's last 500 messages, kept over a restart (mode 0600). Yours are stored as typed, secrets included; delivered ones have connection-string passwords masked |
| `package-volumes.json`, `start-group.json` | when the stack's package volumes were last renewed, and the process group of a start in progress |
| `stack-stops.json` | for each container the runner's own stop commands stopped, its id and the `StartedAt` it had then, the start of the run that was stopped (the newest 64, mode 0600), so that a later start can tell a stop from a failed start whatever exit code the container left, and a stop from a later run of the same container, which Docker Compose starts again under the same id; a file with ids only, from an earlier version, hides nothing; [how the log of a failed start uses it](operating.md#the-local-stack) |
| `stack-failed-start.log` | the last lines of each container that failed to start, masked by shape; the newest failure replaces the older ([what it holds](operating.md#the-local-stack)) |
| `memory-canary.json` | the daily extraction test in progress, if you switched it on |
| `memory-forget.json` | preference removals whose run has not ended, and the memory cards with their texts |
| `local-exports/` | exports waiting for you to download |

Back up `stamp-key`, `trust-state.json` and `history.jsonl` together. If the state is lost, the runner makes a new key and earlier cards show as not verified. With a state file it cannot read, it does not start. To rotate the key, delete `stamp-key` alone and restart the runner: waiting messages and cards then show as not verified, and the record against replay stays.

## Chat page or Telegram

**Local chat page (default).** No Telegram account needed. It listens on 127.0.0.1 only and opens only with the address in the `chat-url` file, which only your user can read. Anyone who has that address and can reach the port can chat as you and approve writes. On a remote host, forward port 8791 over SSH; do not expose it.

Each line of a message, of what you type and of a value on a card takes its direction from its own first letter that has one, so Hebrew and English can be mixed. A line that starts in English and goes on in Hebrew reads left to right. Labels, titles, buttons, the exact command and the progress line stay left to right. Measured in Chromium only.

**Real Telegram.** With a real bot there is [no write and no export](approvals.md#the-local-mcp-server). Create a bot with [BotFather](https://core.telegram.org/bots/features#botfather), put `TELEGRAM_BOT_TOKEN` in `secrets.env`, set `"_telegram": "real"`, and set the three chat and user id keys to your private chat with the bot. Other chats and senders are rejected.

To find the ids, stop the runner, send your bot a message, then:

```bash
node --env-file="${MONGODBOT_LOCAL_DIR:-$HOME/.mongodbot}/secrets.env" -e 'fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/getUpdates`).then((r) => r.json()).then((b) => console.log(b.ok ? b.result.filter((u) => u.message).map((u) => ({ chatId: u.message.chat.id, type: u.message.chat.type, userId: u.message.from?.id })) : b.description))'
```

Take the `private` entry. An empty list means no message is waiting; send another. [`getUpdates`](https://core.telegram.org/bots/api#getupdates) does not work while the bot has a webhook. The request URL holds your token, so do not paste it anywhere.

## Telegram notices

You keep the local chat page, with its writes and exports, and your phone tells you when to look at it. Create a bot with [BotFather](https://core.telegram.org/bots/features#botfather) and give `pnpm run onboard` its token: it shows a one-time code for you to send to the bot, so only your chat can be paired, and confirms once the setup message has arrived. By hand instead: send the bot a message, and find your chat id as above. Put `TELEGRAM_BOT_TOKEN` in `secrets.env` and `"_telegramNotify": { "chatId": "<your chat id>" }` in `values.json`, and leave `_telegram` out or `stand-in`. With `"_telegram": "real"` the runner refuses to start.

At the first start for a chat id the runner sends one setup message and nothing else. Once it has reached you, confirm on the computer that runs MongoDBot (over SSH is fine):

```bash
pnpm run local:confirm-telegram
```

With `MONGODBOT_LOCAL_DIR` set, set it for this command too. What happened before you confirmed is never sent, and another chat id has to be confirmed again.

**What leaves your computer, and to whom.** Telegram (`api.telegram.org`) receives your chat id, your bot's token and a fixed message about one of these events. It receives no finding, reply, card, database or cluster name, address or link.

- a new scheduled message is on the chat page
- a change awaits review on your private chat page
- Atlas refuses the agent's credential
- writes are off
- sustained critical capacity needs attention, if you opted in during quiet hours
- the stack is not running
- the runner is stopped, hung or crashing
- a new runner notice is on the chat page
- the setup message

For an urgent outage, check the host directly. For a pending change, use your usual private connection to open the chat page, select the pending card and verify the target and effect before deciding. Telegram cannot approve changes.

Telegram also sees when each of these happened. The bot only sends: MongoDBot reads nothing from Telegram for this, and nothing you write to the bot reaches it.

Each card and notice is told once, and each scheduled run at most once. A send that Telegram refuses is tried again, at most five times. One with an unknown outcome (no answer, a server error) is not sent again, and the chat page says so. Notices are not held back by quiet hours; scheduled messages that quiet hours hold on the chat page are told when they appear there. The token is read from `secrets.env` itself, not from a variable the environment already holds. It stays in that file and in the memory of the runner and the health check: the Functions, the containers and the agent get a stand-in.
