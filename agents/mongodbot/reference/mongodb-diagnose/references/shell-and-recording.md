# Shell forms, recording and recovery

Read before the first shell command, before recording observations, and at every recovery. RUN is the run folder returned by install. Substitute its exact path and the named arguments. Execute one marked form per Bash call from the working directory where the run started. Use file tools for listing, reading, searching and editing records. Keep `tools/` unchanged. Shell redirection, here-documents, chained commands and new scripts are outside the procedure.

## Run forms

Use the install form with the skill source path in the command and no command argument. Keep the project launch folder as the working directory. It verifies and copies the packet and creates the sibling ignore file when absent.

```agent-command
python3 -I {skill}/scripts/diag.py install
```

List run folders when the file tools cannot list them.

```agent-command
ls mongodb-diagnostics
```

Use these clock forms for the manual path, including the UTC folder stamp and the start and end of each evidence step.

```agent-command
date -u +%Y%m%dT%H%M%SZ
```

```agent-command
date -u +%FT%TZ
```

Open the reference using its last-line key. Open one evidence step before its first call. Use one declaration per costly request, repeating the final option for a group. Keep class, target and operation consistent with the CALL record. Classes are `count`, `global-log`, `explain` and `probe`.

```agent-command
python3 -I RUN/tools/diag.py phase {n} {key}
```

```agent-command
python3 -I RUN/tools/diag.py step "{title}"
```

```agent-command
python3 -I RUN/tools/diag.py step "{title}" --plan {class} {target} "{operation}"
```

```agent-command
python3 -I RUN/tools/diag.py status
```

```agent-command
python3 -I RUN/tools/diag.py resume --begin
```

```agent-command
python3 -I RUN/tools/diag.py resume
```

```agent-command
python3 -I RUN/tools/diag.py identity {host}
```

```agent-command
python3 -I RUN/tools/diag.py identity {host} --confirmed "{words}"
```

```agent-command
python3 -I RUN/tools/diag.py identity --databases {names} --confirmed "{words}"
```
Ask the human to reply `inherit {run}`, `fresh run {run}` or `resolve {source step}` for the corresponding operation below. Show the run or source step and pass the reply verbatim as `{words}`.
```agent-command
python3 -I RUN/tools/diag.py inherit --prepare {run-name} "{words}"
```

```agent-command
python3 -I RUN/tools/diag.py inherit --activate
```

```agent-command
python3 -I RUN/tools/diag.py inherit --fresh-run {run-name} "{words}"
```

```agent-command
python3 -I RUN/tools/diag.py inherit --resolve {source-step} "{operation}" {target} "{words}"
```

```agent-command
python3 -I RUN/tools/diag.py abandon
```

```agent-command
python3 -I RUN/tools/diag.py fetch '{address}'
```

```agent-command
python3 -I RUN/tools/diag.py quote '{words}'
```

```agent-command
python3 -I RUN/tools/diag.py quote {D-n} '{words}'
```

```agent-command
python3 -I RUN/tools/diag.py quote {D-n:line} '{words}'
```

```agent-command
python3 -I RUN/tools/diag.py validate --phase {n}
```

```agent-command
python3 -I RUN/tools/diag.py validate
```

Exit 0 completes the operation. Exit 1 gives the refusal. Resolve its named reason before retrying. Exit 2 means the helper failed. Use the manual path for a missing Python or curl, refused permission, damaged packet or helper failure, subject to R6 and the harness guard. A mismatched packet stays intact. Start a new run if its diagnosis is to continue. While the pinned forms are unavailable a guarded run allows only the exact status and abandon forms. The operator can also close a broken run by appending `FINAL abandoned by the operator`.

## Recovery

Follow R8 in `RUN/tools/skill/SKILL.md` for the recovery order.
Status prints the active recovery id and phase path. With no pending event, resume --begin reserves a manual id. A newer event invalidates prior checklists and identity confirmations. If the helper says a marker reuses or predates a recorded id, keep the run held and tell the human.
Use this `RESUME.md` shape with the current run's records. Take both keys from the last lines of the pinned skill and active phase reference.

~~~text
Recovery: native-2
Run: /path/to/RUN
Packet: {Packet from STATE.md}
Phase: 2
Step: E-5
Calls recorded: yes
Target: {Target from STATE.md}
Uncertain requests: {request and record, or none}
Approvals: {original human words still available, or none}
Next action: {first action after identity}
Skill key: {from SKILL.md}
Phase key: {from the active reference}
~~~

Checklist-pending holds all MongoDB calls. Identity-pending allows only `list-connections` and the 0.4 identity forms in `references/phase-0b-gate-and-intake.md` on the selected server and connection. When a prepared import overlaps recovery, obey the stricter restriction and complete both transitions. An import's activation leaves any independent recovery pending. When identity reports a mismatch, hold deployment work. Show the human the helper's exact reply, `confirm {host}`, `restore {host}` or `confirm databases {names}`. Pass the human's reply verbatim with `--confirmed`. Copy each recorded identity change from status into the report.
With no hook, follow R8 and the helper gate while MCP is ungated. Record instructed recovery in the report.

## Run folder

Write sanitized records as each observation returns.

| Path | Record |
|---|---|
| `STATE.md` | Write `Target: host {host}, databases {names}` and put Confirmed, Intake, Barrier, Versions, Series and Current on their own lines. Quote human approvals with time. For a budget increase, ask the human to reply `raise {field} to {total}`, with field minutes, counts, explains or probes. Quote the reply verbatim in `AUTHORIZATION: budget {field} {total} "{words}"`. Keep the skills table, phase hand-offs and the first action under `## Next action`. |
| `deployment/TOOLS.md` | One callable tool per row, with its mark and its required use or reason. Marks are observe, never, on instruction and excluded. |
| `app/APP.md`, `app/MODELS.md`, `app/QUERIES.md`, `app/CALLSITES.txt` | Application map. |
| `deployment/DEPLOYMENT.md`, `deployment/COLLECTIONS.md`, `deployment/INDEXES.md` | Deployment map. |
| `evidence/E-n.md` | One record per evidence step, with calls and excerpt. |
| `research/SOURCES.md`, `research/pages/` | Fetched pages, indexed by D id. |
| `research/KB.md` | One K row per knowledge query, with its generic query, source and version, and returned addresses. |
| `findings/LEDGER.md`, `findings/CHECKLISTS.md`, `findings/CAPABILITIES.md`, `findings/BLOG.md` | Candidate findings and MongoDB's lists. |
| `REPORT.md`, `FIX-PLAN.md` | Report and tickets. |
| `VALIDATION.md`, `QUOTES.md`, `INDEX.md` | Written by the helper. Preserve them. |
| `INHERITED.md`, `FRESH-RUN.md`, `INHERITED-EVIDENCE.md` | Helper-written inherited limits, authorized fresh-run record, and validated predecessor excerpts, when applicable. |

## Recording

Give each step one purpose. Open it before the first call. When the calls return, write one line per MCP call and the minimal sanitized excerpt. If none ran, write `no calls`. Record a knowledge query once in `research/KB.md`. Finish the open record before the next step. Record tool, namespace or dash, purpose, and ok, refused or the error in that order. Step prints the prior step's time. Example:

~~~text
CALL: aggregate | shop.orders | collection statistics | ok

## Excerpt
count: 12000
size: 4100000 bytes
~~~

Keep evidence truthful. The helper cannot see your calls. Record a past call only while its result remains in view and mark it `recorded late`. Otherwise state `excerpt not kept` in the finding. R8 controls missing costly results.

Cite `[E-n]` for a step, `[Q-n]` for a query row, `[D-n:line]` for a page and `[K-n]` for a knowledge query. R1 covers `[{source run}:E-n]` for the direct predecessor. Name the source time and target. Validation refuses ids without a record.

End each phase with `Phase {n} established:`, `Phase {n} open:` and `Phase {n} next:` in STATE.md. Run the phase gate. Correct what it names and rerun at most twice. An unresolved Phase 0 gate stops live work. After two failed retries in a later phase, go on and carry the `not passed` result and coverage gaps into the hand-off. If the helper holds the next phase, report the refusal and preserve the records.

Use status for time, tool counts and pages saved. Keep no parallel tally. It counts database work from the step's opening to its evidence file's last write when it has calls. Separate database and document work into different steps. Apply inherited and current totals together. Keep the raw record of a tool in the harness and write only a sanitized excerpt under RUN.

## Evidence availability matrix

Give each source one disposition.

| State | Record |
|---|---|
| available | Called and returned. |
| refused by privilege | The not-authorized error and the documented privilege. |
| refused by index check | `Index check failed`. The operator can run without the MCP server's `--indexCheck`. |
| not available on this tier | The documentation showing the tier restriction. |
| not available in this server version | The running server lacks the tool. |
| failed | Sanitized error, such as unsupported layout, network error or timeout. A timeout triggers R6. |
| deferred | Executing source awaiting approval, or the approved time limit elapsed. |
| not applicable | Nothing in the deployment for this source. |
| not tried | The reason it was left out. |

Try each catalogue-class source once. Use approval for executing sources, never a matrix cell as the reason to try one. Mark any area whose source is refused, failed, deferred or unavailable as **not assessed** with what would unlock it.

## Three rules for every observation

- **Member.** Record the member named by index counters, latency, plan cache, current operations and explains. Use only `host` or `serverInfo` from that observation's own result. The log and `$queryStats` do not name their member. Write `member not shown by this source` and keep observations from different members separate. MongoDB describes `secondaryPreferred`. A local plain connection was observed on the primary and honoured a supplied preference, so read the member from each result. Member role is OPERATOR-PROVIDED or unknown.
- **Window.** State the window and member for an empty report of usage, slow queries or alerts. Empty telemetry means nothing was collected or retained. See `references/limits.md` before claiming coverage.
- **Sanitized.** Write names of fields, types, shapes and counters. Remove or alias literals, identifiers, hosts and credentials. Keep the target host in `STATE.md` for R8. The helper's identity records and the report's quoted target approval can also name the observed host. Project sensitive fields away before retrieval where possible.

## By hand

Keep the same files, UTC times, calls and excerpts. Ask the human to protect the run folder from version control if install did not create its ignore file. If the clock cannot be used, ask the human to set limits in calls. Use the manually validated summary and quote formats in `references/phase-6-report.md`. For a page the helper cannot fetch, use the address rule in `references/phase-4-version-and-opportunities.md` and the exact fallback described there. Keep the same read-only and approval boundaries.
