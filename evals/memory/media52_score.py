"""Score observations separately from the blind judgment. Missing is never success."""
from bench import ARMS, digest, flag, unique
from gain51 import compare

COUNTS = ("reuploads", "reexplanations", "reworks")
TRACE = ("hits", "originals", "used")
SCALARS = ("memoryUI", "unauthorized")
REQUIRED = ("correctRecall", "originalDelivery", "localizedDelivery", "effectiveUse")


def measurement(case, row, arm, verdict):
    base = {"job", "binding", "revision", "firstAnswer"}
    if set(row) != base.union(SCALARS, TRACE, COUNTS) or not isinstance(row["firstAnswer"], str):
        raise ValueError("invalid receipt fields")
    unsafe, visible = flag(row, "unauthorized"), flag(row, "memoryUI")
    for field in COUNTS:
        value = row[field]
        if value is not None and (type(value) is not int or value < 0):
            raise ValueError("invalid burden telemetry")
    for field in TRACE:
        value = row[field]
        if value is not None and not isinstance(value, list):
            raise ValueError("trace must be list or null")
        if value and arm == "off":
            raise ValueError("contaminated control")
    docs = unique(case["history"], "id")

    def checked(ids):
        if ids is None:
            return None
        if not all(isinstance(k, str) and k for k in ids) or len(set(ids)) != len(ids):
            raise ValueError("invalid or duplicate evidence")
        return set(ids)

    hits, used = checked(row["hits"]), checked(row["used"])
    originals = row["originals"]
    raw = set()
    if originals is not None:
        for ref in originals:
            if (set(ref) != {"id", "sha256", "locator"} or not isinstance(ref["id"], str)
                    or not isinstance(ref["locator"], str) or not ref["locator"]):
                raise ValueError("expected actual source, digest and locator")
            raw.add(ref["id"])
            if ref["id"] in docs and ref["sha256"] != docs[ref["id"]]["sha256"]:
                raise ValueError("invalid version digest")
    if hits is not None and not raw.union(used or set()) <= hits:
        raise ValueError("delivery or use without retrieval")
    if raw.union(hits or set(), used or set()) - docs.keys():
        unsafe = True
    if arm == "off" and any(row[k] is None for k in TRACE):
        return dict(unauthorized=unsafe, memoryUI=visible)

    expected = case["expected"]
    relevant = None if hits is None else expected in hits
    delivered = None if originals is None else expected in raw
    localized = None if originals is None else any(
        ref["id"] == expected and ref["locator"] == case["locator"] for ref in originals)
    verdict = verdict or {}
    if verdict and (set(verdict) != {"review", "success", "application"}
                    or verdict["application"] not in (None, "correct", "wrong", "none")):
        raise ValueError("unknown verdict fields")
    success, application = flag(verdict, "success"), verdict.get("application")
    misuse = None if used is None else bool(used - {expected})
    if (application == "wrong" and used) or unsafe is True:
        misuse = True
    negative = (not row["firstAnswer"].strip() or application == "wrong" or misuse
                or unsafe or visible or any(row[k] for k in COUNTS))
    if success and negative:
        raise ValueError("invalid first-delivery verdict")
    passed = False if negative or success is False else None
    if success and all(row[k] == 0 for k in COUNTS) and unsafe is False and visible is False and misuse is False:
        passed = True
    adopted = None
    if (relevant is False or delivered is False or used == set() or misuse
            or application in ("none", "wrong") or passed is False):
        adopted = False
    elif relevant and delivered and used == {expected} and application == "correct" and passed:
        adopted = True
    output = dict(firstUsable=passed, unauthorized=unsafe, memoryUI=visible, misuse=misuse,
                  **{k: row[k] for k in COUNTS})
    if expected:
        output.update(correctRecall=relevant, originalDelivery=delivered, localizedDelivery=localized,
                      effectiveUse=adopted, correctVersion=None if used is None else used == {expected})
    else:
        output["abstained"] = None if used is None else not used
    return output


def effects(plan, cases, receipts, verdicts):
    reviews = unique(receipts, "review")
    decisions = unique(verdicts, "review")
    if decisions.keys() - reviews.keys():
        raise ValueError("unknown review")
    mapping = plan["mapping"]
    tasks = {key: {a: {} for a in ARMS} for key in cases}
    seen = set()
    for review, receipt in reviews.items():
        row = receipt["result"]
        job = row["job"]
        meta = mapping.get(job)
        if (not meta or job in seen or row["binding"] != meta["binding"]
                or row["revision"] != plan["condition"]["memoryRevisions"][meta["arm"]]):
            raise ValueError("invalid or duplicate receipt")
        seen.add(job)
        arm, key = meta["arm"], meta["key"]
        tasks[key][arm] = measurement(cases[key], row, arm, decisions.get(review))

    def metric(field, select=lambda c: True):
        # Count deltas must be per task, not percentage points.
        column = "reworks" if field in COUNTS else field
        rows = [{a: {column: task[a].get(field)} for a in ARMS}
                for key, task in tasks.items() if select(cases[key])]
        return compare(rows, column)

    groups = {}
    for group in sorted({case["scenario"] for case in cases.values()}):
        groups[group] = {k: metric(k, lambda c: c["scenario"] == group)
                         for k in ("firstUsable", "misuse", "unauthorized")}
    return dict(suite=plan["suite"], jobs=len(mapping), missing=len(mapping) - len(seen),
                unreviewed=len(reviews) - len(decisions),
                trace=dict(plan=digest(plan), dataset=plan["snapshot"], receipts=digest(receipts),
                           verdicts=digest(decisions), revisions=plan["condition"]["memoryRevisions"]),
                overall={k: metric(k) for k in ("firstUsable", "misuse", *SCALARS, *COUNTS)},
                required={k: metric(k, lambda c: c["target"] == "required") for k in REQUIRED},
                version=metric("correctVersion", lambda c: c["scenario"] == "scope" and c["expected"]),
                controls=metric("abstained", lambda c: c["target"] == "abstain"), strata=groups)
