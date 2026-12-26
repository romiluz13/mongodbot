"""One sweep of a database: what costs time, what only waits, and what looks alarming but is fine."""
from basics import check, date, label, number, show, stamp
from deployment import STATISTICS, server_only, since
from referee import doubles, rules_of
from shapes import candidate, describe

SMALL = 1000            # documents: reading all of them costs less than most index lookups are worth
MANY_COLLECTIONS = 80


def percentile(histogram, share):
    """The slowest bucket that `share` of operations stay within, in ms. Buckets double, so this is a bound."""
    rows = sorted((number(b.get("micros")), number(b.get("count"))) for b in histogram or []
                  if isinstance(b, dict) and number(b.get("micros")) is not None and number(b.get("count")))
    total, seen = sum(c for _, c in rows), 0
    for i, (low, count) in enumerate(rows):
        seen += count
        if seen >= share * total:
            bound = max(2, low * 2)      # empty buckets are left out, so the next one listed can be far away
            return min(bound, rows[i + 1][0] if i + 1 < len(rows) else bound) / 1000
    return None


def timing(row):
    """Split a shape's time. workingTimeMillis drops fractions of a millisecond on every run, so the
    unexplained part is only what remains after allowing one millisecond per execution."""
    count = number(row.get("count")) or 0
    total = (number(row.get("micros")) or 0) / 1000
    queued = (number(row.get("queued")) or 0) / 1000
    working = max(number(row.get("working")) or 0, (number(row.get("cpu")) or 0) / 1e6)
    unexplained = max(0, total - queued - working - count) if row.get("hasWorking") else 0
    return {"count": count, "total": total, "average": total / count if count else 0, "queued": queued,
            "working": min(working, total), "unexplained": unexplained, "max": (number(row.get("max")) or 0) / 1000}


class Survey:
    def __init__(self, deployment, database):
        self.deployment, self.database = deployment, database
        self.rows, self.suspects, self.cleared, self.members = [], [], [], set()
        self.scans, self.slow = {}, {}      # per collection, one entry for each member

    def fact(self, metric, value, unit, on, member, window, source):
        self.rows.append({"metric": metric, "value": round(value, 4) if isinstance(value, float) else value, "unit": unit,
                          "on": on, "member": member, "window": window, "source": source})
        return len(self.rows) - 1

    def suspect(self, kind, on, weight, why, evidence, **extra):
        self.suspects.append({"kind": kind, "on": on, "weight": weight, "why": why, "evidence": evidence, **extra})

    def run(self):
        """Every reachable member, because an application that reads from secondaries leaves no trace on the primary."""
        d, names = self.deployment, self.deployment.collections(self.database)
        check(names, f"No collections in {self.database}. Databases here: {', '.join(b['name'] for b in d.databases()) or 'none shown'}.")
        if len(names) > MANY_COLLECTIONS:
            d.gap("Collections", f"looked at the first {MANY_COLLECTIONS} of {len(names)}")
        connections, unseen = d.members()
        for name in unseen:
            d.gap(name, "could not be reached, so work it alone does is not shown")
        reads = [(host, name) for name in names[:MANY_COLLECTIONS] for host in connections]
        found = d.many([(connections[host], self.database, name, STATISTICS) for host, name in reads], "Collection statistics")
        sizes = {}
        for (host, name), (rows, attempt) in zip(reads, found):
            sizes[name] = max(sizes.get(name, 0), sum(number(r.get("count")) or 0 for r in rows or []))
            for row in rows or []:
                self.collection(name, row, attempt, host if d.hosts else row.get("host"))
        self.judge = self.indexes([(host, name, connections[host]) for host, name in reads], bool(unseen))
        covered = []
        for host, (rows, whole, attempt) in zip(connections, d.shapes(self.database, connections=tuple(connections.values()))):
            for row in rows or [] if whole else []:
                self.shape(row, whole, sizes, attempt, host)
            if whole:
                covered.append(f"{d.alias(host)}: {show(number(whole.get('count')) or 0)} runs, {show((number(whole.get('micros')) or 0) / 1e6)} s, {since(whole.get('since'))}")
        if any(s["kind"] == "waiting" for s in self.suspects):
            self.elsewhere(connections)
        self.coverage = "Collected query statistics. " + "; ".join(covered) + ". They sample reads and can drop old entries." if covered else \
            "No query statistics were available for this database."
        return self.result(len(names))

    def collection(self, name, row, attempt, host):
        on, member = f"{self.database}.{label(name)}", self.deployment.alias(host)
        self.members.add(member)
        window, source = "since the member started", f"{attempt} $collStats"
        count, scans = number(row.get("count")), number(row.get("scans")) or 0
        reads = (row.get("latencyStats") or {}).get("reads") or {}
        ops, latency = number(reads.get("ops")) or 0, (number(reads.get("latency")) or 0) / 1000
        average, tail = latency / ops if ops else 0, percentile(reads.get("histogram"), 0.95)
        if scans >= 20 and count is not None:
            self.scans.setdefault(on, []).append({"member": member, "scans": scans, "count": count, "evidence": [
                self.fact("documents in the collection", count, "documents", on, member, "now", source),
                self.fact("queries that read the whole collection", scans, "queries", on, member, window, source)]})
        if ops >= 50 and average >= 50:
            evidence = [self.fact("average read time", average, "ms", on, member, window, source),
                        self.fact("reads", ops, "operations", on, member, window, source)]
            if tail is not None:
                evidence.append(self.fact("95% of reads finish within", tail, "ms", on, member, window, source))
            self.slow.setdefault(on, []).append({"member": member, "average": average, "ops": ops, "total": latency, "evidence": evidence})

    def indexes(self, reads, partial):
        """Indexes that cost every write and may earn nothing. Referee decides; this only says which to ask about."""
        found = self.deployment.many([(connection, self.database, name, [{"$indexStats": {}}]) for _, name, connection in reads], "Index use")
        seen, silent = {}, set()
        for (host, name, _), (rows, _) in zip(reads, found):
            if not rows:
                silent.add(name)
            for row in rows or []:
                entry = seen.setdefault(name, {}).setdefault(row.get("name"), {"row": row, "ops": 0, "since": None})
                uses = row.get("accesses") or {}
                entry["ops"] += number(uses.get("ops")) or 0
                entry["since"] = max(filter(None, (entry["since"], date(uses.get("since")))), default=None)
        judge = []
        for name, listed in seen.items():
            for index, entry in listed.items():
                if index == "_id_" or rules_of(entry["row"]):
                    continue
                on = {"on": f"{self.database}.{label(name)}", "index": label(index)}
                if twin := doubles(entry["row"], [other["row"] for key, other in listed.items() if key != index]):
                    judge.append({**on, "why": f"{label(twin)} starts with the same fields"})
                elif not entry["ops"] and entry["since"] and not partial and name not in silent:
                    judge.append({**on, "why": f"no use counted on any member since {stamp(entry['since'])}"})
        return judge[:12]

    def elsewhere(self, connections):
        """Tickets, cache and disk are shared by the whole server, so what a query waits behind can live in another database."""
        d, found = self.deployment, []
        for host, (rows, _, attempt) in zip(connections, d.shapes({"$nin": [self.database, "admin", "local", "config"]}, limit=30, connections=tuple(connections.values()))):
            for row in rows or []:
                key, t = row["_id"], timing(row)
                if not server_only(row.get("apps")) and t["working"] >= 1000:
                    on, first, last = f"{label(key.get('db'))}.{label(key.get('coll'))}", date(row.get("first")), date(row.get("last"))
                    found.append((t["working"], first, last, {"on": on, "shape": describe(row.get("shape")), "evidence": [self.fact(
                        f"time working ({describe(row.get('shape'))})", t["working"], "ms", on, d.alias(host),
                        f"{stamp(first)} to {stamp(last)}" if first and last else "since collected", f"{attempt} $queryStats")]}))
        found.sort(key=lambda f: -f[0])
        for suspect in self.suspects:
            if suspect["kind"] != "waiting":
                continue
            begin, end = suspect["span"]
            together = [row for _, first, last, row in found if not (first and last and begin and end) or first <= end and last >= begin][:3]
            if together:
                suspect["busiest_elsewhere"] = together
                suspect["next"] = "The server's busiest work in other databases is listed. Survey that database, or read the flight recorder."

    def merge(self):
        """One line per collection, however many members saw it."""
        for on, seen in self.scans.items():
            seen.sort(key=lambda r: -r["scans"])
            each = ", ".join(f"{show(r['scans'])} on {r['member']}" for r in seen)
            count, evidence = max(r["count"] for r in seen), [e for r in seen for e in r["evidence"]]
            if count >= SMALL:
                self.suspect("scan", on, 0, f"Queries read the whole collection of {show(count)} documents: {each}.", evidence,
                             work=sum(r["scans"] * r["count"] for r in seen), next="Find the shape that scans, then test an index with referee and explain.")
            else:
                self.cleared.append({"on": on, "why": f"Full scans look alarming ({each}), but the collection holds only {show(count)} documents.", "evidence": evidence})
        for on, seen in self.slow.items():
            seen.sort(key=lambda r: -r["total"])
            each = ", ".join(f"{show(r['average'])} ms over {show(r['ops'])} reads on {r['member']}" for r in seen)
            self.suspect("slow reads", on, sum(r["total"] for r in seen) / 1000,
                         f"Reads average {each}. This includes waiting, and quick reads by monitoring and by Diagnose itself, which pull the average down.",
                         [e for r in seen for e in r["evidence"]],
                         next="See whether a query shape explains it. If none does, background readers or old activity may.")

    def shape(self, row, whole, sizes, attempt, host):
        key, t = row.get("_id") or {}, timing(row)
        coll = key.get("coll")
        if not t["count"] or not isinstance(coll, str):
            return
        on, member = f"{self.database}.{label(coll)}", self.deployment.alias(host)
        first, last = date(row.get("first")), date(row.get("last"))
        window = f"{stamp(first)} to {stamp(last)}" if first and last else "since collected"
        source, text = f"{attempt} $queryStats", describe(row.get("shape"))
        share = t["total"] * 1000 / (number(whole.get("micros")) or 1)
        size = sizes.get(coll, 0)
        background = server_only(row.get("apps")) or row.get("kind") == "changeStream"

        def fact(metric, value, unit):
            return self.fact(f"{metric} ({text})", value, unit, on, member, window, source)

        def base():
            return [fact("executions", t["count"], "queries"), fact("average time", t["average"], "ms"), fact("slowest run", t["max"], "ms")]

        hashed = str(key.get("hash") or "")[:12]
        waiting = t["queued"] + t["unexplained"]
        waits = t["average"] >= 5 and waiting >= t["total"] / 2
        scans, docs, returned = number(row.get("scans")) or 0, number(row.get("docs")) or 0, number(row.get("returned")) or 0
        wasteful = docs >= 1000 * t["count"] and docs >= 100 * max(returned, 1)
        stray = 0
        if scans * size < 100 * t["count"]:      # a few scans among thousands of runs explain nothing
            stray, scans = scans, 0
        costly = (scans or wasteful) and (size >= SMALL or docs >= 1000 * t["count"])
        if waits and not costly and not background:
            evidence = base() + [fact("time working", t["working"], "ms"), fact("time queued for a ticket", t["queued"], "ms")]
            if t["unexplained"] > t["queued"]:
                evidence.append(fact("time waiting, cause not shown", t["unexplained"], "ms"))
                cause = "waiting for something these statistics do not name"
            else:
                cause = "queued for permission to run, behind other work"
            self.suspect("waiting", on, t["total"] / 1000,
                         f"This query averages {show(t['average'])} ms but spends {show(100 * waiting / t['total'])}% of it {cause}. "
                         + (f"Only {show(stray)} of its runs read the whole collection, so an index is not the main answer" if stray else "An index will not help it")
                         + ": find the work it waits behind.",
                         evidence, shape=text, hash=hashed, span=(first, last), next="Look at the costliest working shape in the same window, or read the flight recorder.")
            return
        if background or not costly:
            return
        evidence = base() + [fact("documents examined", docs, "documents"), fact("documents returned", returned, "documents")]
        if scans:
            evidence.append(fact("runs that read the whole collection", scans, "queries"))
        how = "reads the whole collection" if scans else "examines far more than it returns"
        extra = {"shape": text, "hash": hashed}
        queue = ""
        if waits:       # many copies of one heavy query fill the queue and then stand in it themselves
            evidence.append(fact("time working", t["working"], "ms"))
            queue = (f" It also spends {show(100 * waiting / t['total'])}% of its time waiting. A query this heavy can wait behind other copies of itself, "
                     "so waiting does not clear it.")
        if spec := candidate(row.get("shape")):
            extra["index_to_test"] = spec
        self.suspect("costly shape", on, t["total"] / 1000,
                     f"This query {how}: {show(docs / t['count'])} documents examined per run, {show(returned / t['count'])} returned. "
                     f"Collected runs: {show(t['count'])}, {show(100 * share)}% of the collected query time in this database.{queue}",
                     evidence, next="Confirm with explain, then ask referee about the index.", **extra)

    def result(self, total):
        self.merge()
        ids = [f["id"] for f in self.deployment.case.record(self.rows)]
        # Collections lead by the time their reads took. Within one, the query that explains the time comes first.
        cost = {}
        for row in self.suspects:
            seconds, work = cost.get(row["on"], (0, 0))
            cost[row["on"]] = max(seconds, row["weight"]), max(work, row.get("work", 0))

        def order(row):
            explains = row["kind"] in ("costly shape", "waiting") and row["weight"] >= cost[row["on"]][0] / 100
            return [-c for c in cost[row["on"]]], row["on"], not explains, -row["weight"]

        ranked = sorted(self.suspects, key=order)
        shared = list({id(e): e for s in ranked for e in s.get("busiest_elsewhere", [])}.values())
        for row in ranked + self.cleared + shared:
            row["evidence"] = [ids[i] for i in row["evidence"]]
            for inner in ("weight", "work", "span"):
                row.pop(inner, None)
        return {"database": self.database, "collections": total, "suspects": ranked[:8], "cleared": self.cleared[:8],
                "indexes_to_judge": self.judge, "seen_from": sorted(self.members), "coverage": self.coverage,
                "not_assessed": self.deployment.case.gaps[-8:],
                "read_this": "Each counter belongs to one member and runs since it started. A suspect is a lead, not a finding, until explain or a second source agrees."}
