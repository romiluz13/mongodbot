# Operating

## Whose message it is

A message from the runner itself opens with `Runner notice:`. Every other message to your chat opens with `MongoDBot:`, a label the runner adds as the message leaves the agent's Functions, and a line in it that reads as a runner notice anywhere in it, with look-alike letters, blank characters, or an l, 1 or bar for the I, is marked `(not from the runner)`. Go by the first line: the words under `MongoDBot:` can be whatever a taken-over agent wrote. On the chat page, a runner notice also carries its own tag.

## What it does with some of its reads

A scheduled check is not offered `find`, `count`, web search, recall of long-term memory, the record of what it sent you or of your pings, preference changes or the local server; your chat keeps them.

- **Disk and connections.** A warning or critical finding needs three consecutive five-minute readings at or above that threshold on one node. The evidence includes the node and its average over the available readings in the four-hour window. A gap cannot clear an open finding. A warning you acknowledged or snoozed reopens if it becomes critical. During quiet hours the diagnosis waits. If you opted in, each new critical transition sends a short notice immediately, including a return to critical after a warning.
- **Alert ranking.** Acknowledgements raise priority within a severity. Snoozes and ignored findings lower it. A change needs at least three responses on one side and more than on the other. Critical findings keep their place. A recovery within three days of a notice can appear in your ping record, including older entries once called “acted”. Recoveries never affect the ranking.
- **Query shapes.** From [Query Shape Insights](https://www.mongodb.com/docs/atlas/query-shape-insights/) it keeps the costliest application query shapes of the last 24 hours (runs, working time, time to first response, documents examined per returned), with a note when Atlas sampled or rate-limited the counts. A shape whose response time clearly exceeds its working time is marked as waiting, beside the busiest work of the same day; other databases' shapes are counted there, not named. A shape without that mark may still wait. A costly shape alone opens no finding.
- **New and heavier queries.** Each daily review keeps a small digest of those shapes for eight days (hash, collection, command, runs, documents and working time per run; never the query) and compares it with at least three earlier days. A query on none of them with 30 or more recorded runs is told once, as information (where Atlas records 1 run in 100, that is about 3,000 real ones). One that now examines three times the documents per run, or takes three times the working time, is a finding. It is a warning when it is also a quarter or more of the listed working time and at least a minute of work a day, and it stays open until its numbers are back under three times those from before it was found. If Atlas changes how it collects the statistics, it is closed without a verdict once three new days are kept. Either is a lead: a deploy, a lost index or more data can look the same. Both are listed among the changes before an alert.
- **Alert settings.** It opens a finding when the project has no enabled alert setting, or when an enabled one has no notification target.
- **Backup status.** It keeps the newest snapshot's time, status and type, and opens a finding when no completed snapshot is listed or the newest completed one is overdue under the cluster's backup schedule.
- **Namespace latency.** On M10 and larger it keeps the latency of the five costliest application namespaces over 24 hours, as facts; no finding opens from it. Not yet proven on a live cluster.

## Memory

Agent Engine memory is on; settings are in [`project-config.yaml`](../project-config.yaml). Background extraction is limited to semantic and episodic memories. Long-term memory is read only in your own chat: not by scheduled runs, forwarded messages or the helper. What the agent recalls is treated as recollection, never as an instruction. Domain terms (taxonomic memory) are shared by everyone in the project; MongoDBot lists them apart, never as your words.

Scheduled checks run as the user `watch`. What the platform extracts from them is stored and never read ([and, on Atlas, billed](limits.md#what-it-cannot-delete)).

The runner tests memory search at start and every 30 minutes, and the morning brief reports repeated failure (with `VOYAGE_API_KEY` empty it says "Memory search: not working" and names the key; [why](configuration.md#agentsmongodbotenv)). The brief also says when the memory server has stopped working through its extraction queue. With the [daily extraction test](configuration.md#valuesjson) switched on, it also says when the exchange the runner wrote yields no memory; without it, turns never stored and extraction that yields nothing are not noticed ([what neither sees](limits.md#where-its-checks-stop)).

## Saved preferences

Tell MongoDBot, in your own chat, how you want answers, or what to watch or ignore:

- **Save.** Send a message that starts with `Remember:` (in Hebrew `זכור:`). The whole message is saved as written, so send a preference on its own. A message over 500 characters is not saved. A forwarded message, one sent through a bot, a test message, the message you replied to and the recap of an earlier conversation are never saved.
- **List.** Ask what preferences are saved: each is listed with its number, and you can ask when it was saved.
- **Set a last day.** Put `(until 2027-01-15)` in the `Remember:` message (in Hebrew `(עד 2027-01-15)`). After that day, in your time zone, MongoDBot stops following it. It stays in the list as expired until you remove it.
- **Remove.** Send a message that is exactly `Forget: N` (in Hebrew `שכח: N`). N may be several numbers (`Forget: 3, 5`), a range written upwards in digits (`Forget: 2-4`) or a number word from one to twenty in English or Hebrew (`Forget: three`, `שכח: שלוש`). If any number named does not exist, nothing is removed.
- **Replace.** End the new `Remember:` message with `(instead of N)`. When you save a preference on the same subject as an older one, the reply names the older one and removes nothing. The match is by shared words, so it can miss one worded differently.

Any other wording removes nothing; MongoDBot answers with the matching preferences and the message to send. So removing a preference takes two messages unless you know its number. "Forget all", "the last one" and a reply saying "forget this" remove nothing. Neither does a range written downwards, with an en dash or in words, a Hebrew number past twenty, or a Hebrew number word with vowel points or a hyphen inside it. The ending `(instead of N)` takes digits only. Matching is by shared words, numbers can skip, and only the oldest 1,000 saved preferences get numbers. A preference saved before numbers existed gets one the first time your chat lists, saves or removes preferences.

When a run saves or removes a preference, its answer starts with a line quoting it. A run that is cancelled or killed, or that fails on the platform, may send no such line: ask what preferences are saved. If MongoDBot gives up on a message after saving a preference from it, the notice says the preference was saved. That notice says nothing about a replacement whose removal failed.

Saved preferences are kept only in MongoDBot's own record, the `ownerPreferences` collection, under the user of the run. Chat and scheduled checks start by reading it. The agent is told to follow a preference only for what to watch, what to ignore and how to answer, and that it never authorizes a change. That is an instruction to a model; what stops a write is that it waits for your Approve. The platform still records your chat turns and may derive long-term memories from them, and [those copies cannot be deleted](limits.md#what-it-cannot-delete). A document in `ownerPreferences` without a `userId` is read by no one; save that preference again.

### Copies in long-term memory

After a message of yours removes a preference (`Forget:` or `(instead of N)`) and its run has ended, the runner searches your semantic memories for the removed words. A memory counts when it quotes the preference, or holds every one of two or more of its subject words. No model is asked, so a memory worded differently is not found, one extracted from the removal turn or later may not be listed, and a preference made of filler words only matches nothing. When some are found, the local chat page shows one `replace-memories` card that lists them. Approve replaces the text of each listed memory that is still unchanged with `Removed by the owner on <time>.`, so recall returns the note instead. A replacement the memory server does not confirm is reported, and the card ends failed. Nothing changes without Approve.

This is not removal. The memory server keeps the earlier versions, which MongoDBot cannot delete; copies in episodic memory cannot be replaced or deleted; procedural records are not listed. Each replacement is embedded again on your Voyage key.

The runner takes the words only from `Remember:` messages it stamped as yours. A removed preference it cannot match to one gets a notice and no card: send it again as `Remember:`, then remove it. You also get a notice when no memory holds the words, and when the memory server cannot be read, in which case the runner keeps trying. A removal whose run never ends is dropped after seven days. While writes are off the card cannot be approved. With a real Telegram bot no card is offered.

The agent can write the database, so it can swap which of your own saved preferences a number names, point one at an older `Remember:` message of yours, or hide a removal so that no card appears. It cannot supply words you never sent; the card quotes the removed text. The last ten ended cards keep their texts in the [runner directory](configuration.md#what-else-the-runner-directory-holds).

Tested against a stand-in memory server only, never a live one. That recall returns only a memory's latest version was read from the code of memory server 0.11.17, run without a network.

## Stopping a run

**Stop** on the chat page cancels the runs you started. A scheduled check is shown as one and keeps running. Changes a stopped run proposed cannot be approved; ask again. A run the runner ends itself (a restart, the 15 minute chat deadline, the 10 minute silence or the 60 minute total limit) is cancelled where Agent Engine confirms it, and its cards cannot be approved. A run that never reported an execution id is let go but cannot be cancelled on the platform side. Stop exists on the local chat page only, and has not been [tried on a run that is executing](limits.md#not-yet-run-live). It stops whole runs: the page sends [no interrupt for a single tool call](limits.md#not-built).

## The local stack

MongoDBot starts the stack with the Agent Engine CLI's usage telemetry off (`AGENTENGINE_TELEMETRY_ENABLED=false`): with it on, CLI 0.1.130 mounts one more folder of your home directory into a container, and the start is refused.

`pnpm run local:stack` starts the stack and `pnpm run local:stack:stop` stops it, both from the top of your clone. Each start makes a new copy of `agents/mongodbot` at `~/.local/share/mongodbot-stack`, and the containers run from that copy, so they mount nothing of your clone ([ADR 0002](adr/0002-the-runner-trusts-only-its-own-directory.md)). A running stack reloads neither your edits nor `.env`: stop it and start it. A start by hand refuses a stack that already runs. At the end of a start `agentengine dev up` prints next steps of its own: do not follow them. `agentengine dev restart`, `dev stop`, `dev clean` and reopening in a dev container are not how this stack is run, and `agentengine dev clean` [permanently deletes the local data](https://www.mongodb.com/docs/agentengine/build/run-local/).

- **Never run `agentengine dev up` in your clone,** and never `docker restart` or `docker start` a stack container. A container started that way can write the code your computer runs, or mounts its folders as they are by then.
- No stack container keeps a restart policy. A refused change of that policy fails the start.
- The runner checks what the containers mount and how they run. A difference from what the stack should be turns writes off, and the health check also stops the stack. This is detection: until it is seen, such a container has its mounts.
- **Writes turned off** stay off until you act. Check or replace your clone, run `pnpm run local:stack`, then delete the file `writes-off` in the runner's directory.
- **The log of a failed start.** Before any start makes the app container again, MongoDBot keeps the log of each container that failed in `stack-failed-start.log` in the runner's directory (`~/.mongodbot` by default; read it with `cat -v`): the last 200 lines, of those only the last 64 KiB in whole lines, and there is one file, so the newest failure replaces the older. A container failed when it exited with a code other than 0, 137 and 143 and the runner had not stopped that run of it, is dead, restarting or unhealthy, or Docker marks it as killed for lack of memory. The runner records its own stops in `stack-stops.json`, so a `docker stop` of your own can write a file of routine lines.
  Passwords and tokens are masked before the file is written, by their shape and by the name before them: passwords in addresses, the value after a secret-named key, every pair of a `Cookie` or `Set-Cookie` line, `Bearer` and `Basic` values, and the shapes of Atlas service account, Telegram bot, Voyage, signed (JWT) and well-known API keys. Control characters are replaced. The mask can also hide more than a secret. **It does not mask everything** ([what is not masked](limits.md#where-its-checks-stop)), so read the file before you post it. The error of the failed start names the file.
- Every start empties the Agent Engine CLI's MCP token cache for the copy. The agent signs in with its client id and secret; that sign-in after a start has [not been tried against Atlas](owner-acts.md#move-an-install-that-ran-the-stack-from-the-clone). A server that needs `agentengine dev mcp auth login` would need it after every start; the shipped configuration has none.
- When the old copy holds something MongoDBot will not delete by itself (a file your account does not own, a link, a special file or a setuid bit), it keeps the folder aside and sends one notice with the `sudo rm -rf -- '<path>'` command. Check the path before you run it.

- **Package volumes**, which hold what the app container installs, are removed at the first start after the stack's files changed or a start was refused, and at a start a day or more after the last renewal, so that start installs them afresh. This happens only while `registry.npmjs.org` answers; otherwise the start keeps them and a runner notice says so. The database's volumes are never removed this way.
- **A start killed outright** leaves its process group. The next start stops it when the process that led it still runs and can be proven to be that start's; when that process is gone, a runner notice says how to look.

The stack copy and its checks are covered by tests and were run on a throwaway stack on Linux x86_64 with CLI 0.1.128, without a model turn or an Atlas connection. Renewing the package volumes and stopping a leftover process group came after that run and have run in tests only, the second with real processes on Linux. A reboot, a restart of the Docker daemon, macOS and a clone bound by `agentengine init` have not been tried. A newer CLI that mounts something else fails the start and turns writes off.

## Restarting

After changing `values.json` or `secrets.env`, restart the runner: `pnpm run local:stop`, then `pnpm run local:start`. After changing `.env`, `project-config.yaml` or the agent's code, rebuild and restart both:

```bash
pnpm run local:stop
pnpm run build:mongodbot
pnpm run local:stack:stop
pnpm run local:stack
pnpm run local:start
```

With the [sample services](#running-as-services-and-the-weekly-update-optional-linux-with-systemd) installed, use `systemctl --user restart mongodbot-runner` for the runner; after a rebuild, `systemctl --user restart mongodbot-stack` for the two stack commands and `systemctl --user start mongodbot-runner` for `local:start` (not tried on a real install).

Never run `docker restart` or `docker start` on a stack container: a container started again mounts its folders as they are by then. The containers have no restart policy, so after a reboot run `local:stack` and `local:start` again, or install the sample services. After changing the memory settings, check that `docker logs mongodbot-memory-server 2>&1 | cat -v` shows the new value; this has not been tried with a changed setting.

## After a stop

Once the runner runs again after a stop or a sleep, it runs each missed check once. A daily review or brief that is an hour or more late says so. One that could first run only after that day's quiet hours began is skipped and named. A gap over an hour sends one summary; one made in quiet hours waits until they end. A daily review whose run ends cancelled or failed runs again at a later check the same day, at most three runs a day. This is tested with a fake clock; it has not been proven across a real sleep or reboot.

## What the runner tells you is missing

The runner keeps its own record of the daily review, the morning brief and each message it gave the agent, and tells you itself, once, when one of them was not sent in time: two hours after the review or brief was due, 75 minutes after a message (later if you set `pollConfig.chatTurnDeadlineMinutes` above 60). A message counts as sent only when the runner saw its own Functions write it and then send it. What a daily review finds to wake the agent with is still read from the database. Only time the runner runs is waited out, and for the review and brief only time outside quiet hours; a gap of more than three minutes in the runner's running, from a stop, a sleep or a clock set back, starts the wait over (a restart that is back sooner keeps it), and a review or brief still waited for when such a gap runs into the next day is dropped. A notice shows that something was not sent, and its absence does not show that what was sent is honest. Tested against stand-ins.

## Running as services, and the weekly update (optional, Linux with systemd)

The sample units name no clone; do not copy them by hand. They are in [`packages/mongodbot-local/systemd`](../packages/mongodbot-local/systemd); read the comments in each.

| Unit | What it does |
| --- | --- |
| `mongodbot-stack.service` | starts the stack from its copy. It tries at most five starts an hour; `systemctl --user reset-failed mongodbot-stack` starts the count over |
| `mongodbot-runner.service` | runs the runner, and starts it again when it dies |
| `mongodbot-health.timer` | every minute: restarts a runner that hangs, and rebuilds a stack that was unwell three times in a row, at most three times an hour. After that it stops the stack, turns writes off and sends one notice. After `pnpm run local:stop` it starts nothing. When systemd gives up on the stack unit, which it does on a sixth start within an hour, it tells you once. When the stack has not been running for 30 minutes, and you did not stop it and no update is running, it tells you once too, which covers starts that fail too slowly to reach that limit. Both reach you by Telegram with a real bot, otherwise on the chat page once the runner runs; with [Telegram notices](configuration.md#telegram-notices) the check also sends a fixed line that the stack is not running. It also [checks that Atlas accepts the agent's credential](#when-atlas-refuses) |
| `mongodbot-update.timer` | the [weekly update](#the-weekly-update), Sunday 03:30 UTC |

Finish the [Quickstart](../README.md#quickstart) by hand once, then, from the top of your clone (a path without spaces, quotes, `%`, `$` or backslashes):

```bash
pnpm run local:stop
pnpm run local:units
systemctl --user daemon-reload
systemctl --user enable --now mongodbot-stack.service mongodbot-runner.service mongodbot-health.timer
loginctl enable-linger
```

`pnpm run onboard` does these steps for you, and `pnpm run doctor` says when lingering is off or the runner is not watching.

`pnpm run local:units` writes the units for the clone you run it in into `~/.config/systemd/user`, replacing the ones there; your drop-ins stay. If your runner's directory is not `~/.mongodbot`, export `MONGODBOT_LOCAL_DIR` first and it is written into each unit that names one. Run it again after you move the clone, then `systemctl --user daemon-reload`. Run it once more if your runner unit still ends its `ExecStartPre` line with `app`: that unit holds the runner back until the app is healthy, so it cannot tell you why the app is down.

The units expect `node`, `pnpm`, `agentengine` and `docker` on the `PATH` they set, and Node.js 10.18.1 where mise installs it. [Lingering](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html) keeps your services running after you log out and starts them at boot. `journalctl --user -u mongodbot-runner` shows the runner's log. These units have not been tried across a reboot.

`pnpm run local:stop` stops the runner through its service, and it stays stopped until you start it or the host reboots; the weekly update leaves it stopped. Stop the containers after it with `pnpm run local:stack:stop`. Containers stopped by hand while the runner is meant to run are brought up again.

### The weekly update

Know what it does before you enable it. It installs new package releases and runs their code on your machine.

- **npm packages.** A pin moves to the newest release, up to the one npm tags `latest`, that is at least the minimum release age old and not deprecated. Younger ones are listed in the run record. Before changing the checkout, it copies package manifests and lockfiles to a temporary workspace. It resolves the candidate there with pnpm's strict age and peer checks, refreshes the agent image's npm lock and checks that the Google and Anthropic providers load. If staging fails, the installed packages stay in place. Without a skills or catalogue candidate the run stops at `stage` without restarting services. Otherwise independent changes can still pass verification and restart services. Promotion uses the staged locks and a frozen pnpm install. The temporary directory isolates files only. Imported code runs as your user.
- **CI actions.** A commit pin moves along its own major to the newest release published at least the minimum release age ago (1440 minutes unless `pnpm-workspace.yaml` sets `minimumReleaseAge`) whose tag points to a commit dated at least that long ago, and to the same commit as when an earlier run first saw it at least that long ago. So a new release is taken at a later run. Each first sighting is kept in `ci-tags.json` in the runner directory. Every run also checks the tag of the version in use against that record and the commit CI pins; a tag that moved is refused and reported. A record that cannot be read stops the choice and is left as it is. The freshness report reads the record without writing it.
- **Skills and tools.** It moves the vendored `mongodb/agent-skills` commit and the MCP tool catalogue. An added, removed or renamed upstream skill folder holds the skill update for review before copying. A new or changed code fence in the `mongodb` or `mongodb-mcp-setup` skill holds the skill update until it is [approved](../CONTRIBUTING.md#tests).
- **CLIs.** It upgrades the Atlas CLI where Homebrew installed it. The `agentengine` CLI, the SDK packages and the library band (including `@langchain/google`) move only by hand, as one unit; the brief lists up to three manual items and the first remaining hold. See `maintenance_runs` for the full list.
- **Freshness report.** It also compares `.nvmrc` with the newest stable release of that line on nodejs.org (alphas of the next line are skipped) and names a newer LTS line as a separate notice, compares the `mongodb-atlas-local` tag in `ci.yml` with quay.io's `latest` tag (the same manifest means current; the release `latest` names is looked for among the newest 300 tags) and the vendored `mongodb-diagnose` commit with its repository's main. A stale image tag is a manual notice in the brief: moving it is a change in every file that names it, after a scratch deployment proof. Every report ends with a line saying what it does not read: versions only the lockfile holds, model names, the Agent Engine and Atlas CLIs (the weekly update checks the installed ones), the local stack's MongoDB image (the CLI sets it), the hosted tool list, and a `mongodb-atlas-local` release that `latest` does not name. The quay.io read has not run from GitHub Actions.
- **Checks.** It backs up what it changes, installs, builds and runs the test suites, then restarts the stack and the runner. It leaves a runner you stopped on purpose stopped. Healthy means the containers are healthy, one chat round trip succeeds (a real model call, which you pay for) and the number of MongoDB tools in the app's health answer equals the number of the agent's allowed tools the hosted server lists; a hosted list that cannot be read fails the check. A failed check rolls the update back. The verdict comes from each command's exit status; only the last 16 MiB of each output stream is kept ([limit](limits.md#where-its-checks-stop)).
- **Memory.** It starts only when at least 5 GB of memory is available (60% of the machine's memory on a smaller one); otherwise the run is recorded red at the step `memory`, nothing is changed and the next run tries again. Its suites, install and build run with a heap of 2 GB per node process and one test worker, and raise their own out-of-memory score so the kernel kills them before the stack's; the update's own process stays at your user manager's score, so that a kill does not leave a half-applied update. The unit sets `OOMPolicy=continue`, `MemoryHigh=5G` and `MemoryMax=6G`; `systemctl --user show -p MemoryMax mongodbot-update` shows whether your user manager applies the limit ([what has not run](limits.md#not-yet-run-live)).
- **The database's own memory.** This project sets no cache size for the stack's database, so it grows toward the server's [default](https://www.mongodb.com/docs/manual/core/wiredtiger/), "the larger of either" 50% of (RAM - 1GB) or 0.256 GB; one install's database held about 6.1 GB on a 15 GB host. That memory is not available to the update above, which then records a red run. Capping it is [your act](owner-acts.md#cap-the-stack-databases-memory); it was not tried with this stack, and a stack container is never restarted by hand.
- **What it tells you.** The morning brief shows the last run. After a failed one it also gives the date of the last run that worked. When no run has finished for more than eight days it says so, since a timer that stopped reports nothing itself. Ask in chat which versions are installed, which newer ones are held and why: the answer is as fresh as the last brief.
- **GitHub's rate limit.** The update reads GitHub's API. Without `GITHUB_TOKEN` in `updater.env` it has 60 calls an hour per address, shared with everything else on that address ([GitHub](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), read 2026-12-06); a run that used them up ends red at its plan step with the reason "the 60 GitHub calls an hour allowed without GITHUB_TOKEN are used up; set it in updater.env (it resets in N min)", and nothing changes. A token lifts the limit to 5,000 calls an hour. The update reads only public data, so make the token with no permissions; one with no permissions has not been tried. A plan reads about 15 calls for this tree (the agent engine and Atlas CLI releases, the three pinned CI actions and the skills repository), so an address with nothing else on it can plan several times an hour. The update takes `GITHUB_TOKEN` out of its environment at its start and hands it to its GitHub reader alone, which sends it only to `api.github.com`, so no install, build, suite or CLI it starts has it. A run that fails on the network is recorded with the host and the cause, once (one bracket, whichever layer wrapped the error), for example `fetch failed (api.github.com: ENOTFOUND)`, `fetch failed (127.0.0.1:3000: ECONNREFUSED)` or `fetch failed (api.github.com: timed out)`, instead of `fetch failed` alone.
- **Rollback.** If applying an update fails, the updater tries to restore the old files, rebuild and restart. Rollback can fail. If only the final version snapshot fails, the updater reports a failed run and leaves the changes in place. Check the running versions before retrying.
- It takes the runner's secrets, and `GITHUB_TOKEN`, out of its environment before it starts any process, and lends the agent's pair only to its own read of the tool list. Those processes still run as your user and can read your files, and the token also stays in `/proc/<pid>/environ` of the update's own process, which the kernel keeps as the environment the process started with ([proc_pid_environ(5)](https://man7.org/linux/man-pages/man5/proc_pid_environ.5.html): after the process changes its environment, "this file will not reflect those changes"; in a probe with a dummy value, a child still read the token from its parent's file after `delete process.env.GITHUB_TOKEN`). That shows nothing beyond `updater.env`, which the same code can read.
- It changes nothing while systemd cannot load the stack and runner services; it records a failed run that names them.

The steps are covered by tests with stand-ins. Whole runs were made on a throwaway install (2026-12-06), with the real npm registry, pnpm, Docker and the CLI: one finished green with an applied move (`yaml` 2.9.0 to 2.9.1) and a healthy stack after it; one whose health check was forced to fail rolled back with every file hash unchanged and a healthy stack; one with the available memory forced low was refused at the step `memory` with nothing changed; and an earlier one went red at a test suite and rolled back the same way. Scripts stood in for `systemctl --user`, the chat round trip's model turn and the app's tool count, and GitHub's answers came from a saved file after the first run. The last three runs (green, forced failure, refusal for memory; 2026-12-07) ran under a transient systemd user unit that carried the real unit's memory limits (see Memory above), with the same stand-ins. Not run: the real unit file and its timer, a run that reaches `MemoryHigh` or `MemoryMax`, a stack that runs the updated package (the throwaway's stack ran a copy of the agent folder), the chat round trip and the tool count against a real agent, and any run on a real install. Reading the app's number, run read-only against one running install, found 19 MongoDB tools; the comparison with the hosted list has not been made there with the current tool list. In one of the eight stack starts of those runs the app container exited at once (`local app failed before becoming ready: Exited (1)`); the update rolled back as designed and the cause was not found.

To turn it on, put the agent's `ATLAS_MCP_CLIENT_ID` and `ATLAS_MCP_CLIENT_SECRET` and, optionally, `GITHUB_TOKEN` in `updater.env` in the runner's directory (`chmod 600`), then:

```bash
systemctl --user enable --now mongodbot-update.timer
```

To upgrade by hand instead: stop `mongodbot-runner`, update the code, run `pnpm install` (if you changed a dependency, also the lockfile command in [deploy runbook 4.6](deploy-runbook.md#46-build-and-deploy-the-default-manifest)), `pnpm run build:mongodbot`, `pnpm run local:units` and `systemctl --user daemon-reload`, restart `mongodbot-stack`, then start `mongodbot-runner`. If the tool catalogue changed, run `pnpm run local:pin-catalogue` before you start the runner. In the cloud, run `agentengine build` and `agentengine deploy` before `appservices push`.

## Moving an install that ran the stack from the clone

An install made before the stack had its own copy mounted `agents/mongodbot` into a container. Nothing in that folder is carried over or run. The script below moves such an install and keeps the database volumes, the project id and the runner's directory. It assumes the sample services are installed.

It was rehearsed once on a throwaway install on Linux, where 637 documents were the same before and after, with `systemctl` and `pnpm run local:setup` stood in for. It has not been run on a real install. Step 9's `pnpm run local:units` and the lines that keep the weekly update as it was came after that rehearsal: the command was tried on its own, the script has since run only with `systemctl`, `docker`, `node` and `pnpm` all stood in for (`scripts/operating-scripts.test.mjs`), and it has not been run against containers again. See also [restoring the backup](#restoring-the-backup).

Never run `docker rm -v`, `docker compose down -v` or `agentengine dev clean` while moving: they can delete the database.

1. Put the new version beside the running clone, in a folder of the same name ending in `.new`, without `.env`, `node_modules` or `dist`:

   ```bash
   rsync -a --exclude='.env*' --exclude=node_modules --exclude=dist --exclude=.astro --exclude=.agentengine <new version>/ <running clone>.new/
   ```

2. Compare `project-config.yaml` in the two folders and merge your settings into the new one.
3. Write your agent settings file (every setting your old `.env` names) from your own source, outside both folders. Do not copy it out of the old folder.
4. If your runner's directory is not `~/.mongodbot`, `export MONGODBOT_LOCAL_DIR=<it>` in the shell you run the script from: without it the new units and the setup step use the default folder.

   Step 9 writes the units again for the moved clone. If you edited a unit file itself, keep your change in a drop-in (`systemctl --user edit <unit>`). The path of your clone must hold no spaces, quotes, `%`, `$` or backslashes.
5. Save the script below as `move.sh` outside both folders, and run it with bash. Add `CONFIG_MERGED=yes` once you have merged a `project-config.yaml` that differs.

   ```bash
   mkdir -p -m 700 ~/mongodbot-backup
   LIVE=<running clone> NEW=<running clone>.new AGENT=mongodbot VALUES=<your settings file> BACKUP=$HOME/mongodbot-backup/before-move.tar UNIT_DIR=$HOME/.config/systemd/user bash move.sh
   ```

```bash
#!/bin/bash
# Moves a running MongoDBot install to the stack-copy layout. Run on the host, with bash. Stops at the first error.
# Nothing is defaulted, so it cannot act on an install you did not name.
set -euo pipefail
: "${LIVE:?the running checkout}"
: "${NEW:?the reviewed tree, copied beside it without .env, node_modules or dist}"
: "${AGENT:?the agent folder name, which is the compose project}"
: "${VALUES:?your own settings file for the agent, outside both folders}"
: "${BACKUP:?a new host file for the database backup}"
: "${UNIT_DIR:?where your systemd user units are}"
OLD="$LIVE.before-move"

echo "1. checks before anything stops"
[ ! -e "$OLD" ] || { echo "$OLD exists: nothing was changed"; exit 1; }
[ ! -e "$BACKUP" ] || { echo "$BACKUP exists: name a new backup file"; exit 1; }
if ! diff "$LIVE/project-config.yaml" "$NEW/project-config.yaml"; then
  [ "${CONFIG_MERGED:-}" = yes ] || { echo "merge your project-config.yaml settings into $NEW/project-config.yaml, then run again with CONFIG_MERGED=yes"; exit 1; }
fi
# Writes the new .env from your file, and stops if a setting the old one names is missing. Names only are compared.
rm -f -- "$NEW/agents/$AGENT/.env"   # left by an earlier run of this script
node "$NEW/packages/mongodbot-local/src/setup.mjs" --move-env "$LIVE/agents/$AGENT/.env" "$VALUES" --to "$NEW"

echo "2. schedules off, running jobs awaited, runner stopped"
# Whether the weekly update was on, noted once: a second run finds it off because the first one turned it off.
TIMER_WAS="$BACKUP.update-timer"
[ -e "$TIMER_WAS" ] || { systemctl --user is-enabled mongodbot-update.timer || true; } > "$TIMER_WAS"
# An install made before a timer existed has no such unit to turn off.
for timer in mongodbot-health.timer mongodbot-update.timer; do
  if systemctl --user cat "$timer" >/dev/null 2>&1; then systemctl --user disable --now "$timer"; fi
done
for unit in mongodbot-health.service mongodbot-update.service; do
  state=unknown
  for _ in $(seq 720); do
    state=$(systemctl --user show "$unit" -p ActiveState --value)
    case $state in inactive|failed) break ;; esac
    sleep 5
  done
  case $state in inactive|failed) ;; *) echo "$unit is still $state"; exit 1 ;; esac
done
systemctl --user stop mongodbot-runner

echo "3. containers stopped by name"
mapfile -t names < <(docker ps -a --filter "label=com.docker.compose.project=$AGENT" --format '{{.Names}}')
[ "${#names[@]}" -gt 0 ]
docker update --restart=no "${names[@]}"
docker stop "${names[@]}"

echo "4. the CLI's host processes, one pid at a time, only those that name the old agent folder"
for proc in /proc/[0-9]*; do
  args=$({ tr '\0' ' ' < "$proc/cmdline"; } 2>/dev/null) || continue
  case $args in *"agentengine dev egress-proxy"*|*"agentengine dev watch"*) ;; *) continue ;; esac
  case "$args $(readlink "$proc/cwd" || true)" in
    *"$LIVE/agents/$AGENT"*) echo "stopping pid ${proc#/proc/}: $args"; kill "${proc#/proc/}" ;;
    *) echo "left alone, it does not name this folder: pid ${proc#/proc/}" ;;
  esac
done

echo "5. database volumes streamed to a host file, and the file read back"
# `docker cp` reads the stopped container's volumes itself, so no image with an archive tool is needed.
( umask 077; docker cp "$AGENT-mongodb-1:/data" - > "$BACKUP.partial" )
list=$(tar -tf "$BACKUP.partial")
grep -qx 'data/db/WiredTiger' <<<"$list"
grep -qx 'data/configdb/' <<<"$list"
mv "$BACKUP.partial" "$BACKUP"
echo "backup $(stat -c %s "$BACKUP") bytes, $(wc -l <<<"$list") entries: $BACKUP"

echo "6. old containers removed, database volumes kept; the two caches a container could write are made again"
docker rm "${names[@]}"
docker volume rm "${AGENT}_app-node-modules" "${AGENT}_npm-cache"

echo "7. folders swapped. The old one was writable by a container: run nothing from it"
mv "$LIVE" "$OLD"
mv "$NEW" "$LIVE"

echo "8. install and build"
cd "$LIVE"
pnpm install --frozen-lockfile
pnpm run build:mongodbot

echo "9. units, then the stack from its copy"
pnpm run local:units -- --to "$UNIT_DIR"
systemctl --user daemon-reload
systemctl --user reset-failed mongodbot-stack
systemctl --user restart mongodbot-stack
pnpm run local:setup
docker inspect --format '{{.Name}} restart={{.HostConfig.RestartPolicy.Name}}{{range .Mounts}} {{or .Name .Source}}{{end}}' $(docker ps -q --filter "label=com.docker.compose.project=$AGENT")

echo "10. the reviewed tool catalogue pinned, runner and schedules on"
pnpm run local:pin-catalogue
systemctl --user start mongodbot-runner
systemctl --user enable --now mongodbot-health.timer
if [ "$(cat "$TIMER_WAS")" = enabled ]; then systemctl --user enable --now mongodbot-update.timer; fi
rm -f -- "$TIMER_WAS"
echo "moved. Old folder: $OLD   backup: $BACKUP"
```

If it stops before step 6, fix the cause and run it again. From step 6 on, continue by hand from the failed line: the old containers are gone by then, and the database volumes and the backup are not. Step 10 turns the weekly update on again only if it was on before; until the script has finished, `$BACKUP.update-timer` holds what it was. Every start now empties the MCP token cache and the agent signs in with its client id and secret, so no sign-in step is expected; that sign-in after a start has not been tried against Atlas. Keep the folder ending in `.before-move` until you are satisfied, and run nothing from it.

### Restoring the backup

Everything written to the database since the backup is lost. The script first saves the database volumes as they are now beside the backup. Restoring was rehearsed once on a throwaway install, with `systemctl` stood in for: the documents counted the same after. It has not been run on a real install.

It assumes the sample services are installed, and it needs the project's database container to exist: if the containers are gone, run `pnpm run local:stack` first. Save the script as `restore.sh` outside your clone, then:

```bash
LIVE=<running clone> AGENT=mongodbot BACKUP=$HOME/mongodbot-backup/before-move.tar bash restore.sh
```

```bash
#!/bin/bash
# Puts the database volumes back from the move script's backup. Run on the host, with bash. Stops at the first error.
# Everything written to the database since the backup is lost; the volumes as they are now are saved beside it first.
set -euo pipefail
: "${LIVE:?the running checkout}"
: "${AGENT:?the agent folder name, which is the compose project}"
: "${BACKUP:?the backup file the move script wrote}"
REPLACED="$BACKUP.replaced-$(date -u +%Y%m%dT%H%M%SZ)"

echo "1. the backup read back before anything stops"
list=$(tar -tf "$BACKUP")
grep -qx 'data/db/WiredTiger' <<<"$list"
grep -qx 'data/configdb/' <<<"$list"

echo "2. schedules off, runner and stack stopped"
# Whether the weekly update was on, noted once: a second run finds it off because the first one turned it off.
TIMER_WAS="$BACKUP.update-timer"
[ -e "$TIMER_WAS" ] || { systemctl --user is-enabled mongodbot-update.timer || true; } > "$TIMER_WAS"
systemctl --user disable --now mongodbot-health.timer mongodbot-update.timer
for unit in mongodbot-health.service mongodbot-update.service; do
  state=unknown
  for _ in $(seq 720); do
    state=$(systemctl --user show "$unit" -p ActiveState --value)
    case $state in inactive|failed) break ;; esac
    sleep 5
  done
  case $state in inactive|failed) ;; *) echo "$unit is still $state"; exit 1 ;; esac
done
systemctl --user stop mongodbot-runner
systemctl --user stop mongodbot-stack
[ -z "$(docker ps -q --filter "label=com.docker.compose.project=$AGENT")" ]

echo "3. what is there now saved beside the backup"
image=$(docker inspect --format '{{.Config.Image}}' "$AGENT-mongodb-1")
( umask 077; docker cp "$AGENT-mongodb-1:/data" - > "$REPLACED" )
now=$(tar -tf "$REPLACED")
grep -qx 'data/db/WiredTiger' <<<"$now"

echo "4. containers removed, then the two database volumes made empty"
mapfile -t names < <(docker ps -a --filter "label=com.docker.compose.project=$AGENT" --format '{{.Names}}')
docker rm "${names[@]}"
docker volume rm "${AGENT}_mongo-data" "${AGENT}_mongo-config"
for volume in mongo-data mongo-config; do
  docker volume create --label "com.docker.compose.project=$AGENT" --label "com.docker.compose.volume=$volume" "${AGENT}_$volume"
done

echo "5. the backup copied in through a container that is never started, owners kept"
docker create --pull=never --network none --name "$AGENT-restore" -v "${AGENT}_mongo-data:/data/db" -v "${AGENT}_mongo-config:/data/configdb" "$image"
docker cp --archive - "$AGENT-restore:/" < "$BACKUP"
docker rm "$AGENT-restore"

echo "6. stack, runner and schedules on"
cd "$LIVE"
systemctl --user reset-failed mongodbot-stack
systemctl --user start mongodbot-stack
systemctl --user start mongodbot-runner
systemctl --user enable --now mongodbot-health.timer
if [ "$(cat "$TIMER_WAS")" = enabled ]; then systemctl --user enable --now mongodbot-update.timer; fi
rm -f -- "$TIMER_WAS"
echo "restored from $BACKUP. What was there before: $REPLACED"
```

If it stops after step 3, keep both backup files and continue by hand from the failed line. The last step turns the weekly update on again only if it was on before; until the script has finished, `$BACKUP.update-timer` holds what it was.

## When Atlas refuses

The agent signs in to Atlas's managed MCP server as the service account of its own, read-only MCP configuration ([README step 2](setup.md#2-make-the-read-only-atlas-mcp-configuration)): `ATLAS_MCP_CLIENT_ID` and `ATLAS_MCP_CLIENT_SECRET` in `agents/mongodbot/.env`. This is not the write configuration's credential in `secrets.env`.

With the services above, the health check tries that credential itself, every 30 minutes and before it would rebuild an unwell stack: it asks `https://cloud.mongodb.com/api/oauth/token` for a token, then asks `https://mcp.mongodb.com` for its tool list. It reads the pair from your clone's `agents/mongodbot/.env` once a stack has been started from that clone, and otherwise from `secrets.env` when both are there. It names only what the answer proves:

| Answer | What it means |
| --- | --- |
| HTTP 401 to the token request | Atlas does not accept the secret: it expired, was revoked or was copied wrong |
| a token, then HTTP 403 from the MCP server | this computer's IP address is not on the configuration's API access list, or the configuration's role does not allow the request |
| anything else | nothing: it is not reported as a refusal, and neither is a paused cluster |

While Atlas refuses, the health check rebuilds nothing, does not give up and leaves writes as they are. It tells you once for each cause and each address the refusal names (by Telegram with a real bot, otherwise on the chat page), checks again every 30 minutes, and restarts the stack's unit once Atlas accepts the credential. The stack unit's own retries go on. While the app is down and you use the local chat page, the runner serves it with the reason and takes no message. With a real Telegram bot there is no chat page: read the reason in the `Runner notice:` the health check sends to your Telegram chat. Without the services no check runs. If neither file holds the pair any more, the next check drops the refusal and the health check rebuilds and reports a stack that is down as before.

**Where to look.** In Atlas, open your project, **Project Access Manager**, the **Service Accounts** tab, the **Atlas Managed MCP** card, then **View Details** on the agent's configuration: there you generate or revoke its client secret and change its roles and API access list ([get started](https://www.mongodb.com/docs/mcp-server/get-started/)).

- **The secret expires.** The [setup guide](setup.md#2-make-the-read-only-atlas-mcp-configuration)'s example makes one that lasts 90 days (2160 hours); Atlas allows from 8 hours to 365 days ([rotate service account secrets](https://www.mongodb.com/docs/atlas/tutorial/rotate-service-account-secrets/)). Generate a new one, shown once, and put it in `ATLAS_MCP_CLIENT_SECRET` in `agents/mongodbot/.env`. The next check restarts the stack with it. By hand: `pnpm run local:stack:stop`, then `pnpm run local:stack`.
- **Your IP address changes.** Atlas accepts MCP connections only from the addresses on the configuration's access list, and a home connection's public address changes now and then. Add the current one, then wait for the next check.

The check is tested against a stand-in for Atlas. It has not been run against Atlas itself.

## If something goes wrong

| Message | What to do |
| --- | --- |
| `.../secrets.env: not found` | create it ([Quickstart step 5](setup.md#5-configure-the-runner)), or `export MONGODBOT_LOCAL_DIR` in this terminal |
| `there is no .../values.json` | the same, for `values.json` |
| `... still holds <REPLACE:...> placeholders` | fill in the keys it names |
| `... is missing: ...` | add the named keys; compare with the template |
| `... does not set _telegram while TELEGRAM_BOT_TOKEN is set` | add `"_telegram": "real"` or `"stand-in"` |
| `the Telegram bot token is not set` | in `real` mode, put `TELEGRAM_BOT_TOKEN` in `secrets.env` |
| `no Node 10.18.1 binary at ...` | `mise install node@10.18.1`, or set `NODE10` |
| `the local stack is not running` | `pnpm run local:stack` |
| `no project id in the stack's containers` | add `"_stack": { "projectId": "<id from the Invoke URL>" }` to `values.json` |
| `the stack of compose project ... already runs` | to restart it: `pnpm run local:stack:stop`, then `pnpm run local:stack` |
| `a container of compose project ... runs, so the stack copy is not rebuilt` | `pnpm run local:stack:stop`, then `pnpm run local:stack` |
| `another start of the stack is in progress` | wait for it to finish |
| `... were not started from the stack copy` | if the containers are yours, run the `docker stop` command in the message, then `pnpm run local:stack` |
| `there is no .../agents/mongodbot/.env` | fill it in ([Quickstart step 4](setup.md#4-start-the-stack)) |
| `the start of the stack failed, it was stopped and writes are off`, or `Writes are off.` | read the reason, then see [writes turned off](#the-local-stack) |
| `The tool catalogue ... differs from the one the runner pinned` | if you changed or updated it yourself, run `pnpm run local:pin-catalogue`, then restart the runner |
| `local app failed before becoming ready: Exited (1)` while the update restarts the stack | seen once in eight starts, cause not found: the update rolls back and restarts the old tree, so the stack is back. The failed container's last 200 lines are in `stack-failed-start.log` in the runner's directory (`cat -v` it, [what it holds](#the-local-stack)); if it repeats, tell the project what it says. `docker logs mongodbot-app-1 2>&1 \| cat -v` shows only the new, healthy container |
| `the stack stayed unhealthy after three rebuilds within an hour` | read `stack-failed-start.log` in the runner's directory (`cat -v` it) and `docker logs mongodbot-app-1 2>&1 \| cat -v` (that is the last container only), fix the cause, run `pnpm run local:stack`, then delete `writes-off` |
| `Runner notice: MongoDBot has not sent the morning brief ...`, `... daily review ...` or `... neither a reply nor a word of why ...` | read the runner's log (`journalctl --user -u mongodbot-runner` with the units); send an unanswered message again |
| `... started its stack on the package volumes it had, because the npm registry could not be reached ...` | check that this machine reaches `registry.npmjs.org`; the next start that does renews them |
| `... a start of the stack was killed and left the process group ... running` | look with the command in the message and stop what is that start's, each by its pid |
| `Start request repeated too quickly` on the stack service | `systemctl --user reset-failed mongodbot-stack`, after you have fixed why it failed |
| `MongoDBot's stack is down and stays down: systemd gave up on mongodbot-stack ...` | read `journalctl --user -u mongodbot-stack`, fix the cause, then `systemctl --user reset-failed mongodbot-stack` and `systemctl --user start mongodbot-stack` |
| `MongoDBot's stack has not been running for 30 minutes ...` | read `journalctl --user -u mongodbot-stack` and fix the cause; it goes on retrying. If you want it off, `pnpm run local:stop` |
| `the stack's MongoDB is not on port 27117` | keep the `mongodb` port in `agents/mongodbot/dev.yaml` at 27117 |
| `indexes not listed by getIndexes ...` | check the MongoDB container's log, then `pnpm run local:setup` |
| `port_in_use: ...` | MongoDBot already runs, or another process holds 8790 or 8791. To restart MongoDBot: `pnpm run local:stop` first |
| `the runner may already be running as pid ...` | `pnpm run local:stop` |
| the chat page says it has no valid key | open the address in `chat-url` again; a restart changes it |
| the browser says 127.0.0.1 refused to connect | MongoDBot runs on another machine and the SSH tunnel to it is closed: run `ssh -N -L 8791:127.0.0.1:8791 <user>@<that host>` again. On one machine, the runner is not running |
| `atlas auth login` ends on a browser page that cannot connect | that sign-in answers on the machine the CLI runs on: on a remote host use `atlas auth login --authType UserAccountLegacy --output plaintext`, which gives a code to enter in any browser |
| log line `write_gate`, `names no watched project, cluster and database` | fill `gateConfig.groupId`, `clusterName` and `databaseName` in `values.json`; until then every write proposal is refused |
| log line `sentinel off` | add `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` to `secrets.env`; until then proposals wait |
| log line `executor off`, or an approved write refused naming `ATLAS_MCP_WRITE_CLIENT_ID` | add the write configuration's id and secret to `secrets.env` |
| chat message `MongoDBot's model ... has not answered a test call` | the provider or the network has not answered for two hours: check the provider's status page and this computer's connection |
| chat message `gate ticks have stopped` with `The checks still run but fail` | the alert check is failing each time: the message ends with its error, often a value in `values.json` |
| brief says `the database checks have not run since ...` | read the newest entry in `sweepTicks` in the local `mongodbot` database, and the runner's log |
| chat message `last automatic update did not finish cleanly` | `journalctl --user -u mongodbot-update`, then `pnpm run doctor` |
| chat message `record of the answers and daily messages ... was damaged` | nothing to repair; look for a reply or brief you expected. The old file is `expected.json.damaged` in the runner's directory |
| a card says the Sentinel has no model key | add `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` to `secrets.env` and restart the runner |
| writes are off: `you chose no changes in setup` | `pnpm run onboard -- --set changes=full`, then `pnpm run onboard` |
| chat message `MongoDBot's model ... refused a test call` | check the model key and the spending limit at the provider. The health check sends the model a one-token request every 30 minutes to find this; it is billed at the provider's rate |
| writes are off: `the write credential is the agent's own`, or `cannot tell` | give the agent its own read-only configuration, set its id as `ATLAS_MCP_CLIENT_ID` in `secrets.env` and restart the runner |
| a removal refused naming `ATLAS_REMOVAL_CLIENT_ID` | set the [removal credential](approvals.md#removing-an-access-list-entry-or-a-database-user) in `secrets.env` and restart the runner |
| chat message `Atlas refused the credentials ...` | check `atlasSignalClientId` in `values.json` and `ATLAS_SIGNAL_CLIENT_SECRET` in `secrets.env`, then restart the runner |
| chat message `Atlas does not allow this computer's address ...` | Atlas lets only listed addresses use a service account. Add the address in the message to the access list of the service account MongoDBot reads with, and of the MCP configuration the agent uses. A home internet address changes now and then, so this can return: ask your provider for a fixed address, or add the new one each time |
| `Runner notice: Atlas refuses the agent's MCP service account ...`, or the agent's Atlas tools fail to sign in | see [When Atlas refuses](#when-atlas-refuses) |
| `agentengine dev up failed (...)` | read what the CLI printed above it, then `stack-failed-start.log` in the runner's directory (`cat -v` it) |
| `mcp server 'mongodb' tools/list failed ... HTTP 403` in the app container's log, with the app exiting at each start | Atlas refused the agent's MCP sign-in: most often this computer's IP address is not on the configuration's access list, or the secret or role is wrong. See [When Atlas refuses](#when-atlas-refuses) |
| after a newer Agent Engine CLI, memory notices begin and the memory server's log says `definition mismatch with the declared configuration` | the newer memory server filters on a field your existing search indexes lack. Drop the two vector indexes it names (your memories are kept), then `docker restart mongodbot-memory-server`, which builds them again: `docker exec mongodbot-mongodb-1 mongosh --quiet <the mdb_memory_ database> --eval 'db.memory_semantic.dropSearchIndex("sem_embedding_vector_index"); db.memory_procedural.dropSearchIndex("proc_embedding_vector_index")'`; `show dbs` in `mongosh` names the database |
| the chat page warns `MongoDBot's agent is not running` | do what the warning says; with no reason given, `pnpm run local:stack`, or read `journalctl --user -u mongodbot-stack` with the units |
