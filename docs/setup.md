# Setup

Every step from a clone to a first answer. The short form is in the [README](../README.md#quickstart). No one has yet taken these steps from a fresh machine to a first answer.

## You need

On your machine (the stack has been run on Linux x86_64 only):

- macOS (Apple Silicon, which needs [Rosetta](limits.md#platform-dates) for Node.js 10.18.1: `softwareupdate --install-rosetta`; or Intel), Linux (arm64 or x86_64), or Windows through WSL
- Docker Desktop, or Docker Engine with Compose v2; on Linux or WSL, [Podman with `podman-docker` and `podman-compose`](https://www.mongodb.com/docs/agentengine/build/install-authenticate/) is the alternative
- Python 3.11 or later, for the Agent Engine CLI
- Node.js 24.22.3 or later (`.nvmrc` names 26.15.1) and pnpm 12.30.1, which `package.json` pins: a global pnpm [downloads and runs the pinned version](https://pnpm.io/settings/cli#pmonfail) by default, and without one, `npm install -g pnpm@12.30.1`
- Node.js 10.18.1 as well, for the scheduled checks: they are Atlas Functions, run with the [version Atlas Functions support](https://www.mongodb.com/docs/atlas/atlas-ui/triggers/functions/javascript-support/). `mise install node@10.18.1` with [mise](https://mise.jdx.dev), or set `NODE10` to a binary you have
- The [`agentengine` CLI](https://www.mongodb.com/docs/agentengine/build/install-authenticate/), and the [Atlas CLI](https://www.mongodb.com/docs/atlas/cli/current/) 1.58 or later. This tree pins SDK 0.11.19 and the CLI's runtime image supplies the SDK that runs: use CLI 0.1.130 or later (`agentengine self-update`), the first whose stack started here with that SDK, and do not enable `agentengine self-update --auto`
- Free local ports 3000, 8000, 8790, 8791 and 27117
- Memory for the containers: about 1.4 GB with an empty database (one measurement, Linux x86_64, 2026-12-05). The database grows with use, past 6 GB on one install ([cap it](owner-acts.md#cap-the-stack-databases-memory)). The optional [weekly update](operating.md#the-weekly-update) needs at least 5 GB available (60 percent of a smaller machine's)
- About 5 GB of disk for container images, and outbound access to `agentengine.mongodb.com`, MongoDB's private image registry, `docker.io` and `registry.npmjs.org`

Accounts and keys:

| What | Used for | Notes |
| --- | --- | --- |
| Atlas account with an Agent Engine organization or project | running the agent locally | `agentengine init` registers a workspace there |
| Read-only Atlas MCP configuration on the watched project | the agent's tools | [step 2](#2-make-the-read-only-atlas-mcp-configuration) |
| Atlas service account on the watched project | the scheduled checks | [step 5](#the-service-account-for-the-scheduled-checks) |
| A second Atlas MCP configuration that may write | approved writes | optional |
| An Atlas service account that may remove | [the two removals](approvals.md#removing-an-access-list-entry-or-a-database-user) | optional |
| An Anthropic or a Gemini API key | the agent, memory extraction, the proposal check | one is enough; the other is optional ([where each goes](configuration.md#the-two-model-keys)) |
| Voyage AI API key | [memory embeddings](https://www.mongodb.com/docs/agentengine/build/run-local/) | long-term memory needs it; with it empty the stack starts but long-term memory does not work ([details](configuration.md#agentsmongodbotenv)) |
| Monid API key | web search | optional: without one leave `MONID_API_KEY=none` |

## The guided way

```bash
git clone https://github.com/romiluz13/mongodbot mongodbot
cd mongodbot
pnpm install
pnpm run onboard
```

`onboard` asks what it needs, can create the Atlas sign-ins for you, sets up [Telegram notices](configuration.md#telegram-notices) from a bot token if you give one, builds, and starts MongoDBot. Stop it at any point and run it again: it asks only for what is left. A coding agent can drive it for you: tell it *set up MongoDBot* and it follows [AGENTS.md](../AGENTS.md#set-mongodbot-up-for-someone). `pnpm run doctor` says at any time what is wrong, one fix for each; it changes nothing, and its model check costs one token.

What it holds to:

- It stops if Atlas records that the agent's sign-in can change data. Full control is not turned on unless Atlas confirms that sign-in is read-only, which needs the Atlas CLI signed in as a Project Owner. With no changes chosen and nothing to confirm it with, it asks you to check the role in Atlas and starts nothing without your yes.
- With only a Gemini key it also points memory extraction in `project-config.yaml` at Gemini.
- Each run sends the model's provider one test call of one token, which the provider bills, to find a key that does not work before anything starts.
- It asks before adding this computer's address to each sign-in's access list, unless you agreed to it in the plan it showed you for the sign-ins it is creating.
- One install per user account: run from a second clone, it says where the first one is and changes nothing.
- It says MongoDBot is watching only after the runner is ready and the agent has answered one test message.
- On Linux with systemd it turns on lingering (`loginctl enable-linger`) and checks it, so MongoDBot keeps running after you log out; if it cannot, it gives you the command. Elsewhere you start the runner yourself, and closing that terminal stops it.
- It shows the time zone it detected: press Enter to keep it or type another IANA name. The 07:00 brief and quiet hours follow it.
- With full control it asks whether MongoDBot may prepare fix cards for suggested indexes once a day (no unless you say yes). Nothing runs until you press Approve.
- With full control it asks whether MongoDBot may try a proposed index on a sample of your documents, copied into the memory of this machine (no unless you say yes).
- It asks whether MongoDBot may run a weekly expert checkup (no unless you say yes).
- It does not ask for the [removal sign-in](owner-acts.md#create-the-removal-credential), which is optional.
- It ends with the command that shows your private chat link, without printing the link.

### Changing an answer

Run `pnpm run onboard` again. It checks what is stored: a project id or cluster name the Atlas CLI does not have is asked again with the names it has (when the CLI is signed in; type the same value again to keep it), a model key the provider refuses can be replaced, and a sign-in Atlas does not accept can be given a new secret or typed again. For an answer that is valid but not what you meant, run `pnpm run onboard -- --set name=value` (`projectId`, `clusterName`, `databaseName`, `timeZone`, `changes`, `updates`, `fixCards`), then `pnpm run onboard`.

It has not yet been run from a fresh machine against a real Atlas project. The rest of this page is the same setup by hand.

## 1. Clone, install, build

The first four commands of [Try it without an account](../README.md#try-it-without-an-account):

```bash
git clone https://github.com/romiluz13/mongodbot mongodbot
cd mongodbot
pnpm install
pnpm run build:mongodbot
```

`git clone` makes a folder called `mongodbot`; every later step runs in it.

<a name="the-atlas-mcp-configuration"></a>

## 2. Make the read-only Atlas MCP configuration

Do this before step 4: its `.env` needs the client id and the secret you get here.

The agent reaches your cluster through the [Atlas Managed MCP server](https://www.mongodb.com/docs/mcp-server/remote-mcp/access-models/) with an MCP configuration of your project. Its roles are what Atlas lets the agent do. The example here asks for `GROUP_DATA_ACCESS_READ_ONLY`, which [also includes Project Read Only](https://www.mongodb.com/docs/atlas/reference/user-roles/). Creating one [needs Project Owner](https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/operation/operation-creategroupmcpconfig).

```bash
cd agents/mongodbot
cp mcp-config.example.json mcp-config.json
```

In `mcp-config.json` replace the `<REPLACE:...>` text with this machine's public IPv4 address. The `ipAccessList` entry is optional: with it, Atlas accepts MCP connections only from the listed addresses ([get started](https://www.mongodb.com/docs/mcp-server/get-started/)). Then:

```bash
atlas auth login -P mcp
export GROUP_ID="<id of the Atlas project to watch>"

atlas api remoteMcpConfigurations createGroupMcpConfig \
  --groupId "$GROUP_ID" --file mcp-config.json -P mcp -o json
```

On a remote host, add `--authType UserAccountLegacy --output plaintext` to the sign-in: the default one only finishes in a browser on the same machine.

The answer holds `mcpConfigId` and `clientId`. Pass the `mcpConfigId` to the second command, which mints the secret (the example lets it expire after 2160 hours, 90 days):

```bash
export MCP_CONFIG_ID="<mcpConfigId from the answer>"

atlas api remoteMcpConfigurations createGroupMcpSecret \
  --groupId "$GROUP_ID" --mcpConfigId "$MCP_CONFIG_ID" \
  --file mcp-secret-metadata.example.json -P mcp -o json
cd ../..
```

> **This will stop working later, in two ways.** The secret expires (after 90 days in this example), and Atlas accepts MCP connections only from the listed addresses, so a changed public IP (home connections change now and then) locks the agent out. From 14 days ahead MongoDBot warns you (again at 7, 3 and 1 days, and once it has expired), through the scheduled checks' [service account](#the-service-account-for-the-scheduled-checks). A changed address gets no warning. What you see and how to fix it: [When Atlas refuses](operating.md#when-atlas-refuses).

The secret is shown once. `clientId` (not `egressClientId`) is `ATLAS_MCP_CLIENT_ID`, and the secret is `ATLAS_MCP_CLIENT_SECRET` ([the same two commands, upstream](https://github.com/mongodb/agents/blob/main/agents/atlas-explorer/README.md#configure)).

**For approved writes** only, make [a second configuration that may write](approvals.md#the-write-configuration). Never give the agent that credential.

## 3. Register the agent

```bash
agentengine auth login
cd agents/mongodbot
agentengine init
```

## 4. Start the stack

Still in `agents/mongodbot`:

```bash
cp env.sample .env
chmod 600 .env
```

With only a `GEMINI_API_KEY`, also [move memory extraction to Gemini](configuration.md#memory-extraction-on-gemini) in `project-config.yaml`; `pnpm run onboard` makes that edit for you.

Fill in `.env` ([variables](configuration.md#agentsmongodbotenv)), then start the stack from the top of the clone:

```bash
cd ../..
pnpm run local:stack
```

Keep the `Invoke` URL it prints, `http://localhost:3000/api/v1/projects/<project-id>/workspaces/<workspace>/invoke`: its two ids go in `values.json` as `invokeConfig.projectId` and `invokeConfig.workspaceId`. Ignore the next steps the CLI prints (`agentengine dev restart`, `stop` or `clean`, or a dev container): use the `pnpm run local:*` commands, and know that `agentengine dev clean` [permanently deletes the local data](https://www.mongodb.com/docs/agentengine/build/run-local/).

The containers run from a copy of `agents/mongodbot` in `~/.local/share/mongodbot-stack`, so they mount nothing of your clone ([why](adr/0002-the-runner-trusts-only-its-own-directory.md)). **Never run `agentengine dev up` in the clone:** its containers could then write the code your computer runs, and MongoDBot turns writes off when it sees them. A running stack reloads neither your edits nor `.env`. Starting the copy from a clone bound by `agentengine init` has not been tried.

## 5. Configure the runner

### The service account for the scheduled checks

The scheduled checks read your project through the Atlas Administration API as a [service account](https://www.mongodb.com/docs/atlas/configure-api-access/) with three [read roles](https://www.mongodb.com/docs/atlas/reference/user-roles/): Project Read Only, Project Observability Viewer (slow query logs) and Project Cluster Log Viewer (failed logins and the two removals). Creating one [needs Project Owner](https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/operation/operation-creategroupserviceaccount):

```bash
export GROUP_ID="<id of the Atlas project to watch>"

atlas api serviceAccounts createGroupServiceAccount --groupId "$GROUP_ID" -P mcp -o json <<'JSON'
{ "name": "mongodbot-checks", "description": "MongoDBot scheduled checks",
  "roles": ["GROUP_READ_ONLY", "GROUP_OBSERVABILITY_VIEWER", "GROUP_CLUSTER_LOG_VIEWER"],
  "secretExpiresAfterHours": 2160 }
JSON
```

The answer holds `clientId`, which goes in `values.json` as `atlasSignalClientId`, and under `secrets` the secret, which goes in `secrets.env` as `ATLAS_SIGNAL_CLIENT_SECRET`: copy it now. This secret also expires after 90 days: MongoDBot warns you from 14 days ahead, and after that the checks say `Atlas refused the credentials`. If your organization requires an API access list (an organization created in the Atlas UI [does by default](https://www.mongodb.com/docs/atlas/configure-api-access/)), add this machine's public IP to the account: **Project Identity & Access**, **Applications**, **Service Accounts**, the account, **Add Access List Entry** ([manage project access](https://www.mongodb.com/docs/atlas/configure-api-access-project/)), and again when the IP changes.

### The runner's files

```bash
mkdir -p "$HOME/.mongodbot"
cp packages/mongodbot-local/values.example.json "$HOME/.mongodbot/values.json"
cp packages/mongodbot-local/secrets.sample "$HOME/.mongodbot/secrets.env"
chmod 600 "$HOME/.mongodbot/secrets.env"
```

Fill in `values.json` ([keys](configuration.md#valuesjson)) and `secrets.env` ([variables](configuration.md#secretsenv)). The runner refuses a `values.json` that still holds `<REPLACE:...>` text in a value it reads. `gateConfig` names the watched project, cluster and database a second time: use the same three as in `.env`. At each start the runner compares the ones both set and tells you when they differ; it still starts.

The runner's directory is `~/.mongodbot`. To keep it elsewhere, `export MONGODBOT_LOCAL_DIR=/your/directory` in every terminal that runs a `pnpm run local:*` command or the evals, and use that directory in the commands above.

## 6. Run

With the stack from step 4 running (`local:setup` creates the runner's indexes and prints `indexes ok in mongodbot`):

```bash
pnpm run local:setup
pnpm run local:start
```

`local:start` stays in the foreground and logs one line per event. A second `local:stack` or `local:start` on a machine where one runs is refused and changes nothing. In another terminal, print the chat page's address and open it in your browser:

```bash
cat "${MONGODBOT_LOCAL_DIR:-$HOME/.mongodbot}/chat-url"
```

The address carries a key that changes at every start; without it the page does not work. Anyone who has that address and can reach the port can chat as you and approve writes. On a remote host, run `ssh -N -L 8791:127.0.0.1:8791 <user>@<that host>` on your own computer and leave it running while you use the page; do not expose the port. Ask: *Is anything wrong with my cluster?* The answer takes a while: wait for it. If something fails instead, see [If something goes wrong](operating.md#if-something-goes-wrong). When the agent proposes a change, the page lists it as a card: press **Review** to read the whole change, then **Approve** (off until [every part has been on screen](approvals.md#reviewing-a-card)) or **Reject**. Nothing in Atlas changes before Approve.

The playground at <http://localhost:3000> talks to the agent without MongoDBot's chat, schedules or write approval.

## Stop

```bash
pnpm run local:stop
pnpm run local:stack:stop
```

Stop the runner first: with the sample services installed, the health check brings back a stack stopped while the runner is meant to run.

Your data is in the stack's Docker volumes. **Never run `docker compose down -v` or `docker rm -v` on the stack: they can delete the database.** `agentengine dev clean` [permanently deletes the local data](https://www.mongodb.com/docs/agentengine/build/run-local/), everything MongoDBot has recorded included. To do that on purpose, run it in `~/.local/share/mongodbot-stack/agents/mongodbot` after `pnpm run local:stack:stop`; this has not been tried.

After changing settings or code, [restart](operating.md#restarting). **Never run `docker restart` or `docker start` on a stack container:** a container started again mounts its folders as they are by then. The containers have no restart policy, so after a reboot run `local:stack` and `local:start` again, or install the [sample services](operating.md#running-as-services-and-the-weekly-update-optional-linux-with-systemd). If a message stops you, see [If something goes wrong](operating.md#if-something-goes-wrong).
