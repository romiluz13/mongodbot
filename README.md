# MongoDBot

![A small watchkeeper robot with a lantern sits under three glowing towers of documents. Copies travel from the middle tower to the other two, and stars above draw a leaf.](site/src/assets/hero.jpg)

**Your always-on MongoDB engineer.**

Run MongoDBot on a machine you keep on. By default it checks open Atlas alerts every five minutes and cluster vitals every half hour. New alerts and findings wait during quiet hours (22:00 to 07:00). At 07:00 you get a brief covering what changed, what’s missing and what needs your approval.

It watches your Atlas project and changes nothing in it until you approve.

[![CI](../../actions/workflows/ci.yml/badge.svg)](../../actions/workflows/ci.yml)
[![Licence: Apache-2.0](https://img.shields.io/badge/licence-Apache--2.0-blue)](LICENSE)
[![Status: experimental](https://img.shields.io/badge/status-experimental-orange)](#status-security-contributing-licence)

**Status: experimental.** It is built on [MongoDB Atlas Agent Engine](https://www.mongodb.com/docs/agentengine/), which is in Public Preview and, in its docs' words, ["intended for evaluation and prototyping purposes only"](https://www.mongodb.com/docs/agentengine/build/install-authenticate/). MongoDB's [preview features page](https://www.mongodb.com/docs/preview-features/) says to use such features "in isolated development environments only, never in production systems or with critical data". Point it at a project you can afford to experiment with.

![The MongoDBot chat page, filled with invented data: a conversation about the project and the changes that wait for an Approve press](docs/images/chat-page.png)

*The local chat page. Every name and number in the picture is invented.*

[See it work without an account](#try-it-without-an-account) · [Quickstart](#quickstart) · [What leaves your machine](#what-leaves-your-machine) · [What it will not do](#what-it-will-not-do)

## What it does

<img src="site/src/assets/dawn.jpg" alt="At sunrise the robot holds out a single page." width="100%">

An Atlas project raises alerts, collects index suggestions and keeps backups and access lists whether or not anyone is looking. MongoDBot is a personal agent for one MongoDB Atlas project. It checks without being asked, briefs you every morning, and labels each claim in its answers as measured, documented or inferred, after [checking that the evidence it cites exists](#-shows-its-evidence). It runs on your machine and sends data, your conversation text included, to [outside providers](#what-leaves-your-machine).

A scheduled check, with invented names:

```text
Database user report-job is limited to cluster old-cluster, which no longer exists in this project. Fix: delete the user in Atlas (Database Access), or give it a cluster that exists.
```

The warning before a credential dies, with invented names:

```text
The Atlas secret of service account checks-reader expires on 2026-12-23 09:12 UTC+2, and whatever signs in with it stops working then. Fix: create a new secret in Atlas and put it where the old one is used, or delete the account if nothing uses it.
```

### 🌅 Comes to you

Scheduled checks, a 07:00 morning brief and quiet hours. Checks run on your machine on a schedule. What the agent reads while handling them goes to [outside providers](#what-leaves-your-machine).

| When | What it looks at |
| --- | --- |
| every 5 minutes | open Atlas alerts |
| at minutes 2 and 32 | Atlas events, cluster vitals, backups, node checks, bursts of failed logins, Atlas secrets about to expire |
| 06:45 in your zone | suggested and unused indexes, slow queries, query shapes and which are new or much heavier, a disk on course to reach 90% within 30 days, alert settings, IP access list, database users, database sizes |
| 07:00 in your zone | a morning brief that opens with the one thing to do first, when there is one, and includes the Atlas alerts still open and what it could not read and why |
| a day after you approve an index | whether the index's main query does less work per run, told in the next morning brief |
| 06:45, Sunday to Wednesday, if you turn it on | an expert checkup of one subject: schema, queries, search or connections |
| hourly | a message if the 5-minute check has stopped while the runner is still running |
| every minute | your chat messages |

New alerts and findings wait during quiet hours (22:00 to 07:00 by default). You can opt in to short notices for sustained critical disk or connection usage during setup. A message you send on the chat page is handed to the runner at once. [What scheduled checks are offered and what it does with its reads](docs/operating.md#what-it-does-with-some-of-its-reads).

> **Limit:** your machine must stay on: nothing is checked while it sleeps or the runner is stopped.

### 🔍 Shows its evidence

The agent (`claude-haiku-5-5`, or a Gemini model when you give only a Gemini key) looks at the one project, cluster and database you name, with read-only tools, the MongoDB documentation and, if you give it a key, web search from your own chat. A diagnosis opens with the [MongoDB skill](https://github.com/mongodb/agent-skills) for its subject and a search of the MongoDB knowledge base, both made by the code, and the answer names the skills it read. A helper agent may do part of the reading. A claim is labelled measured or documented only if the results it cites, as far as the main agent was shown them, hold its figures; otherwise it is labelled inferred, so a sum or a conversion is inferred too. A rounded figure counts as held only when the claim says it is rounded, as in "about 1.3 million" for 1,284,906. A claim that names a collection no result it cites names is inferred. A figure elsewhere in the answer that no result of the run shows is named under "Not covered", and in a finding the sentence of the summary that holds it is left out, with a sentence right after it that speaks of "it", or the rest of that list item. A step it tells you to take stays, and its number is only named. A sentence or list item also stays, with its figure named, when a later one that stays seems to depend on it, so "drop it" never stands without the "hide it for 14 days" before it. When the sentence that says what is wrong is left out, one of the finding's claims takes its place. When a claim was removed from the answer, one of the claims left replaces the summary, followed by the steps, risks and "if you wait" that name their own subject; one that only says "drop it" is left out, because it would seem to be about that claim, and so is every step after it. A claim that names a cause is labelled measured only if it cites two different live reads: MongoDBot's own records do not count, and a figure or a sentence copied from an earlier run's guess is not a reading ([limits](docs/limits.md)). The figure check compares figures, not meaning. It also reads common English wordings such as "three times" or "half", but only labels or names them: they never cost a summary its sentence. The cause check knows a fixed list of words. Ask in your own chat how the cluster is doing and it reads live Atlas measurements node by node: CPU, memory, connections, operations, replication lag and disk, over the last hour, day or week. Ask what changed and it lists the findings, Atlas events, approved and declined changes of the last hours, up to a week; an alert's diagnosis opens with that list.

> **Limit:** the check is that the cited evidence exists, not that the claim is right. Judge each claim from the evidence it cites.

### ✋ Asks before it changes

<img src="site/src/assets/gate.jpg" alt="The robot holds up one card beside a tower and waits." width="480">

The agent has no tool that writes to your cluster. It records a **write proposal**: tool, arguments, target and expected effect. A second model call checks it, you see it as a card on the local chat page, and it runs only when you press Approve, with a [second credential that only the runner holds](docs/adr/0001-agent-reads-only-the-runner-writes.md). That second model call is the Sentinel: it sees only the proposal and the tool's catalogue entry, never your chat. [Removing an access list entry or a database user](docs/approvals.md#removing-an-access-list-entry-or-a-database-user) is checked more strictly.

The Approve step covers your Atlas project. MongoDBot writes its own database and your saved preferences without it, and the [optional weekly update](docs/operating.md#running-as-services-and-the-weekly-update-optional-linux-with-systemd) installs new package releases and runs their code on your machine without asking. Replacing long-term memories from a [memory card](docs/operating.md#copies-in-long-term-memory) also waits for your Approve.

> **Limit:** only on the local chat page, and [the agent's process can write the local database](#what-it-will-not-do).

### 📣 Says when it breaks

A watcher that fails quietly is worse than none. You are told when:

- an Atlas secret it can see is within 14 days of expiring
- Atlas refuses its credentials
- it cannot read something it should, in the morning brief and with the reason
- long-term memory stops taking in what you say
- the runner or the stack is stopped, hung or crashing (needs the [sample services](docs/operating.md#running-as-services-and-the-weekly-update-optional-linux-with-systemd), Linux with systemd)

With [Telegram notices](docs/configuration.md#telegram-notices) on, your phone gets one line saying what kind of thing happened; the detail stays on the chat page.

> **Limit:** nothing on your machine can report that your machine is off. [What else it does not tell you](docs/limits.md#what-it-does-not-tell-you).

### 🧠 Follows the preferences you save

Ask a question, acknowledge a finding or snooze it for up to 30 days, save a preference with "Remember:" and remove it with "Forget: N", ask what it learned about your pings or tell it to forget that, or send `/new` to start a fresh conversation. [How saved preferences work](docs/operating.md#saved-preferences).

> **Limit:** a removed preference stops being followed, but the platform still records your chat turns and may derive long-term memories from them. Copies already extracted [cannot be deleted](docs/limits.md#what-it-cannot-delete). On the local chat page a card may offer to [replace the semantic ones](docs/operating.md#copies-in-long-term-memory) that hold its words; their earlier versions stay stored.

## How it works

```mermaid
flowchart LR
  A[(Your Atlas project)] -- read-only --> S[Scheduled checks]
  A -- read-only MCP --> G[Agent]
  S --> G
  G -- finding with evidence --> P[Local chat page]
  G -- write proposal --> C{Second model check}
  C --> P
  P -- you press Approve --> R[Runner, holds the write credential]
  R --> A
```

## Try it without an account

The offline trace needs Node.js 24.22.3 or later and pnpm 12.30.1 ([details](docs/setup.md#you-need)), and no Atlas account, key or Docker:

```bash
git clone https://github.com/romiluz13/mongodbot mongodbot
cd mongodbot
pnpm install
pnpm run build:mongodbot
pnpm run trace:mongodbot
```

The trace runs scripted cases through the shipped code and ends with a `RESULT:` line; the model, Atlas, Agent Engine and Telegram are simulated. A diagnosis with invented data, copied from it (case `documented-claim`). The model and Atlas are simulated there; the message layout and the check on citations are the shipped code:

```text
Alert: OUTSIDE_METRIC_THRESHOLD on cluster1, opened 2026-11-21 11:58 UTC+2

MongoDBot finding

Summary: orders_idx_status has had no reads on this node, and the documentation explains what a compound index holds.

Claims:
1. [MEASURED] orders_idx_status has had 0 reads (from mongodb__aggregate)
2. [DOCUMENTED] A compound index holds references to several fields (from Compound Indexes — MongoDB Manual - https://www.mongodb.com/docs/manual/core/indexes/index-types/index-compound/)
```

A claim whose cited evidence is not a tool result of that run is removed before you see the answer, and the answer says how many were removed. A quote of your own words needs no tool result. A claim says `DOCUMENTED` only when it is whole sentences from a paragraph of a page read in that run, checked by code; anything reworded or concluded from a page says `INFERRED`. The check proves the words are the page's, not that they apply to your case, so follow the link.

## Quickstart

The guided way asks for what it needs, can create the Atlas sign-ins for you, builds and starts:

```bash
git clone https://github.com/romiluz13/mongodbot mongodbot
cd mongodbot
pnpm install
pnpm run onboard
```

Or tell your coding agent *set up MongoDBot*: it follows [AGENTS.md](AGENTS.md#set-mongodbot-up-for-someone). `pnpm run doctor` says at any time what is wrong, with one fix for each, including that nothing is being watched. A mistyped answer is put right by running `pnpm run onboard` again. [What the guided way holds to](docs/setup.md#the-guided-way).

Plan on creating two Atlas credentials (three if you want approved writes, and usually a fourth for the two removals) and a model API key before the first answer. Guided setup does not ask for the removal one: it is optional and [added by hand](docs/owner-acts.md#create-the-removal-credential). Have these ready:

- Docker with Compose v2 (on Linux or WSL, Podman also works), Python 3.11 or later, Node.js 24.22.3 or later and 10.18.1, pnpm 12.30.1, the [`agentengine` CLI](https://www.mongodb.com/docs/agentengine/build/install-authenticate/) 0.1.130 or later and the Atlas CLI 1.58 or later
- An Atlas account with an Agent Engine organization or project (Public Preview), and Project Owner on the watched project to create its credentials
- An Anthropic or a Gemini API key (one is enough; [configuration](docs/configuration.md#the-two-model-keys)). A Voyage AI API key is optional: without one there is no long-term memory
- On Apple Silicon, Rosetta, for Node.js 10.18.1
- A dedicated cluster (M10 or larger) for index advice

<a name="the-atlas-mcp-configuration"></a>

By hand, in order, each a section of the [setup guide](docs/setup.md):

1. [Clone, install, build](docs/setup.md#1-clone-install-build)
2. [Make the read-only Atlas MCP configuration](docs/setup.md#2-make-the-read-only-atlas-mcp-configuration)
3. [Register the agent](docs/setup.md#3-register-the-agent)
4. [Start the stack](docs/setup.md#4-start-the-stack)
5. [Configure the runner](docs/setup.md#5-configure-the-runner)
6. [Run](docs/setup.md#6-run)

No one has yet taken these steps from a fresh machine to a first answer.

## Before you rely on it

### What leaves your machine

The agent's containers, the runner and their MongoDB run on your machine. These services receive data; whether the Agent Engine CLI or its containers send anything else has not been measured here:

| Who | What it receives |
| --- | --- |
| Anthropic, the default; or Google with only a `GEMINI_API_KEY` | your messages, and everything the agent reads while answering: this can include documents from the watched database, literal values inside slow-query log lines, database user names and access list entries. Also the conversation text that memory extraction processes, and each write proposal for its check |
| Google, when the agent's model is a `google/` one; this row is the agent's provider when only a `GEMINI_API_KEY` is set | your messages, and everything the agent reads while answering: this can include documents from the watched database, literal values inside slow-query log lines, database user names and access list entries. Also the conversation text that memory extraction processes, when the extraction block names Gemini, and each write proposal for its check |
| Voyage AI (`api.voyageai.com`, or [`ai.mongodb.com` for a model API key created in Atlas](https://www.mongodb.com/docs/voyageai/management/api-keys/)) | the text long-term memory embeds and searches |
| Monid (`api.monid.ai`), only with a Monid key in `MONID_API_KEY` | web search queries of up to 500 characters, which the model writes; a query holding an address, id, key, connection string or your project, cluster or database name is not sent, but other values from your data can be; searches run only in your own chat, never in a scheduled diagnosis |
| MongoDB | Atlas Admin API reads and the two approved removals (`cloud.mongodb.com`), what the [local MCP server](docs/approvals.md#the-local-mcp-server) sends to Atlas if you switch it on and connect it, the agent's tool calls to your cluster through the Atlas Managed MCP server (`mcp.mongodb.com`), documentation searches and page reads (`knowledge.mongodb.com`, `www.mongodb.com`), and the Agent Engine CLI's sign-in and image downloads |
| Telegram, only in real mode or with [notices](docs/configuration.md#telegram-notices) switched on | in real mode every message MongoDBot sends you and you send it; with notices, your chat id and fixed lines that say what kind of thing is on the chat page, never its content |

In your own chat the agent may also run data pipelines (grouping, `$lookup` and `$unionWith` inside one database, search stages; never a stage that writes) on the watched database and the scratch database. What they compute, such as totals and joined rows, over data a plain query could already return, goes to the model provider with the rest of what the agent reads. Scheduled checks are limited to pipelines that observe, such as `$indexStats`.

If the watched database holds personal or confidential data, assume it can reach the first rows of this table.

### What it will not do

- **Atlas only**, one project and one cluster. The one exception is off until you switch it on: a [local MCP server](docs/approvals.md#the-local-mcp-server) for scratch deployments on your own machine.
- **Your machine must stay on:** nothing is checked while it sleeps or the runner is stopped. A machine that is off or asleep sends nothing to say so: if no morning brief arrives, look. An alarm outside your machine is [your decision](docs/owner-acts.md#decisions).
- **No database profiler.** No check reads the profiler, and none reads or sets the profiling level. Slow-query findings come from the Atlas slow query log.
- **Write approval exists only on the local chat page.** With a real Telegram bot the runner neither reviews nor offers write proposals, so none can run.
- **Nine tools are off by default.** The tools that create clusters or projects, load sample data, run stream processing, upgrade your cluster or pause and resume it stay [off until you switch them on](docs/approvals.md#tools-that-spend-money-or-create-resources), and none has been run live by us. They are off because they spend money, create resources or change the cluster.
- **Removing, moving or changing data needs your own confirmation.** A drop of a database or collection, `delete-many`, `update-many`, every rename, and a cluster upgrade, pause or resume run only when your whole chat message is the line for that action and target, such as `drop collection "shop"."orders"`; a refused card shows it. A scheduled check or a forwarded message never qualifies. A scheduled check may propose dropping only a plain index ([the rule](docs/approvals.md#what-an-approved-write-can-be)).
- **The agent's process can write the whole local database.** Agent Engine gives every workload the connection string of MongoDBot's own database (`MONGODB_URI`).
  The runner stamps each message it stages and each card it reviews with a key only it holds. A planted or changed message is refused, and a planted or changed card cannot be approved. A taken-over agent can still delay or silence the daily review, the morning brief, other findings and the messages queued to you, and change your saved preferences and the conversation recap. The runner keeps its own record of the daily review, the morning brief and each message it gave the agent, and tells you once when one was not sent in time: two hours after the review or brief was due, 75 minutes after a message. Quiet hours do not count for the review and the brief. A gap of more than three minutes in the runner's running, from a stop, a sleep or a clock set back, starts that wait over; a restart that is back sooner keeps it. A write runs only when you press Approve on the page, which needs the page's key. Read the tool and its arguments on a card, not only the summary lines. [What the runner decides from](docs/adr/0002-the-runner-trusts-only-its-own-directory.md).
- **Cloud deployment is untested.** [docs/deploy-runbook.md](docs/deploy-runbook.md) has never been run. It depends on App Services tooling, and [Atlas App Services has reached end of life](https://www.mongodb.com/docs/app-services-deprecation/) (Triggers and Functions remain).
- **Index advice needs a dedicated cluster:** the Performance Advisor tool [requires an M10 or larger cluster](https://www.mongodb.com/docs/mcp-server/tools/).

## Configuration and reference

| Document | What is in it |
| --- | --- |
| [Setup](docs/setup.md) | every step from a clone to a first answer |
| [Configuration](docs/configuration.md) | `.env`, `secrets.env`, `values.json`, the spending switches, the chat page or a real Telegram bot |
| [Approvals](docs/approvals.md) | what an approved write can be, the two removals, the spending tools, the local MCP server |
| [Operating](docs/operating.md) | memory and saved preferences, stopping a run, running as services, the weekly update, error messages |
| [Limits](docs/limits.md) | what it cannot read or delete, what has never run live, what is not built, costs, platform dates |
| [Owner acts](docs/owner-acts.md) | what only you can do, with steps, and what stays unproven until then |
| [Deploy runbook](docs/deploy-runbook.md) | cloud deployment, never run |

## Status, security, contributing, licence

Experimental, as [said above](#mongodbot). [CHANGELOG.md](CHANGELOG.md) lists what changed.

To report a vulnerability, see [SECURITY.md](SECURITY.md). To run the tests or send a change, see [CONTRIBUTING.md](CONTRIBUTING.md).

[Apache License 2.0](LICENSE).

Some files are adapted or copied from MongoDB's public [mongodb/agents](https://github.com/mongodb/agents) (Apache-2.0) and [mongodb/agent-skills](https://github.com/mongodb/agent-skills) (Apache-2.0) and say so in their headers or in [`agents/mongodbot/skills/VENDORED.md`](agents/mongodbot/skills/VENDORED.md), which also covers the [MIT](agents/mongodbot/reference/mongodb-diagnose/LICENSE) diagnosis skill kept for reference. [NOTICE](NOTICE) says the same in one place.
