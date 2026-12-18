#!/usr/bin/env python3
"""Explicit offline PG admission; never retires a container or starts an application."""
import argparse
import fcntl
import json
import os
import re
from pathlib import Path
import sqlite3
import subprocess as sp
import sys
import time
import self_node

from checkout import candidate, hosts
from handoff_policy import sha
from machine_identity import identity
from proofs import pin, signed
from rebind_store import consume, prepare, readback
from snapshot import Refused, canonical, check, digest, private_dir, read_metadata

DOMAIN = "oc-v5-offline-pg-admission/v1"


def bindings_hash(batch, owners):
    # A JSONB -> JS round trip cannot retain 64-bit inode/ns numbers.
    # The Supervisor reads exactly this sorted, decimal-string projection.
    rows = []
    for owner in owners:
        item = batch["users"][str(owner["uid"])]
        physical = {role: {k: str(v) if k in ("device", "inode", "changedNs") else v
                           for k, v in root.items()} for role, root in item["physical"].items()}
        rows.append({"uid": owner["uid"], "row": owner["row"], "stamp": owner["stamp"],
                     "credential": item["credentialSha256"], "contents": item["contents"],
                     "physical": physical})
    return digest(canonical(rows))


def admission(batch, issuer, cluster, owners, content):
    hosts(self_node.mapping(batch), batch)
    check(batch["mode"] in ("standby", "rehearsal") and batch["source"] != batch["target"]
          and type(batch["epoch"]) is int and 0 < batch["epoch"] < 2**62
          and all(sha(batch[k]) for k in ("source", "target", "instance", "job",
                                           "intentSha256", "planSha256", "restoreSha256"))
          and all(sha(batch["seal"][k]) for k in ("fenceSha256", "manifestSha256", "checkpoint"))
          and sha(issuer) and sha(content) and owners, "invalid grant scope")
    scope = {k: batch[k] for k in ("instance", "job", "source", "target", "sourceHost",
                                   "targetHost", "epoch", "intentSha256", "expires", "mode")}
    domain = DOMAIN
    if self_node.single(batch):
        check(all(o["host"] == batch["logicalSelf"] for o in owners), "wrong logical owner")
        domain = self_node.ADMISSION
        scope["logicalSelf"] = batch["logicalSelf"]
    return {**scope, "domain": domain, "cluster": cluster, "issuer": issuer, "contentSha256": content,
            "ownersSha256": digest(canonical(owners)), "bindingsSha256": bindings_hash(batch, owners),
            "batchSha256": digest(canonical(batch)+b"\n"),
            "manifestSha256": batch["seal"]["manifestSha256"], "users": len(owners)}


def confirmed(approval, issuer, batch):
    cluster = approval["cluster"]
    check(cluster["major"] == 16 and cluster["local"] is True and cluster["isolated"] is True
          and cluster["durable"] is True and cluster["port"] == "53218"
          and cluster["user"] in ("postgres", "restore_admin")
          and re.fullmatch(r"oc_move_[0-9a-f]{16}", cluster["database"])
          and re.fullmatch(r"[1-9][0-9]+", cluster["system"])
          and re.fullmatch(r"[1-9][0-9]+", cluster["oid"])
          and Path(cluster["socket"]).is_absolute()
          and Path(cluster["socket"]) / "db" == Path(cluster["directory"]), "invalid cluster identity")
    domain = self_node.ADMISSION if self_node.single(batch) else DOMAIN
    check(approval["domain"] == domain and self_node.mapping(approval) == self_node.mapping(batch)
          and approval["issuer"] == issuer
          and approval["batchSha256"] == digest(canonical(batch)+b"\n")
          and approval["manifestSha256"] == batch["seal"]["manifestSha256"]
          and sha(approval["bindingsSha256"]) and sha(approval["contentSha256"]) and sha(approval["ownersSha256"]) and approval["users"] == len(batch["users"])
          and all(approval[k] == batch[k] for k in ("instance", "job", "source", "target",
                  "sourceHost", "targetHost", "epoch", "intentSha256", "expires", "mode")),
          "approval binding mismatch")


def load_approved(path, signature, authority, issuer):
    raw = read_metadata(path)
    signed(raw, read_metadata(signature), authority, issuer)
    value = json.loads(raw)
    check(canonical(value) + b"\n" == raw, "noncanonical admission")
    return value


def execute(args):
    issuer = pin(args.authority)
    batch = load_approved(args.batch, args.approval, args.authority, issuer)
    check(batch["mode"] == "standby" and batch["target"] == identity(),
          "standby identity required")
    socket = args.socket
    conn = socket, args.database, args.user
    if args.command != "propose":
        approved = load_approved(args.admission, args.authorization, args.authority, issuer)
        confirmed(approved, issuer, batch)
        check(approved["cluster"]["directory"] == str(socket/"db") and
              approved["cluster"]["database"] == args.database and
              approved["cluster"]["user"] == args.user, "wrong target endpoint")
        if args.command == "status":
            # Pure receipt readback works after expiry; never re-execute a
            # mutation or treat a receipt as a lease after a disconnect.
            return readback(*conn, approved, batch)
    private_dir(args.stage)
    check(socket == args.stage.parent / ("pg-" + args.database)
          and socket != args.stage, "dedicated restored cluster required")
    fd = os.open(args.stage, os.O_NOFOLLOW | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # Reconfirm the original publisher, approval, machine, kit and all
        # Docker objects/content. No PG transaction spans any of this I/O.
        args.volumes = None
        check(canonical(batch) == canonical(candidate(args)), "physical checkout drift")
        cluster, owners = prepare(*conn, batch)
        state = json.loads(read_metadata(args.stage / "state.json"))
        check(digest(canonical(state)) == batch["restoreSha256"], "changed restore readback")
        proposal = admission(batch, issuer, cluster, owners, state["rehearsal"]["contentSha256"])
        check(time.time() < proposal["expires"], "expired checkout")
        if args.command == "propose":
            return proposal
        check(canonical(proposal) == canonical(approved), "restored database drift")
        consume(*conn, batch, approved, owners)
        result = readback(*conn, approved, batch)
        check(result.get("latest") and result["consumed"], "uncertain receipt; inspect status")
        return result
    finally:
        os.close(fd)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    sub = cli.add_subparsers(dest="command", required=True)
    for name in ("propose", "consume", "status"):
        p = sub.add_parser(name)
        p.add_argument("--database", required=True)
        p.add_argument("--user", choices=["postgres", "restore_admin"], required=True)
        fields = ["authority", "batch", "approval", "socket"]
        if name != "status":
            fields.extend(["stage", "context", "request", "signature", "intent", "hosts",
                           "publisher", "kit-root", "kit-publisher"])
        if name != "propose":
            fields.extend(["admission", "authorization"])
        for field in fields:
            p.add_argument("--" + field, required=True, type=Path)
    args = cli.parse_args()
    check(os.geteuid() == 0, "target administrator required")
    return execute(args)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(canonical(main()).decode())
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError,
            sqlite3.DatabaseError, sp.SubprocessError) as exc:
        print(json.dumps({"canCutover": False, "rejected":
                          str(exc) if isinstance(exc, Refused) else type(exc).__name__}))
        sys.exit(1)
