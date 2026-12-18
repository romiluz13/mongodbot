#!/usr/bin/env python3
"""Helper for MONGODB-DIAGNOSE.md. Run it as: python3 -I <run folder>/tools/diag.py <command>

It writes only inside its run folder. Install can create ../.gitignore holding "*".
After install it reads only inside the run folder, except that inherit and validate read one named
sibling run, and identity reads the target and closure lines of sibling runs.
Its one network use is `fetch`, through curl, to MongoDB's public pages. It makes no database call,
reads no credential and no environment variable, and takes no file path as an argument.

  install                   copy the verified skill packet into a new run folder
  phase {n} {key}           open the pinned phase before an evidence step
  step "{title}"            open the next evidence file after its predecessor is filled
  resume [--begin]          reserve a manual recovery id or validate the current checklist
  identity {host}           compare the observed host with the recorded target
  connection --instructed {label} "{words}"
  connection {id} --bind {label}
  inherit --prepare|--fresh-run {run name} "{words}"
  inherit --activate        compare the fresh identity with the prepared source
  inherit --resolve {source step} {operation} {target} "{words}"
  abandon                   close the run and keep its evidence
  fetch <address>           save a MongoDB page under research/pages/ and record it in research/SOURCES.md
  quote D-n "<words>"       print the citation line for words that are in that saved page
  quote "<words>"           search every saved page
  status                    where the run stands; run it after any break
  validate [--phase n]      the gate at the end of phase n; with no phase, the check before delivery

Exit 0: yes. Exit 1: no, with the reason. Exit 2: the helper failed; keep that record by hand."""
import datetime
import html
from ipaddress import IPv6Address
import json
import re
import subprocess
import sys
from fcntl import LOCK_EX, flock
from hashlib import sha256
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PREFIXES = ("https://www.mongodb.com/", "https://raw.githubusercontent.com/mongodb/",
            "https://raw.githubusercontent.com/mongodb-js/", "https://api.github.com/repos/mongodb/",
            "https://api.github.com/repos/mongodb-js/")
MAX_BYTES = 12_000_000
LAYOUT = [  # file, what it holds, the first phase whose gate needs it
    ("STATE.md", "target, confirmation, intake, barrier, series, skills, hand-off lines, next action", 0),
    ("deployment/TOOLS.md", "the live tool list: | tool | mark | reason when never called |", 0),
    ("app/APP.md", "each service: language, driver or ODM and version, clients built, options, flows", 1),
    ("app/MODELS.md", "each collection as the code sees it; indexes and validation declared in code", 1),
    ("app/QUERIES.md", "the workload table: one row per query shape (Q ids)", 1),
    ("app/CALLSITES.txt", "the call-site search: terms and folders left out on line 1, then path:line", 1),
    ("deployment/DEPLOYMENT.md", "version, FCV, topology, members, hosting, connected clients", 2),
    ("deployment/COLLECTIONS.md", "one row per collection: counts, sizes, options, validator", 2),
    ("deployment/INDEXES.md", "one row per index (I ids): spec, size, usage, Q ids served, verdict", 2),
    ("research/KB.md", "one row per knowledge-base query: | K-n | query | source, version | addresses |", 3),
    ("findings/CHECKLISTS.md", "MongoDB's checklists, one row per item with a verdict", 4),
    ("findings/CAPABILITIES.md", "one row per new capability of each release crossed", 4),
    ("findings/BLOG.md", "MongoDB blog posts considered, opened and quoted", 4),
    ("findings/LEDGER.md", "each candidate finding: claim, evidence, citation state, disproof, decision", 5),
    ("REPORT.md", "the report", 6), ("FIX-PLAN.md", "the change tickets", 6)]
OWN = [("research/SOURCES.md", "one row per saved page (D ids); written by fetch"),
       ("VALIDATION.md", "every gate's result; written by validate"),
       ("QUOTES.md", "every quote and where it was found; written by validate"),
       ("INDEX.md", "this list; written by step")]
STATE = ("# STATE\n\nAfter a compaction, a summary or a new session: run `status` before any call (R8).\n\n"
         "Target:\nConfirmed:\nIntake:\nBarrier:\nVersions:\nSeries:\nCurrent:\n\n## Skills\n\n"
         "| skill | description | official | home block | loaded |\n|---|---|---|---|---|\n\n"
         "## Hand-off\n\n## Next action\n")
VERDICT = r"(pending|no issue|[FL]-\d+|dismissed: \S.*|not explained: \S.*)"

def inside(rel):
    p = (ROOT / rel).resolve()
    if p != ROOT and ROOT not in p.parents:
        raise SystemExit("refused: %s is outside the run folder" % rel)
    if p.is_file() and p.stat().st_nlink > 1:  # a hard link has a name outside the folder too
        raise SystemExit("refused: %s is a hard link, so it is also a file outside the run folder" % rel)
    return p

def read(rel):
    p = inside(rel)
    return p.read_text(encoding="utf-8", errors="replace") if p.is_file() else ""

def write(rel, text, mode="w"):
    p = inside(rel)
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open(mode, encoding="utf-8") as f:
        f.write(text)

def stamp(t=None):
    return (t or datetime.datetime.now(datetime.timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")

MANIFEST = "scripts/MANIFEST.sha256"
PACKET_REQUIRED = {"SKILL.md", "scripts/diag.py", "scripts/forms.json", "references/shell-and-recording.md"}
PACKET_ALLOWED = PACKET_REQUIRED | {"scripts/hook.py"}
RECOVERY_ID = r"(?:native|manual)-[1-9][0-9]*"


def packet_entries(raw):
    entries = {}
    for line in raw.decode("utf-8").splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  (\S+)", line)
        if not match:
            raise ValueError("invalid packet manifest line")
        digest, name = match.groups()
        parts = name.split("/")
        if (any(p in ("", ".", "..") for p in parts) or "\\" in name or name in entries
                or not (name in PACKET_ALLOWED or name.startswith("references/") and name.endswith(".md"))):
            raise ValueError("invalid packet entry " + name)
        entries[name] = digest
    if missing := PACKET_REQUIRED - entries.keys():
        raise ValueError("packet manifest lacks " + ", ".join(sorted(missing)))
    return entries


def local_file(base, rel):
    path = base
    for part in rel.split("/"):
        path = path / part
        if path.is_symlink():
            raise ValueError(rel + " is a symlink or crosses one")
    if not path.is_file():
        raise ValueError(rel + " is missing or is not a regular file")
    if path.stat().st_nlink != 1:
        raise ValueError(rel + " is a hard link")
    return path


def packet_destination(name):
    return "diag.py" if name == "scripts/diag.py" else "skill/" + name


def check_reference_inventory(skill, entries):
    references = skill / "references"
    if references.is_symlink() or not references.is_dir():
        raise ValueError("references must be a directory in this skill")
    unlisted = []
    for path in references.rglob("*"):
        name = path.relative_to(skill).as_posix()
        if path.is_symlink():
            raise ValueError(name + " is a symlink")
        if path.is_file() and path.suffix == ".md" and name not in entries:
            unlisted.append(name)
    if unlisted:
        raise ValueError("references missing from the packet manifest: " + ", ".join(sorted(unlisted)))


def require_packet():
    try:
        manifest = local_file(ROOT, "tools/" + packet_destination(MANIFEST)).read_bytes()
        digest = sha256(manifest).hexdigest()
        if inside("VALIDATION.md").exists() and digest != field("Packet"):
            raise ValueError("manifest digest differs from Packet in STATE.md")
        entries = packet_entries(manifest)
        for name, expected in entries.items():
            data = local_file(ROOT, "tools/" + packet_destination(name)).read_bytes()
            if sha256(data).hexdigest() != expected:
                raise ValueError(name + " differs from the pinned manifest")
        return digest, entries
    except (OSError, ValueError) as error:
        raise SystemExit("Packet check failed: %s. To proceed, start a new run." % error)


def phase_gates(validation=None):
    if validation is None:
        validation = read("VALIDATION.md")
    return dict(re.findall(r"^PHASE ([0-6]) (passed|not passed)(?: at [^\n]+)?$", validation, re.M))


def current_phase():
    match = re.fullmatch(r"Phase: ([0-6])\nReference: (tools/skill/references/phase-[\w.-]+\.md)\n",
                         read("PHASE.md"))
    return (int(match[1]), match[2]) if match else (None, None)


def last_key(reference, label):
    lines = read(reference).splitlines()
    value = re.fullmatch(re.escape(label) + r": (\S+)", lines[-1]) if lines else None
    return value[1] if value else None


def print_rules():
    rule_file = "tools/skill/SKILL.md"
    section = re.search(r"^## Rules[ \t]*\n.*?(?=^#{1,2} |\Z)", read(rule_file), re.M | re.S)
    if section:
        print(section[0].rstrip())
    else:
        raise SystemExit("The pinned skill has no Rules section. Start a new run with a complete packet.")


def cmd_phase(args):
    if len(args) != 2 or not re.fullmatch(r"[0-6]", args[0]):
        raise SystemExit("usage: phase {0–6} {Phase key}")
    number, key = int(args[0]), args[1]
    if number:
        previous = phase_gates().get(str(number - 1))
        if number == 1 and previous != "passed":
            raise SystemExit("The Phase 0 gate must pass before opening Phase 1.")
        if previous is None:
            raise SystemExit("Run the Phase %d gate before opening Phase %d." % (number - 1, number))
    _, entries = require_packet()
    for name in sorted(entries):
        if not re.fullmatch(r"references/phase-%d[a-z]?[-.][\w.-]*\.md" % number, name):
            continue
        reference = "tools/" + packet_destination(name)
        if last_key(reference, "Phase key") == key:
            write("PHASE.md", "Phase: %d\nReference: %s\n" % (number, reference))
            print("Phase %d opened. Read %s." % (number, reference))
            return
    raise SystemExit("Use the Phase key on the last line of the pinned Phase %d reference." % number)


def cmd_install(args):
    source = Path(__file__).resolve().parent
    if args or source.name != "scripts":
        raise SystemExit("usage: install from the skill's scripts/diag.py, with no arguments")
    base = Path.cwd() / "mongodb-diagnostics"
    try:
        if base.is_symlink():
            raise ValueError("mongodb-diagnostics is a symlink")
        manifest = local_file(source.parent, MANIFEST).read_bytes()
        entries = packet_entries(manifest)
        check_reference_inventory(source.parent, entries)
        base.mkdir(exist_ok=True)
        clock = datetime.datetime.now(datetime.timezone.utc)
        while True:
            run = base / clock.strftime("%Y%m%dT%H%M%SZ")
            try:
                run.mkdir()
            except FileExistsError:
                clock += datetime.timedelta(seconds=1)
            else:
                break
        incoming = run / ".tools-incoming"
        incoming.mkdir()
        for name, digest in entries.items():
            data = local_file(source.parent, name).read_bytes()
            if sha256(data).hexdigest() != digest:
                raise ValueError(name + " does not match the packet manifest")
            destination = incoming / packet_destination(name)
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(data)
            destination.chmod(0o444)
        pinned_manifest = incoming / packet_destination(MANIFEST)
        pinned_manifest.write_bytes(manifest)
        pinned_manifest.chmod(0o444)
        (run / "SKILL-SOURCE").write_text(str(source.parent / "SKILL.md") + "\n", encoding="utf-8")
        try:
            with (base / ".gitignore").open("x", encoding="utf-8") as ignore:
                ignore.write("*\n")
        except FileExistsError:
            pass
        incoming.rename(run / "tools")
    except (OSError, ValueError) as error:
        raise SystemExit("Install refused: %s. Start a new run with a complete skill packet." % error)
    print(run)

def rows(rel, kind):
    """Table rows whose first cell is an id of this kind (Q, I, D, K), each as a list of cells."""
    out = []
    for line in read(rel).splitlines():
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if line.startswith("|") and re.fullmatch(kind + r"-\d+", cells[0]):
            out.append(cells)
    return out

def field(name):
    state = read("STATE.md")
    if name == "Barrier":
        lines = barrier_lines(state)
        return lines[-1].partition(":")[2].strip() if lines else ""
    return named_field(state, name)


def barrier_lines(state):
    lines = [line for line in state.splitlines() if line.startswith("Barrier:")]
    first = next((index for index, line in enumerate(lines) if line.partition(":")[2].strip()), len(lines))
    return lines[first:]


def passing_barrier(line):
    return re.fullmatch(r"Barrier:[ \t]+(?i:rung [1-3]|writable)(?:[ ,\t].*)?", line) is not None

def plain(text):
    """Text as compared: tags, entities, Markdown emphasis and link targets removed, whitespace collapsed."""
    text = html.unescape(re.sub(r"<[^>]{0,300}>", " ", text))
    text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", text)
    for a, b in (("\u2019", "'"), ("\u2018", "'"), ("\u201c", '"'), ("\u201d", '"'), ("\xa0", " ")):
        text = text.replace(a, b)
    return re.sub(r"\s+", " ", re.sub(r"[`*]|\\(?=[_*`$<>\[\]|])", "", text)).strip()

def find(rel, words):
    """Line numbers where the words start in a saved page, compared as plain text across line ends."""
    big, starts = "", []
    for line in read(rel).splitlines():
        starts.append(len(big))
        big += plain(line) + " "
    want, hits, at = plain(words).rstrip("."), [], -1
    while want and (at := big.find(want, at + 1)) != -1:
        hits.append(max(i for i, s in enumerate(starts) if s <= at) + 1)
    return sorted(set(hits))

def sources():
    return {r[0]: r for r in rows("research/SOURCES.md", "D") if len(r) > 4}

def record(text):
    """Append to VALIDATION.md, the helper's own file: step openings and gate results."""
    if not read("VALIDATION.md"):
        write("VALIDATION.md", "# VALIDATION\n\nWritten by the helper: step openings and one block per gate. "
              "Never edit it.\n\n")
    write("VALIDATION.md", text, "a")


OPERATOR_CLOSURE = "FINAL abandoned by the operator"


def closure(validation):
    if re.search(r"^FINAL(?: at [^\n]*)?\nValidation: passed$", validation, re.M):
        return "passed"
    if OPERATOR_CLOSURE in validation.splitlines() or re.search(r"^FINAL abandoned$", validation, re.M):
        return "abandoned"
    return ""


def closed(validation):
    return bool(closure(validation))


def cmd_abandon(args):
    if args:
        raise SystemExit("usage: abandon")
    path = ROOT / "VALIDATION.md"
    if not path.is_symlink() and path.is_file() and path.stat().st_nlink > 1:
        backup = ROOT / "VALIDATION.linked.md"
        if backup.exists() or backup.is_symlink():
            raise SystemExit("Move the preserved linked validation record before abandoning again.")
        path.rename(backup)
        write("VALIDATION.md", "# VALIDATION\n\nFINAL abandoned\n")
        print("FINAL abandoned. The linked record is preserved in VALIDATION.linked.md.")
        return
    validation = read("VALIDATION.md")
    if not validation:
        raise SystemExit("No run has started in this folder.")
    if not closed(validation):
        record("\nFINAL abandoned\n")
        print("FINAL abandoned")
    else:
        print("Run already closed. Evidence kept.")


def step_records(validation, evidence):
    opened = dict(re.findall(r"^STEP (E-\d+) opened (\S+)", validation, re.M))
    out = []
    for identifier, text, last in sorted(evidence, key=lambda item: int(item[0][2:])):
        lines = text.splitlines()
        m = re.search(r"^Opened: (\S+)", text, re.M)
        calls = [[c.strip() for c in l[5:].split("|")] for l in lines if l.startswith("CALL:")]
        planned = re.findall(r"^Planned: ([\w-]+) \| ([^|]+) \| ([^|\n]+)$", text, re.M)
        out.append({"id": identifier, "title": text.split("\n", 1)[0].lstrip("# "), "calls": calls,
                    "opened": opened.get(identifier) or (m.group(1) if m else ""), "last": last,
                    "planned": planned,
                    "interrupted": bool(re.search(r"^interrupted: \S", text, re.M | re.I)),
                    "filled": bool(calls) or bool(re.search(r"^(no calls\b|interrupted: \S)", text,
                                                            re.M | re.I))})
    return out


def steps():
    evidence = []
    files = sorted(inside("evidence").glob("E-*.md"), key=lambda p: int(re.sub(r"\D", "", p.stem) or 0))
    for p in files:
        if re.fullmatch(r"E-[1-9][0-9]*", p.stem):
            text = read("evidence/" + p.name)
            last = datetime.datetime.fromtimestamp(p.stat().st_mtime, datetime.timezone.utc)
            evidence.append((p.stem, text, stamp(last)))
    return step_records(read("VALIDATION.md"), evidence)

def minutes(st):
    """Minutes per step: from its opening to the last write of its file. Waiting and reading are not in it."""
    def t(s):
        return datetime.datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ")
    out = []
    for s in st:
        try:
            out.append(max(0.0, (t(s["last"]) - t(s["opened"])).total_seconds() / 60))
        except ValueError:
            out.append(0.0)
    return out

def tool(name):
    """A tool's own name: no backticks, no server prefix, hyphens for underscores."""
    return name.strip(" `").split("__")[-1].replace("_", "-")

def tally(st):
    by_tool = {}
    for s in st:
        for c in s["calls"]:
            by_tool[tool(c[0])] = by_tool.get(tool(c[0]), 0) + 1
    kb = len(rows("research/KB.md", "K"))
    if kb:  # a knowledge-base call is counted once, by its K row
        by_tool["search-knowledge"] = kb
    return by_tool


def recovery_number(event):
    return int(event.split("-")[1]) if event else 0


def consumed_recovery_numbers():
    for path in inside(".hook").glob("consumed-*"):
        value = path.name.removeprefix("consumed-")
        if re.fullmatch(RECOVERY_ID, value):
            yield recovery_number(value)


def recovery_records(validation):
    return re.findall(r"^RECOVERY (checklist-pending|identity-pending|restored) (" + RECOVERY_ID + r")$",
                      validation, re.M)


def native_marker(validation, records):
    text = read("RESUME-REQUIRED")
    if not text and not inside("RESUME-REQUIRED").exists():
        return ""
    first = text.splitlines()[0] if text else ""
    if not re.fullmatch(r"native-[1-9][0-9]*", first):
        raise SystemExit("Recovery marker is unreadable. Keep the run held.")
    number = recovery_number(first)
    completed = re.findall(r"^IDENTITY ok (" + RECOVERY_ID + r") \S.*$", validation, re.M)
    completed += [event for phase, event in records if phase == "restored"]
    if (any(used >= number for used in consumed_recovery_numbers())
            or any(recovery_number(event) >= number for event in completed)
            or any(event != first and recovery_number(event) >= number for _, event in records)):
        raise SystemExit("Recovery marker reuses or predates a recorded id. Keep the run held and tell the human.")
    return first


def recovery_state():
    validation = read("VALIDATION.md")
    records = recovery_records(validation)
    marker = native_marker(validation, records)
    event = max([marker, *(event for _, event in records)], key=recovery_number)
    if not event:
        return "restored", ""
    phases = [state for state, recorded in records if recorded == event]
    if "identity-pending" in phases:
        if re.search(r"^IDENTITY ok " + re.escape(event) + r" \S.*$", validation, re.M):
            return "restored", event
        return "identity", event
    return "hold", event


def recovery_fields():
    phase, reference = current_phase()
    st = steps()
    return {
        "Run": str(ROOT),
        "Packet": field("Packet"),
        "Phase": str(phase) if phase is not None else "not opened",
        "Step": st[-1]["id"] if st else "none",
        "Calls recorded": "yes" if st and st[-1]["calls"] else "no",
        "Target": recorded_target(read("VALIDATION.md")) or field("Target") or "not recorded",
        "Skill key": last_key("tools/skill/SKILL.md", "Skill key"),
        "Phase key": last_key(reference, "Phase key") if reference else None,
    }


def checklist_matches(event):
    text = read("RESUME.md")
    for name, expected in {"Recovery": event, **recovery_fields()}.items():
        values = re.findall(r"^" + re.escape(name) + r":[ \t]*(\S.*)$", text, re.M)
        if not expected or values != [expected]:
            raise SystemExit("In RESUME.md, record the current %s." % name)
    for name in ("Uncertain requests", "Approvals", "Next action"):
        values = re.findall(r"^" + name + r":[ \t]*(\S.*)$", text, re.M)
        if len(values) != 1:
            raise SystemExit("In RESUME.md, record %s." % name)


def recovery_checklist(event):
    fields = recovery_fields()
    fields["Skill key"] = "{last line of the pinned SKILL.md}"
    fields["Phase key"] = "{last line of the pinned phase reference}"
    fields.update({
        "Uncertain requests": "{record requests whose results are unknown, or none}",
        "Approvals": "{quote the operator's words, or none}",
        "Next action": "{record the first action after identity}",
    })
    lines = ["Read the pinned skill, shell and recording rules, and active phase.", "Fill the RESUME.md checklist:",
             "Recovery: " + event]
    lines += ["%s: %s" % (name, value) for name, value in fields.items()]
    lines.append("Run resume, then complete the target identity check.")
    return "\n".join(lines)


def cmd_resume(args):
    if args not in ([], ["--begin"]):
        raise SystemExit("usage: resume [--begin]")
    require_packet()
    validation = read("VALIDATION.md")
    if not validation or closed(validation):
        raise SystemExit("Resume an open diagnosis run.")
    state, event = recovery_state()
    marker = native_marker(validation, recovery_records(validation))
    if args:
        if state != "restored" or marker:
            raise SystemExit("Finish recovery %s before reserving another id." % event)
        event = "manual-%d" % (max([recovery_number(event), *consumed_recovery_numbers()]) + 1)
        record("RECOVERY checklist-pending %s\n" % event)
        print("Recovery %s: read the pinned skill and phase, then complete RESUME.md." % event)
        return
    if not event or state == "restored":
        raise SystemExit("Begin manual recovery with resume --begin, or run status for a native event.")
    checklist_matches(event)
    if recovery_state() != (state, event):
        raise SystemExit("A newer recovery is pending. Run status for its Recovery id.")
    if state == "hold":
        record("RECOVERY identity-pending %s\n" % event)
    validation = read("VALIDATION.md")
    if native_marker(validation, recovery_records(validation)) == event:
        consumed = inside(".hook/consumed-" + event)
        consumed.parent.mkdir(exist_ok=True)
        inside("RESUME-REQUIRED").rename(consumed)
    print("Recovery %s: record the target identity before normal work." % event)


def named_field(text, name):
    match = re.search(r"^" + re.escape(name) + r":[ \t]*(\S.*)$", text, re.M)
    return match[1].strip() if match else ""


def normalized_host(value):
    if value.startswith("["):
        match = re.fullmatch(r"\[([^\[\]]+)\](?::([0-9]+))?", value)
        if not match:
            return ""
        address, port = match.groups()
    elif value.count(":") > 1:
        address, port = value, None
    else:
        match = re.fullmatch(r"([\w-]+(?:\.[\w-]+)*\.?)(?::([0-9]+))?", value)
        if not match:
            return ""
        name, port = match.groups()
        address = ""
    if port and not (len(port) <= 5 and 0 < int(port) <= 65535):
        return ""
    if address:
        try:
            name = "[" + str(IPv6Address(address)) + "]"
        except ValueError:
            return ""
    return "%s:%d" % (name.lower().rstrip("."), int(port or "27017"))


def target_host(target):
    match = re.search(r"(?:^|,\s*)host ([^,]+)", target)
    value = match[1].strip() if match else target
    return "" if value.lower() in ("not shown", "not recorded", "unknown", "not available") else normalized_host(value)


def target_key(target):
    host = target_host(target)
    if host:
        return "host " + host
    configured = re.split(r",\s*databases\s+", target, maxsplit=1)[0].strip()
    return "configured " + configured if configured else ""


TARGET_RECORD = "TARGET pinned "


def pinned_targets(validation):
    return [json.loads(line.removeprefix(TARGET_RECORD)) for line in validation.splitlines()
            if line.startswith(TARGET_RECORD)]


def recorded_target(validation):
    targets = pinned_targets(validation)
    if targets:
        return targets[-1]
    previous = re.search(r"^IDENTITY (?:expected host|observed host|observed configured) (.+)$", validation, re.M)
    return previous[1] if previous else ""


def recorded_keys(validation):
    target = recorded_target(validation)
    keys = {"host " + host for host in confirmed_hosts(validation)}
    if target:
        keys.add(target_key(target))
    return keys


CONNECTION_APPROVAL = "AUTHORIZATION: connection "
CONNECTION_REQUEST = "AUTHORIZATION: connection-request "
CONNECTION_CALLS = ".hook/calls.jsonl"


def connection_label(value):
    return re.fullmatch(r"\w[\w.-]*(?:/\w[\w.-]*)?", value) is not None


def connection_hosts(uri):
    if not isinstance(uri, str) or any(not char.isprintable() or char.isspace() for char in uri):
        return None
    scheme, _, tail = uri.partition("://")
    if scheme not in {"mongodb", "mongodb+srv"} or not tail:
        return None
    authority = re.split(r"[/?#]", tail, maxsplit=1)[0]
    userinfo, _, authority = authority.rpartition("@")
    if "@" in userinfo:
        return None
    members = authority.split(",")
    srv = scheme == "mongodb+srv"
    if srv and (len(members) != 1 or ":" in authority):
        return None
    if any(member.count(":") > 1 and not member.startswith("[") for member in members):
        return None
    hosts = {normalized_host(member) for member in members}
    return (hosts, srv) if "" not in hosts else None


def bound_member(observed, seeds, srv):
    if not srv:
        return observed in seeds
    original = seeds[0].rpartition(":")[0].split(".")
    domain = original if len(original) < 3 else original[1:]
    member = observed.rpartition(":")[0].split(".")
    return len(member) > len(domain) and member[-len(domain):] == domain


def switch_host(words, label):
    if matches_reply(words, "switch connection", label):
        return None
    reply = normalized_reply(words)
    match = re.fullmatch(r"(?i:switch connection) " + re.escape(label) + r" (?i:to) (\S+)", reply)
    if match and (host := normalized_host(match[1])):
        return host
    raise SystemExit(f'Ask the human for the exact approval "switch connection {label} to {{host}}" '
                     f'for connect or "switch connection {label}" for the other connection tools.')


def connection_request(validation):
    line = next((line for line in reversed(validation.splitlines()) if line.startswith(CONNECTION_REQUEST)), "")
    return json.loads(line.removeprefix(CONNECTION_REQUEST)) if line else None


def connection_admissions():
    path = ROOT / CONNECTION_CALLS
    if not path.exists() and not path.is_symlink():
        return []
    lines = local_file(ROOT, CONNECTION_CALLS).read_text(encoding="utf-8").splitlines()
    return [entry for line in lines if "connection_request" in (entry := json.loads(line))]


def unbound_connection(validation, admissions):
    bound = connection_change(validation)
    latest = next((entry for entry in reversed(admissions) if entry["connection_recheck"]), None)
    return latest if latest and (not bound or bound.get("request") != latest["connection_request"]) else None


def connection_approval(validation):
    return next((line for line in reversed(validation.splitlines()) if line.startswith(CONNECTION_APPROVAL)), "")


def connection_change(validation):
    line = connection_approval(validation)
    return json.loads(line.removeprefix(CONNECTION_APPROVAL)) if line else None


def connection_recheck(validation, barriers):
    line = connection_approval(validation)
    if not line:
        return False
    change = json.loads(line.removeprefix(CONNECTION_APPROVAL))
    _, _, after = validation.rpartition(line + "\n")
    return (len(barriers) <= change["barriers"] or not passing_barrier(barriers[-1])
            or not re.search(r"^IDENTITY observed ", after, re.M))


def preflight_passed(validation):
    bound = connection_approval(validation)
    records = validation.rpartition(bound + "\n")[2] if bound else validation
    return phase_gates(records).get("0") == "passed"


def cmd_connection(args):
    require_packet()
    if len(args) != 3 or (args[0] != "--instructed" and args[1] != "--bind"):
        raise SystemExit('usage: connection --instructed {label} "{words}", or connection {id} --bind {label}')
    requesting = args[0] == "--instructed"
    label = args[1] if requesting else args[2]
    if not connection_label(label):
        raise SystemExit("Use a safe connection label without spaces or credentials.")
    host = switch_host(args[2], label) if requesting else None
    if not requesting and not connection_label(args[0]):
        raise SystemExit("Bind the returned connection ID without spaces or credentials.")
    try:
        path = local_file(ROOT, ".hook/decision-lock")
    except ValueError:
        raise SystemExit("A live hook must record connection admissions before this command can be used.")
    with path.open(encoding="utf-8") as lock:
        flock(lock, LOCK_EX)
        change_connection(args, label, requesting, host)


def change_connection(args, label, requesting, host):
    validation = read("VALIDATION.md")
    if not validation or closed(validation):
        raise SystemExit("Record a connection change for an open diagnosis run.")
    if mismatch := identity_mismatch(validation):
        raise SystemExit(identity_hold(mismatch))
    request = connection_request(validation)
    if requesting:
        number = request["number"] + 1 if request else 1
        record(CONNECTION_REQUEST + json.dumps({"number": number, "label": label, "host": host, "words": args[2]},
                                               ensure_ascii=False) + "\n")
        print("Connection authorization pending for one call.")
        return
    admission = unbound_connection(validation, connection_admissions())
    if (not request or not admission or admission["tool"] == "disconnect" or label != request["label"]
            or request["number"] != admission["connection_request"]):
        raise SystemExit("Bind only a consumed, unbound connection authorization for this label.")
    selected = args[0]
    state = read("STATE.md")
    approved = {"id": selected, "request": request["number"], "barriers": len(barrier_lines(state))}
    if seeds := admission.get("connection_seeds"):
        approved.update(seeds=seeds, srv=admission["connection_srv"])
    record(CONNECTION_APPROVAL + json.dumps(approved, ensure_ascii=False) + "\n")
    displayed, count = re.subn(r"^Connection:[^\n]*", lambda _: "Connection: " + selected, state, count=1, flags=re.M)
    write("STATE.md", displayed if count else state.rstrip("\n") + "\n\nConnection: " + selected + "\n")
    print("Connection recorded on the human's instruction. Repeat steps 0.4 to 0.7 and append the new Barrier line.")


def database_names(text):
    return {name for name in re.split(r"[,\s]+", text) if name}


TARGET_FORM = "Record the configured target in STATE.md as Target: host {host}, databases {names}."


def identity_mismatch(validation):
    records = re.findall(r"^IDENTITY (mismatch|observed) (.+)$", validation, re.M)
    return records[-1][1] if records and records[-1][0] == "mismatch" else ""


def last_confirmed_identity(validation, kind):
    records = re.findall(r"^IDENTITY confirmed " + kind + r" (.+)$", validation, re.M)
    return records[-1] if records else ""


def confirmed_hosts(validation):
    return set(re.findall(r"^IDENTITY confirmed host (.+)$", validation, re.M)) | {
        host for target in pinned_targets(validation) if (host := target_host(target))
    }


def mismatch_target(validation):
    matches = re.findall(r"^IDENTITY expected host (.+)$", validation, re.M)
    return matches[-1] if matches else target_host(recorded_target(validation) or field("Target"))


def identity_hold(mismatch, target=""):
    instructions = ('Resolve the identity mismatch with identity … --confirmed "{words}". '
                    "Show the human the exact reply and pass it verbatim.")
    if mismatch.startswith("databases "):
        return f'{instructions} The observed set is {mismatch}. Ask for "confirm {mismatch}".'
    validation = read("VALIDATION.md")
    bound = connection_change(validation) or {}
    if (seeds := bound.get("seeds")) and not bound_member(mismatch, seeds, bound["srv"]):
        return (f'{instructions} The observed host {mismatch} is outside the bound connection members. '
                f'Ask for "confirm {mismatch}".')
    target = target or mismatch_target(validation)
    return (f'{instructions} The server answered as {mismatch}, not {target}. '
            f'Ask for "confirm {mismatch}" to use that host or "restore {target}" to use the recorded host.')


def identity_arguments(args, target, validation):
    words = None
    if args[-2:-1] == ["--confirmed"]:
        words = args[-1]
        args = args[:-2]
    if args[:1] == ["--databases"]:
        if len(args) == 1 or any(not name.isprintable() or name.startswith("--") for name in args[1:]):
            raise SystemExit('usage: identity --databases {names} --confirmed "{words}"')
        observed = database_names(" ".join(args[1:]))
        recorded = re.search(r"(?:^|,\s*)databases (.+)$", target)
        hostless = re.search(r"(?:^|,\s*)host (?:not shown|not recorded|unknown|not available),", target, re.I)
        if not (observed and (hostless or target_host(target))):
            raise SystemExit(TARGET_FORM)
        names = (last_confirmed_identity(validation, "databases") or
                 (recorded[1] if recorded else field("Databases")))
        if not names:
            raise SystemExit(TARGET_FORM)
        return "databases", ",".join(sorted(observed)), ",".join(sorted(database_names(names))), words
    host = normalized_host(args[0]) if len(args) == 1 else ""
    if not host:
        raise SystemExit('usage: identity {host} [--confirmed "{words}"] or identity --databases {names} --confirmed "{words}"')
    configured = target_host(target)
    if not configured:
        raise SystemExit(TARGET_FORM)
    return "host", host, configured, words


def valid_reply_chars(words):
    return all(char.isprintable() or char == "\u00a0" for char in words)


def normalized_reply(words):
    if words is None or not valid_reply_chars(words):
        return ""
    reply = " ".join(words.split())
    outer_stop = reply.endswith(".")
    if outer_stop:
        reply = reply[:-1].rstrip()
    quotes = {"'": "'", '"': '"', "‘": "’", "“": "”"}
    if len(reply) >= 2 and quotes.get(reply[0]) == reply[-1]:
        reply = reply[1:-1].strip()
    if not outer_stop and reply.endswith("."):
        reply = reply[:-1].rstrip()
    return reply


def matches_reply(words, action, name, *, fold_name=False):
    reply = normalized_reply(words)
    prefix = action + " "
    selected = reply[len(prefix):]
    return reply[:len(prefix)].casefold() == prefix and (
        selected.casefold() == name.casefold() if fold_name else selected == name
    )


def require_reply(words, action, name):
    if not matches_reply(words, action, name):
        raise SystemExit(f'Ask the human for the exact approval "{action} {name}" and pass it verbatim.')


def cmd_identity(args):
    require_packet()
    validation = read("VALIDATION.md")
    if not validation or closed(validation):
        raise SystemExit("Check the identity of an open diagnosis run.")
    state, event = recovery_state()
    if state == "hold":
        raise SystemExit("Complete the recovery checklist before identity.")
    draft = field("Target")
    pinned = recorded_target(validation)
    target = pinned or draft
    kind, observed, expected, words = identity_arguments(args, target, validation)
    bound = connection_change(validation) or {}
    seeds = bound.get("seeds")
    checking_binding = kind == "host" and bool(seeds)
    outside_binding = checking_binding and not bound_member(observed, seeds, bound["srv"])
    if checking_binding and not outside_binding:
        expected = observed
    mismatch = identity_mismatch(validation)
    observation = observed if kind == "host" else kind + " " + observed
    action = "confirm" if kind == "host" else "confirm databases"
    if recovery_state() != (state, event):
        raise SystemExit("Run status for the newer recovery event before comparing identity.")
    if not pinned and kind == "databases" and not re.search(r"(?:^|,\s*)databases .+$", target):
        target += ", databases " + expected
    lines = [TARGET_RECORD + json.dumps(target)] if not pinned else []
    if mismatch:
        restoring = (kind == "host" and not outside_binding and not mismatch.startswith("databases ")
                     and observed == mismatch_target(validation))
        if restoring:
            action = "restore"
        if (observation != mismatch and not restoring) or not matches_reply(words, action, observed, fold_name=kind == "host"):
            raise SystemExit(identity_hold(mismatch))
        lines.extend(['AUTHORIZATION: identity-change %s "%s"' % (event or "preflight", words),
                      "IDENTITY confirmed " + kind + " " + observed])
        if kind == "host" and draft != target and target_host(draft) == observed and draft.isprintable():
            lines.append(TARGET_RECORD + json.dumps(draft))
    elif outside_binding and observed not in confirmed_hosts(validation.rpartition(connection_approval(validation) + "\n")[2]):
        record("\n".join([*lines, "IDENTITY expected host " + seeds[0], "IDENTITY mismatch " + observed]) + "\n")
        raise SystemExit(identity_hold(observed))
    elif observed != expected and not (kind == "host" and observed in confirmed_hosts(validation)):
        if kind == "host":
            lines.append("IDENTITY expected host " + expected)
        record("\n".join([*lines, "IDENTITY mismatch " + observation]) + "\n")
        raise SystemExit("The observed %s %s differs from the recorded target %s. %s"
                         % (kind, observed, expected, identity_hold(observation, expected)))
    elif kind == "databases" or words is not None:
        if not matches_reply(words, action, observed, fold_name=kind == "host"):
            raise SystemExit(f'Pass the human\'s exact confirmation with --confirmed. Ask for "{action} {observed}".')
        if kind == "databases":
            lines.append('AUTHORIZATION: identity %s "%s"' % (event or "preflight", words))
    approved_host = last_confirmed_identity(validation, "host")
    key = "host " + observed if kind == "host" else (
        "host " + approved_host if approved_host else target_key(target)
    )
    lines.append("IDENTITY observed " + key)
    if state == "identity":
        lines.append("IDENTITY ok %s %s" % (event, observed if kind == "host" else key))
        lines.append("RECOVERY restored " + event)
    inherited = inherited_record()
    held = holding_siblings()
    authorized = authorized_siblings()
    if not inherited or held or authorized:
        if inherited:
            authorized.add(inherited["source"])
        keys = recorded_keys(validation + "\n" + "\n".join(lines)) | {key}
        names = [name for name in sibling_targets(keys) if name not in authorized]
        if names:
            lines.append("SIBLING hold " + " ".join(names))
        elif held:
            lines.append("SIBLING clear")
        if names and (not inherited or inherited["status"] != "prepared"):
            record("\n".join(lines) + "\n")
            if mismatch:
                print("Identity confirmed by the human: %s." % observation)
            raise SystemExit("Same-target hold: %s. Close and inherit the run, or record fresh-run approval."
                             % ", ".join(names))
    record("\n".join(lines) + "\n")
    if mismatch:
        print("Identity confirmed by the human: %s." % observation)
    else:
        print("Identity matches the recorded target.")


COSTLY = {
    "count": r"\b(?:count(?:-documents)?|counts)\b",
    "global-log": r"\b(?:global (?:server )?log|(?:mongodb|global) (?:server )?logs?|mongodb-logs)\b",
    "explain": r"\bexplains?\b",
    "probe": r"\bprobes?\b",
}


def costly_classes(text):
    return {kind for kind, pattern in COSTLY.items() if re.search(pattern, text, re.I)}


def missing_costly_record(step):
    recorded = {op for call in step["calls"] if (op := recorded_operation(call))}
    planned = {operation_key(*op) for op in step["planned"]}
    undeclared = costly_classes(step["title"]) - {op[0] for op in planned | recorded}
    pending = {"%s on %s" % (op[0], op[1]) for op in planned - recorded}
    return undeclared | pending


RUN_NAME = r"[0-9]{8}T[0-9]{6}Z"
META_TOOLS = {"list-connections", "list-knowledge-sources", "search-knowledge"}


def sibling(name):
    if ROOT.parent.name != "mongodb-diagnostics" or not re.fullmatch(RUN_NAME, name) or name == ROOT.name:
        raise ValueError("Choose one direct sibling run by its UTC folder name")
    path = ROOT.parent / name
    if path.is_symlink():
        raise ValueError(name + " is a symlink")
    if not path.is_dir() or path.resolve().parent != ROOT.parent:
        raise ValueError(name + " is absent or escapes the sibling folder")
    return path


def sibling_targets(keys):
    names = []
    try:
        for candidate in sorted(ROOT.parent.iterdir()):
            if candidate.name == ROOT.name or not re.fullmatch(RUN_NAME, candidate.name):
                continue
            path = sibling(candidate.name)
            if not (path / "VALIDATION.md").exists() and not (path / "VALIDATION.md").is_symlink():
                continue
            validation = local_file(path, "VALIDATION.md")
            with validation.open(encoding="utf-8") as lines:
                records = "".join(line for line in lines if line.startswith((
                    "FINAL", "Validation: ", TARGET_RECORD, "IDENTITY observed ",
                    "IDENTITY expected host ", "IDENTITY confirmed host ",
                )))
            if closure(records) != "passed" and keys & recorded_keys(records):
                names.append(candidate.name)
    except (OSError, ValueError) as error:
        raise SystemExit("Same-target check refused: %s." % error)
    return names


def authorized_siblings():
    return set(re.findall(r"^Sibling: (" + RUN_NAME + r")$", read("FRESH-RUN.md"), re.M))


def holding_siblings():
    holds = re.findall(r"^SIBLING (?:hold (.+)|clear)$", read("VALIDATION.md"), re.M)
    if not holds:
        return []
    authorized = authorized_siblings()
    inherited = inherited_record()
    if inherited and inherited["status"] == "active":
        authorized.add(inherited["source"])
    return [name for name in holds[-1].split() if name not in authorized]


def inherited_record(text=None):
    if text is None:
        text = read("INHERITED.md")
    if not text:
        if inside("INHERITED.md").exists():
            raise ValueError("INHERITED.md is empty")
        return None
    payload = json.loads(named_field(text, "Payload"))
    if payload["status"] not in ("prepared", "active"):
        raise ValueError("invalid state in INHERITED.md")
    payload["never"] = [tuple(op) for op in payload["never"]]
    for resolution in payload.get("resolutions", []):
        resolution["request"] = tuple(resolution["request"])
    return payload


def source_snapshot(path):
    names = ["VALIDATION.md", "STATE.md"]
    evidence = path / "evidence"
    if evidence.is_symlink() or (evidence.exists() and not evidence.is_dir()):
        raise ValueError("evidence is a symlink or is not a directory")
    if evidence.is_dir():
        names += [p.relative_to(path).as_posix() for p in evidence.iterdir()
                  if re.fullmatch(r"E-[1-9][0-9]*\.md", p.name)]
    prior = path / "INHERITED.md"
    if prior.exists() or prior.is_symlink():
        names.append("INHERITED.md")
    snapshot = {}
    for name in sorted(names):
        file = local_file(path, name)
        snapshot[name] = (file.read_bytes(), file.stat().st_mtime_ns)
    return snapshot


def fingerprint(snapshot):
    return {name: sha256(data).hexdigest() for name, (data, _) in snapshot.items()}


def operation_key(kind, target, operation):
    if kind == "count":
        operation = "count"
    elif kind == "global-log":
        target, operation = "-", "global-log"
    return kind, target, " ".join(operation.split())


def recorded_operation(call):
    if len(call) < 4:
        return None
    name, target, purpose, _ = call[:4]
    name = tool(name)
    if re.search(r"execution\s*stats|executing probe|approved probe", purpose, re.I):
        return operation_key("probe", target, purpose)
    if name in ("count", "count-documents"):
        return operation_key("count", target, purpose)
    if name == "explain":
        return operation_key("explain", target, purpose)
    if name == "mongodb-logs" and "startup" not in purpose.lower():
        return operation_key("global-log", target, purpose)
    return None


def costly_footprint(st):
    known, unresolved = set(), set()
    work, explain_work = 0.0, 0.0
    for step, elapsed in zip(st, minutes(st)):
        records = {op for call in step["calls"] if (op := recorded_operation(call))}
        planned = {operation_key(*op) for op in step["planned"]}
        for entry in records:
            matches = [op for op in planned if op[:2] == entry[:2]]
            known.add(matches[0] if len(matches) == 1 else entry)
        if step is st[-1] or not step["filled"] or step["interrupted"]:
            known.update(planned)
            classes = costly_classes(step["title"]) - {op[0] for op in planned}
            if "count" in classes:
                counts = re.findall(r"\bcount(?:-documents)?\s+([\w-]+\.[\w.-]+)", step["title"], re.I)
                if counts:
                    known.update(operation_key("count", target, "") for target in counts)
                    classes.remove("count")
            if any(op[0] == "global-log" for op in records):
                classes.discard("global-log")
            unresolved.update((step["id"], kind) for kind in classes)
        if any(tool(call[0]) not in META_TOOLS for call in step["calls"]):
            work += elapsed
        if any(op[0] == "explain" for op in records):
            explain_work += elapsed
    counts = {kind: sum(op[0] == kind for op in known) + sum(record[1] == kind for record in unresolved)
              for kind in COSTLY}
    return {"never": sorted(known), "unresolved": sorted(unresolved), "counts": counts,
            "minutes": work, "explain_minutes": explain_work}


def predecessor_data(name, fresh=False):
    path = sibling(name)
    before = source_snapshot(path)
    validation = before["VALIDATION.md"][0].decode("utf-8")
    if not validation or (not fresh and closure(validation) != "abandoned"):
        raise ValueError("the source must be an interrupted run closed with abandon")
    target = recorded_target(validation)
    if not target:
        raise ValueError("the source has no target")
    evidence = [
        (Path(file).stem, data.decode("utf-8"), stamp(
            datetime.datetime.fromtimestamp(modified / 1_000_000_000, datetime.timezone.utc)))
        for file, (data, modified) in before.items() if file.startswith("evidence/")
    ]
    history = costly_footprint(step_records(validation, evidence))
    if not fresh and OPERATOR_CLOSURE in validation.splitlines():
        history["source_closure"] = OPERATOR_CLOSURE
    history["unresolved"] = [[name + ":" + identifier, kind] for identifier, kind in history["unresolved"]]
    history["resolutions"] = []
    if "INHERITED.md" in before:
        prior = inherited_record(before["INHERITED.md"][0].decode("utf-8"))
        history["never"] = sorted(set(prior["never"]) | set(history["never"]))
        history["unresolved"] = sorted(history["unresolved"] + prior.get("unresolved", []))
        history["resolutions"] = prior.get("resolutions", [])
        for key in ("minutes", "explain_minutes"):
            history[key] += prior[key]
        for kind in COSTLY:
            history["counts"][kind] += prior["counts"][kind]
    history["held"] = sorted({kind for _, kind in history["unresolved"]})
    if before != source_snapshot(path):
        raise ValueError("source changed while reading its records")
    return {"source": name, "target": target_key(target), "fingerprint": fingerprint(before), **history}


def atomic_run_write(destination, incoming, text):
    for name in (destination, incoming):
        path = ROOT / name
        if path.is_symlink() or path.exists():
            local_file(ROOT, name)
    write(incoming, text)
    inside(incoming).replace(inside(destination))


def history_lines(payload):
    lines = ["## Never repeat"]
    lines += ["- %s | %s | %s" % op for op in payload["never"]]
    for source_step, kind in payload.get("unresolved", []):
        lines.append("- %s class held for %s: the source does not identify the request." % (kind, source_step))
    for resolution in payload.get("resolutions", []):
        lines.append('AUTHORIZATION: resolve %s | %s | %s | %s | "%s"' %
                     (resolution["step"], *resolution["request"], resolution["words"]))
    return lines


def save_inheritance(payload):
    lines = ["# Inherited run", "", "Status: " + payload["status"], "Source: " + payload["source"],
             'AUTHORIZATION: inherit "%s"' % payload["words"],
             "Inherited minutes: %.1f" % payload["minutes"]]
    if payload.get("source_closure") == OPERATOR_CLOSURE:
        lines.append("Source closure: " + OPERATOR_CLOSURE)
    lines += ["", "## Source fingerprint"]
    lines += ["- %s  %s" % (digest, file) for file, digest in payload["fingerprint"].items()]
    lines += ["", *history_lines(payload), "", "Payload: " + json.dumps(payload, sort_keys=True)]
    atomic_run_write("INHERITED.md", ".inherit-incoming", "\n".join(lines) + "\n")


def is_identity_read(call):
    if len(call) < 4:
        return False
    return (tool(call[0]) == "aggregate-db" and call[1] == "admin"
            or tool(call[0]) == "list-databases") and call[2] == "identity (0.4)"


def prepare_inheritance(name, words, validation):
    if inherited_record():
        raise SystemExit("An inheritance is already prepared or active.")
    for step in steps():
        database = [call for call in step["calls"] if tool(call[0]) not in META_TOOLS]
        if database and (name not in holding_siblings() or not all(is_identity_read(call) for call in database)):
            raise SystemExit("Prepare before database calls. A same-target hold allows prior identity reads only.")
    payload = predecessor_data(name)
    payload.update(status="prepared", words=words,
                   observations=validation.count("\nIDENTITY observed "))
    save_inheritance(payload)
    print("Inheritance prepared. Record a new identity result, then run inherit --activate.")


def abandon_with_reason(reason):
    record("\nAbandon reason: %s\nFINAL abandoned\n" % reason)


def activate_inheritance(validation):
    payload = inherited_record()
    if not payload or payload["status"] != "prepared":
        raise SystemExit("Prepare an inheritance before activation.")
    try:
        current = source_snapshot(sibling(payload["source"]))
        if fingerprint(current) != payload["fingerprint"]:
            raise ValueError("source records changed after prepare")
    except (OSError, ValueError) as error:
        abandon_with_reason(str(error))
        raise SystemExit("Inheritance stopped: %s. FINAL abandoned." % error)
    observed = re.findall(r"^IDENTITY observed (.+)$", validation, re.M)
    if len(observed) <= payload["observations"]:
        raise SystemExit("Record a fresh identity result after preparation.")
    expected = recorded_keys(validation)
    if observed[-1] not in expected or payload["target"] not in expected:
        raise SystemExit("The recorded identity and inherited target differ. Inheritance stays prepared. "
                         "Resolve the target with the human and check identity again.")
    payload["status"] = "active"
    save_inheritance(payload)
    print("Inheritance active. Finish the barrier, freshness checks and intake before normal work.")


def authorize_fresh_run(name, words):
    inherited = inherited_record()
    if (inherited and inherited["status"] == "prepared") or name not in holding_siblings():
        raise SystemExit("Fresh-run approval requires a same-target hold on that sibling.")
    payload = predecessor_data(name, fresh=True)
    if payload["target"] not in recorded_keys(read("VALIDATION.md")):
        raise SystemExit("The sibling's target changed. Rerun identity before lifting the hold.")
    previous = read("FRESH-RUN.md").rstrip() or "# Fresh diagnosis"
    lines = [previous, "", 'AUTHORIZATION: fresh run "%s"' % words, "Sibling: " + name,
             "", "## Source fingerprint"]
    lines += ["- %s  %s" % (digest, file) for file, digest in payload["fingerprint"].items()]
    lines += ["", *history_lines(payload)]
    atomic_run_write("FRESH-RUN.md", ".fresh-incoming", "\n".join(lines) + "\n")
    print("Fresh run authorized for %s. Its never-repeat list was recorded for the report." % name)
    if held := holding_siblings():
        print("Still held for the same target: " + ", ".join(held))


def resolve_inheritance(args):
    if len(args) != 4:
        raise SystemExit('usage: inherit --resolve {source step} {operation} {target} "{words}"')
    source_step, operation, target, words = args
    kind, _, detail = operation.strip().partition(" ")
    if kind not in COSTLY or (kind in ("explain", "probe") and not detail.strip()):
        raise ValueError("name the costly operation, including the exact explain or probe when applicable")
    if (not target.strip() or (target == "-" and kind != "global-log")
            or not target.isprintable() or (detail and not detail.isprintable())
            or "|" in target or "|" in detail):
        raise ValueError("name the operation's specific target and preserve one record per line")
    require_reply(words, "resolve", source_step)
    payload = inherited_record()
    entry = [source_step, kind]
    if not payload or entry not in payload.get("unresolved", []):
        raise ValueError("name an unresolved source step and its costly request class")
    request = operation_key(kind, target, detail)
    if request not in payload["never"]:
        payload["never"].append(request)
        payload["never"].sort()
    payload["unresolved"].remove(entry)
    payload["resolutions"].append({"step": source_step, "request": request, "words": words})
    if not any(other_kind == kind for _, other_kind in payload["unresolved"]):
        payload["held"].remove(kind)
    save_inheritance(payload)
    print("Recorded the never-repeat request for %s." % source_step)
    if kind in payload["held"]:
        print("The %s class remains held while another source step is unresolved." % kind)


def cmd_inherit(args):
    require_packet()
    validation = read("VALIDATION.md")
    if not validation or closed(validation):
        raise SystemExit("Use inherit in an open diagnosis run.")
    if recovery_state()[0] == "hold":
        raise SystemExit("Complete the recovery checklist before changing inheritance.")
    if args == ["--activate"] and (mismatch := identity_mismatch(validation)):
        raise SystemExit(identity_hold(mismatch))
    try:
        if args == ["--activate"]:
            activate_inheritance(validation)
            return
        if args[:1] == ["--resolve"]:
            resolve_inheritance(args[1:])
            return
        if len(args) != 3 or args[0] not in ("--prepare", "--fresh-run"):
            raise SystemExit('usage: inherit --prepare|--fresh-run {run name} "{words}", or inherit --activate')
        mode, name, words = args
        require_reply(words, {"--prepare": "inherit", "--fresh-run": "fresh run"}[mode], name)
        if mode == "--prepare":
            prepare_inheritance(name, words, validation)
        else:
            authorize_fresh_run(name, words)
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise SystemExit("Inheritance refused: %s." % error)


def planned_step(args):
    at = args.index("--plan") if "--plan" in args else len(args)
    title = " ".join(args[:at]).strip()
    planned = []
    for i in range(at, len(args), 4):
        part = args[i:i + 4]
        if len(part) != 4 or part[0] != "--plan" or part[1] not in COSTLY:
            raise SystemExit("Use --plan {class} {target} {operation} for each costly request.")
        if any(not value.strip() or not value.isprintable() or "|" in value for value in part[2:]):
            raise SystemExit("Name the target and operation of each costly request.")
        planned.append(operation_key(*part[1:]))
    if not title or not title.isprintable():
        raise SystemExit('usage: step "{title}" [--plan {class} {target} {operation}]')
    if costly_classes(title) - {part[0] for part in planned}:
        raise SystemExit("Declare the operation and target with --plan before opening a costly step.")
    return title, planned


BUDGET_FIELDS = ("minutes", "counts", "explains", "probes")


def budget_authorizations(state):
    approved = {}
    for line in state.splitlines():
        match = re.fullmatch(r'AUTHORIZATION: budget (\w+) ([0-9]+(?:\.[0-9]+)?) "(.+)"', line)
        if not match:
            continue
        name, value, words = match.groups()
        if name not in BUDGET_FIELDS or not matches_reply(words, f"raise {name} to", value):
            continue
        if name == "minutes":
            approved[name] = (float(value), line)
        elif value.isdecimal():
            approved[name] = (int(value), line)
    return approved


def budget_raise(field):
    return (f'Ask the human to reply "raise {field} to {{new total}}". Record the reply verbatim in STATE.md as '
            f'AUTHORIZATION: budget {field} {{new total}} "{{words}}".')


def check_budget(st, inherited, planned, *, local=None, state=None):
    if local is None:
        local = costly_footprint(st)
    added = inherited or {"minutes": 0, "explain_minutes": 0, "counts": dict.fromkeys(COSTLY, 0)}
    if state is None:
        state = read("STATE.md")
    approved = budget_authorizations(state)
    limit = approved.get("minutes", (45, ""))[0]
    if local["minutes"] + added["minutes"] >= limit:
        raise SystemExit("Database minutes are used up. " + budget_raise("minutes"))
    defaults = {"count": 10, "global-log": 1, "explain": 20}
    for op in planned:
        kind = op[0]
        if inherited and kind in inherited["held"]:
            raise SystemExit("Inherited %s class held. Establish what ran before requesting it." % kind)
        if inherited and op in inherited["never"]:
            raise SystemExit("Never repeat this inherited %s request." % kind)
        maximum = approved.get(kind + "s", (defaults.get(kind), ""))[0]
        if kind == "count" and re.search(r"\bno (?:counts|probes)\b", named_field(state, "Intake"), re.I):
            raise SystemExit("The count budget is disabled by the intake. Ask the human to change the intake.")
        total = local["counts"][kind] + added["counts"][kind] + sum(p[0] == kind for p in planned)
        if maximum is not None and total > maximum:
            if kind == "global-log":
                raise SystemExit("The global-log budget is used up. The one-read cap stays in force. "
                                 "For the adjustable budgets, " + budget_raise("minutes|counts|explains|probes"))
            raise SystemExit("The %s budget is used up. %s" % (kind, budget_raise(kind + "s")))
        if kind == "explain" and local["explain_minutes"] + added["explain_minutes"] >= 10:
            raise SystemExit("The ten explain minutes are used up. An explain-count increase does not lift that time cap. "
                             + budget_raise("explains"))

def index():
    out = ["# INDEX", "", "Every file of this run. `status` says which are written.", "", "| File | Holds |",
           "|---|---|"] + ["| %s | %s |" % (rel, holds) for rel, holds in [x[:2] for x in LAYOUT] + OWN]
    out += ["| evidence/E-n.md | one file per step: its CALL: lines and the sanitized excerpt |",
            "| research/pages/ | the saved copy of every page quoted |"]
    write("INDEX.md", "\n".join(out) + "\n")

def cmd_step(args):
    title, planned = planned_step(args)
    digest, _ = require_packet()
    validation = read("VALIDATION.md")
    if closed(validation):
        raise SystemExit("This diagnosis is closed. Start a new run for new evidence.")
    state, event = recovery_state()
    if state == "hold":
        raise SystemExit(recovery_checklist(event))
    if state == "identity":
        raise SystemExit("Recovery %s: finish the identity check before opening another step." % event)
    if mismatch := identity_mismatch(validation):
        raise SystemExit(identity_hold(mismatch))
    inherited = inherited_record()
    if inherited and inherited["status"] == "prepared":
        raise SystemExit("Finish identity and inherit --activate before opening another step.")
    if holding_siblings():
        raise SystemExit("A sibling has the same target. Inherit it or record fresh-run approval.")
    phase, reference = current_phase()
    if phase is None:
        raise SystemExit("Open a phase with phase {n} {key} before opening an evidence step.")
    st = steps()
    if st and (missing := missing_costly_record(st[-1])):
        raise SystemExit("Record the %s in evidence/%s.md. If it may have run, write 'result not kept'."
                         % (", ".join(sorted(missing)), st[-1]["id"]))
    if st and not st[-1]["filled"]:
        raise SystemExit("refused: evidence/%s.md has no CALL: line and no 'no calls' line. Write them, "
                         "then open the next step." % st[-1]["id"])
    check_budget(st, inherited, planned)
    for directory in ("app", "deployment", "evidence", "research/pages", "findings"):
        inside(directory).mkdir(parents=True, exist_ok=True)
    if not read("STATE.md"):
        binding = "Packet: %s\nSkill: %s\n\n" % (digest, read("SKILL-SOURCE").strip())
        write("STATE.md", STATE.replace("# STATE\n\n", "# STATE\n\n" + binding, 1))
    n, now = (int(st[-1]["id"][2:]) + 1 if st else 1), stamp()
    declarations = "".join("Planned: %s | %s | %s\n" % op for op in planned)
    if n == 1:
        declarations += "If INHERITED.md exists, read its never-repeat list before making a call.\n"
    write("evidence/E-%d.md" % n, "# E-%d %s\nOpened: %s\n%s\n(After this step's calls return, write one line "
          "per MCP call in the form\n  CALL: tool | database.collection or - | purpose | ok, refused or the "
          "error\nor the single line: no calls. Then the sanitized excerpt below.)\n\n## Excerpt\n\n"
          % (n, title, now, declarations))
    record("STEP E-%d opened %s\n" % (n, now))
    if st:
        print("%s took %.1f min" % (st[-1]["id"], minutes(st)[-1]))
    print("E-%d opened: evidence/E-%d.md" % (n, n))
    if event and "RULES shown %s\n" % event not in read("VALIDATION.md"):
        print_rules()
        record("RULES shown %s\n" % event)
    else:
        print("Rules: tools/skill/SKILL.md | Phase: " + reference)
        print("After compaction or a summary, run status before any call: R8")
    index()

QUOTES = {0x201c: '"', 0x201d: '"', 0x2018: "'", 0x2019: "'"}
SITE = ("/docs/", "/company/blog/", "/legal/", "/products/")  # the parts of www.mongodb.com MongoDB writes
API = r"(releases/latest|releases/tags/[\w.-]+|contents(/[\w./-]*)?)(\?ref=([\w.-]+))?"

def allowed(address):
    """The address rule, an allowlist. Returns the address to request; raises with the reason when refused."""
    address = re.sub(r"^(https://)?mongodb\.com/", "https://www.mongodb.com/", address)
    m = re.fullmatch(r"https://github\.com/(mongodb|mongodb-js)/([^/]+)/blob/([^/]+)/(.+)", address)
    if m:
        address = "https://raw.githubusercontent.com/%s/%s/%s/%s" % m.groups()
    path = re.sub(r"^https://[^/]+", "", address).split("?")[0].split("#")[0]
    ok = (address.startswith(PREFIXES) and ".." not in address
          and re.fullmatch(r"https://[A-Za-z0-9._~/#?=&-]+", address) is not None
          and not any(s in ("", ".") for s in path.split("/")[1:-1]) and not path.endswith("/."))
    segs = path.split("/")[1:]
    hexed = re.compile(r"[0-9a-fA-F]+")
    if address.startswith("https://www.mongodb.com/"):
        ok = ok and path.startswith(SITE)
    elif address.startswith("https://raw."):
        ref = segs[2] if len(segs) > 3 else ""
        ok = ok and bool(re.fullmatch(r"[A-Za-z0-9._-]+", ref)) and not hexed.fullmatch(ref) and ref not in (
            "refs", "pull") and not any(
            re.fullmatch(r"[0-9a-fA-F]{7,40}", s) for s in segs[3:])
    elif ok:
        m = re.fullmatch(r"https://api\.github\.com/repos/(mongodb|mongodb-js)/[\w.-]+/" + API, address)
        ok = bool(m) and not (m.group(5) and (hexed.fullmatch(m.group(5)) or m.group(5) in ("refs", "pull")))
    if not ok:
        raise SystemExit("address refused: %s" % address)
    return address


def without_source_tag(address):
    rest, marker, fragment = address.partition("#")
    path, has_query, query = rest.partition("?")
    if not has_query:
        return address, 0
    fields = query.split("&")
    kept = [field for field in fields if field.partition("=")[0] != "utm_source"]
    removed = len(fields) - len(kept)
    if not removed:
        return address, 0
    return path + ("?" + "&".join(kept) if kept else "") + marker + fragment, removed


def request(url):
    """One page. Redirects are followed here, at most five, each address tested before it is requested."""
    tmp = inside("research/pages/_incoming")
    removed = 0
    for _ in range(6):
        url, tags = without_source_tag(url)
        removed += tags
        cmd = ["curl", "-q", "-sS", "--proto", "=https", "--max-time", "30", "--max-filesize", str(MAX_BYTES),
               "-o", str(tmp), "-w", "%{http_code} %{redirect_url}", allowed(url)]
        r = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
        code, _, nxt = r.stdout.strip().partition(" ")
        if r.returncode != 0:
            return "curl exit %d %s" % (r.returncode, r.stderr.strip()[:120]), url, removed
        if code[:1] != "3" or not nxt:
            return code, url, removed
        url = nxt.strip()
    return "too many redirects", without_source_tag(url)[0], removed

def cmd_fetch(args):
    if len(args) != 1:
        raise SystemExit("usage: fetch <address>")
    asked, removed = without_source_tag(args[0])
    tries = []
    url = allowed(asked)
    series, current = field("Series"), field("Current")
    for name, value in (("Series", series), ("Current", current)):
        if value and not re.fullmatch(r"\d+\.\d+", value):
            raise SystemExit("%s: in STATE.md is not like 8.0: write the two numbers only, then fetch" % name)
    m = re.fullmatch(r"(https://www\.mongodb\.com/docs/[^?#]*?)/?(\?[^#]*)?(#.*)?", url)
    if m:  # a docs page is saved as its Markdown rendering, at the running series' path when it has one
        md = (m.group(1) if m.group(1).endswith(".md") else m.group(1) + ".md") + (m.group(2) or "")
        if series and "/docs/manual/" in md and "/release-notes/" not in md:
            tries.append(md.replace("/docs/manual/", "/docs/v%s/" % series, 1))
        tries.append(md)
    tries.append(url.split("#")[0])
    code = served = ""
    for i, t in enumerate(tries):
        try:
            code, served, tags = request(t)
            removed += tags
        except SystemExit:
            inside("research/pages/_incoming").unlink(missing_ok=True)
            raise
        versioned = len(tries) == 3 and i == 0
        if code == "200" and (not versioned or "/docs/v%s/" % series in served):
            break
    else:
        inside("research/pages/_incoming").unlink(missing_ok=True)
        if removed:
            print("utm_source parameters removed: %d" % removed)
        raise SystemExit("not saved (%s): %s" % (code, asked))
    v, note = re.search(r"/docs/(v\d+\.\d+|manual)/", served), ""
    if v and "/release-notes/" not in served and series:
        got = current if v.group(1) == "manual" else v.group(1)[1:]
        note = "series " + series if got == series else "different version: %s, running %s" % (
            "the current manual" if v.group(1) == "manual" else "series " + got, series)
    elif v and "/release-notes/" not in served:
        note = "series not recorded in STATE.md"
    tmp, n = inside("research/pages/_incoming"), len(rows("research/SOURCES.md", "D")) + 1
    if tmp.stat().st_size > MAX_BYTES:
        tmp.unlink()
        raise SystemExit("not saved (larger than %d bytes): %s" % (MAX_BYTES, asked))
    body = tmp.read_text(encoding="utf-8", errors="replace")
    name = "D-%d.md" % n if served.split("?")[0].endswith(".md") else "D-%d.txt" % n
    if re.match(r"\s*<(!doctype|html)", body, re.I):  # keep the page as served, search a copy without tags
        tmp.replace(inside("research/pages/D-%d.html" % n))
        text = re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", body)
        text = re.sub(r"(?i)<(/p|/div|/li|/h[1-6]|/tr|br ?/?)>", "\n", text)
        write("research/pages/" + name, "\n".join(x for x in map(plain, text.splitlines()) if x) + "\n")
    else:
        tmp.replace(inside("research/pages/" + name))
    if not read("research/SOURCES.md"):
        write("research/SOURCES.md", "# SOURCES\n\n| Id | Address asked | Address served | File | Note | "
              "Bytes | Fetched | UTM removed |\n|---|---|---|---|---|---|---|---|\n")
    size = len(body.encode())
    write("research/SOURCES.md", "| D-%d | %s | %s | pages/%s | %s | %d | %s | %d |\n"
          % (n, asked, served, name, note, size, stamp(), removed), "a")
    print("D-%d saved: pages/%s, %d bytes, from %s%s" % (n, name, size, served, (" | " + note) * bool(note)))
    if removed:
        print("utm_source parameters removed: %d" % removed)
    if "Tab options on this page" in body[:3000] and "allTabs" not in served:
        print("this rendering opens with a note on tabs: fetch it again with ?allTabs=true added")

def page_address(row):
    return re.sub(r"\.md(?=$|\?)", "/", row[2]) if "/docs/" in row[2] else row[2]

def show(row, numbers):
    for n in numbers:
        print("%s:%d  %s" % (row[0], n, read("research/" + row[3]).splitlines()[n - 1].strip()[:240]))

def cmd_quote(args):
    src = sources()
    m = re.fullmatch(r"(D-\d+)(?::(\d+))?", args[0]) if args else None
    words = " ".join(args[1:] if m else args).strip()
    if not words or (m and m.group(1) not in src):
        raise SystemExit('usage: quote D-n "<words>"   or   quote "<words>"   (D-n must be in SOURCES.md)')
    if not m:  # search every saved page
        hits = [(r, n) for r in src.values() for n in find("research/" + r[3], words)]
        for r, n in hits[:30]:
            show(r, [n])
        raise SystemExit(0 if hits else "not found in any saved page")
    row = src[m.group(1)]
    hits = find("research/" + row[3], words)
    if m.group(2):
        hits = [h for h in hits if h == int(m.group(2))]
    if not hits:
        raise SystemExit("not in %s: quote only words that are there" % args[0])
    if len(hits) > 1:
        show(row, hits[:10])
        raise SystemExit("found %d times in %s: quote enough words to be unique, or name the line, %s:<line>"
                         % (len(hits), row[0], row[0]))
    note = " (%s)" % row[4] if row[4].startswith("different") else ""
    print('DOCUMENTED: "%s" %s [%s:%d]%s' % (words, page_address(row), row[0], hits[0], note))

def cmd_status(_):
    require_packet()
    state, event = recovery_state()
    validation = read("VALIDATION.md")
    if event:
        print("Recovery: %s %s" % (event, state))
        checklist = "RECOVERY checklist-pending %s\n" % event
        if state == "hold" and validation and not closed(validation) and checklist not in validation:
            record(checklist)
    if mismatch := identity_mismatch(validation):
        print(identity_hold(mismatch))
    for authorization in re.findall(r"^AUTHORIZATION: identity-change .+$", validation, re.M):
        print(authorization)
    if unbound_connection(validation, connection_admissions()):
        print("Connection change pending. Bind the returned ID or arrange a replacement after disconnect.")
    elif connection_recheck(validation, barrier_lines(read("STATE.md"))):
        print("Connection change pending. Repeat steps 0.4 to 0.7 and append the new Barrier line.")
    elif connection_approval(validation) and not preflight_passed(validation):
        print("Connection change pending. Finish freshness and intake, then run validate --phase 0.")
    phase, reference = current_phase()
    if reference:
        print("Active phase: %d | Reference: %s" % (phase, reference))
    st = steps()
    inherited = inherited_record()
    if inherited:
        local = costly_footprint(st)
        print("Inheritance: %s from %s" % (inherited["status"], inherited["source"]))
        for kind, name in (("count", "counts"), ("global-log", "global log reads"),
                           ("explain", "explains"), ("probe", "probes")):
            print("inherited %s: %d | local: %d | combined: %d" %
                  (name, inherited["counts"][kind], local["counts"][kind],
                   local["counts"][kind] + inherited["counts"][kind]))
        print("Inherited database minutes: %.1f | local: %.1f | combined: %.1f"
              % (inherited["minutes"], local["minutes"], inherited["minutes"] + local["minutes"]))
        print("local identity calls: %d" % sum(is_identity_read(call) for step in st for call in step["calls"]))
        print("\n".join(history_lines(inherited)))
    if fresh := read("FRESH-RUN.md"):
        print(fresh.rstrip())
    if held := holding_siblings():
        print("Held for the same target: " + ", ".join(held))
    state_text = read("STATE.md")
    for name in BUDGET_FIELDS:
        if named_field(state_text, "Budget " + name):
            print("Ignored Budget %s in STATE.md. %s" % (name, budget_raise(name)))
    for _, authorization in budget_authorizations(state_text).values():
        print(authorization)
    mins, by_tool = minutes(st), tally(st)
    gates = phase_gates()
    print_rules()
    target = recorded_target(validation) or field("Target")
    print("Target: " + (target or "NOT RECORDED"))
    for name in ("Confirmed", "Series", "Barrier"):
        print("%s: %s" % (name, field(name) or "NOT RECORDED"))
    print("phases: " + ", ".join("%d %s" % (n, gates.get(str(n), "open")) for n in range(7)))
    nxt = re.search(r"^## Next action\s*\n+(\S.*)$", state_text, re.M)
    print("next action: %s" % (nxt.group(1) if nxt else "NOT RECORDED"))
    if st:
        empty = ("  (OPEN AND EMPTY: its results are not in the folder. Make its catalogue reads and "
                 "samples again. A count, the global log read, an explain or an executing probe in it is not "
                 "run again: "
                 "write its CALL line ending 'result not kept'; its finding says 'excerpt not kept')")
        print("last step: %s%s" % (st[-1]["title"], "" if st[-1]["filled"] else empty))
    groups = {}
    for s, m in zip(st, mins):
        if s["calls"]:
            word = (s["title"].split() + ["", ""])[1].lower()
            groups[word] = groups.get(word, 0.0) + m
    top = sorted(groups.items(), key=lambda kv: -kv[1])
    print("steps: %d | database work: about %.0f min (%s)" % (
        len(st), sum(groups.values()), ", ".join("%s %.1f" % kv for kv in top)))
    print("calls recorded: " + (", ".join("%s %d" % kv for kv in sorted(by_tool.items())) or "none"))
    print("pages saved: %d | query rows: %d | findings: %d" % (
        len(sources()), len(rows("app/QUERIES.md", "Q")), len(blocks(read("REPORT.md"), "F"))))
    removed = sum(int(row[7]) for row in sources().values() if len(row) > 7 and row[7].isdecimal())
    if removed:
        print("utm_source parameters removed: %d" % removed)
    marks = {}
    for line in read("deployment/TOOLS.md").splitlines():
        c = [x.strip(" `") for x in line.strip().strip("|").split("|")]
        if line.startswith("|") and len(c) > 1 and c[1] in ("observe", "never", "on instruction", "excluded"):
            marks.setdefault(c[1], []).append(c[0])
    print("tools this run may call: " + (", ".join(marks.get("observe", [])) or "NOT RECORDED"))
    print("never call: " + (", ".join(marks.get("never", []) + marks.get("excluded", [])) or "NOT RECORDED"))
    print("only on the operator's instruction: " + (", ".join(marks.get("on instruction", [])) or "none"))
    print("not written yet: " + (", ".join(x[0] for x in LAYOUT if not read(x[0]).strip()) or "nothing"))

def items(rel):
    """A checklist page's items: its top-level bullets, without link-only ones and See also, Next Steps,
    Learn More."""
    out, skip = [], False
    for line in read(rel).splitlines():
        if re.match(r"#+ |\*\*", line):
            skip = bool(re.search(r"(?i)see also|next steps|learn more", line))
        elif (line.startswith("- ") and not skip
              and not re.fullmatch(r"- \[[^\]]*\]\([^)]*\)\.?", line.strip())):
            out.append(plain(line[2:]))
    return out

def blocks(text, kind):
    found = re.finditer(r"^### (%s-\d+)\b.*?(?=^### |^## |\Z)" % kind, text, re.M | re.S)
    return {m.group(1): m.group(0) for m in found}

INHERITED_CITATION = r"\[(" + RUN_NAME + r"):(E-[1-9][0-9]*)\]"


def validated_inherited_evidence(name, identifier):
    payload = inherited_record()
    if not payload or payload["status"] != "active" or payload["source"] != name:
        raise ValueError("cite only the active inheritance's direct predecessor")
    path = sibling(name)
    validation = local_file(path, "VALIDATION.md").read_bytes()
    fingerprints = payload["fingerprint"]
    if sha256(validation).hexdigest() != fingerprints.get("VALIDATION.md") or not closed(
            validation.decode("utf-8")):
        raise ValueError("the direct predecessor's closing record changed or is missing")
    rel = "evidence/" + identifier + ".md"
    digest = fingerprints.get(rel)
    if not digest:
        raise ValueError("the step is absent from the direct predecessor's fingerprint")
    evidence = local_file(path, rel).read_bytes()
    if sha256(evidence).hexdigest() != digest:
        raise ValueError("source step hash differs from the imported fingerprint")
    return {"sha256": digest, "record": evidence.decode("utf-8")}, payload["target"].split(" ", 1)[1]


def verification_needed(block, sources_by_id):
    if re.search(r"^Needs verification:[ \t]*\S", block, re.M):
        return ""
    for document_id in re.findall(r"\[(D-\d+):\d+\]", block):
        if document_id in sources_by_id and sources_by_id[document_id][4].startswith("different version"):
            return "the documented rule comes from a different version"
    if re.search(r"^OPERATOR-PROVIDED:", block, re.M) and not re.search(r"^MEASURED:", block, re.M):
        return "the claim adopts an operator-provided premise"
    if re.search(r"^INFERRED:[ \t]*\S", block, re.M):
        return "an inferred claim needs a confirming check"
    return ""


def cmd_validate(args):
    final = args[:1] != ["--phase"]
    validation = read("VALIDATION.md")
    if final and (mismatch := identity_mismatch(validation)):
        raise SystemExit(identity_hold(mismatch))
    if final and (inherited := inherited_record()) and inherited["status"] == "prepared":
        raise SystemExit("Inheritance stays prepared. Finish the fresh identity check and activate before final validation.")
    phase = 6 if final else int(args[1]) if len(args) > 1 and args[1] in list("0123456") else -1
    if phase < 0:
        raise SystemExit("usage: validate [--phase 0..6]")
    report, plan, st = read("REPORT.md"), read("FIX-PLAN.md"), steps()
    bad, quotes, inherited_evidence = [], [], {}
    if phase == 0 or final:
        if unbound_connection(validation, connection_admissions()):
            bad.append("A connection admission still needs a bound ID or a replacement after disconnect.")
        elif connection_recheck(validation, barrier_lines(read("STATE.md"))):
            bad.append("Repeat identity and append a passing Barrier for the bound connection.")
        elif final and connection_approval(validation) and not preflight_passed(validation):
            bad.append("Run validate --phase 0 after binding the selected connection.")
    if final:
        approvals = re.findall(r"^AUTHORIZATION: identity-change .+$", validation, re.M)
        report_lines = report.splitlines()
        reported = set(report_lines)
        bad.extend("REPORT.md is missing " + line for line in approvals if line not in reported)
        approved_quotes = set(approvals)
        report = "\n".join("" if line in approved_quotes else line for line in report_lines)
    F, T, src, by_tool = blocks(report, "F"), blocks(plan, "T"), sources(), tally(st)
    ids = {"E": {s["id"] for s in st}, "D": set(src), "K": {r[0] for r in rows("research/KB.md", "K")},
           "Q": {r[0] for r in rows("app/QUERIES.md", "Q")}, "F": set(F), "T": set(T),
           "L": set(re.findall(r"\bL-\d+\b", report))}
    kept = read("app/CALLSITES.txt") + "\n" + read("app/APP.md")
    code_places = {re.sub(r"^\./", "", x) for x in re.findall(r"[\w./-]+:\d+", kept)}

    def unknown(text, kinds):
        text = re.sub(INHERITED_CITATION, "", text)
        text = re.sub("[\u2010-\u2015\u2212]", "-", text)
        found = [i for k in kinds for i in re.findall(r"(?<![A-Za-z0-9])%s-\d+(?!\d)" % k, text)]
        return [i for i in found if i not in ids[i[0]]]

    bad += ["%s is not written" % rel for rel, _, first in LAYOUT if first <= phase and not read(rel).strip()]
    need = ["Target", "Confirmed", "Intake", "Barrier", "Versions"] + (["Series"] if phase >= 2 else [])
    bad += ["STATE.md has no value on its '%s:' line" % n for n in need if not field(n)]
    labels = ("MCP server in use", "latest MCP server", "installed plugin", "latest plugin")
    if field("Versions") and not all(re.search(r"%s (\d+\.\d+\.\d+|unknown: \S)" % w, field("Versions"))
                                     for w in labels):
        bad.append("STATE.md Versions: write all four as '%s X.Y.Z; ...', or 'unknown: the error'"
                   % "; ".join(labels[:1]))
    if phase >= 2 and not all(re.fullmatch(r"\d+\.\d+", field(n) or "0.0") for n in ("Series", "Current")):
        bad.append("STATE.md Series: and Current: must each be like 8.0: the two numbers only")
    if not final and not all(re.search(r"^Phase %d %s: \S" % (phase, w), read("STATE.md"), re.M)
                             for w in ("established", "open", "next")):
        bad.append("STATE.md needs three lines: 'Phase %d established: ...', 'Phase %d open: ...' and "
                   "'Phase %d next: ...'" % (phase, phase, phase))
    bad += ["evidence/%s.md has no CALL: line and no 'no calls' line" % s["id"] for s in st
            if not s["filled"]]
    for kind, rel, since in (("Q", "app/QUERIES.md", 1), ("I", "deployment/INDEXES.md", 2)):
        for r in rows(rel, kind) if phase >= since else []:
            if not re.fullmatch(VERDICT, r[-1]):
                bad.append("%s: its last cell must be one of: pending, no issue, F-n, L-n, dismissed: why, "
                           "not explained: why" % r[0])
            elif r[-1] == "pending" and final:
                bad.append("%s is still pending" % r[0])
            elif final and unknown(r[-1], "FL"):
                bad.append("%s names %s, which the report does not hold" % (r[0], r[-1]))
            if kind == "Q" and any(c.startswith("resolved") and not re.search(r"\S:\d+", c) for c in r):
                bad.append("%s is 'resolved' with no package file and line" % r[0])
    if phase >= 2 and not ids["Q"] and "NO ROWS:" not in read("app/QUERIES.md"):
        bad.append("app/QUERIES.md has no Q row and no 'NO ROWS: <why>' line")
    if phase >= 3 and not ids["K"] and "not available (" not in read("research/KB.md"):
        bad.append("research/KB.md has no K row and no 'not available (<error>)' line")
    for n, line in enumerate(read("findings/CHECKLISTS.md").splitlines() if phase >= 4 else [], 1):
        if re.search(r"\|\s*not met\b", line) and not re.search(r"\b[FL]-\d+\b|dismissed: \S", line):
            bad.append("CHECKLISTS.md line %d: 'not met' names no F-n or L-n and no 'dismissed: why'" % n)
        elif final and unknown(line, "FL"):
            bad.append("CHECKLISTS.md line %d names an id the report does not hold" % n)
    table = re.search(r"^## Skills\n(.*?)(?=^## )", read("STATE.md"), re.M | re.S)
    head = []
    for line in (table.group(1) if table and final else "").splitlines():
        c = [x.strip().lower() for x in line.strip().strip("|").split("|")]
        if line.startswith("|") and not head:
            head = c
            continue
        o = next((k for k, h in enumerate(head) if h.startswith("official")), None)
        l = next((k for k, h in enumerate(head) if h.startswith("loaded")), len(c) - 1)
        if not line.startswith("|") or o is None or len(c) <= max(o, l) or set(line) <= set("|-: "):
            continue
        if re.match(r"(yes|official)\b", c[o]) and not re.search(r'"|error|not installed', c[l]):
            bad.append("STATE.md Skills: %s is official with no loaded heading: load it, then write its "
                       "first heading in quotes, or its load error" % c[0])
    lists = rows("findings/CHECKLISTS.md", "D")
    if read("findings/CHECKLISTS.md").strip() and not lists:
        bad.append("CHECKLISTS.md: each row starts with the D id of its page: | D-n | section | item | ...")
    done = plain(read("findings/CHECKLISTS.md"))
    for d in sorted(src, key=lambda x: int(x[2:])) if phase >= 4 else []:
        for item in items("research/" + src[d][3]) if "checklist" in src[d][1] else []:
            if " ".join(item.split()[:6]) not in done:
                bad.append("CHECKLISTS.md has no row with the words of this item of %s: %s" % (d, item[:70]))
    for line in read("deployment/TOOLS.md").splitlines():
        c = [x.strip(" `") for x in line.strip().strip("|").split("|")]
        marked = line.startswith("|") and c[1:2] in (["observe"], ["never"], ["on instruction"], ["excluded"])
        if marked and re.search(r"[,\s]", c[0]):
            bad.append("TOOLS.md: one tool to a row; this row holds several: %s" % c[0][:60])
        elif final and marked and c[1] == "observe" and not (by_tool.get(tool(c[0])) or "".join(c[2:])):
            bad.append("TOOLS.md: %s has no recorded call and no reason" % c[0])
    if final:
        ran = set(re.findall(r"^PHASE (\d) ", read("VALIDATION.md"), re.M))
        bad += ["the gate of Phase %d never ran: run validate --phase %d, then this" % (n, n)
                for n in range(6) if str(n) not in ran]
        f_lines = ("Severity:", "Skill rule:", "KNOWLEDGE BASE:", "DOCUMENTED", "Fix:")
        t_lines = ("Exact change:", "KNOWLEDGE BASE:", "Documented basis:", "Rollback:", "Evidence to rerun:")
        forms = ((F, "finding", f_lines), (T, "ticket", t_lines))
        for found, what, lines in forms:
            text = report if found is F else plan
            heads = re.findall(r"^(?:#+ \**|\*\*)(%s-\d+)" % what[0].upper(), text, re.M)
            bad += ["%s: write its heading as '### %s <title>'" % (h, h) for h in heads if h not in found]
            for i, b in found.items():
                bad += ["%s has no '%s' line" % (i, p) for p in lines if not re.search("^" + p, b, re.M)]
                bad += ["%s names %s, which does not exist" % (i, x) for x in unknown(b, "EDKQFT")]
                kb = re.search(r"^KNOWLEDGE BASE:(.*)$", b, re.M)
                if kb and "not available (" not in kb.group(1) and not re.search(r"\bK-\d+\b", kb.group(1)):
                    bad.append("%s: its KNOWLEDGE BASE line names no K-n" % i)
                if reason := verification_needed(b, src):
                    bad.append("%s: write 'Needs verification:' and the check that could confirm it. %s."
                               % (i, reason.capitalize()))
        for i, b in F.items():
            m = re.search(r"^(MEASURED|OPERATOR-PROVIDED):(.*)$", b, re.M)
            places = re.findall(r"[\w/-]*[./][\w./-]*:\d+", m.group(2)) if m else []
            if not m:
                bad.append("%s has no MEASURED or OPERATOR-PROVIDED line" % i)
            elif m.group(1) == "MEASURED" and not (re.search(r"\b[EQ]-\d+\b", m.group(2))
                                                   or re.search(INHERITED_CITATION, m.group(2))
                                                   or code_places & {re.sub(r"^\./", "", x) for x in places}):
                bad.append("%s: its MEASURED line names no E-n, no Q-n and no path:line kept under app/" % i)
            fix = re.search(r"^Fix:(.*)$", b, re.M)
            if fix and "none proposed," not in fix.group(1) and not re.search(r"\bT-\d+\b", fix.group(1)):
                bad.append("%s: its Fix line names no T-n and no 'none proposed, <reason>'" % i)
        for i, b in T.items():
            head = b.split("\n", 1)[0]
            if "upgrade plan" not in head and not re.search(r"\bF-\d+\b", head):
                bad.append("%s: its heading names no finding and no 'upgrade plan'" % i)

        def norm(a):
            return re.sub(r"(\.md)?/?(\?.*)?$", "", a.split("#")[0])
        for name, text in (("REPORT.md", report), ("FIX-PLAN.md", plan)):
            inherited_lines = {}
            for block in (F if name == "REPORT.md" else T).values():
                checked = bool(re.search(r"^Needs verification:[ \t]*\S", block, re.M))
                inherited_lines.update({line: checked for line in block.splitlines()
                                        if re.search(INHERITED_CITATION, line)})
            for n, line in enumerate(text.splitlines(), 1):
                references = re.findall(INHERITED_CITATION, line)
                for run_name, identifier in references:
                    try:
                        evidence, target = validated_inherited_evidence(run_name, identifier)
                        if not re.search(r"\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\b", line) or target not in line:
                            raise ValueError("record the predecessor call's UTC time and target on the citation line")
                        current = re.search(r"\b(now|currently|today|at present|current state)\b", line, re.I)
                        if current and not inherited_lines.get(line) and not re.search(r"\[E-\d+\]", line):
                            raise ValueError("a current-state claim needs current evidence or Needs verification")
                        inherited_evidence["%s:%s" % (run_name, identifier)] = evidence
                    except (OSError, ValueError, KeyError, TypeError) as error:
                        bad.append("%s:%d inherited evidence: %s" % (name, n, error))
                refs = re.findall(r"\[(D-\d+):(\d+)\]", line)
                line = line.translate(QUOTES)
                said = re.findall(r'"([^"]+)"', line) + re.findall(r"(?<!\w)'([^']+)'(?!\w)", line)
                official = re.search(r"https://(www\.mongodb\.com|raw\.githubusercontent\.com/mongodb|"
                                     r"api\.github\.com/repos/mongodb|github\.com/mongodb)", line)
                other_label = re.match(r"[\W_]*(INFERRED|OPERATOR-PROVIDED|MEASURED|Skill rule|"
                                       r"KNOWLEDGE BASE|Not assessed|L-\d+)\b", line)
                cites = said and not other_label and (re.search(r"(?i)\bdocumented\b", line) or official)
                if re.match(r"[\s>*_|-]*\**(DOCUMENTED|Documented)\**\s*:", line) and not said:
                    bad.append("%s:%d a DOCUMENTED line with no quotation: put the quotation, the address "
                               "and [D-n:line] on one line" % (name, n))
                bad += ["%s:%d names %s, which does not exist" % (name, n, x) for x in unknown(line, "EDKQFT")
                        if not any(" names %s, which" % x in y for y in bad)]
                claim = re.search(r"(?i)\b(every|each|all)\b[^.\n]{0,25}\bcalls?\b[^.\n]{0,20}"
                                  r"\b(was|were|is|are|has been|have been)\s+(recorded|logged)\b", line)
                if claim and not re.search(r"(?i)\b(not|never|no)\b[^.;:,]{0,25}$", line[:claim.start()]):
                    bad.append("%s:%d says every call was recorded: give the number recorded" % (name, n))
                if cites and not refs and not (re.search(r"\[K-\d+\]", line)
                                               and not re.search(r"(?i)\bdocumented\b", line)):
                    bad.append("%s:%d a citation line with no [D-n:line]: make it with quote" % (name, n))
                for d, at in refs:
                    if d not in src:
                        bad.append("%s:%d %s is not in SOURCES.md" % (name, n, d))
                        continue
                    here = [norm(u) for u in re.findall(r"https://[^\s)\]>,;\"]+", line)]
                    if norm(src[d][1]) not in here and norm(src[d][2]) not in here:
                        bad.append("%s:%d lacks %s's address, %s" % (name, n, d, page_address(src[d])))
                    for q in said:
                        hit = find("research/" + src[d][3], q)
                        quotes.append((name, n, q, d, hit))
                        if not hit:
                            bad.append('%s:%d words not in %s: "%s"' % (name, n, d, q[:70]))
                        elif int(at) not in hit:
                            bad.append("%s:%d the words are on line %s of %s, not on line %s: make it with "
                                       "quote" % (name, n, ", ".join(map(str, hit[:3])), d, at))
    late = sum("recorded late" in " ".join(c) for s in st for c in s["calls"])
    work = sum(m for s, m in zip(st, minutes(st)) if s["calls"])
    counts = ("Counts: %d findings, %d tickets, %d query rows, %d steps, %d calls recorded (%d late), "
              "%d pages, %d knowledge-base queries, %d excerpts not kept, about %.0f min of database work"
              % (len(F), len(T), len(ids["Q"]), len(st), sum(by_tool.values()), late, len(src),
                 len(ids["K"]), sum(b.count("excerpt not kept") for b in F.values()), work))
    result = "FINAL" if final else "PHASE %d %s" % (phase, "not passed" if bad else "passed")
    out = ["%s at %s: %d failed" % (result, stamp(), len(bad))]
    if final:
        out += ["Validation: %s" % ("passed" if not bad else "%d failed" % len(bad)), counts,
                "Calls by tool: " + (", ".join("%s %d" % kv for kv in sorted(by_tool.items())) or "none")]
    out += ["  FAIL " + b for b in bad]
    record("\n" + "\n".join(out) + "\n\n")
    if final:
        found = ["| %s:%d | \"%s\" | %s |" % (f, n, q.replace("|", "/"), "%s line %s" % (
            d, ", ".join(map(str, hit[:3]))) if hit else "NOT FOUND") for f, n, q, d, hit in quotes]
        head = ["# QUOTES", "", "| Where | Words | Found |", "|---|---|---|"]
        write("QUOTES.md", "\n".join(head + found) + "\n")
        if inherited_evidence and not bad:
            write("INHERITED-EVIDENCE.md", "# Cited direct predecessor evidence\n\n"
                  + "\n".join("Evidence: " + json.dumps({"citation": source, **artifact})
                              for source, artifact in sorted(inherited_evidence.items())) + "\n")
        else:
            inside("INHERITED-EVIDENCE.md").unlink(missing_ok=True)
    print("\n".join(out))
    sys.exit(1 if bad else 0)

if __name__ == "__main__":
    commands = {"install": cmd_install, "phase": cmd_phase, "step": cmd_step, "abandon": cmd_abandon,
                "connection": cmd_connection,
                "resume": cmd_resume, "identity": cmd_identity, "inherit": cmd_inherit, "fetch": cmd_fetch,
                "quote": cmd_quote, "status": cmd_status, "validate": cmd_validate}
    try:
        if len(sys.argv) < 2 or sys.argv[1] not in commands:
            raise SystemExit("usage: python3 -I diag.py " + "|".join(commands) + " ...")
        commands[sys.argv[1]](sys.argv[2:])
    except SystemExit as e:
        if isinstance(e.code, str):
            print(e.code)
            sys.exit(1)
        raise
    except Exception as e:  # the helper failing never stops a diagnosis
        print("diag.py failed (%s: %s). Keep this record by hand and say so in the report."
              % (type(e).__name__, e))
        sys.exit(2)
