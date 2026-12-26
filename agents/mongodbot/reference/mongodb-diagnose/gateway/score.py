"""Did the fix do what the report said it would? Compare one query shape's own counters from the moment the fix was applied.

Collection totals would not do: statistics commands, Diagnose's included, count as reads and dilute every average.
"""
from basics import check, date, number, show, stamp
from deployment import collection_name, database_name
from report import MEASURES

ENOUGH = 30


def snapshot(deployment, on, shape):
    """The shape's counters on every member that can be reached."""
    database, collection = on.split(".", 1)
    collection = deployment.real_name(database_name(database), collection_name(collection))
    connections, _ = deployment.members()
    members = {}
    found = deployment.shapes(database, collection, limit=1000, connections=tuple(connections.values()))
    for host, (rows, _, _) in zip(connections, found):
        same = [r for r in rows or [] if str((r.get("_id") or {}).get("hash")).startswith(shape)]
        if same:
            firsts = [d for d in (date(r.get("first")) for r in same) if d]
            members[deployment.alias(host)] = {
                "since": stamp(min(firsts)) if firsts else "", "runs": sum(number(r.get("count")) or 0 for r in same),
                "scans": sum(number(r.get("scans")) or 0 for r in same), "millis": sum(number(r.get("micros")) or 0 for r in same) / 1000}
    return {"on": on, "members": members, "taken": stamp()}


def between(before, after, counted):
    """(average per run in the window, None), or (None, why there is none)."""
    runs = total = 0
    for member, start in before["members"].items():
        end = after["members"].get(member)
        if end is None or end["since"] != start["since"] or end["runs"] < start["runs"] or end[counted] < start[counted]:
            return None, f"{member} dropped or restarted its statistics for this query"
    for member, end in after["members"].items():
        start = before["members"].get(member, {"runs": 0, counted: 0})
        if member not in before["members"] and end["since"] < before["taken"]:
            return None, f"{member} was not read at the start, so its older runs cannot be told from new ones"
        runs += end["runs"] - start["runs"]
        total += end[counted] - start[counted]
    if runs < ENOUGH:
        return None, f"only {show(runs)} counted runs of this query in the window; {ENOUGH} are needed"
    return total / runs, None


def judge(prediction, report, applied, now):
    counted, unit = MEASURES[prediction["measure"]]
    after, why = between(applied, now, counted)
    if after is None:
        return {"result": "inconclusive", "why": why}
    before, _ = between(report, applied, counted)
    basis = "the time between the report and the change"
    if before is None:
        runs = sum(m["runs"] for m in report["members"].values())
        before = sum(m[counted] for m in report["members"].values()) / runs if runs else None
        basis = "the whole time before the report, which may be a different mix of work"
    return {"result": "prediction met" if after < prediction["below"] else "prediction missed", "measure": prediction["measure"], "unit": unit,
            "on": prediction["on"], "expected_below": prediction["below"], "after": round(after, 3),
            "before": round(before, 3) if before is not None else None, "before_covers": basis, "window": f"{applied['taken']} to {now['taken']}",
            "read_this": "This shows the number changed after the fix. Other changes in the same window could have helped or hidden it."}


def ready(prediction, taken):
    """Refuse a prediction that could not fail, or could not be scored."""
    counted = MEASURES[prediction["measure"]][0]
    check(any(m["runs"] for m in taken["members"].values()),
          "The statistics hold no runs of that query shape now, so a prediction about it could never be scored. Leave out predict.")
    check(any(m[counted] for m in taken["members"].values()), f"{prediction['id']} is already true: {prediction['measure']} is zero. Leave out predict.")
    check(counted != "scans" or prediction["below"] < 1, f"{prediction['id']} could not fail: expect less than one collection scan per run, for example 0.05.")
    return taken
