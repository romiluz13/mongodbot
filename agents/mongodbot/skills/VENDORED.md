# Vendored skills

Nine skills in this folder are copied from MongoDB's official agent skills repository, unchanged but for the lines listed under "Changes to the copied files".

- Repo: https://github.com/mongodb/agent-skills, path `skills`
- Branch: main (the default branch), newest commit when fetched
- Commit: 8ac2ad547e92e29c2c4e4ceb692088a214e14967 (2026-12-16, "fix(mongodb): keep credentials out of the conversation (Snyk W007) (#116)")
- Fetched: 2026-12-18
- Licence: Apache-2.0. The repo's `LICENSE` is kept here as `LICENSE` (byte-identical to the one at the repo root); each SKILL.md also carries `license: Apache-2.0`. The repo has no NOTICE file. The changed files say so themselves and are listed below.

| Skill | Version in its frontmatter |
|---|---|
| mongodb | 1.0.3 |
| mongodb-atlas-stream-processing | 1.1.0 |
| mongodb-connection | 1.1.0 |
| mongodb-mcp-setup | 1.1.1 |
| mongodb-natural-language-querying | 1.1.0 |
| mongodb-qe-size-estimation | 1.1.0 |
| mongodb-query-optimizer | 1.1.0 |
| mongodb-schema-design | 1.1.0 |
| mongodb-search-and-ai | 1.1.0 |

The front-door `mongodb` skill (added upstream in ff9a882 on 2026-11-19) and `mongodb-mcp-setup` are written for a coding agent that runs commands and configures its own client. MongoDBot has neither, so here they are advice to the owner: every command in them is marked as the owner's, ephemeral cluster creation included, and `mongodb/scripts/create-ephemeral.sh` ships as text that nothing here runs.

Where a skill tells the agent to run a write tool directly or to wait for the user's "yes", MongoDBot's rules win: the system prompt (packages/mongodbot-agent/src/systemMessage.ts) tells the agent to call `propose_write` instead. The vendored files are not edited for this.

## Changes to the copied files

Where a copied skill sends the agent to a tool or a shell MongoDBot does not hold, the lines are replaced:

| File | Change |
|---|---|
| mongodb-query-optimizer/SKILL.md | the project and cluster come from the agent's configured scope (a tool table row and two steps) |
| mongodb-schema-design/references/source-query-stats.md | query statistics come from Atlas Query Shape Insights; `$queryStats` runs only through `mongodb__aggregate_db`, with shaping stages, and is not yet proven on the watched cluster |
| mongodb-atlas-stream-processing/SKILL.md | the same for the project ID, that stream processing is only read (the approval gate runs no stream change), and that a cluster connection's role must be stated |
| mongodb/SKILL.md | narrower description; the agent runs, installs, inspects and creates nothing: other skills are read, not installed, and every command is the owner's |
| mongodb/references/ephemeral-clusters.md | creating a cluster is the owner's act: the agent explains it and gives the command |
| mongodb-mcp-setup/SKILL.md | advice about the owner's own client: the agent asks instead of detecting, and every command is the owner's; the example connection strings name `<username>`, `<password>` and `<cluster>` as placeholders, which the release scan does not take for a credential |

Each changed file also carries a one-line notice under its frontmatter, or under its title where it has none. The replacements are exact strings in `../scripts/vendoredSkillAdaptations.mjs`. `node scripts/generate-mcp-tools-skill.mjs`, which a skills update runs after copying, puts them back into a fresh copy. A replacement whose upstream text has gone does nothing. When all of a file's replaced lines are gone upstream the copy is taken as it is, and the checks below fail only if it still names a removed tool.

The other folders here are not from this repo: `watch-mode` and `mongodb-mcp-tools` are MongoDBot's own (`mongodb-mcp-tools` is generated, see below).

## Checking and updating

`src/agent_mongodbot/vendoredAgentSkills.test.ts` compares every file, with those changes undone, with `src/agent_mongodbot/fixtures/mongodb-agent-skills-8ac2ad5.git-blobs`, the git blob ids of that commit (`git ls-tree -r 8ac2ad5`), and `src/agent_mongodbot/skillToolNames.test.ts` fails when any skill names a tool MongoDBot removed. To update: clone the repo, copy the same folders from `skills/`, write a new manifest from `git ls-tree -r <sha>`, change the commit, date and file name here and in the test, and run `node scripts/generate-mcp-tools-skill.mjs`.

## mongodb-mcp-tools (generated)

`mongodb-mcp-tools/SKILL.md` and its `references/read-tools.md` and `references/write-tools.md` are written from `mcp-tools.catalogue.json` by `node scripts/generate-mcp-tools-skill.mjs`; do not edit them by hand. `SKILL.md` holds the instructions and an index of the tools, the references hold one entry per tool. `src/agent_mongodbot/mcpToolsSkill.test.ts` fails when they and the catalogue disagree.

The tool names, descriptions, argument names and annotations in `../mcp-tools.catalogue.json`, and so in these generated files, are the hosted MongoDB MCP server's own, read from its tool list on the date the catalogue records. Those descriptions come from [mongodb-mcp-server](https://github.com/mongodb-js/mongodb-mcp-server) (Apache-2.0, MongoDB, Inc.).

## mongodb-diagnose (reference copy, not a skill the agent loads)

`../reference/mongodb-diagnose/` is the source `watch-mode` adapts. It is kept outside this folder because the agent loads every skill folder here, and that skill drives tools of its own plugin, which MongoDBot does not have.

- Repo: https://github.com/romiluz13/mongodb-diagnose, path `plugins/mongodb-diagnose/skills/mongodb-diagnose`, plus the repo root's `LICENSE` and `docs/design.md`, and six files of `plugins/mongodb-diagnose/gateway`
- Pinned commit: ca545e5e3445fa31481e1b13866ef854be456080 (2026-12-26, version 2.0.0-beta.1)
- Licence: MIT, kept beside it as `LICENSE`. Nothing was modified.
- Why the gateway files are here: in 2.0 the skill is short and the judgement is in code. `survey.py` (waiting, working and harmless scans), `slowlog.py`, `explain.py`, `referee.py` (index advice), `score.py` (whether a fix worked) and `shapes.py`, which the first and fourth use, are what `watch-mode` takes its rules from. They are text to compare with: MongoDBot runs no Python. The other gateway files (its server, its connection, its case folder and report) hold no rule used here, so they are left out, and these six do not run without them.
- What `watch-mode` leaves out: Diagnose's tools, its case folder and report, and running a query after asking a person. `watch-mode` reads through MongoDBot's own tools, answers with the result contract, and a change goes through `propose_write`, the second check and the owner's approval.

`src/agent_mongodbot/vendoredDiagnose.test.ts` compares every file with `src/agent_mongodbot/fixtures/mongodb-diagnose-ca545e5.git-blobs`.
