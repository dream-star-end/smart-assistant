"""Closed-world, instance-bound transition policy. No network calls or shell hooks."""
import re
from snapshot import check, digest, canonical

DOMAIN = "oc-v5-handoff-registry/v1"
ROLES = ("authority", "first", "second", "isolation", "edge")
PHASE = {
    "discard": ("ready", "ready"),
    "plan": ("ready", "planned"), "prepare": ("planned", "prepared"),
    "seed": ("prepared", "seeded"), "arm": ("seeded", "armed"),
    "drain": ("armed", "drained"), "fence": ("drained", "fenced"),
    "seal": ("fenced", "sealed"), "verify": ("sealed", "verified"),
    "route": ("verified", "routed"), "commit": ("routed", "committed"),
    "observe": ("committed", "ready"),
}
# Each role signs the fixed claims plus the digest of its own independent
# evidence, over one and the same intent. A backup / lab receipt is not a fence.
CLAIMS = {
    "discard": {"authority": ["abandon-unapproved-plan"]},
    "plan": {"authority": ["scope-reviewed", "window-approved", "target-authorized"]},
    "prepare": {"target": ["standby-inhibited", "runtime-ready"],
                "isolation": ["no-target-egress", "recovery-package-readable"]},
    "seed": {"target": ["full-rehearsal-passed", "preseed-verified"],
             "source": ["assets-accounted", "time-budget-valid"]},
    "arm": {"source": ["release-lock", "backup-lock", "scope-unchanged"],
            "target": ["identity-unchanged", "startup-guard-active"],
            "isolation": ["source-start-guard", "target-start-guard"]},
    "drain": {"edge": ["maintenance", "events-buffered"],
              "source": ["ingress-closed", "tasks-accounted", "no-unsettled-writes"]},
    "fence": {"source": ["db-writes-revoked", "volume-writes-disabled", "schedulers-stopped"],
              "isolation": ["source-durably-isolated", "target-inhibited", "no-side-effects"]},
    "seal": {"source": ["joint-final-snapshot", "all-volumes", "db-and-external-consistency"],
             "isolation": ["source-still-isolated"]},
    "verify": {"target": ["authorized-rebind", "data-reconciled", "guard-closed", "isolated-smoke"],
               "isolation": ["both-inhibited"]},
    "route": {"edge": ["target-route-readback", "maintenance", "tls-and-identity"],
              "isolation": ["both-inhibited"]},
    "commit": {"authority": ["final-grant-approved"],
               "edge": ["target-route-readback", "maintenance"],
               "isolation": ["source-durably-isolated", "target-awaiting-grant"]},
    "observe": {"target": ["application-probes", "new-backup-readback", "scheduler-singleton"],
                "edge": ["events-reconciled", "routing-confirmed"],
                "isolation": ["old-source-inhibited"]},
    "abort": {"authority": ["return-approved"], "target": ["inhibited"],
              "edge": ["maintenance", "source-route-readback"],
              "isolation": ["target-durably-isolated", "source-inhibited-until-new-epoch"]},
    "cancel": {"authority": ["cancel-approved"], "isolation": ["target-inhibited"]},
}


def sha(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value) and value != "0"*64


def validate_config(config):
    check(set(config) == {"instance", "first", "second", "epoch", "pins", "edition"},
          "registry configuration fields")
    check(config["edition"] in ("selfhost", "commercial-drill"), "unsupported edition")
    check(type(config["epoch"]) is int and 0 < config["epoch"] < 2**62, "invalid epoch")
    pins = config["pins"]
    check(set(pins) == set(ROLES), "missing signer")
    values = [config["instance"], config["first"], config["second"], *pins.values()]
    check(all(sha(t) for t in values) and len(set(values)) == len(values), "roles must be independent")


def initial(config):
    validate_config(config)
    return {"phase": "ready", "epoch": config["epoch"], "writer": config["first"],
            "plan": None, "seal": None}


def validate_plan(config, state, plan, now):
    check(set(plan) == {"instance", "edition", "epoch", "source", "target", "release",
                        "scopeSha256", "kitSha256", "job", "windowStart", "windowEnd"}, "incomplete plan")
    check(all(plan[k] == config[k] for k in ("instance", "edition")), "wrong instance")
    check(type(plan["epoch"]) is int and plan["epoch"] == state["epoch"]
          and plan["source"] == state["writer"] and
          {plan["source"], plan["target"]} == {config["first"], config["second"]},
          "wrong writer, endpoint or epoch")
    check(sha(plan["scopeSha256"]) and sha(plan["kitSha256"]) and sha(plan["job"])
          and re.fullmatch("[a-f0-9]{40}", plan["release"]), "bad plan scope")
    start, end = plan["windowStart"], plan["windowEnd"]
    check(type(start) is int and type(end) is int and now < end and start < end
          and end - start <= 86400 and end <= now + 7*86400, "invalid plan window")


def transition(config, state, action, data, now):
    phase = state["phase"]
    check(action in CLAIMS, "unknown action")
    result = dict(state)
    plan = state["plan"]
    if action in ("cancel", "abort"):
        allowed = ("planned", "prepared", "seeded") if action == "cancel" else (
            "seeded", "armed", "drained", "fenced", "sealed", "verified", "routed")
        check(phase in allowed, "no direct return")
        result["phase"] = "ready"
    else:
        current, following = PHASE[action]
        check(phase == current, "phase conflict")
        result["phase"] = following
    if action == "plan":
        validate_plan(config, state, data, now)
        result["plan"] = data
    elif action == "seal":
        check(set(data) == {"checkpoint", "manifestSha256", "fenceSha256"}
              and all(sha(x) for x in data.values()), "invalid checkpoint")
        result["seal"] = data
    else:
        check(data == {}, "unexpected step parameters")
    if action not in ("plan", "discard", "abort", "cancel", "observe"):
        check(now < plan["windowEnd"], "approval expired")
        if action not in ("prepare", "seed"):
            check(plan["windowStart"] <= now, "outside maintenance window")
    if action in ("fence", "abort", "commit"):
        result["epoch"] += 1
        if action == "commit":
            check(state["writer"] is None and state["seal"], "unfenced activation")
            result["writer"] = plan["target"]
        else:
            result["writer"] = None if action == "fence" else plan["source"]
    if result["phase"] == "ready":
        result.update(plan=None, seal=None)
    return result


def required(config, state, action):
    plan = state["plan"]
    result = {}
    for name, claims in CLAIMS[action].items():
        if name in ("source", "target"):
            name = "first" if plan[name] == config["first"] else "second"
        result[name] = claims
    if config["edition"] == "commercial-drill":
        if action == "verify":
            result["authority"] = ["tenant-isolation", "ledger-and-reserves-reconciled"]
        if action == "commit":
            result["authority"] = [*result["authority"], "drill-only", "callbacks-reconciled"]
    return result


def attestation(intent, role, evidence):
    check(role in intent["claims"] and sha(evidence), "unexpected evidence")
    return {"domain": DOMAIN + "/readback", "intentSha256": digest(canonical(intent)),
            "role": role, "claims": intent["claims"][role], "evidenceSha256": evidence}
