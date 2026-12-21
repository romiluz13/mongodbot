# MongoDBot

## Set MongoDBot up for someone

When the user asks to install, set up or fix MongoDBot, you drive it. Run every command from the top of the clone.

1. `pnpm install`, then `pnpm run doctor`. Install what it reports missing (Node, Docker or Podman, the Agent Engine CLI, the Atlas CLI), asking before each install.
2. `pnpm run onboard -- --status` lists the questions, which are answered, and which are secrets.
3. Ask the user every unanswered question that is not a secret, in plain words and with a recommendation. Before `changes=full`, say what it means: a second sign-in with the Project Owner role, held only by the runner and used for one change at a time after they tap Approve. Pass the answers with `pnpm run onboard -- --set name=value` (repeat `--set` for several). `timeZone` has a detected default the user can accept. A question marked `personOnly` and every secret are answered by the user in step 4. If they chose `changes=none` and later want changes, set `changes=full` and run step 4 again. To correct any other answer, pass it again with `--set` (`projectId`, `clusterName`, `databaseName`, `timeZone`, `updates`, `fixCards`) and run step 4; a wrong key or sign-in is asked again by step 4 itself.
4. Then ask the user to run `pnpm run onboard` in their own terminal. It asks only for what is left (keys, and a Telegram bot token if they want notices on their phone, at hidden prompts, and the Atlas and Agent Engine sign-ins in their browser) and then builds and starts everything. **Never ask for a key or secret in the chat, pass one on a command line, or read `.env` or `secrets.env`.**
5. When they say it finished, run `pnpm run doctor` and fix each line it reports, then have them open the chat page and ask *Is anything wrong with my cluster?*

A step that fails says so and keeps what was entered; fix the cause and run the same command again. Report every failure to the user with the line that names it.

## Working on the code

Before changing memory, a tool or an `agent.yaml`, load the [`atlas-agent-engine-docs`](https://github.com/mongodb/agents/tree/4eea8f3309a4212d0b47095583a2c847f9e60093/.agents/skills/atlas-agent-engine-docs) and [`atlas-agent-engine`](https://github.com/mongodb/agents/tree/4eea8f3309a4212d0b47095583a2c847f9e60093/.agents/skills/atlas-agent-engine) skills if your harness has them, and read the current page at https://www.mongodb.com/docs/agentengine (index: `llms.txt`). Quote the passage the change rests on; where the documentation is silent, say so and prove the behaviour against the installed SDK or a running stack.

Neither skill is in this tree. They ship in MongoDB's public [mongodb/agents](https://github.com/mongodb/agents) repository under `.agents/skills`; the links above pin the commit they were read at.

The checkpoint gate (`pnpm --filter mongodbot test:gate`) runs in `agents/mongodbot` and needs Docker; `sh scripts/gate.sh` from the root runs the release scan and then that gate.

Terms are defined in [GLOSSARY.md](GLOSSARY.md), decisions in [docs/adr](docs/adr).
