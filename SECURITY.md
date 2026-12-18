# Security

## Reporting a vulnerability

Report it privately through GitHub: open this repository's **Security and quality** tab (it may be under the three-dot menu), choose **Report a vulnerability**, and fill in the form ([GitHub's instructions](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)). If the button is not there, private reporting is not switched on: open an issue that asks for a private channel and says nothing about the problem itself.

Say what an attacker needs, what they get, and how to reproduce it with invented data. Leave out keys, tokens, connection strings, the chat page's address and anything read from a real cluster.

## What is worth reporting

- A change to the watched Atlas project that runs without an Approve press, or that differs from the card that was approved.
- A read or write outside the one project, cluster and database that are configured, other than the scratch database in the owner's chat and the daily size check, which lists every database and reads the object count and index size of up to 25 of them.
- A credential reaching the agent, a log, a message or a process that should not hold it.
- A message or card that the local runner accepts although it was planted, changed or replayed.
- A tool that spends money, creates resources, or upgrades, pauses or resumes the cluster running while its switch is off, or without your Approve.
- A drop of a database or collection, a `delete-many`, an `update-many`, a rename, or a cluster upgrade, pause or resume that reaches Approve when your whole chat message was not its confirmation line, or a scheduled check getting a card to drop an index that is unique, TTL, text, geospatial, search, partial, sparse, wildcard or has a collation.
- The agent's file tools reading or searching anything but its skill and reference folders, `/large_tool_results/` and `conversation_history/`.
- The local MCP server reaching the stack's own database, or changing a deployment that is not a scratch deployment.
- A way into the local chat page without its key.

[The README](README.md#what-it-will-not-do) and [limits](docs/limits.md) list what is already known, among them that the agent's process can write the local database. A way past what they say still holds is worth reporting.

## Choices to know about

- **Telegram notices send fixed lines out.** With `_telegramNotify` in `values.json`, the runner and the health check send Telegram your chat id and one of a few fixed lines that say what kind of thing is on the chat page, never text from the agent, a Function, a tool or the database ([what leaves your computer](docs/configuration.md#telegram-notices)). Anyone who can read your Telegram chat learns when those things happened.
- **The runner reads the agent's two MCP keys.** To tell whether Atlas still accepts them, the health check and the runner read `ATLAS_MCP_CLIENT_ID` and `ATLAS_MCP_CLIENT_SECRET` from your clone's `agents/mongodbot/.env` once a stack has been started from that clone, and otherwise from `secrets.env`.
- **The agent image installs with scripts on.** The image installs from `agents/mongodbot/package-lock.json` with `npm ci`, and the Dockerfile template of the Agent Engine CLI (read at 0.1.128) passes no `--ignore-scripts`, so a dependency's install script runs when the image is built.

## Versions

MongoDBot is experimental. Only the newest commit of the default branch receives fixes.
