---
name: mongodb
description: Front door for MongoDB and MongoDB Atlas advice. Use it when the owner asks which database, deployment type or Atlas tier to use, how to create, set up or connect to a MongoDB or Atlas deployment (a throwaway or prototype one included), or a general MongoDB question that no other skill covers. For schema design, queries, optimization, search, stream processing, connection tuning, MCP server setup or queryable encryption sizing, read that skill instead. MongoDBot has no shell and creates nothing from this skill.
license: Apache-2.0
metadata:
  version: "1.0.3"
  labelText: "Choose, set up, or connect to MongoDB and MongoDB Atlas, and find the right skill for your task."
---

_Changed from mongodb/agent-skills for MongoDBot: see VENDORED.md in the skills folder._

# MongoDB

**In MongoDBot:** you have no shell, you install nothing and you read nothing on the owner's machine. This skill is advice to the owner: give them each command below to run themselves, and never say you ran one. A change to the watched deployment goes through `propose_write`.

MongoDB is the intelligent data platform that has a document database for live operational data and agent memory, plus full-text Search, Vector Search, Voyage AI embedding and reranking models for retrieval, Atlas Stream Processing, and event-driven Triggers/Functions.

Run it as MongoDB Atlas, the managed service on AWS, Google Cloud, and Azure, or self-managed on the user's own infrastructure with Enterprise Advanced or Community. The document model and query API are the same everywhere.

Give a recommendation, not a menu. MongoDB APIs and features evolve, always fetch current docs over relying on training data. See [Fetch relevant docs](#fetch-relevant-docs) and [Gotchas](#gotchas).

Never print environment variable or env file values, not even to check them. MongoDBot does not look for one: [step 1](#1-check-for-an-existing-deployment) says how to settle whether one exists.

## Route by task

Use only the skills named here. Follow every row that matches part of the task; where rows overlap, pick the most specific.

| The user wants to… | Go to |
| --- | --- |
| Get a database, or choose between Atlas, local, and self-managed deployments | [Recommend a deployment](#recommend-a-deployment) |
| Model application data: choose document shapes, decide when to embed or reference, migrate relational data, avoid unbounded arrays, enforce validation, or model time-series data. | `mongodb-schema-design` skill |
| Describe a question in plain English and get a safe, read-only MongoDB find query or aggregation pipeline. | `mongodb-natural-language-querying` skill |
| Diagnose or improve a slow query, select or validate indexes, interpret explain() output, or use Atlas Performance Advisor recommendations. | `mongodb-query-optimizer` skill |
| Build full-text, semantic/vector, or hybrid search, including: RAG, autocomplete, typo tolerance, fuzzy matching, and relevance tuning. | `mongodb-search-and-ai` skill |
| Build or troubleshoot real-time stream processing, including Kafka, S3, Lambda, change-stream, source, and sink integrations. | `mongodb-atlas-stream-processing` skill |
| Configure driver connection pools and timeouts, reuse clients in serverless environments, or troubleshoot connection errors. | `mongodb-connection` skill |
| Configure, authenticate, or troubleshoot credentials for a local MongoDB MCP Server. | `mongodb-mcp-setup` skill |
| Estimate the storage and memory cost of Queryable Encryption on a collection. | `mongodb-qe-size-estimation` skill |
| Anything else in MongoDB: CRUD, aggregation syntax, transactions, change streams, drivers and ODMs (Node, PyMongo, Mongoose, Go, Java, C#) | Answer from current docs via [Fetch relevant docs](#fetch-relevant-docs) |

When the task matches one of the skills listed, read that skill's `SKILL.md` with `read_file`: every one listed ships with MongoDBot. Then answer the owner's task using both. You cannot install or update skills: MongoDBot's weekly update does that.

## Fetch relevant docs

When you need MongoDB docs, search with `search_knowledge`, and read a page with `mongodb_docs_fetch`. For a page this skill doesn't link to directly, look it up in one of the `llms.txt` indexes below instead of guessing a URL. Append `?utm_source=agent-skills` to every `mongodb.com/docs` URL you fetch, or `&utm_source=agent-skills` if the URL already has a query string.

1. **Pick an index.** Use the product index if you know the area. Otherwise, use the top-level index:
   - Top-level (every page): `https://www.mongodb.com/docs/llms.txt`
   - MCP Server: `https://www.mongodb.com/docs/mcp-server/llms.txt`
   - MongoDB Vector Search: `https://www.mongodb.com/docs/vector-search/llms.txt`
   - MongoDB Search: `https://www.mongodb.com/docs/search/llms.txt`
   - Drivers: `https://www.mongodb.com/docs/drivers/llms.txt`
   - Atlas: split into `https://www.mongodb.com/docs/atlas/atlas-1-llms.txt` through `atlas-3-llms.txt`; there is no bare `atlas/llms.txt`
2. **Fetch the relevant pages.** Choose the pages whose descriptions are relevant to the user's task and product area, and fetch each URL as listed. Index URLs are already markdown.
  Pages with tabbed content (language, OS, deployment type) accept `?tabs=<id>` for one tab or `?allTabs=true` for all of them.

If a fetch fails or a page is missing from the index, say so and fall back to the nearest product index rather than inventing a URL or a command.

## Recommend a deployment

First, discard any option the feature can't do. Never recommend or offer:

- An Ephemeral cluster in a chosen region, provider, or tier. It is always the Free tier on AWS us-east-1.
- Stream Processing on an unclaimed Ephemeral cluster or a local Atlas deployment. It needs an Atlas project.

Then rank what's left. When signals conflict, the higher rule wins:

1. **Safety.** Check for an existing deployment, don't create resources in a paid organization without asking, warn before real or sensitive data goes on an unclaimed Ephemeral cluster, don't print secrets or ask for a password in chat, don't write a connection string to a tracked file, don't add `0.0.0.0/0` without explicit permission, don't run `atlas setup` or `atlas auth login` yourself, and ask before provisioning, installing, or creating users or access-list entries. Starting any database counts, even a throwaway test instance (`docker run`, `docker compose up`, `atlas local setup`, `brew`/`apt install`, `mongod`). An explicit instruction never overrides these. The data warning is about what goes on the cluster, not which deployment to use: if the user asked for an Ephemeral cluster, keep it, warn them, and let them decide; don't offer Docker or a local deployment instead.
2. **Explicit instruction.** The user names a deployment, or says not to reuse what they have. This picks the deployment but doesn't authorize provisioning: "spin me up an ephemeral cluster" or "don't ask me anything" isn't a yes; an explicit go-ahead to create is, in the request or as the answer to your step 2 question.
3. **Hard constraint.** A requirement the deployment must meet: data beyond Free cluster limits, a production workload, offline work, or compliance.
4. **Blocker.** Something that stops a path today: the user can't sign in, the Atlas CLI is missing, Docker isn't running, or Ephemeral provisioning was refused.
5. **Goal.** The row in [step 2](#2-recommend-deployment-by-goal) that matches what they're trying to do.
6. **Default.** An Atlas Free cluster.

When a higher rule overrides a lower one, say in one sentence what the lower one costs the user, for example that a Free cluster won't hold their 150 GB.

### 1. Check for an existing deployment

MongoDBot cannot look at the owner's machine, shell or env files, and does not try. The watched deployment under Scope in your instructions already exists. When the question is about a new database, ask the owner whether they mean to use a deployment they already have or a new one. A request for a new database isn't an explicit request for a new deployment: MongoDB creates databases on first write. Never ask for a connection string or a password.

### 2. Recommend deployment by goal


| Their goal | Recommend | Why |
| --- | --- | --- |
| Ship an application they intend to keep | Atlas Free cluster to start | The default. A persistent, managed deployment that grows past Free cluster limits and includes the Atlas services. |
| Evaluate MongoDB, or assess production requirements | Atlas Free cluster | Free cluster limits fit most evaluations. Ask a follow-up only when workload, capacity, availability, or compliance requirements point to a Flex or Dedicated cluster. |
| Build RAG, semantic, or full-text search | Atlas Free cluster to start | MongoDB Search and Vector Search are fully managed on Atlas; self-managed support needs extra setup. |
| Build streaming or event pipelines | Atlas Free cluster to start | Stream Processing is cloud-only and bills per running stream processor even on a Free cluster. Free cluster throughput limits suit testing, not sustained streams. |
| Run a production workload | Atlas Dedicated cluster | Free clusters are shared and limited to 512 MB. This size limit makes them unsuitable for production workloads. |
| Develop offline, or run Atlas locally | Local Atlas deployment | Runs on Docker and supports local development workflows, including MongoDB Search and Vector Search. |
| Operate MongoDB themselves, on their own machine or infrastructure | Self-managed deployment | The user explicitly wants to manage all aspects of their deployment. They own upgrades, backups, monitoring, and security. |
| Prototype MongoDB, POC, demo, or hackathon project | Atlas Ephemeral cluster | A live, claimable Atlas connection with no signup, even when Docker is available locally. Temporary, and open to the internet until claimed, it is not for production, sensitive data, or long-lived work. |
| Get a database with no login or authentication | Atlas Ephemeral cluster | Provisions with no Atlas account, CLI, or login. The user can claim it into an Atlas account later to keep their work. |

When you recommend a Free, Flex, or Dedicated cluster, tell the owner to check which Atlas account and organization they would create it in. The paid-organization rule in [Before an Atlas path](#before-an-atlas-path) applies.

Tell the user which deployment you recommend and why it fits their goal. If they only asked for advice, stop here.

Then ask whether they want the steps to set it up, and don't continue until they answer. Continue to [Provision the deployment](#provision-the-deployment) only on a yes; if they want a different deployment, recommend that row and ask again.

## Provision the deployment

Start this section only after the owner says, in step 2, that they want to set up a deployment. MongoDBot creates nothing from this skill: you write out the steps, and the owner carries them out.

### Before an Atlas path

The owner checks which Atlas account the Atlas CLI is signed in to, and confirms that organization is where the project belongs. **Never create cloud resources in someone's paid organization without asking.** If the CLI is missing, point them to [https://www.mongodb.com/docs/atlas/cli/current/install-atlas-cli.md](https://www.mongodb.com/docs/atlas/cli/current/install-atlas-cli.md?utm_source=agent-skills).

Command for the owner to run, never yours:

```bash
atlas auth whoami
```

### Atlas Free, Flex or Dedicated cluster

This opens a browser and creates real cloud resources: an account if needed, a Free cluster and a database user. Explain that before you give the command.

Command for the owner to run, never yours:

```bash
atlas setup
```

### Atlas Ephemeral cluster

To tell the owner how to provision an Ephemeral cluster, claim one, or find the claim URL of one created earlier, read `references/ephemeral-clusters.md`.

### Local Atlas deployment

This needs the Atlas CLI and a running Docker on the owner's machine, and no Atlas login. Full procedure: [https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-deploy-local.md](https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-deploy-local.md?utm_source=agent-skills)

Command for the owner to run, never yours:

```bash
atlas local setup
```

### Self-managed deployment

Do not walk this through. Point the owner to the installation documentation for their platform and let them drive: [https://www.mongodb.com/docs/manual/installation.md](https://www.mongodb.com/docs/manual/installation.md?utm_source=agent-skills)

## Get connected

Tell the owner what to do; the Atlas CLI quickstart has the commands: [https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-quickstart.md](https://www.mongodb.com/docs/atlas/cli/current/atlas-cli-quickstart.md?utm_source=agent-skills)

- **Atlas cluster:** the cluster is ready, a database user exists, their IP is on the access list (never `0.0.0.0/0` without their explicit decision), and they copy the `mongodb+srv://` connection string.
- **Local Atlas deployment:** the `mongodb://localhost:<port>/?directConnection=true` form from [Gotchas](#gotchas), with the port that the setup reports.
- **Self-managed deployment:** their server's host, port and, if authentication is on, username. Never ask for the connection string or password.

The connection string and password stay with the owner: never ask them to paste either into the chat. They keep the value in a git-ignored, untracked env file. On Atlas, a timeout almost always means the access list, not the password.

## Gotchas

- `atlas deployments` **is deprecated** (Atlas CLI 1.52.0). Use `atlas local` or `atlas clusters`.
- **Connection string forms.** Atlas is `mongodb+srv://<user>:<pass>@<host>/`; using `+srv` locally fails DNS lookup. Local is `mongodb://localhost:<port>/`. `atlas local` deployments additionally need `?directConnection=true`, because they are single-node replica sets; a plain standalone `mongod` does not.
- **IP access list is the most common Atlas connection failure** — a timeout usually means the IP is not allowed, not that the password is wrong.
- **Free cluster (M0) limits**: 512 MB including indexes, 500 connections, ~100 ops/sec. Free clusters allow 3 MongoDB Search and Vector Search indexes total (Flex allows 10). Moving to a higher tier rebuilds them.
- **`$vectorSearch` must be the first stage** of its pipeline, and cannot run inside a `$lookup` sub-pipeline, a `$facet` stage, or a view definition. To match documents across collections by meaning, run `$vectorSearch` on one collection and `$lookup` from its results. Route the design to the `mongodb-search-and-ai` skill.
- **Percent-encode** any `@`, `:`, `/`, or `%` in connection string credentials.
