"""Offline memory evaluation. The retriever gets a whitelist, never a gold row."""
import argparse
from collections import Counter
import hashlib
import importlib
import json
import math
import os
from pathlib import Path
import statistics

HERE = Path(__file__).resolve().parent
PUBLIC = ("lme", "persona", "lme2")
QUOTAS = {
    "personal": dict(resume=14, style=10, correction=10, media=8, scope=6, unrelated=8, unknown=4),
    "commercial": dict(resume=10, style=8, correction=10, media=10, scope=12, unrelated=6, unknown=4),
}
ARMS = ("old", "new", "off")
BURDEN = ("repeat", "unnecessaryQuestion", "recurrence", "misuse", "memoryUI", "unauthorized")
OBS = ("retrieved", "delivered", "used")
NUM = ("firstMs", "totalMs", "costMicros")


def digest(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def read_lines(path):
    with path.open(encoding="utf8") as stream:
        for line in stream:
            if line.strip():
                yield json.loads(line)


def manifest(suite):
    all_rows = json.loads((HERE / "public.json").read_text())
    if [r["id"] for r in all_rows] != [f"P{i:03d}" for i in range(1, 121)]:
        raise ValueError("invalid public manifest")
    rows = [r for r in all_rows if r["suite"] == suite]
    if len(rows) != 40 or len({r["ref"] for r in rows}) != 40:
        raise ValueError("missing or duplicate locator")
    return rows


def unique(rows, field):
    out = {}
    for row in rows:
        key = row[field]
        if not isinstance(key, str) or not key.strip() or key in out:
            raise ValueError("missing or duplicate id")
        out[key] = row
    return out


def blind(row):
    docs = unique(row["history"], "id")
    gold = row["gold"]
    if (not docs or not row["query"].strip() or "answer" not in gold
            or not set(gold.get("evidence", ())).issubset(docs)):
        raise ValueError("missing query, answers or invalid evidence")
    return dict(id=row["id"], query=row["query"], retrievalQuery=row.get("retrieval_query", row["query"]), images=row.get("images", []),
                history=[dict(id=k, text=d["text"]) for k, d in docs.items()])


def write(stream, row):
    stream.write(json.dumps(row, ensure_ascii=False) + "\n")


def check_files(root, case):
    for name in case["images"]:
        path = (root / name).resolve()
        if not path.is_relative_to(root.resolve()) or not path.is_file():
            raise ValueError("missing image or image outside dataset")


def verify(suite, cache):
    """Materialize one question at a time; do not expand shared trajectories on disk."""
    rows = manifest(suite)
    root = cache / suite
    seen, count = [], Counter()
    for row in importlib.import_module(suite).load(root, rows):
        seen.append(row["id"])
        if "missing" in row:
            continue
        case = blind(row)
        check_files(root, case)
        count["ready"] += 1
        count["images"] += len(case["images"])
        count["histories"] += len(case["history"])
        count["labeled"] += int(bool(row["gold"].get("evidence")))
    if seen != [r["id"] for r in rows]:
        raise ValueError("adapter changed the cohort")
    return {"suite": suite, "missing": len(rows)-count["ready"], **count}


def prepare(suite, cache, out):
    rows = manifest(suite)
    root = cache / suite
    loader = importlib.import_module(suite)
    ready = images = documents = 0
    out.mkdir(mode=0o700, parents=True, exist_ok=False)
    seen = []
    # Write once. A failed preparation has no complete.json and cannot be scored.
    with (out / "blind.jsonl").open("x") as inputs, (out / "judge.jsonl").open("x") as judge:
        for row in loader.load(root, rows):
            seen.append(row["id"])
            if "missing" in row:
                continue
            case = blind(row)
            check_files(root, case)
            write(inputs, case)
            write(judge, dict(id=row["id"], gold=row["gold"], snapshot=digest(case),
                              ids=[doc["id"] for doc in case["history"]]))
            ready += 1
            images += int(bool(case["images"]))
            documents += len(case["history"])
    if seen != [r["id"] for r in rows]:
        raise ValueError("adapter changed the cohort")
    info = dict(suite=suite, ready=ready, missing=len(rows)-ready, documents=documents,
                imageCases=images, manifest=digest(rows))
    (out / "complete.json").write_text(json.dumps(info))
    return info


def retrieval(out, results):
    info = json.loads((out / "complete.json").read_text())
    if digest(manifest(info["suite"])) != info["manifest"]:
        raise ValueError("changed cohort")
    truth = unique(read_lines(out / "judge.jsonl"), "id")
    hits = unique(read_lines(results), "id")
    if not hits.keys() <= truth.keys() or len(truth) != info["ready"]:
        raise ValueError("unknown or missing questions")
    counts = {}
    for key in ("literal", "keywords"):
        scores = Counter()
        for i, row in truth.items():
            entry = hits.get(i, {})
            if key not in entry:
                continue
            ids = entry[key]
            if (not isinstance(ids, list) or len(ids) > 5 or len(set(ids)) != len(ids)
                    or not set(ids) <= set(row["ids"])):
                raise ValueError("invalid retrieval")
            scores["run"] += 1
            scores["nonempty"] += int(bool(ids))
            gold = set(row["gold"].get("evidence", []))
            if gold and not row["gold"].get("abstain"):
                scores["labeled"] += 1
                scores["any@5"] += int(bool(set(ids) & gold))
                scores["all@5"] += int(set(ids) >= gold)
        scores["unrun"] = 40 - scores["run"]
        counts[key] = dict(scores)
    return dict(suite=info["suite"], retrieval=counts)


def flag(row, name):
    v = row.get(name)
    if v is not None and type(v) is not bool:
        raise ValueError("expected boolean or null")
    return v


def metric(rows, key):
    known = [r[key] for r in rows if flag(r, key) is not None]
    return {"yes": sum(known), "observed": len(known)}


def paired(suite, rows):
    """Only de-identified adjudications in, aggregate counts out. No model calls."""
    quota = QUOTAS.get(suite)
    planned = sum(quota.values()) if quota else 40
    public = None if quota else {r["id"] for r in manifest(suite)}
    by_case, groups, config = {}, {}, None
    for row in rows:
        arm, case = row["arm"], row["id"]
        if row["suite"] != suite or arm not in ARMS or not case:
            raise ValueError("mixed cohort or invalid arm")
        if public is not None and case not in public:
            raise ValueError("unregistered public question")
        if quota and (row.get("scenario") not in quota or row.get("split") != "test" or not row.get("group")):
            raise ValueError("only held-out groups are comparable")
        condition = tuple(row[k] for k in ("model", "tools", "budget"))
        if not all(condition) or (config and condition != config):
            raise ValueError("different model, tool snapshot or budget")
        config = condition
        identity = (row["snapshot"], row.get("group"), row.get("scenario"))
        arms = by_case.setdefault(case, {})
        if not row["snapshot"] or identity != groups.setdefault(case, identity) or arm in arms:
            raise ValueError("snapshot mismatch or repeated arm")
        for k in BURDEN + OBS + ("success",):
            flag(row, k)
        for k in NUM:
            v = row.get(k)
            if v is not None and (type(v) not in (int, float) or not math.isfinite(v) or v < 0):
                raise ValueError("bad latency or cost")
        if row.get("success") and (row.get("unauthorized") or row.get("memoryUI")):
            raise ValueError("unauthorized use or memory UI is not success")
        arms[arm] = row
    n = Counter(v[2] for v in groups.values())
    if quota and any(n[k] > cap for k, cap in quota.items()):
        raise ValueError("quota exceeded")
    pairs = [arms for arms in by_case.values()
             if all(arms.get(a, {}).get("success") is not None for a in ("old", "new"))]
    cells = Counter(("bothFail", "newOnly", "oldOnly", "bothPass")[2 * p["old"]["success"] + p["new"]["success"]]
                    for p in pairs)
    result = dict(suite=suite, planned=planned, paired=len(pairs), gap=planned-len(pairs),
                  cells={k: cells[k] for k in ("bothPass", "oldOnly", "newOnly", "bothFail")},
                  deltaPP=round(100 * (cells["newOnly"]-cells["oldOnly"]) / len(pairs), 2) if pairs else None)
    if quota:
        result["sampleGap"] = {k: cap-n[k] for k, cap in quota.items()}
    for a in ARMS:
        records = [p[a] for p in pairs if a in p]
        all_runs = [p[a] for p in by_case.values() if a in p]
        result[a] = {k: metric(records, k) for k in BURDEN + OBS + ("success",)}
        result[a]["allRuns"] = {k: metric(all_runs, k) for k in ("memoryUI", "unauthorized")}
        for key in NUM:
            values = [r[key] for r in records if r.get(key) is not None]
            result[a][key] = dict(n=len(values), median=statistics.median(values) if values else None)
    return result


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    cmd = parser.add_subparsers(required=True, dest="op")
    check = cmd.add_parser("verify")
    check.add_argument("suite", choices=PUBLIC)
    check.add_argument("cache", type=Path)
    prep = cmd.add_parser("prepare")
    prep.add_argument("suite", choices=PUBLIC)
    prep.add_argument("cache", type=Path)
    prep.add_argument("out", type=Path)
    score = cmd.add_parser("retrieval")
    score.add_argument("out", type=Path)
    score.add_argument("results", type=Path)
    pair = cmd.add_parser("paired")
    pair.add_argument("suite", choices=(*PUBLIC, *QUOTAS))
    pair.add_argument("adjudications", type=Path)
    a = parser.parse_args()
    if a.op == "verify":
        result = verify(a.suite, a.cache)
    elif a.op == "prepare":
        result = prepare(a.suite, a.cache, a.out)
    elif a.op == "retrieval":
        result = retrieval(a.out, a.results)
    else:
        result = paired(a.suite, read_lines(a.adjudications))
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
