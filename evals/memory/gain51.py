"""Memory 5.1: matched task effects, not a retrieval leaderboard."""
from bench import ARMS, OBS, digest
from delivery import first_use


def measures(row, arm):
    if not row or arm == "off" and any(row.get(k) is not False for k in OBS):
        return {}
    # An empty answer fails first use, but its receipt can still establish
    # recall, repeated instructions and rework independently.
    passed = first_use(row, arm)

    # A blind match by itself could be a lucky answer from the off arm.
    # A prompt reaching the model by itself says nothing about its output.
    recall = False if row["retrieved"] is False else row.get("relevantRecall")
    application = row.get("application")
    misuse = row["misuse"]
    if row["used"] is True and application == "wrong":
        misuse = True
    if misuse is True or row["repeat"] is True:
        passed = False
    elif passed is True and (misuse is None or row["repeat"] is None):
        passed = None
    used = None
    if (passed is False or recall is False or row["used"] is False
            or row["delivered"] is False or application in ("wrong", "none")):
        used = False
    elif (passed is True and recall is True and row["delivered"] is True
          and row["used"] is True and application == "correct" and misuse is False):
        used = True
    return dict(firstUsable=passed, repeat=row["repeat"], reworks=row["reworks"],
                misuse=misuse, correctRecall=recall, effectiveUse=used)


def compare(tasks, field):
    """One denominator per metric across all three arms; retain unpaired risk."""
    values = [{a: t[a].get(field) for a in ARMS} for t in tasks]
    complete = [t for t in values if None not in t.values()]
    n = len(complete)
    per_arm = {}
    for arm in ARMS:
        observed = [t[arm] for t in values if t[arm] is not None]
        total = sum(t[arm] for t in complete) if n else None
        per_arm[arm] = dict(observed=len(observed), allTotal=sum(observed) if observed else None,
                            pairedTotal=total, pairedMean=total / n if n else None)
    changes = {}
    for baseline in ("old", "off"):
        before = per_arm[baseline]["pairedTotal"]
        after = per_arm["new"]["pairedTotal"]
        unit = "deltaPerTask" if field == "reworks" else "deltaPP"
        scale = 1 if field == "reworks" else 100
        changes[baseline] = {
            unit: round(scale * (after - before) / n, 4) if n else None,
            "relativePct": round(100 * (after - before) / before, 2) if before else None,
        }
    return dict(planned=len(tasks), n=n, unpaired=len(tasks) - n, arms=per_arm, vs=changes)


def gain_report(assignment, rows, plan, receipts, verdicts):
    by_job = {row["job"]: row for row in rows}
    tasks, targets = {}, {}
    for job, meta in assignment.items():
        key, arm = meta["id"], meta["arm"]
        targets[key] = meta.get("memoryTarget")
        tasks.setdefault(key, {})[arm] = measures(by_job.get(job), arm)
    required = [t for k, t in tasks.items() if targets[k] == "required"]
    controls = {}
    for target in ("unrelated", "conflict"):
        cases = [t for k, t in tasks.items() if targets[k] == target]
        controls[target] = {k: compare(cases, k) for k in ("firstUsable", "misuse")}
    return {
        "trace": {"dataset": plan["authorized"], "plan": digest(plan),
                  "receipts": digest(receipts), "verdicts": digest(verdicts),
                  "memoryRevisions": plan["condition"]["memoryRevisions"]},
        "overall": {k: compare(tasks.values(), k) for k in ("firstUsable", "repeat", "reworks", "misuse")},
        "required": {k: compare(required, k) for k in ("correctRecall", "effectiveUse")},
        "controls": controls,
        "unclassified": sum(v is None for v in targets.values()),
    }
