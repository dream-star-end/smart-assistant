#!/usr/bin/env python3
"""Read-only target handoff: compare five physical roots/user against the approved restore."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import subprocess as sp
import sys
import time
import uuid
import outbox_proof
import drain_proof
import cron_proof
import cron_window_proof
import self_node

from bootstrap import installed
from handoff_policy import DOMAIN as JOURNAL, sha
from inspect_source import when
from machine_identity import DOMAIN as RESTORE, identity
from proofs import pin, signed
from snapshot import Refused, canonical, check, digest, private_dir, read_metadata, validate_context, verify
from volume_proof import attest, local_layout, read_docker, roster, volume_digest

DOMAIN = "oc-v5-volume-checkout/v1"


def hosts(document, context=None):
    if "logicalSelf" in document:
        check(context is not None, "single-self needs the authenticated context")
        self_node.bind(document, context)
        return
    check(set(document) == {"sourceHost", "targetHost"}
          and document["sourceHost"] != document["targetHost"], "distinct host UUIDs required")
    for value in document.values():
        parsed = uuid.UUID(value)
        check(parsed.int > 0 and str(parsed) == value, "invalid compute host UUID")


def restore_scope(ctx, request, state):
    validate_context(ctx)
    cron_proof.validate(ctx, request, state["rehearsal"])
    drain_proof.validate(state["rehearsal"], require_clear=True)
    outbox_proof.validate(ctx, request.get("outbox"), state["rehearsal"].get("outbox"), require_clear=True)
    cron_window_proof.validate(ctx, request, state["rehearsal"])
    check(request["domain"] == RESTORE and request["edition"] == ctx["edition"]
          and request["source"] == ctx["source"] and request["identity"]["target"] == ctx["target"]
          and request["release"] == ctx["release"] and sha(request["installation"])
          and request["contextSha256"] == digest(canonical(ctx))
          and ctx["planSha256"] == request["planSha256"]
          and ctx["checkpoint"] == request["checkpoint"]
          and ctx["fenceSha256"] == request["fenceSha256"]
          and state["manifestSha256"] == request["manifestSha256"]
          and state["phase"] == "restored" and state["canCutover"] is False
          and state["job"] == digest(canonical(request) + b"\n")
          and state["rehearsal"]["rosterSha256"] == digest(canonical(ctx["uids"]))
          and sha(state["volumeSha256"]), "inconsistent restore or challenge")


def scope(intent, ctx, request, state):
    seal = intent["seal"]
    restore_scope(ctx, request, state)
    mode, edition = request["mode"], intent["edition"]
    check((edition, mode, ctx["edition"]) in (("selfhost", "standby", "selfhost"),
                                              ("commercial-drill", "rehearsal", "commercial")),
          "checkout mode does not match register")
    check(intent["domain"] == JOURNAL + "/intent" and intent["action"] == "verify"
          and intent["phase"] == "sealed" and intent["nextWriter"] is None
          and type(intent["epoch"]) is int and intent["epoch"] > 0
          and intent["nextEpoch"] == intent["epoch"]
          and all(sha(intent[k]) for k in ("job", "instance", "previous", "nonce", "request")),
          "wrong checkout challenge")
    check(ctx["planSha256"] == intent["planSha256"] and seal["checkpoint"] == ctx["checkpoint"]
          and seal["fenceSha256"] == ctx["fenceSha256"]
          and seal["manifestSha256"] == state["manifestSha256"], "inconsistent restore or challenge")
    until = min(request["expires"], intent["expires"])
    check(type(until) is int and time.time() < until <= time.time()+300,
          "expired or overlong checkout")
    return {"domain": DOMAIN, "mode": mode, "instance": intent["instance"], "job": intent["job"],
            "epoch": intent["epoch"], "source": ctx["source"], "target": ctx["target"],
            "intentSha256": digest(canonical(intent)), "seal": seal, "planSha256": ctx["planSha256"],
            "restoreSha256": digest(canonical(state)), "expires": until}


def document(intent, ctx, request, state, mapping, contents, identities):
    common = scope(intent, ctx, request, state)
    hosts(mapping, common)
    if "logicalSelf" in mapping:
        common["domain"] = self_node.CHECKOUT
    common.update(mapping)
    expected = roster(ctx["uids"])
    check(set(expected) == set(contents) == set(identities)
          and digest(canonical(contents)) == state["volumeSha256"], "volume content mismatch")
    users, seen = {}, set()
    for uid, roles in expected.items():
        check(set(contents[uid]) == set(identities[uid]) == set(roles)
              and all(sha(value) for value in contents[uid].values()), "missing volume role")
        for role, facts in identities[uid].items():
            fields = {"device", "inode", "changedNs"}
            check(all(type(facts[k]) is int and facts[k] > 0 for k in fields),
                  "invalid volume coordinates")
            inode = (facts["device"], facts["inode"])
            check(inode not in seen, "duplicate volume coordinates")
            seen.add(inode)
            if request["mode"] == "standby":
                fields.update(("name", "created", "labelsSha256"))
                check(facts["name"] == roles[role] and when(facts["created"]) > 0
                      and sha(facts["labelsSha256"]), "invalid physical binding")
            check(set(facts) == fields, "unexpected identity fields")
        binding = {"uid": int(uid), "contents": contents[uid], "physical": identities[uid]}
        users[uid] = {**binding, "credentialSha256": digest(canonical([common, binding]))}
    return {**common, "users": users}


def check_batch(directory, key, issuer, intent):
    """Controller-side approval verification. Never consumes a PG credential."""
    private_dir(directory)
    raw = read_metadata(directory / "volumes.json")
    signed(raw, read_metadata(directory / "volumes.sig"), key, issuer)
    obj = json.loads(raw)
    users = obj["users"]
    mapping = self_node.mapping(obj)
    request = json.loads(read_metadata(directory / "request"))
    want = document(intent, json.loads(read_metadata(directory / "context")), request,
                    json.loads(read_metadata(directory / "state.json")), mapping,
                    {uid: record["contents"] for uid, record in users.items()},
                    {uid: record["physical"] for uid, record in users.items()})
    check(raw == canonical(want) + b"\n", "replayed or changed volume approval")
    return digest(raw)


def restored_snapshot(args):
    """Revalidate the signed transfer and independently installed kit before using either copy."""
    root = args.stage
    raw = read_metadata(args.request)
    issuer = pin(args.authority)
    signed(raw, read_metadata(args.signature), args.authority, issuer)
    request = json.loads(raw)
    ctx = json.loads(read_metadata(args.context))
    state = json.loads(read_metadata(root / "state.json"))
    target = request["identity"]
    check(raw == canonical(request) + b"\n" and request["authority"] == issuer
          and request["publisher"] != issuer and target["root"] == str(root)
          and target["rootDevice"] == root.stat().st_dev and target["rootInode"] == root.stat().st_ino
          and target["target"] == identity(), "wrong target approval")
    restore_scope(ctx, request, state)
    # The mutable local receipt is never a trust root. Reverify the signed
    # snapshot and recompute its five-role digests, not just the target files.
    check(pin(args.publisher) == request["publisher"], "snapshot trust drift")
    runtime = installed(args.kit_root, args.kit_publisher, args.authority, request["kitSha256"],
                        request["mode"], ctx["source"], ctx["release"])
    snapshot = root / "snapshot"
    check(runtime["approval"] == request["installation"] and
          verify(snapshot, ctx, args.publisher, args.kit_root / "installed/runtime/payload")
          == request["manifestSha256"], "changed snapshot")
    check(canonical(cron_proof.inspect(snapshot/"payload", ctx, request["manifestSha256"]))
          == canonical(request["cron"]), "cron inventory differs from signed snapshot")
    check(canonical(outbox_proof.inspect(snapshot/"payload", ctx)[0]) == canonical(request["outbox"]),
          "settlement inventory differs from signed snapshot")
    check(volume_digest(snapshot / "payload/volumes", ctx["uids"]) == state["volumeSha256"],
          "volume proof differs from signed snapshot")
    return ctx, request, state


def candidate(args):
    root = args.stage
    ctx, request, state = restored_snapshot(args)
    intent = json.loads(read_metadata(args.intent))
    mapping = json.loads(read_metadata(args.hosts))
    hosts(mapping, scope(intent, ctx, request, state))
    if request["mode"] == "standby":
        check(args.volumes is None and ctx["source"] != identity(), "standby requires local Docker")
        layout = read_docker(ctx["uids"])
    else:
        check(args.volumes is not None and not root.is_relative_to(args.volumes)
              and not args.volumes.is_relative_to(root), "separate rehearsal volume copy required")
        private_dir(args.volumes)
        layout = local_layout(args.volumes, ctx["uids"])
    contents, identities = attest(layout)
    if request["mode"] == "standby":
        check(layout == read_docker(ctx["uids"]), "Docker objects changed during checkout")
    check(state == json.loads(read_metadata(root / "state.json")), "restore changed")
    return document(intent, ctx, request, state, mapping, contents, identities)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("command", choices=["propose", "check"])
    for arg in ("stage", "context", "request", "signature", "authority", "intent", "hosts",
                "publisher", "kit-root", "kit-publisher"):
        p.add_argument("--"+arg, type=Path, required=True)
    for arg in ("volumes", "batch", "approval"):
        p.add_argument("--"+arg, type=Path)
    args = p.parse_args()
    check(os.geteuid() == 0, "trusted operator required")
    private_dir(args.stage)
    fd = os.open(args.stage, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        body = candidate(args)
        if args.command == "propose":
            return body
        check(args.batch and args.approval, "missing checkout approval")
        raw = read_metadata(args.batch)
        signed(raw, read_metadata(args.approval), args.authority, pin(args.authority))
        check(raw == canonical(body) + b"\n" and time.time() < body["expires"], "volume approval drift")
        return {"approvalSha256": digest(raw), "users": len(body["users"]),
                "canCutover": False, "consumed": False}
    finally:
        os.close(fd)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(canonical(main()).decode())
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError,
            sqlite3.DatabaseError, sp.SubprocessError) as exc:
        print(json.dumps({"canCutover": False, "rejected":
                          str(exc) if isinstance(exc, Refused) else type(exc).__name__}))
        sys.exit(1)
