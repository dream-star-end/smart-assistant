#!/usr/bin/env python3
"""Materialize a signed recovery generation on a dedicated empty selfhost Docker target."""
import argparse
import fcntl
import http.client
import json
import os
from pathlib import Path
import secrets
import sqlite3
import stat
import subprocess as sp
import sys
import time

from activation_relay import ANCHOR
from bootstrap import tool_env
from checkout import restored_snapshot
from handoff_policy import sha
from proofs import pin
from rebind import load_approved
from snapshot import Refused, canonical, check, digest, private_dir, read_metadata
from target_profile import profile
from volume_engine import ROOT, inventory, location
from volume_proof import roster
from volume_transfer import budget, materialize

DOMAIN = "oc-v5-new-volume-generation/v1"


def offer(ctx, request, state, journal, engine, totals):
    check(request["mode"] == "standby" and ctx["edition"] == "selfhost"
          and request["edition"] == ctx["edition"] and ctx["target"] != ctx["source"]
          and sha(ctx["target"]) and sha(ctx["source"]) and sha(state["volumeSha256"])
          and sha(state["job"]) and sha(engine), "signed selfhost standby required")
    st = journal.lstat()
    return {"domain":DOMAIN, "effect":"new-unattached-volumes-only", "engine":engine,
            "journal":{"path":str(journal), "device":st.st_dev, "inode":st.st_ino},
            "job":state["job"], "restoreSha256":digest(canonical(state)),
            "volumeSha256":state["volumeSha256"], "manifestSha256":request["manifestSha256"],
            "bytes":totals["bytes"], "entries":totals["entries"],
            **{k:ctx[k] for k in ("planSha256","fenceSha256","source","target","uids","checkpoint")}}


def validate(grant, expected, until, status):
    issued, expires = grant["issued"], grant["expires"]
    check(sha(grant["nonce"]) and type(issued) is int and type(expires) is int
          and 0 < issued < expires <= min(issued+14400, until)
          and canonical(grant) == canonical({**expected, "issued":issued, "expires":expires,
                                            "nonce":grant["nonce"]}), "wrong materialization scope")
    check(status or issued <= time.time() < expires, "expired materialization")


def execute(args):
    check(os.getuid() == os.geteuid() == 0, "administrator required")
    # No argument may replace the target-side trust root or select an engine.
    key = ANCHOR.lstat()
    check(ANCHOR.resolve() == ANCHOR and stat.S_ISREG(key.st_mode) and key.st_uid == 0
          and not key.st_mode & 0o022 and key.st_size <= 4096, "bad recovery key")
    args.authority = ANCHOR
    paths = (args.journal, args.stage, args.kit_root, ROOT.parent)
    for p in paths:
        if p != ROOT.parent:
            private_dir(p)
        check(all(not p.is_relative_to(q) and not q.is_relative_to(p)
                  for q in paths if p is not q), "overlapping recovery paths")
    check(len(set(paths)) == len(paths), "reused recovery path")
    lock = os.open(args.stage, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        ctx, request, state = restored_snapshot(args)
        runtime = args.kit_root/"installed/runtime/payload"
        facts = profile(args.stage, runtime)
        check(all(facts[k] == v for k, v in request["identity"].items()) and not facts["missing"]
              and set(facts["conflicts"]) <= {"existing_v5_docker_resources"},
              "occupied or changed target")
        snapshot = args.stage/"snapshot"
        totals = json.loads(read_metadata(snapshot/"manifest"))["inventory"]
        expected = offer(ctx, request, state, args.journal, location(), totals)
        if args.command == "propose":
            check(not any(args.journal.iterdir()) and not inventory(expected["engine"]),
                  "blank Docker target and fresh journal required")
            for roles in roster(ctx["uids"]).values():
                check(not any(os.path.lexists(ROOT/name) for name in roles.values()),
                      "existing volume paths")
            budget(ROOT, totals["bytes"], totals["entries"])
            issued = int(time.time())
            check(type(args.expires) is int and issued < args.expires <= min(issued+14400, request["expires"]),
                  "invalid materialization window")
            return {**expected, "issued":issued, "expires":args.expires, "nonce":secrets.token_hex(32)}
        grant = load_approved(args.permit, args.approval, ANCHOR, pin(ANCHOR))
        validate(grant, expected, request["expires"], args.command == "status")
        return materialize(args.journal, snapshot/"payload/volumes", grant,
                           runtime/"usr/bin/rsync", tool_env(runtime), status=args.command == "status")
    finally:
        os.close(lock)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    for verb in ("propose", "apply", "status"):
        p = sub.add_parser(verb)
        for name in ("journal", "stage", "kit-root", "kit-publisher", "publisher",
                     "context", "request", "signature"):
            p.add_argument("--"+name, type=Path, required=True)
        if verb == "propose":
            p.add_argument("--expires", type=int, required=True)
        else:
            p.add_argument("--permit", type=Path, required=True)
            p.add_argument("--approval", type=Path, required=True)
    return execute(parser.parse_args())


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(canonical(main()).decode())
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError, http.client.HTTPException,
            sqlite3.DatabaseError, sp.SubprocessError) as exc:
        print(json.dumps({"canCutover": False, "rejected":
                          str(exc) if isinstance(exc, Refused) else type(exc).__name__}))
        sys.exit(1)
