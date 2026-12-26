"""Read a normalised query shape: which fields it tests for equality, sorts by and ranges over."""
from basics import path

RANGE = {"$gt", "$gte", "$lt", "$lte", "$regex", "$ne", "$nin", "$not", "$exists", "$type", "$elemMatch"}


def _filter(query, equal, ranged):
    if not isinstance(query, dict):
        return
    for field, test in query.items():
        if field == "$and" and isinstance(test, list):
            for part in test:
                _filter(part, equal, ranged)
        elif field.startswith("$"):
            continue
        else:
            name = path(field)
            operators = set(test) if isinstance(test, dict) else {"$eq"}
            target = equal if operators <= {"$eq", "$in"} else ranged if operators & RANGE else None
            if target is not None and name not in equal + ranged and "*" not in name:
                target.append(name)


def fields(shape):
    """(equality fields, sort pattern, range fields) for a find, or for an aggregation's leading stages."""
    equal, ranged, sort = [], [], {}
    if not isinstance(shape, dict):
        return equal, sort, ranged
    if shape.get("command") == "find":
        _filter(shape.get("filter"), equal, ranged)
        sort = shape.get("sort") or {}
    elif isinstance(shape.get("pipeline"), list):
        for stage in shape["pipeline"]:
            if not isinstance(stage, dict) or len(stage) != 1:
                break
            name, value = next(iter(stage.items()))
            if name == "$match":
                _filter(value, equal, ranged)
            elif name == "$sort":
                sort = value if isinstance(value, dict) else {}
                break
            else:
                break
    return equal, {path(k): v for k, v in sort.items() if v in (1, -1) and "*" not in path(k)}, ranged


def candidate(shape):
    """Equality, then sort, then range: an index worth testing for this shape, or None."""
    equal, sort, ranged = fields(shape)
    spec = {f: 1 for f in equal}
    spec.update({f: d for f, d in sort.items() if f not in spec})
    spec.update({f: 1 for f in ranged if f not in spec})
    return dict(list(spec.items())[:5]) if equal or ranged else None


def describe(shape):
    if not isinstance(shape, dict):
        return "shape not shown"
    equal, sort, ranged = fields(shape)
    parts = [shape.get("command", "query") if shape.get("command") in ("find", "aggregate", "distinct", "count") else "query"]
    if equal:
        parts.append("equals " + ", ".join(equal))
    if ranged:
        parts.append("tests " + ", ".join(ranged))
    if sort:
        parts.append("sorted by " + ", ".join(f"{k} {'up' if v == 1 else 'down'}" for k, v in sort.items()))
    return "; ".join(parts)


def serves(index, shape):
    """Whether an index's leading field can narrow this shape."""
    equal, sort, ranged = fields(shape)
    first = next(iter(index), None)
    return first is not None and (first in equal or first in ranged or first == next(iter(sort), None))
