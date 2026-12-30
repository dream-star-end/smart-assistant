"""Memory 5: offline, matched first-delivery handoff. Never executes a submitted command."""
import argparse
import json
import os
from pathlib import Path
import secrets
import time

from bench import ARMS, BURDEN, NUM, OBS, QUOTAS, digest, flag, read_lines, unique, write
from delivery import delivery_effects
from gain51 import gain_report
import cohort


def request_for(job, arm, query, condition):
    return dict(job=job, arm=arm, condition=condition,
                input={**query, "history": []} if arm == "off" else query)


def prepare(suite, cases, condition, root):
    cases = list(cases)
    if (set(condition) - {"memoryRevisions"} != {"model", "settings", "tools", "budget"}
            or type(condition["budget"]) is not int or condition["budget"] <= 0
            or any(not isinstance(condition[k], str) or not condition[k].strip()
                   for k in ("model", "settings", "tools"))):
        raise ValueError("freeze model revision, inference settings, tools and budget")
    if "memoryRevisions" in condition:
        versions = condition["memoryRevisions"]
        if (not isinstance(versions, dict) or set(versions) != set(ARMS)
                or any(not isinstance(v, str) or not v.strip() for v in versions.values())
                or versions["new"] == versions["old"]):
            raise ValueError("freeze distinct old/new revisions and identify the memory-off build")
    summary = cohort.pack(suite, cases, root)
    runs = {}
    for job in read_lines(root / "schedule.jsonl"):
        request = request_for(job["job"], job["arm"], job["input"], condition)
        path = root / "runs" / job["job"]
        path.mkdir(parents=True, mode=0o700)
        with (path / "request.json").open("x") as f:
            write(f, request)
        runs[job["job"]] = digest(request)
    with (root / "plan.json").open("x") as f:
        write(f, dict(authorized=digest(unique(cases, "id")), condition=condition, runs=runs))
    return summary


def authorized(suite, cases, root):
    # The data owner must supply the current export, not the original file after revocation.
    cases = unique(cases, "id")
    plan = json.loads((root / "plan.json").read_text())
    if plan["authorized"] != digest(cases):
        raise ValueError("authorization or dataset changed")
    selected = {meta["id"]: (query, meta) for query, meta in cohort.select(suite, cases.values(), int(time.time()))}
    mapping = unique(read_lines(root / "mapping.jsonl"), "job")
    if mapping.keys() != plan["runs"].keys():
        raise ValueError("assignment set changed")
    for job, assignment in mapping.items():
        query, meta = selected[assignment["id"]]
        request = request_for(job, assignment["arm"], query, plan["condition"])
        expected = {k: v for k, v in meta.items() if k != "criteria"}
        if (digest(request) != plan["runs"][job] or assignment != dict(expected, job=job, arm=assignment["arm"])
                or digest(json.loads((root / "runs" / job / "request.json").read_text())) != plan["runs"][job]):
            raise ValueError("arm, task or condition changed")
    return plan, mapping, selected


def blind(suite, cases, results, root, out):
    plan, mapping, tasks = authorized(suite, cases, root)
    receipts, reviews = [], []
    for job, row in unique(results, "job").items():
        if job not in mapping or row.get("binding") != plan["runs"][job]:
            raise ValueError("unknown job or replay inputs differ from plan")
        if row.keys() & {"arm", "input", "condition", *plan["condition"]}:
            raise ValueError("receipt must not override execution conditions")
        if not isinstance(row.get("firstAnswer"), str):
            raise ValueError("missing first delivery")
        relevant = flag(row, "relevantRecall")
        if relevant and row.get("retrieved") is not True:
            raise ValueError("correct recall requires a retrieval")
        if mapping[job]["arm"] == "off" and any(row.get(k) for k in (*OBS, "relevantRecall", "misuse")):
            raise ValueError("memory-off control used memory")
        for name in ("corrections", "reworks"):
            value = row.get(name)
            if value is not None and (type(value) is not int or value < 0):
                raise ValueError("invalid burden count")
        review = secrets.token_hex(16)
        query, meta = tasks[mapping[job]["id"]]
        reviews.append(dict(review=review, query=query["query"],
                            criteria=meta["criteria"], firstAnswer=row["firstAnswer"]))
        fields = {k: row.get(k) for k in BURDEN + OBS + NUM + ("corrections", "reworks", "relevantRecall")}
        receipts.append(dict(job=job, review=review, answered=bool(row["firstAnswer"].strip()), **fields))
    secrets.SystemRandom().shuffle(reviews)
    # Validate telemetry before creating the single-use blind handoff.
    with_scores(suite, mapping, plan, receipts, [])
    if out.exists():
        raise FileExistsError("use a new private review file")
    with (root / "receipts.jsonl").open("x") as db, open(
        out, "x", opener=lambda path, flags: os.open(path, flags, 0o600)
    ) as public:
        for receipt in receipts:
            write(db, receipt)
        for review in reviews:
            write(public, review)
    delivered = sum(row["answered"] for row in receipts)
    return dict(jobs=len(mapping), delivered=delivered, empty=len(reviews) - delivered,
                missing=len(mapping) - len(reviews))


def with_scores(suite, assignment, plan, receipts, verdicts):
    reviews = unique(receipts, "review")
    decisions = unique(verdicts, "review")
    if decisions.keys() - reviews.keys() or any(
        set(row) - {"application"} != {"review", "success"}
        or row.get("application") not in (None, "correct", "wrong", "none")
        for row in decisions.values()
    ):
        raise ValueError("unknown review or unexpected adjudication fields")
    tasks, rows = {}, []
    for review, receipt in reviews.items():
        result = decisions.get(review, {}).get("success")
        if result is True and (not receipt["answered"] or receipt["corrections"] or receipt["reworks"]
                               or receipt["memoryUI"] is not False or receipt["unauthorized"] is not False):
            raise ValueError("missing delivery, unverifiable safety or rework contradict first success")
        application = decisions.get(review, {}).get("application")
        if application == "wrong" and result is True:
            raise ValueError("a wrong application cannot pass first delivery")
        row = dict(receipt, success=result, application=application, **plan["condition"])
        meta = assignment[row["job"]]
        tasks.setdefault(meta["id"], {})[meta["arm"]] = row
        rows.append(row)
    summary = cohort.score(suite, assignment.values(), rows)
    matched = [arms for arms in tasks.values() if all(arms.get(a, {}).get("success") is not None for a in ARMS)]
    triples = {"n": len(matched), "missing": len(assignment) // len(ARMS) - len(matched)}
    triples["success"] = {a: sum(t[a]["success"] for t in matched) for a in ARMS}
    for field in ("corrections", "reworks"):
        known = [t for t in matched if all(t[a][field] is not None for a in ARMS)]
        triples[field] = dict(n=len(known), **{a: sum(t[a][field] for t in known) if known else None for a in ARMS})
    if "memoryRevisions" in plan["condition"]:
        summary["gain51"] = gain_report(assignment, rows, plan, reviews, decisions)
    return dict(summary, triples=triples, delivery=delivery_effects(assignment, rows))


def score(suite, cases, verdicts, root):
    plan, mapping, _ = authorized(suite, cases, root)
    return with_scores(suite, mapping, plan, read_lines(root / "receipts.jsonl"), verdicts)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("step", choices=("prepare", "blind", "score"))
    parser.add_argument("suite", choices=QUOTAS)
    parser.add_argument("cases", type=Path)
    parser.add_argument("root", type=Path)
    parser.add_argument("file", type=Path)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    source = read_lines(args.cases)
    if args.step == "prepare":
        report = prepare(args.suite, source, json.loads(args.file.read_text()), args.root)
    elif args.step == "blind":
        if not args.out:
            parser.error("blind requires --out")
        report = blind(args.suite, source, read_lines(args.file), args.root, args.out)
    else:
        report = score(args.suite, source, read_lines(args.file), args.root)
    print(json.dumps(report))
