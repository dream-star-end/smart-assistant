"""Fresh, single-use management-plane gate. Never accepts a cached offline permit."""
import base64
import secrets
import time

from handoff_policy import DOMAIN, sha
from proofs import signed
from snapshot import canonical, check, digest

GUARD = DOMAIN + "/startup"
LIFETIME = 45


def current(journal, owner, epoch):
    state = journal.state
    check(journal.activation and state["phase"] in ("committed", "ready")
          and journal.pending is None and state["writer"] == owner
          and type(epoch) is int and state["epoch"] == epoch
          and journal.activation["target"] == owner and journal.activation["epoch"] == epoch,
          "no current target grant")
    return journal.activation


def challenge(journal, node, epoch, boot):
    activation = current(journal, node, epoch)
    check(sha(boot), "fresh boot nonce required")
    return {"domain": GUARD, "registry": journal.registry, "previous": journal.head,
            "activation": activation, "instance": journal.config["instance"],
            "edition": journal.config["edition"], "boot": boot, "nonce": secrets.token_hex(32),
            "expires": int(time.time()) + LIFETIME}


def witnesses(journal, request):
    name = "first" if request["activation"]["target"] == journal.config["first"] else "second"
    return {name: ["same-boot", "PG-admission-current", "same-volume-identities", "exclusive-local-lock"],
            "isolation": ["other-machine-inhibited", "writer-epoch-current", "startup-fence-held"],
            "authority": ["startup-reviewed", "no-unresolved-rollback"]}


def witness(request, role, claims, proof):
    check(sha(proof), "invalid guard evidence")
    return {"domain": GUARD + "/witness", "requestSha256": digest(canonical(request)),
            "role": role, "claims": claims, "evidenceSha256": proof}


def validate(journal, item, at, verify):
    request = item["challenge"]
    activation = request["activation"]
    grant = current(journal, activation["target"], activation["epoch"])
    check(set(request) == {"domain", "registry", "previous", "activation", "instance", "edition",
                          "boot", "nonce", "expires"} and request["domain"] == GUARD
          and request["registry"] == journal.registry and request["previous"] == journal.head
          and request["instance"] == journal.config["instance"]
          and request["edition"] == journal.config["edition"] and activation == grant
          and sha(request["boot"]) and request["boot"] not in journal.boots
          and sha(request["nonce"]) and type(request["expires"]) is int
          and at < request["expires"] <= at + LIFETIME, "stale or used startup challenge")
    expected = witnesses(journal, request)
    check(set(item["proofs"]) == set(expected), "missing startup witness")
    for role, claims in expected.items():
        row = item["proofs"][role]
        check(set(row) == {"signature", "evidenceSha256"}, "invalid startup witness")
        body = witness(request, role, claims, row["evidenceSha256"])
        if verify:
            signed(canonical(body), base64.b64decode(row["signature"], validate=True),
                   journal.keys / (role + ".pub"), journal.config["pins"][role])


def consume(journal, request, proofs):
    # The caller holds BEGIN IMMEDIATE and audits the endorsement chain.
    # Do not return a replayable token. The live decision is one-shot: lost
    # reply means inhibit and require a different boot + fresh witnesses.
    item = {"challenge": request, "proofs": proofs}
    validate(journal, item, int(time.time()), True)
    journal.append("startup", item, int(time.time()))
    return {"event": journal.head, "epoch": journal.state["epoch"],
            "consumed": True, "canCutover": False}


def master_proof(journal, request, decision):
    # The CLI serializes this only after the SQLite COMMIT succeeds. The
    # independent authority signs exactly these canonical bytes off-target.
    activation = journal.activation
    check(journal.config["edition"] == "selfhost" and decision["consumed"] is True
          and request["boot"] in journal.boots and decision["event"] == journal.head
          and request["activation"] == activation and sha(activation.get("receipt"))
          and time.time() < request["expires"], "no live master decision")
    return {"domain": "oc-v5-master-start/v1", "boot": request["boot"],
            "instance": journal.config["instance"], "job": activation["job"],
            "epoch": activation["epoch"], "target": activation["target"],
            "receipt": activation["receipt"], "expires": request["expires"], "event": journal.head}
