#!/usr/bin/env python3
"""Give the single offline selfhost recovery DB its canonical name. Never enable a writer."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import pwd
import stat
import subprocess as sp
import sys
import time
import self_node

from activation_relay import ANCHOR
from checkout import DOMAIN as CHECKOUT, hosts
from handoff_policy import sha
from machine_identity import identity
from proofs import pin
from publish_store import FINAL, inspect, location, publish
from rebind import confirmed, load_approved
from snapshot import Refused, canonical, check, digest, private_dir

DOMAIN = "oc-v5-private-publication/v1"


def scope(grant, batch, issuer, target):
    confirmed(grant, issuer, batch)
    hosts(self_node.mapping(batch), batch)
    c = grant["cluster"]
    check(grant["mode"] == "standby" and batch["domain"] in (CHECKOUT, self_node.CHECKOUT) and
          grant["source"] != grant["target"] == target and type(grant["epoch"]) is int
          and 0 < grant["epoch"] < 2**53-1 and grant["users"] > 0
          and all(sha(grant[k]) for k in ("instance", "job", "target", "source", "intentSha256"))
          and sha(batch["seal"]["fenceSha256"]) and sha(batch["planSha256"]),
          "not a selfhost standby")
    check(Path(c["socket"]).name == "pg-"+c["database"], "not a private recovery directory")
    return {"domain": DOMAIN, "edition": "selfhost", "issuer": issuer, "target": target,
            "job": grant["job"], "instance": grant["instance"], "epoch": grant["epoch"],
            "receiptSha256": digest(canonical(grant)), "planSha256": batch["planSha256"],
            "fenceSha256": batch["seal"]["fenceSha256"], "cluster": c, "destination": FINAL,
            "effect": "grant-ledger-select-and-name-only", "canCutover": False}


def validate(request, expected, now, status=False):
    issued, until = request["issued"], request["expires"]
    check(type(issued) is int and type(until) is int and 0 < issued < until <= issued+300
          and sha(request["nonce"]) and canonical(request) == canonical({
              **expected, "issued": issued, "expires": until, "nonce": request["nonce"]}),
          "publication scope mismatch")
    check(status or issued <= now < until, "expired publication approval")


def run(command, directory):
    check(os.geteuid() == os.getuid() == 0, "target administrator required")
    private_dir(directory)
    st = ANCHOR.lstat()
    check(stat.S_ISREG(st.st_mode) and st.st_uid == 0 and not st.st_mode & 0o022
          and ANCHOR.resolve() == ANCHOR and st.st_size <= 4096, "untrusted authority")
    issuer = pin(ANCHOR)

    def approved(name):
        return load_approved(directory/(name+".json"), directory/(name+".sig"), ANCHOR, issuer)

    batch, grant = approved("volumes"), approved("admission")
    expected = scope(grant, batch, issuer, identity())
    cluster = grant["cluster"]
    socket = Path(cluster["socket"])
    # A PG daemon must not run as root. Only the dedicated OS service
    # account may own the socket and PGDATA below the signed endpoint.
    uid = pwd.getpwnam("postgres").pw_uid
    for item in (socket, socket/"db", socket/".s.PGSQL.53218"):
        st = item.lstat()
        check(uid != 0 and st.st_uid == uid and item.resolve() == item and
              (stat.S_ISSOCK(st.st_mode) if item.name.startswith(".s.") else
               stat.S_ISDIR(st.st_mode) and not st.st_mode & 0o077),
              "untrusted local cluster ownership")
    fd = os.open(socket, os.O_NOFOLLOW | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if command == "propose":
            check(location(cluster) == cluster["database"], "not staged")
            inspect(grant, batch, cluster["database"])
            return expected
        request = approved("publication")
        validate(request, expected, time.time(), status=command == "status")
        if command == "apply":
            publish(grant, batch, request["expires"])
        # Never infer success from a command exit. Fresh maintenance and DB
        # connections prove the result even when the previous response was lost.
        db = location(cluster)
        result = inspect(grant, batch, db)
        check(command == "status" or db == FINAL, "uncertain publication; inspect status")
        return {"domain": DOMAIN+"/result", "phase": "named" if db == FINAL else "staged",
                "oid": cluster["oid"], "system": cluster["system"], "canCutover": False,
                "admission": result, "loginEnabled": False}
    finally:
        os.close(fd)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("propose", "apply", "status"))
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    try:
        print(canonical(run(args.command, args.evidence)).decode())
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError,
            sp.SubprocessError) as exc:
        print(json.dumps({"canCutover": False, "rejected":
                          str(exc) if isinstance(exc, Refused) else type(exc).__name__}))
        sys.exit(1)
