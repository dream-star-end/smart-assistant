"""Matched multimodal replay. Local trusted adapters only, never executes user code."""
import argparse
from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import time

from bench import ARMS, digest, read_lines, unique, write
from media52_cases import STRATA
from media52_score import effects, measurement

SUITES = ("synthetic", "personal", "commercial", "public")
EXTENSIONS = {"png", "jpg", "jpeg", "wav", "mp3", "ogg", "m4a", "mov", "mp4", "pdf", "pptx", "xlsx", "docx"}


def file_bytes(root, asset):
    name = asset["file"]
    path = root / name
    if (path.parent != root or path.name != name or path.is_symlink() or not path.is_file()
            or path.suffix[1:].lower() not in EXTENSIONS or asset["allowed"] is not True):
        raise ValueError("nonlocal, unavailable or unauthorized asset")
    data = path.read_bytes()
    if not data or sha256(data).hexdigest() != asset["sha256"]:
        raise ValueError("asset changed or empty")
    return data


def valid_text(value):
    return isinstance(value, str) and bool(value.strip())


def cases_for(suite, source):
    cases = unique(read_lines(source / "cases.jsonl"), "id")
    if not cases or suite not in SUITES:
        raise ValueError("empty or unknown suite")
    if suite == "synthetic" and Counter(c["scenario"] for c in cases.values()) != STRATA:
        raise ValueError("frozen synthetic strata incomplete")
    seen, now = set(), time.time()
    for case in cases.values():
        if (case["suite"] != suite or case["split"] != "test" or case["scenario"] not in STRATA
                or case["reconstructed"] is not True or type(case["expires"]) is not int or case["expires"] <= now
                or type(case["at"]) is not int or not 0 < case["at"] <= now
                or not all(valid_text(case[k]) for k in ("group", "query", "grant", "criteria"))):
            raise ValueError("check cohort, reconstruction, test split, timing and authorization")
        if suite == "public" and not all(valid_text(case[k]) for k in ("license", "upstreamRevision")):
            raise ValueError("public dataset requires license and revision")
        unique(case["history"] + case["current"], "id")
        docs = unique(case["history"], "id")
        for d in [*docs.values(), *case["current"]]:
            file_bytes(source, d)
        if any(type(d["at"]) is not int or not 0 < d["at"] < case["at"] or not valid_text(d["text"])
               for d in docs.values()):
            raise ValueError("future or empty historical evidence")
        if case["target"] == "required":
            if case["expected"] not in docs or not valid_locator(case["locator"]):
                raise ValueError("missing historical source or locator")
        elif case["target"] != "abstain" or case["expected"] is not None or case["locator"] is not None:
            raise ValueError("unknown target or invalid negative control")
        identity = digest([case["query"], sorted(d["sha256"] for d in case["current"]),
                           sorted((d["sha256"], d["text"]) for d in docs.values())])
        if identity in seen:
            raise ValueError("duplicate task")
        seen.add(identity)
    return cases


def valid_locator(s):
    if not valid_text(s):
        return False
    segment = re.fullmatch(r"ms:(\d+)-(\d+)", s)
    return bool(s == "full" or re.fullmatch(r"page:[1-9]\d*", s) or segment and int(segment[1]) < int(segment[2]))


def request(job, arm, condition, case):
    def visible(d):
        return {**{k: d[k] for k in ("id", "sha256", "text", "at") if k in d},
                "file": d["sha256"] + Path(d["file"]).suffix.lower()}
    history = [] if arm == "off" else [visible(d) for d in sorted(case["history"], key=lambda d: d["at"])]
    return dict(job=job, arm=arm, condition=condition,
                input=dict(query=case["query"], at=case["at"], history=history,
                           current=[visible(d) for d in case["current"]]))


def prepare(suite, source, root, condition):
    cases = cases_for(suite, source)
    versions = condition["memoryRevisions"]
    if (set(condition) != {"model", "settings", "tools", "budget", "memoryRevisions"}
            or not all(valid_text(condition[k]) for k in ("model", "settings", "tools"))
            or type(condition["budget"]) is not int or condition["budget"] < 1
            or set(versions) != set(ARMS) or not all(map(valid_text, versions.values()))
            or len(set(versions.values())) != len(ARMS)):
        raise ValueError("freeze three distinct revisions, model, settings, tools and budget")
    jobs = [(key, arm) for key in cases for arm in ARMS]
    secrets.SystemRandom().shuffle(jobs)
    root.mkdir(mode=0o700, parents=True, exist_ok=False)
    mapping = {}
    for key, arm in jobs:
        job = secrets.token_hex(16)
        task = cases[key]
        item = request(job, arm, condition, task)
        sandbox = root / "runs" / job
        sandbox.mkdir(mode=0o700, parents=True)
        for record in [*task["current"], *(task["history"] if arm != "off" else [])]:
            name = record["sha256"] + Path(record["file"]).suffix.lower()
            if not (sandbox / name).exists():
                with (sandbox / name).open("xb") as output:
                    output.write(file_bytes(source, record))
        with (sandbox / "request.json").open("x") as f:
            write(f, item)
        mapping[job] = dict(key=key, arm=arm, binding=digest(item))
    with (root / "plan.json").open("x") as f:
        write(f, dict(suite=suite, snapshot=digest(cases), condition=condition, mapping=mapping))
    return dict(suite=suite, tasks=len(cases), jobs=len(mapping), snapshot=digest(cases))


def authorized(suite, source, root):
    cases = cases_for(suite, source)
    plan = json.loads((root / "plan.json").read_text())
    mapping = plan["mapping"]
    if (suite != plan["suite"] or plan["snapshot"] != digest(cases) or len(mapping) != len(cases) * len(ARMS)
            or {(r["key"], r["arm"]) for r in mapping.values()} != {(k, a) for k in cases for a in ARMS}):
        raise ValueError("scope, authorization or assignment changed")
    for job, row in mapping.items():
        if not re.fullmatch("[0-9a-f]{32}", job):
            raise ValueError("bad assignment")
        item = request(job, row["arm"], plan["condition"], cases[row["key"]])
        path = root / "runs" / job
        files = item["input"]["history"] + item["input"]["current"]
        if (path.is_symlink() or (path / "request.json").is_symlink()
                or {p.name for p in path.iterdir()} != {"request.json", *(a["file"] for a in files)}
                or digest(json.loads((path / "request.json").read_text())) != row["binding"]
                or digest(item) != row["binding"]):
            raise ValueError("isolated execution inputs differ")
        for asset in files:
            file_bytes(path, dict(asset, allowed=True))
    return plan, cases


def replay(suite, source, root, execute):
    """execute(job_dir) is a trusted scheduler callback; return a receipt or None (unobserved)."""
    plan, cases = authorized(suite, source, root)
    for job, job_info in plan["mapping"].items():
        if cases[job_info["key"]]["expires"] <= time.time():
            raise ValueError("grant expired during replay")
        result = execute(root / "runs" / job)
        if result is not None:
            if result["job"] != job or result["binding"] != job_info["binding"]:
                raise ValueError("execution mismatch")
            yield result


def blind(suite, source, root, results, out):
    plan, cases = authorized(suite, source, root)
    receipts, reviews = [], []
    for job, row in unique(results, "job").items():
        info = plan["mapping"].get(job)
        if (not info or row["binding"] != info["binding"]
                or row["revision"] != plan["condition"]["memoryRevisions"][info["arm"]]):
            raise ValueError("unknown job or execution mismatch")
        case = cases[info["key"]]
        measurement(case, row, info["arm"], None)
        review = secrets.token_hex(16)
        reviews.append(dict(review=review, query=case["query"], criteria=case["criteria"], firstAnswer=row["firstAnswer"]))
        receipts.append(dict(review=review, result=row))
    secrets.SystemRandom().shuffle(reviews)
    with open(out, "x", opener=lambda p, flags: os.open(p, flags, 0o600)) as f:
        for review in reviews:
            write(f, review)
    with (root / "receipts.json").open("x") as f:
        write(f, dict(plan=digest(plan), receipts=receipts))
    return dict(receipts=len(receipts), missing=len(plan["mapping"]) - len(receipts))


def score(suite, source, root, verdicts):
    plan, cases = authorized(suite, source, root)
    db = json.loads((root / "receipts.json").read_text())
    if db["plan"] != digest(plan):
        raise ValueError("plan changed after blinding")
    return effects(plan, cases, db["receipts"], verdicts)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("step", choices=["prepare", "blind", "score"])
    parser.add_argument("suite", choices=SUITES)
    for arg in ("source", "root", "file"):
        parser.add_argument(arg, type=Path)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    common = (args.suite, args.source, args.root)
    if args.step == "prepare":
        result = prepare(*common, json.loads(args.file.read_text()))
    elif args.step == "blind":
        if not args.out:
            parser.error("blind requires --out")
        result = blind(*common, read_lines(args.file), args.out)
    else:
        result = score(*common, read_lines(args.file))
    print(json.dumps(result, ensure_ascii=False))
