"""Judge someone else's index advice against this deployment. The best verdict is never "do it"."""
import json

from basics import check, date, keys, label, number, show, stamp
from deployment import since
from shapes import describe, fields, serves

SPECIAL = {"text", "2d", "2dsphere", "hashed", "columnstore"}
LIMIT = 64
ENOUGH = 20      # collected full scans before an index is worth its price


def _options(row):
    spec = row.get("spec") or {}
    return {"name": row.get("name"), "key": row.get("key") or spec.get("key") or {}, "spec": spec}


def _plain(option):
    """No option that makes the index hold less, or order differently, than its key pattern says."""
    spec = option["spec"]
    return not (spec.get("sparse") or spec.get("partialFilterExpression") or spec.get("hidden") or spec.get("collation")
                or spec.get("expireAfterSeconds") is not None or _special(option))


def _special(option):
    return any(v in SPECIAL for v in option["key"].values() if isinstance(v, str)) or any("$**" in k for k in option["key"])


def covers(longer, shorter):
    """The shorter key is a prefix of the longer one, in the same or fully reversed direction."""
    a, b = list(longer.items()), list(shorter.items())
    if len(a) < len(b) or any(x[0] != y[0] for x, y in zip(a, b)):
        return False
    turns = set()
    for (_, x), (_, y) in zip(a, b):
        if number(x) and number(y):
            turns.add(number(x) * number(y) > 0)
        elif x != y:           # hashed, text and geo keys match only themselves
            return False
    return len(turns) <= 1


def rules_of(row):
    """Whether the index does more than speed up reads: it can then look unused while something depends on it."""
    spec = row.get("spec") or {}
    return bool(spec.get("unique") or spec.get("clustered") or spec.get("expireAfterSeconds") is not None)


def doubles(row, others):
    """The name of another plain index that starts with this one's keys, or None."""
    mine = _options(row)
    return next((o["name"] for o in map(_options, others) if _plain(o) and covers(o["key"], mine["key"])), None) if _plain(mine) else None


class Referee:
    def __init__(self, deployment, database, collection):
        self.d, self.database, self.collection = deployment, database, collection
        self.on, self.rows = f"{database}.{label(collection)}", []
        self.because, self.missing = [], []

    def fact(self, metric, value, unit, member, window, source):
        self.rows.append({"metric": metric, "value": value, "unit": unit, "on": self.on, "member": member, "window": window, "source": source})

    def verdict(self, word, next_step, **extra):
        facts = self.d.case.record(self.rows)
        return {"verdict": word, "on": self.on, "because": self.because, "missing": self.missing,
                "evidence": [f["id"] for f in facts], "next": next_step, **extra}

    def size(self):
        rows, attempt = self.d.statistics(self.database, self.collection)
        if not rows:
            return None, None
        count = sum(number(r.get("count")) or 0 for r in rows)
        member = self.d.alias(rows[0].get("host"))
        self.fact("documents in the collection", count, "documents", member, "now", f"{attempt} $collStats")
        writes = sum(number(((r.get("latencyStats") or {}).get("writes") or {}).get("ops")) or 0 for r in rows)
        self.fact("writes", writes, "operations", member, "since the member started", f"{attempt} $collStats")
        return count, writes

    # Drop

    def drop(self, name, quiet_days):
        check(isinstance(name, str) and name, "Name the index to judge.")
        rows, attempt = self.d.indexes(self.database, self.collection)
        check(rows is not None, f"Could not read the indexes: {self.d.last_gap()}.")
        options, listed = {}, {}
        for row in rows:
            options.setdefault(row.get("name"), _options(row))
            listed.setdefault(row.get("name"), row)
        name = next((n for n in options if name in (n, label(n))), name)
        check(name in options, "No index with that name. It has: " + ", ".join(label(n) for n in options) + ".")
        mine = options.pop(name)
        spec = mine["spec"]
        if name == "_id_" or spec.get("clustered"):
            self.because.append("MongoDB needs this index. It cannot be dropped.")
        if spec.get("unique"):
            self.because.append("It is unique: it stops duplicate values. A usage count of zero says nothing about that job.")
        if spec.get("expireAfterSeconds") is not None:
            self.because.append("It makes documents expire (TTL). Those deletes are not counted as usage, so it can look unused while data depends on it.")
        if self.because:
            return self.verdict("don't", "Keep it. If the rule itself is wrong, change that first.")
        self.size()
        sharded = any("shard" in r for r in rows)
        twin = options.get(doubles(listed.pop(name), listed.values()))
        usage, unseen = self.usage(name, sharded)
        used = [u for u in usage if u["ops"]]
        if sharded:
            self.missing.append("This is a sharded cluster. The shard key and every shard's counters must be checked by hand.")
        if twin and not sharded:
            self.because.append(f"{label(twin['name'])} {json.dumps(keys(twin['key']))} starts with the same fields, so it can serve every query this one serves.")
            self.missing.append("Search the code for a hint that names this index: such a query fails when it is hidden.")
            return self.verdict("looks safe to hide", _HIDE, covered_by=label(twin["name"]))
        if used:
            self.because.append("It is in use: " + "; ".join(f"{show(u['ops'])} operations on {u['member']} {u['window']}" for u in used) + ".")
            return self.verdict("don't", "Keep it, or first give those queries another index.")
        self.because.append("No use was counted on " + (", ".join(u["member"] for u in usage) or "any member") + ".")
        if not _plain(mine):
            self.missing.append("It has special options (partial, sparse, hidden, collation, text, geo or hashed), so ask who created it and why.")
        if unseen:
            self.missing.append(f"{', '.join(unseen)} could not be read. Reads sent to a secondary are counted only there.")
        shortest = min((u["days"] for u in usage), default=0)
        if quiet_days is None:
            self.missing.append("Tell me the longest gap between runs of your rarest job (quiet_days), for example 31 for a monthly report.")
        elif shortest < quiet_days:
            self.missing.append(f"The counters cover {show(round(shortest, 1))} days. Your rarest job runs every {show(quiet_days)}.")
        word = "not proven" if self.missing else "looks safe to hide"
        return self.verdict(word, _HIDE if not self.missing else "Close the gaps listed under missing, then ask again.")

    def usage(self, name, sharded):
        connections, unseen = ({self.d.host: "preconfigured"}, []) if sharded else self.d.members()
        usage, now = [], date(stamp())
        for host, connection in connections.items():
            rows, attempt = self.d.indexes(self.database, self.collection, connection)
            if not any(r.get("name") == name for r in rows or []):
                unseen = unseen + [self.d.alias(host)]
            for row in rows or []:
                access = row.get("accesses") or {}
                ops, start = number(access.get("ops")), date(access.get("since"))
                if row.get("name") != name or ops is None or start is None:
                    continue
                member = self.d.alias(host if self.d.hosts else row.get("host") or host)
                window = since(access.get("since"))
                self.fact(f"uses of index {label(name)}", ops, "operations", member, window, f"{attempt} $indexStats")
                usage.append({"member": member, "ops": ops, "window": window, "days": (now - start).total_seconds() / 86400})
        return usage, unseen

    # Create

    def create(self, wanted):
        check(isinstance(wanted, dict) and 1 <= len(wanted) <= 32
              and all(isinstance(k, str) and k and (v in (1, -1) or v in SPECIAL) for k, v in wanted.items()),
              "Give the index keys in order, for example {\"customerId\": 1, \"createdAt\": -1}.")
        rows, attempt = self.d.indexes(self.database, self.collection)
        check(rows is not None, f"Could not read the indexes: {self.d.last_gap()}.")
        options = {r.get("name"): _options(r) for r in rows}
        count, writes = self.size()
        if twin := next((o for o in options.values() if _plain(o) and covers(o["key"], wanted)), None):
            self.because.append(f"{label(twin['name'])} {json.dumps(keys(twin['key']))} already starts with these fields.")
            return self.verdict("don't", "If queries still scan, explain one of them: the problem is not a missing index.")
        if count is not None and count < 1000:
            self.because.append(f"The collection holds {show(count)} documents. Reading all of them is already cheap.")
            return self.verdict("don't", "Leave it. Ask again if the collection grows past a few thousand documents.")
        if len(options) >= LIMIT:
            self.because.append(f"The collection already has {len(options)} indexes, MongoDB's limit.")
            return self.verdict("don't", "Remove an index that referee clears first.")
        if any(v in SPECIAL for v in wanted.values()):
            self.missing.append("Text, geo and hashed indexes depend on what the query must match. The observed shapes cannot decide that.")
        connections, unseen = self.d.members()
        seen = self.d.shapes(self.database, self.collection, limit=30, connections=tuple(connections.values()))
        helped = [(s, host, source) for host, (rows, _, source) in zip(connections, seen) for s in rows or []
                  if serves(wanted, s.get("shape")) and (number(s.get("scans")) or 0)]
        helped.sort(key=lambda h: -number(h[0]["scans"]))
        if unseen and not helped:
            self.missing.append(f"{', '.join(unseen)} could not be read, and the query may run there.")
        if not helped:
            self.missing.append("No collected query both scans this collection and filters or sorts on the first key. "
                                "Statistics are sampled, so name the slow query and explain it.")
        else:
            top, host, source = helped[0]
            runs = sum(number(s["scans"]) for s, _, _ in helped)
            self.because.append(f"A collected query would use it: {describe(top['shape'])}. Runs that read the whole collection: {show(runs)}.")
            if runs < ENOUGH:
                self.missing.append(f"The statistics caught too few of those runs ({show(runs)}). They sample reads, so it may run far more often. "
                                    "Find out how often before paying for the index on every write.")
            self.fact(f"runs that read the whole collection ({describe(top['shape'])})", number(top["scans"]), "queries",
                      self.d.alias(host), since(top.get("first")), f"{source} $queryStats")
            equal, sort, ranged = fields(top["shape"])
            order = [("equality", f) for f in equal] + [("sort", f) for f in sort] + [("range", f) for f in ranged if f not in equal]
            group = {f: ("equality", "sort", "range").index(kind) for kind, f in reversed(order)}
            known = [group[f] for f in wanted if f in group]
            if absent := [f for f in equal if f not in wanted]:
                self.missing.append(f"That query also tests {', '.join(absent)} for equality, and the index leaves it out. Put it first.")
            if known != sorted(known):
                self.missing.append("The key order puts a sort or range field before an equality field. Put equality first, then sort, then range.")
            if len(known) < len(wanted):
                self.because.append("Some of its fields are not used by that query. Each extra field costs space and write time.")
        if writes is not None:
            self.because.append(f"The price: every write also updates this index. This member counted {show(writes)} writes since it started, across {len(options)} indexes.")
        good = bool(helped) and not self.missing
        self.missing.append("Check free disk space and that no two of the fields hold arrays: MongoDB refuses such an index.")
        return self.verdict("worth testing" if good else "not proven",
                            "Build it on a copy or a quiet member first, then explain the same query and compare." if good else
                            "Close the gaps listed under missing, then ask again.")


_HIDE = ("Hide it, do not drop it: db.collection.hideIndex(name). Hidden indexes stay up to date and come back at once with unhideIndex. "
         "Drop it only after your slowest business cycle has passed without trouble.")
