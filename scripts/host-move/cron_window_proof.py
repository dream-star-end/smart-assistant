"""Portable verifier. No Node, YAML parser or scheduler on the receiving machine."""
import json
import re

from outbox_proof import strict_json
from proofs import key_bytes, signed_der
from snapshot import canonical, check, digest, read_metadata

DOMAIN = "oc-v5-schedule-window/v1"
OUTCOMES = ("delivered", "missing", "terminalFailure", "unconfirmed", "conflicts", "watermarkOnly")
FIELDS = (*OUTCOMES, "owners", "definitions", "seedUnknown", "enabled", "disabled",
          "due", "catchup", "resumeCandidate")


def validate_policy(policy, ctx):
    check(isinstance(policy, list) and 0 < len(policy) == len(ctx["uids"]) <= 2048,
          "incomplete scheduler profiles")
    for owner, uid in zip(policy, ctx["uids"]):
        check(isinstance(owner, dict) and set(owner) == {"uid","timeZone","catchupMinutes","seedDefaults"}
              and type(owner["uid"]) is int and owner["uid"] == uid
              and type(owner["seedDefaults"]) is bool and type(owner["catchupMinutes"]) is int
              and 0 <= owner["catchupMinutes"] <= 1440
              and isinstance(owner["timeZone"],str) and len(owner["timeZone"]) <= 96
              and re.fullmatch(r"(?:UTC|[A-Za-z_]+(?:/[A-Za-z0-9_+-]+)+)",owner["timeZone"]),
              "invalid or unbound scheduler profile")
    return digest(canonical(policy))


def bounds(plan, ctx):
    check(isinstance(plan, dict)
          and set(plan) == {"instance","edition","epoch","source","target","release",
                            "scopeSha256","kitSha256","job","windowStart","windowEnd"}
          and type(plan["epoch"]) is int and 0 < plan["epoch"] < 2**62
          and all(isinstance(plan[key], str) and re.fullmatch("[0-9a-f]{64}", plan[key])
                  for key in ("instance","job","source","target","scopeSha256","kitSha256"))
          and re.fullmatch("[0-9a-f]{40}", plan["release"])
          and digest(canonical(plan)) == ctx["planSha256"]
          and all(plan[key] == ctx[key] for key in ("source", "target", "release"))
          and plan["edition"] == ("selfhost" if ctx["edition"] == "selfhost" else "commercial-drill"),
          "wrong timer plan")
    start, end = plan["windowStart"], plan["windowEnd"]
    check(type(start) is int and type(end) is int and 946684800 <= start < end < 4102444800
          and end-start <= 86400, "invalid scheduler window")
    return start, end


def report(plan, ctx, manifest, cron, policy, decisions, counts):
    bounds(plan, ctx)
    check(all(isinstance(x, str) and re.fullmatch("[0-9a-f]{64}", x)
              for x in (manifest, policy, decisions)), "bad scheduler digest")
    check(isinstance(counts, dict) and set(counts) == set(FIELDS)
          and all(type(v) is int and 0 <= v <= 2_000_000 for v in counts.values()),
          "invalid timer report")
    n = counts
    check(n["owners"] == len(ctx["uids"]) and n["definitions"] == cron["counts"]["definitions"]
          and n["definitions"] + n["seedUnknown"] <= n["owners"]
          and n["due"] == sum(n[k] for k in OUTCOMES)
          and n["enabled"]+n["disabled"] <= n["definitions"]*512
          and max(n["catchup"], n["resumeCandidate"]) <= min(n["due"], n["enabled"])
          and n["due"] <= n["enabled"]*1442, "inconsistent timer report")
    clear = (cron["durableClear"] is True and n["seedUnknown"] == 0
             and n["due"] == n["delivered"] and n["resumeCandidate"] == 0)
    return {"domain": DOMAIN, "plan": plan, "contextSha256": digest(canonical(ctx)),
            "manifestSha256": manifest, "ledgerSha256": cron["binding"],
            "policySha256": policy, "decisionsSha256": decisions, "counts": counts,
            "accounted": clear, "canCutover": False}


def checked(body, ctx, manifest, cron):
    check(isinstance(body, dict), "missing window evidence")
    expected = report(body.get("plan"), ctx, manifest, cron, body.get("policySha256"),
                      body.get("decisionsSha256"), body.get("counts"))
    check(canonical(body) == canonical(expected), "window evidence drift")
    return expected


def attachment(args, ctx, manifest, cron, publisher):
    path = getattr(args, "cron_window", None)
    sig = getattr(args, "cron_signature", None)
    policy = getattr(args, "cron_policy", None)
    if path is None and sig is None and policy is None:
        return {}
    check(path is not None and sig is not None and policy is not None, "incomplete window evidence")
    for item in (path, sig, policy):
        check(not item.resolve().is_relative_to(args.bundle)
              and not item.resolve().is_relative_to(args.root), "untrusted window evidence location")
    raw = read_metadata(path)
    signature, der = read_metadata(sig), key_bytes(args.publisher)
    signed_der(raw, signature, der, publisher)
    body = checked(json.loads(raw), ctx, manifest, cron)
    check(raw == canonical(body)+b"\n", "noncanonical window evidence")
    check(validate_policy(strict_json(read_metadata(policy)), ctx) == body["policySha256"],
          "target scheduler profile differs from source")
    # This object enters the independent authority's exact signed request.
    return {"cronWindow": body, "cronWindowKey": der.hex(), "cronWindowSig": signature.hex()}


def validate(ctx, request, evidence, plan=None):
    # Both callers first validate the approved transfer, context and cron ledger.
    cron = request["cron"]
    check("cronWindow" in request, "scheduler window evidence required")
    body = checked(request["cronWindow"], ctx, request["manifestSha256"], cron)
    check(body["plan"]["kitSha256"] == request.get("kitSha256"), "wrong window runtime")
    key, sig = request.get("cronWindowKey"), request.get("cronWindowSig")
    check(isinstance(key, str) and re.fullmatch("[0-9a-f]{88}", key)
          and isinstance(sig, str) and re.fullmatch("[0-9a-f]{128}", sig),
          "invalid timer certificate")
    signed_der(canonical(body)+b"\n", bytes.fromhex(sig), bytes.fromhex(key), request["publisher"])
    check(canonical(body) == canonical(evidence.get("cronWindow"))
          and (plan is None or canonical(body["plan"]) == canonical(plan)),
          "wrong timer window readback")
    check(body["accounted"], "unresolved timer window; no replay")
