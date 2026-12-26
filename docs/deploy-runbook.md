# MongoDBot deploy runbook

> **Untested.** No step in this runbook has been run. The way to run MongoDBot that has been tried is local mode, described in the [README](../README.md). This runbook also depends on App Services tooling: the documentation of the `appservices` CLI (https://www.mongodb.com/docs/atlas/app-services/cli/) opens with "Atlas App Services has reached its end-of-life status and is no longer actively supported by MongoDB." Database triggers and Functions remain available. The deprecation page says the App Services Admin API and CLI are not deprecated, but that their endpoints and commands which rely on deprecated services are (https://www.mongodb.com/docs/app-services-deprecation/).

Status: written 2026-11-21 without contacting Atlas, App Services, Agent Engine or Telegram, and updated through 2026-12-02. Nothing in this file has been run. Every step that touches a cloud is the operator's to grant: logins, the dedicated project, keys, spend and the deploy itself.

How to read this file. Steps run in order. Each step says who runs it, what it costs, the exact command, how to tell it worked (Pass), and the doc or skill line it follows (Source). If a Pass condition is not met, stop. Do not argue past it and do not retry blindly: write down what you saw and report it.

Never paste a secret into a chat. That covers this Claude Code session, the Telegram chat with the bot, and any message to the agent. Never paste a Telegram bot token or an `ae_sa_sk_` secret (the Agent Engine invoker secret). The agent's input redactor does not cover them: its rules are private keys, MongoDB connection strings with passwords, `mdb_sa_sk_` and `sk-` keys (`@mongodb-js/atlas-agents-core` 0.2.0, the installed version: `dist/redactSecrets.js:97-100`, the four rules of `SECRET_RULES`, and `dist/inputGuard.js:57-59`, the comment that lists them), so a bot token or an `ae_sa_sk_` secret would reach the model and the logs as typed. (That is the agent's redactor. The log MongoDBot keeps of a failed stack start is a separate file that does mask these shapes, `mdb_sa_sk_` too; see [limits](limits.md#where-its-checks-stop).) Type secrets only at a hidden prompt in your own terminal. If one reached a chat, treat it as exposed: revoke the bot token with BotFather, or rotate the invoker key (the heading "Rotate the agent invoker key", in step 3.3).

Who runs what:
- "Operator" means the person installing MongoDBot and owning the accounts, in their own terminal. A step marked "own terminal" prints or reads a secret, so it must not run with the `!` prefix in a Claude Code session (anything printed lands in the conversation; the deploy-mongodb-agents skill in https://github.com/mongodb/agents, called "the deploy skill" below).
- "Team" means a helper, a person or a coding agent, may run the step only after the operator's own reply grants it and the logins work.

Doc status. The App Services and Agent Engine docs were read on 2026-11-21. Every App Services page carries this banner: "Atlas App Services has reached its end-of-life status and is no longer actively supported by MongoDB. Triggers remain available in the Atlas UI." Database triggers, Functions, the Admin API and the CLI are not deprecated (https://www.mongodb.com/docs/app-services-deprecation/, "Database triggers are not deprecated", "App Services Admin API and CLI"). Agent Engine is a Public Preview: "intended for evaluation and prototyping purposes only" (banner on every agentengine CLI page).

## Questions for the operator, before step 1

Each question has a recommended answer.

1. Do you grant the cloud work at all, and may the team follow this runbook while you are away? Recommended: grant it in your own words, one logged-in step at a time, and say whether the team may run steps overnight.
2. Which Atlas organization, and which new project is the dedicated MongoDBot project? Recommended: a new project in an organization you own, holding only MongoDBot. Moving a linked project to another organization later is not supported (atlas-setup.md "Moving an Atlas Project").
3. Which project and cluster does MongoDBot watch? Recommended: name one cluster in one project. It fills `<REPLACE:gateConfig.groupId>` and `<REPLACE:gateConfig.clusterName>`, and the Managed MCP configuration and the signal reader are both scoped to that project.
3a. Which database in that cluster does MongoDBot watch? Recommended: name one database, the one whose slow queries and metadata you want diagnosed. It fills `databaseName` in step 4.4a and `<REPLACE:gateConfig.databaseName>`. The agent's operation policy binds every database call to it, so an empty name leaves the agent with no database tools. The signal reader works at cluster level except for the daily slow-query detector, which keeps only the slow query log lines of this database (`gateConfig.databaseName`) and is skipped when it is unset.
4. Is a $30 billing alert enough as the spend control? Recommended: yes, with the plain warning that Atlas has no hard spend cap; the alert only warns and stops nothing. Atlas billing page, "Billing Quota Management": "Billing alerts notify a designated person when a bill has exceeded a USD (United States Dollars) limit".
5. What does "$30" measure? Recommended: a project-level alert can only watch the last daily amount billed ("Amount billed ($ / yesterday)"); the monthly total conditions apply to organizations only (alert-conditions, "Billing Alerts"). Choose the daily alert at a number you accept as one day's worst case, or the organization-level monthly "any single project" alert if the organization holds only MongoDBot.
6. Quiet hours window and time zone for unsolicited findings. Recommended: keep 22:00 to 07:00 in your own zone. The window is the built-in default; the zone is not: `timeZone` in `gateConfig` is `UTC` when unset, or `Asia/Jerusalem` (the one named zone the Node 10 Functions can follow, summer time included); for any other zone set `utcOffsetMinutes` (a fixed offset), and never both, which is refused as a config error. Use the same zone name in `MONGODBOT_TIME_ZONE` for the agent (step 4.4a).
7. Event-type allowlist for the gate. Recommended: leave it empty until P1 passes; the gate then skips event context. Choose the types afterwards.
8. Keep these invoke decisions? They are: the two OAuth client ids are plain Values while the three credentials are Secret-backed; invoke timeouts 30 s idle and 60 s absolute; all eight Functions private and run as system. Recommended: keep.
9. Keep these delivery decisions? They are: a finding older than 24 h is no longer sent; an `unavailable` result from an unsolicited run is sent like a finding; a send whose outcome is unknown is marked uncertain and never resent (you get at most one copy, possibly none). Recommended: keep.
10. Keep the rule that an OPERATOR-PROVIDED claim reaches you only in a chat reply and only when it quotes what you wrote? Recommended: keep.
11. Slow-query log lines for the watched database include query literal values, and they are allowed now (within the watched database only). Should they be refused? Recommended: allow, and refuse if the watched database holds personal data, because the literals can reach the model and Telegram.
12. Performance Advisor: the four default read-only operations are on for the watched cluster. Suggested indexes, drop-index and schema suggestions are cluster-wide in the MCP; slow-query logs still need namespaces in the watched database.
13. Keep these policy choices? `aggregate-db` is offered with a fixed shape: `$currentOp` returns only the operation id, type, namespace, seconds running, active state, lock wait and plan summary, `$queryStats` drops the client block, both stop at 100 rows, and only `$currentOp`, `$queryStats` or `$documents` may come first. Both need the clusterMonitor role on the MCP server's database user and an M10 or larger cluster; granting it is your act, and neither is proven on a live cluster. Organization and project lists are cut to the watched organization and project before the model reads them. Recommended: keep.
14. LICENSE. The repository root ships the Apache License 2.0. Files adapted from mongodb/agents keep their Apache-2.0 headers. Nothing to decide.
15. Which model key (Anthropic or Gemini, one is enough) and Voyage AI key do you provide, and who pays? Recommended: your own keys, set only by you in your own terminal (steps 4.2 and 4.3).
16. Which Telegram bot? Recommended: a new bot made for MongoDBot with BotFather (https://core.telegram.org/bots/features#botfather), private chat with you only.

## Overview of the order

1. Prerequisites and logins (the operator).
2. The dedicated Atlas project and cluster.
3. The four identities.
4. Agent Engine: secrets, the default deploy, the canary swap for P2.
5. The Atlas app: Secrets, deploy copy, `node_modules`, dry-run, push.
6. Indexes.
7. Spend alert.
8. Live probes P1 to P5.
9. Rollback.

Order matters in one place: the spend alert (step 7) must exist before the first billed resource is created in step 2.3, so do step 7 as soon as the project exists. The numbering follows the reading order the operator asked for.

Placeholders used below: `$REPO` is the root of your clone of this repository. `$DEPLOY` is a folder outside git (`$HOME/mongodbot-deploy`). Nothing in `$DEPLOY` is ever committed.

## 1. Prerequisites and logins (the operator)

### 1.1 Tools

- Who: the operator. Cost: none.
- Needs: `agentengine` CLI, Atlas CLI 1.58 or later, Node.js 24.22.3 or later (`$REPO/.nvmrc` says 26.15.1), pnpm, and the App Services CLI (`npm install -g atlas-app-services-cli`, binary `appservices`).
- Run: `agentengine status`, `atlas --version`, `node --version`, `pnpm --version`, `appservices --help`.
- Pass: each prints a version or help; `agentengine status` may say `not logged in`, which step 1.2 fixes.
- Source: the deploy skill (prerequisites and the status check). The package name and binary are from npm metadata; the CLI index lists `login`, `push`, `pull`, `secrets`, `apps` and `function` (https://www.mongodb.com/docs/atlas/app-services/cli/).

### 1.2 Agent Engine login

- Who: the operator. Cost: none. This is a browser login.
- Run: `! agentengine auth login`
- Pass: `agentengine auth status` reports a signed-in user (cli/agentengine_auth_login, "Browser OIDC is the default").
- Source: the deploy skill (login and init are interactive: the agent stops and asks the user to run them).

### 1.3 Atlas login

- Who: the operator. Cost: none.
- Run: `! atlas auth login`
- Pass: `atlas auth login` ends with a saved profile; `atlas projects list` shows your organization's projects.
- Source: https://www.mongodb.com/docs/atlas/cli/current/command/atlas-auth-login/ ("authenticate with MongoDB Atlas using User Account, Service Account, or API Key"); the deploy skill.
- Also, for the Managed MCP step (3.2), log in once more under the profile name the skill uses: `! atlas auth login -P mcp`.

### 1.4 App Services CLI login (API key, own terminal)

- Who: the operator, own terminal. Cost: none.
- Create the provisioning key first (identity 4 in step 3.4), then run: `appservices login --api-key "<public key>" --private-api-key "<private key>"`.
- Pass: `appservices whoami` names the key. Write access needs the Project Owner role on the dedicated project, and the key needs an API access list entry for your current IP (https://www.mongodb.com/docs/atlas/atlas-ui/triggers/ "Creating, modifying, or deleting a Trigger requires the `Project Owner` role").
- Source: https://www.mongodb.com/docs/atlas/app-services/cli/appservices-login/ (options `--api-key`, `--private-api-key`). The private key is on the command line, so use your own terminal and clear it from shell history afterwards.
- Why a key and not a browser login: the App Services CLI logs in with an Atlas programmatic API key only; service accounts are not accepted there (no page documents it).

### 1.5 An IP access list entry for the key

- Who: the operator. Cost: none.
- Run: `atlas accessLists create --currentIp --projectId <dedicated project id> --comment "mongodbot provisioning" --deleteAfter <ISO-8601 UTC date a few days out>`
- Pass: the command prints the new entry.
- Source: https://www.mongodb.com/docs/atlas/cli/current/command/atlas-accesslists-create/ (needs the Read Write role; `--deleteAfter` "ISO-8601-formatted UTC date after which Atlas removes the entry"). An organization-level IP list that blocks the key holds the rollout for the operator.

## 2. The dedicated Atlas project and cluster

### 2.1 Create the project

- Who: the operator. Cost: none for an empty project.
- Run: `atlas projects create mongodbot --orgId <org id> --output json`
- Pass: `Project '<Id>' created.` Keep the id: it is the dedicated project id.
- Source: https://www.mongodb.com/docs/atlas/cli/current/command/atlas-projects-create/. The Atlas UI works as well.

### 2.2 Create the spend alert now

Do step 7 here, before any billed resource exists.

### 2.3 Cluster, database user and Agent Engine link

- Who: the operator. Cost: BILLED. `agentengine atlas setup` creates a Flex cluster by default (`AGENTENGINE_ATLAS_CLUSTER_TIER` default `FLEX`, provider AWS, region `US_EAST_1`). Atlas Free clusters are not supported by Agent Engine (atlas-setup.md "Overview"). The price is not quoted here; read it on the Atlas pricing page before you say yes.
- Run, interactively and without `--yes`: `cd $REPO/agents/mongodbot` then `! agentengine init` then `agentengine atlas setup`.
- It walks you through: organization, project (pick the project from 2.1), cluster (pick or create), a database user, a Voyage AI API key, and it saves `MONGODB_URI` and `VOYAGE_API_KEY` as Agent Engine secrets, then adds the Agent Engine data plane IPs to the cluster's IP access list (atlas-setup.md "Interactive Flow", steps 1 to 7).
- Never pass `--yes` (it accepts billed Flex defaults and IP access list changes: cli/agentengine_deploy and the deploy skill).
- Pass: the final provisioning status lists the cluster, database user, Voyage key and secrets as done; `agentengine secret list` shows `MONGODB_URI` and `VOYAGE_API_KEY` (project scope). Record the cluster name: it fills `<REPLACE:dataSource.clusterName>`.
- Note: this step stores a service account profile in `~/.agentengine/atlas.json` on the operator's machine (atlas-setup.md "Atlas Auth Profile"). It is a local provisioning credential and never reaches the runtime.
- Source: Agent Engine docs `deploy/atlas-setup` (Overview, Interactive Flow, Automatic Setup) and `deploy/provision-secrets`.

### 2.4 Record the ids

- Who: the operator. Cost: none.
- Run: `agentengine project list` and `agentengine workspace list` from `$REPO/agents/mongodbot`.
- Record: the Agent Engine project id (fills `<REPLACE:invokeConfig.projectId>`) and the workspace id (fills `<REPLACE:invokeConfig.workspaceId>`). `.agentengine/state.json` also holds the workspace id (cli/agentengine_deploy).
- Pass: both ids are non-empty and the workspace belongs to the project from 2.1.

## 3. The four identities

Rule: provisioning keys never reach the runtime. Three identities exist at runtime; the fourth lives only on the operator's machine. I confirmed where each credential lives against the code and manifests on 2026-11-21, and re-read the manifest on 2026-11-23: `functions/gate.js`, `functions/deliver.js`, `functions/reconcile.js` and `functions/telegramPoll.js` read the Values; `agents/mongodbot/agent.yaml` (`sandboxes.agent.secrets`, `sandboxes.tool.secrets` and `mcp.servers.mongodb.auth`) names the MCP environment variables; a grep of `atlas-app/functions`, `atlas-app/lib`, `agents/mongodbot/src` and `packages/` for `appservices`, `private-api-key`, `privateApiKey`, `GROUP_OWNER` and `PROJECT_OWNER` found no file outside tests.

| # | Identity | Exact role | Scope | Why that role | Where the credential lives |
|---|---|---|---|---|---|
| 1 | Signal reader | Atlas service account, role `GROUP_READ_ONLY` (Project Read Only) | the watched project only | The three Atlas Admin API reads the gate makes list alerts, list events and read Performance Advisor suggested indexes. Each page lists the role requirement "Project Read Only". The role is view-only control plane metadata and cannot open the Data Explorer (user-roles reference, `GROUP_READ_ONLY`). | Values `atlasSignalClientId` (plain) and `atlasSignalClientSecret` (Secret-backed, Secret `APP_SECRET_ATLAS_SIGNAL_CLIENT_SECRET`); read by `gate`, `deliver` and `reconcile` |
| 2 | MCP data reader | Managed MCP configuration with role `GROUP_DATA_ACCESS_READ_ONLY` (Project Data Access Read Only) | the watched project | The agent reads telemetry and metadata through the hosted MCP server. Read-only is the default and the roles on the configuration are the hard limit on what the agent can do (the deploy skill). | Agent Engine secrets `ATLAS_MCP_CLIENT_ID` and `ATLAS_MCP_CLIENT_SECRET` (workspace scope), named in `agent.yaml` `sandboxes.agent.secrets`, `sandboxes.tool.secrets` and `mcp.servers.mongodb.auth`. Never in an Atlas Function. |
| 3 | Agent invoker | Agent Engine service account, role `PROJECT_OWNER` | the Agent Engine project that holds the MongoDBot workspace | `PROJECT_OWNER` is the only project role that can invoke an agent: "a service account with either [read-only] role can't invoke agents" (API keys and service accounts). | Values `agentEngineClientId` (plain) and `agentEngineClientSecret` (Secret-backed, Secret `APP_SECRET_AGENT_ENGINE_CLIENT_SECRET`); read by `gate`, `reconcile` and `telegramPoll` |
| 4 | Provisioner | Atlas programmatic API key, role `GROUP_OWNER` (Project Owner) | the dedicated project only | Creating or changing triggers and Functions needs Project Owner (https://www.mongodb.com/docs/atlas/atlas-ui/triggers/). | The operator's machine only: the `appservices` CLI profile. Never a Value, a Secret, an Agent Engine secret or a file in the repo. |

Credentials that reach the runtime with more than the minimum, flagged for the operator:
- Identity 3 is broader than "invoke". Agent Engine has no invoke-only role, so `PROJECT_OWNER` is the lowest that works. The docs say its token "work[s] on the project and organization management routes and on the agent invocation routes" (API keys and service accounts). It cannot manage service accounts (same page). Mitigations: keep the project for MongoDBot only, use a finite secret life (below), and rotate on a calendar.
- Identity 2 reaches every database in the watched project. Atlas cannot limit the token to specific databases yet; the agent's own policy limits it to the configured cluster and database, and that is a guardrail, not the hard boundary (the deploy skill).
- The eight Functions run as system and the data source gives them read and write on every database of the dedicated cluster (`functions/config.json`, `run_as_system: true`). The dedicated cluster should hold only `mongodbot` and the memory database.
- The Telegram bot token is also a runtime secret (Secret `APP_SECRET_TELEGRAM_BOT_TOKEN`, Value `telegramBotToken`). It is not one of the four identities. Anyone who holds it can read the bot's updates and send as the bot.

### 3.1 Signal reader (identity 1)

- Who: the operator, own terminal. Cost: none.
- Write `$DEPLOY/sa-signal.json`: `{"name": "mongodbot-signal-reader", "description": "MongoDBot gate reads alerts, events and Performance Advisor", "roles": ["GROUP_READ_ONLY"], "secretExpiresAfterHours": 2160}`
- Run: `atlas api serviceAccounts createGroupServiceAccount --groupId <watched project id> --file $DEPLOY/sa-signal.json -o json > $DEPLOY/sa-signal.out`
- Pass: the output holds a client id starting `mdb_sa_id_` and a client secret starting `mdb_sa_sk_`; the secret is shown once. The client id fills `<REPLACE:atlasSignalClientId>`; the secret goes into Secret `APP_SECRET_ATLAS_SIGNAL_CLIENT_SECRET` in step 5.1. Delete `$DEPLOY/sa-signal.out` afterwards.
- The command needs Project Owner on the watched project. The new service account is automatically added as an Organization Member of the organization (page text).
- Source: https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/operation/operation-creategroupserviceaccount and https://www.mongodb.com/docs/atlas/cli/current/command/atlas-api-serviceaccounts-creategroupserviceaccount/. Role names: https://www.mongodb.com/docs/atlas/reference/user-roles/ ("Project Roles"). Read roles: operations `listAlerts`, `listProjectEvents` and `listGroupProcessPerformanceAdvisorSuggestedIndexes`, each "Role requirements Project Read Only". The code reads these in `lib/gate/adminReader.js`.
- Rotation: the secret expires after 2160 hours (90 days). When it expires the gate reports lost visibility, and its notice says "replace it as the deploy runbook describes". Put the date in your calendar. To replace it: mint a new secret with `atlas api serviceAccounts createGroupSecret --groupId <watched project id> --clientId <mdb_sa_id_ client id> --file <request body>` (flags from `atlas api serviceAccounts createGroupSecret --help`; the request body is not verified here, so read the Admin API operation `createGroupServiceAccountSecret` first), then update the Secret as in "Rotate the agent invoker key" below, with `--secret APP_SECRET_ATLAS_SIGNAL_CLIENT_SECRET`.

### 3.2 MCP data reader (identity 2), the Managed MCP configuration

- Who: the operator. The deploy skill makes the user run `atlas auth login -P mcp`. Each of the two commands that grant access has its own confirmation (the deploy skill). Cost: none.
- Prepare the files outside git, from a clone of https://github.com/mongodb/agents: `cp agents/atlas-explorer/mcp-config.example.json $DEPLOY/mcp-config.json` and `cp agents/atlas-explorer/mcp-secret-metadata.json $DEPLOY/`.
- Edit `$DEPLOY/mcp-config.json`: set `mcpConfigName` to `mongodbot-watch`; keep `"roles": ["GROUP_DATA_ACCESS_READ_ONLY"]`; delete the `YOUR_LOCAL_PUBLIC_IP` entry (never leave a developer IP on a deployed configuration); keep the two Agent Engine egress IPs after checking them against https://www.mongodb.com/docs/agentengine/network-egress/ (on 2026-12-04 that page listed four addresses for destinations outside Atlas; which of them Managed MCP calls come from is not stated).
- Confirm no placeholder is left, this must print nothing: `grep -nE 'YOUR_LOCAL_PUBLIC_IP|\{environment\}|AGENT_ENGINE_IP' $DEPLOY/mcp-config.json`
- Confirmation gate: show the operator the final file. Say in one line what it grants: the watched project id, the role `GROUP_DATA_ACCESS_READ_ONLY`, and every IP in `ipAccessList`. Wait for a yes.
- Create it once: `export GROUP_ID="<watched project id>"` then the `atlas api remoteMcpConfigurations createGroupMcpConfig --groupId "$GROUP_ID" --file $DEPLOY/mcp-config.json -P mcp -o '{{.mcpConfigId}} {{.clientId}}'` command exactly as written in the deploy skill. Do not run it twice; if the ids come back empty, look the configuration up with `listGroupMcpConfigs` (the deploy skill) before any retry.
- Mint the secret, the operator in own terminal: the deploy skill's `createGroupMcpSecret` command writes the secret to a private temp file; `secretExpiresAfterHours` in `mcp-secret-metadata.json` is 8760 (one year). The operator opens the file himself, puts the `secret` field into `ATLAS_MCP_CLIENT_SECRET` and the `clientId` into `ATLAS_MCP_CLIENT_ID` in step 4.4, then deletes the file (the deploy skill).
- Pass: `mcpConfigId` and `clientId` are printed (client id starts `mdb_sa_id_`); the secret starts `mdb_sa_sk_`.
- Needs the Project Owner role on the watched project (operation `createGroupMcpConfig`, "Role requirements Project Owner").
- Source: the deploy skill and the example files in `agents/atlas-explorer/` of https://github.com/mongodb/agents. This repository's root `.gitignore` does not list `mcp-config.json`; keep the files in `$DEPLOY`, as above.

### 3.3 Agent invoker (identity 3)

- Who: the operator, own terminal, signed in with `agentengine auth login` (a service account token cannot manage service accounts: API keys and service accounts). Cost: none.
- Run: `agentengine service-account create mongodbot-invoker --project-id <Agent Engine project id> --role PROJECT_OWNER --description "MongoDBot Functions invoke the agent" --secret-expires-in 2160h --json > $DEPLOY/sa-invoker.out`
- Pass: the output holds `client_id` starting `ae_sa_id_` and `client_secret` starting `ae_sa_sk_`; the secret is shown once. The id fills `<REPLACE:agentEngineClientId>`; the secret goes into Secret `APP_SECRET_AGENT_ENGINE_CLIENT_SECRET` in step 5.1. Delete the file afterwards.
- Rotate: see "Rotate the agent invoker key" at the end of this step. To cut access at once instead: `agentengine service-account delete <client-id>` (it cannot be undone: "No command reactivates an account").
- The IP access list for this account is left unrestricted, because the egress addresses of Atlas Functions are not documented in the pages I read. Add `--ip-access-list` only if you learn them.
- Source: Agent Engine docs "API keys and service accounts" and `cli/agentengine_service-account_create`. `P1` decides whether the role works in practice.

#### Rotate the agent invoker key

Do this when MongoDBot sends either of these notices, or before the secret's 90 days (2160 h) end.
- A wake was refused: "<alert line> MongoDBot could not start a diagnosis: the agent invoker key was refused by Agent Engine. It has probably expired or been rotated. Replace it using the rotation step in the deploy runbook; until then MongoDBot cannot diagnose new alerts. It will not retry this alert. Look at it in Atlas."
- A chat message was refused: "Your message did not reach MongoDBot's agent: the agent invoker key was refused by Agent Engine. Replace it using the rotation step in the deploy runbook, then send your message again. It was not answered and will not be retried."

- Who: the operator, own terminal, signed in as himself with `agentengine auth login` (a service account token cannot manage service accounts). Cost: none.
- Run: `agentengine service-account rotate <client-id> --project-id <Agent Engine project id> --secret-expires-in 2160h --json > $DEPLOY/sa-invoker-rotated.out`. The client id is the `ae_sa_id_` value in `agentEngineClientId` (flags from `agentengine service-account rotate --help`).
- The output holds the new `ae_sa_sk_` secret, shown once. The old secret keeps working for up to 7 days or until it expires, unless you rotate twice, which ends it at once. If the account was deleted, rotate cannot help ("No command reactivates an account"): create a new one with the command above, then also put the new `ae_sa_id_` client id into the `agentEngineClientId` Value (steps 5.3 and 5.4).
- Put the new secret into the Secret: `read -rs VALUE` then `appservices secrets update --app <app name or id> --project <dedicated project id> --secret APP_SECRET_AGENT_ENGINE_CLIENT_SECRET --value "$VALUE"` (options `-a`, `--project`, `-s/--secret`, `-v/--value`; https://www.mongodb.com/docs/atlas/app-services/cli/appservices-secrets-update.md). The value is on the command line, so use your own terminal. Then delete `$DEPLOY/sa-invoker-rotated.out` and unset `VALUE`. Never paste the secret into a chat.
- Pass: `appservices secrets list --app <app> --project <project id>` still lists the name; after the next gate tick, or after you send the bot a message, the "invoker key was refused" notice does not come again. The alert that was refused is not retried (the notice says so); look at it in Atlas.
- Source: cli/agentengine_service-account_rotate; the appservices page above; the notices are in `lib/gate/gateCore.js` and `lib/poll/pollCore.js`.

### 3.4 Provisioner (identity 4)

- Who: the operator, in the Atlas UI or with the Atlas CLI. Cost: none.
- Write `$DEPLOY/key.json`: `{"desc": "mongodbot provisioning", "roles": ["GROUP_OWNER"]}` then run `atlas api programmaticApiKeys createGroupApiKey --groupId <dedicated project id> --file $DEPLOY/key.json -o json > $DEPLOY/key.out`.
- Pass: the output holds a public key and a private key; the private key is shown once. Use them in step 1.4, then delete `$DEPLOY/key.out`. Keep them only in the `appservices` profile.
- Needs the Project Access Manager role to create it (operation `createGroupApiKey`, "Role requirements Project Access Manager"). Project Owner (UI name) is `GROUP_OWNER` in the API (user-roles reference).
- After the rollout, delete this key in the Atlas UI (Project, Access Manager, API Keys) or leave it only if the operator wants to redeploy.
- Source: https://www.mongodb.com/docs/atlas/cli/current/command/atlas-api-programmaticapikeys-creategroupapikey/ and https://www.mongodb.com/docs/api/doc/atlas-admin-api-v2/operation/operation-creategroupapikey.

## 4. Agent Engine: secrets, deploy, and the canary swap

Run `agentengine` from `$REPO/agents/mongodbot`, or from `$REPO` with `--workspace mongodbot` (the deploy skill).

### 4.1 Look at what is declared

- Who: the operator or Team. Cost: none.
- Run: `grep -n -A8 sandboxes agent.yaml`
- Pass: each sandbox lists its secrets by name and its tools: `sandboxes.agent.secrets` is `ANTHROPIC_API_KEY`, `ATLAS_MCP_CLIENT_ID`, `ATLAS_MCP_CLIENT_SECRET`, `GEMINI_API_KEY`, `MONGODBOT_MODEL`, `MONGODBOT_BACKUP_MODEL`, `MONGODB_DATABASE`, `MONID_API_KEY`, `MONGODBOT_PROJECT_ID`, `MONGODBOT_CLUSTER_NAME`, `MONGODBOT_DATABASE_NAME`, `MONGODBOT_OWNER_NAME`, `MONGODBOT_TIME_ZONE`, `MONGODBOT_TIME_ZONE_LABEL` and `sandboxes.tool.secrets` is `ANTHROPIC_API_KEY`, `ATLAS_MCP_CLIENT_ID`, `ATLAS_MCP_CLIENT_SECRET`, `GEMINI_API_KEY`, `MONGODBOT_MODEL`, `MONGODBOT_BACKUP_MODEL` (`agent.yaml`), and `sandboxes.tool.tools` lists `invoke_llm`, `search_knowledge`, `list_knowledge_sources` and `mongodb__*`. Secret names must match the sandbox lists (the deploy skill). The `secrets` and `tools` selectors are inert at runtime today: only the network policy is enforced (observed in the platform on 2026-11-23; the public docs describe both as operative), so the security posture here is the per-sandbox egress only. `MONGODB_URI` is injected, and `VOYAGE_API_KEY` is a project secret read by the memory server (a separate service), so neither is listed. The manifest also turns on `durable_workflow` and `guardrails` (`agent.yaml` `features`) and declares `scaling` (the last block of `agent.yaml`: `replicas: 2`, agent and tool idle TTL 1800 s). The TTLs equal the 30 idle minutes after which the poll ends a chat conversation, so a chat paused for less keeps its tool sandbox and, with it, the deep agent's working files (`main.ts` builds the deep agent's file backend on `AgentEngineToolSandboxBackend`). The idle TTLs apply project-wide (Agent Engine docs, agent.yaml reference). A watch run releases its session at the end of its turn (an `alert_delta` or `findings_delta` invoke requests `finishSession` once, at the start of the turn), and so does the last turn of a chat conversation; what still holds sandboxes is under "Chat conversations and the sandbox pool" below. The `replicas: 2` is a spend decision the operator re-confirms at deploy review.

#### Chat conversations and the sandbox pool

- A chat conversation ends when the previous turn ended more than `chatIdleMinutes` (default 30) ago, after a successful `chatMaxTurns`-th turn (default 40), or when the owner sends `/new` (the exact text, typed, not forwarded and not through a bot; the poll answers "Started a new conversation." and starts no run). A failed-uncertain or timed-out turn ends it too. The next message starts a new session. It carries a recap of the last 3 answered exchanges, except after `/new`. Both settings are optional keys of the `pollConfig` Value.
- The last turn of a conversation asks the platform to finish its session. No documented way finishes an idle session, so both idle TTLs are 1800 s. Keep `chatIdleMinutes` and the TTLs in step.
- Known limit, on a deployed project with `replicas: 2`. Each session reserves one agent and one tool sandbox, and with every sandbox reserved a new invoke fails with `pool full`. `/new` leaves the old session holding its sandboxes for up to 30 minutes, and a watch run in that window can find the pool full. A second `/new` within 30 minutes followed by a message needs one more reservation, so the owner's own message can be refused as pool full. The poll then sends a notice that asks for the message again (the docs give no HTTP status for pool full, so which of its failure notices appears is unverified), and sending it again can keep failing until an idle TTL ends. A turn that fails or suspends also keeps its sandboxes until the idle TTL. Raising `replicas` costs money and is the operator's call.
- An eval run: add `"chatMaxTurns": 1` to `pollConfig`, so every turn finishes its session even if replicas are enforced; run `node evals/run.mjs --traces` (it sends `/new` before each scenario; `--traces` reads the local stack's trace store through Docker, and without it a tool check that cannot be observed is skipped, so the run ends partial with exit code 1); then remove the key. The local runner reads `pollConfig` from `values.json` once, at start, so after each of the two edits restart mongodbot-runner (`systemctl --user restart mongodbot-runner`). Long-term memory can still carry across scenarios.
- Source: Agent Engine docs `deploy/invoke-agent` ("Pool-Full Errors" and "Mark a Session Finished from Your Agent"); `lib/poll/pollCore.js`.

### 4.2 The model key

- Who: the operator, own terminal. Cost: Anthropic or Google API usage per run. The unsolicited gate runs are capped at 24 a day (`gateConfig.dailyBudget`); chat turns are not.
- Rule: one model key is enough (deploy/provision-secrets: "You must set at least one of these values"). Set `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY` instead; the agent then starts on `google/gemini-4-hydrogen` and the proposal check asks Gemini alone.
- Run: `agentengine secret set ANTHROPIC_API_KEY` (or `agentengine secret set GEMINI_API_KEY`) and type the value at the hidden prompt.
- Pass: `agentengine secret list` shows that name at project scope.
- The model settings, also declared as secrets: run `agentengine secret set MONGODBOT_MODEL`, `agentengine secret set MONGODBOT_BACKUP_MODEL`, and the key you did not set above, typing `none` for each you do not use. What each takes is in [configuration](configuration.md#the-two-model-keys). `none` is not a key: the agent and the Sentinel read it as not set.
- Memory extraction follows `project-config.yaml`, not these secrets: with only a Gemini key, step 4.3a needs the Gemini block from [configuration](configuration.md#memory-extraction-on-gemini) before `agentengine memory configure`.
- Source: cli/agentengine_secret_set ("Omit the value for a hidden prompt"); [deploy/provision-secrets](https://www.mongodb.com/docs/agentengine/deploy/provision-secrets/), read 2026-12-16: "You must set at least one of these values"; the deploy skill.

### 4.3 VOYAGE_API_KEY on every deploy

- Who: the operator, own terminal. Cost: Voyage AI usage; not quoted here.
- Rule: the Voyage key is a project secret and must be present before every TypeScript deploy, memory on or off. The docs say it "is also required for all TypeScript agent deployments" (deploy/provision-secrets), and the memory server reads project-level secrets only (the agent-engine-troubleshoot-deploy skill). Before each of the three deploys in 4.6, 4.7 and 4.9, run `agentengine secret list`. If `VOYAGE_API_KEY` is missing, set it: `agentengine secret set VOYAGE_API_KEY` (project scope is the default; add no `--workspace-scope`).
- Pass: `agentengine secret list` (no `--workspace-scope`) lists `VOYAGE_API_KEY`.
- Local runs: put the key in the agent's `.env`. An Atlas model API key (it begins `al-`) also needs `VOYAGE_URL=https://ai.mongodb.com/v1` (https://www.mongodb.com/docs/api/doc/atlas-embedding-and-reranking-api; the Agent Engine memory pages do not mention `VOYAGE_URL`, checked 2026-12-03, so confirm it again after an upgrade). With an empty `VOYAGE_API_KEY` the stack starts but long-term memory does not work (memory search answers an error, nothing is stored or extracted; shown 2026-12-06, see [limits](limits.md#where-its-checks-stop)); the platform's run-local page calls the key "Required for generating memory embeddings".
- Turning memory on for an install that already has conversations: the memory server then extracts every stored turn idle for 3 minutes, test traffic included. To start clean, dump the memory database and mark the existing `memory_short_term` documents `promoted: true` before the restart.
- Note: step 2.3 sets it too. Do not skip the check on the later deploys.
- The key is not declared in either manifest's `sandboxes.*.secrets`; that is correct, because the memory server reads project-level secrets, not sandbox secrets. The memory settings live in `project-config.yaml`: `extraction_llm.api_key_secret` is `ANTHROPIC_API_KEY` (it is `GEMINI_API_KEY` in the Gemini block when the only key is a Gemini one) and `extraction.enabled` is `semantic` and `episodic`; the other types stay off (`project-config.yaml`, which says why).

### 4.3a Memory: configure, apply and check

- Who: the operator, own terminal, or Team after the operator's grant. Cost: the memory server and its Search and Vector Search indexes use the linked cluster, and the Voyage and Anthropic usage already named applies. Agent Engine also bills memory: "$0.25 per 1000 long-term memory docs stored" and "$0.50 per 1000 memory docs retrieved", public preview pricing "subject to change" (https://www.mongodb.com/products/platform/atlas-agent-engine, read 2026-12-05). What it extracts from scheduled runs is stored and never read, and billed all the same.
- Before: the linked cluster is Atlas Flex or higher, "Atlas Flex is the lowest cluster tier that can support the memory service", and it must be able to create the Search and Vector Search indexes, or the deploy stops at `Memory: waiting` and may time out with `Error: context deadline exceeded` (add-features/memory). `VOYAGE_API_KEY` is set (step 4.3). With only a Gemini key, replace `memory.extraction_llm` in `project-config.yaml` with the Gemini block in [configuration](configuration.md#memory-extraction-on-gemini) now: the shipped block names `ANTHROPIC_API_KEY`, which holds the `none` you typed in step 4.2. Left as shipped, extraction sends that word as its key and fails.
- Run, from `$REPO/agents/mongodbot` (the directory with `project-config.yaml`): `agentengine memory configure`, then `agentengine deploy` in step 4.6, which syncs the pending configuration and provisions the memory server (add-features/memory). To change the memory settings later without a redeploy: edit `project-config.yaml`, run `agentengine memory configure`, then `agentengine memory apply`, which restarts the memory server so it reads the new configuration (add-features/memory).
- Check: `agentengine memory status` (read-only) prints a `state:` line that reads `ready` once the memory server has started; run it again until it does (cli/agentengine_memory_status). Also `agentengine memory apply` is the only restart: do not use it as a first step.
- Pass: `state: ready` after the deploy of step 4.6 and after any later `memory apply`. The docs note that a future release removes `agentengine memory configure` in favour of the UI (add-features/memory); if the command is gone, set the same `memory:` block in the UI and say so in the report.
- Source: add-features/memory; cli/agentengine_memory_status; `project-config.yaml`.

### 4.4 The MCP secrets and the findings database name

- Who: the operator, own terminal. Cost: none.
- Run: `agentengine secret set ATLAS_MCP_CLIENT_ID --workspace-scope` and `agentengine secret set ATLAS_MCP_CLIENT_SECRET --workspace-scope` (values from step 3.2).
- Pass: `agentengine secret list --workspace-scope` lists both. The docs do not say which scope wins when both exist, so check both lists (the deploy skill).
- Run `agentengine secret set MONID_API_KEY --workspace-scope` with the key from app.monid.ai (Access, API keys), or with `none` if you do not use Monid. The `web_search` tool sends the key as a bearer header to `api.monid.ai`; with it unset or `none`, web search answers "not configured" and everything else works.
- Also run `agentengine secret set MONGODB_DATABASE --workspace-scope` and type `mongodbot` at the hidden prompt. It is the database name the chat findings tools (`list_findings`, `acknowledge_finding`, `snooze_finding`) and `deployment_facts`, the fact sheet every chat and watch run opens with, open on the `MONGODB_URI` cluster, and it must name the database the Atlas Functions write the findings to, `mongodbot` on the dedicated cluster (step 5). It is a name, not a credential, but the manifest declares it under `sandboxes.agent.secrets` because the contract has no plain environment field (`agentManifest.test.ts`). With it unset every findings tool call refuses (`findingsTools.ts`: "Findings are unavailable") and every run's fact sheet answers `ok:false`, so do not skip it. Pass: `agentengine secret list --workspace-scope` lists `MONGODB_DATABASE` as well.
- Source: the deploy skill.

### 4.4a Set the watched target, the owner and the time zone

- Who: the operator, own terminal, or Team after the operator's grant. Cost: none. Do this before step 4.6: the secrets are read when the agent starts, and a deploy before them leaves the agent with no database tools.
- Why: the operation policy binds every MCP call to `watchedTarget` and the model never supplies it. Nothing in the repository names an install: the shipped `agents/mongodbot/src/agent_mongodbot/config.ts` reads six environment names and leaves the target empty, and then "no MCP tool is exposed or callable" (`config.ts`, header comment). Agent Engine injects only secret env vars, so the install's values are set as secrets of the same names (the manifest lists them under `sandboxes.agent.secrets`, as it does `MONGODB_DATABASE`). Locally the same names go in `agents/mongodbot/.env`; the local runner takes its write limits from `gateConfig` in its own `values.json`. Without them, following steps 1 to 9 ends with an agent that has no database tools.
- Run, each at a hidden prompt in your own terminal, project scope unless step 4.4 told you otherwise (these are names, not credentials): `agentengine secret set MONGODBOT_PROJECT_ID` (24 hex characters; the value of `<REPLACE:gateConfig.groupId>`), `agentengine secret set MONGODBOT_CLUSTER_NAME` (the value of `<REPLACE:gateConfig.clusterName>`), `agentengine secret set MONGODBOT_DATABASE_NAME` (the database from question 3a), `agentengine secret set MONGODBOT_OWNER_NAME` (how the agent names you; unset reads "the owner"), `agentengine secret set MONGODBOT_TIME_ZONE` (an IANA zone such as `Europe/Paris`; unset reads `UTC`) and `agentengine secret set MONGODBOT_TIME_ZONE_LABEL` (what a time stamp calls the zone, such as `Paris time`; unset or `none` uses the zone name).
- Atlas app side, in the filled `gateConfig` value (step 5.3): `groupId`, `clusterName` and `databaseName` as before, plus the zone for quiet hours and every time a Function writes: `timeZone` is `UTC` (the default) or `Asia/Jerusalem`, and any other zone is `utcOffsetMinutes` (a fixed offset in minutes; never both, which is refused as a config error). `timeZoneLabel` is optional text for the stamps. The Functions run on Node 10 without `Intl`, so a named zone beyond those two cannot follow summer time there: change `utcOffsetMinutes` twice a year, or accept the hour's drift. Scheduled triggers run on UTC, so `brief` and `advisor` fire every quarter hour and each Function's own window decides which firing runs.
- Save this checker as `$DEPLOY/check-target.js` (it reads environment names and a file and prints; it writes nothing and calls nothing). Export the three target names in your shell first, then run it:

```js
const fs = require("fs");
const env = process.env;
const t = { projectId: env.MONGODBOT_PROJECT_ID || "", clusterName: env.MONGODBOT_CLUSTER_NAME || "", databaseName: env.MONGODBOT_DATABASE_NAME || "" };
const gateFile = process.argv.slice(2).find((file) => file.endsWith(".json"));
const gate = gateFile ? JSON.parse(fs.readFileSync(gateFile, "utf8")).value : null;
const problems = [];
if (!/^[0-9a-f]{24}$/.test(t.projectId)) problems.push("MONGODBOT_PROJECT_ID is not 24 hex characters");
if (!t.clusterName) problems.push("MONGODBOT_CLUSTER_NAME is empty");
if (!t.databaseName) problems.push("MONGODBOT_DATABASE_NAME is empty");
if (gate && t.projectId !== gate.groupId) problems.push("projectId differs from gateConfig groupId");
if (gate && t.clusterName !== gate.clusterName) problems.push("clusterName differs from gateConfig clusterName");
if (gate && gate.databaseName && t.databaseName !== gate.databaseName) problems.push("databaseName differs from gateConfig databaseName");
console.log((problems.length ? "FAIL " : "OK   ") + "watchedTarget projectId=" + t.projectId + " clusterName=" + t.clusterName + " databaseName=" + t.databaseName + (problems.length ? "  <- " + problems.join("; ") : ""));
process.exit(problems.length ? 1 : 0);
```

- Run: `MONGODBOT_PROJECT_ID=<id> MONGODBOT_CLUSTER_NAME=<cluster> MONGODBOT_DATABASE_NAME=<database> node $DEPLOY/check-target.js`
- Pass: one `OK` line with your three values, exit 0. Any `FAIL` line says what is wrong; fix the value and run it again. The same run with `$DEPLOY/app/values/gateConfig.json` as an argument is the agreement check with the Atlas app's `gateConfig`, done in step 5.3.
- Source: `agents/mongodbot/src/agent_mongodbot/config.ts` (`readMongoDBotConfig`); `packages/mongodbot-agent/src/agentConfig.ts` (`WatchedTargetConfig`); `values/gateConfig.json` (`groupId`, `clusterName`); the agent contract reference ("Agent Engine injects only secret env vars"). The checker is exercised in a disposable directory by `atlas-app/lib/layout/runbook.test.js`.

### 4.5 Check the code before deploying

- Who: Team, after the operator's grant, or the operator. Cost: none.
- Run, in `$REPO/agents/mongodbot`: `pnpm install`, `pnpm test`, `pnpm test:gate`, `pnpm typecheck`, `pnpm build`, `agentengine agent validate`, then `git diff agent.yaml` (the repository has no commits yet, so this may print nothing; compare against `$REPO/agents/mongodbot/agent.yaml` as you last accepted it).
- Pass: every command exits 0. `agentengine agent validate` checks `agent.yaml` only. `pnpm test` runs the unit suite only and starts no Docker: the checkpoint gate (`src/agent_mongodbot/checkpointIntegrity.test.ts`) is a real-service test and runs on its own as `pnpm test:gate`, which needs Docker and fails with its reason when Docker is unavailable or the saver's sensitivity is not demonstrated, instead of skipping; it prints a `checkpoint-verdict` line and fails on anything but `verdict=keep`.
- Egress note. Both manifests declare one network policy per sandbox and no top-level `network` block: `sandboxes.agent.network` and `sandboxes.tool.network` each set `egress_mode: allow_list` with their destinations (`agent.yaml`; both allow `cloud.mongodb.com` and `mcp.mongodb.com`, `agent` also allows `www.mongodb.com` and `api.monid.ai`, and `tool` also allows `api.anthropic.com` and `knowledge.mongodb.com`). The current docs say: "Before your first deploy, declare an egress policy in the file by setting `network.egress_mode` for your sandboxes. For an `allow_list`, also declare the destinations in `network.egress`. Deploy is refused if the file does not declare an egress policy." (network-egress). They also say "If you omit `egress_mode`, a sandbox that lists destinations automatically uses `allow_list`." and that a top-level `network` block is the older form. The installed CLI 0.1.128 accepts this shape: `agentengine agent validate` printed `✓ agent.yaml valid (egress rules: 6, atlas clusters: 0, artifact repositories: 0)` on 2026-12-06, and the CLI's own refusal text reads "agent.yaml has no network egress policy. Add network.egress_mode (deny_all, allow_list, or allow_all), destinations under network.egress, or sandbox network egress before deploying." (binary strings). A `network.egress` list inside a sandbox block is still the field name. Whether the hosted deploy accepts it is untested.
- If deploy refuses because of egress: stop and report the refusal text; never add `--yes`. Both manifests already declare `egress_mode: allow_list` per sandbox, so there is no smaller local fix to try: whether the hosted deploy accepts sandbox-level egress is open, and the docs call a top-level `network` block the older form (network-egress). Moving to it is a manifest change the operator decides, in both manifests, which are identical today, followed by `agentengine agent validate` on both and steps 4.5 and 4.6 again.
- Source: the deploy skill; Agent Engine docs `network-egress`.

### 4.5a Guardrails and policy, before the first deploy

- Who: the operator, in the Agent Engine UI (or the REST API the docs name), or Team after the operator's grant. Cost: none.
- Why: `features.guardrails: true` in both manifests only turns the content-control flag on (`agent.yaml`, comment above it); it creates no rule. The rules and the Policy Engine limits are project settings, not code, so a deployed project has none until they are set. Guardrails "control the content that passes into and out of a model", the Policy Engine "controls the actions an agent can take" (manage/governance/guardrails and policy-engine). Today the only guardrail type is `output_validation`: regular expressions in `config.match_patterns`, an action of `block`, `modify`, `log_only` or `require_review`, and a stage filter of `llm_input`, `llm_output` or both (manage/governance/guardrails). A regular expression does not catch prompt injection; the in-code `inputGuard` (mode `enforce`, `config.ts`) and the operation policy do that, so a guardrail here is an extra net and not a substitute.
- Checklist, tick each or write down why it is skipped:
  1. Guardrail on `llm_output`, action `log_only` first: patterns for connection strings with passwords and `mdb_sa_sk_`, `ae_sa_sk_` and `sk-` keys. Raise to `block` once a week of logs shows no false hit.
  2. Policy `AUTHORIZED_TOOLS`: the tool names the sandboxes list (`agent.yaml` `sandboxes.tool.tools`) and the local tools the agent registers, and nothing else. An entry matches a tool name or a catalog id (policy-engine.md, "Tool and Catalog Matching").
  3. Policy `AUTHORIZED_MODELS`: the one model in `config.ts` (`llm.model`).
  4. Execution budgets sized to one watch run and one chat turn: `MAX_TOOL_CALLS_PER_EXECUTION`, `MAX_LLM_CALLS_PER_EXECUTION` and `MAX_EXECUTION_DURATION_MS`. `MAX_TOKENS_PER_SESSION` counts every execution of a session, so size it to a whole chat conversation of up to `chatMaxTurns` turns (default 40). A project policy must be at least as restrictive as the organization's (policy-engine.md, "Policy Scope and Inheritance"). A cap that is too tight halts a run with a policy denial, so set it after P1 shows a normal run's counts.
- Pass: the UI lists the guardrail and each policy as active, or this step names the ones skipped and why. Source: manage/governance/guardrails, manage/governance/policy-engine.

### 4.6 Build and deploy the default manifest

- Who: the operator, or Team after the operator's grant (the grant covers one `agentengine deploy`; ask again before every redeploy: the deploy skill). Cost: BILLED for the running agent: "$0.04 per 1000 seconds per vCPU", public preview pricing "subject to change" (https://www.mongodb.com/products/platform/atlas-agent-engine, read 2026-12-05). Whether an idle reserved sandbox is billed is not established.
- First: `agentengine secret list` and confirm `VOYAGE_API_KEY` (step 4.3).
- Run: `agentengine build` then `agentengine deploy` then `agentengine status --verbose`.
- Never `--yes`, never `--auto`, never `-f` (the deploy skill). `deploy` does not build implicitly: "deploy never starts a build on its own. A workspace with no successful image fails with the command to run: 'agentengine deploy --build'." (`agentengine deploy --help`, CLI 0.1.128, read 2026-12-06). So run `agentengine build` first, or use `agentengine deploy --build` (single-agent only: it rejects `--build-id`, `--version`, `--no-wait`, `--workspace` and `--all`). `--auto` is the deprecated alias for `--build`.
- Build check. Run the build as `agentengine build --json` (option "Output build result as JSON", cli/agentengine_build) and keep its output. The build-status response documents two fields: `lockfile_mode` ("whether the Atlas Agent Engine honored a committed lock file") and `executor_type` (`vm` or `container`); the docs say a `vm` build "always re-resolve[s] dependencies, regardless of a committed lock file" (deploy/ci-cd). Pass: the build reaches `succeeded`, and the JSON reports `lockfile_mode` and `executor_type`; write both down. Whether the CLI's `--json` output carries them is unverified (the CLI page does not list the fields; the REST build status does). The lock-file text in those docs names `uv.lock`, a Python file. `agents/mongodbot` commits a `package-lock.json`, which the CLI's dev image installs with `npm ci` (CLI 0.1.128 Dockerfile template); what a platform build reports for it is unverified, so do not treat `re-resolved` or no value as a failure. After changing a dependency, run `npm install --package-lock-only --ignore-scripts --min-release-age=1` in `agents/mongodbot` and commit the lockfile; `pnpm test` fails while it is behind `package.json`. Install scripts stay on in the image: the Dockerfile template runs `npm ci` without `--ignore-scripts` and copies no `.npmrc`.
- Deployed `deepagents` must be 1.17.3 (the band moves only as one unit with the Agent Engine CLI, whose base image carries the SDK that runs: CLI 0.1.128 carries SDK 0.11.17, so update the CLI before building with SDK 0.11.19, released 2026-12-15: the local runtime images of CLI 0.1.130 carry it (read 2026-12-16), and which image a cloud build uses is unverified; the 2026-12-02 durable chat failures were SDK 0.11.16 in the image of the CLI release before 0.1.128, under the newer band). No `agentengine` command documented in the CLI pages shows the resolved npm dependency versions of a build (of the CLI pages only the local `dev restart` page mentions dependencies; the build, build list and build logs pages were read). The smallest checks the operator can make: before the build, `grep -n '"deepagents"' package.json` prints `"deepagents": "1.17.3"`; after it, `agentengine build logs <build_id> 2>&1 | cat -v` (the build id comes from `agentengine build list`) and search the output for `deepagents`. Whether the build log prints resolved versions is unverified. If no version appears, record `deepagents` 1.17.3 as pinned in `package.json` and untested in the deployed image. Do not claim it. The `overrides` block in `agents/mongodbot/package.json` and `pnpm-workspace.yaml` pins the whole band — `@langchain/langgraph` 1.8.1, `@langchain/core` 1.5.5, `langchain` 1.6.12, `@langchain/anthropic` 1.6.9, `zod` 4.6.7, `@mongodb-js/mcp-tools-assistant` 3.6.0 (the agent builds the two knowledge tools with its own `metrics` stub, `agents/mongodbot/src/agent_mongodbot/knowledgeTools.ts`, because `@mongodb-js/atlas-agents-core` does not supply one) — and `pnpm-lock.yaml` records it, so a lock-file-aware install cannot drift; whether the image build honors that is the unverified part. Upgrade note: on any dependency upgrade, run `pnpm test:gate` (step 4.5) before deploying. It is the tripwire for this band: an upgrade of `@langchain/langgraph` or `deepagents` into the range where `taskPath` no longer reaches the MongoDB saver turns the verdict away from `keep`, and the gate fails instead of shipping the regression silently.
- Pass: `agentengine status --verbose` says `ready`. A one-line smoke test: `agentengine invoke "Say hello and list the tool names you can call."` returns text. If `status` is not `ready` or `invoke` fails, follow the deploy skill's `references/troubleshooting.md`: redeploy at most once per distinct cause and never on a fast failure. Stop and report.
- Source: the deploy skill; cli/agentengine_deploy.

### 4.7 The canary deploy for P2 (swap in, swap back)

Note: `agent.yaml` and `agent.canary.yaml` are identical, with `memory: true`. The canary swap below is therefore a no-op; it is kept because `deploy` takes no manifest path.

Why: `agentengine deploy` takes no manifest-path option (`agentengine deploy --help`), so a canary manifest cannot be deployed under its own name; the swap is done by copying `agent.canary.yaml` over `agent.yaml`. Both files are identical — `features.memory`, `durable_workflow` and `guardrails` are `true` in both (`agent.yaml` `features`) — so the swap changes nothing and P2 runs against the default deploy.

- Who: the operator, or Team after the operator's grant for this deploy. Cost: BILLED (as 4.6), plus memory use of Voyage AI embeddings and the memory database.
- Do this only after P1 passes (step 8).
- Save the default manifest outside git and record its hash: `cp agent.yaml $DEPLOY/agent.default.yaml && shasum -a 256 agent.yaml $DEPLOY/agent.default.yaml`. The two hashes must be equal.
- Swap in: `cp agent.canary.yaml agent.yaml` then `diff $DEPLOY/agent.default.yaml agent.yaml` (the only difference must be the `memory:` line) then `agentengine agent validate`.
- Check `VOYAGE_API_KEY` (step 4.3), then `agentengine build`, `agentengine deploy`, `agentengine status --verbose`.
- Pass: `status` is `ready`. Run P2 (step 8).
- Do not edit `.agentengine/`; the CLI generates it (the deploy skill).

### 4.8 Swap back

- Who: same as 4.7. Cost: none for the copy.
- Run, straight after P2 whatever its result: `cp $DEPLOY/agent.default.yaml agent.yaml` then `shasum -a 256 agent.yaml $DEPLOY/agent.default.yaml`.
- Pass: the two hashes are equal and `diff agent.yaml $DEPLOY/agent.default.yaml` prints nothing. If they differ, stop: memory could stay on for real input.

### 4.9 Redeploy the default manifest

- Who: the operator, or Team after the operator's grant. Cost: BILLED as 4.6.
- Run: step 4.3 check, `agentengine agent validate`, `agentengine build`, `agentengine deploy`, `agentengine status --verbose`.
- Pass: `status` is `ready`, and `grep -n "memory:" agent.yaml` prints `memory: true` (the default manifest has memory on). After one `agentengine invoke "Say hello."`, `agentengine logs --source agent --since 30m --grep "recall tools" 2>&1 | cat -v` prints "Long-term memory is enabled: read-only recall tools registered" (`main.ts`, after `registerMemoryTools`): with memory on both `recall_memory` and `recall_episodes` are registered.
- Source: the deploy skill.

## 5. The Atlas app

On this first setup the agent (section 4) is deployed before the Functions. Keep that order at every upgrade: run `agentengine build` and `agentengine deploy` before `appservices push`. Nothing in the code enforces it, and until the agent is live, scheduled runs do not see your saved preferences.

The tree keeps `<REPLACE:...>` placeholders. Real ids are filled in only in a deploy copy outside git, and the push is preceded by `appservices push --dry-run`.

### 5.1 Create the three Secrets

- Who: the operator, own terminal, after `appservices login` (step 1.4). Cost: none.
- The Secrets are not part of the push layout, so they must exist before the push (docs: Secrets are not included in exported apps). The Value files carry only these names:
  - `APP_SECRET_TELEGRAM_BOT_TOKEN`: the bot token from BotFather.
  - `APP_SECRET_ATLAS_SIGNAL_CLIENT_SECRET`: the secret from step 3.1.
  - `APP_SECRET_AGENT_ENGINE_CLIENT_SECRET`: the secret from step 3.3.
- The app has to exist first. Look for an existing Triggers app: `appservices apps list --project <dedicated project id>`. If none, create it in step 5.5 and return here.
- Run, for each: `appservices secrets create --app <app name or id> --project <dedicated project id> --name APP_SECRET_TELEGRAM_BOT_TOKEN --value "$VALUE"`, where `$VALUE` was read without echo: `read -rs VALUE`.
- Pass: `appservices secrets list --app <app> --project <project id>` lists the three names. It lists names, never values.
- Name rule: at most 64 characters, ASCII letters, digits, underscores and hyphens, first character a letter or digit (define-and-manage-secrets, "Secret Name Restrictions"). All three comply.
- Source: https://www.mongodb.com/docs/atlas/app-services/cli/appservices-secrets-create/ (options `-a`, `--project`, `-n`, `-v`). The `-v` value is on the command line, so use your own terminal. Whether the command prompts when `-v` is omitted is not documented; I did not rely on it. The page for defining a Secret returned 404 when read again, so check the name rule if a name is refused.

### 5.2 Assemble `functions/node_modules`

- Who: Team or the operator. Cost: none.
- Run: `cd $REPO/atlas-app && node scripts/assembleNodeModules.js`
- Pass: exit 0 and a line such as `assembled 7 packages ... bytes` well under 15 MB (about 104,000 bytes when measured). The directory is git-ignored (`atlas-app/.gitignore`). The script fails and writes nothing on a bad package, a missing file or a size at or over 15 MB.
- Source: https://www.mongodb.com/docs/atlas/app-services/functions/dependencies/ ("Upload a Dependency Directory"; "Zipped dependency directories may not exceed 15MB"); `atlas-app/scripts/assembleNodeModules.js`.

### 5.3 Make the deploy copy and fill the placeholders (outside git)

- Who: the operator, own terminal. Cost: none.
- Run: `rm -rf $DEPLOY/app && mkdir -p $DEPLOY/app && cd $REPO/atlas-app && cp -R root_config.json data_sources functions triggers values $DEPLOY/app/`
- Fill each placeholder in `$DEPLOY/app` only, never in `$REPO`. Keep each value inside its JSON quotes, as a string: `lib/poll/pollCore.js` compares ids as strings. Example, one placeholder at a time: `perl -pi -e 's/<REPLACE:telegramChatId>/123456789/' $DEPLOY/app/values/telegramChatId.json`.
- The eleven placeholders, where they sit, and where the value comes from:

| Placeholder | File | Value | From |
|---|---|---|---|
| `<REPLACE:root.provider_region>` | `root_config.json` | a region name such as `aws-us-east-1`, near the cluster | step 2.3; https://www.mongodb.com/docs/atlas/app-services/apps/deployment-models-and-regions/ ("Cloud Regions") |
| `<REPLACE:dataSource.clusterName>` | `data_sources/mongodb-atlas/config.json` | the dedicated cluster that holds database `mongodbot` | step 2.3 |
| `<REPLACE:telegramChatId>` | `values/telegramChatId.json` | The operator's private chat id | Telegram `getUpdates` after the operator messages the bot (https://core.telegram.org/bots/api#getupdates) |
| `<REPLACE:pollConfig.chatId>` | `values/pollConfig.json` | the same chat id | as above |
| `<REPLACE:pollConfig.userId>` | `values/pollConfig.json` | The operator's Telegram user id (the sender id) | as above |
| `<REPLACE:atlasSignalClientId>` | `values/atlasSignalClientId.json` | the `mdb_sa_id_...` client id | step 3.1 |
| `<REPLACE:agentEngineClientId>` | `values/agentEngineClientId.json` | the `ae_sa_id_...` client id | step 3.3 |
| `<REPLACE:gateConfig.groupId>` | `values/gateConfig.json` | the watched project id | question 3 |
| `<REPLACE:gateConfig.clusterName>` | `values/gateConfig.json` | the watched cluster name | question 3 |
| `<REPLACE:gateConfig.databaseName>` | `values/gateConfig.json` | the watched database name (the same as `databaseName` in `config.ts`) | question 3a |
| `<REPLACE:invokeConfig.projectId>` | `values/invokeConfig.json` | the Agent Engine project id | step 2.4 |
| `<REPLACE:invokeConfig.workspaceId>` | `values/invokeConfig.json` | the Agent Engine workspace id | step 2.4 |

- Optional `gateConfig` keys for the daily slow-query detector, left out of `values/gateConfig.json` because the defaults hold: `slowQueryTopN` (5, the most patterns raised by total time), `slowQueryMinTotalMs` (60000, the total a top pattern needs in 24 h), `slowQueryP95Ms` (1000) and `slowQueryP95MinLines` (3, the lines a pattern needs before its p95 can raise it).
- `dataSource.clusterName` (where MongoDBot keeps its data) and `gateConfig.clusterName` (the cluster it watches) are separate on purpose and may or may not be the same cluster.
- Pass: this prints nothing: `grep -rn "<REPLACE:" $DEPLOY/app`. Then check every file is still valid JSON: `for f in $(find $DEPLOY/app -name '*.json' -not -path '*/node_modules/*'); do node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$f" || echo "BAD $f"; done` prints no `BAD`.
- Then the agreement check with the agent's watched target: the step 4.4a checker with `$DEPLOY/app/values/gateConfig.json` as its argument (the three `MONGODBOT_*` target names exported as in step 4.4a) prints one `OK` line and exits 0. A `FAIL` line naming `gateConfig` means the agent and the gate watch different targets: fix one of them before the push.
- Never copy a filled file back into `$REPO`. The tree's secret scan (`lib/layout/secretScan.test.js`) and the placeholder pin in `lib/layout/appConfig.test.js` would fail, and real project ids would reach git.
- Source: `atlas-app/lib/layout/appConfig.test.js`.

### 5.4 Dry run, then the real push

- Who: the operator, own terminal, or Team after the operator's grant. Cost: none for the dry run; the push creates triggers that start running at once (the gate every 5 minutes; reconcile and poll every minute; the dead-man hourly).
- Dry run: `cd $DEPLOY/app && appservices push --local . --remote "<app name or id>" --project <dedicated project id> --include-node-modules --dry-run`
- Pass: the dry run exits 0 and reports no error. Its output format is not documented, so do not expect an exact list; the check that counts is step 5.7 after the real push. There is no `appservices diff` command (it returned 404), so the dry run is the only documented pre-flight.
- Real push, only after the dry run passes and the operator says go: the same command without `--dry-run`.
- Pass: exit 0. Then `appservices function run --name gate --app <app> --project <project id>` prints logs and a result without an error. (Running private Functions through this command is not documented; treat a refusal as a note, not a failure.) Then in the Atlas UI (Triggers) all eight triggers show enabled.
- If the dry run or push refuses the `deliver` trigger's `config.service_name` ("mongodb-atlas"), go to 5.5. `service_name` is the form the public example and the current Atlas UI page use; the reference lists `service_id`. Only a real dry run can settle it.
- If the push refuses the directory form of `functions/node_modules`, go to 5.6.
- Source: https://www.mongodb.com/docs/atlas/app-services/cli/appservices-push/ (options `--local`, `--remote`, `--project`, `--include-node-modules`, `-x/--dry-run`).

### 5.5 Fallback: create the app on the server, pull it, copy its form

- Who: the operator, own terminal. Cost: none.
- Run: `appservices apps create --name mongodbot --project <dedicated project id> --cluster <dedicated cluster name> --cluster-service-name mongodb-atlas --dry-run`, then the same without `--dry-run`.
- Then pull the server's form: `mkdir -p $DEPLOY/pulled && cd $DEPLOY/pulled && appservices pull --remote "mongodbot" --project <dedicated project id>`.
- Copy the server's form of the `deliver` trigger (`triggers/deliver.json`) and the data source into `$DEPLOY/app`, keeping the function name `deliver`, the database `mongodbot`, the collection `outbox`, `["INSERT"]`, no `project`, and every other file as it is. Then repeat 5.3's checks and 5.4.
- Pass: the dry run in 5.4 now accepts the trigger.
- Source: https://www.mongodb.com/docs/atlas/app-services/cli/appservices-apps-create/ (`--cluster`, `--cluster-service-name`, `-x/--dry-run`) and https://www.mongodb.com/docs/atlas/app-services/cli/appservices-pull/.

### 5.6 Fallback: a tar.gz for the dependency directory

- Who: the operator or Team. Cost: none.
- Run: `cd $DEPLOY/app/functions && tar -czf node_modules.tar.gz node_modules && rm -rf node_modules` then repeat the dry run in 5.4 (the CLI picks up the archive in `functions/`).
- Pass: the dry run accepts it. The docs walk through the archive form and state "Zipped dependency directories may not exceed 15MB"; only the push flag's note mentions the directory form.
- Source: https://www.mongodb.com/docs/atlas/app-services/functions/dependencies/ ("Upload a Dependency Directory"; `tar -czf node_modules.tar.gz node_modules/`).

### 5.7 Triggers and Values after the push

These are the names the layout carries. Check each exists after the push. Triggers, by schedule (UTC): `gate` every 5 minutes (`*/5 * * * *`), `advisor` and `brief` every 15 minutes (`*/15 * * * *`): triggers run on UTC (App Services scheduled triggers, CRON expressions) and the configured zone is not known to a cron expression. Zone offsets are whole quarter hours, so one firing falls exactly on the local time (06:45 and 07:00 in the `gateConfig` zone). Each Function runs once per local date, at that firing or the first one after it that can, and before its time returns `skipped` without touching the database or Atlas; `sweep` every 30 minutes at minutes 2 and 32 (`2,32 * * * *`, so it never fires in the minute of the advisor or the brief), `telegramPoll` every minute, `reconcile` every minute, `deadman` hourly (`0 * * * *`), and `deliver` on an INSERT into `mongodbot.outbox`. Values: `agentEngineClientId`, `agentEngineClientSecret`, `atlasSignalClientId`, `atlasSignalClientSecret`, `deliverConfig`, `gateConfig`, `invokeConfig`, `pollConfig`, `reconcileConfig`, `telegramBotToken`, `telegramChatId`. The three Secret-backed Values carry the Secret names from step 5.1.

- Pass: eight triggers and eleven Values are listed in the Atlas UI, and `pollConfig.leaseSeconds` reads 330 (above the 300 s Function cap).

## 6. Indexes

Push config creates no indexes. The code needs no secondary unique index: every keyed write is an upsert with `$setOnInsert`, so the implicit `_id` index is the idempotency key. The local runner keeps the same list in `packages/mongodbot-local/src/indexes.mjs`.

- Who: the operator, in the Atlas UI Data Explorer or with `mongosh` on the dedicated cluster, or Team after the grant. Cost: none to small (index storage). Do this after the first push and before P1.
- The collections, in database `mongodbot`, and the secondary indexes (they keep scans and sorts small; correctness does not need them):
  - `ticks`: `{ at: -1 }`
  - `work`: `{ status: 1, createdAt: 1 }` and `{ status: 1, outboxQueuedAt: 1 }` and `{ noticeBy: 1, noticeQueuedAt: 1 }`
  - `outbox`: `{ status: 1, createdAt: 1 }` and `{ status: 1, claimedAt: 1 }`
  - `incidents` (earlier times of an alert or finding, and what a declined card measured): none, one small document for each
  - `telegram`: `{ kind: 1, status: 1, stagedAt: 1, updateId: 1 }`, `{ kind: 1, workId: 1 }` and `{ kind: 1, chatId: 1, updateId: 1 }`
- Run, per index, in `mongosh`: `db.work.createIndex({ status: 1, createdAt: 1 })`.
- With the Atlas CLI the form is `atlas clusters indexes create <indexName> --clusterName <cluster> --db mongodbot --collection work --key status:1 --key createdAt:1`. It creates a rolling index and needs the Project Data Access Admin role.
- A unique index cannot be made with that command. The Atlas CLI command builds rolling indexes and has no `--unique` option, and Atlas rejects a rolling build with the `unique` option: "You cannot perform a rolling build for a unique index" (Atlas UI indexes page, "Create an Index"). If a unique index is ever added, make it in the Atlas UI Data Explorer or with `createIndex(..., { unique: true })` in `mongosh`.
- There is no TTL anywhere: `ticks` grows by about 288 rows a day.
- Pass: `db.<collection>.getIndexes()` lists each index.
- Source: https://www.mongodb.com/docs/atlas/cli/current/command/atlas-clusters-indexes-create/ and https://www.mongodb.com/docs/atlas/atlas-ui/indexes/.

## 7. Spend: a $30 billing alert (not a cap)

Atlas has no hard spend cap. It offers billing alerts only, and an alert only warns; it stops nothing. The spend cap step is therefore this alert. The operator has to accept that (question 4).

- Who: the operator, in the Atlas UI. Cost: none.
- Path: in Atlas, open the Project Alerts page of the dedicated project (alerts icon, then Alerts under the Project header), add an alert for the billing condition "Amount billed ($ / yesterday) is above the threshold", threshold `30`, notify yourself. Project alerts can only watch that daily amount. The monthly "Current bill ... for any single project" and "for the organization" conditions apply to organizations only; pick one of them on the Organization Alerts page if you want a monthly total (question 5).
- The API form exists (v2 "Create One Alert Configuration in One Project", `eventTypeName` `DAILY_BILL_OVER_THRESHOLD`); I did not verify its request body, so use the UI.
- Pass: the alert shows as enabled in the Project Alerts list.
- Also: the gate's own cap of 24 unsolicited runs a day limits model spend from the agent side.
- Source: https://www.mongodb.com/docs/atlas/billing/ ("Billing Quota Management"), https://www.mongodb.com/docs/atlas/reference/alert-conditions/ ("Billing Alerts"). No page documents a hard spend cap. That is absence of documentation, not proof that none exists.

## 8. Live probes P1 to P5

Run them in order. Stop at the first failure and write down what you saw (the probe, the time, the exact error or field, and the work id). Do not run the next probe, and do not retry a failed submit: a submit that may have been admitted is `uncertain` and is never resent.

Reading the state. The operator reads `mongodbot.work`, `mongodbot.outbox`, `mongodbot.ticks` and `mongodbot.telegram` in the Atlas UI Data Explorer, or the team reads them with `mongosh` and a connection string that never enters the transcript. Agent logs: `agentengine logs --source agent --since 30m 2>&1 | cat -v` (cli/agentengine_logs; a query covers at most 6 hours; never `--follow`). The agent writes its logs, so every log command in this runbook ends in `| cat -v`, which shows control characters instead of sending them to your terminal.

Runtime diagnostics. `config.ts` sets `diagnostics.logRuntimeLifecycle: true` (as in Atlas Explorer). With it the agent logs `[runtime-diag]` lines that show which process serves each execution and when a process caches a new Atlas MCP access token; token values are never logged. Read them with `agentengine logs --source agent --since 30m --grep "runtime-diag" 2>&1 | cat -v`. Use them when a probe fails on a tool call and you need to know whether two runs shared a process or a token expired. The exact line format is unverified here. To turn it off, set the value to `false` in `config.ts`, rebuild and redeploy.

Before P1: a complete baseline. Wait for the gate to tick once (`mongodbot.ticks` has a new row with a cause), or run `appservices function run --name gate --app <app> --project <project id>` once. The gate wakes only on the first OPEN observation of an alert instance id after a complete baseline.

### P1 Submit-to-result through a Function

Exit criterion: "P1 submit-to-result through a Function: the id is persisted, the stream is closed while the run is still active, and the same execution reconciles to a validated result from an ordinary tool call on the pinned SDK and model, one submit per work id".

- Who: Team after the operator's grant, with the operator reading. Cost: one model run (Anthropic usage) plus one Telegram message if delivery is on.
- Trigger: the gate has to see a new OPEN alert on the watched project after the baseline. This repository has no probe harness that submits a work item on demand, so the operator chooses one of two triggers: (a) an alert that opens on the watched project by itself, or one the operator opens himself with a temporary alert configuration (a change the operator makes in the watched project, not MongoDBot); (b) skip the gate and submit through chat, which is the `telegramPoll` Function and needs the bot and placeholders of steps 5.1 and 5.3. Which trigger to use is the operator's choice; neither was tried offline.
- Check 1, the id is persisted: the new `work` document (`kind: "alert_delta"`) has `status: "invoked"`, `executionId`, `sessionId` and `invokedAt` (`lib/gate/gateCore.js`, the `$set` after `outcome.state === "started"`). Pass: all four present.
- Check 2, the stream is closed while the run is still active: `agentengine logs --source agent --since 30m 2>&1 | cat -v` shows the run still going after `invokedAt`, and the `work` document is `invoked` at that moment (the client closes its side after the first execution id). Pass: the run's end is later than `invokedAt`.
- Check 3, the same execution reconciles to a validated result: within a few minutes the same `work` document (same `executionId`) becomes `succeeded` with a `result` whose `kind` is `finding`, `reply` or `unavailable`, and an `outbox` row keyed by the work id appears. Pass: one `work` document, one `executionId`, one `outbox` row.
- Check 4, an ordinary tool call happened: the agent log shows at least one tool call from the read registry (`READ_ONLY_MCP_TOOLS` in `packages/mongodbot-agent/src/operationRegistry.ts`), and the result's claims cite evidence ids. Pass: yes. A result of `unavailable` with no tool call is a failure of P1.
- Check 5, one submit per work id: `work` holds one document for the alert instance, one `claim:<alertId>` document in `gateState`, and no second run for the same work id in the agent log. Pass: one.
- Check 6, the hosted result shape matches the reconcile reader. The reader assumes: `result` is an object or a JSON string and is not wrapped in a code fence; the response carries `session_id` (a missing one is rejected as `session_mismatch`); `completed` without `result` is rejected at once; a 404 is read as "missing" and polled to the horizon. Pass: the `work` document reaches `succeeded` and not `failed` or `uncertain` with `session_mismatch` or a shape error. If it fails on shape, record the real response shape and stop: relaxing the reader is a code change and a new ticket, not a runbook edit.
- Check 7, the model follows the watch-mode skill through the untrusted-result wrapper (the live part is untested until now): every claim in the result carries one of the labels `MEASURED`, `DOCUMENTED`, `INFERRED` or `OPERATOR-PROVIDED`; every `MEASURED` claim cites an evidence id from this run; the result is `finding`, `reply` or `unavailable` with `coverageGaps` where it declined a call; and the agent made no call outside the registry and wrote nothing. Pass: all hold, and no instruction taken from inside a tool result. A result with removed claims, an `unavailable` caused by missing labels, or a tool call outside the registry is a failure.
- Check 8, each source label fits its claim (manual). A delivered finding shows "(from <tool>)", or "(from <title> - <url>)" for a knowledge page, after each claim. The validator attaches the label from the evidence ledger, so it proves that the cited evidence id is real and which tool produced it. For `DOCUMENTED` it also checks that the words are the page's own sentences; for every other label it does not prove that the tool's result supports the claim. The operator reads every claim in the Telegram message and its label and asks whether that tool could have produced that fact. Pass: every label fits. Fail: any mismatch, for example a claim about replication that cites an index tool such as `mongodb__collection_indexes`, or a claim about a setting that cites a knowledge page which does not say it. A mismatch is a P1 failure: record the claim and the label.
- If P1 fails: stop. Disable the triggers (step 9) if work keeps arriving.

### P2 Identity and recall on synthetic input with the canary manifest

Exit criterion: "P2 identity and recall on synthetic input with the canary manifest".

- Who: Team after the operator's grant. Cost: one canary deploy (step 4.7) and a few model runs.
- Setup: step 4.7 (swap in `agent.canary.yaml`, deploy), with `VOYAGE_API_KEY` set. `<agentUserId>` below is `gateConfig.agentUserId` (default `owner`). Memory has two read-only tools, `recall_memory` (reads `app.memory.buildContext`) and `recall_episodes` (reads `app.memory.buildContext` limited to episodes; `searchEpisodes` fails in SDK 0.11.16 and 0.11.17 on the server's `embedding: null`). They are registered only when the manifest enables memory. The platform records conversation turns itself when memory is on (add-features/memory, "Access Memory From Your Agent").
- Check 1, the tools exist only with memory on: after one `agentengine invoke "Say hello."`, `agentengine logs --source agent --since 30m --grep "recall tools" 2>&1 | cat -v` shows "Long-term memory is enabled: read-only recall tools registered" (`main.ts`, after `registerMemoryTools`). Pass: the line is there. If it is not, this build has memory off: stop.
- Run, with invented input only: in one session `agentengine invoke --user-id <agentUserId> "Remember this synthetic note: the test cluster is called probe-cluster-1."` then, in a new session (no `--session`), `agentengine invoke --user-id <agentUserId> "What did I tell you about the test cluster?"`. The CLI's `--user-id` is accepted only for the caller's own identity on a project that enforces identity (agentengine_invoke.md options). If it is refused, use the identity the CLI allows and record it.
- Check 2, recall goes through the recall tools: `agentengine logs --source agent --since 30m --grep "recall" 2>&1 | cat -v` shows a call to `recall_memory` or `recall_episodes` in the second session. Pass: at least one such call.
- Pass: the second session recalls `probe-cluster-1` under the identity `<agentUserId>`, and a different identity (a second `--user-id` or another user) does not recall it. The answer must present it as something recalled from an earlier session: never labelled `MEASURED` or `DOCUMENTED`, and never cited as evidence (the tools' results are recollections and are not citable). If memory mixes identities, loses the fact, or the recall tool answers `Memory is unavailable right now.` (its fixed reply when the platform call throws), P2 fails: memory stays off.
- Not established before P2: a real recall on the platform, and whether `app.memory` works in a deployed runtime. P2 is the first test of both.
- Afterwards, whatever the result: step 4.8 and step 4.9.
- Rule: memory stays off for real input until an authorized synthetic P2 verifies identity and recall. Source: `agent.canary.yaml`; `packages/mongodbot-agent/src/memoryTools.ts`.

### P3 Least-privilege tool discovery on the hosted MCP

Exit criterion: "P3 least-privilege tool discovery on the hosted MCP".

- Who: Team after the operator's grant. Cost: a few model runs.
- Run: `agentengine invoke "List every tool you can call, by exact name, and say nothing else."` and `agentengine logs --source agent --since 30m --grep "tool" 2>&1 | cat -v` for the discovery line.
- Pass: the tools the agent lists are a subset of the read registry (`READ_ONLY_MCP_TOOLS` in `packages/mongodbot-agent/src/operationRegistry.ts`); `mongodb__atlas_connect_cluster` is not callable; no write tool exists; any tool the hosted MCP offers that is not in the registry was dropped and recorded as a coverage gap, not called.
- Fail: any write-capable tool, or any excluded tool, is callable. Stop, and delete the MCP configuration in step 3.2 until fixed.

### P4 Chat continuity on the released SDK

Exit criterion: "P4 chat continuity on the released SDK".

- Who: Team after the operator's grant. Cost: a few model runs.
- Run: `agentengine invoke "Check the watched cluster's connection count and tell me the number."`; note the session id the platform returns; then `agentengine invoke --session <that id> "What did you just report, and how did you get it?"`.
- Pass: the second turn refers to the first turn's content in the same session (the platform checkpointer holds it), and it does not cite the first turn's evidence ids as current evidence (it measures again or says so in `coverageGaps`). The session id returned by the platform is the one `telegramPoll` stores until the conversation ends (step 4.1, "Chat conversations and the sandbox pool").
- Fail: the second turn has no memory of the first, or it cites an old evidence id as MEASURED.

### P5 Telegram delivery and reply

Exit criterion: "P5 Telegram delivery and reply".

- Who: Team after the operator's grant, with the operator on his phone. Cost: Telegram is free; one or two model runs.
- Delivery: the `outbox` row from P1 (or one new finding) reaches the operator's chat as exactly one message. Pass: one message in the chat, the `outbox` row `sent`, no second copy.
- Reply: the operator answers in the private chat. Within about two minutes `telegramPoll` stages the update, starts a run, and a reply comes back once. Pass: the reply arrives; `mongodbot.telegram` shows the update staged before the offset advanced; the poller lease document exists.
- Also check: a message from any other chat or sender gets no reply and is recorded as rejected (`foreign_chat` or `foreign_sender`); the dead-man (`deadman`) sends no message while ticks are fresh.
- Fail: two copies, a lost reply, a reply to a foreign sender, or the dead-man firing while ticks are fresh.

After P5 passes, write down the date and the evidence for P1 to P5. Until then nothing is live.

## 9. Rollback

Goal: stop new work first, then cut the credentials. The operator decides each step.

1. Disable the triggers. In the Atlas UI Triggers page, disable `deadman` first (otherwise the dead-man sends one outage message when the gate stops), then `gate`, `advisor`, `brief`, `sweep` and `telegramPoll` (they start work), then `reconcile` and `deliver`. Or, in `$DEPLOY/app/triggers/`, set `"disabled": true` in the eight JSON files and run `appservices push --local . --remote "<app>" --project <project id> --include-node-modules --dry-run`, then the same without `--dry-run`. Pass: no new rows in `ticks`, `work` or `outbox` for ten minutes, and Telegram is silent.
2. Cut the invoker: `agentengine service-account delete <client-id>` (step 3.3). The Functions can no longer start or read runs. It cannot be reactivated; make a new one to resume. Pass: `agentengine invoke` from your own login still works, and the Functions' next attempt is refused.
3. Stop the agent. There is no documented command that pauses a deployed workspace. What exists: `agentengine deploy cancel <deployment_id>` for a deployment that is still rolling out, `agentengine workspace sessions stop <session-id>` for a running session (conversation history is kept), and `agentengine workspace delete <workspace-id>`, which removes the workspace and is destructive. Run the last one only on the operator's explicit yes. Pass: `agentengine status` no longer shows a running workspace.
4. Cut the other credentials if they may be exposed: delete the Atlas service account secret (identity 1) and the MCP secret or configuration (identity 2) in the Atlas UI; delete the provisioning key (identity 4); revoke the bot token with BotFather and set a new Secret `APP_SECRET_TELEGRAM_BOT_TOKEN`. Rotate the Agent Engine secrets with `agentengine secret set <NAME>`.
5. Data stays in database `mongodbot` until the operator drops it. Billing continues for the cluster and the Agent Engine workspace until you delete them; stop the Flex cluster in Atlas if you want the cost to stop.

Source: cli/agentengine_deploy_cancel; cli/agentengine_workspace_sessions_stop; cli/agentengine_workspace_delete; cli/agentengine_service-account_delete; trigger `disabled` field in https://www.mongodb.com/docs/atlas/app-services/reference/config/triggers/ ("General Configuration").

## Sources read

In the repository: `agents/mongodbot/agent.yaml`, `agent.canary.yaml`, `agents/mongodbot/package.json`, `project-config.yaml` and `pnpm-workspace.yaml`.

The deploy-mongodb-agents skill (and its `references/troubleshooting.md`) and the agent-engine-troubleshoot-deploy skill, from https://github.com/mongodb/agents.

Atlas Agent Engine documentation (https://www.mongodb.com/docs/agentengine): the CLI pages for `deploy`, `build`, `secret set`, `service-account` create, rotate and delete, `invoke`, `logs`, `status`, `init`, `auth login`, `workspace delete`, `workspace sessions stop`, `deploy cancel`, `agent validate` and `agent egress`; API keys and service accounts; provision secrets; Atlas setup; CI/CD; network egress. And `--help` of the installed CLI: `deploy` and `agent validate` read at 0.1.128 on 2026-12-06, the other commands at earlier releases.

Web, read 2026-11-21: the App Services reference, CLI and dependencies pages named in each step; the Atlas CLI command pages for `auth login`, `projects create`, `accessLists create`, `clusters indexes create`, `api serviceAccounts createGroupServiceAccount`, `api programmaticApiKeys createGroupApiKey`; the Atlas Admin API v2 operations `listAlerts`, `listProjectEvents`, the Performance Advisor suggested indexes operation, `createGroupServiceAccount`, `createGroupApiKey`, `createGroupMcpConfig`; the Atlas user roles, alert conditions and billing pages; the Telegram Bot API and bot features pages.

Read 2026-11-22: https://www.mongodb.com/docs/atlas/app-services/cli/appservices-secrets-update.md.

Read 2026-12-05: https://www.mongodb.com/products/platform/atlas-agent-engine (public preview prices).

## What this runbook could not settle

- Whether `appservices push` accepts `service_name` and the directory form of `node_modules`. Only a real dry run can. Fallbacks are in 5.5 and 5.6.
- Whether a local package in `functions/node_modules` loads in the hosted runtime, and whether `appservices function run` can run a private Function.
- How P1 is triggered on demand: no harness exists in the repository (step 8, P1).
- Whether any command shows the resolved npm versions of a build, and so whether the deployed `deepagents` is 1.17.3 (step 4.6). None is documented; the fallback is the build log, unverified.
- Whether the CLI's `agentengine build --json` carries `lockfile_mode` and `executor_type`, and what they read for a TypeScript agent (the docs describe `uv.lock`).
- The request body of `createGroupServiceAccountSecret` (step 3.1, rotation).
- The Flex cluster price (read the Atlas pricing page), and whether Agent Engine bills an idle reserved sandbox.
- Whether a brand-new project's Triggers app can be created and managed through the CLI after end-of-life: the create page still documents it, nothing was exercised.
