"""Read only the frozen Cursor API settlement outbox. Never settle, replay or unlink."""
import json
import os
import re
import stat

from snapshot import Refused, canonical, check, digest

DOMAIN = "oc-v5-cursor-outbox/v1"
NAME = "cursor-external-api-outbox"
DISABLED = "cursor-external-api-disabled.json"
MAX_FILE = 64 * 1024
MAX_TOTAL = 16 << 20
MAX_COUNT = 4096
COUNTERS = ("intent", "ready", "matched", "conflict")
CODES = {k[0]: k for k in COUNTERS}
ATTRS = ("sessionId", "turnKey", "parentTurnKey", "parentSessionId", "delegateAgentId")
TOKENS = ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")


def strict_json(raw):
    def obj(pairs):
        record = dict(pairs)
        check(len(record) == len(pairs), "duplicate outbox field")
        return record

    def invalid(_):
        raise Refused("invalid outbox number")
    return json.loads(raw, object_pairs_hook=obj, parse_constant=invalid)


def read(path):
    st = path.lstat()
    check(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and 0 < st.st_size <= MAX_FILE,
          "unsafe settlement file")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        check(os.path.samestat(st, os.fstat(fd)), "settlement file replaced")
        raw = stream.read(MAX_FILE+1)
        check(len(raw) == st.st_size and os.fstat(fd).st_ctime_ns == st.st_ctime_ns,
              "settlement file changed")
    return raw


def project(name, obj):
    check(type(obj["schema"]) is int and obj["schema"] == 1 and obj["phase"] in ("intent", "ready")
          and name == obj["billingId"]+".json", "wrong settlement identity")
    for k in ("userId", "accountId", "apiKeyId"):
        value = obj[k]
        if k == "apiKeyId" and value is None:
            continue
        check(re.fullmatch("[1-9][0-9]{0,18}", value) and int(value) < 2**63, "invalid settlement id")
    check(all(obj[k] is None or isinstance(obj[k], str) for k in ATTRS)
          and isinstance(obj["modelId"], str) and obj["modelId"]
          and obj["basis"]["modelId"] == obj["modelId"], "incomplete settlement context")
    basis = obj["basis"]
    check(all(isinstance(basis[k], str) and basis[k] for k in
              ("displayName", "cacheReadPerMtok", "cacheWritePerMtok", "catalogMultiplier", "capturedAt"))
          and all(re.fullmatch(r"-?[0-9]+", basis[k]) for k in ("inputPerMtok", "outputPerMtok"))
          and (basis["settleSurcharge"] is None or isinstance(basis["settleSurcharge"], str)),
          "invalid settlement basis")
    # No pricing recalculation, credentials or original file body in the projection.
    request = {k: obj[k] for k in ("billingId", "phase", "userId", "accountId", "apiKeyId", "modelId", *ATTRS)}
    if obj["phase"] == "intent":
        check("plan" not in obj and "usage" not in obj, "ambiguous settlement intent")
        return request
    plan, usage = obj["plan"], obj["usage"]
    check(isinstance(plan["snapshotJson"], str) and isinstance(strict_json(plan["snapshotJson"]), dict)
          and re.fullmatch(r"0|[1-9][0-9]{0,18}", plan["costCredits"])
          and int(plan["costCredits"]) < 2**63 and plan["settleStatus"] in ("success", "error")
          and (plan["settleStatus"] == "success" or plan["costCredits"] == "0")
          and obj["engineStatus"] in ("success", "error", "unavailable")
          and all(type(usage[k]) is int and 0 <= usage[k] < 2**53 for k in TOKENS),
          "invalid sealed settlement")
    return dict(request, cost=plan["costCredits"], status=plan["settleStatus"],
                snapshot=plan["snapshotJson"], tokens=[usage[k] for k in TOKENS],
                mode="delegate" if any(obj[k] for k in ATTRS[2:]) else "chat")


def inventory(ctx, enabled, entries):
    return {"domain": DOMAIN, "enabled": enabled, "files": len(entries),
            "sha256": digest(canonical([DOMAIN, ctx["edition"], ctx["checkpoint"], enabled, entries]))}


def inspect(payload, ctx):
    """Only on a verified private immutable payload, never on the live directory."""
    folder = payload/"host"/NAME
    disabled = payload/"handoff"/DISABLED
    try:
        if os.path.lexists(disabled):
            expected = {"domain": DOMAIN, "edition": "commercial", "checkpoint": ctx["checkpoint"],
                        "enabled": False}
            check(ctx["edition"] == "commercial" and not os.path.lexists(folder)
                  and canonical(strict_json(read(disabled))) == canonical(expected),
                  "ambiguous or unauthorized disabled outbox")
            return inventory(ctx, False, []), []
        check(folder.resolve(strict=True) == folder and stat.S_ISDIR(folder.lstat().st_mode),
              "frozen outbox directory required")
        start = folder.stat()
        names = []
        for p in folder.iterdir():
            check(len(names) < MAX_COUNT and re.fullmatch(r"[a-f0-9]{32}\.json", p.name),
                  "unknown or excess settlement files")
            names.append(p.name)
        total, entries, requests = 0, [], []
        for name in sorted(names):
            raw = read(folder/name)
            total += len(raw)
            check(total <= MAX_TOTAL, "oversize settlement inventory")
            requests.append(project(name, strict_json(raw)))
            entries.append([name, digest(raw)])
        check(os.path.samestat(start, folder.stat()) and start.st_ctime_ns == folder.stat().st_ctime_ns,
              "settlement inventory drift")
        return inventory(ctx, True, entries), requests
    except Refused:
        raise
    except (OSError, ValueError, KeyError, TypeError, RecursionError, RuntimeError):
        raise Refused("missing or unreadable settlement evidence") from None


def result(scope, outcomes):
    check(isinstance(outcomes, list) and len(outcomes) == scope["files"]
          and all(k in COUNTERS for k in outcomes),
          "incomplete settlement readback")
    return {"inventory": scope, "counts": {k: outcomes.count(k) for k in COUNTERS},
            "ordered": "".join(k[0] for k in outcomes),
            "resultSha256": digest(canonical([scope, outcomes])), "clear": not outcomes}


def validate(ctx, scope, evidence, *, require_clear=False):
    check(isinstance(scope, dict) and isinstance(evidence, dict), "missing settlement evidence")
    enabled = scope.get("enabled")
    check(type(enabled) is bool and (enabled or ctx["edition"] == "commercial"),
          "wrong settlement profile")
    if require_clear or scope.get("files") == 0:
        empty = inventory(ctx, enabled, [])
        check(canonical(scope) == canonical(empty) and canonical(evidence) == canonical(result(empty, [])),
              "unresolved settlement files; activation inhibited")
        return
    codes = evidence.get("ordered")
    check(enabled and isinstance(codes, str) and 0 < len(codes) <= MAX_COUNT
          and all(c in CODES for c in codes) and type(scope.get("files")) is int
          and canonical(evidence) == canonical(result(scope, [CODES[c] for c in codes])),
          "settlement report drift")
