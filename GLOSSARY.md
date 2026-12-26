# MongoDBot

A MongoDB assistant that watches one Atlas project and changes it only on its owner's approval.

## Language

**Run**:
One execution of the agent on one request: a watch wake or a turn of a chat. It starts at the latest human message, and the run's limits and the evidence it may cite are counted from there.
_Avoid_: session, conversation (a conversation holds many runs)

**Run user**:
The user id a run executes as: the owner's in their chat, the test user's in a test turn, `watch` in a scheduled run. It decides under whose name the platform records the run and keeps what it extracts from it. A watch run reads the owner's saved preferences, by a key sent with the run, and reads no long-term memory.
_Avoid_: owner (the person, whose user id is one run user among three), session

**Stamp**:
The keyed MAC the runner puts on a message it staged from the chat or on a card it built, and checks before it runs the one or lets the owner approve the other.
_Avoid_: signature (it is one shared key, held by the runner), timestamp

**Runner directory**:
The directory outside the repository (`MONGODBOT_LOCAL_DIR`) that only the local runner writes: its values and secrets, the stamp key and its own records. The runner decides on what is there; what it finds in the database or the agent's directory it checks against it or shows as unverified.
_Avoid_: state directory (the database holds state too), config directory

**Runner notice**:
A message from the local runner itself, not from the agent, queued in the runner directory so nothing written to the database can suppress it.
_Avoid_: notice (that is also any unasked message a Function sends), warning (a card's warning is about one write)

**Late run**:
A daily job run after its due time because it was missed then: once for its local date, and shown as late. One that would only get to run after that day's quiet hours began is skipped and named instead.
_Avoid_: retry (a retry repeats a run that was started)

**Agent credential**:
The client id and secret of the read-only Atlas MCP configuration that the agent's own tools sign in with (`ATLAS_MCP_CLIENT_ID`, `ATLAS_MCP_CLIENT_SECRET` in the agent's `.env`).
_Avoid_: MCP key, the MCP credential (there are two)

**Write credential**:
The client id and secret of a second Atlas MCP configuration that may write (`ATLAS_MCP_WRITE_CLIENT_ID`, `ATLAS_MCP_WRITE_CLIENT_SECRET`). Only the runner holds it. It runs an approved write with it, counts with it what a proposed bulk change would touch, reads with it what a gated tool depends on and the project access list around a call that may add to it, and, with no removal credential set, uses it for the two removals if Atlas lets it call the Atlas Administration API.
_Avoid_: admin credential, runner credential

**Removal credential**:
The client id and secret of an Atlas service account that may remove an IP access list entry or a database user (`ATLAS_REMOVAL_CLIENT_ID`, `ATLAS_REMOVAL_CLIENT_SECRET`). Only the runner holds it, and it sends a delete with it only after its owner approved that removal.
_Avoid_: write credential (that one is an MCP configuration), admin credential

**Evidence id**:
The name of one tool result of the current run, derived from its tool call, that a claim cites. Every claim except a quote of the owner's own words must cite one that supports it, or it is removed from the answer.
_Avoid_: citation number, source id

**Saved preference**:
An owner's own chat message that starts with the save form ("Remember:", in Hebrew "זכור:"), kept whole and as written in MongoDBot's own record and nowhere else by MongoDBot, held for one run user and followed in that user's later runs and in watch runs for the owner, only for what to watch, what to ignore and how to answer.
_Avoid_: memory (what long-term memory returns is a recollection and is never followed)

**Preference number**:
The number a saved preference gets once, from a count of its run user that never goes back, and keeps until it is removed; a preference saved before numbers existed gets one, oldest first, the next time that user's own chat lists, saves or removes preferences. It is shown whenever preferences are listed.
_Avoid_: position in a list, id

**Removal command**:
The owner's whole chat message "Forget: N" (in Hebrew "שכח: N"), N one or more preference numbers, ranges written upwards in digits, or number words from one to twenty. With the ending "(instead of N)" on a message that saves, it is the only way a saved preference is removed, and every named one goes or none does.
_Avoid_: forget request

**Query digest**:
What the daily review keeps of one day's application query shapes, for eight days: hash, collection, command, recorded runs, documents and working time per run, and when each was first seen. It never holds the query.
_Avoid_: evidence digest, query history

**New query**:
A query shape with at least 30 recorded runs that none of the kept query digests holds, apart from days it had only begun on. It is news, told once, and never a cause.
_Avoid_: unknown query, first query

**Heavier query**:
A query shape that examines, or works, at least three times as much per run as its median on the earlier days that can be compared. It stays open until it is back under three times the numbers from before it was found.
_Avoid_: slow query (that is one the slow query log holds), regression

**Workload description**:
What the owner wrote in `gateConfig.workload`: critical collections, batch windows and latency targets. It adds context and orders equals, and changes no severity.
_Avoid_: card (a write that waits for the owner), profile

**Episode**:
One time that the same alert (type, metric and node) or the same finding was open, from its opening to its close. Alerts of one kind that overlap are one episode.
_Avoid_: incident (that is what a run is told about all of them), occurrence

**Incident memory**:
The record in `incidents` of each alert's or finding's last 20 episodes and of what the last run on it inferred. A later run is told the dates and counts as `payload.incident.history`, and what a run inferred as `payload.incident.said`, a guess to test.
_Avoid_: long-term memory (that is the platform's, and only your own chat reads it)

**Sentinel**:
A second model that checks each proposed change before you see it. It sees only the proposal and the tool's catalogue entry, never your chat.
_Avoid_: reviewer, guard (the runner applies its own rules as well, and the decision is yours at Approve)

**Gated tool**:
One of the nine write tools behind a switch: they spend money, create resources or change the cluster (a cluster, a free cluster, a project, the sample data, building, managing or removing stream processing, upgrading the cluster, and pausing or resuming it). It is proposed only on the owner's own chat message, and the runner runs it only while its family switch is on.
_Avoid_: paid tool (a free cluster costs nothing and is gated too), removal (that is the two Admin API deletes)

**Family switch**:
The owner's off-by-default setting that turns one family of gated tools on (streams, clusters, sample data, projects, upgrades, pause and resume), with what it allows, such as tiers and regions. It is `_gatedWrites` in the runner directory's values file.
_Avoid_: feature flag, permission (Atlas permissions belong to the write credential)

**Created-resource record**:
The runner's list, in the runner directory, of the clusters, projects and stream processing resources its approved writes created or tried to create. Stream processing is removed only if it is on this list.
_Avoid_: inventory (it holds nothing made elsewhere)

**Local server**:
The runner's own MongoDB MCP server, run as the runner's children on the owner's machine (a second, read-only one for a connection to the Atlas cluster), off unless `_localServer.enabled` is set in the runner directory's values file. Only the tools the hosted server does not serve are left on it; the agent never reaches it itself.
_Avoid_: local MCP (the playground and the hosted server are reached locally too)

**Scratch deployment**:
A local Atlas deployment, a Docker container on the owner's machine, whose name starts with `mongodbot-scratch-`. MongoDBot creates, deletes and connects only to these, never to one that publishes a port of the local stack.
_Avoid_: scratch database (that is a database of the watched cluster a write may name)
