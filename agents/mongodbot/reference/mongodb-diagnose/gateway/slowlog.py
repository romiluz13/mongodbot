"""Read MongoDB's own slow-query lines: numbers and plan names only, never the commands or their values."""
import json
import re
from pathlib import Path

from basics import Unavailable, check, date, label, number, path, stamp

MAX_BYTES = 256 << 20
MAX_LINE = 1 << 20      # mongod shortens its own lines long before this


def plan(text):
    """'IXSCAN { year: 1 }' keeps the stage and the field names."""
    if not isinstance(text, str):
        return "not shown"
    parts = []
    for stage, body in re.findall(r"\b([A-Z_]{4,40})\b(?:\s*\{([^{}]*)\})?", text[:4096])[:4]:
        names = [path(part.partition(":")[0].strip().strip('"')) for part in body.split(",") if ":" in part]
        parts.append(stage + (" on " + ", ".join(names) if names else ""))
    return "; ".join(parts) or "not shown"


def operation(attr):
    """An index build or $listSearchIndexes has no plan. The command's name, or its first stage, says what it was."""
    command = attr.get("command") if isinstance(attr.get("command"), dict) else {}
    name, steps = next(iter(command), ""), command.get("pipeline")
    if isinstance(steps, list) and steps and isinstance(steps[0], dict):
        name = next(iter(steps[0]), name)
    return f"{name}, no plan" if re.fullmatch(r"\$?[A-Za-z]{2,40}", name) else "not shown"


def file_lines(name, project):
    file = Path(name)
    file = file if file.is_absolute() else Path(project) / file
    check(file.is_file() and not file.is_symlink(), "Give the path of a mongod log file.")
    size = file.stat().st_size
    with file.open("rb") as stream:
        if size > MAX_BYTES:
            stream.seek(size - MAX_BYTES)
            stream.readline()
        yield from stream


def analyse(lines):
    groups, first, last, count, other, own = {}, None, None, 0, 0, 0
    for line in lines:
        try:
            row = json.loads(line) if len(line) <= MAX_LINE else {}
            moment, attr = date(row.get("t")), row.get("attr")
        except (ValueError, AttributeError, RecursionError):
            moment = None
        if moment is None:
            other += 1
            continue
        first, last = min(first or moment, moment), max(last or moment, moment)
        if row.get("msg") != "Slow query" or not isinstance(attr, dict) or (duration := number(attr.get("durationMillis"))) is None:
            continue
        command = attr.get("command") if isinstance(attr.get("command"), dict) else {}
        internal = attr.get("isFromUserConnection") is False and next(iter(command), "").startswith("_")
        if internal or str(attr.get("appName", "")).startswith("MongoDB MCP Server"):
            own += 1
            continue
        count += 1
        ns = attr.get("ns") if isinstance(attr.get("ns"), str) else ""
        key = (ns, str(attr.get("queryShapeHash") or attr.get("planCacheShapeHash") or attr.get("queryHash") or "")[:12],
               plan(attr.get("planSummary")) if attr.get("planSummary") else operation(attr))
        g = groups.setdefault(key, {"count": 0, "total": 0, "working": 0, "timed": 0, "queued": 0, "max": 0, "docs": 0, "returned": 0,
                                    "first": moment, "last": moment})
        g["count"] += 1
        g["total"] += duration
        g["max"] = max(g["max"], duration)
        if (working := number(attr.get("workingMillis"))) is not None:
            g["working"] += working
            g["timed"] += duration
        queues = attr.get("queues") if isinstance(attr.get("queues"), dict) else {}
        g["queued"] += sum(number(q.get("totalTimeQueuedMicros")) or 0 for q in queues.values() if isinstance(q, dict)) / 1000
        g["docs"] += number(attr.get("docsExamined")) or 0
        g["returned"] += number(attr.get("nreturned")) or 0
        g["first"], g["last"] = min(g["first"], moment), max(g["last"], moment)
    if first is None:
        raise Unavailable("No MongoDB JSON log lines were found. Diagnose reads the format of MongoDB 4.4 and newer.")
    return groups, {"first": first, "last": last, "slow": count, "unreadable": other, "own": own}


def summary(groups, seen, record, source, member="log file"):
    rows, result = [], []
    ranked = sorted(groups.items(), key=lambda item: -item[1]["total"])[:10]
    for (ns, hashed, planned), g in ranked:
        on = ".".join(label(p) for p in ns.split(".", 1)) if ns else "no collection"
        window = f"{stamp(g['first'])} to {stamp(g['last'])}"

        def fact(metric, value, unit):
            rows.append({"metric": f"{metric} ({planned}{', ' + hashed if hashed else ''})", "value": round(value, 3) if isinstance(value, float) else value,
                         "unit": unit, "on": on, "member": member, "window": window, "source": source})

        start = len(rows)
        fact("slow runs logged", g["count"], "queries")
        fact("average time", g["total"] / g["count"], "ms")
        fact("slowest run", g["max"], "ms")
        entry = {"on": on, "plan": planned, "hash": hashed, "slow_runs": g["count"], "average_ms": round(g["total"] / g["count"], 1), "slowest_ms": g["max"]}
        if g["timed"]:
            waiting = max(0, g["timed"] - g["working"])
            share = waiting / g["timed"]
            fact("time working", g["working"], "ms")
            fact("time waiting", waiting, "ms")
            entry["waiting_percent"] = round(100 * share)
            entry["reading"] = ("mostly waiting: look for the work it waits behind" if share >= 0.5 else
                                "mostly working: explain it" if hashed and "no plan" not in planned else "mostly working, and not a query that an index can help")
            if g["queued"] >= 1:
                fact("time queued for a ticket", g["queued"], "ms")
        if g["docs"]:
            fact("documents examined", g["docs"], "documents")
            fact("documents returned", g["returned"], "documents")
        entry["_span"] = (start, len(rows))
        result.append(entry)
    facts = record(rows)
    for entry in result:
        a, b = entry.pop("_span")
        entry["evidence"] = [f["id"] for f in facts[a:b]]
    return {"window": f"{stamp(seen['first'])} to {stamp(seen['last'])}", "slow_queries": seen["slow"], "left_out": seen["own"], "unreadable_lines": seen["unreadable"], "groups": result,
            "read_this": "left_out counts MongoDB's own housekeeping and the queries of its MCP server, which Diagnose uses. Only queries over the slow threshold are logged. Newer servers compare the threshold with working time, so a query that "
                         "mostly waits can be slow for users and still be missing here. survey and flight_recorder can see it."}
