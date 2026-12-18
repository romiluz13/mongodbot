#!/usr/bin/env python3
"""Claude Code's local diagnosis guard."""

from contextlib import ExitStack, contextmanager
from datetime import datetime, timezone
from fcntl import LOCK_EX, flock
from hashlib import sha256
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import sys
import tempfile


SOURCE = Path(__file__).resolve().with_name("diag.py")
MANIFEST = "tools/skill/scripts/MANIFEST.sha256"
RUN_STAMP = re.compile(r"[0-9]{8}T[0-9]{6}Z")
FORM_HELP = "Use the documented forms in the pinned references/shell-and-recording.md or active phase reference."
MAX_COMMAND_BYTES = 16 * 1024
PIPE = "\0pipe"
CREDENTIAL_NAMES = {".aws", ".ssh", ".gnupg", "gcloud", ".azure", ".kube", ".netrc", ".npmrc",
                    "credentials", "credentials.json", "id_rsa", "id_ed25519"}
FILE_TOOLS = {"Edit": "file_path", "Write": "file_path", "NotebookEdit": "notebook_path"}
PROTECTED_FILES = {"VALIDATION.md", "VALIDATION.linked.md", "RESUME-REQUIRED", "INHERITED.md", "FRESH-RUN.md",
                   "INHERITED-EVIDENCE.md", "PHASE.md", "research/SOURCES.md"}
PROTECTED_FOLDED = {name.casefold() for name in PROTECTED_FILES}
PROTECTED_TREES = {".hook", "tools"}
TOOL_REFERENCE = "tools/skill/references/tools.md"
MCP_TOOL = re.compile(r"(mcp__.+__)([A-Za-z0-9_-]+)")
MONGODB_NAMESPACES = {"mcp__mongodb__", "mcp__plugin_mongodb_mongodb__"}
MONGODB_TOOLS = {
    "aggregate", "aggregate-db", "atlas-connect-cluster", "atlas-create-access-list",
    "atlas-create-cluster", "atlas-create-db-user", "atlas-create-free-cluster", "atlas-create-project",
    "atlas-get-performance-advisor", "atlas-get-regions", "atlas-inspect-access-list",
    "atlas-inspect-cluster", "atlas-list-alerts", "atlas-list-clusters", "atlas-list-db-users",
    "atlas-list-orgs", "atlas-list-projects", "atlas-load-sample-dataset",
    "atlas-local-connect-deployment", "atlas-local-create-deployment", "atlas-local-delete-deployment",
    "atlas-local-list-deployments", "atlas-pause-resume-cluster", "atlas-streams-build",
    "atlas-streams-discover", "atlas-streams-manage", "atlas-streams-teardown", "atlas-upgrade-cluster",
    "collection-indexes", "collection-schema", "collection-storage-size", "connect", "count",
    "create-collection", "create-index", "db-stats", "delete-many", "disconnect", "drop-collection",
    "drop-database", "drop-index", "explain", "export", "find", "insert-many", "list-collections",
    "list-connections", "list-databases", "list-knowledge-sources", "mongodb-logs", "rename-collection",
    "search-knowledge", "update-many",
}
BOOTSTRAP_TOOLS = {"list-knowledge-sources", "list-connections"}
CONNECTION_TOOLS = {"connect": "connectionName", "disconnect": "connectionId",
                    "atlas-local-connect-deployment": "deploymentName", "remote-atlas-connect": None}
BOOTSTRAP_HOLD = "Call list-knowledge-sources on the server the human chose first (step 0.2)."
NAMESPACE_HOLD = "Use the pinned MongoDB namespace recorded in Server: in STATE.md."
EXCLUDED_STAGES = {"$out", "$merge", "$changeStream"}
COLLECTION_READ_STAGES = {"$lookup", "$unionWith", "$graphLookup"}
COLLECTION_STAGES = {"$collStats", "$indexStats", "$listCatalog", "$planCacheStats", "$listSearchIndexes"}
ADMIN_STAGES = {"$currentOp", "$queryStats", "$listLocalSessions"}
CATALOGUE_FIND = {"admin.system.version", "admin.system.users", "config.shards",
                  "config.settings", "local.system.replset"}
IDENTITY_PIPELINES = [
    [{"$currentOp": {"allUsers": False, "idleConnections": False}}, {"$limit": 1},
     {"$project": {"_id": 0, "host": 1, **roles}}]
    for roles in ({"roles": "$$USER_ROLES"}, {})
]
FRESHNESS_PIPELINE = [
    {"$currentOp": {"allUsers": False, "idleConnections": True}},
    {"$match": {"appName": {"$regex": "^MongoDB MCP Server"}}},
    {"$group": {"_id": "$appName", "connections": {"$sum": 1}}},
]

DECISION_INPUTS = {
    "CLAUDE_PROJECT_DIR": ("harness", "selector", "Session launch root"),
    "cwd": ("harness", "selector", "Command-relative paths, bounded launch-root fallback"),
    "local path metadata": ("harness", "selector", "Resolve containment, file type and link checks"),
    "home directory": ("harness", "selector", "Protect broad or credential-bearing search paths"),
    "session_id": ("harness", "selector", "Match run owner"),
    "tool_use_id": ("harness", "selector", "Match install receipt or MCP admission"),
    "hook_event_name": ("harness", "selector", "Choose the hook event"),
    "source": ("harness", "selector", "Choose the startup or recovery event"),
    "tool_name": ("harness", "selector", "Choose the tool and namespace policy"),
    "tool_input": ("agent", "recovery", "Check only the requested documented form, path or operation"),
    "tool_response": ("harness", "selector", "Bind the helper's successful install"),
    "run directories": ("helper", "selector", "Direct children only"),
    "SKILL-SOURCE": ("helper", "selector", "Match installed source"),
    ".hook-installs": ("hook", "selector", "Snapshot the prior run directories"),
    ".hook/owner": ("hook", "selector", "Pin the session, base, run and packet"),
    "packet": ("helper", "selector", "Verify pinned forms, tool names and helper bytes"),
    "Packet": ("agent", "selector", "Must agree with the hook-owned packet digest"),
    "Server": ("agent", "selector", "First value pinned"),
    "Connection": ("agent", "selector", "First selected connection pinned"),
    "Target": ("agent", "selector", "Own target draft until the helper records or confirms it"),
    "sibling Target": ("agent", "selector", "Sibling draft has no authority over its recorded target"),
    "own target record": ("helper", "selector", "Protected first target and confirmed changes"),
    "sibling target record": ("helper", "selector", "Read-only target records for same-target checks"),
    ".hook/server": ("hook", "selector", "Canonical server choice"),
    ".hook/connection": ("hook", "selector", "Canonical connection choice"),
    ".hook/target-connection": ("hook", "selector", "Canonical legacy recovery choice"),
    "Barrier": ("agent", "authorization", "Append-only rungs, human provenance instructed, not enforced"),
    "budget authorizations": ("agent", "authorization", "Exact budget line, human provenance instructed, not enforced"),
    "intake restriction": ("agent", "count", "Observed restriction is retained"),
    "operator closing line": ("operator", "authorization", "Exact closure line, provenance instructed, not enforced"),
    "identity approval": ("helper", "authorization", "Recorded confirmed words, provenance instructed, not enforced"),
    "connection approval": ("helper", "authorization", "Pending label from a closed reply, with instructed provenance"),
    "connection bind": ("helper", "selector", "Returned ID bound once to a consumed approval"),
    "inheritance approvals": ("helper", "authorization", "Recorded inheritance, resolution and fresh-run words"),
    ".hook/authorizations.jsonl": ("hook", "authorization", "Append-only copies of recognized authorizations"),
    ".hook/decision-lock": ("hook", "selector", "Serialize pins, connection records and admission accounting"),
    "VALIDATION.md": ("helper", "recovery", "Recovery state, identity, gates, opens and closure"),
    "RESUME-REQUIRED": ("hook", "recovery", "Latest recovery boundary"),
    ".hook/consumed-*": ("helper", "recovery", "Consumed recovery IDs"),
    "PHASE.md": ("helper", "recovery", "Current phase reference"),
    "INHERITED.md": ("helper", "count", "Inherited limits and held operations"),
    "FRESH-RUN.md": ("helper", "authorization", "Siblings individually authorized for fresh work"),
    "evidence": ("agent", "count", "May raise observed count or time"),
    ".hook/calls.jsonl": ("hook", "count", "Single-use connection admissions, freshness reads and count/time floors"),
    "next action": ("agent", "recovery", "Summary guidance only"),
}


def bundled_helper():
    spec = importlib.util.spec_from_file_location("diagnose_helper", SOURCE)
    module = importlib.util.module_from_spec(spec)
    sys.dont_write_bytecode = True
    spec.loader.exec_module(module)
    return module


def deny(reason):
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                   "permissionDecisionReason": reason}}


def read_record(path):
    if path.is_symlink():
        raise ValueError("a diagnosis record is a symlink")
    if not path.is_file():
        return ""
    if path.stat().st_nlink != 1:
        raise ValueError("a diagnosis record is a hard link")
    return path.read_text(encoding="utf-8")


def atomic_text(path, text):
    if path.is_symlink():
        raise ValueError("a hook record is a symlink")
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                     prefix=".incoming-", delete=False) as file:
        incoming = Path(file.name)
        try:
            file.write(text)
            file.close()
            incoming.replace(path)
        finally:
            incoming.unlink(missing_ok=True)


@contextmanager
def decision_lock(run):
    path = run / ".hook/decision-lock"
    if path.parent.is_symlink():
        raise ValueError("the hook directory is a symlink")
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600), "w") as lock:
        if os.fstat(lock.fileno()).st_nlink != 1:
            raise ValueError("the decision lock is a hard link")
        flock(lock, LOCK_EX)
        yield


def log_records(run, name):
    return [json.loads(line) for line in read_record(run / ".hook" / name).splitlines()]


def append_log(run, name, entry):
    path = run / ".hook" / name
    flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW
    with os.fdopen(os.open(path, flags, 0o600), "a", encoding="utf-8") as stream:
        if os.fstat(stream.fileno()).st_nlink != 1:
            raise ValueError("a hook log is a hard link")
        stream.write(json.dumps(entry) + "\n")


def pin_selector(run, filename, current, label):
    path = run / ".hook" / filename
    pinned = read_record(path).strip()
    if pinned and current != pinned:
        raise SystemExit(f"The recorded {label} differs from its pinned choice. Restore its original value.")
    if current and not pinned:
        atomic_text(path, current + "\n")
    return current


def sync_authorizations(run, helper, state, validation):
    inherited = helper.read("INHERITED.md")
    barriers = helper.barrier_lines(state)
    approval_sources = {
        "STATE.md": [line for line in state.splitlines() if helper.budget_authorizations(line)],
        "VALIDATION.md": [line for line in validation.splitlines() if (
            line == helper.OPERATOR_CLOSURE
            or line.startswith(helper.CONNECTION_APPROVAL)
            or line.startswith(helper.CONNECTION_REQUEST)
            or re.fullmatch(r'AUTHORIZATION: identity(?:-change)? (?:preflight|(?:native|manual)-[1-9]\d*) ".+"',
                            line)
        )],
        "FRESH-RUN.md": [line for line in helper.read("FRESH-RUN.md").splitlines()
                         if re.fullmatch(r'AUTHORIZATION: fresh run ".+"', line)],
        "INHERITED.md": [line for line in inherited.splitlines()
                         if re.fullmatch(r'AUTHORIZATION: (?:inherit|resolve .+ \|) ".+"', line)],
    }
    predecessor = helper.named_field(inherited, "Source")
    if (RUN_STAMP.fullmatch(predecessor)
            and helper.named_field(inherited, "Source closure") == helper.OPERATOR_CLOSURE):
        approval_sources[f"{predecessor}/VALIDATION.md"] = [helper.OPERATOR_CLOSURE]
    seen = log_records(run, "authorizations.jsonl")
    old_barriers = [entry["line"] for entry in seen
                    if entry["source"] == "STATE.md" and entry["line"].startswith("Barrier:")]
    if barriers[:len(old_barriers)] != old_barriers:
        raise SystemExit("A previously recorded authorization in STATE.md changed or was removed. Append Barrier lines.")
    for entry in seen:
        name = entry["source"]
        if name == "STATE.md" and entry["line"].startswith("Barrier:"):
            continue
        if entry["line"] not in approval_sources.get(name, ()):
            raise SystemExit(f"A previously recorded authorization in {name} changed or was removed.")
    for line in barriers[len(old_barriers):]:
        entry = {"source": "STATE.md", "line": line}
        append_log(run, "authorizations.jsonl", entry)
        seen.append(entry)
    return [entry["line"] for entry in record_authorizations(run, approval_sources, seen)
            if entry["source"] == "STATE.md"]


def record_authorizations(run, sources, seen):
    for source, lines in sources.items():
        for line in dict.fromkeys(lines):
            entry = {"source": source, "line": line}
            if entry not in seen:
                append_log(run, "authorizations.jsonl", entry)
                seen.append(entry)
    return seen


def run_folders(base):
    if base.is_symlink() or not base.is_dir():
        return []
    return sorted(path for path in base.iterdir()
                  if RUN_STAMP.fullmatch(path.name) and not path.is_symlink() and path.is_dir())


def diagnosis_base(cwd, session_id):
    if project := os.environ.get("CLAUDE_PROJECT_DIR"):
        base = Path(project).resolve(strict=True) / "mongodb-diagnostics"
        if base.is_symlink():
            raise ValueError("the diagnosis directory is a symlink")
        return base, True
    for directory in (cwd, *cwd.parents):
        base = directory / "mongodb-diagnostics"
        if base.is_symlink():
            raise ValueError("the diagnosis directory is a symlink")
        if base.is_dir():
            for run in run_folders(base):
                owner = run / ".hook/owner"
                if owned_by(run, session_id) or (
                    not owner.parent.is_symlink() and not owner.exists() and not owner.is_symlink()
                ):
                    return base, True
            return base, False
    return cwd / "mongodb-diagnostics", False


def owned_by(run, session_id):
    try:
        if (run / ".hook").is_symlink():
            return False
        raw = read_record(run / ".hook/owner")
        record = json.loads(raw) if raw else {}
        return (record.get("session_id") == session_id and record.get("run") == str(run)
                and record.get("base", str(run.parent)) == str(run.parent))
    except (OSError, ValueError, AttributeError):
        return False


def manifest_file(run):
    path = run / MANIFEST
    if path.resolve() != path:
        raise ValueError("the run manifest crosses a link")
    return read_record(path)


def install_receipt(base, event):
    session_id = event.get("session_id")
    tool_use_id = event.get("tool_use_id")
    if not isinstance(session_id, str) or not session_id or not isinstance(tool_use_id, str) or not tool_use_id:
        raise ValueError("the install event lacks its session or tool-use id")
    key = sha256(json.dumps([session_id, tool_use_id]).encode("utf-8")).hexdigest()
    receipts = base / ".hook-installs"
    if receipts.is_symlink():
        raise ValueError("the install receipt directory is a symlink")
    return receipts / key


def remember_install(base, event):
    if base.is_symlink():
        raise ValueError("the diagnosis folder is a symlink")
    receipt = install_receipt(base, event)
    receipt.parent.mkdir(parents=True, exist_ok=True)
    atomic_text(receipt, json.dumps([run.name for run in run_folders(base)]) + "\n")


def bind_install(base, event):
    receipt = install_receipt(base, event)
    previous = read_record(receipt)
    if not previous:
        return
    receipt.unlink()
    response = event.get("tool_response", {})
    if not isinstance(response, dict):
        return
    result = response.get("stdout")
    if response.get("interrupted") or not isinstance(result, str) or len(result.splitlines()) != 1:
        return
    run = Path(result.rstrip("\r\n"))
    if run not in run_folders(base) or run.name in json.loads(previous):
        return
    if run.resolve() != run or (run / "VALIDATION.md").exists():
        return
    if read_record(run / "SKILL-SOURCE").strip() != str(SOURCE.parent.parent / "SKILL.md"):
        return
    manifest = manifest_file(run)
    if not manifest or manifest != read_record(SOURCE.parent / "MANIFEST.sha256"):
        return
    directory = run / ".hook"
    try:
        directory.mkdir()
    except FileExistsError:
        return
    owner = {"session_id": event["session_id"], "run": str(run),
             "base": str(base), "packet": sha256(manifest.encode("utf-8")).hexdigest()}
    atomic_text(directory / "owner", json.dumps(owner) + "\n")


def shell_words(command, *, template=False):
    if not isinstance(command, str) or any(char in command for char in "\r\n\0"):
        return []
    quote = ""
    escaped = False
    words = []
    start = 0
    for index, char in enumerate(command):
        if escaped:
            escaped = False
        elif quote == "'":
            if char == quote:
                quote = ""
        elif char == "\\":
            escaped = True
        elif quote == '"':
            if char == quote:
                quote = ""
            elif char in "$`":
                return []
        elif char in "'\"":
            quote = char
        elif char == "|":
            try:
                words.extend(shlex.split(command[start:index]))
            except ValueError:
                return []
            words.append(PIPE)
            start = index + 1
        elif not template and char in "$`;&<>(){}*?[]~#!":
            return []
    try:
        return words + shlex.split(command[start:])
    except ValueError:
        return []


def helper_request(words, cwd, base):
    if len(words) < 4 or words[:2] != ["python3", "-I"]:
        return None
    helper = (cwd / words[2]).resolve()
    run = helper.parent.parent
    if helper != run / "tools/diag.py" or run.parent != base or not RUN_STAMP.fullmatch(run.name):
        return None
    return run


def is_install(words, cwd):
    return (len(words) == 4 and words[:2] == ["python3", "-I"] and words[-1] == "install"
            and (cwd / words[2]).resolve() == SOURCE)


def active_runs(base, session_id, helper):
    active = []
    for run in run_folders(base):
        if not owned_by(run, session_id):
            continue
        validation = read_record(run / "VALIDATION.md")
        if not helper.closed(validation):
            active.append(run)
        elif helper.OPERATOR_CLOSURE in validation.splitlines():
            with decision_lock(run):
                record_authorizations(run, {"VALIDATION.md": [helper.OPERATOR_CLOSURE]},
                                      log_records(run, "authorizations.jsonl"))
    return active


def pinned_forms(run, helper):
    helper.ROOT = run
    manifest = manifest_file(run)
    ownership = json.loads(read_record(run / ".hook/owner"))
    validation = read_record(run / "VALIDATION.md")
    digest = ownership.get("packet")
    if validation and helper.field("Packet") != digest:
        raise ValueError("the written packet digest differs from the owner record")
    if not manifest or sha256(manifest.encode("utf-8")).hexdigest() != digest:
        raise ValueError("the manifest no longer matches the packet")
    entries = helper.packet_entries(manifest.encode("utf-8"))
    body = helper.local_file(run, "tools/skill/scripts/forms.json").read_bytes()
    if sha256(body).hexdigest() != entries.get("scripts/forms.json"):
        raise ValueError("the forms hash differs")
    commands = [form["command"] for form in json.loads(body)["forms"]]
    if not commands or any(not isinstance(command, str) or not command for command in commands):
        raise ValueError("the forms list is invalid")
    return commands


def safe_search_path(value, cwd, project):
    if not value or value.startswith("-") or not value.isprintable():
        return False
    def allowed(path):
        return all(not (part.casefold().startswith(".env") or part.casefold() in CREDENTIAL_NAMES
                        or part.casefold().endswith((".pem", ".key")))
                   for part in path.parts)
    resolved = (cwd / value).resolve()
    return (resolved.is_relative_to(project) and resolved != Path.home().resolve()
            and resolved != Path(resolved.anchor) and allowed(Path(value)) and allowed(resolved))


def form_argument(template, value, run, cwd, helper):
    if template == "RUN/tools/diag.py":
        return (cwd / value).resolve() == run / "tools/diag.py"
    if template == "{skill}/scripts/diag.py":
        return (cwd / value).resolve() == SOURCE
    if template == "{n}":
        return value in tuple(str(num) for num in range(7))
    if template == "{class}":
        return value in helper.COSTLY
    if template == "{run-name}":
        return RUN_STAMP.fullmatch(value) is not None
    if template == "{source-step}":
        return re.fullmatch(RUN_STAMP.pattern + r":E-[1-9][0-9]*", value) is not None
    if template in ("{D-n}", "{D-n:line}"):
        suffix = r":[1-9][0-9]*" if template == "{D-n:line}" else ""
        return re.fullmatch(r"D-[1-9][0-9]*" + suffix, value) is not None
    if template == "{host}":
        return re.fullmatch(r"[\w.\[\]:-]+", value) is not None
    if template == "{address}":
        try:
            helper.allowed(helper.without_source_tag(value)[0])
        except SystemExit:
            return False
        return True
    if template == "--exclude-dir=<dependency folder>":
        return value.startswith("--exclude-dir=") and bool(value.removeprefix("--exclude-dir=").strip())
    if template == "{folders}":
        return safe_search_path(value, cwd, run.parent.parent)
    if template in ("{connection-id}", "{connection-label}"):
        return helper.connection_label(value)
    if template == "{names}":
        return bool(value.strip()) and not value.startswith("-") and value.isprintable()
    if template == "{words}":
        return bool(value.strip()) and helper.valid_reply_chars(value)
    if template in ("{title}", "{operation}", "{target}", "{key}", "<term>|<term>"):
        return bool(value.strip()) and value.isprintable()
    return value == template


def command_matches(command, words, run, cwd, helper):
    if not words:
        return False
    template = shell_words(command.replace("<confirmed folders>", "{folders}"), template=True)
    extra = len(words) - len(template)
    if extra > 0:
        if "{names}" in template or "{folders}" in template:
            variadic = "{names}" if "{names}" in template else "{folders}"
            at = template.index(variadic)
            template[at:at + 1] = [variadic] * (extra + 1)
        elif "--plan" in template and extra % 4 == 0:
            template += template[-4:] * (extra // 4)
    return len(words) == len(template) and all(
        form_argument(expected, actual, run, cwd, helper) for expected, actual in zip(template, words)
    )


def bash_decision(base, event, helper, words, cwd):
    session_id = event.get("session_id")
    requested = helper_request(words, cwd, base)
    active = active_runs(base, session_id, helper)
    if not active:
        if is_install(words, cwd):
            remember_install(base, event)
        return None
    if len(active) != 1 and requested not in active:
        return deny("More than one open diagnosis belongs to this session. Finish one before normal work.")
    run = requested if requested in active else active[0]
    try:
        forms = pinned_forms(run, helper)
    except (OSError, ValueError, KeyError, TypeError, SystemExit):
        prefix = shlex.join(["python3", "-I", str(run / "tools/diag.py")])
        return deny(f"The pinned forms.json or its manifest could not be verified. "
                    f"Use only {prefix} status or {prefix} abandon.")
    if any(command_matches(command, words, run, cwd, helper) for command in forms):
        if requested == run and (words[3:] in (["resume"], ["resume", "--begin"])
                                or words[3:4] == ["identity"] and words[-2:-1] == ["--confirmed"]):
            return None
        validation = read_record(run / "VALIDATION.md")
        if mismatch := helper.identity_mismatch(validation):
            return deny(helper.identity_hold(mismatch))
        try:
            with decision_lock(run):
                state = helper.read("STATE.md")
                if read_record(run / ".hook/server"):
                    pin_selector(run, "server", helper.named_field(state, "Server"), "Server:")
                pinned_connection(run, helper, state, validation)
                sync_authorizations(run, helper, state, validation)
        except SystemExit as error:
            return deny(str(error))
        if is_install(words, cwd):
            remember_install(base, event)
        return None
    return deny(FORM_HELP + "\n" + "\n".join(forms))


def file_decision(base, runs, cwd, value):
    if not runs:
        return None
    path = cwd / value
    candidates = {Path(os.path.normpath(path)), path.resolve()}
    receipts = base / ".hook-installs"
    alternate = base / ".HOOK-INSTALLS"
    case_insensitive = alternate.exists() and receipts.exists() and alternate.samefile(receipts)
    receipt_root = Path(str(receipts).casefold()) if case_insensitive else receipts
    for candidate in candidates:
        compared = Path(str(candidate).casefold()) if case_insensitive else candidate
        if compared.is_relative_to(receipt_root):
            return deny(".hook-installs is hook-owned. Use the pinned diagnosis helper.")
    for run in runs:
        alternate = run.with_name(run.name.lower())
        case_insensitive = alternate.exists() and alternate.samefile(run)
        root = Path(str(run).casefold()) if case_insensitive else run
        protected = PROTECTED_FOLDED if case_insensitive else PROTECTED_FILES
        for candidate in candidates:
            compared = Path(str(candidate).casefold()) if case_insensitive else candidate
            if compared.is_relative_to(root) and compared != root:
                relative = compared.relative_to(root)
                if relative.parts[0] in PROTECTED_TREES or relative.as_posix() in protected:
                    return deny(f"{relative} is helper-owned. Use the pinned diagnosis helper.")
    return None


def session_context(message):
    return {"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": message}}


def mark_boundary(run, helper):
    directory = run / ".hook"
    lock = directory / "recovery-lock"
    with os.fdopen(os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600), "w") as handle:
        flock(handle, LOCK_EX)
        validation = read_record(run / "VALIDATION.md")
        marker = run / "RESUME-REQUIRED"
        recorded = re.findall(r"^(?:RECOVERY \S+|IDENTITY ok|RULES shown) (" + helper.RECOVERY_ID
                              + r")(?: |$)", validation, re.M)
        pending = read_record(marker).splitlines()
        if pending and re.fullmatch(helper.RECOVERY_ID, pending[0]):
            recorded.append(pending[0])
        newest = max([0, *map(helper.recovery_number, recorded), *helper.consumed_recovery_numbers()])
        timestamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        atomic_text(marker, f"native-{newest + 1}\n{timestamp}\n")


def diagnosis_event(base, event, helper):
    source = event.get("source")
    if source in ("startup", "resume"):
        names = []
        for run in run_folders(base):
            validation = read_record(run / "VALIDATION.md")
            if validation and not helper.closed(validation):
                names.append(str(run))
        if names:
            return session_context("Unfinished MongoDB diagnoses:\n" + "\n".join(names) +
                                   "\nA new session starts a new run. Read step 0.0 before you proceed.")
        return None
    runs = active_runs(base, event.get("session_id"), helper)
    if not runs:
        return None
    if event["hook_event_name"] == "PreCompact":
        summaries = []
        for run in runs:
            helper.ROOT = run
            phase, reference = helper.current_phase()
            steps = helper.steps()
            action = re.search(r"^## Next action[ \t]*\n+([^\n]+)", helper.read("STATE.md"), re.M)
            summaries.append(
                f"Continue the user-started mongodb-diagnose run at {run}. "
                f"Phase: {phase if phase is not None else 'not opened'}. "
                f"Open step: {steps[-1]['id'] if steps else 'none'}. "
                f"Next action: {action[1][:400] if action else 'run status'}. "
                f"Before any deployment call, run {run / 'tools/diag.py'} status with python3 -I, "
                f"read {run / 'tools/skill/SKILL.md'} and "
                f"{run / reference if reference else 'the active phase reference'}, "
                "recover the open step, complete the resume check and compare target identity. "
                "Treat interrupted expensive requests as unknown and do not repeat them. "
                "Approvals require the original human words. Durable state and evidence outrank "
                "this summary. Do not start another diagnosis or switch connection."
            )
        return "\n".join(summaries)[:9999]
    if source == "compact":
        instructions = []
        for run in runs:
            helper.ROOT = run
            try:
                mark_boundary(run, helper)
            except (OSError, ValueError, SystemExit):
                instructions.append("Recovery marker failed. Before any MCP call, run the pinned "
                                    "helper status and begin manual recovery if no event is pending.")
            _, reference = helper.current_phase()
            paths = ["tools/diag.py", "tools/skill/SKILL.md", "tools/skill/references/shell-and-recording.md"]
            if reference:
                paths.append(reference)
            absolute = "\n".join(str(run / path) for path in paths)
            relative = "\n".join(f"{base.name}/{run.name}/{path}" for path in paths)
            instructions.append(absolute if len(absolute) < 1100 else relative)
        message = ("Before using MongoDB MCP: run the pinned helper's status with python3 -I. Read the pinned "
                   "skill, shell and recording rules, and active phase. Write RESUME.md, run resume and "
                   "check target identity.\n" + "\n".join(instructions))
        if len(message) >= 2000:
            message = ("Before using MongoDB MCP, run status with python3 -I at each owned run's tools/diag.py "
                       "under mongodb-diagnostics/. Read its tools/skill/SKILL.md, "
                       "tools/skill/references/shell-and-recording.md and the active phase from status. "
                       "If no event is pending, use resume --begin. Fill RESUME.md, run resume and check identity.")
        return session_context(message)
    return None


def tool_inventory(helper):
    text = helper.read(TOOL_REFERENCE)
    before, excluded = text.split("\n## Excluded\n", 1)
    excluded, conditional = excluded.split("\n## On the human's explicit instruction\n", 1)
    after, atlas = before.split("\n### Atlas plane\n", 1)

    def names(body):
        return set(re.findall(r"`([a-z][a-z0-9-]+)`", body))

    def table_names(body):
        return names("\n".join(row.split("|", 2)[1] for row in body.splitlines() if row.startswith("|")))

    database, control = table_names(after), table_names(atlas)
    return database, control | names(conditional), names(excluded)


def pinned_connection(run, helper, state, validation):
    current = helper.named_field(state, "Connection")
    approved = helper.connection_change(validation)
    if approved:
        if current != approved["id"]:
            raise SystemExit("Connection: differs from the helper's approved selection. Use the documented connection command.")
        path = run / ".hook/connection"
        if read_record(path).strip() != current:
            atomic_text(path, current + "\n")
        return current
    return pin_selector(run, "connection", current, "Connection:")


def selected_connection(run, helper, state, validation, selected, recovery):
    if helper.connection_change(validation):
        return selected
    if (recovery == "identity" and not selected) or read_record(run / ".hook/target-connection"):
        trusted_target = helper.recorded_target(validation)
        previous = re.search(r"(?:^|,\s*)connection (\S[^,]*)(?:,|$)", trusted_target)
        fallback = pin_selector(run, "target-connection", previous[1].strip() if previous else "",
                                "Target: connection")
        draft = re.search(r"(?:^|,\s*)connection (\S[^,]*)(?:,|$)", helper.named_field(state, "Target"))
        if fallback and (not draft or draft[1].strip() != fallback):
            raise SystemExit("Target: connection differs from its pinned choice. Restore its original value.")
        if selected and fallback != selected:
            raise SystemExit("The selected Connection: differs from the pinned recovery connection.")
        if recovery == "identity":
            return selected or fallback
    return selected


def correct_connection(arguments, connection):
    if connection in ("not available", "unavailable"):
        return "connectionId" not in arguments
    return bool(connection) and arguments.get("connectionId") == connection


def identity_shape(tool, arguments):
    if tool == "list-databases":
        return not arguments.keys() - {"connectionId"}
    given = admin_pipeline(tool, arguments)
    return any(given == json.dumps(form, sort_keys=True) for form in IDENTITY_PIPELINES)


def admin_pipeline(tool, arguments):
    if (tool == "aggregate-db" and arguments.keys() - {"connectionId"} == {"database", "pipeline"}
            and arguments["database"] == "admin"):
        return json.dumps(arguments["pipeline"], sort_keys=True)
    return None


def contains_excluded_stage(value):
    if isinstance(value, dict):
        return bool(EXCLUDED_STAGES & value.keys()) or any(map(contains_excluded_stage, value.values()))
    if isinstance(value, list):
        return any(map(contains_excluded_stage, value))
    return False


def collection_reads(pipeline, database):
    if not isinstance(pipeline, list):
        return set()
    targets = set()
    for stage in pipeline:
        if not isinstance(stage, dict):
            continue
        for name in COLLECTION_READ_STAGES & stage.keys():
            body = stage[name]
            if isinstance(body, str) and name == "$unionWith":
                targets.add(f"{database}.{body}")
            if isinstance(body, dict):
                field = "coll" if name == "$unionWith" else "from"
                collection = body.get(field)
                source_db = body.get("db", database) if name == "$unionWith" else database
                if isinstance(collection, str) and isinstance(source_db, str):
                    targets.add(f"{source_db}.{collection}")
                targets.update(collection_reads(body.get("pipeline"), source_db))
        facets = stage.get("$facet")
        if isinstance(facets, dict):
            for branch in facets.values():
                targets.update(collection_reads(branch, database))
    return targets


def costly_requests(tool, arguments, helper):
    database, collection = (arguments.get(field) for field in ("database", "collection"))
    database = database if isinstance(database, str) else ""
    target = f"{database}.{collection}" if database and isinstance(collection, str) else database
    if tool == "count":
        return [helper.operation_key("count", target, "count")]
    if tool == "mongodb-logs" and arguments.get("type", "global") != "startupWarnings":
        return [helper.operation_key("global-log", "-", "global-log")]
    if tool == "explain":
        methods = arguments.get("method")
        method = (methods[0] if isinstance(methods, list) and len(methods) == 1
                  and isinstance(methods[0], dict) else {})
        name = method.get("name")
        execution = arguments.get("verbosity", "queryPlanner") != "queryPlanner"
        label = "explain " + name if isinstance(name, str) else "explain"
        options = method.get("arguments")
        reads = collection_reads(options.get("pipeline"), database) if isinstance(options, dict) else set()
        kind = "probe" if execution else "explain"
        return [helper.operation_key(kind, namespace, label) for namespace in sorted({target} | reads)]
    if tool == "find" and target not in CATALOGUE_FIND and collection != "system.profile":
        return [helper.operation_key("probe", target, tool)]
    if tool in ("aggregate", "aggregate-db"):
        pipeline = arguments.get("pipeline")
        reads = collection_reads(pipeline, database)
        if reads:
            targets = reads | ({target} if tool == "aggregate" else set())
            return [helper.operation_key("probe", namespace, tool) for namespace in sorted(targets)]
        first = (pipeline[0] if isinstance(pipeline, list) and pipeline and isinstance(pipeline[0], dict) else {})
        allowed = ADMIN_STAGES if tool == "aggregate-db" and database == "admin" else (
            COLLECTION_STAGES if tool == "aggregate" else set()
        )
        sample = first.get("$sample")
        sample_size = sample.get("size") if isinstance(sample, dict) else None
        bounded_sample = tool == "aggregate" and type(sample_size) is int and 0 < sample_size <= 200
        oplog_read = tool == "aggregate" and target == "local.oplog.rs" and pipeline == [
            {"$limit": 1}, {"$project": {"_id": 0, "ts": 1, "wall": 1}},
        ]
        if not (allowed & first.keys() or bounded_sample or oplog_read):
            return [helper.operation_key("probe", target, tool)]
    return []


def could_repeat(actual, previous):
    kind, target, operation = actual
    previous_kind, previous_target, previous_operation = previous
    if previous_kind != kind:
        return None
    if previous_target != target:
        namespace = r"[^.\s|]+\.[^\s|]+"
        if re.fullmatch(namespace, previous_target) and re.fullmatch(namespace, target):
            return None
    if previous == actual and (kind != "explain" or operation != "explain"):
        return "same"
    pattern = r"^(?:(?:approved |executing )?probe\s+)?(?:explain\s+)?(find|aggregate(?:-db)?|count)\b"
    labels = [re.match(pattern, label, re.I) for label in (operation, previous_operation)]
    if all(labels) and labels[0][1].lower() != labels[1][1].lower():
        return None
    return "possible"


def observed_usage(run, helper, state, authorizations):
    records = log_records(run, "calls.jsonl")
    steps = helper.steps()
    if steps:
        steps[-1] = {**steps[-1], "planned": [], "title": ""}
    footprint = helper.costly_footprint(steps)
    previous = next((entry["usage"] for entry in reversed(records) if "usage" in entry), None)
    counts = {kind: max(count, previous["counts"][kind] if previous else 0)
              for kind, count in footprint["counts"].items()}
    floor = {field: max(footprint[field], previous[field] if previous else 0)
             for field in ("minutes", "explain_minutes")}
    floor["counts"] = counts
    approved_counts = helper.budget_authorizations("\n".join(authorizations)).get("counts", (0, ""))[1]
    approval_digest = sha256(approved_counts.encode("utf-8")).hexdigest() if approved_counts else ""
    floor["counts_authorization"] = approval_digest
    floor["counts_disabled"] = bool(
        re.search(r"\bno (?:counts|probes)\b", helper.named_field(state, "Intake"), re.I)
        or (previous and previous["counts_disabled"]
            and (not approval_digest or approval_digest == previous.get("counts_authorization")))
    )
    if floor != previous:
        append_log(run, "calls.jsonl", {"usage": floor})
    return floor


def budget_reason(operations, helper, inherited, usage, state):
    if operations and inherited:
        plausible = list(operations)
        for operation in operations:
            if operation[0] == "count":
                plausible.append(helper.operation_key("probe", operation[1], "count"))
        ambiguous = None
        for actual in plausible:
            if actual[0] in inherited["held"]:
                return f"Inherited {actual[0]} class held. Establish what ran before requesting it."
            for previous in inherited["never"]:
                match = could_repeat(actual, previous)
                if match == "same":
                    return f"Never repeat this inherited {actual[0]} request."
                if match == "possible":
                    ambiguous = actual[0]
        if ambiguous:
            return f"An inherited {ambiguous} request may match these tool arguments. Held as a possible false denial."
    try:
        helper.check_budget([], inherited, operations[:1], local=usage, state=state)
    except SystemExit as error:
        return str(error)
    return None


def admit_connection(tool, arguments, connection, validation, admissions, helper, admission):
    request = helper.connection_request(validation)
    reason = "Record a matching pending connection authorization before this call."
    if not request or any(entry["connection_request"] == request["number"] for entry in admissions):
        return reason
    label = request["label"]
    field = CONNECTION_TOOLS[tool]
    if (field and ("/" in label or arguments.get(field) != label)) or (not field and "/" not in label):
        return reason
    host = request.get("host")
    if tool == "connect":
        destination = helper.connection_hosts(arguments.get("connectionString"))
        if not host or not destination or host not in destination[0]:
            return "The connect request must include the approved host from the human's switch phrase."
        seeds, srv = destination
        admission.update(connection_seeds=sorted(seeds), connection_srv=srv)
    elif host:
        return reason
    admission.update(connection_request=request["number"], connection_label=label,
                     connection_recheck=tool != "disconnect" or connection == label)
    return None


def admit_freshness(run, tool, arguments, connection, gate, admission):
    if not ((tool == "list-databases" and identity_shape(tool, arguments))
            or admin_pipeline(tool, arguments) == json.dumps(FRESHNESS_PIPELINE, sort_keys=True)):
        return "Only the step 0.6 freshness reads are allowed until the Phase 0 gate passes."
    if not correct_connection(arguments, connection):
        return "Use the selected connection from STATE.md for the freshness read."
    if any(entry.get("freshness_gate") == gate and entry["tool"] == tool for entry in log_records(run, "calls.jsonl")):
        return "This step 0.6 freshness read was already admitted for the selected connection."
    admission["freshness_gate"] = gate
    return None


def mcp_reason(run, namespace, tool, arguments, helper, admission):
    helper.ROOT = run
    manifest, _ = helper.require_packet()
    if manifest != json.loads(read_record(run / ".hook/owner"))["packet"]:
        return "The Packet digest differs from the hook-owned record."
    validation = read_record(run / "VALIDATION.md")
    state = helper.read("STATE.md")
    database, other, excluded = tool_inventory(helper)
    selected = helper.named_field(state, "Server")
    pinned = read_record(run / ".hook/server").strip()
    if tool not in MONGODB_TOOLS | database | other | excluded and namespace not in (
        MONGODB_NAMESPACES | {selected, pinned}
    ):
        return None
    if not pinned:
        if tool not in BOOTSTRAP_TOOLS:
            return BOOTSTRAP_HOLD + (" Record the selected namespace in Server:." if not selected else "")
        if not selected:
            return "Record the full callable MongoDB namespace in Server: before its first tool call."
        if selected != namespace:
            return "Use the MongoDB namespace recorded in Server: in STATE.md."
    server = pin_selector(run, "server", selected, "Server:")
    if server != namespace:
        return NAMESPACE_HOLD
    connection = pinned_connection(run, helper, state, validation)
    if tool not in database | other or tool in excluded:
        return f"{tool} is excluded from this diagnosis. See the pinned references/tools.md."
    if not isinstance(arguments, dict):
        return "Expected structured MongoDB tool input."
    if contains_excluded_stage(arguments):
        return "A pipeline contains an excluded stage. See the pinned references/tools.md."
    authorizations = sync_authorizations(run, helper, state, validation)
    recovery, event = helper.recovery_state()
    connection = selected_connection(run, helper, state, validation, connection, recovery)
    admission["tool"] = tool
    if recovery == "hold":
        return f"Recovery {event}: complete the checklist and run resume before any MongoDB MCP call."
    inherited = helper.inherited_record()
    prepared = inherited and inherited["status"] == "prepared"
    sibling_hold = helper.holding_siblings()
    if prepared:
        sibling_hold = [name for name in sibling_hold if name != inherited["source"]]
    mismatch = helper.identity_mismatch(validation)
    barriers = [line for line in authorizations if line.startswith("Barrier:")]
    preflight = not (barriers and helper.passing_barrier(barriers[-1])
                     and re.search(r"^IDENTITY observed ", validation, re.M))
    restricted = recovery == "identity" or prepared or sibling_hold
    barrier_pending = preflight or helper.connection_recheck(validation, barriers)
    freshness = not (barrier_pending or restricted or mismatch or helper.preflight_passed(validation))
    connection_admissions = helper.connection_admissions()
    if tool == "list-connections":
        return None
    if tool in CONNECTION_TOOLS:
        if mismatch:
            return helper.identity_hold(mismatch)
        if restricted:
            return "Only step 0.4 identity reads are allowed until the comparison and required gates pass."
        return admit_connection(tool, arguments, connection, validation, connection_admissions, helper, admission)
    if helper.unbound_connection(validation, connection_admissions):
        return "Bind the admitted connection's returned ID before database work. If disconnected, arrange a replacement."
    if tool == "list-knowledge-sources" and (prepared or preflight) and not (
        recovery == "identity" or sibling_hold or mismatch
    ):
        return None
    if identity_shape(tool, arguments) and (tool != "list-databases" or not freshness):
        if correct_connection(arguments, connection):
            return None
        return "Use the selected connection from STATE.md for the identity read."
    if mismatch:
        return helper.identity_hold(mismatch)
    if sibling_hold:
        return "Same-target hold: inherit the predecessor or record fresh-run approval. Only identity reads are allowed."
    if restricted or (barrier_pending and tool in database - helper.META_TOOLS):
        return "Only step 0.4 identity reads are allowed until the comparison and required gates pass."
    if freshness and tool in database - helper.META_TOOLS:
        bound = helper.connection_change(validation)
        gate = bound.get("request", 0) if bound else 0
        return admit_freshness(run, tool, arguments, connection, gate, admission)
    connection_less = helper.META_TOOLS | {"atlas-local-list-deployments"}
    if tool in database - connection_less and connection and not correct_connection(arguments, connection):
        return "Use the selected connection from STATE.md for every database call."
    usage = observed_usage(run, helper, state, authorizations)
    if usage["counts_disabled"]:
        authorizations.append("Intake: no counts")
    operations = costly_requests(tool, arguments, helper)
    reason = budget_reason(operations, helper, inherited, usage, "\n".join(authorizations))
    if not reason and operations:
        kind = operations[0][0]
        usage["counts"][kind] += 1
        admission.update({"class": kind, "usage": usage})
    return reason


def mcp_decision(base, event, helper, tool):
    match = MCP_TOOL.fullmatch(tool)
    if not match:
        return None
    namespace, suffix = match.groups()
    with ExitStack() as locks:
        admissions = []
        for run in active_runs(base, event.get("session_id"), helper):
            locks.enter_context(decision_lock(run))
            admission = {}
            try:
                reason = mcp_reason(run, namespace, suffix.replace("_", "-"), event["tool_input"],
                                    helper, admission)
            except SystemExit as error:
                return deny(str(error))
            if reason:
                return deny(reason)
            if admission:
                admissions.append((run, admission))
        for run, admission in admissions:
            append_log(run, "calls.jsonl", {"tool_use_id": event.get("tool_use_id"), **admission})
    return None


def handle(event):
    name = event.get("hook_event_name")
    if name == "PreCompact" or (name == "SessionStart" and event.get("source") in ("startup", "resume", "compact")):
        cwd = Path(event["cwd"]).resolve()
        base, associated = diagnosis_base(cwd, event.get("session_id"))
        return diagnosis_event(base, event, bundled_helper()) if associated and base.is_dir() else None
    if name not in ("PreToolUse", "PostToolUse"):
        return None
    tool = event.get("tool_name")
    mcp = isinstance(tool, str) and tool.startswith("mcp__")
    if tool != "Bash" and (name != "PreToolUse" or (tool not in FILE_TOOLS and not mcp)):
        return None
    cwd = Path(event["cwd"]).resolve()
    session_id = event.get("session_id")
    base, associated = diagnosis_base(cwd, session_id)
    if mcp:
        return mcp_decision(base, event, bundled_helper(), tool) if associated and base.is_dir() else None
    if tool in FILE_TOOLS:
        if associated and base.is_dir() and active_runs(base, session_id, bundled_helper()):
            return file_decision(base, run_folders(base), cwd, event["tool_input"].get(FILE_TOOLS[tool]))
        return None
    if not base.is_dir() and name == "PreToolUse" and not isinstance(event["tool_input"], dict):
        return None
    command = event["tool_input"].get("command")
    if isinstance(command, str) and len(command.encode("utf-8")) > MAX_COMMAND_BYTES:
        if name == "PreToolUse" and associated and base.is_dir() and active_runs(base, session_id, bundled_helper()):
            return deny("Bash forms are limited to 16 KiB.")
        return None
    words = shell_words(command)
    if is_install(words, cwd):
        if os.environ.get("CLAUDE_PROJECT_DIR") and cwd != base.parent:
            return deny("Install from the session's project folder.") if name == "PreToolUse" else None
        install_base = cwd / "mongodb-diagnostics"
        if name == "PostToolUse":
            bind_install(install_base, event)
            return None
        if not associated or not base.is_dir():
            remember_install(install_base, event)
            return None
    if name == "PostToolUse":
        return None
    if not base.is_dir():
        return None
    if requested := helper_request(words, cwd, base):
        if words[3:] == ["status"] or (words[3:] == ["abandon"] and owned_by(requested, session_id)):
            return None
        if not owned_by(requested, session_id):
            return deny("This run belongs to another session or has no owner. Read status or install a separate run.")
    if not associated:
        return None
    return bash_decision(base, event, bundled_helper(), words, cwd)


def main():
    try:
        event = json.load(sys.stdin)
        if not isinstance(event, dict) or not isinstance(event.get("hook_event_name"), str):
            raise ValueError("missing the hook event name")
    except (OSError, ValueError):
        print("Could not read the hook event.", file=sys.stderr)
        return 1
    try:
        answer = handle(event)
    except (Exception, SystemExit):
        answer = deny("The diagnosis guard could not verify the run state.") if (
            event["hook_event_name"] == "PreToolUse"
        ) else None
    if isinstance(answer, str):
        print(answer)
    elif answer:
        print(json.dumps(answer, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
