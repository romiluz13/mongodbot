"""Explain ordinary queries. Refuse anything that writes, runs code or leaves the database."""
import json

from basics import Unavailable, check, keys, label, number

# Every read-only stage a normal application uses. Not listed means refused, with this list in the message.
STAGES = {"$addFields", "$bucket", "$bucketAuto", "$count", "$densify", "$documents", "$facet", "$fill", "$geoNear", "$graphLookup",
          "$group", "$limit", "$lookup", "$match", "$project", "$redact", "$replaceRoot", "$replaceWith", "$sample", "$search",
          "$searchMeta", "$set", "$setWindowFields", "$skip", "$sort", "$sortByCount", "$unionWith", "$unset", "$unwind",
          "$vectorSearch", "$rankFusion", "$scoreFusion"}
FORBIDDEN = {"$out", "$merge", "$where", "$function", "$accumulator", "$currentOp", "$listSessions", "$changeStream"}
FROM = {"$lookup", "$graphLookup", "$unionWith"}


def _walk(value, depth=0):
    check(depth <= 40, "The query is nested too deeply.")
    if isinstance(value, dict):
        for key, item in value.items():
            check(key not in FORBIDDEN and not key.startswith("$_internal"), f"{key} is not a read that Diagnose allows.")
            yield key, item
            yield from _walk(item, depth + 1)
    elif isinstance(value, list):
        for item in value:
            yield from _walk(item, depth + 1)


def _pipeline(stages):
    check(isinstance(stages, list) and 1 <= len(stages) <= 50, "A pipeline is a list of 1 to 50 stages.")
    for stage in stages:
        check(isinstance(stage, dict) and len(stage) == 1, "Each pipeline stage is an object with one key.")
        name, value = next(iter(stage.items()))
        check(name in STAGES, f"{name[:40]} is not a read that Diagnose allows. Allowed stages: " + ", ".join(sorted(STAGES)) + ".")
        source = value.get("from", value.get("coll", "")) if isinstance(value, dict) else value if name == "$unionWith" else ""
        if name in FROM:
            check(isinstance(source, str) and not source.startswith("system."), f"{name} must name an application collection.")
            if isinstance(value, dict) and "pipeline" in value:
                _pipeline(value["pipeline"])
        if name == "$facet":
            check(isinstance(value, dict), "$facet takes named pipelines.")
            for branch in value.values():
                _pipeline(branch)


def method(arguments):
    """The official server's explain takes only filter, projection, sort and limit for a find.
    A find with skip is explained as the aggregation MongoDB would plan the same way."""
    pipeline, query = arguments.get("pipeline"), arguments.get("filter")
    check((pipeline is None) != (query is None), "Give either a filter (for a find) or a pipeline (for an aggregation).")
    check(len(json.dumps(arguments)) <= 65536, "The query is larger than 64 KB.")
    list(_walk(arguments))
    if pipeline is not None:
        check(not {"sort", "projection", "limit", "skip"} & arguments.keys(), "Put sort, projection, limit and skip inside the pipeline.")
        _pipeline(pipeline)
        return {"name": "aggregate", "arguments": {"pipeline": pipeline}}
    check(isinstance(query, dict), "A filter is an object.")
    for key in ("sort", "projection"):
        check(isinstance(arguments.get(key, {}), dict), f"{key} is an object.")
    for key in ("limit", "skip"):
        value = arguments.get(key, 0)
        check(type(value) is int and 0 <= value < 2 ** 31, f"{key} is a whole number.")
    if arguments.get("skip"):
        stages = [{"$match": query}]
        stages += [{"$sort": arguments["sort"]}] if arguments.get("sort") else []
        stages += [{"$skip": arguments["skip"]}]
        stages += [{"$limit": arguments["limit"]}] if arguments.get("limit") else []
        stages += [{"$project": arguments["projection"]}] if arguments.get("projection") else []
        return {"name": "aggregate", "arguments": {"pipeline": stages}}
    options = {k: arguments[k] for k in ("projection", "sort", "limit") if arguments.get(k)}
    return {"name": "find", "arguments": {"filter": query, "limit": 0, **options}}


CHILDREN = ("queryPlan", "inputStage", "outerStage", "innerStage", "thenStage", "elseStage", "winningPlan", "queryPlanner", "$cursor")
JOINS = {"$lookup", "$graphLookup"}      # MongoDB does not plan the other side of these until the query runs


class Plan:
    """What an explain says: the chosen stages from the top down, and the work, wherever this version puts them.
    Reads that MongoDB leaves out of the plan are kept in `unplanned`, so that silence is not taken for "no scan"."""

    def __init__(self, tree):
        self.stages, self.unplanned = [], []
        self.docs = self.keys = self.time = self.scans = 0
        self.returned, self.counted, self.stopped = None, False, False
        self.visit(tree)
        if isinstance(tree, dict):
            steps = tree.get("stages")
            last = steps[-1] if isinstance(steps, list) and steps and isinstance(steps[-1], dict) else {}
            whole = tree.get("executionStats") or {}
            self.returned = number(last.get("nReturned", whole.get("nReturned") if not steps else None))
        self.names = [s["stage"] for s in self.stages]

    def visit(self, node):
        if isinstance(node, list):
            for item in node:
                self.visit(item)
        if not isinstance(node, dict):
            return
        if isinstance(node.get("stage"), str):
            self.stages.append(node)
            if node["stage"].startswith("EQ_LOOKUP") and node.get("strategy") in ("NestedLoopJoin", "HashJoin"):
                self.scans += 1      # MongoDB before 9 leaves the scan of the other collection out of the plan
        self.count(node.get("executionStats"))
        if isinstance(node.get("stages"), list):
            self.pipeline(node["stages"])
        for key in CHILDREN:
            self.visit(node.get(key))
        for key in ("inputStages", "shards"):
            value = node.get(key)
            self.visit(list(value.values()) if isinstance(value, dict) else value)

    def pipeline(self, steps):
        """An aggregation lists its first stage first. The top of a plan is the last one."""
        for step in reversed(steps):
            name = next((k for k in step if k.startswith("$")), None) if isinstance(step, dict) else None
            if name is None:
                continue
            self.time = max(self.time, number(step.get("executionTimeMillisEstimate")) or 0)
            if name == "$cursor":
                self.visit(step["$cursor"])
                continue
            self.stages.append({"stage": name})
            inner = step[name]
            if name in JOINS:
                if number(step.get("totalDocsExamined")) is None:
                    self.unplanned.append(name)
                else:
                    self.docs += number(step["totalDocsExamined"])
                    self.keys += number(step.get("totalKeysExamined")) or 0
                    self.scans += number(step.get("collectionScans")) or 0
            elif name == "$unionWith" and isinstance(inner, dict) and isinstance(inner.get("pipeline"), list):
                self.pipeline(inner["pipeline"])
            elif name == "$facet" and isinstance(inner, dict):
                for branch in inner.values():
                    self.pipeline(branch if isinstance(branch, list) else [])

    def count(self, stats):
        if not isinstance(stats, dict) or number(stats.get("totalDocsExamined")) is None:
            return
        self.counted = True
        self.docs += number(stats["totalDocsExamined"])
        self.keys += number(stats.get("totalKeysExamined")) or 0
        self.time = max(self.time, number(stats.get("executionTimeMillis")) or 0)
        self.stopped = self.stopped or stats.get("executionSuccess") is False


def run(deployment, database, collection, arguments, execute):
    form = method(arguments)
    data, why, attempt = deployment.call(
        "explain", {"database": database, "collection": collection, "method": [form],
                    "verbosity": "executionStats" if execute else "queryPlanner"},
        cost="run" if execute else "explain", seconds=20)
    if data is None:
        raise Unavailable(f"MongoDB did not {'finish' if execute else 'explain'} the query: {why}.")
    tree = data.get("explainResult") or {}
    plan = Plan(tree)
    names = plan.names
    used = [{"name": label(s.get("indexName", "")), "keys": keys(s.get("keyPattern")), "multikey": s.get("isMultiKey") is True}
            for s in plan.stages if s["stage"] in ("IXSCAN", "COUNT_SCAN", "DISTINCT_SCAN", "EXPRESS_IXSCAN", "TEXT_MATCH", "GEO_NEAR_2DSPHERE")]
    on = f"{database}.{label(collection)}"
    member = deployment.alias(_host(tree) or deployment.host)
    source = f"{attempt} explain"

    def row(metric, value, unit):
        return {"metric": metric, "value": value, "unit": unit, "on": on, "member": member, "window": "one plan", "source": source}

    rows = [row("chosen plan", " < ".join(names) or "not shown", "plan")]
    if used:
        rows.append(row("indexes used", ", ".join(dict.fromkeys(u["name"] for u in used)), "index"))
    counts = []
    if execute and plan.counted:
        counts = [("documents_examined", plan.docs, "documents"), ("keys_examined", plan.keys, "keys"), ("run_time", plan.time, "ms")]
        if plan.returned is not None and not plan.stopped:
            counts.insert(2, ("documents_returned", plan.returned, "documents"))
        rows += [row(name.replace("keys", "index keys").replace("_", " ") + (" before it was stopped" if plan.stopped else ""), value, unit)
                 for name, value, unit in counts]
    facts = deployment.case.record(rows)
    scans = "COLLSCAN" in names or plan.scans > 0
    result = {"plan": names, "indexes": used, "evidence": [f["id"] for f in facts],
              "reads_whole_collection": None if plan.unplanned and not scans else scans,
              "sorts_in_memory": "SORT" in names or "$sort" in names,
              "read_this": "The planner chose this plan for these values. It is not a measurement of time." if not execute else
              "MongoDB stopped this query at the 10-second limit. It would have done more work than these numbers show." if plan.stopped else
              "One run on one member, possibly with a warm cache."}
    if plan.unplanned:
        result["not_shown"] = (f"MongoDB does not show how {', '.join(dict.fromkeys(plan.unplanned))} reads the other collection. "
                               "Explain a find on that collection by the joined field, or use run.")
    for (name, _, _), fact in zip(counts, facts[len(facts) - len(counts):]):
        result[name] = {"value": fact["value"], "unit": fact["unit"], "fact": fact["id"]}
    return result


def _host(tree):
    if isinstance(tree, dict):
        info = tree.get("serverInfo")
        if isinstance(info, dict) and isinstance(info.get("host"), str):
            return f"{info['host']}:{info.get('port', 27017)}"
    return None
