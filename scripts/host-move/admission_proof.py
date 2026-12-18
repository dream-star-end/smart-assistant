"""Bind an independent fresh checkout to the exact durable target admission."""
import json
from rebind import confirmed, load_approved
from restore_binding import checked_restore
from snapshot import canonical, check, digest, read_metadata


def semantic(batch):
    # Renewal can change the verify challenge/expiry, but not even one
    # physical root, host, owner, checkpoint, epoch, or restored state.
    users = {uid: {k: v for k, v in row.items() if k != "credentialSha256"}
             for uid, row in batch["users"].items()}
    return {**{k: v for k, v in batch.items() if k not in ("intentSha256", "expires", "users")},
            "users": users}


def admitted_restore(directory, authority, config, plan, seal, intent, *, packet=False):
    fresh = checked_restore(directory, authority, config, plan, seal, intent)
    issuer = config["pins"]["authority"]
    batch = load_approved(directory / "volumes.json", directory / "volumes.sig", authority, issuer)
    grant = load_approved(directory / "admission.json", directory / "admission.sig", authority, issuer)
    original = batch
    if grant["batchSha256"] != digest(canonical(batch)+b"\n"):
        # A network loss can outlive the original witness TTL. Do not let an
        # old authorization grant a new handoff: require a NEW fully checked
        # checkout and read the old DB receipt without mutating anything.
        original = load_approved(directory / "consumed.json", directory / "consumed.sig",
                                 authority, issuer)
        check(canonical(semantic(original)) == canonical(semantic(batch)), "changed consumed scope")
    confirmed(grant, issuer, original)
    check(grant["contentSha256"] ==
          json.loads(read_metadata(directory / "state.json"))["rehearsal"]["contentSha256"],
          "wrong restored content proof")
    receipt = json.loads(read_metadata(directory / "pg-receipt.json"))
    expected = {"receiptSha256": digest(canonical(grant)), "consumed": True, "latest": True,
                "epoch": grant["epoch"], "users": grant["users"], "canCutover": False}
    check(canonical(receipt) == canonical(expected), "missing or stale PG admission")
    # The target independently signs this entire value as VERIFY evidence;
    # no user data, socket pathname or raw grants enter the external journal.
    verified = {"domain": "oc-v5-admitted-restore/v1", "checkout": fresh, "receipt": expected}
    return verified if packet else digest(canonical(verified))
