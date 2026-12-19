#!/usr/bin/env python3
"""Preseed and seal cold filesystem views in an operator-owned encrypted workspace."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess as sp
import sys
import tempfile
import time

import outbox_proof
from inspect_source import ROLES
from restore_lab import ENV, FLOOR, free
from snapshot import (OBJECTS, Refused, canonical, check, digest, private_dir, read_metadata,
                      seal_body, tree_summary, validate_context, verify)
from sqlite_capture import normalize, sqlite_files
from sparse_files import check_copy
from volume_proof import no_mounts, volume_digest

SCOPE = ("version", "source", "target", "edition", "uids", "release", "planSha256")
DOMAIN = "oc-v5-file-capture/v1"


def roster(root, ctx, seed):
    expected = {"host", "volumes"} if seed else OBJECTS
    check({p.name for p in root.iterdir()} == expected, "wrong source sections")
    for section in expected - {"db.dump"}:
        check(stat.S_ISDIR((root / section).lstat().st_mode), "unsafe capture section")
    volume = root / "volumes"
    check({str(uid) for uid in ctx["uids"]} == {p.name for p in volume.iterdir()}, "user drift")
    for uid in ctx["uids"]:
        user = volume / str(uid)
        check(stat.S_ISDIR(user.lstat().st_mode)
              and {p.name for p in user.iterdir()} == set(ROLES), "volume roster")
        check(all(stat.S_ISDIR(p.lstat().st_mode) for p in user.iterdir()), "volume alias")
        check(any((user / "data").iterdir()), "empty user data")
    check(any((root / "host").iterdir()), "empty host section")


def raw_inventory(root, ctx, seed):
    no_mounts(root)
    roster(root, ctx, seed)
    return tree_summary(root, raw=True)


def sync(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def record(path, data):
    # No overwrite of an unknown path, including a partial record.
    with path.open("xb") as stream:
        stream.write(canonical(data))
        stream.flush()
        os.fsync(stream.fileno())
    sync(path.parent)


def source_scope(ctx, seed):
    if seed:
        check(set(ctx) == set(SCOPE), "preseed scope")
        check(ctx["edition"] in ("selfhost", "commercial") and ctx["version"] == 1,
              "unsupported scope")
        check(ctx["uids"] and all(type(x) is int and x > 0 for x in ctx["uids"]) and
              ctx["uids"] == sorted(set(ctx["uids"])), "owner roster")
        for k in ("source", "target", "planSha256"):
            check(re.fullmatch("[0-9a-f]{64}", ctx[k]) and ctx[k] != "0"*64, "invalid preseed pin")
        check(ctx["source"] != ctx["target"] and re.fullmatch("[0-9a-f]{40}", ctx["release"]),
              "preseed identity")
    else:
        validate_context(ctx)
    return digest(canonical({k: ctx[k] for k in SCOPE}))


def require_capacity(args, inventory):
    # Account for the logical copy (including sparse data), a complete SQLite
    # reconstruction plus journal growth, and a separate host safety floor.
    peak = 0
    for name in ("host", "volumes"):
        for db, wal, _ in sqlite_files(args.source / name):
            peak = max(peak, 2 * (db.stat().st_size + (wal.stat().st_size if wal else 0)))
    fs = os.statvfs(args.work)
    check(fs.f_favail >= inventory["entries"] + 65536 and
          free(args.work) >= FLOOR + inventory["bytes"] + peak, "capture capacity")


def transfer(args, payload, previous, lock):
    check(256 <= args.kib <= 1048576, "invalid bandwidth")
    argv = ["/usr/bin/rsync", "-aHAXS", "--numeric-ids", "--fsync", "--no-whole-file",
            "--no-devices", "--no-specials", "--checksum", "--modify-window=-1", "--partial",
            "--bwlimit=" + str(args.kib)]
    if previous:
        argv += ["--copy-dest=" + str(previous)]
    argv += ["--", str(args.source) + "/", str(payload) + "/"]
    with sp.Popen(argv, env=ENV, start_new_session=True, pass_fds=(lock,),
                  stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL) as child:
        try:
            started = time.monotonic()
            while child.poll() is None:
                check(time.monotonic() - started < 86400 and free(args.work) > FLOOR,
                      "capacity or capture deadline")
                time.sleep(0.2)
            check(child.returncode == 0 and free(args.work) > FLOOR, "copy incomplete")
        finally:
            if child.poll() is None:
                os.killpg(child.pid, 9)
                child.wait()


def signing_pin(key):
    st = key.lstat()
    check(key.resolve() == key and st.st_uid == os.getuid() and st.st_nlink == 1
          and not st.st_mode & 0o077 and stat.S_ISREG(st.st_mode), "private signing key required")
    der = sp.check_output(["/usr/bin/openssl", "pkey", "-in", key, "-pubout", "-outform", "DER"],
                          stdin=sp.DEVNULL, stderr=sp.DEVNULL, timeout=10, env=ENV)
    check(len(der) == 44 and der.startswith(bytes.fromhex("302a300506032b6570032100")),
          "only Ed25519 supported")
    return digest(der)


def publish(args, bundle, ctx, intent):
    payload = bundle / "payload"
    # The fail-closed marker prevents rsync from resuming after a conversion
    # has begun: cold and normalized representations are never mixed.
    record(args.work / "normalizing", {"intent": digest(canonical(intent))})
    report = normalize(payload, args.work)
    check(free(args.work) > FLOOR, "reserve after normalization")
    record(payload / "handoff/file-capture.json", {
        "domain": DOMAIN, "checkpoint": ctx["checkpoint"], "raw": intent["raw"],
        "scopeSha256": intent["scope"], "sqlite": report,
        "volumeSha256": volume_digest(payload / "volumes", ctx["uids"])})
    raw = seal_body(payload, ctx)
    check(signing_pin(args.key) == intent["signer"], "signer drift")
    record(bundle / "manifest", json.loads(raw))
    sig = sp.check_output(["/usr/bin/openssl", "pkeyutl", "-sign", "-rawin", "-inkey",
                           args.key, "-in", bundle / "manifest"], env=ENV,
                          stdin=sp.DEVNULL, stderr=sp.DEVNULL, timeout=10)
    with (bundle / "sig").open("xb") as stream:
        stream.write(sig)
        stream.flush()
        os.fsync(stream.fileno())
    sync(bundle)
    with tempfile.TemporaryDirectory(dir=args.work) as tmp:
        pub = Path(tmp, "publisher")
        sp.run(["/usr/bin/openssl", "pkey", "-in", args.key, "-pubout", "-out", pub],
               env=ENV, stdin=sp.DEVNULL, stderr=sp.DEVNULL, timeout=10, check=True)
        check(verify(bundle, ctx, pub) == digest(raw), "published proof mismatch")
    return {"phase": "sealed", "manifestSha256": digest(raw), "sqlite": len(report),
            "wal": sum(r["wal"] for r in report.values()), "canCutover": False}


def run(args, lock):
    seed = args.verb == "seed"
    ctx = json.loads(read_metadata(args.context))
    scope = source_scope(ctx, seed)
    work = args.work
    no_mounts(work)
    previous = None
    allowed = set()
    if not seed and (work / "seed.json").exists():
        allowed = {"seed", "seed.intent", "seed.json"}
        previous = work / "seed/payload"
        private_dir(work / "seed")
        private_dir(previous)
        prior = json.loads(read_metadata(work / "seed.json"))
        check(prior["scope"] == scope and prior["raw"] == raw_inventory(previous, ctx, True),
              "preseed changed or not for this plan")
    phase = args.verb
    bundle = work / (phase + ".pending")
    payload = bundle / "payload"
    pending = work / (phase + ".intent")
    receipt = work / (phase + ".json")
    actual = {p.name for p in work.iterdir()}
    check(actual in (allowed, allowed | {bundle.name, pending.name}), "occupied or completed capture")
    raw = raw_inventory(args.source, ctx, seed)
    if not seed:
        outbox_proof.inspect(args.source, ctx)
    st = args.source.stat()
    intent = {"domain": DOMAIN, "scope": scope, "context": digest(canonical(ctx)), "raw": raw,
              "verb": phase, "dev": st.st_dev, "ino": st.st_ino,
              "signer": None if seed else signing_pin(args.key)}
    require_capacity(args, raw)
    if actual == allowed:
        bundle.mkdir(mode=0o700)
        payload.mkdir(mode=0o700)
        record(pending, intent)
    else:
        private_dir(bundle)
        private_dir(payload)
        check({p.name for p in bundle.iterdir()} == {"payload"}
              and read_metadata(pending) == canonical(intent), "resume mismatch")
    transfer(args, payload, previous, lock)
    check_copy(args.source, payload, lock, ENV, args.kib)
    check(raw == raw_inventory(payload, ctx, seed) == raw_inventory(args.source, ctx, seed)
          and canonical(ctx) == canonical(json.loads(read_metadata(args.context))),
          "copy or source drift")
    for directory, _, _ in os.walk(payload, topdown=False):
        sync(directory)
    sync(bundle)
    result = ({"phase": "seeded", "scope": scope, "raw": raw, "canCutover": False}
              if seed else publish(args, bundle, ctx, intent))
    check(not os.path.lexists(work / phase), "publish conflict")
    bundle.rename(work / phase)
    sync(work)
    record(receipt, result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="verb", required=True)
    for name in ("seed", "seal"):
        p = subs.add_parser(name)
        for field in ("source", "context", "work"):
            p.add_argument("--" + field, required=True, type=Path)
        p.add_argument("--kib", type=int, default=32768)
        if name == "seal":
            p.add_argument("--key", required=True, type=Path)
    args = parser.parse_args()
    for root in (args.work, args.source):
        private_dir(root)
        for key in ([args.context, args.key] if args.verb == "seal" else [args.context]):
            check(not key.resolve().is_relative_to(root), "mixed trust roots")
    check(not args.work.is_relative_to(args.source) and not args.source.is_relative_to(args.work),
          "overlapping capture")
    lock = os.open(args.work, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return run(args, lock)
    finally:
        os.close(lock)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        print(canonical(main()).decode())
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RuntimeError,
            sqlite3.DatabaseError, sp.SubprocessError) as exc:
        print(json.dumps({"canCutover": False, "rejected":
                          str(exc) if isinstance(exc, Refused) else type(exc).__name__}))
        sys.exit(1)
