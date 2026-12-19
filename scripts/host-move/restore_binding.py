"""Verify the target's approved request and sanitized restore evidence before accepting VERIFY."""
import json
import time

import outbox_proof
import drain_proof
import cron_proof
import cron_window_proof
from handoff_policy import sha
from checkout import check_batch
from machine_identity import DOMAIN
from proofs import signed
from snapshot import canonical, check, digest, private_dir, read_metadata, validate_context
from target_profile import baseline


def restore_binding(directory, authority, config, plan, seal):
    # These are operator-supplied, protected readbacks. The target's signature
    # over the resulting digest is separately required by the registry.
    private_dir(directory)
    raw = read_metadata(directory / "request")
    issuer = config["pins"]["authority"]
    signed(raw, read_metadata(directory / "signature"), authority, issuer)
    spec = json.loads(raw)
    check(canonical(spec) + b"\n" == raw and spec["domain"] == DOMAIN
          and spec["authority"] == issuer and spec["publisher"] != issuer
          and type(spec["expires"]) is int and time.time() < spec["expires"],
          "invalid restore scope")
    rehearsal = config["edition"] == "commercial-drill"
    check(spec["edition"] == ("commercial" if rehearsal else "selfhost")
          and spec["mode"] == ("rehearsal" if rehearsal else "standby"),
          "wrong restore mode")
    ctx = json.loads(read_metadata(directory / "context"))
    validate_context(ctx)
    b = baseline(read_metadata(directory / "baseline"))
    target = spec["identity"]["target"]
    check(target == ctx["target"] == plan["target"]
          and spec["source"] == plan["source"] and spec["release"] == plan["release"]
          and spec["kitSha256"] == plan["kitSha256"] and sha(spec["installation"])
          and spec["planSha256"] == digest(canonical(plan))
          and spec["contextSha256"] == digest(canonical(ctx))
          and spec["baselineSha256"] == digest(canonical(b))
          and b["checkpoint"] == seal["checkpoint"]
          and all(spec[k] == v for k, v in seal.items())
          and all(spec[k] == ctx[k] for k in ("edition", "checkpoint", "source", "release",
                                                "planSha256", "fenceSha256")), "mixed restore point")
    record = json.loads(read_metadata(directory / "state.json"))
    check(record["job"] == digest(raw) and record["phase"] == "restored"
          and record["canCutover"] is False and record["manifestSha256"] == seal["manifestSha256"],
          "wrong target record")
    evidence = record["rehearsal"]
    cron_proof.validate(ctx, spec, evidence)
    cron_window_proof.validate(ctx, spec, evidence, plan)
    drain_proof.validate(evidence, require_clear=True)
    outbox_proof.validate(ctx, spec.get("outbox"), evidence.get("outbox"), require_clear=True)
    check(evidence["network"] == "loopback-only" and evidence["externalWrites"] == "disabled"
          and evidence["rosterSha256"] == digest(canonical(ctx["uids"]))
          and canonical(evidence["scope"]) == canonical(b["scope"])
          and canonical(evidence["rows"]) == canonical(b["rows"])
          and evidence["contentSha256"] == b["contentSha256"]
          and evidence["dataSha256"] == b["dataSha256"]
          and sha(evidence["cold"]["digest"]) and type(evidence["cold"]["unique"]) is int
          and evidence["cold"]["unique"] >= 0, "unverified recovery readback")
    return digest(canonical({"domain": "oc-v5-verified-restore/v1", "requestSha256": digest(raw),
                             "stateSha256": digest(canonical(record))}))


def checked_restore(directory, authority, config, plan, seal, intent):
    restore = restore_binding(directory, authority, config, plan, seal)
    batch = check_batch(directory, authority, config["pins"]["authority"], intent)
    return digest(canonical({"domain": "oc-v5-restore-checkout/v1",
                             "restoreSha256": restore, "batchSha256": batch}))
