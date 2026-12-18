# Phase 0a. Folder, skills and first barrier check

Finish 0.1–0.7 in order before diagnosis. When a preflight step fails, stop and give a preflight-only result with the record, the missing evidence and the remedy in `references/harnesses.md`. Preserve the run folder. Write that result for the human as Setup problems in `references/harnesses.md` shows: what is ready, what is missing and the exact steps to fix it.

## 0.0 Run folder

Read `references/shell-and-recording.md` before the first command. Use its install, phase and step forms. Keep the launch folder as your working directory.

1. List `mongodb-diagnostics/` with a file tool or the documented listing form. `VALIDATION.md` marks a run. A folder with a partial packet or without that file is an interrupted install. A failed FINAL validation leaves its run open. A FINAL block with `Validation: passed`, `FINAL abandoned`, or the operator's closing line closes it.
2. If you are returning from compaction in this session, follow R8 recovery. For a new session tell the human which runs were interrupted. A new diagnosis always gets its own folder. An unclosed same-target predecessor needs human-confirmed closure before inheritance, or explicit fresh-run authorization as described at 0.4.
3. Run install. It reads the SHA-256 manifest and publishes a verified, read-only packet. The command returns RUN. Open Phase 0 with the key below, then start `preflight skills and tools`. E-1 creates STATE.md, INDEX.md and VALIDATION.md before any live read. Give the human the path and tell them it contains operational detail.
4. When a closed interrupted predecessor is offered, ask the human to name the run and intended target and reply `inherit {run}`. Pass the reply verbatim to inherit --prepare before database calls. If the same-target check held the current run, only its bounded identity reads may already have run. They count toward the combined limits. The source remains read-only. Leave it unchanged when the human declines. Read `INHERITED.md` for budgets, prior calls and unknown requests. The first step points there and records only calls this run actually made.

Build the application map from this run's search. After Phase 1, compare the predecessor's app/CALLSITES.txt with the new list for added or removed call sites. The helper reads only the sibling material defined by its commands.

Done when RUN holds the checked packet and first evidence step, and any inheritance decision is recorded without opening a second connection.

## 0.1 Skills

List every exposed MongoDB skill and quote its description into STATE.md. A skill is official when the MongoDB plugin exposes it, a Phase 3 block or 0.6 names it, or MongoDB's published list confirms it. Use `not yet shown official` before that lookup. Afterwards use `not MongoDB's official set, not loaded` for the remaining unconfirmed names.

Assign each official skill its first Phase 3 home block, or the matching block from its description. Use `no block of the skill matches` if none does. The home for `mongodb-mcp-setup` is 0.6. R1–R8 govern all skill loads. When a loaded skill says to create an index, run `$search` or `$vectorSearch`, fetch sample documents with `find`, use a stream tool other than `atlas-streams-discover`, read or edit a shell profile, a configuration file or the environment (including detection commands), or handle credentials, use the bounded sample and indexes already read instead. Put an `explain` beyond `queryPlanner` on the probe list and hand the remaining steps to the human.

Load `mongodb-query-optimizer`, `mongodb-schema-design` and `mongodb-connection` through the harness and record each first `##` heading. Fail preflight if one is missing or cannot load. Load each official skill at its home block even if already read. For a non-core load failure try reading its listed SKILL.md. Record the error if that fails, assess the block from documentation and report `assessed without its skill`.

Done when STATE.md has one row per exposed MongoDB skill with callable name, quoted description, official status and home. At delivery add each load location and first heading, error, or `published, not installed here`, plus the findings that cite it.

## 0.2 MCP tools

Read `references/tools.md` for the observation list and exclusions. Inventory the live tools one per row in `deployment/TOOLS.md`, marked observe, never, on instruction or excluded. Include their exact callable names and each required use or exclusion reason.

Show separately any servers that expose MongoDB tools and have the human choose one before your first MongoDB call. Give a starting server one recheck. A server with only knowledge tools fails preflight. Pin the chosen full namespace in `Server:` in STATE.md before any MongoDB MCP call. Normalize hyphens and underscores only in the tool suffix. Calls under other namespaces do not become the diagnosis channel.

Call `list-knowledge-sources` on that server and record the available labels for docs and the driver once known, atlas-architecture, search or self-managed-search, mongodb-agent-skills, mcp-server and blog. Keep listed, called successfully and evidence returned distinct.

Done when each live tool is classified and the selected server and knowledge sources are recorded.

## 0.3 Write barrier, part one

Track the database and Atlas planes separately. Read the harness check in `references/harnesses.md` for rung 2, the server setting corroborated by the live list. Record where the setting was read and that it is not proven to be what the running server received. The live list must show no write tools. A bare read-only assertion or no output establishes no rung. Keep MCP configuration closed to file readers and preserve its contents off the transcript.

Rung 2 on the server establishes the Atlas plane because read-only mode removes its create, update and delete tools. When it is unavailable, continue only to the bounded identity gate in `references/phase-0b-gate-and-intake.md` and test rungs 1 and 3 there. Write tools in the live list, or a user that can write, never stop the run. When no rung passes by the end of 0.5, append `Barrier: writable` with what showed it and go on. Every write tool stays uncalled, as `references/tools.md` lists, and the report's preflight record says writes were possible and none was made. Never hold the run to make the connection read-only.

Done when rung 2 is recorded with its provenance and live-list check or marked unavailable. Open the 0b reference with its own Phase 0 key.

Phase key: alder
