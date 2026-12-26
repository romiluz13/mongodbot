# Contributing

MongoDBot is experimental. Open an issue before a large change, so the effort is not wasted. Report a vulnerability privately, as [SECURITY.md](SECURITY.md) says, never in an issue.

## Set up

Follow [step 1 of the Quickstart](docs/setup.md#1-clone-install-build): `pnpm install`, then `pnpm run build:mongodbot`. The tools and versions are listed under [You need](docs/setup.md#you-need).

## How it fits together

```mermaid
flowchart LR
  A[Atlas Admin API] --> C[Scheduled checks]
  C --> S[(Local MongoDB)]
  C -->|new alert or finding| G[Agent]
  U[Chat page or Telegram] <--> R[Local runner]
  R --> C
  R --> G
  G -->|read-only| M[Atlas Managed MCP and MongoDB docs]
  G -->|write proposal| W[Second model check, the Sentinel]
  W --> U
  U -->|Approve on the chat page| X[Runner runs the one write]
```

| Part | Where |
| --- | --- |
| The agent (TypeScript deep agent) | `agents/mongodbot`, `packages/mongodbot-agent` |
| The scheduled checks, written as Atlas Functions | `atlas-app` |
| The local runner: schedules, chat page, write approval, memory health check | `packages/mongodbot-local` |
| Traces and evaluations | `packages/mongodbot-trace`, `evals` |

The runner runs the Functions against the local stack's MongoDB and refuses a MongoDB that is not on loopback. Terms used in the code are in [GLOSSARY.md](GLOSSARY.md).

## A change

- Keep it to one purpose, and follow the style of the files around it.
- A change in behaviour comes with a test that fails without it.
- Before changing memory, a tool or an `agent.yaml`, read [AGENTS.md](AGENTS.md): it asks for the current Agent Engine documentation page, quoted. Terms are in [GLOSSARY.md](GLOSSARY.md), decisions in [docs/adr](docs/adr).
- If the change alters what the README or [docs](docs) say, change them in the same pull request. A limit stays next to the claim it limits.
- Use invented names, addresses and ids in code, tests, issues and screenshots.
- Never commit a filled-in `.env`, `secrets.env`, `values.json` or MCP configuration.
- A file copied or adapted from another repository says so in its header, with the commit it came from. Contributions are under the [Apache License 2.0](LICENSE).

## Tests

From the root of the clone:

```bash
pnpm run test:mongodbot                          # the agent and its library
pnpm --filter @mongodbot/local test              # the local runner
pnpm --filter @mongodbot/trace test              # offline end-to-end traces
(cd atlas-app && node --require ../scripts/test-guard.cjs --test "lib/**/*.test.js") # the Functions
(cd evals && node --require ../scripts/test-guard.cjs --test) # the evaluation harness
node --require ./scripts/test-guard.cjs --test "scripts/**/*.test.mjs" # the release scan, the history scan and the smoke
pnpm --filter @mongodbot/agent typecheck         # the library's types
pnpm --filter mongodbot typecheck                # the agent's types
```

Use these commands as written. They load `scripts/test-guard.cjs`, which refuses a test that reaches your `docker`, `agentengine` or `systemctl`, or a port a running install listens on.

They need no account or key. Tests that need Node.js 10.18.1 or a real MongoDB are skipped without it. The test that reads the installed MongoDB MCP server's own export words is skipped only when that server is not installed at all; when it is installed but the file the test reads has moved, the test fails. The stack-copy and watchdog tests resolve the temporary folder's real path, so they pass where it sits behind a link, as on macOS (`/var` is `/private/var`). `scratchDir` in `packages/mongodbot-local/src/testSupport.mjs` makes a temporary folder and removes it when the test process ends; use it in a new test. The runner suite leaves no folder in the system's temporary directory. One test, in `start.test.mjs`, makes its own folder inside the repository on purpose, because the place is what it tests (a runner directory inside the repository is refused), and removes it itself. For the MongoDB ones, Docker must be running with a disposable server on `127.0.0.1:27118`:

```bash
docker run -d --name mongodbot-local-test -p 127.0.0.1:27118:27017 mongodb/mongodb-atlas-local:9.0.9
```

A regular expression that reads a line of container output, of the playground's stream, of a Function child's stderr or of the update's output must not take a time that grows faster than the line. `packages/mongodbot-local/src/regexSweep.test.mjs` times every regular expression of five files: `stackLog.mjs` (the log mask), `addressMask.mjs` (the address rule), `gateway.mjs` (named in `GATEWAY_REGEXES`; three of its seven read request paths and four read the playground's stream), `runner.mjs` (the notice of a Function child's exit, named in `RUNNER_REGEXES`) and the update's output readers in `updateEffects.mjs` (named in `READER_REGEXES`). Each is timed alone and, for the mask, the address rule and the update's readers, also through its functions, with `noticeOf` (the notice) and `forOwner` (`writeGate.mjs`, the warning block of an answer) swept as functions too; the gateway's `framesOf` and `stepOf` are not swept whole, and `gateway.test.mjs` holds their cost with timed tests. The sweep uses 64,000 and 128,000 characters of each of 21 characters and 59 words and openings, alone and after each of 17 names and openings, each text ending in nothing, a line end, a comma, a quote or a value character (4,370 texts a target, each under one second). A count test in the same file fails when a regular expression is written in one of those five files without a place in the sweep, whether as a literal (also in a template literal or after `await`, `of` or the parenthesis of an `if`), as `RegExp(` or as a string given to `match`, `matchAll` or `search`: name the new one in `MASK_REGEXES`, `GATEWAY_REGEXES`, `RUNNER_REGEXES` or `READER_REGEXES`, or add it to the sweep. The count does not see a pattern built into a variable and given to `match(variable)`, and the sweep does not reach regular expressions in other runner files or build alternating pairs of secret names; give those a timed test of their own.

The site has its own lockfile and tests. The tests read the built page, so build first:

```bash
(cd site && pnpm install --frozen-lockfile && pnpm run build && pnpm test)
```

The site tests quote the README and [docs](docs), and read the schedules in the code. If you change a quoted sentence or a schedule, change `site/src/data/copy.mjs` or the table in the README with it.

A change to what an MCP tool may do is listed by `node scripts/tool-accounting.mjs`, which fails on a tool it does not know. A new or changed code fence in the `mongodb` or `mongodb-mcp-setup` skill fails the agent tests until it is approved in `agents/mongodbot/src/agent_mongodbot/vendoredAgentSkills.test.ts`. Only the root README may link above the tree, for its CI badge. The site links to the repository once its address is set in `site/src/data/repository.mjs`. Before publishing the page, run `pnpm run release-check` in `site/`: it fails while that address is empty.

### Before a push

```bash
sh scripts/gate.sh
```

It runs the release scan (`node scripts/release-scan.mjs`) and then the checkpoint gate in `agents/mongodbot`, which needs Docker and port 27119. The scan reads what a push would publish and refuses secrets, personal names, addresses of real deployments and files such as `.env`; it prints where, never what. A made-up value that looks real goes on its list of exact values, next to the files that may hold it.

A file that is not readable text is a finding unless `scripts/release-scan.mjs` lists its path and SHA-256 as reviewed; both scans use that list.

The scan reads only the current tree. `node scripts/history-scan.mjs` holds every commit on every branch and tag of your clone to the same rules, commit authors, messages, branch and tag names and tag headers included, and also prints only places and counts. It reads the original of any replaced object. A file that is not text from end to end, archives and compressed files included, is a finding unless it is on the reviewed list; UTF-16 and UTF-32 with a byte order mark count as text. It exits 2 on a shallow clone, on a graft file, or when it cannot read any part of the history. Both scans decode base64 and hex runs of 12 or more characters (16 for hex) that start like gzip, zlib, zip or zstd, and unpack what they find, up to 8 MiB and three levels. A run of 64 or more that starts like one and cannot be read whole is a finding; a shorter one that does not unpack is taken for a word or a hash. What cannot be read, bzip2 included, is a finding. Not read: encoded text wrapped at under 12 characters a line, a zlib stream with a window under 32 KiB or a preset dictionary, and a shorter run that starts like a stream but is damaged.

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs three jobs on every push and pull request:

| Job | Steps |
| --- | --- |
| `checks` | the release scan, a frozen install, the agent, library, runner, trace, Function, evaluation and script tests, both type checks and the checkpoint gate, with Node.js 10.18.1 and a `mongodb-atlas-local` 9.0.9 service |
| `site` | in `site/`: a frozen install, `pnpm run build`, `pnpm test` |
| `freshness` | lists what is not at its newest release, among it the `mongodb-atlas-local` tag against quay.io's `latest` and the vendored `mongodb-diagnose` commit against its main, and ends with a line saying what it does not read ([which](docs/operating.md#the-weekly-update)); it cannot fail a run. The quay.io read has not run from GitHub Actions |

CI actions are pinned by commit, with the version in a comment, and the weekly update moves the pins. Dependabot raises no alerts for actions pinned this way.

### Against the live agent

These commands run from the root, on the machine where the stack and runner run, and spend model tokens. Add `--dry-run` to see what would be asked.

```bash
node scripts/smoke.mjs --database <your database>                                   # after a deploy
node evals/run.mjs --traces --cluster <your cluster> --database <your database>     # scored questions
node evals/run.mjs --scenarios evals/incidents                                      # ten replayed incidents
```

The smoke checks that the chat page answers only with its key, that a page full of proposal cards keeps the conversation readable (it needs [agent-browser](https://github.com/vercel-labs/agent-browser); `--browser` names the binary), that a large saved result can be searched, that a long conversation is summarized twice, and that a long answer arrives whole.

The evaluations include conversations across several messages. A test message cannot save or remove a preference, so one sends "Remember:" and "Forget: 1" and expects both refused; the evaluations do not test recall of a saved preference. One asks about the last finding MongoDBot sent on its own, so it needs one from the past 24 hours on the page. The long one needs a single conversation of ten messages that gets summarized twice.
