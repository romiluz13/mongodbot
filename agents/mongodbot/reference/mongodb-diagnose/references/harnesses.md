# Harness setup and barrier checks

Read for the 0.3 server-setting check, for human setup and update remedies, and when resuming without a native hook. Setup and update commands are human actions. Read-only mode is optional: without it the run records `Barrier: writable` and continues.

| Harness | Install | See and load the skills | Make the server read-only | Rung 2 check | Update (the human's step) |
|---|---|---|---|---|---|
| Claude Code | `claude plugin install mongodb@claude-plugins-official` | the session's skill list; load with the Skill tool | `MDB_MCP_READ_ONLY=true` in the environment Claude Code starts from, then a full restart | environment check below | `claude plugin update mongodb@claude-plugins-official`, then restart |
| Codex | `codex plugin marketplace add mongodb/agent-skills`, then `/plugins` | the session's skill catalogue; load by reading the listed `SKILL.md` completely (`/skills` is the human's view) | `MDB_MCP_READ_ONLY = "true"` in the `env` table of the MongoDB server's section in Codex's `config.toml`, or `--readOnly` in its `args` | configuration check below | `/plugins` |
| Cursor (not run by us) | Marketplace, or `/add-plugin mongodb` | Customize, then Skills | the same environment variable, per MongoDB's `mongodb-mcp-setup` skill | environment check below, where the agent's shell shares the server's environment; otherwise rung 1 or 3 | Marketplace |
| Other agents | `npx skills add mongodb/agent-skills`, and the server per `https://www.mongodb.com/docs/mcp-server/get-started/` | the agent's skill list | `--readOnly` or `MDB_MCP_READ_ONLY=true` in the server's configuration | the human shows the setting (rung 3) | the agent's own channel |
| Atlas-managed remote server | the managed plugin, signed in to Atlas | as above | no local setting exists: the mode is set in Atlas (AI client access mode on the App Connections tab, or the MCP configuration) | the human shows that mode (rung 3) | managed by Atlas |

## Environment check

Use this exact form only when the MCP server inherits the same environment. It prints the read-only setting alone. Record true for the selected server, no output as unavailable.

```agent-command
printenv MDB_MCP_READ_ONLY
```

## Codex configuration check

Use this exact agent form in Codex, which has no Bash guard for the skill. It needs Python 3.11 or later. It prints only the read-only state of a named server, or setting not readable here.

```agent-command-hookless
python3 -c '
import os, re, sys
try:
    import tomllib
    path = os.path.join(os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex"), "config.toml")
    with open(path, "rb") as f:
        servers = tomllib.load(f).get("mcp_servers", {})
    if not isinstance(servers, dict):
        raise TypeError
except Exception:
    print("setting not readable here")
    sys.exit(0)
for i, (name, cfg) in enumerate(servers.items()):
    cfg = cfg if isinstance(cfg, dict) else {}
    env = cfg.get("env") if isinstance(cfg.get("env"), dict) else {}
    args = cfg.get("args") if isinstance(cfg.get("args"), list) else []
    odd = not all(isinstance(a, str) for a in args)
    args = [a for a in args if isinstance(a, str)]
    end = args.index("--") if "--" in args else len(args)
    ro = [(j, a) for j, a in enumerate(args) if "readOnly" in a or "read-only" in a]
    plain = [j for j, a in ro if a == "--readOnly" and (j + 1 == len(args) or args[j + 1].startswith("-"))]
    true_form = all(a == "--readOnly=true" or j in plain for j, a in ro)
    on = not odd and true_form and (any(j < end for j, a in ro) or env.get("MDB_MCP_READ_ONLY") == "true")
    shown = name if re.fullmatch("[A-Za-z0-9_.-]{1,64}", name) else "server %d" % (i + 1)
    print(shown + ": read-only " + ("on" if on else "not shown"))
' 2>/dev/null || echo "setting not readable here"
```

For either check tie the output to the pinned server by namespace. Compare the tool's own suffix spelling as R7 directs. If the setting cannot be read or tied to that server, use rung 1 or 3. Keep the configuration contents closed to other readers. Browser, installing, and updating tools remain with the human. The baseline exercised the Claude Code check and skill loads. The other entries are documentation-based.

Read-only and install docs: `https://www.mongodb.com/docs/mcp-server/`, `https://www.mongodb.com/docs/agent-skills/`, `https://www.mongodb.com/docs/claude/`, `https://www.mongodb.com/docs/codex/`, `https://www.mongodb.com/docs/cursor/`, `https://www.mongodb.com/docs/mcp-server/local-mcp/configuration/enable-or-disable-features/`.

## Recovery limits

Claude Code's plugin can gate tool calls in its own bound runs once installed and verified. A plain skill run follows R8 and the helper gate. Without the guarded plugin, the helper cannot intercept MCP. The opt-in Codex adapter is for compaction context. Cursor observes compaction and follows instructed recovery. Record the actual recovery mechanism with the evidence. A form-3-only deployment needs fresh human confirmation at each boundary.

## Setup problems

When preflight stops, tell the human in plain words, without rung names or record ids. Open with one line: the diagnosis has not started, and why. Then list what is ready, what is missing, and numbered steps for the human, ending with the exact line that starts the run again. Ask at most one question, such as which cluster to diagnose.

| What the agent sees | Likely cause | What the human does |
|---|---|---|
| No MongoDB tools in the live list | The MongoDB plugin is missing, or the session started before it was installed | Install it from the table above, quit the harness completely and start it again |
| No connection from `list-connections`, or `The configured connection string is not valid` | The server received no connection string, or a placeholder | Set `MDB_MCP_CONNECTION_STRING` in the environment the harness starts from, such as a shell profile, or a project `.envrc` followed by `direnv allow`. Quit the harness completely and start it from that terminal in the application folder |
| Authentication failed | Wrong user, password or `authSource` | Check the user in Atlas under Database Access, or add `authSource=admin` for a self-managed user created in admin |
| Server selection timed out | The cluster is paused, the host is wrong, or this machine's address is not on the Atlas access list | Resume the cluster, check the host, or add the address under Network Access |
| A host the human did not name answers | The environment points at another cluster | Ask which cluster to diagnose, then follow the identity hold in Phase 0b |
| `python3` missing | The helper needs Python | Install Python 3, or continue on the manual path |
| Write tools listed, or a user that can write | Read-only mode is off | Nothing: the run continues and calls no write tool |
| Some telemetry refused as not authorized | The user lacks `clusterMonitor` | Optional: grant it for fuller coverage. The run marks those areas not assessed |

Never ask for the connection string, and never read or print it or a file that holds it.
