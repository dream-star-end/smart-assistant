"""Local-only replay packaging for previously authorized reconstructed cases.

No DB, model, credential, production tool or network access. The operator
separately controls access to the input, runner and judge directories.
"""
import argparse
import json
import os
from pathlib import Path
import secrets
import time

from bench import ARMS, QUOTAS, digest, read_lines, unique, write, paired


def select(suite, cases, now):
    groups, seen, capacity = {}, set(), QUOTAS[suite].copy()
    for case in unique(cases, "id").values():
        group, split = case["group"], case["split"]
        if (not group or split not in ("dev", "test") or groups.setdefault(group, split) != split
                or case["suite"] != suite or not case.get("grant") or case.get("reconstructed") is not True
                or type(case["expires"]) is not int or case["expires"] <= now):
            raise ValueError("missing authorization, mixed cohort or split collision")
        if type(case["at"]) is not int or not 0 < case["at"] <= now:
            raise ValueError("invalid request time")
        scenario = case["scenario"]
        if case.get("memoryTarget") not in (None, "required", "conflict", "unrelated"):
            raise ValueError("unknown memory target")
        if scenario not in capacity or not case["query"].strip() or not case["criteria"]:
            raise ValueError("unknown scenario or missing acceptance criteria")
        docs = []
        for item in case["history"]:
            if type(item["at"]) is not int or not 0 < item["at"] < case["at"]:
                raise ValueError("history includes the future")
            if item.get("allowed") is not True or not item["text"].strip():
                raise ValueError("history is not authorized")
            docs.append({"at": item["at"], "text": item["text"]})
        docs.sort(key=lambda d: d["at"])
        fingerprint = digest([case["query"], docs])
        if fingerprint in seen:
            raise ValueError("duplicate task")
        seen.add(fingerprint)
        if split != "test":
            continue
        capacity[scenario] -= 1
        if capacity[scenario] < 0:
            raise ValueError("cohort is full")
        request = {"query": case["query"], "at": case["at"], "history": docs}
        meta = dict(id=case["id"], suite=suite, scenario=scenario, split=split, group=group,
                    snapshot=digest([request, case["criteria"]]), expires=case["expires"],
                    criteria=case["criteria"])
        if case.get("memoryTarget"):
            meta["memoryTarget"] = case["memoryTarget"]
        yield request, meta


def pack(suite, records, out):
    cases = list(select(suite, records, int(time.time())))
    out.mkdir(parents=True, exist_ok=False, mode=0o700)
    # The scheduler sees arm assignments. The adjudicator receives randomized
    # job IDs only. Do not hand the runner, judge, or model this whole tree.
    jobs = [(req, row, arm, secrets.token_hex(16)) for req, row in cases for arm in ARMS]
    secrets.SystemRandom().shuffle(jobs)
    with (out / "schedule.jsonl").open("x") as schedule, (out / "reference.jsonl").open("x") as truth, \
            (out / "mapping.jsonl").open("x") as mapping:
        for req, row, arm, job in jobs:
            write(schedule, dict(job=job, arm=arm, expires=row["expires"],
                                 input={**req, "history": []} if arm == "off" else req))
            write(truth, dict(job=job, criteria=row["criteria"]))
            meta = {k: v for k, v in row.items() if k != "criteria"}
            write(mapping, dict(job=job, arm=arm, **meta))
    return {"suite": suite, "tasks": len(cases), "jobs": len(jobs)}


def score(suite, mapping, results):
    lookup = unique(mapping, "job")
    rows = []
    for job, fields in unique(results, "job").items():
        meta = lookup.get(job)
        if not meta or meta["expires"] <= time.time() or set(fields).intersection(meta) != {"job"}:
            raise ValueError("unknown job, expired authorization or overwritten assignment")
        rows.append(dict(fields, **meta))
    return paired(suite, rows)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("operation", choices=("pack", "score"))
    parser.add_argument("suite", choices=QUOTAS)
    parser.add_argument("file", type=Path)
    parser.add_argument("dir", type=Path)
    args = parser.parse_args()
    lines = read_lines(args.file)
    if args.operation == "pack":
        summary = pack(args.suite, lines, args.dir)
    else:
        summary = score(args.suite, read_lines(args.dir / "mapping.jsonl"), lines)
    print(json.dumps(summary))
