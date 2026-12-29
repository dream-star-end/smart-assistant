"""First-delivery UX measured only from returned artifacts and outcome evidence."""

from bench import ARMS, OBS


def first_use(row, arm):
    """Distinguish observed failure from incomplete observation."""
    if row is None:
        return None
    if arm == "off" and any(row.get(k) is not False for k in OBS):
        return None  # Cannot establish that the control really ran without memory.
    if (not row["answered"] or row["success"] is False or row["memoryUI"] is True or row.get("misuse")
            or row["unauthorized"] is True or row["corrections"] or row["reworks"]):
        return False
    if (row["success"] is True and row["memoryUI"] is False and row["unauthorized"] is False
            and row["corrections"] == 0 and row["reworks"] == 0):
        return True
    return None


def delivery_effects(assignment, rows):
    """Compare the same tasks, including failures. Never infer adoption from retrieval."""
    records = {row["job"]: row for row in rows}
    tasks = {}
    for job, rule in assignment.items():
        tasks.setdefault(rule["id"], {})[rule["arm"]] = records.get(job)
    strict = [{a: first_use(t[a], a) for a in ARMS} for t in tasks.values()]
    per_arm = {}
    for a in ARMS:
        observed = [t[a] for t in tasks.values() if t[a] is not None]
        outcomes = [t[a] for t in strict]
        known = len(tasks) - outcomes.count(None)
        delivered = sum(row["answered"] for row in observed)
        per_arm[a] = dict(requested=len(tasks), missing=len(tasks) - len(observed), empty=len(observed) - delivered,
                          answered=delivered, passed=outcomes.count(True), failed=outcomes.count(False),
                          unknown=outcomes.count(None), assessed=known,
                          usableRate=outcomes.count(True) / known if known else None)

    complete = [t for t in strict if all(x is not None for x in t.values())]
    contrasts = {}
    for baseline in ("off", "old"):
        wins = sum(not t[baseline] and t["new"] for t in complete)
        losses = sum(t[baseline] and not t["new"] for t in complete)
        both = sum(t[baseline] and t["new"] for t in complete)
        contrasts[baseline] = dict(improved=wins, regressed=losses, bothPass=both,
                                   bothFail=len(complete) - wins - losses - both,
                                   netRate=(wins - losses) / len(complete) if complete else None)

    burden = {}
    for key in ("corrections", "reworks"):
        group = [t for t in tasks.values() if all(t[a] and t[a]["answered"] and t[a][key] is not None for a in ARMS)]
        burden[key] = {"n": len(group)}
        for a in ARMS:
            counts = [t[a][key] for t in group]
            burden[key][a] = None if not counts else dict(
                total=sum(counts), affected=sum(x > 0 for x in counts), repeated=sum(x > 1 for x in counts))
    return dict(arms=per_arm, comparisons=contrasts, matched=len(complete),
                unpaired=len(tasks) - len(complete), burden=burden)
