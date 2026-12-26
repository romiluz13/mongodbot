// MongoDBot's few changes to the skills vendored from mongodb/agent-skills, kept as exact replacements so that a fresh
// copy of the upstream files gets them again (generate-mcp-tools-skill.mjs applies them, and a skills update runs it)
// and so that undoing them gives back the upstream bytes (vendoredAgentSkills.test.ts compares those). A replacement
// whose upstream text is gone does nothing; skillToolNames.test.ts fails if a removed tool is then still named.
// Every `ours` must be text upstream would not write.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const CHANGE_NOTICE = "_Changed from mongodb/agent-skills for MongoDBot: see VENDORED.md in the skills folder._";

const SCOPE = "given under Scope in your instructions";
const lines = (...all) => all.join("\n");

// The same kind of recorded replacement for a sentence of a catalogue tool description, applied as the tool skill is
// rendered (mcpToolsSkill.mjs).
export const CATALOGUE_ADAPTATIONS = {
  "atlas-create-cluster": [{ upstream: "Note to LLM: Omit instance size unless specified by the user.", ours: "Always give `instanceSize`; ask the owner if they named none." }],
  "atlas-upgrade-cluster": [
    {
      upstream: "When scaling a Dedicated cluster, at least one of targetTier, computeAutoScaling, minInstanceSize, or maxInstanceSize must be provided. Compute autoscaling defaults to enabled when upgrading to M10 Dedicated: min instance size is set to the selected instance size, max is set two tiers above, unless overridden. Note to LLM: If provider and region are not already known, ask for both together in a single question before calling this tool. Use atlas-get-regions to resolve natural-language locations or uncertain region codes before calling this tool.",
      ours: "Always give `targetTier`. Compute autoscaling is off unless `computeAutoScaling` is true.",
    },
  ],
};

export const ADAPTATIONS = {
  "mongodb/SKILL.md": [
    {
      upstream: lines(
        "description: >-",
        "  Official skill for MongoDB and Atlas. Use before choosing a database or tech stack, including: starting an app or service, or adding storage to an existing one. And before answering which MongoDB deployment, Atlas tier, or database hosting to use, even for advice questions; MongoDB updates frequently, so check this skill first. Use it before setting up, provisioning, or connecting to MongoDB or Atlas, or creating a throwaway or prototype database; when the user mentions \"MongoDB\", \"Atlas\", \"document database\", \"Quickstart\", \"NoSQL\", \"Mongoose\", \"PyMongo\", \"RAG\", \"Vector Search\", \"aggregation pipeline\", or \"change streams\"; and for MongoDB development questions (CRUD, transactions, drivers, server versions, and how to search docs). If a more specific MongoDB skill is installed and matches the task (schema design, query writing or optimization, search and vector search, connection tuning), load that instead; if it isn't installed, use this skill, which routes to it.",
      ),
      ours: "description: Front door for MongoDB and MongoDB Atlas advice. Use it when the owner asks which database, deployment type or Atlas tier to use, how to create, set up or connect to a MongoDB or Atlas deployment (a throwaway or prototype one included), or a general MongoDB question that no other skill covers. For schema design, queries, optimization, search, stream processing, connection tuning, MCP server setup or queryable encryption sizing, read that skill instead. MongoDBot has no shell and creates nothing from this skill.",
    },
    {
      upstream: lines(
        "# MongoDB",
        "",
        "MongoDB is the intelligent data platform",
      ),
      ours: lines(
        "# MongoDB",
        "",
        "**In MongoDBot:** you have no shell, you install nothing and you read nothing on the owner's machine. This skill is advice to the owner: give them each command below to run themselves, and never say you ran one. A change to the watched deployment goes through `propose_write`.",
        "",
        "MongoDB is the intelligent data platform",
      ),
    },
    {
      upstream: lines(
        "When the task matches one of the skills listed, load it into your own context, not a subagent:",
        "",
        "1. If the skill is available, load it and go to step 5.",
        "2. Ask the user for permission to install it, and wait.",
        "   - **Yes**: Run `npx skills add mongodb/agent-skills -s <name> -y` (add `-g` for a global install). If the skill is now available, load it and go to step 5. If a permission check blocked the command, say so, give the user the command to run themselves, and go to step 4. Otherwise, go to step 3.",
        "   - **No**: Go to step 4.",
        "3. Fetch `https://raw.githubusercontent.com/mongodb/agent-skills/main/skills/<name>/SKILL.md` and each `references/<file>` it says to read for this task from the same directory. If the `SKILL.md` fetch fails, go to step 4. Otherwise, go to step 5.",
        "4. Follow [Fetch relevant docs](#fetch-relevant-docs).",
        "5. Answer the user's task using both this skill and the loaded skill or the fetched docs.",
        "",
        "Official plugins bundle the MCP server and skills, see https://www.mongodb.com/docs/agent-skills.md?utm_source=agent-skills.",
        "",
        "### Updating Skills",
        "",
        "Installed skills go stale. At most once per session, offer to update them using the same method that installed them, and update only if the user agrees. For the skills CLI that is `npx skills update`. For plugins, consult the plugin manager's documentation rather than assuming automatic updates.",
      ),
      ours: "When the task matches one of the skills listed, read that skill's `SKILL.md` with `read_file`: every one listed ships with MongoDBot. Then answer the owner's task using both. You cannot install or update skills: MongoDBot's weekly update does that.",
    },
    {
      upstream: "When you need MongoDB docs that this skill doesn't link to directly, look the page up",
      ours: "When you need MongoDB docs, search with `search_knowledge`, and read a page with `mongodb_docs_fetch`. For a page this skill doesn't link to directly, look it up",
    },
    {
      upstream: lines(
        "Run this check even when the user explicitly asks for a new deployment. Use the two commands below as your only look at the environment; both print variable names, not values. Don't inspect the environment or an env file any other way, before or after, except with a command this skill gives you, or `awk 'BEGIN{for (k in ENVIRON) print k}'`: no `printenv`, `set`, `echo $VAR`, `${VAR:-…}`, unmasked `env` or `cat .env`, or `node -e 'console.log(process.env…)'`, and no mask that keeps part of a value. Never repeat any part of a value (user, password, or host) in the conversation.",
        "",
        "```bash",
        "awk 'BEGIN{for (k in ENVIRON) print k}' | grep -E 'MONGO(DB)?_UR[IL]|MDB_MCP_CONNECTION_STRING|DATABASE_URL'",
        "grep -oE '^(export )?(MONGO(DB)?_UR[IL]|MDB_MCP_CONNECTION_STRING|DATABASE_URL)=' .env .env.local 2>/dev/null",
        "```",
        "",
        "Match the output to one of the following cases:",
        "",
        "- **No variable names:** continue to step 2. If the task needs a database the user didn't mention, say that no database is configured and recommend an Ephemeral cluster unless a hard constraint rules it out, so they can start now or fix the connection they expected.",
        "- **One or more variable names:** list the variables that are set, and say whether each one is set in the shell or in an env file. Then:",
        "  - **The user explicitly asked for a new deployment:** don't offer them as the deployment. Continue to step 2.",
        "  - **Otherwise:** if `DATABASE_URL` is set, note that it might point to a non-MongoDB database. Ask the user which deployment to connect to, or \"none\" to recommend a new deployment. A request for a new database isn't an explicit request for a new deployment: MongoDB creates databases on first write. If they pick a variable, continue in [Get connected](#get-connected) with it. If they pick \"none\", continue to step 2.",
      ),
      ours: "MongoDBot cannot look at the owner's machine, shell or env files, and does not try. The watched deployment under Scope in your instructions already exists. When the question is about a new database, ask the owner whether they mean to use a deployment they already have or a new one. A request for a new database isn't an explicit request for a new deployment: MongoDB creates databases on first write. Never ask for a connection string or a password.",
    },
    {
      upstream: "When you recommend a Free, Flex, or Dedicated cluster and the Atlas CLI is installed, run `atlas auth whoami 2>/dev/null` before you answer; it is read-only. If it shows a login, run `atlas orgs list` and name the account and organization in your recommendation, so the user can confirm it or switch before any setup. The paid-organization rule in [Before an Atlas path](#before-an-atlas-path) applies. If it shows no login, leave it out.",
      ours: "When you recommend a Free, Flex, or Dedicated cluster, tell the owner to check which Atlas account and organization they would create it in. The paid-organization rule in [Before an Atlas path](#before-an-atlas-path) applies.",
    },
    {
      upstream: lines(
        "Start this section only after the user agrees, in step 2, to set up a deployment.",
        "",
        "Go to the subsection for the deployment the user agreed to. For a Free, Flex, or Dedicated cluster, start with [Before an Atlas path](#before-an-atlas-path). For an Ephemeral cluster, go straight to [Atlas Ephemeral cluster](#atlas-ephemeral-cluster); it needs no CLI or login and handles its own connection.",
        "",
        "If MongoDB MCP Server tools are available in this session, use them for the Atlas steps below and in [Get connected](#get-connected). Use the Atlas CLI only for what MCP can't do: `atlas setup`, `atlas auth login`, and `atlas local`. The hosted MCP server (`mcp.mongodb.com`) uses browser sign-in, and its tools may appear only after it. If it's configured, never set it up with API keys or `mongodb-mcp-setup`, skip the CLI checks in [Before an Atlas path](#before-an-atlas-path), and confirm the organization with its tools.",
        "",
        "### Before an Atlas path",
        "",
        "```bash",
        "atlas --version",
        "```",
        "",
        "If that fails, the Atlas CLI is not installed. Tell the user, and offer both ways forward in the same question: install the CLI (best if they don't have an Atlas account yet, since `atlas setup` creates one), or set up the MongoDB MCP server (see the `mongodb-mcp-setup` skill; it needs an existing Atlas account and API credentials). Install only after they choose the CLI:",
        "",
        "```bash",
        "brew install mongodb-atlas-cli            # macOS / Linux with Homebrew",
        "winget install MongoDB.MongoDBAtlasCLI    # Windows",
        "```",
        "",
        "For Linux packages, Docker, and standalone binaries see [https://www.mongodb.com/docs/atlas/cli/current/install-atlas-cli.md](https://www.mongodb.com/docs/atlas/cli/current/install-atlas-cli.md?utm_source=agent-skills).",
        "",
        "The MCP server is also the fallback when the CLI install is blocked or fails.",
        "",
        "Then check whether the Atlas CLI is signed in. This command prints `Logged in as …` when the CLI is signed in, and nothing otherwise:",
        "",
        "```bash",
        "atlas auth whoami 2>/dev/null",
        "```",
        "",
        "- **Starts with `Logged in as`**: run `atlas orgs list` and tell the user which account and organization the CLI is using. If they already confirmed the organization in step 2, don't ask again. Otherwise, reuse the login only after the user confirms that organization is where this project belongs. If it looks like an employer's or production organization and the project is personal, ask which organization to use or suggest a personal account. **Never create cloud resources in someone's paid organization without asking.**",
        "- **Nothing**: the CLI isn't signed in. Ask the user to run `atlas auth login` themselves, and wait for their answer:",
        "  - **They signed in**: run `atlas auth whoami 2>/dev/null` again and match the new output.",
        "  - **They can't sign in right now**: keep the recommendation from step 2. If an Atlas cluster is the right deployment, say so and let them sign in later. Offer an Ephemeral Cluster only when the user wants to start building immediately, and tell them claiming it into an Atlas account later keeps their work. If they mention SSO or a federated organization, also tell them that claiming into an organization requires the Organization Owner role there.",
        "",
        "### Atlas Free, Flex or Dedicated cluster",
        "",
        "The user runs this, not you — it opens a browser and creates real cloud resources:",
        "",
        "```bash",
        "atlas setup",
        "```",
        "",
        "It creates an account if needed, a Free cluster, and a database user. Print the command, explain what it will do, and wait. Never run `atlas setup` or `atlas auth login` on the user's behalf, including when the CLI is already authenticated — being able to run it is not permission to run it.",
        "",
        "Then continue in [Get connected](#get-connected).",
        "",
        "### Atlas Ephemeral cluster",
        "",
        "To provision an Ephemeral cluster, claim one, or find the claim URL of one created earlier, read `references/ephemeral-clusters.md`.",
        "",
        "### Local Atlas deployment",
        "",
        "This needs the Atlas CLI but no Atlas login. If `atlas --version` fails, install the CLI as shown in [Before an Atlas path](#before-an-atlas-path), and skip its sign-in check.",
        "",
        "Confirm Docker is running, then run the following command to create a local Atlas deployment.",
        "",
        "```bash",
        "atlas local setup",
        "```",
        "",
        "Full procedure: [https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-deploy-local.md](https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-deploy-local.md?utm_source=agent-skills)",
        "",
        "Then continue in [Get connected](#get-connected).",
        "",
        "### Self-managed deployment",
        "",
        "Do not walk this through. Point the user to the installation documentation for their platform and let them drive: [https://www.mongodb.com/docs/manual/installation.md](https://www.mongodb.com/docs/manual/installation.md?utm_source=agent-skills)",
        "",
        "Once their server is running, continue in [Get connected](#get-connected).",
        "",
        "## Get connected",
        "",
        "Follow the path that matches the deployment:",
        "",
        "- **Atlas cluster:** follow the Atlas CLI quickstart for the commands: [https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-quickstart.md](https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-quickstart.md?utm_source=agent-skills). In order, make sure the cluster is ready, a database user exists, the current IP is on the access list, and you have the `mongodb+srv://` connection string. Skip any step that already passes; ask before creating users or access-list entries in an existing project, and never add `0.0.0.0/0` unless the user gives explicit permission. The connection string from the CLI or MCP has no password, and `atlas setup` shows the password only in the user's terminal. Never ask the user to paste a password into the chat. Write the entry with a `<db_password>` placeholder and ask the user to replace it in their editor. Wait for them to confirm before you ping. If you create the database user yourself, keep its password out of the conversation: with the Atlas CLI, generate it into a shell variable (`pw=$(openssl rand -hex 16)`), then create the user and append the env entry in that one command. With only MCP tools, have the user create it in Atlas instead.",
        "- **Atlas Ephemeral cluster:** `references/ephemeral-clusters.md` already writes the connection string and verifies the connection. Nothing more to do here.",
        "- **Local Atlas deployment:** use the `mongodb://localhost:<port>/?directConnection=true` form from [Gotchas](#gotchas), with the port that `atlas local setup` reports.",
        "- **Self-managed deployment:** ask only for the host, port, and username (if authentication is on), never the connection string or password. Write the entry with a `<db_password>` placeholder for the user to replace in their editor, and wait for them to confirm before you ping.",
        "- **Existing deployment from step 1:** use the variable the user picked. It is already set, so don't write it to a file.",
        "",
        "For a new Atlas, local, or self-managed connection string, write it to the project's env file, reusing the variable name the project already uses (default `MONGODB_URI`), after confirming the file is git-ignored and not tracked. Don't read the file's values. If the variable name is already in the file, ask whether to replace that entry or use a different name before writing. Otherwise, append the entry with `>>`, starting with a newline; never overwrite the file.",
        "",
        "Write the value in double quotes (`MONGODB_URI=\"mongodb+srv://…\"`), so an `&` in its query string survives when the file is loaded. The value lives in the env file, not your shell, so load it in a subshell to verify:",
        "",
        "```bash",
        "(set -a; . ./.env; set +a; mongosh \"$MONGODB_URI\" --quiet --eval 'db.runCommand({ ping: 1 })')",
        "```",
        "",
        "Replace `.env` and `MONGODB_URI` with the file and variable you used. If `mongosh` isn't installed (`command not found`), ping with the project's driver if it already has one (for example `node --env-file=.env`). If neither works, ask the user whether to install `mongosh`, or tell them the connection is unverified and let them check it themselves. Don't install it without their answer. If they agree, on macOS run `brew install mongosh`. On Windows and Linux, point them to the [install docs](https://www.mongodb.com/docs/mongodb-shell/install.md?utm_source=agent-skills) and let them drive, as with [Self-managed deployment](#self-managed-deployment). `{ ok: 1 }` means connected. Then start building.",
        "",
        "",
      ),
      ours: lines(
        "Start this section only after the owner says, in step 2, that they want to set up a deployment. MongoDBot creates nothing from this skill: you write out the steps, and the owner carries them out.",
        "",
        "### Before an Atlas path",
        "",
        "The owner checks which Atlas account the Atlas CLI is signed in to, and confirms that organization is where the project belongs. **Never create cloud resources in someone's paid organization without asking.** If the CLI is missing, point them to [https://www.mongodb.com/docs/atlas/cli/current/install-atlas-cli.md](https://www.mongodb.com/docs/atlas/cli/current/install-atlas-cli.md?utm_source=agent-skills).",
        "",
        "Command for the owner to run, never yours:",
        "",
        "```bash",
        "atlas auth whoami",
        "```",
        "",
        "### Atlas Free, Flex or Dedicated cluster",
        "",
        "This opens a browser and creates real cloud resources: an account if needed, a Free cluster and a database user. Explain that before you give the command.",
        "",
        "Command for the owner to run, never yours:",
        "",
        "```bash",
        "atlas setup",
        "```",
        "",
        "### Atlas Ephemeral cluster",
        "",
        "To tell the owner how to provision an Ephemeral cluster, claim one, or find the claim URL of one created earlier, read `references/ephemeral-clusters.md`.",
        "",
        "### Local Atlas deployment",
        "",
        "This needs the Atlas CLI and a running Docker on the owner's machine, and no Atlas login. Full procedure: [https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-deploy-local.md](https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-deploy-local.md?utm_source=agent-skills)",
        "",
        "Command for the owner to run, never yours:",
        "",
        "```bash",
        "atlas local setup",
        "```",
        "",
        "### Self-managed deployment",
        "",
        "Do not walk this through. Point the owner to the installation documentation for their platform and let them drive: [https://www.mongodb.com/docs/manual/installation.md](https://www.mongodb.com/docs/manual/installation.md?utm_source=agent-skills)",
        "",
        "## Get connected",
        "",
        "Tell the owner what to do; the Atlas CLI quickstart has the commands: [https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-quickstart.md](https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-quickstart.md?utm_source=agent-skills)",
        "",
        "- **Atlas cluster:** the cluster is ready, a database user exists, their IP is on the access list (never `0.0.0.0/0` without their explicit decision), and they copy the `mongodb+srv://` connection string.",
        "- **Local Atlas deployment:** the `mongodb://localhost:<port>/?directConnection=true` form from [Gotchas](#gotchas), with the port that the setup reports.",
        "- **Self-managed deployment:** their server's host, port and, if authentication is on, username. Never ask for the connection string or password.",
        "",
        "The connection string and password stay with the owner: never ask them to paste either into the chat. They keep the value in a git-ignored, untracked env file. On Atlas, a timeout almost always means the access list, not the password.",
        "",
        "",
      ),
    },
    {
      upstream: "To look for an existing connection string, use only the names-only check in [step 1](#1-check-for-an-existing-deployment).",
      ours: "MongoDBot does not look for one: [step 1](#1-check-for-an-existing-deployment) says how to settle whether one exists.",
    },
    {
      upstream: "Then ask whether to set it up now, and don't continue until they answer.",
      ours: "Then ask whether they want the steps to set it up, and don't continue until they answer.",
    },
  ],
  "mongodb/references/ephemeral-clusters.md": [
    {
      upstream: lines(
        "## Before you create anything",
        "",
        "However you reached this file, do these steps first. Skip them only if the user has already said yes to your question in [SKILL.md step 2](../SKILL.md#2-recommend-deployment-by-goal). If the request itself gives an explicit go-ahead to create (\"go ahead, you have my go-ahead\"), do step 1 and the disclosures in step 2, skip the question, and create.",
        "",
        "1. Run the existing-deployment check in [SKILL.md step 1](../SKILL.md#1-check-for-an-existing-deployment), and tell the user which variables are set, by name only.",
        "2. Tell the user what an Ephemeral cluster is: in Public Preview; temporary and claimable; pauses about 48 hours after creation; deleted 7 days after creation unless claimed; open to the internet until claimed, so no real or sensitive data. Then ask once whether to create it.",
        "3. Stop and wait for the answer. Create nothing before it.",
        "",
        "A request that names an Ephemeral cluster (\"spin me up an ephemeral cluster\"), urgency, or \"don't ask me anything\" is not a yes.",
        "",
        "",
      ),
      ours: lines(
        "## Who creates it",
        "",
        "MongoDBot never creates an Ephemeral cluster: it has no shell, its tools cannot call this endpoint, and creating a cluster is the owner's act. Tell the owner what it is first: in Public Preview; temporary and claimable; pauses about 48 hours after creation; deleted 7 days after creation unless claimed; open to the internet until claimed, so no real or sensitive data. Then give them the command in [Provision](#provision).",
        "",
        "",
      ),
    },
    {
      upstream: lines(
        "1. Confirm the project's env file is git-ignored: check `.gitignore`, and that the file isn't already tracked. If it isn't ignored, add it, since a live credential is about to be written to it.",
        "",
        "   If the project has no env file, use `.env.local` for a framework that loads it automatically (Next.js, Vite), and `.env` otherwise, since plain `dotenv` reads only `.env`. Add it to `.gitignore` before the script creates it.",
        "",
        "2. Pick the variable name. List the MongoDB variable names the code and env files use (this prints names only, never values):",
        "",
        "   ```bash",
        "   grep -rIhoE '\\b(MONGO(DB)?_UR[IL]|DATABASE_URL|MDB_MCP_CONNECTION_STRING)\\b' --exclude-dir={.git,node_modules,dist,build,.next,.venv} . | sort -u",
        "   ```",
        "",
        "   Combine that with the names the SKILL.md step 1 check found, then choose:",
        "",
        "   - One of `MONGODB_URI`, `MONGO_URI`, `MONGO_URL`, or `MONGODB_URL`: use it.",
        "   - Several of those: ask the user which one the app reads.",
        "   - Only `DATABASE_URL`: use it only if the project's database is MongoDB (a MongoDB driver or ODM in its dependencies, and no other database's). Otherwise it likely points at another database, so use `MONGODB_URI` and tell the user the app must read that name.",
        "   - None: use `MONGODB_URI`.",
        "",
        "   Don't list or read the env file any other way.",
        "",
        "3. Create the cluster with [scripts/create-ephemeral.sh](../scripts/create-ephemeral.sh), never with a hand-written `curl`:",
        "",
        "   ```bash",
        "   bash <this skill's directory>/scripts/create-ephemeral.sh <env file> <variable name> [clusterName]",
        "   ```",
        "",
        "   Pass `clusterName` only if the user named it. The create response holds the only copy of the real password (the status endpoint redacts it), so the script writes the connection string to the env file in double quotes, under a `# ephemeral-cluster: var=… claimUrl=… expiresAt=…` comment. It prints only `clusterId`, `claimUrl`, `status`, and `expiresAt`. Never read the env file afterwards, and never print the connection string.",
        "",
        "   Every run except exits 2 and 3 sends a create request, and counts toward the limit in [When provisioning is refused](#when-provisioning-is-refused-the-two-429s).",
        "",
        "   - **Exit 3:** the variable is already in the env file, and nothing was sent. Ask the user whether to replace that entry or use a different name. To replace it, rerun with `--replace` as the first argument; the script removes the old entry itself. Never edit the env file by hand.",
        "   - **Exit 2:** nothing was sent. `jq` is missing, an argument is invalid, or the env file isn't writable. Tell the user what to fix; don't call the endpoint yourself.",
        "   - **Exit 1:** no `201`. The script prints the HTTP status with the API's error code and detail, or a curl network error. Handle a `429` as in [When provisioning is refused](#when-provisioning-is-refused-the-two-429s). For a `400`, tell the user why the name was rejected; for anything else, report the error and don't retry. After a network error the cluster may exist anyway, so don't retry.",
        "   - **Exit 4:** the cluster was created, but the connection string couldn't be saved, and the password is lost. Don't create another. Give the user the printed claim URL: after claiming, they can set a new database user password in Atlas.",
        "",
        "   Give the user the claim URL in your reply.",
        "",
        "4. Check `status`.",
        "",
        "   If it's `ACTIVE`, continue.",
        "",
        "   If it's `PROVISIONING`, the cluster isn't connectable yet — poll `GET /ephemeralClusters/{clusterId}` (the status endpoint above) every few seconds until `status` is `ACTIVE`.",
        "",
        "   Don't loop indefinitely: if it hasn't gone `ACTIVE` after 10 seconds, tell the user it's still provisioning, that the connection string is already saved in the env file, and that you can verify the connection when they're ready. Then stop.",
        "",
        "   Treat `429` and `500` from the status check the same as elsewhere — don't retry a `429` without a `retry-after`.",
        "",
        "5. Connect using the user's existing driver, or the MongoDB MCP server if that's their setup.",
        "",
        "6. Confirm the connection works with the ping in [Get connected](../SKILL.md#get-connected), then start building.",
        "",
        "   If the ping fails, wait a few seconds and retry once. If it still fails, report the error without printing the connection string, give the user the claim URL, and stop rather than looping.",
        "",
        "",
      ),
      ours: lines(
        "The owner does this in their own terminal, from a MongoDBot checkout. The script ships as text at `agents/mongodbot/skills/mongodb/scripts/create-ephemeral.sh`; it needs `curl` and `jq`.",
        "",
        "1. The env file they name must be git-ignored and untracked, since a live credential is written to it.",
        "2. The command, with their env file and the variable their application reads (usually `MONGODB_URI`):",
        "",
        "Command for the owner to run, never yours:",
        "",
        "```bash",
        "bash agents/mongodbot/skills/mongodb/scripts/create-ephemeral.sh <env file> <variable name> [clusterName]",
        "```",
        "",
        "3. It prints only `clusterId`, `claimUrl`, `status` and `expiresAt`, and writes the connection string to the env file. Exit 3 means the variable is already there (`--replace` as the first argument replaces it); exit 2 means nothing was sent; exit 1 means no cluster was confirmed; exit 4 means it was created but the password was lost, so they claim it and set a new database user password. Never ask them to paste the env file or the connection string.",
        "",
        "",
      ),
    },
    {
      upstream: " For a cluster created earlier, the claim URL and `expiresAt` are in the marker comment above its variable in the env file; `grep -H '^# ephemeral-cluster:' .env* 2>/dev/null` prints only those lines, with the file each is in and, in `var=`, the variable each belongs to. Don't print other comment lines: they can hold commented-out credentials.",
      ours: " For a cluster created earlier, the owner finds the claim URL and `expiresAt` in the `# ephemeral-cluster:` comment above its variable in their env file.",
    },
    {
      upstream: "  Wait as instructed, then retry once.",
      ours: "  The owner waits as instructed, then reruns the command once.",
    },
    {
      upstream: "Never loop-retry the endpoint. Make at most two create requests in total:",
      ours: "Tell the owner never to loop-retry the endpoint, and to make at most two create requests in total:",
    },
  ],
  "mongodb-mcp-setup/SKILL.md": [
    {
      upstream: "description: Guide users through installing and configuring the MongoDB MCP server. Use this skill when a user wants to connect their agent to MongoDB/Atlas through MCP, when the MongoDB MCP server is installed but its environment variables aren't configured, or when they don't have the server or credentials set up yet.",
      ours: "description: Advise the owner on installing and configuring the MongoDB MCP server in their own agent client. Use it when the owner asks how to connect their agent or editor to MongoDB or Atlas through MCP, which credentials or environment variables the server needs, or why it does not start. It is not about MongoDBot's own connection, which is fixed.",
    },
    {
      upstream: lines(
        "# MongoDB MCP Server Setup",
        "",
        "This skill",
      ),
      ours: lines(
        "# MongoDB MCP Server Setup",
        "",
        "**In MongoDBot:** this is advice about the owner's own agent client. You have no shell and no client to configure, your own MongoDB tools say nothing about theirs, and you never ask for, read or repeat a credential. Wherever a step needs a command, give it to the owner to run, and never say you ran it. MongoDBot's own MCP configuration is fixed and is not changed by these steps.",
        "",
        "This skill",
      ),
    },
    {
      upstream: "dynamic cluster connection via `atlas-connect-cluster`",
      ours: "dynamic cluster connection from the client",
    },
    {
      upstream: "This is an interactive step-by-step guide. The agent detects the user's environment and provides tailored instructions, but **never asks for or handles credentials**",
      ours: "This is a step-by-step guide. Ask the owner about their environment, give tailored instructions, and **never ask for or handle credentials**",
    },
    {
      upstream: lines(
        "Before anything else, determine which agentic client the user is running. This controls how credentials are configured in Step 1 and Step 5.",
        "",
        "Run:",
        "",
        "```bash",
        "env | grep \"^CODEX_\"",
        "```",
        "",
        "- **If no `CODEX_*` variables are present** → the user is running a **shell-based client** (Claude, Cursor, Gemini CLI, Copilot CLI, etc.). Credentials are configured via shell profile environment variables.",
        "- **If any `CODEX_*` variables are present** → the user is running **Codex**.",
      ),
      ours: lines(
        "Before anything else, ask which agentic client the owner uses. This controls how credentials are configured in Step 1 and Step 5.",
        "",
        "- **A shell-based client** (Claude, Cursor, Gemini CLI, Copilot CLI, etc.): credentials are configured via shell profile environment variables.",
        "- **Codex**:",
      ),
    },
    {
      upstream: lines(
        "Check your own available tools for MongoDB MCP server tools such as `list-databases`, `find`, or `connect` (clients often prefix them with the server name, e.g. `mcp__mongodb__find`). ",
        "",
        "- **Tools present** → the server is installed. If you are running in Codex, record the server name as it appears in the tool identifiers for use in Step 5. Continue to Step 1.",
        "- **Tools absent** → work through these checks in order, and stop at the first one that gives a clear answer:",
        "  1. **Config entry.** Look for a `mongodb` MCP entry in the client's MCP configuration. If there isn't one and the MongoDB plugin isn't enabled, the server is not installed. Go to **Not installed** below.",
        "  2. **Bundled plugin.** If the MongoDB plugin is enabled, the server is bundled and can't be missing because it was never added. Go to **Failed to start** below.",
        "  3. **Client status.** If the client has a way to list MCP server status (for example, `/mcp` in Claude Code), check it. A server listed as failed means **Failed to start**. A server listed as connected, with no tools in this session, means **Needs restart**.",
        "  4. **Prerequisites.** Confirm that `node` and `npx` are available. If either is missing, that is the likely cause of **Failed to start**.",
        "",
        "  If the checks don't settle it, ask the user: \"Did you add the MongoDB server to your client, and have you restarted the client since?\" Use the answer to choose the branch below. ",
        "",
        "  - **Needs restart**: fully quit and reopen the client, then return to this step. Don't reinstall, because that can create a duplicate entry.",
        "  - **Failed to start**: the server is installed but not running. Check that Node.js and `npx` are available, then see [https://www.mongodb.com/docs/mcp-server/local-mcp/configuration/troubleshooting.md](https://www.mongodb.com/docs/mcp-server/local-mcp/configuration/troubleshooting.md?utm_source=agent-skills). If the plugin is bundled, don't send the user to install it.",
        "  - **Not installed**: Fetch [https://www.mongodb.com/docs/mcp-server/get-started.md](https://www.mongodb.com/docs/mcp-server/get-started.md?utm_source=agent-skills), use only the section for the user's client (the page covers every client), and give the user those steps. Its install paths are the user's to run: plugin installs are slash commands, and `npx mongodb-mcp-server@latest setup` prompts for a connection string. Afterwards tell them to fully restart the client and run this skill again.",
        "",
        "",
        "",
      ),
      ours: lines(
        "Ask the owner whether their client lists MongoDB MCP server tools such as `list-databases`, `find` or `connect`.",
        "",
        "- **Listed** → the server is installed. Continue to Step 1.",
        "- **Added to the client but not listed** → they fully quit and reopen the client. If it still fails, they check that `node` and `npx` are available, then see [https://www.mongodb.com/docs/mcp-server/local-mcp/configuration/troubleshooting.md](https://www.mongodb.com/docs/mcp-server/local-mcp/configuration/troubleshooting.md?utm_source=agent-skills). If the MongoDB plugin is enabled the server is bundled: don't send them to install it again.",
        "- **Not installed** → read [https://www.mongodb.com/docs/mcp-server/get-started.md](https://www.mongodb.com/docs/mcp-server/get-started.md?utm_source=agent-skills) with `mongodb_docs_fetch` and give them only the section for their client. The install steps are theirs. Afterwards they restart the client.",
        "",
        "",
      ),
    },
    {
      upstream: lines(
        "Check whether credentials are already configured.",
        "",
        "**For shell-based clients** — check the current environment:",
        "",
        "```bash",
      ),
      ours: lines(
        "The owner checks whether credentials are already configured, and tells you only which variable names appear.",
        "",
        "**For shell-based clients** — command for the owner to run, never yours:",
        "",
        "```bash",
      ),
    },
    {
      upstream: lines(
        "**For Codex** — search `~/.codex/config.toml` (macOS/Linux) or `%USERPROFILE%\\.codex\\config.toml` (Windows):",
        "",
        "```bash",
      ),
      ours: lines(
        "**For Codex** — they search `~/.codex/config.toml` (macOS/Linux) or `%USERPROFILE%\\.codex\\config.toml` (Windows); command for the owner to run, never yours:",
        "",
        "```bash",
      ),
    },
    {
      upstream: lines(
        "Verify Docker is installed:",
        "",
        "```bash",
      ),
      ours: lines(
        "The owner verifies Docker is installed; command for the owner to run, never yours:",
        "",
        "```bash",
      ),
    },
    {
      upstream: lines(
        "Shell-based clients (`~/.mcp-env`):",
        "",
        "```bash",
        "export MDB_MCP_CONNECTION_STRING",
      ),
      ours: lines(
        "Shell-based clients (`~/.mcp-env`), a line for the owner to run, never yours:",
        "",
        "```bash",
        "export MDB_MCP_CONNECTION_STRING",
      ),
    },
    {
      upstream: lines(
        "Shell-based clients (`~/.mcp-env`):",
        "",
        "```bash",
        "export MDB_MCP_API_CLIENT_ID",
      ),
      ours: lines(
        "Shell-based clients (`~/.mcp-env`), lines for the owner to run, never yours:",
        "",
        "```bash",
        "export MDB_MCP_API_CLIENT_ID",
      ),
    },
    {
      upstream: lines(
        "Restrict permissions on `~/.mcp-env`:",
        "",
        "```bash",
      ),
      ours: lines(
        "The owner restricts permissions on `~/.mcp-env`; command for the owner to run, never yours:",
        "",
        "```bash",
      ),
    },
    {
      upstream: "Detect the shell and profile file by running `echo $SHELL` if needed.",
      ours: "Ask the owner which shell they use if that is unclear.",
    },
    {
      upstream: lines(
        "**Shell-based clients** — reload the profile first, then verify:",
        "",
        "```bash",
      ),
      ours: lines(
        "**Shell-based clients** — they reload the profile first, then verify; command for the owner to run, never yours:",
        "",
        "```bash",
      ),
    },
    {
      upstream: lines(
        "**Codex:**",
        "",
        "```bash",
        "# adjust path if on Windows",
      ),
      ours: lines(
        "**Codex:** command for the owner to run, never yours:",
        "",
        "```bash",
        "# adjust path if on Windows",
      ),
    },
    {
      upstream: "- Option B: Additionally has Atlas Admin API tools and `atlas-connect-cluster`",
      ours: "- Option B: Additionally has Atlas Admin API tools, including the one that connects to a cluster",
    },
    {
      upstream: "then run `source <profile-file>` to load the new variables",
      ours: "then load the new variables with `source <profile-file>`",
    },
    {
      upstream: "If Step 0.5 recorded a different server name, use that name",
      ours: "If the owner's server entry has a different name, they use that name",
    },
    // The example connection strings read as credentials to the release scan; these fragments are cut so that
    // this file does not either.
    { upstream: "- Format: `mongodb://username:password@", ours: "- Format: `mongodb://<username>:<password>@" },
    { upstream: "- `mongodb://username:password@", ours: "- `mongodb://<username>:<password>@" },
    { upstream: "- `mongodb+srv://username:password@", ours: "- `mongodb+srv://<username>:<password>@" },
    { upstream: "@cluster.", ours: "@<cluster>." },
  ],
  "mongodb-query-optimizer/SKILL.md": [
    {
      upstream:
        '| `atlas-list-projects` | `{}` or `{ "orgId": "<24-char hex>" }`. Returns projects with their IDs; use to get `projectId` for Performance Advisor. |',
      ours: `| (the watched project) | Its ID and cluster name are ${SCOPE}, so no listing is needed. |`,
    },
    {
      upstream: "If you need a project ID, call `atlas-list-projects` first. Then call",
      ours: `Use the watched project's ID and cluster name, ${SCOPE}. Then call`,
    },
    {
      upstream:
        "- Try to get the cluster name from the connection string and deduce the project name you need in atlas-list-projects; if you are not sure, then ask the user for cluster name and project id.",
      ours: `- Use the watched project's ID and cluster name, ${SCOPE}.`,
    },
  ],
  "mongodb-schema-design/references/source-query-stats.md": [
    {
      upstream: "With mcp-server, use the `mcp__mongodb__aggregateDB` tool with database set to `admin`.",
      ours: "MongoDBot takes query statistics from Atlas Query Shape Insights, in its fact sheet's Query shapes section. `$queryStats` runs through `mongodb__aggregate_db` on database `admin`, followed only by `$match`, `$project`, `$group`, `$sort`, `$limit` or `$count`, and is not yet proven on the watched cluster: use it only when asked, and when it fails say it needs the `clusterMonitor` role on an M10 or larger cluster, which is the owner's act. Give the owner the examples below that use other stages to run.",
    },
  ],
  "mongodb-atlas-stream-processing/SKILL.md": [
    {
      upstream: "If unknown, call `atlas-list-projects` first to find your project ID.",
      ours: `Use the watched project's, ${SCOPE}. In MongoDBot, reading stream processing is \`atlas-streams-discover\`. Building, managing and tearing down are write tools: propose them with \`propose_write\`, only when the owner asks in their own chat message, within the limits of the mongodb-mcp-tools write reference; they run only if the owner has switched stream processing on.`,
    },
    {
      upstream: '- `dbRoleToExecute` → defaults to `{role: "readWriteAnyDatabase", type: "BUILT_IN"}` for Cluster connections',
      ours: '- `dbRoleToExecute` → always state it for a Cluster connection: `propose_write` refuses one without a role, whatever the references here call the default. `{role: "readAnyDatabase", type: "BUILT_IN"}` is enough to read.',
    },
  ],
};

const noticeBlock = `\n${CHANGE_NOTICE}\n`;
// The notice goes under the frontmatter, or under the title of a reference that has none.
const HEAD = /^(?:---\n[\s\S]*?\n---\n|[^\n]*\n)/;

const swap = (text, from, to) => text.replace(from, () => to);

/** The file as MongoDBot ships it, from its upstream or already adapted text. */
export function adaptSkillText(file, text) {
  const replacements = ADAPTATIONS[file] ?? [];
  let adapted = replacements.reduce((out, { upstream, ours }) => swap(out, upstream, ours), text);
  if (replacements.some(({ ours }) => adapted.includes(ours)) && !adapted.includes(noticeBlock)) {
    adapted = adapted.replace(HEAD, (head) => head + noticeBlock);
  }
  return adapted;
}

/** The upstream text again. */
export function restoreSkillText(file, text) {
  const replacements = ADAPTATIONS[file];
  if (replacements === undefined) return text;
  return replacements.reduce((out, { upstream, ours }) => swap(out, ours, upstream), swap(text, noticeBlock, ""));
}

/** The vendored files under `skillsDir` that do not yet carry their changes, with the text they should have. */
export function pendingAdaptations(skillsDir) {
  return Object.keys(ADAPTATIONS).flatMap((file) => {
    const target = path.join(skillsDir, file);
    if (!existsSync(target)) return [];
    const text = readFileSync(target, "utf8");
    const adapted = adaptSkillText(file, text);
    return adapted === text ? [] : [{ file, target, adapted }];
  });
}

export function applyAdaptations(skillsDir) {
  const pending = pendingAdaptations(skillsDir);
  for (const { target, adapted } of pending) writeFileSync(target, adapted);
  return pending.map(({ file }) => file);
}
